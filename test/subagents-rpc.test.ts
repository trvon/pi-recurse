import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { ChildRequest, ChildResult } from "../src/child.js";
import { resolveConfig } from "../src/config.js";
import { HandleStore } from "../src/handles.js";
import { registerSubagentsRpc, SUBAGENTS_V2, type SubagentSessionContext } from "../src/subagents-rpc.js";
import { Worker } from "../src/worker.js";

type Handler = (data: unknown) => void;

function createBus() {
  const listeners = new Map<string, Set<Handler>>();
  const emitted: { channel: string; data: unknown }[] = [];
  const bus = {
    on(event: string, handler: Handler) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
    emit(event: string, data: unknown) {
      emitted.push({ channel: event, data });
      for (const h of [...(listeners.get(event) ?? [])]) h(data);
    },
  };
  const call = <T = unknown>(channel: string, params: Record<string, unknown> = {}): Promise<{ success: boolean; data?: T; error?: string }> =>
    new Promise((resolve) => {
      const requestId = `req-${Math.random().toString(36).slice(2)}`;
      const unsub = bus.on(`${channel}:reply:${requestId}`, (raw) => {
        unsub();
        resolve(raw as { success: boolean; data?: T; error?: string });
      });
      bus.emit(channel, { requestId, ...params });
    });
  return { bus, emitted, call };
}

function makeCtx(answer = "worker answer", stopReason = "stop"): SubagentSessionContext {
  return {
    cwd: process.cwd(),
    model: { provider: "local", id: "small" },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: answer }], stopReason }) }),
    } as unknown as ModelRegistry,
  };
}

describe("SUBAGENTS_RPC v2 provider in pi-recurse", () => {
  it("is a safe no-op when pi.events is absent", async () => {
    const { config } = resolveConfig([]);
    const pi = {} as unknown as ExtensionAPI;
    const rpc = registerSubagentsRpc(pi, {
      store: new HandleStore(),
      worker: new Worker(config),
      config,
      getContext: () => undefined,
      runChild: async () => ({ answer: "", depth: 1 }),
    });
    expect(await rpc.activate()).toBe(false);
    expect(rpc.isEnabled()).toBe(false);
    rpc.reset();
    rpc.dispose();
  });

  it("yields to an existing dedicated v2 subagents provider on probe", async () => {
    const { bus, emitted } = createBus();
    bus.on(SUBAGENTS_V2.ping, (raw) => {
      const { requestId } = raw as { requestId: string };
      bus.emit(`${SUBAGENTS_V2.ping}:reply:${requestId}`, {
        success: true,
        data: { version: 2, provider: "@tintinweb/pi-subagents" },
      });
    });
    const { config } = resolveConfig([]);
    const rpc = registerSubagentsRpc({ events: bus } as unknown as ExtensionAPI, {
      store: new HandleStore(),
      worker: new Worker(config),
      config,
      getContext: () => makeCtx(),
      runChild: async () => ({ answer: "ok", depth: 1 }),
      probeTimeoutMs: 10,
    });
    expect(await rpc.activate()).toBe(false);
    expect(rpc.isEnabled()).toBe(false);
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.ready)).toBe(false);
    rpc.dispose();
  });

  it("activates, answers ping, spawns child sessions, supports consume/stop/reset, and emits lifecycle events", async () => {
    const { bus, emitted, call } = createBus();
    const { config } = resolveConfig([]);
    const seenReqs: ChildRequest[] = [];
    let releaseSlow!: () => void;
    const runChild = vi.fn(async (req: ChildRequest): Promise<ChildResult> => {
      seenReqs.push(req);
      if (req.task === "slow") {
        await new Promise<void>((resolve, reject) => {
          releaseSlow = resolve;
          req.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      if (req.task === "boom") throw new Error("child exploded");
      return { answer: `done:${req.task}`, depth: req.depth };
    });

    const rpc = registerSubagentsRpc({ events: bus } as unknown as ExtensionAPI, {
      store: new HandleStore(),
      worker: new Worker(config),
      config,
      getContext: () => makeCtx(),
      runChild,
      probeTimeoutMs: 5,
    });

    expect(await rpc.activate()).toBe(true);
    expect(await rpc.activate()).toBe(true);
    expect(rpc.isEnabled()).toBe(true);
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.ready)).toBe(true);

    const ping = await call<{ version: number; provider: string }>(SUBAGENTS_V2.ping);
    expect(ping).toEqual({ success: true, data: { version: 2, provider: "pi-recurse" } });

    // Validation failures return error envelopes
    const emptyPrompt = await call(SUBAGENTS_V2.spawn, { prompt: "   " });
    expect(emptyPrompt.success).toBe(false);

    // Successful child spawn + lifecycle + consume
    const spawned = await call<{ id: string }>(SUBAGENTS_V2.spawn, {
      type: "Explore",
      prompt: "check auth",
      options: { maxTurns: 4 },
    });
    expect(spawned.success).toBe(true);
    const id1 = spawned.data!.id;
    await new Promise((r) => setTimeout(r, 10));
    expect(seenReqs[0]?.maxTurns).toBe(4);
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.started && (e.data as { id: string }).id === id1)).toBe(true);
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.completed && (e.data as { id: string; result: string }).result === "done:check auth")).toBe(true);
    expect(await call(SUBAGENTS_V2.consume, { agentId: id1 })).toEqual({ success: true, data: { consumed: true } });
    expect(await call(SUBAGENTS_V2.consume, { agentId: id1 })).toEqual({ success: true, data: { consumed: false } });

    // Failed child emits subagents:failed
    const failing = await call<{ id: string }>(SUBAGENTS_V2.spawn, { prompt: "boom" });
    await new Promise((r) => setTimeout(r, 10));
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.failed && (e.data as { id: string; status: string }).id === failing.data!.id && (e.data as { status: string }).status === "failed")).toBe(true);

    // Stop aborts running child and emits status="stopped"
    const slow = await call<{ id: string }>(SUBAGENTS_V2.spawn, { prompt: "slow" });
    const idSlow = slow.data!.id;
    expect(await call(SUBAGENTS_V2.stop, { agentId: idSlow })).toEqual({ success: true, data: { stopped: true } });
    expect(await call(SUBAGENTS_V2.stop, { agentId: "unknown" })).toEqual({ success: true, data: { stopped: false } });
    await new Promise((r) => setTimeout(r, 10));
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.failed && (e.data as { id: string; status: string }).id === idSlow && (e.data as { status: string }).status === "stopped")).toBe(true);
    releaseSlow?.();

    // Reset + dispose cleanly shut down
    rpc.reset();
    rpc.dispose();
    expect(rpc.isEnabled()).toBe(false);
    expect(await rpc.activate()).toBe(false);
  });

  it("falls back to worker.query when maxDepth is 0 and rejects spawn without session context", async () => {
    const { bus, emitted, call } = createBus();
    const { config } = resolveConfig([{ source: "t", data: { maxDepth: 0 } }]);
    let ctx: SubagentSessionContext | undefined;
    const rpc = registerSubagentsRpc({ events: bus } as unknown as ExtensionAPI, {
      store: new HandleStore(),
      worker: new Worker(config),
      config,
      getContext: () => ctx,
      runChild: async () => {
        throw new Error("should not call runChild when maxDepth=0");
      },
      probeTimeoutMs: 5,
    });
    expect(await rpc.activate()).toBe(true);
    expect((await call(SUBAGENTS_V2.spawn, { prompt: "hi" })).success).toBe(false);

    ctx = makeCtx("direct worker reply");
    const spawned = await call<{ id: string }>(SUBAGENTS_V2.spawn, { prompt: "hi" });
    expect(spawned.success).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(emitted.some((e) => e.channel === SUBAGENTS_V2.completed && (e.data as { result: string }).result === "direct worker reply")).toBe(true);
    rpc.dispose();
  });
});
