# Usage

Use the RLM tools for inputs too large to read directly: a repository, long logs, or a document set. For a single file or short question, use `read`.

## Select before delegating

Use direct reads for a small candidate set. For large input, load once and search with `rlm_peek`. Prefer **one combined `llm_query`** when selected text fits `maxPromptChars`; the number of files alone does not justify fan-out. Build combined context from selected file/range peeks, or query the whole handle if it fits. A regex search can often answer an extraction task without any worker call.

## Map and reduce

Batch genuinely independent shards, or input too large for one prompt. Return combined findings rather than source text, and inspect completion status before treating a result as evidence.

```js
const input = await tools.rlm_load({ paths: ["src"] });
const files = await tools.rlm_peek({ handle: input.handle, list_files: true });
const { results } = await tools.llm_query_batched({
  queries: files.files.map(({ path }) => ({
    handle: input.handle,
    file: path,
    prompt: "List TODO comments. Quote each comment and name its file.",
  })),
});
const incomplete = results.filter(r => r.error || r.truncated || r.empty);
if (incomplete.length) return { incomplete }; // report or revise explicitly; do not silently treat as no matches
store("todo-results", results); // reusable across scripts without another model call
return results;
```

A batch accepts at most 256 queries. Split larger file lists into batches. Worker calls obey the shared `concurrency` and `maxCalls` settings.

## Adaptive prompt pacing

`promptPacing: "fixed"` is the default. It preserves one physical call per `llm_query` and rejects prompts above `maxPromptChars`.

Set `promptPacing: "adaptive"` to preflight large context locally. Adaptive mode partitions loaded handles by file metadata, then by line or character boundaries. Literal and range contexts remain one source part before splitting. It maps the original prompt over the partitions and reduces the answers through bounded synthesis rounds.

```json
{
  "promptPacing": "adaptive",
  "maxPromptChars": 200000,
  "adaptiveMinPromptChars": 1000,
  "adaptiveMaxCalls": 16,
  "adaptiveMaxDepth": 4
}
```

`maxPromptChars` remains an absolute cap for every physical request. Provider-confirmed input-size errors shrink the operating window and retry inside the same tool call. Output truncation, rate limits, overload, authentication failures, and task errors do not resize the window.

Adaptive results add `pacing` with physical call count, retry count, partition count, synthesis depth, and window sizes. Fixed results omit it.

Ownership is per public worker operation. One `llm_query` owns one adaptive controller. Each `llm_query_batched` item owns a separate controller. A background job keeps its controllers until it finishes or is cancelled. Worker calls made inside recursive children and SUBAGENTS_RPC spawns start new operations; they do not borrow the parent's adaptive call budget. `maxCalls` and `concurrency` still cover every physical worker call across the process. `rlm_advise` remains fixed mode.

## Search before querying

Find candidate files with `rlm_peek({ handle, pattern, files_only: true })`. Send only those files or selected ranges to `llm_query`. Path-only searches stop at the first matching line in each file. To read around a match, pass its file and line back: `rlm_peek({ handle, file: m.file, lines: { start: m.line, count: 20 } })`.

Ask the worker to quote evidence. Check the quotes against the input with `rlm_peek` before relying on an answer.

## Recursion

Use `llm_query` for one model call. Use `rlm_query` when a sub-task needs its own search loop, such as tracing error handling across files. Each child runs an in-process Pi session with codemode and the RLM tools one level deeper.

```js
const repo = await tools.rlm_load({ paths: ["src"] });
const [network, storage] = await Promise.all([
  tools.rlm_query({ task: "How are network errors retried? Cite files.", handle: repo.handle }),
  tools.rlm_query({ task: "How is data persisted? Cite files.", handle: repo.handle }),
]);
return { network: network.answer, storage: storage.answer };
```

Child sessions take more time and model calls than a single worker query. Use them for selected sub-tasks, not a query over every file.

## Background jobs

A local worker can take tens of seconds per call. Instead of blocking the turn, start the work with `background: true`, keep going, and collect it later:

```js
const input = await tools.rlm_load({ paths: ["src"] });
const { files } = await tools.rlm_peek({ handle: input.handle, pattern: "retry", files_only: true });
const { job } = await tools.llm_query_batched({
  background: true,
  queries: files.map((file) => ({ handle: input.handle, file, prompt: "How does this file retry failed requests? Quote the code." })),
});
store("retry-job", job);
return `started ${job} over ${files.length} files`;
```

Do other work in the meantime, such as direct reads of files you already know about. Then, in a later script:

```js
const { done, pending } = await tools.rlm_wait({ jobs: [load("retry-job")], timeout_ms: 120000 });
if (pending.length) return { still_running: pending.map((p) => p.job) };
return done[0].result.results.filter((r) => !r.error && !r.empty);
```

- `rlm_wait` waits for all given jobs (default: every uncollected one), for the first with `any: true`, or until `timeout_ms` (default 5 minutes; `0` just checks). It returns finished jobs once and forgets them. Pending jobs keep running.
- A done item's `result` is exactly what the call would have returned; a failed job carries `error` instead.
- `rlm_jobs()` lists jobs without collecting them; `rlm_jobs({ cancel: [id] })` stops running ones.
- Jobs belong to their session: a child's jobs end with the child, the top-level session's jobs with the session. At most 64 jobs may be held at once.
- When the agent is about to finish with jobs not collected, pi-recurse adds a reminder and lets it continue once.
- Background calls share the same `concurrency`, `maxCalls` and `childConcurrency` limits as blocking ones. When the worker is the session's own local model, it also shares that server's parallel slots with the main conversation.

## Advisor

A small local model can have a stronger one check its work. Set the model in `pi-recurse.json`:

```json
{ "worker": "llamacpp/flint", "advisor": "provider/stronger-model" }
```

The model is guided to use it; there is nothing to trigger:

- Its system prompt says to have finished work reviewed.
- If it tries to finish without an approval after editing files or making three or more tool calls, it is sent back to get a review. After each rejection it is sent back again until approved (if it ignores a reminder without calling `rlm_advise`, the run settles with a warning).

It is not sent back when the session already runs on the advisor's model, when the review failed, when the advisor is paused/disabled for a quota or billing limit, or when `advisorMaxCalls` is set and used up. When `advisor` hits a rate/quota limit (429), pi-recurse enters exponential cooldown (starting at `quotaCooldownMs`, capped at 15 minutes) and probes once after the cooldown elapses; on a billing/credit limit (402 / `insufficient_quota`), it disables the model until `/recurse reset`. If `advisorFallback` is set (and differs from the session model), reviews route to it while the primary is paused; otherwise review steering stands down quietly until recovery. `steer: false` turns the guidance off and leaves the tool.

A review looks like this in a script:

```js
const review = await tools.rlm_advise({
  task: "Which errors does the client retry?",
  work: answer,
  evidence: [{ handle: repo.handle, file: "src/client.ts" }],
  focus: "Is the timeout case handled?",
});
return review;
```

The advisor sees only `task`, `work`, `evidence` and `focus`, not the session. These leave the machine if the advisor is a hosted model. Pass source text as evidence: without it, the advisor can judge only whether the work is consistent. `{ file, text }` labels pasted text with its source. A handle keeps files as they were when loaded, so load files again after changing them.

Only `approve` means the work passed. `unclear` means the reply had no verdict line, or two that disagree. Empty and truncated replies are errors. An approval is another model's opinion, not proof; run tests where they exist.

Reviews use their own budget and queue, not those of the worker.

## Handles

Pass the ID from `rlm_load` as `handle`. Tools also accept the load result object or text containing exactly one known handle ID. Omit `handle` to use the most recently loaded user handle. Internal child slices do not replace that default.

Handles last for the Pi process. Codemode's `store(key, value)` and `load(key)` keep JSON values, such as handle IDs and partial results, across scripts. After a restart, reload the input even if an old ID remains in codemode's store.

A child sees only its assigned input and its own allocations. Omitting `handle` inside a child uses its latest explicit load, otherwise its assigned input, never an unrelated parent/sibling handle. Borrowed input cannot be dropped. A slice uses a temporary handle, dropped when the call ends and **not returned** as a reusable ID. Child-created handles are also cleaned up on exit. Drop root handles with `rlm_handles({ drop: [id] })` when finished.

Worker answers can stay in codemode `store`/`load`; for searchable aggregates explicitly use `rlm_load({ text: answer })`. Answers are not automatically stored as handles.

## Limits

- Codemode has 256 MB of VM memory. Return summaries rather than accumulated source text.
- `maxLoadBytes` limits each load of paths or literal text, not total handle-store memory.
- `maxPromptChars` is the finite cap for every physical worker prompt, including the context wrapper. Fixed mode rejects larger input. Adaptive mode partitions it.
- `adaptiveMaxCalls` and `adaptiveMaxDepth` bound one adaptive public operation. Failure to fit or make strict synthesis progress returns one terminal error.
- `maxCalls` counts every physical worker call across the tree, including adaptive retries, maps, synthesis calls, and queries made by children. It does not count child-agent model turns.
- `concurrency` limits worker queries. Queued requests cancelled before provider invocation do not consume `maxCalls`.
- `childConcurrency` limits child sessions per depth (default `1`). Separate depth pools allow parents to await descendants without deadlock.
- `childMaxTurns` limits assistant turns in each child (default `8`).
- `maxDepth` limits recursion. A child at that depth has no `rlm_query` tool.
- Children load no other extensions, skills, context files or session file. They do get model providers registered by the parent's extensions. They have no `bash`, `edit` or `write`. They are read-only, not a filesystem sandbox.
- `childTimeoutMs` starts when a child acquires its slot, before SDK initialization. Cancellation, turn limits and timeouts reject rather than return a partial answer. Late-created sessions are disposed too.
- `workerMaxTokens` caps output including reasoning (default `512`); per-call `max_tokens` wins. `workerThinking` defaults to `off` and `workerTemperature` to `0`. Pi maps reasoning controls where the selected model/provider supports them. Inspect `stop_reason`, `truncated`, `empty`, usage, `duration_ms`, and optional `pacing` on both single and batch results. Empty length-limited results include `error`. Partial answers are still truncated, not complete. Adaptive mode retries input-size failures only.
- `file` can be narrowed by `lines` or `chars`, which then count within the file. `lines` and `chars` exclude each other, and `text` excludes every other selector and `handle`. File suffixes must be unique; use exact paths for duplicate basenames.
- `max_chars` clips file/range peeks, not regex match/context strings. A long matching line can produce a large result. JavaScript regexes run synchronously; avoid patterns with excessive backtracking.

## Worker choice

The default is the current session model. Set `worker` in `pi-recurse.json` for a separate model; set `childModel` to choose a different model for recursive children. Per-call `model` overrides both. When the session model is served locally, it replaces `worker` and `childModel` (`preferLocalSessionModel`, default `true`): switching the session to another local model then moves the workers with it instead of loading a second model.

Worker calls without their own `system` get `workerSystemPrompt`: answer only from the context, quote evidence with file paths, and reply `NONE` when the answer is absent. Small local models follow this much more reliably than a bare question. Set it to `null` to send no system prompt. See the [configuration reference](../README.md#configuration) for precedence and file locations.

Measure both prefill and generation. A short final answer can still consume thousands of hidden reasoning tokens, so shrinking input or increasing concurrency may not reduce latency. Worker defaults favor short extraction; explicitly increase `workerThinking`/`workerMaxTokens` for harder tasks. `duration_ms` includes queue wait. If your model ignores reasoning controls, the token cap still bounds generation and status exposes incomplete results. Disabling reasoning-effort support in a provider entry can prevent `workerThinking` from taking effect. Reasoning-only models may not support an off mode at all. For low-latency extraction, select a worker with a verified non-reasoning mode; raising the token cap alone can merely restore long waits. Ask for `NONE` explicitly for no matches instead of interpreting empty text as success.
