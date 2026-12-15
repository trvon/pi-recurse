# pi-recurse

Recursive Language Model ([RLM](https://arxiv.org/abs/2512.24601)) tools for [Pi](https://pi.dev)'s `codemode`. Load large inputs by handle, search them, and ask a worker model about selected parts.

## Install

```bash
pi install npm:@trevonistrevon/pi-recurse
```

Enable codemode: add `"+codemode"` to `defaultTools` in `~/.pi/agent/settings.json`.

## Usage

Run in codemode:

```js
const repo = await tools.rlm_load({ paths: ["src"] });
const files = await tools.rlm_peek({ handle: repo.handle, pattern: "TODO", files_only: true });
return files;
```

The input stays in memory, outside the model's context. Scripts read ranges or files, send selected text to a worker model, and combine the answers. Only script output reaches the main model. The worker can be local or use the session's provider.

pi-recurse uses Pi's existing codemode, with no separate REPL or mode. For tasks that need their own search loop, `rlm_query` starts a read-only child session with codemode and the same RLM tools.

See [docs/USAGE.md](docs/USAGE.md) for examples and limits.

## Tools

Tools are codemode-only by default (`exposure: "codemode"`). They return structured values and do not appear in the model's direct tool list.

| Tool | Result |
|---|---|
| `rlm_load({ paths?, text?, exclude? })` | Load paths, globs or literal text. Return `{ handle, files, lines, chars, bytes, skipped, unmatched }`. Skip binary files, and `node_modules`, `.git`, `dist`, `build`, `build-*`, `.venv` and `__pycache__` below the directory a path or glob starts from. Names starting with a dot are skipped unless named. `exclude` globs are relative to the working directory, also for files outside it or named directly; one without a slash applies at any depth. Fail when nothing matches. |
| `rlm_peek({ handle?, pattern? \| file? \| lines? \| chars? \| list_files?, ... })` | Search lines, read a file or range, or list files. With `file`, `lines` and `chars` count within that file, as do the line numbers of matches. No selector returns a file list and hint, not the whole input. `max_chars` clips file/range text, not regex matches. `grep`, `regex`, `query` and `search` alias `pattern`. |
| `llm_query({ prompt, handle?, file?, lines?, chars?, text?, system?, model?, max_tokens? })` | Ask the worker about selected text. Return `{ text, model, stop_reason, truncated, empty, duration_ms, input_tokens?, output_tokens?, error? }`. |
| `llm_query_batched({ queries: [...] })` | Run worker queries up to `concurrency`. Return the same status/usage fields in ordered results with per-item errors; report progress. |
| `rlm_query({ task, handle?, file?, lines?, chars?, text?, model? })` | Run a child session one level deeper. Return `{ answer, depth, model, handle? }`. Children have no `bash`, `edit` or `write`. Unavailable at `maxDepth`. |
| `rlm_handles({ drop? })` | List handles or drop them to free memory. |
| `rlm_wait({ jobs?, any?, timeout_ms? })` | Collect background jobs. Return `{ done, pending }`; each done item's `result` is what the call would have returned. Pending jobs keep running. |
| `rlm_jobs({ cancel? })` | List background jobs without collecting them, or cancel running ones. |
| `rlm_advise({ task, work, evidence?, focus? })` | Have the `advisor` model review work. Return `{ verdict, advice, model, calls_left? }`; `verdict` is `approve`, `revise` or `unclear`. Only in the top-level session, and only when `advisor` is set. The model is told to use it; see [Advisor](docs/USAGE.md#advisor). |

`llm_query`, `llm_query_batched` and `rlm_query` take `background: true` to return `{ job }` at once. The model can keep working (read files, search, plan) while a slow worker runs, then collect the answers with `rlm_wait`. Jobs end with their session; before the agent finishes, pi-recurse reminds it once of jobs it has not collected.

## Configuration

No file is required. Worker queries use the current session model unless overridden. When the session model is served locally (llama.cpp, Ollama, LM Studio, vLLM and similar on this machine or the local network), workers and children use it even if `worker` or `childModel` is set: it is already loaded, and a different local model would have to be loaded next to it. Set `preferLocalSessionModel` to `false` to always use the configured models.

Files, in load order:

1. `~/.pi/agent/pi-recurse.json`
2. `.pi/pi-recurse.json` in the project, overriding global settings

For a local worker:

```json
{
  "worker": "llamacpp/flint",
  "concurrency": 2
}
```

Every key is optional.

| Key | Default | Meaning |
|---|---|---|
| `worker` | session model | Worker as `"provider/model"`. |
| `preferLocalSessionModel` | `true` | Use a locally served session model instead of `worker` / `childModel`. Local means a base URL on loopback, a private or link-local address, or a `.local` name. Per-call `model` always wins. |
| `workerSystemPrompt` | grounded-answer prompt | System prompt for worker calls without their own `system`: answer only from the context, quote evidence with file paths, reply `NONE` when absent. `null` sends none. |
| `concurrency` | `2` | Concurrent worker queries across the recursion tree; not child sessions. |
| `workerMaxTokens` | `512` | Output-token cap per worker call, including reasoning. Per-call `max_tokens` wins. |
| `workerThinking` | `"off"` | Worker reasoning: `off`, `minimal`, `low`, `medium`, `high`; mapped by Pi where the model/provider supports it. |
| `workerTemperature` | `0` | Worker sampling temperature, from `0` to `2` (provider support varies). |
| `maxCalls` | `500` | Attempted worker-query budget per Pi process, including children; not child-agent turns. Queued cancellations cost no calls. |
| `maxPromptChars` | `200000` | Maximum sub-query length: context, wrapper and prompt. |
| `maxLoadBytes` | `67108864` (64 MiB) | Maximum input bytes per load. |
| `maxLoadFiles` | `5000` | Maximum paths per file load. |
| `exposure` | `"codemode"` | Set `"direct"` to list tools directly to the model too. |
| `steer` | `true` | Add an RLM-use guideline when codemode or the direct RLM tools are active, and have the model get its work reviewed when `advisor` is set. |
| `maxDepth` | `2` | Maximum recursion depth; `0` disables `rlm_query`. |
| `childModel` | worker, then session model | Child model as `"provider/model"`. |
| `childThinking` | `"low"` | Child thinking level: `off`, `minimal`, `low`, `medium`, `high`. |
| `childTimeoutMs` | `600000` | At most `2147483647`. Child deadline including resource/session initialization, after acquiring a child slot. |
| `childConcurrency` | `1` | Active child sessions **per depth**, shared across the tree; separate levels avoid parent/descendant deadlock. |
| `childMaxTurns` | `8` | Maximum assistant turns per child before cancellation. |
| `advisor` | none | Stronger model for `rlm_advise`, as `"provider/model"`. Unset or `null`: no `rlm_advise` tool. |
| `advisorThinking` | `"medium"` | Advisor reasoning: `off`, `minimal`, `low`, `medium`, `high`. |
| `advisorMaxTokens` | `8192` | Output-token cap per review, including reasoning. A review cut off here is an error. |
| `advisorMaxCalls` | unlimited (`null`) | Optional review cap per Pi process, separate from `maxCalls`. |
| `advisorMaxPromptChars` | `200000` | Maximum review length: task, work and evidence. |

Model selection order:

- Worker: per-call `model` → `worker` → current session model.
- Child: per-call `model` → `childModel` → `worker` → current session model.
- Advisor: `advisor` only. It never falls back to another model.

Models must exist in Pi's registry: built-in providers, `models.json`, or provider extensions. pi-recurse does not download models. Model IDs can contain slashes, such as `openrouter/vendor/model`. Set `worker` or `childModel` to `null` to clear that setting and restore its fallback chain.

Settings come from JSON, not environment variables. `PI_CODING_AGENT_DIR` changes the global file's directory. Invalid values and unknown keys produce a warning and leave the earlier value in place. Run `/recurse` to see effective settings and source files.

Children share underlying input storage and the worker budget, but see only their assigned input and their own allocations. Their default handle is the assigned input (or their latest explicit load); borrowed input cannot be dropped. Child allocations and temporary slices are cleaned up on return. Sliced results do not return the now-expired handle. This scopes handles, not filesystem access: children remain read-only, not sandboxed.

`childConcurrency` limits siblings at each depth. A global limit of one would deadlock a parent awaiting a descendant. At most `childConcurrency × maxDepth` child sessions can be active. Worker calls use a separate limiter. If main/child sessions and workers use one local server, leave spare slots for agent turns. More concurrent requests do not necessarily increase GPU throughput; measure first.

Worker defaults favor bounded extraction rather than long reasoning. Check `truncated`, `empty` and `error` before using results. An empty length-limited completion includes an explicit error; partial text remains marked truncated. There are no automatic retries. Raise the configured reasoning/output budget deliberately for harder tasks, and ask for an explicit sentinel such as `NONE` when there are no matches. `duration_ms` includes queue wait; `stop_reason: "unknown"` means the provider omitted it.

## Tool-result rewriters

Extensions such as pi-tscg can replace tool-result text and cause Pi to drop `structuredContent`. Scripts then receive text instead of an object. pi-recurse restores the object from `details` in its `tool_result` hook if that hook runs after the rewriter. Install pi-recurse after the rewriter for that order. Extensions loaded with `-e` run first.

Tools also accept text containing a known handle ID and default to the latest handle. To avoid depending on hook order, exclude RLM tools from result rewriting. For pi-tscg, set this in `~/.pi/tscg.json` or `.pi/tscg.json`:

```json
{ "resultExcludeTools": ["edit", "write", "notebook_edit", "notebookedit", "rlm_load", "rlm_peek", "llm_query", "llm_query_batched", "rlm_handles", "rlm_query", "rlm_wait", "rlm_jobs", "rlm_advise"] }
```

## Development

```bash
npm ci
npm run audit:all && npm run lint && npm run typecheck && npm run test:coverage && npm run build && npm run test:package
npm run bench
```

After building, install a local checkout with `pi install /absolute/path/to/pi-recurse`.

Coverage includes all `src/**/*.ts`. CI requires 95% statements, 90% branches, 95% functions and 95% lines. HTML, JSON and LCOV reports are in `coverage/`. Integration tests run the real SDK with scripted models; tests make no model requests. Property tests are seeded: `FUZZ_RUNS=20000` searches harder, `FUZZ_SEED=<seed> FUZZ_RUNS=1` replays a failure.

`npm run bench` measures local handle operations. For an **opt-in live worker benchmark** using configured model credentials, build then run `node scripts/bench-worker.mjs provider/model default`. Compare with `baseline` to reproduce the previous unbounded generation behavior; both runs cancel after 60 seconds. This is not part of tests and does not change configuration. To collect a CPU profile of handle operations after building:

```bash
node --cpu-prof scripts/benchmark.mjs
```

## License

MIT
