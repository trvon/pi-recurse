import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { ChildRequest } from "../src/child.js";
import { type RecurseConfigFile, resolveConfig } from "../src/config.js";
import { HandleStore } from "../src/handles.js";
import { JobStore } from "../src/jobs.js";
import { LOAD_GUIDELINES, registerTools, restoreStructuredResults, steeringGuideline } from "../src/tools.js";
import { Worker } from "../src/worker.js";

const cfg = (file: RecurseConfigFile) => resolveConfig([{ source: "test", data: file }]).config;

interface Registered {
  name: string;
  exposure?: string;
  prepareArguments?: (args: unknown) => unknown;
  outputSchema?: TSchema;
  execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: ((u: { details: unknown }) => void) | undefined, ctx: unknown) => Promise<{ structuredContent?: unknown; details?: unknown; content: { text: string }[] }>;
}

function setup(env: RecurseConfigFile = { worker: "llamacpp/flint" }, depth = 0, childError?: Error) {
  const tools = new Map<string, Registered>();
  const pi = { registerTool: (t: Registered) => tools.set(t.name, t) } as unknown as ExtensionAPI;
  const config = cfg(env);
  const store = new HandleStore();
  const children: (ChildRequest & { seen: string })[] = [];
  const runChild = async (req: ChildRequest) => {
    // record what the child would see before the parent drops any slice handle
    const seen = req.handles.length ? req.store.get(req.store.resolve()).text : "";
    const childOwned = req.store.loadText("child allocation").handle;
    expect(req.store.drop(req.handles[0]?.handle ?? "missing")).toBe(false);
    expect(req.store.get(childOwned).text).toBe("child allocation");
    children.push({ ...req, seen });
    if (childError) throw childError;
    return { answer: `child@${req.depth}: ${req.task}`, depth: req.depth };
  };
  registerTools(pi, { store, worker: new Worker(config), config, depth, runChild, jobs: new JobStore() });
  const prompts: string[] = [];
  const ctx = {
    cwd: process.cwd(),
    model: undefined,
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      streamSimple(_m: unknown, c: { messages: { content: string }[] }, options?: { signal?: AbortSignal }) {
        return { result: async () => {
        const p = c.messages[0]?.content ?? "";
        prompts.push(p);
        if (p.includes("HANG")) {
          return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        }
        if (p.includes("FAIL")) return { content: [], stopReason: "error", errorMessage: "worker down" };
        if (p.includes("Synthesize the partial worker results") && p.includes("SYNTH_PARTIAL")) {
          return { content: [{ type: "text", text: "partial final" }], stopReason: "length" };
        }
        if (p === "EMPTY_LENGTH") return { content: [], stopReason: "length", usage: { input: 1, output: 512 } };
        if (p === "PARTIAL") return { content: [{ type: "text", text: "part" }], stopReason: "length" };
        if (p === "EMPTY_STOP") return { content: [], stopReason: "stop" };
        if (p === "WITH_USAGE") return { content: [{ type: "text", text: "ok" }], usage: { input: 0, output: 12 } };
        return { content: [{ type: "text", text: `len=${p.length}` }] };
        } };
      },
    },
  };
  const updates: unknown[] = [];
  const call = async (name: string, params: unknown) => {
    const t = tools.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    // pi runs prepareArguments before schema validation
    const result = await t.execute("id", t.prepareArguments ? t.prepareArguments(params) : params, undefined, (u) => updates.push(u.details), ctx);
    // without a schema, codemode scripts get the summary text instead of the value
    if (!t.outputSchema) throw new Error(`${name} has no outputSchema`);
    expect(Check(t.outputSchema, result.structuredContent)).toBe(true);
    return result;
  };
  return { tools, call, prompts, store, children, updates };
}

describe("registered tools", () => {
  it("exposes incomplete/empty status and usage consistently in single and batched queries", async () => {
    const { call } = setup();
    const single = await call("llm_query", { prompt: "EMPTY_LENGTH" });
    expect(single.structuredContent).toMatchObject({ text: "", truncated: true, empty: true, stop_reason: "length", output_tokens: 512, error: expect.any(String), duration_ms: expect.any(Number) });
    expect(single.content[0]?.text).toContain("without an answer");
    expect((await call("llm_query", { prompt: "PARTIAL" })).content[0]?.text).toContain("[truncated]");
    const empty = await call("llm_query", { prompt: "EMPTY_STOP" });
    expect(empty.structuredContent).toMatchObject({ truncated: false, empty: true });
    expect(empty.structuredContent).not.toHaveProperty("error");
    expect(empty.content[0]?.text).toContain("empty completion");
    const batch = (await call("llm_query_batched", { queries: [{ prompt: "EMPTY_LENGTH" }, { prompt: "WITH_USAGE" }] })).structuredContent;
    expect(batch).toMatchObject({ results: [single.structuredContent && { error: expect.any(String), output_tokens: 512, stop_reason: "length" }, { input_tokens: 0, output_tokens: 12 }] });
  });

  it("rejects conflicting context/peek/load selectors", async () => {
    const { call } = setup();
    const { handle } = (await call("rlm_load", { text: "input" })).structuredContent as { handle: string };
    await expect(call("rlm_load", { text: "", paths: ["src"] })).rejects.toThrow(/only one/);
    await expect(call("rlm_peek", { pattern: "input", lines: { start: 1, count: 1 } })).rejects.toThrow(/only one/);
    await expect(call("rlm_peek", { files_only: true })).rejects.toThrow(/requires pattern/);
    await expect(call("llm_query", { prompt: "q", text: "", handle })).rejects.toThrow(/text cannot/);
    await expect(call("llm_query", { prompt: "q", lines: { start: 1, count: 1 }, chars: { start: 0, end: 2 } })).rejects.toThrow(/only one/);
    await expect(call("rlm_query", { task: "q", text: "x", lines: { start: 1, count: 1 } })).rejects.toThrow(/only one/);
  });

  it("teaches selection and one combined query before batching with a structured peek recipe", () => {
    expect(LOAD_GUIDELINES.join(" ")).toContain("const { files } = await tools.rlm_peek");
    expect(LOAD_GUIDELINES.join(" ")).toContain("store/load");
    const guidance = steeringGuideline("codemode");
    expect(guidance.indexOf("combined tools.llm_query")).toBeLessThan(guidance.indexOf("tools.llm_query_batched"));
    expect(guidance).toContain("not automatically per file");
  });
  it("registers codemode-only tools by default, and rlm_query only below max depth", () => {
    const { tools } = setup();
    expect([...tools.keys()]).toEqual(["rlm_load", "rlm_peek", "llm_query", "llm_query_batched", "rlm_handles", "rlm_wait", "rlm_jobs", "rlm_query"]);
    expect(setup(undefined, 2).tools.has("rlm_query")).toBe(false);
    expect(setup({ maxDepth: 0 }).tools.has("rlm_query")).toBe(false);
    expect([...tools.values()].every((t) => t.exposure === "codemode")).toBe(true);
    expect(setup({ exposure: "direct" }).tools.get("rlm_load")?.exposure).toBe("direct");
  });

  it("keeps fixed query output unchanged and reports optional adaptive pacing with a valid schema", async () => {
    const fixed = setup();
    expect((await fixed.call("llm_query", { prompt: "q", text: "small" })).structuredContent).not.toHaveProperty("pacing");

    const adaptive = setup({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    });
    const result = (await adaptive.call("llm_query", { prompt: "q", text: "x".repeat(2200) })).structuredContent;
    expect(result).toMatchObject({ pacing: { mode: "adaptive", calls: expect.any(Number), synthesis_depth: 1 } });
    expect((result as { pacing: { calls: number } }).pacing.calls).toBeGreaterThan(1);

    const batch = (await adaptive.call("llm_query_batched", {
      queries: [{ prompt: "a", text: "x".repeat(1200) }, { prompt: "b", text: "y".repeat(1200) }],
    })).structuredContent as { results: { pacing?: { calls: number } }[] };
    expect(batch.results).toHaveLength(2);
    expect(batch.results.every((item) => (item.pacing?.calls ?? 0) > 1)).toBe(true);

    const partial = await adaptive.call("llm_query", { prompt: "SYNTH_PARTIAL", text: "x".repeat(2200) });
    expect(partial.structuredContent).toMatchObject({ text: "partial final", truncated: true, stop_reason: "length" });
    const partialBatch = (await adaptive.call("llm_query_batched", {
      queries: [{ prompt: "SYNTH_PARTIAL", text: "x".repeat(2200) }],
    })).structuredContent as { results: Record<string, unknown>[] };
    expect(partialBatch.results[0]).toMatchObject({ text: "partial final", truncated: true, stop_reason: "length" });
  });

  it("loads, peeks and queries with structured results", async () => {
    const { call, prompts } = setup();
    const load = (await call("rlm_load", { text: "alpha\nbeta\ngamma" })).structuredContent as { handle: string; lines: number };
    expect(load.lines).toBe(3);

    const peek = (await call("rlm_peek", { handle: load.handle, lines: { start: 2, count: 1 } })).structuredContent as { text: string };
    expect(peek.text).toBe("beta");

    const grep = (await call("rlm_peek", { handle: load.handle, grep: "^g" })).structuredContent as { matches: { text: string }[] };
    expect(grep.matches.map((m) => m.text)).toEqual(["gamma"]);

    const q = (await call("llm_query", { prompt: "count", handle: load.handle, lines: { start: 1, count: 1 } })).structuredContent as { text: string; model: string };
    expect(q.model).toBe("llamacpp/flint");
    expect(prompts[0]).toBe("<context>\nalpha\n</context>\n\ncount");
  });

  it("batches queries, reports per-item failures and progress", async () => {
    const { call, updates } = setup();
    const r = (await call("llm_query_batched", { queries: [{ prompt: "a" }, { prompt: "FAIL" }, { prompt: "c", text: "ctx" }] })).structuredContent as {
      results: { text?: string; error?: string }[];
    };
    expect(r.results[0]?.text).toBe("len=1");
    expect(r.results[1]?.error).toMatch(/worker down/);
    expect(r.results[2]?.text).toBeDefined();
    expect(updates).toContainEqual({ done: 3, total: 3 });
  });

  it("clips large peeks", async () => {
    const { call } = setup();
    const load = (await call("rlm_load", { text: "x".repeat(5000) })).structuredContent as { handle: string };
    const peek = (await call("rlm_peek", { handle: load.handle, chars: { start: 0, end: 5000 }, max_chars: 100 })).structuredContent as { text: string; chars: number };
    expect(peek.chars).toBe(5000);
    expect(peek.text).toContain("4900 more chars");
  });

  it("never dumps a whole handle when no selector is given", async () => {
    const { call } = setup();
    const load = (await call("rlm_load", { text: "secret ".repeat(1000) })).structuredContent as { handle: string };
    const peek = (await call("rlm_peek", { handle: load.handle })).structuredContent as { hint: string; chars: number; text?: string };
    expect(peek.text).toBeUndefined();
    expect(peek.chars).toBe(7000);
    expect(peek.hint).toMatch(/pattern/);
  });

  it("accepts regex/grep/query as aliases for pattern, and returns matching files", async () => {
    const { call } = setup();
    const load = (await call("rlm_load", { paths: ["src/*.ts"] })).structuredContent as { handle: string };
    for (const alias of ["regex", "grep", "query"]) {
      const r = (await call("rlm_peek", { handle: load.handle, [alias]: "class Limiter" })).structuredContent as { matches: { file: string }[] };
      expect(r.matches.map((m) => m.file)).toEqual([join("src", "limiter.ts")]);
    }
    const files = (await call("rlm_peek", { handle: load.handle, pattern: "pi\\.registerTool\\(", files_only: true })).structuredContent as { files: string[] };
    expect(files.files).toEqual([join("src", "tools.ts")]);
  });

  it("rlm_query passes a handle to a child one level deeper", async () => {
    const { call, children } = setup();
    const load = (await call("rlm_load", { text: "a\nb\nc" })).structuredContent as { handle: string };
    const r = (await call("rlm_query", { task: "find b", handle: load.handle })).structuredContent as { answer: string; depth: number; model: string };
    expect(r).toMatchObject({ answer: "child@1: find b", depth: 1, model: "llamacpp/flint" });
    expect(children[0]?.handles[0]?.handle).toBe(load.handle);
    expect(children[0]?.seen).toBe("a\nb\nc");
  });

  it("rlm_query turns a slice into a private handle and drops it afterwards", async () => {
    const { call, children, store } = setup({ worker: "llamacpp/flint", childModel: "local/small" });
    const load = (await call("rlm_load", { text: "a\nb\nc" })).structuredContent as { handle: string };
    const r = (await call("rlm_query", { task: "t", handle: load.handle, lines: { start: 2, count: 2 } })).structuredContent as { model: string; handle: string };
    expect(r.model).toBe("local/small");
    expect(children[0]?.seen).toBe("b\nc");
    expect(r).not.toHaveProperty("handle");
    expect(store.list().map((h) => h.handle)).toEqual([load.handle]);
    await call("rlm_query", { task: "plain", text: "literal" });
    expect(children[1]?.seen).toBe("literal");
  });

  it("rlm_handles lists and drops handles", async () => {
    const { call } = setup();
    const a = (await call("rlm_load", { text: "one" })).structuredContent as { handle: string };
    const b = (await call("rlm_load", { text: "two" })).structuredContent as { handle: string };
    const r = (await call("rlm_handles", { drop: [a.handle, "nope"] })).structuredContent as { handles: { handle: string }[]; dropped: string[] };
    expect(r.dropped).toEqual([a.handle]);
    expect(r.handles.map((h) => h.handle)).toEqual([b.handle]);
  });

  it("defaults to the latest handle and accepts result objects or rewritten text as handles", async () => {
    const { call, prompts, children } = setup();
    const load = (await call("rlm_load", { text: "one\ntwo" })).structuredContent as { handle: string };
    const peek = (await call("rlm_peek", { lines: { start: 2, count: 1 } })).structuredContent as { text: string };
    expect(peek.text).toBe("two");
    const obj = (await call("rlm_peek", { handle: load, pattern: "one" })).structuredContent as { matches: unknown[] };
    expect(obj.matches).toHaveLength(1);
    const txt = (await call("rlm_peek", { handle: `Handle ${load.handle}: 0 files`, lines: { start: 1, count: 1 } })).structuredContent as { text: string };
    expect(txt.text).toBe("one");
    await call("llm_query", { prompt: "q", lines: { start: 1, count: 1 } });
    expect(prompts.at(-1)).toContain("<context>\none\n</context>");
    await call("llm_query_batched", { queries: [{ prompt: "q", handle: load, lines: { start: 2, count: 1 } }] });
    expect(prompts.at(-1)).toContain("<context>\ntwo\n</context>");
    await call("rlm_query", { task: "t" });
    expect(children[0]?.handles[0]?.handle).toBe(load.handle);
  });

  it("rejects oversized literal loads by UTF-8 bytes", async () => {
    const { call, store } = setup({ maxLoadBytes: 1024 });
    await expect(call("rlm_load", { text: "😀".repeat(257) })).rejects.toThrow(/exceeds 1024 bytes/);
    expect(store.list()).toHaveLength(0);
    await expect(call("rlm_load", {})).rejects.toThrow(/give paths or text/);
  });

  it("omits absent usage fields and emits numeric usage when supplied", async () => {
    const { call } = setup();
    const missing = (await call("llm_query", { prompt: "q" })).structuredContent;
    expect(missing).not.toHaveProperty("input_tokens");
    expect(missing).not.toHaveProperty("output_tokens");
    expect((await call("llm_query", { prompt: "WITH_USAGE" })).structuredContent).toMatchObject({ input_tokens: 0, output_tokens: 12 });
  });

  it("does not leak private slices when model selection or a child fails", async () => {
    const { call, store } = setup(undefined, 0, new Error("child failed"));
    await expect(call("rlm_query", { task: "q", text: "private", model: "invalid" })).rejects.toThrow(/provider\/model/);
    expect(store.list()).toHaveLength(0);
    await expect(call("rlm_query", { task: "q", text: "private" })).rejects.toThrow("child failed");
    expect(store.list()).toHaveLength(0);
  });

  it("supports file/char context, listing, and missing matching paths", async () => {
    const { call, prompts } = setup();
    await call("rlm_load", { paths: ["src/limiter.ts"] });
    expect((await call("rlm_peek", { list_files: true })).structuredContent).toMatchObject({ files: [{ path: join("src", "limiter.ts") }] });
    const file = (await call("rlm_peek", { file: "limiter.ts" })).structuredContent as { text: string };
    await call("llm_query", { prompt: "q", file: "limiter.ts" });
    expect(prompts.at(-1)).toContain(file.text);
    await call("llm_query", { prompt: "q", chars: { start: 0, end: 3 } });
    expect(prompts.at(-1)).toContain("<context>\n===\n</context>");
    expect((await call("rlm_peek", { pattern: "IMPOSSIBLE_PATTERN", files_only: true })).structuredContent).toEqual({ files: [] });
    const noHandle = setup();
    await noHandle.call("rlm_query", { task: "q" });
    expect(noHandle.children[0]?.handles).toEqual([]);
  });

  it("reads lines and chars within the file when both are given, matching grep's line numbers", async () => {
    const { call, prompts, children } = setup();
    const load = (await call("rlm_load", { paths: ["src/config.ts", "src/limiter.ts"] })).structuredContent;
    const { matches } = (await call("rlm_peek", { handle: load, pattern: "class Limiter" })).structuredContent as { matches: { file: string; line: number; text: string }[] };
    const { file, line, text } = matches[0] ?? { file: "", line: 0, text: "" };
    const at = { file, lines: { start: line, count: 1 } };
    expect((await call("rlm_peek", at)).structuredContent).toEqual({ text, chars: text.length });
    await call("llm_query", { prompt: "q", ...at });
    expect(prompts.at(-1)).toBe(`<context>\n${text}\n</context>\n\nq`);
    await call("rlm_query", { task: "t", ...at });
    expect(children[0]?.seen).toBe(text);
    expect((await call("rlm_peek", { file, chars: { start: 0, end: 7 } })).structuredContent).toEqual({ text: "/** Run", chars: 7 });
    await expect(call("rlm_peek", { lines: { start: 1, count: 1 }, chars: { start: 0, end: 1 } })).rejects.toThrow(/only one of/);
  });

  it("reports patterns that matched nothing", async () => {
    const { call } = setup();
    const r = await call("rlm_load", { paths: ["src/limiter.ts", "scr/*.ts"] });
    expect(r.structuredContent).toMatchObject({ files: 1, unmatched: ["scr/*.ts"] });
    expect(r.content[0]?.text).toContain("no files match scr/*.ts");
    await expect(call("rlm_load", { paths: ["scr"] })).rejects.toThrow(/no files match scr/);
  });

  it("rlm_query accepts prompt or question as aliases for task", async () => {
    const { call, children } = setup();
    await call("rlm_query", { prompt: "via prompt", text: "x" });
    await call("rlm_query", { question: "via question", text: "y" });
    expect(children.map((c) => c.task)).toEqual(["via prompt", "via question"]);
  });
});

describe("restoreStructuredResults", () => {
  type Handler = (e: Record<string, unknown>) => unknown;
  const hook = () => {
    let handler: Handler | undefined;
    restoreStructuredResults({ on: (_: string, h: Handler) => (handler = h) } as unknown as ExtensionAPI);
    if (!handler) throw new Error("no handler");
    return handler;
  };

  it("puts back structured content that a result rewriter dropped", () => {
    const h = hook();
    // what pi passes on after a hook such as pi-tscg replaced the text content
    expect(h({ toolName: "rlm_load", isError: false, content: [{ type: "text", text: "Handle ab12" }], details: { handle: "ab12" } })).toEqual({
      structuredContent: { handle: "ab12" },
    });
  });

  it("preserves real worker status and peek data after text-only rewriting", async () => {
    const h = hook();
    const { call, tools } = setup();
    await call("rlm_load", { text: "context" });
    for (const [toolName, args] of [
      ["llm_query", { prompt: "EMPTY_LENGTH" }],
      ["llm_query_batched", { queries: [{ prompt: "WITH_USAGE" }] }],
      ["rlm_peek", { lines: { start: 1, count: 1 } }],
      ["rlm_handles", {}],
    ] as const) {
      const result = await call(toolName, args);
      const restored = h({ toolName, isError: false, content: [{ type: "text", text: "rewritten" }], details: result.details }) as { structuredContent: unknown };
      expect(restored.structuredContent).toEqual(result.structuredContent);
      expect(Check(tools.get(toolName)?.outputSchema as TSchema, restored.structuredContent)).toBe(true);
    }
  });

  it("leaves intact results, errors and other tools alone", () => {
    const h = hook();
    expect(h({ toolName: "rlm_load", isError: false, details: { handle: "a" }, structuredContent: { handle: "a" } })).toBeUndefined();
    expect(h({ toolName: "rlm_load", isError: true, details: { handle: "a" } })).toBeUndefined();
    expect(h({ toolName: "bash", isError: false, details: { x: 1 } })).toBeUndefined();
  });
});

describe("background jobs", () => {
  it("starts llm_query, llm_query_batched and rlm_query in the background and collects them with rlm_wait", async () => {
    const { call, children } = setup();
    const load = (await call("rlm_load", { text: "alpha\nbeta" })).structuredContent as { handle: string };
    const one = (await call("llm_query", { prompt: "q", handle: load.handle, background: true })).structuredContent as { job: string; status: string; model: string };
    expect(one).toMatchObject({ status: "running", model: "llamacpp/flint" });
    const batch = (await call("llm_query_batched", { queries: [{ prompt: "a" }, { prompt: "FAIL" }], background: true })).structuredContent as { job: string };
    const child = (await call("rlm_query", { task: "trace it", background: true })).structuredContent as { job: string };

    // rlm_wait accepts the start results themselves
    const r = (await call("rlm_wait", { jobs: [one, batch, child] })).structuredContent as { done: { job: string; result: Record<string, unknown> }[]; pending: unknown[] };
    expect(r.pending).toEqual([]);
    const byJob = Object.fromEntries(r.done.map((d) => [d.job, d.result]));
    expect(byJob[one.job]).toMatchObject({ text: expect.stringMatching(/^len=/), truncated: false });
    expect((byJob[batch.job] as { results: unknown[] }).results).toEqual([expect.objectContaining({ text: "len=1" }), { error: "worker llamacpp/flint failed: worker down" }]);
    expect(byJob[child.job]).toMatchObject({ answer: "child@1: trace it", depth: 1, model: "llamacpp/flint" });
    expect(children).toHaveLength(1);
  });

  it("cancels adaptive background batches without leaking their workflow or limiter slot", async () => {
    const { call } = setup({
      worker: "llamacpp/flint", promptPacing: "adaptive", concurrency: 1, maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    });
    const started = (await call("llm_query_batched", {
      queries: [
        { prompt: "HANG", text: "x".repeat(1800) },
        { prompt: "HANG", text: "y".repeat(1800) },
      ],
      background: true,
    })).structuredContent as { job: string };
    expect((await call("rlm_jobs", { cancel: [started.job] })).structuredContent).toMatchObject({ cancelled: [started.job] });
    const waited = (await call("rlm_wait", { jobs: [started.job] })).structuredContent as { done: { status: string; error?: string }[] };
    expect(waited.done).toEqual([expect.objectContaining({ status: "cancelled", error: "cancelled" })]);
    await expect(call("llm_query", { prompt: "after cancellation" })).resolves.toMatchObject({ structuredContent: { text: expect.any(String) } });
  });

  it("validates context and model before starting, lists and cancels jobs", async () => {
    const { call } = setup();
    await expect(call("llm_query", { prompt: "q", text: "x", file: "a", background: true })).rejects.toThrow("give only one of");
    await expect(call("llm_query", { prompt: "q", model: "nope", background: true })).rejects.toThrow("provider/model");
    const started = (await call("llm_query", { prompt: "q", background: true })).structuredContent as { job: string };
    const listed = (await call("rlm_jobs", {})).structuredContent as { jobs: { job: string }[] };
    expect(listed.jobs.map((j) => j.job)).toContain(started.job);
    await call("rlm_wait", { job: started.job });
    expect(((await call("rlm_jobs", {})).structuredContent as { jobs: unknown[] }).jobs).toEqual([]);
  });

  it("tells codemode scripts how to fire and collect", () => {
    expect(steeringGuideline("codemode")).toContain("background: true");
    expect(steeringGuideline("codemode")).toContain("tools.rlm_wait");
    expect(LOAD_GUIDELINES.join("\n")).toContain("rlm_wait");
  });
});
