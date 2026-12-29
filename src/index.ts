import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAdvisor } from "./advisor.js";
import { runChild } from "./child.js";
import { describeConfig, loadConfig } from "./config.js";
import { createLoopHarnessState, guideModel } from "./guide.js";
import { HandleStore } from "./handles.js";
import { type JobEvent, JobStore } from "./jobs.js";
import { formatDuration, type HealthEvent, ProviderHealth } from "./provider-health.js";
import { registerSubagentsRpc, type SubagentSessionContext } from "./subagents-rpc.js";
import { registerJobReminder, registerTools, restoreStructuredResults } from "./tools.js";
import { Worker } from "./worker.js";

export { Advisor, type AdvisorStatus, createAdvisor } from "./advisor.js";
export { CHILD_EXCLUDED_TOOLS, childPrompt, runChild } from "./child.js";
export { CONFIG_FILE, configPaths, DEFAULTS, describeConfig, loadConfig, type PromptPacing, parseModelSpec, type RecurseConfig, type RecurseConfigFile, resolveConfig } from "./config.js";
export { createLoopHarnessState, isIntermediateLoopWake, NOT_WORK } from "./guide.js";
export { HandleStore } from "./handles.js";
export { type JobEvent, type JobEventKind, JobStore, MAX_JOBS } from "./jobs.js";
export {
  AdaptivePacingController,
  isInputSizeError,
  type PromptContextPart,
  type PromptPacingTelemetry,
  partitionContext,
  reassembleParts,
  renderPrompt,
  requestChars,
} from "./prompt-pacing.js";
export {
  classifyProviderError,
  DEFAULT_QUOTA_COOLDOWN_MS,
  formatDuration,
  type HealthEvent,
  MAX_COOLDOWN_MS,
  type ModelHealthStatus,
  ProviderHealth,
  type ProviderLimitError,
  type ProviderLimitKind,
} from "./provider-health.js";
export { registerSubagentsRpc, SUBAGENTS_V2, type SubagentSessionContext, type SubagentsRpcDeps, type SubagentsRpcHandle } from "./subagents-rpc.js";
export { advisorGuideline, registerJobReminder, registerTools, restoreStructuredResults, steeringGuideline } from "./tools.js";
export { isLocalModel, ProviderUnavailableError, Worker } from "./worker.js";

function emitJobEvent(pi: ExtensionAPI, event: JobEvent): void {
  const events = (pi as { events?: { emit?: (channel: string, data: unknown) => void } }).events;
  if (!events?.emit) return;
  const channel = event.kind === "idle" ? "rlm:jobs:idle" : `rlm:job:${event.kind}`;
  events.emit(channel, event);
}

/**
 * Pi extension entry point: registers the RLM tools (codemode-only by default).
 * rlm_query children register the same tools one level deeper, sharing the handle
 * store and the worker (so the call budget and concurrency limit cover the whole tree).
 */
export default function piRecurse(pi: ExtensionAPI): void {
  const { config, sources, warnings } = loadConfig();
  const store = new HandleStore();
  let latestCtx: SubagentSessionContext | undefined;
  let latestUi: { setStatus?: (key: string, text: string | undefined) => void; notify?: (text: string, level?: "info" | "warning" | "error") => void } | undefined;
  let lastStatus: string | undefined | null = null;
  let advising = 0;

  const notify = (text: string, level: "info" | "warning" | "error" = "info") => {
    try {
      latestUi?.notify?.(text, level);
    } catch {
      // no UI (print mode)
    }
  };

  let advisor: ReturnType<typeof createAdvisor>;
  const onHealthEvent = (event: HealthEvent) => {
    updateStatus();
    if (event.type === "recovered") {
      notify(`pi-recurse: ${event.model} recovered`, "info");
      return;
    }
    const isAdvisor = advisor?.primaryModel === event.model;
    const role = isAdvisor ? "advisor" : "worker";
    const status = isAdvisor ? advisor?.status(latestCtx?.model) : undefined;
    const workerFallbackName = (() => {
      if (isAdvisor) return undefined;
      if (config.workerFallback) {
        const fb = `${config.workerFallback.provider}/${config.workerFallback.model}`;
        if (fb !== event.model && !health.blocked(fb)) return fb;
      }
      const sm = latestCtx?.model as { provider?: string; id?: string } | undefined;
      if (sm?.provider && sm.id) {
        const sn = `${sm.provider}/${sm.id}`;
        if (sn !== event.model && !health.blocked(sn)) return sn;
      }
      return undefined;
    })();
    const fallbackNote = status?.mode === "fallback"
      ? ` (using fallback ${status.fallback})`
      : isAdvisor
        ? " (reviews paused)"
        : workerFallbackName
          ? ` (using fallback ${workerFallbackName})`
          : "";
    if (event.kind === "billing") {
      notify(`pi-recurse: ${role} ${event.model} disabled (billing/credit limit)${fallbackNote}; run /recurse reset after resolving`, "warning");
    } else {
      const wait = event.remainingMs ? ` for ${formatDuration(event.remainingMs)}` : "";
      notify(`pi-recurse: ${role} ${event.model} paused${wait} (quota/rate limit)${fallbackNote}`, "warning");
    }
  };

  const health = new ProviderHealth({ baseCooldownMs: config.quotaCooldownMs, onEvent: onHealthEvent });
  const worker = new Worker(config, undefined, health);
  advisor = createAdvisor(config, health);
  const loopState = createLoopHarnessState(pi);

  const updateStatus = () => {
    const parts: string[] = [];
    if (jobs.running > 0) parts.push(`⟳ rlm ${jobs.running} running`);
    else if (jobs.size > 0) parts.push(`✓ rlm ${jobs.size} ready`);
    if (advising > 0) parts.push("◇ advising");
    else if (advisor) {
      const s = advisor.status(latestCtx?.model);
      if (s.mode === "paused") parts.push(s.state === "disabled" ? "◇ advisor off (billing)" : "◇ advisor paused (quota)");
      else if (s.mode === "fallback") parts.push("◇ advisor fallback");
    }
    const text = parts.length > 0 ? parts.join(" · ") : undefined;
    if (text === lastStatus) return;
    lastStatus = text;
    try {
      latestUi?.setStatus?.("recurse", text);
    } catch {
      // no UI (print mode)
    }
  };

  const captureCtx = (ctx: unknown) => {
    const c = ctx as (Partial<SubagentSessionContext> & { ui?: { setStatus?: (key: string, text: string | undefined) => void; notify?: (text: string, level?: "info" | "warning" | "error") => void } }) | undefined;
    if (c && typeof c.cwd === "string" && c.modelRegistry) {
      latestCtx = { cwd: c.cwd, model: c.model, modelRegistry: c.modelRegistry };
    }
    if (c?.ui && c.ui !== latestUi) {
      latestUi = c.ui;
      lastStatus = null;
    }
  };
  // Consume any queued pi-loop wake before job-reminder or review-tracker hooks inspect it.
  pi.on("before_agent_start", (_event, ctx) => {
    captureCtx(ctx);
    loopState.beginRun();
    updateStatus();
  });
  pi.on("turn_start", (_event, ctx) => captureCtx(ctx));
  const onActivity = (change: "jobs" | "advise_start" | "advise_end") => {
    if (change === "advise_start") advising++;
    else if (change === "advise_end") advising = Math.max(0, advising - 1);
    updateStatus();
  };
  const register = (api: ExtensionAPI, depth: number, view: HandleStore, jobs: JobStore, suppress?: () => boolean): void => {
    registerTools(api, {
      store: view, worker, advisor, config, depth, jobs,
      runChild: (req) => runChild(req, { store: req.store, worker, config, register }),
      ...(depth === 0 ? { onActivity } : {}),
    });
    registerJobReminder(api, jobs, config.exposure === "direct" ? "rlm_wait" : "tools.rlm_wait", suppress);
  };
  const jobs = new JobStore("j", (event) => {
    emitJobEvent(pi, event);
    updateStatus();
  });
  register(pi, 0, store, jobs, () => loopState.suppressSettleHooks());
  const subagentsRpc = registerSubagentsRpc(pi, {
    store,
    worker,
    config,
    getContext: () => latestCtx,
    runChild: (req) => runChild(req, { store: req.store, worker, config, register }),
  });
  restoreStructuredResults(pi);
  // background jobs never outlive the session that started them
  pi.on("session_shutdown", () => {
    latestCtx = undefined;
    advising = 0;
    loopState.reset();
    subagentsRpc.dispose();
    jobs.dispose();
    updateStatus();
    latestUi = undefined;
  });
  // session switches isolate handles and background jobs across sessions (matching pi-loop)
  pi.on("session_switch" as never, (_event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    advising = 0;
    loopState.reset();
    subagentsRpc.reset();
    jobs.reset();
    store.clear();
    updateStatus();
  });

  // After the job reminder: work is reviewed once its background answers are in.
  guideModel(pi, config, advisor, loopState);
  pi.on("agent_settled", () => loopState.endRun());

  let warned = false;
  pi.on("session_start", (_event, ctx) => {
    captureCtx(ctx);
    loopState.reset();
    void subagentsRpc.activate();
    if (warned || warnings.length === 0) return;
    warned = true;
    try {
      ctx.ui.notify(`pi-recurse config:\n${warnings.join("\n")}`, "warning");
    } catch {
      // no UI (print mode)
    }
  });

  pi.registerCommand("recurse", {
    description: "Show pi-recurse settings and provider health (pass 'reset' to clear quota/billing pauses)",
    handler: async (args, ctx) => {
      if (args.trim().toLowerCase() === "reset") {
        health.reset();
        updateStatus();
        ctx.ui.notify("pi-recurse: cleared provider cooldowns and disabled states", "info");
        return;
      }
      const files = sources.length ? sources.join("\n") : "(none: built-in defaults)";
      const degraded = health.summary();
      const healthSection = degraded.length
        ? [`provider health:\n${degraded.map((d) => `- ${d.model}: ${d.state} (${d.kind}${d.remainingMs ? `, ${formatDuration(d.remainingMs)} left` : ""})`).join("\n")}`]
        : [];
      const text = [
        `files:\n${files}`,
        JSON.stringify(describeConfig(config), null, 2),
        ...healthSection,
        ...(warnings.length ? [`warnings:\n${warnings.join("\n")}`] : []),
      ].join("\n\n");
      ctx.ui.notify(text, "info");
    },
  });
}
