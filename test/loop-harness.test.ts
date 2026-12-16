import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import piRecurse, { isIntermediateLoopWake, JobStore, NOT_WORK, registerJobReminder } from "../src/index.js";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function createHarness(file?: object) {
  const dir = mkdtempSync(join(tmpdir(), "pi-recurse-loop-"));
  if (file) writeFileSync(join(dir, "pi-recurse.json"), JSON.stringify(file));
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  const handlers = new Map<string, Handler[]>();
  const bus = new Map<string, Handler[]>();
  const emitted: { channel: string; data: unknown }[] = [];
  const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
  const notifications: { text: string; level: string }[] = [];
  const statuses: (string | undefined)[] = [];
  const pi = {
    registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(t.name, t),
    getAllTools: () => [...tools.values()],
    registerCommand: () => {},
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    events: {
      on: (channel: string, h: Handler) => bus.set(channel, [...(bus.get(channel) ?? []), h]),
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
        for (const h of bus.get(channel) ?? []) h(data);
      },
    },
  } as unknown as ExtensionAPI;
  piRecurse(pi);
  const ctx = {
    cwd: dir,
    model: { provider: "local", id: "small" },
    modelRegistry: {
      find: () => ({ provider: "local", id: "small" }),
      streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }),
    },
    ui: {
      notify: (text: string, level: string) => notifications.push({ text, level }),
      setStatus: (key: string, text: string | undefined) => {
        if (key === "recurse") statuses.push(text);
      },
    },
  };
  const emitHook = (name: string, event: unknown = {}) => {
    let result: unknown;
    for (const h of handlers.get(name) ?? []) {
      const r = h(event, ctx);
      if (r !== undefined) result = r;
    }
    return result;
  };
  const emitBus = (channel: string, data: unknown) => {
    (pi as unknown as { events: { emit: (c: string, d: unknown) => void } }).events.emit(channel, data);
  };
  return { tools, emitted, notifications, statuses, ctx, emitHook, emitBus };
}

describe("pi-loop harness integration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("classifies intermediate vs terminal pi-loop wakes", () => {
    expect(isIntermediateLoopWake(null)).toBe(false);
    expect(isIntermediateLoopWake({})).toBe(false);
    expect(isIntermediateLoopWake({ readOnly: true })).toBe(true);
    expect(isIntermediateLoopWake({ loopId: "monitor:1", trigger: { type: "event", source: "monitor:started" } })).toBe(true);
    expect(isIntermediateLoopWake({ dynamic: { goal: "x" } })).toBe(true);
    expect(isIntermediateLoopWake({ recurring: true })).toBe(true);
    expect(isIntermediateLoopWake({ taskBacklog: true })).toBe(true);
    expect(isIntermediateLoopWake({ orchestration: { status: "running" } })).toBe(true);
    expect(isIntermediateLoopWake({
      workflow: { currentState: "work", definition: { states: { work: {}, done: { terminal: "completed" } } } },
    })).toBe(true);
    expect(isIntermediateLoopWake({
      workflow: { currentState: "paused", definition: { states: { paused: { terminal: "paused" } } } },
    })).toBe(true);
    expect(isIntermediateLoopWake({
      workflow: { currentState: "done", definition: { states: { done: { terminal: "completed" } } } },
    })).toBe(false);
  });

  it("excludes pi-loop controller tools from review work counts", () => {
    for (const tool of ["LoopCreate", "WorkflowClaim", "WorkflowTransition", "TaskList", "TaskUpdate", "MonitorList", "OrchestrationGet"]) {
      expect(NOT_WORK.has(tool)).toBe(true);
    }
  });

  it("suppresses advisor review on intermediate loop wakes and circuit breaker, but reviews terminal workflows", () => {
    const h = createHarness({ advisor: "cloud/strong" });
    const startRun = () => h.emitHook("before_agent_start", { systemPromptOptions: { selectedTools: ["codemode"], promptGuidelines: [] } });
    const settle = () => h.emitHook("agent_before_settle", { outcome: "completed", continue: false, entries: [], context: { pendingMessages: [] } });

    // Intermediate workflow phase: edit does not trigger advisor reminder or warning.
    h.emitBus("loop:fire", { workflow: { currentState: "implement", definition: { states: { implement: {}, done: { terminal: "completed" } } } } });
    startRun();
    h.emitHook("tool_result", { toolName: "edit", isError: false });
    expect(settle()).toBeUndefined();
    h.emitHook("agent_settled", { aborted: false });
    expect(h.notifications).toEqual([]);

    // Terminal completed workflow: edit DOES trigger advisor review.
    h.emitBus("loop:fire", { workflow: { currentState: "done", definition: { states: { done: { terminal: "completed" } } } } });
    startRun();
    h.emitHook("tool_result", { toolName: "edit", isError: false });
    expect(settle()).toMatchObject({ continue: true });
    h.emitHook("agent_settled", { aborted: false });
    expect(h.notifications).toHaveLength(1);

    // Circuit breaker suppresses review until session_start resets it.
    h.emitBus("loops:circuit_breaker", { kind: "turns" });
    startRun();
    h.emitHook("tool_result", { toolName: "edit", isError: false });
    expect(settle()).toBeUndefined();
    h.emitHook("agent_settled", { aborted: false });
    expect(h.notifications).toHaveLength(1);

    h.emitHook("session_start", {});
    startRun();
    h.emitHook("tool_result", { toolName: "edit", isError: false });
    expect(settle()).toMatchObject({ continue: true });
    h.emitHook("agent_settled", { aborted: false });

    // Wakes delivered from agent_end skip before_agent_start; message_start still suppresses review.
    startRun();
    h.emitHook("message_start", {
      message: {
        role: "custom",
        customType: "pi-loop",
        details: { workflow: { currentState: "implement", definition: { states: { implement: {}, done: { terminal: "completed" } } } } },
      },
    });
    h.emitHook("tool_result", { toolName: "edit", isError: false });
    expect(settle()).toBeUndefined();
    h.emitHook("agent_settled", { aborted: false });
  });

  it("emits rlm:job:* lifecycle events and resets jobs and handles on session_switch", async () => {
    const h = createHarness();
    await h.tools.get("rlm_load")!.execute("1", { text: "hello world" }, undefined, undefined, h.ctx);
    const beforeSwitch = await h.tools.get("rlm_handles")!.execute("2", {}, undefined, undefined, h.ctx) as { structuredContent: { handles: unknown[] } };
    expect(beforeSwitch.structuredContent.handles).toHaveLength(1);

    await h.tools.get("llm_query")!.execute("3", { prompt: "hi", background: true }, undefined, undefined, h.ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.emitted.map((e) => e.channel)).toEqual(["rlm:job:started", "rlm:job:done", "rlm:jobs:idle"]);

    h.emitHook("session_switch", { reason: "new" });
    const afterSwitch = await h.tools.get("rlm_handles")!.execute("4", {}, undefined, undefined, h.ctx) as { structuredContent: { handles: unknown[] } };
    expect(afterSwitch.structuredContent.handles).toEqual([]);
    const jobsAfter = await h.tools.get("rlm_jobs")!.execute("5", {}, undefined, undefined, h.ctx) as { structuredContent: { jobs: unknown[] } };
    expect(jobsAfter.structuredContent.jobs).toEqual([]);

    // Still usable after session_switch.
    await h.tools.get("llm_query")!.execute("6", { prompt: "after", background: true }, undefined, undefined, h.ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.emitted.filter((e) => e.channel === "rlm:job:done")).toHaveLength(2);
    h.emitHook("session_shutdown", {});
  });

  it("updates the status bar for background jobs and clears after rlm_wait or session_switch", async () => {
    const h = createHarness();
    h.emitHook("session_start", {});
    await h.tools.get("llm_query")!.execute("1", { prompt: "hi", background: true }, undefined, undefined, h.ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.statuses).toContain("⟳ rlm 1 running");
    expect(h.statuses).toContain("✓ rlm 1 ready");

    await h.tools.get("rlm_wait")!.execute("2", { timeout_ms: 1000 }, undefined, undefined, h.ctx);
    expect(h.statuses.at(-1)).toBeUndefined();
    h.emitHook("session_shutdown", {});
  });

  it("emits failed/cancelled job events, tolerates throwing listeners, and guards job reminders", async () => {
    const events: string[] = [];
    const jobs = new JobStore("j", (e) => {
      events.push(e.kind);
      if (e.kind === "started") throw new Error("boom");
    });
    jobs.start("llm_query", "fail", async () => {
      throw new Error("nope");
    });
    const slow = jobs.start("llm_query", "cancel-me", () => new Promise(() => {}));
    await new Promise((r) => setTimeout(r, 10));
    expect(jobs.cancel([slow])).toEqual([slow]);
    expect(events).toEqual(["started", "started", "failed", "cancelled", "idle"]);

    const handlers = new Map<string, Handler>();
    const pi = { on: (name: string, h: Handler) => handlers.set(name, h) } as unknown as ExtensionAPI;
    let suppressed = true;
    registerJobReminder(pi, jobs, "tools.rlm_wait", () => suppressed);
    const settle = handlers.get("agent_before_settle")!;
    expect(settle({ outcome: "aborted", continue: false, context: { pendingMessages: [] } })).toBeUndefined();
    expect(settle({ outcome: "completed", continue: true, context: { pendingMessages: [] } })).toBeUndefined();
    expect(settle({ outcome: "completed", continue: false, context: { pendingMessages: [{}] } })).toBeUndefined();
    expect(settle({ outcome: "completed", continue: false, context: { pendingMessages: [] } })).toBeUndefined();
    suppressed = false;
    expect(settle({ outcome: "completed", continue: false, context: { pendingMessages: [] } })).toMatchObject({ continue: true });
    jobs.dispose();
  });
});
