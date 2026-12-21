import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADVISOR_SYSTEM_PROMPT, createAdvisor, parseVerdict } from "../src/advisor.js";
import { type RecurseConfigFile, resolveConfig } from "../src/config.js";
import { HandleStore } from "../src/handles.js";
import { JobStore } from "../src/jobs.js";
import { advisorGuideline, registerTools, TOOL_NAMES } from "../src/tools.js";
import { Worker, type WorkerMessage } from "../src/worker.js";

interface Tool {
  name: string;
  outputSchema: TSchema;
  prepareArguments: (args: unknown) => unknown;
  execute: (id: string, p: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: unknown) => Promise<{ structuredContent: Record<string, unknown> }>;
}

const reply = (text: string, stopReason = "stop"): WorkerMessage => ({ content: [{ type: "text", text }], stopReason });

function setup(file: RecurseConfigFile = {}, answer: () => WorkerMessage | Promise<WorkerMessage> = () => reply("VERDICT: approve"), depth = 0) {
  const { config, warnings } = resolveConfig([{ source: "t", data: { worker: "local/small", advisor: "cloud/strong", ...file } }]);
  expect(warnings).toEqual([]);
  const tools = new Map<string, Tool>();
  const store = new HandleStore();
  const worker = new Worker(config);
  // SAFETY: registerTools only uses registerTool.
  const pi = { registerTool: (t: Tool) => tools.set(t.name, t) } as unknown as ExtensionAPI;
  registerTools(pi, { store, jobs: new JobStore(), worker, advisor: createAdvisor(config), config, depth, runChild: async () => ({ answer: "", depth: 1 }) });
  const seen: { model: unknown; system?: string; prompt: string; options: unknown }[] = [];
  const find = vi.fn((provider: string, id: string): unknown => ({ provider, id }));
  const streamSimple = (model: unknown, c: { systemPrompt?: string; messages: { content: string }[] }, options: unknown) => {
    seen.push({ model, system: c.systemPrompt, prompt: c.messages[0]?.content ?? "", options });
    return { result: async () => answer() };
  };
  const call = async (name: string, params: unknown, signal?: AbortSignal) => {
    const t = tools.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    const r = await t.execute("id", t.prepareArguments(params), signal, undefined, { model: { provider: "session", id: "m" }, modelRegistry: { find, streamSimple } });
    expect(Check(t.outputSchema, r.structuredContent)).toBe(true);
    return r.structuredContent;
  };
  return { tools, store, worker, seen, find, call };
}

afterEach(() => vi.restoreAllMocks());

describe("parseVerdict", () => {
  it.each([
    ["VERDICT: approve", "approve", ""],
    ["\n**Verdict: revise**\r\n1. wrong file", "revise", "1. wrong file"],
    ["## VERDICT: `approve`.\nfine", "approve", "fine"],
    ["1. wrong file\n\n**VERDICT: revise**\n", "revise", "1. wrong file"],
    ["VERDICT: approve\nfine\nVERDICT: approve", "approve", "fine"],
  ])("reads %j", (text, verdict, advice) => expect(parseVerdict(text)).toEqual({ verdict, advice }));

  it.each(["VERDICT: approve or revise", "VERDICT: do not approve", "VERDICT: approved?", "I approve", "Looks good.\nVERDICT: approve\nBut see above.", "VERDICT: approve\nNo, wrong.\nVERDICT: revise", "VERDICT: approve\nVERDICT: revise\nVERDICT: approve", "1. wrong file\nVERDICT: revise\nOn reflection, fine.\nVERDICT: approve", ""])("never reads %j as a verdict", (text) => {
    expect(parseVerdict(text)).toEqual({ verdict: "unclear", advice: text.trim() });
  });
});

describe("rlm_advise", () => {
  it("exists only at the top level with an advisor configured", () => {
    expect(setup().tools.has("rlm_advise")).toBe(true);
    expect(setup({ advisor: null }).tools.has("rlm_advise")).toBe(false);
    expect(setup({}, undefined, 1).tools.has("rlm_advise")).toBe(false);
    expect(TOOL_NAMES.has("rlm_advise")).toBe(true);
    expect(advisorGuideline("codemode")).toContain("tools.rlm_advise(");
    expect(advisorGuideline("direct")).not.toContain("tools.");
  });

  it("sends the task, work, focus and labelled evidence to the advisor model", async () => {
    const { call, store, seen } = setup({}, () => reply("VERDICT: revise\nLine 2 says otherwise."));
    const files = await store.loadFiles(["src/limiter.ts"], { cwd: process.cwd(), maxBytes: 1e6, maxFiles: 5 });
    const notes = store.loadText("one\ntwo\nthree", "notes").handle;
    const r = await call("rlm_advise", {
      task: "T", work: "W", focus: "F",
      evidence: [{ handle: files, file: "limiter.ts" }, { handle: notes, lines: { start: 2, count: 2 } }, { handle: notes, chars: { start: 0, end: 3 } }, { handle: files, file: "limiter.ts", lines: { start: 2, count: 1 } }, { handle: notes }, { text: "literal" }, { file: "src/x.ts", text: "quoted" }],
    });
    expect(r).toEqual({ verdict: "revise", advice: "Line 2 says otherwise.", model: "cloud/strong", action: expect.stringContaining("Not approved") });
    expect(seen[0]).toMatchObject({ model: { provider: "cloud", id: "strong" }, system: ADVISOR_SYSTEM_PROMPT });
    // the worker's small token cap, disabled thinking and fixed temperature must not apply
    expect(seen[0]?.options).toMatchObject({ maxTokens: 8192, reasoning: "medium", temperature: undefined });
    const prompt = seen[0]?.prompt ?? "";
    for (const part of ["<task>\nT\n</task>", "<work>\nW\n</work>", "limiter.ts\">\n/** Runs at most", '"notes lines 2-3">\ntwo\nthree\n<', '"notes chars 0-3">\none\n<', '"notes">\none\ntwo\nthree\n<', '"text">\nliteral\n<', "limiter.ts lines 2-2", "attention to: F"]) {
      expect(prompt).toContain(part);
    }
  });

  it("marks pasted text as pasted, also when it is labelled with a file", async () => {
    const { call, seen } = setup();
    await call("rlm_advise", { task: "t", work: "w", evidence: [{ file: "src/x.ts", text: "quoted" }] });
    expect(seen[0]?.prompt).toContain('<evidence source="src/x.ts (pasted)">\nquoted\n</evidence>');
  });

  it("rejects ambiguous or missing evidence before spending a call", async () => {
    const { call, store, seen } = setup();
    await expect(call("rlm_advise", { task: "t", work: "w", evidence: [{}] })).rejects.toThrow(/no handle loaded/);
    const handle = store.loadText("x").handle;
    await expect(call("rlm_advise", { task: "t", work: "w", evidence: [{ handle, lines: { start: 1, count: 1 }, chars: { start: 0, end: 1 } }] })).rejects.toThrow(/only one of/);
    expect(seen).toHaveLength(0);
  });

  it("turns empty, truncated and failed replies into errors, not approvals", async () => {
    const advise = (m: WorkerMessage) => setup({}, () => m).call("rlm_advise", { task: "t", work: "w" });
    await expect(advise(reply("VERDICT: approve", "length"))).rejects.toThrow(/cut off.*not reviewed/);
    await expect(advise(reply("  "))).rejects.toThrow(/no text.*not reviewed/);
    await expect(advise({ content: [], stopReason: "error", errorMessage: "down" })).rejects.toThrow(/down/);
  });

  it("never falls back to the worker or session model", async () => {
    const { call, find, seen } = setup();
    find.mockReturnValue(undefined);
    await expect(call("rlm_advise", { task: "t", work: "w" })).rejects.toThrow(/cloud\/strong is not configured/);
    expect(seen).toHaveLength(0);
  });

  it("is uncapped by default and accepts null to clear a cap", async () => {
    const { call } = setup();
    for (let i = 0; i < 25; i++) expect(await call("rlm_advise", { task: "t", work: "w" })).toEqual({ verdict: "approve", advice: "", model: "cloud/strong" });
    const cleared = resolveConfig([{ source: "a", data: { advisorMaxCalls: 5 } }, { source: "b", data: { advisorMaxCalls: null } }]);
    expect(cleared.config.advisorMaxCalls).toBeUndefined();
    expect(cleared.warnings).toEqual([]);
  });

  it("has its own budget and prompt limit", async () => {
    const { call, worker } = setup({ promptPacing: "adaptive", advisorMaxCalls: 1, maxPromptChars: 1000, advisorMaxPromptChars: 5000 });
    await expect(call("rlm_advise", { task: "t", work: "w".repeat(6000) })).rejects.toThrow(/limit is 5000/);
    expect((await call("rlm_advise", { task: "t", work: "w".repeat(2000) })).calls_left).toBe(0);
    await expect(call("rlm_advise", { task: "t", work: "w" })).rejects.toThrow(/rlm_advise budget of 1 .*advisorMaxCalls/);
    expect(worker.callsUsed).toBe(0);
  });

  it("is not held up by a busy worker queue", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const { call } = setup({ concurrency: 1 }, async () => {
      if (first) { first = false; await gate; }
      return reply("VERDICT: approve");
    });
    const busy = call("llm_query", { prompt: "slow" });
    expect((await call("rlm_advise", { task: "t", work: "w" })).verdict).toBe("approve");
    release();
    await busy;
  });

  it("warns about a malformed advisor and leaves it off", () => {
    const r = resolveConfig([{ source: "p", data: { advisor: "strong", advisorMaxCalls: 0, advisorThinking: "max" } }]);
    expect(r.config.advisor).toBeUndefined();
    expect(r.warnings).toHaveLength(3);
  });
});
