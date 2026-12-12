# pi-recurse development guide

## Purpose

pi-recurse is a Pi extension that adds Recursive Language Model (RLM) tools for Pi's `codemode`: `rlm_load`, `rlm_peek`, `llm_query`, `llm_query_batched`, `rlm_handles`, the recursive `rlm_query`, and `rlm_wait` / `rlm_jobs` for calls started with `background: true`. Large input is held by handle in the extension; codemode scripts explore it and fan out sub-queries to a worker model.

Stack: strict TypeScript, ES2022, TypeBox, Vitest, and Biome. Targets `@earendil-works/pi-coding-agent` >= 1.4.

## Source map

```text
src/index.ts     extension entry point and public exports
src/config.ts    config files (~/.pi/agent/pi-recurse.json, .pi/pi-recurse.json) and defaults
src/handles.ts   in-memory handle store: load, ranges, grep
src/worker.ts    worker model calls: model resolution, budget, concurrency
src/advisor.ts   rlm_advise reviews by a stronger model: prompt, verdict parsing, own budget
src/guide.ts     system prompt guidelines, and the reminder to get work reviewed before finishing
src/limiter.ts   FIFO concurrency limiter
src/jobs.ts      background jobs per session: start, wait, cancel, dispose
src/tools.ts     model-facing tool definitions
src/child.ts     rlm_query sub-agent: in-process SDK session with codemode and the tools one level deeper
```

## Rules

- Tools default to `exposure: "codemode"` and return `structuredContent` matching their `outputSchema`; keep both in sync. Without an `outputSchema`, scripts get the summary text instead of the value; `test/integration.test.ts` checks this in a real session.
- Never return a whole handle by default: peeks are capped, and sub-query prompts are bounded by `maxPromptChars`.
- `rlm_query` children share the parent's handle store and worker (budget, concurrency); `runChild` is injected into `registerTools` so tests never start real sessions.
- Background jobs belong to one session's `JobStore`: the root store is disposed on `session_shutdown`, a child's when `runChild` returns. Never let a job outlive its session.
- `rlm_advise` exists only when `advisor` is set, and never falls back to another model. An empty, truncated or verdict-less reply must never read as approval.
- `src/handles.ts` walks directories itself: excludes of Node's `glob` fail when the root has glob characters or the pattern is absolute.
- Reminders from `agent_before_settle` reset on `before_agent_start`, never `agent_start`: the continuation they request fires `agent_start` too.
- Children stay read-only (`CHILD_EXCLUDED_TOOLS`) and load no extensions, skills or context files besides codemode and pi-recurse. `shareProviders` gives them the parent's extension-registered model providers.
- Model calls go through `ctx.modelRegistry` only; no direct HTTP clients or API keys in this package.
- Keep `scripts/package-smoke.mjs` working with both npm <= 11 (array) and npm 12 (object) `npm pack --json` output.

- Configuration comes from the JSON files only, not environment variables. New settings get a default in `DEFAULTS`, validation in `resolveConfig`, and a row in the README table.

## Checks

```bash
npm run lint && npm run typecheck && npm test && npm run build && npm run test:package
```

Commits follow Conventional Commits (release-please builds the changelog).

## Releases

release-please opens a release PR from Conventional Commits on `main` (the workflows also support `master`); merging it tags the release and the `npm-publish` job publishes with provenance using the `NPM_TOKEN` repository secret. The first-release `release-as` override was removed after v0.1.0; subsequent versions are calculated from commits.
