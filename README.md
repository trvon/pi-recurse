<p align="center">
<h1 align="center">@trevonistrevon/pi-recurse</h1>
<h6 align="center">Recursive Language Model (RLM) tools, background worker jobs, and advisor reviews for Pi's codemode.</h6>
</p>

pi-recurse adds Recursive Language Model ([RLM](https://arxiv.org/abs/2512.24601)) tools to [Pi](https://pi.dev)'s `codemode`. Large inputs stay in memory by handle outside the main model's context; scripts search or slice them, fan out sub-queries to a worker model, run read-only recursive child sessions, and optionally have a stronger advisor model review finished work.

## Install

```bash
pi install npm:@trevonistrevon/pi-recurse
```

Enable codemode by adding `"+codemode"` to `defaultTools` in `~/.pi/agent/settings.json`. Requires `@earendil-works/pi-coding-agent` >= 1.4.0 and Node >= 22.19.0.

## Quick start

Load files into memory, search them, and query a worker over selected slices:

```js
const repo = await tools.rlm_load({ paths: ["src"] });
const { files } = await tools.rlm_peek({ handle: repo.handle, pattern: "TODO", files_only: true });
const { results } = await tools.llm_query_batched({
  queries: files.map((file) => ({ handle: repo.handle, file, prompt: "List TODOs with line quotes." })),
});
return results;
```

Run slow local worker calls in the background and collect them in a later script:

```js
// script 1
const repo = await tools.rlm_load({ paths: ["src"] });
const { job } = await tools.llm_query({ prompt: "Summarize retry logic", handle: repo.handle, file: "src/client.ts", background: true });
store("job", job);
return { job };
```

```js
// script 2
const { done, pending } = await tools.rlm_wait({ jobs: [load("job")] });
return { done, pending };
```

Have an advisor model review finished work (when `advisor` is configured):

```js
const repo = await tools.rlm_load({ paths: ["src"] });
const answer = "The client retries 429 and 503 responses with exponential backoff.";
return await tools.rlm_advise({
  task: "Which errors does the client retry?",
  work: answer,
  evidence: [{ handle: repo.handle, file: "src/client.ts" }],
});
```

## What it provides

- In-memory handle store for files, globs, and literal text with regex search, line/char slicing, and `.gitignore`-style excludes
- Single and batched worker queries (`llm_query`, `llm_query_batched`) with fixed or adaptive prompt pacing, bounded concurrency, and explicit truncation/empty status
- Bounded, read-only recursive child sessions (`rlm_query`) with scoped handle views and per-depth concurrency limits
- Session-scoped background jobs (`background: true`, `rlm_wait`, `rlm_jobs`) with automatic cleanup on session end
- Top-level advisor review (`rlm_advise`) with verdict-last parsing (`approve`, `revise`, `unclear`) and automatic steering reminders
- Compatibility hook restoring `structuredContent` when tool-result rewriters such as `pi-tscg` replace result text

## Commands and tools

Tools default to `exposure: "codemode"` and return structured values rather than appearing in the model's direct tool list.

| Surface | Purpose |
|---|---|
| `/recurse` | Show active settings, config file sources, warnings, and provider health (`/recurse reset` clears quota/billing pauses) |
| `rlm_load({ paths?, text?, exclude? })` | Load files, globs, or literal text into a handle; skips binaries and common build/vendor directories |
| `rlm_peek({ handle?, pattern? \| file? \| lines? \| chars? \| list_files?, ... })` | Search lines, read a file or slice, or list files without dumping the full handle |
| `llm_query({ prompt, handle?, file?, lines?, chars?, text?, system?, model?, max_tokens?, background? })` | Ask the worker model about selected text |
| `llm_query_batched({ queries, background? })` | Run up to 256 worker queries concurrently under `concurrency` |
| `rlm_query({ task, handle?, file?, lines?, chars?, text?, model?, background? })` | Run a read-only child session one level deeper (no `bash`, `edit`, or `write`) |
| `rlm_handles({ drop? })` | List active handles or drop them to free memory |
| `rlm_wait({ jobs?, any?, timeout_ms? })` | Collect finished background jobs and list pending ones |
| `rlm_jobs({ cancel? })` | List background jobs without collecting them, or cancel running ones |
| `rlm_advise({ task, work, evidence?, focus? })` | Ask the configured `advisor` model to review work (top-level session only) |

See [docs/USAGE.md](./docs/USAGE.md) for patterns, advisor rules, handle scoping, and limits.

## Configuration

No config file is required. Settings are loaded from JSON only (never environment variables), in order:

1. `~/.pi/agent/pi-recurse.json` (`PI_CODING_AGENT_DIR` overrides `~/.pi/agent`)
2. `.pi/pi-recurse.json` in the project directory

Example:

```json
{
  "worker": "llamacpp/flint",
  "concurrency": 2,
  "advisor": "provider/stronger-model"
}
```

Every key is optional. Invalid values and unknown keys warn on startup and keep the previous value. Run `/recurse` to inspect effective settings.

| Key | Default | Meaning |
|---|---|---|
| `worker` | session model | Worker as `"provider/model"` (or `null` for session model). |
| `workerFallback` | `null` | Optional fallback `"provider/model"` for worker/child calls when primary hits a quota or billing limit. Unset falls back to the active session model. |
| `preferLocalSessionModel` | `true` | Use a locally served session model instead of `worker` / `childModel`. Per-call `model` still wins. |
| `workerSystemPrompt` | grounded-answer prompt | Default system prompt for worker calls without `system`. `null` sends none. |
| `concurrency` | `2` | Concurrent worker queries across the recursion tree. |
| `workerMaxTokens` | `512` | Output-token cap per worker call, including reasoning. Per-call `max_tokens` wins. |
| `workerThinking` | `"off"` | Worker reasoning: `off`, `minimal`, `low`, `medium`, `high`. |
| `workerTemperature` | `0` | Worker sampling temperature (`0` to `2`). |
| `maxCalls` | `null` (unlimited) | Optional worker-query cap per Pi process, including children. |
| `maxPromptChars` | `200000` | Absolute maximum physical worker prompt length (context, wrapper, and prompt). |
| `promptPacing` | `"fixed"` | `"fixed"` makes one physical call. `"adaptive"` partitions oversized context and synthesizes results. |
| `adaptiveMinPromptChars` | `1000` | Smallest adaptive request window after a provider input-size rejection. Must not exceed `maxPromptChars`. |
| `adaptiveMaxCalls` | `16` | Physical-call budget for one adaptive `llm_query` operation (`2` to `256`). |
| `adaptiveMaxDepth` | `4` | Maximum adaptive synthesis rounds (`1` to `8`). |
| `maxLoadBytes` | `67108864` (64 MiB) | Maximum input bytes per `rlm_load`. |
| `maxLoadFiles` | `5000` | Maximum files per `rlm_load`. |
| `exposure` | `"codemode"` | Set `"direct"` to expose tools directly in addition to codemode. |
| `steer` | `true` | Add RLM and advisor guidelines to the system prompt and remind before unreviewed answers. |
| `maxDepth` | `2` | Maximum recursion depth; `0` disables `rlm_query`. |
| `childModel` | worker, then session model | Child model as `"provider/model"` (or `null` for fallback). |
| `childThinking` | `"low"` | Child thinking level: `off`, `minimal`, `low`, `medium`, `high`. |
| `childTimeoutMs` | `600000` | Child wall-clock deadline in ms (at most `2147483647`). |
| `childConcurrency` | `1` | Active child sessions per depth (at most `childConcurrency * maxDepth` total). |
| `childMaxTurns` | `8` | Maximum assistant turns per child before cancellation. |
| `advisor` | `null` | Stronger model for `rlm_advise`, as `"provider/model"`. Never falls back to the session model. |
| `advisorFallback` | `null` | Optional fallback `"provider/model"` for `rlm_advise` when `advisor` hits a quota or billing limit. Never self-reviews the session model. |
| `quotaCooldownMs` | `60000` | Base cooldown in ms after a quota/rate-limit error before a single paced probe (`1000` to `900000`, doubles on consecutive failures). |
| `advisorThinking` | `"medium"` | Advisor reasoning: `off`, `minimal`, `low`, `medium`, `high`. |
| `advisorMaxTokens` | `8192` | Output-token cap per review, including reasoning. Truncation is an error. |
| `advisorMaxCalls` | `null` (unlimited) | Optional review cap per Pi process, separate from `maxCalls`. |
| `advisorMaxPromptChars` | `200000` | Maximum review prompt length (task, work, and evidence). |

Model selection order:

- Worker: per-call `model` -> `worker` -> current session model (local session model wins over `worker` when `preferLocalSessionModel` is `true`). On quota/billing limits, falls back to `workerFallback` or the active session model.
- Child: per-call `model` -> `childModel` -> `worker` -> current session model (local session model wins over `childModel` and `worker` when `preferLocalSessionModel` is `true`). On quota/billing limits, falls back to `workerFallback` or the active session model.
- Advisor: `advisor` -> `advisorFallback` (only on quota/billing limits, and never when equal to the session model). If unavailable, reviews pause until cooldown elapses or `/recurse reset` is run.

Models must exist in Pi's registry (`models.json`, built-in providers, or provider extensions).

### Tool-result rewriters

If an extension such as `pi-tscg` rewrites tool-result text and strips `structuredContent`, pi-recurse restores the object from `details` when installed after the rewriter. To avoid depending on hook order, exclude RLM tools in `~/.pi/tscg.json` or `.pi/tscg.json`:

```json
{ "resultExcludeTools": ["edit", "write", "notebook_edit", "notebookedit", "rlm_load", "rlm_peek", "llm_query", "llm_query_batched", "rlm_handles", "rlm_query", "rlm_wait", "rlm_jobs", "rlm_advise"] }
```

## Development

```bash
npm ci
npm run audit:all && npm run lint && npm run typecheck && npm run test:coverage && npm run build && npm run test:package
npm run bench
```

Install a local checkout after building with `pi install /absolute/path/to/pi-recurse`.

- CI enforces 95% statements, 90% branches, 95% functions, and 95% lines across `src/**/*.ts`.
- Property and invariant tests are seeded: run `FUZZ_RUNS=20000 npm test` to search harder, or `FUZZ_SEED=<seed> FUZZ_RUNS=1 npm test` to replay a failure.
- Profile local handle operations with `node --cpu-prof scripts/benchmark.mjs`, or run the opt-in live worker benchmark with `node scripts/bench-worker.mjs provider/model default`.

Contributors and agents should follow [AGENTS.md](./AGENTS.md).

## License

MIT. See [LICENSE](./LICENSE).
