import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ChildRequest, ChildResult } from "./child.js";
import type { RecurseConfig } from "./config.js";
import type { HandleStore } from "./handles.js";
import { errorText } from "./jobs.js";
import { type Worker, workerRuntime } from "./worker.js";

const V2_VERSION = 2;
const PROVIDER_NAME = "pi-recurse";

export const SUBAGENTS_V2 = {
  ping: "subagents:rpc:ping",
  spawn: "subagents:rpc:spawn",
  stop: "subagents:rpc:stop",
  consume: "subagents:rpc:consume",
  ready: "subagents:ready",
  started: "subagents:started",
  completed: "subagents:completed",
  failed: "subagents:failed",
} as const;

interface EventBusLike {
  on(event: string, handler: (data: unknown) => void): (() => void) | undefined;
  emit(event: string, data: unknown): void;
}

export interface SubagentSessionContext {
  cwd: string;
  model: unknown;
  modelRegistry: ModelRegistry;
}

export interface SubagentsRpcDeps {
  store: HandleStore;
  worker: Worker;
  config: RecurseConfig;
  getContext: () => SubagentSessionContext | undefined;
  runChild: (req: ChildRequest) => Promise<ChildResult>;
  /** How long to wait for a dedicated subagents provider before claiming the v2 bus. */
  probeTimeoutMs?: number;
}

export interface SubagentsRpcHandle {
  /** Probe for an existing v2 provider; if none answers, enable pi-recurse and emit subagents:ready. */
  activate(): Promise<boolean>;
  /** Abort all active spawned workers and clear retained results (on session_switch). */
  reset(): void;
  /** Disable the provider, abort workers, and unsubscribe from pi.events (on session_shutdown). */
  dispose(): void;
  /** True while pi-recurse is actively serving SUBAGENTS_RPC v2. */
  isEnabled(): boolean;
}

function getBus(pi: ExtensionAPI): EventBusLike | undefined {
  const events = (pi as { events?: Partial<EventBusLike> }).events;
  if (!events || typeof events.on !== "function" || typeof events.emit !== "function") return undefined;
  return events as EventBusLike;
}

function replyChannel(channel: string, requestId: string): string {
  return `${channel}:reply:${requestId}`;
}

function safeEmit(bus: EventBusLike, channel: string, data: unknown): void {
  try {
    bus.emit(channel, data);
  } catch {
    // stale extension context after session dispose/reload
  }
}

function probeOtherProvider(bus: EventBusLike, timeoutMs: number): Promise<boolean> {
  const requestId = randomUUID();
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let unsub: unknown;
    const finish = (found: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof unsub === "function") unsub();
      resolve(found);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    unsub = bus.on(replyChannel(SUBAGENTS_V2.ping, requestId), (raw) => {
      const reply = raw as { success?: boolean; data?: { version?: unknown; provider?: unknown } } | undefined;
      if (reply?.success && reply.data?.version === V2_VERSION && reply.data.provider !== PROVIDER_NAME) {
        finish(true);
      }
    });
    try {
      bus.emit(SUBAGENTS_V2.ping, { requestId });
    } catch {
      finish(false);
    }
  });
}

/**
 * Exposes pi-recurse on pi-loop's SUBAGENTS_RPC protocol v2 bus when no dedicated
 * subagents extension owns it, allowing pi-loop OrchestrationCreate batches to
 * dispatch read-only recursive child sessions (or worker queries when maxDepth=0).
 */
export function registerSubagentsRpc(pi: ExtensionAPI, deps: SubagentsRpcDeps): SubagentsRpcHandle {
  const bus = getBus(pi);
  if (!bus) {
    return { activate: async () => false, reset: () => {}, dispose: () => {}, isEnabled: () => false };
  }

  let enabled = false;
  let disposed = false;
  let nextId = 1;
  let activating: Promise<boolean> | undefined;
  const active = new Map<string, AbortController>();
  const completed = new Map<string, string>();
  const unsubs: (() => void)[] = [];

  const handle = (channel: string, fn: (params: Record<string, unknown>) => unknown | Promise<unknown>) => {
    const unsub = bus.on(channel, async (raw) => {
      if (!enabled || disposed) return;
      const req = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
      const requestId = typeof req?.requestId === "string" && req.requestId.length > 0 ? req.requestId : undefined;
      if (!requestId) return;
      try {
        const data = await fn(req ?? {});
        safeEmit(bus, replyChannel(channel, requestId), { success: true, data });
      } catch (error) {
        safeEmit(bus, replyChannel(channel, requestId), { success: false, error: errorText(error) });
      }
    });
    if (typeof unsub === "function") unsubs.push(unsub);
  };

  handle(SUBAGENTS_V2.ping, () => ({ version: V2_VERSION, provider: PROVIDER_NAME }));

  handle(SUBAGENTS_V2.spawn, (req) => {
    const prompt = typeof req.prompt === "string" ? req.prompt.trim() : "";
    if (!prompt) throw new Error("spawn requires a non-empty prompt");
    const ctx = deps.getContext();
    if (!ctx) throw new Error("pi-recurse session context is not ready");
    const opts = req.options && typeof req.options === "object" ? (req.options as Record<string, unknown>) : undefined;
    const modelOverride = typeof opts?.model === "string" ? opts.model : undefined;
    const maxTurns = typeof opts?.maxTurns === "number" && Number.isInteger(opts.maxTurns) && opts.maxTurns >= 1 ? opts.maxTurns : undefined;

    const runtime = workerRuntime(ctx.modelRegistry);
    const configured = deps.config.maxDepth > 0 ? (deps.config.child ?? deps.config.worker) : deps.config.worker;
    const { model } = deps.worker.resolveModel(runtime, ctx.model, modelOverride, configured);

    const id = `rlm-${nextId++}`;
    const controller = new AbortController();
    active.set(id, controller);
    const startedAt = performance.now();

    void (async () => {
      safeEmit(bus, SUBAGENTS_V2.started, { id });
      try {
        let answer: string;
        if (deps.config.maxDepth > 0) {
          const childStore = deps.store.scope([]);
          try {
            const r = await deps.worker.runChild(
              1,
              () => deps.runChild({
                cwd: ctx.cwd,
                task: prompt,
                handles: [],
                store: childStore,
                depth: 1,
                model,
                modelRegistry: ctx.modelRegistry,
                maxTurns,
                signal: controller.signal,
              }),
              controller.signal,
            );
            answer = r.answer;
          } finally {
            childStore.dispose();
          }
        } else {
          const r = await deps.worker.query(runtime, ctx.model, { prompt, model: modelOverride }, controller.signal);
          if (r.empty && r.truncated) throw new Error("Worker exhausted its output budget without an answer");
          answer = r.text;
        }
        const durationMs = Math.round(performance.now() - startedAt);
        active.delete(id);
        completed.set(id, answer);
        safeEmit(bus, SUBAGENTS_V2.completed, { id, result: answer, status: "completed", durationMs });
      } catch (error) {
        const durationMs = Math.round(performance.now() - startedAt);
        active.delete(id);
        const status = controller.signal.aborted ? "stopped" : "failed";
        safeEmit(bus, SUBAGENTS_V2.failed, { id, error: errorText(error), status, durationMs });
      }
    })();

    return { id };
  });

  handle(SUBAGENTS_V2.stop, (req) => {
    const agentId = typeof req.agentId === "string" ? req.agentId : "";
    const controller = active.get(agentId);
    if (!controller) return { stopped: false };
    controller.abort();
    return { stopped: true };
  });

  handle(SUBAGENTS_V2.consume, (req) => {
    const agentId = typeof req.agentId === "string" ? req.agentId : "";
    return { consumed: completed.delete(agentId) };
  });

  const reset = () => {
    for (const controller of active.values()) controller.abort();
    active.clear();
    completed.clear();
  };

  return {
    async activate() {
      if (disposed) return false;
      if (enabled) return true;
      activating ??= probeOtherProvider(bus, deps.probeTimeoutMs ?? 25).then((otherPresent) => {
        activating = undefined;
        if (disposed || otherPresent) return false;
        enabled = true;
        safeEmit(bus, SUBAGENTS_V2.ready, { version: V2_VERSION, provider: PROVIDER_NAME });
        return true;
      });
      return activating;
    },
    reset,
    dispose() {
      disposed = true;
      enabled = false;
      reset();
      for (const unsub of unsubs.splice(0)) unsub();
    },
    isEnabled: () => enabled && !disposed,
  };
}
