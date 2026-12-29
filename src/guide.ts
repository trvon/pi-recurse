import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Advisor, Verdict } from "./advisor.js";
import type { RecurseConfig } from "./config.js";
import { advisorGuideline, steeringGuideline } from "./tools.js";

/** Tool calls in one run from which an answer counts as work worth reviewing. */
export const REVIEW_AFTER_CALLS = 3;

const CHANGES_FILES = new Set(["edit", "write"]);
/** Wrappers and bookkeeping (including pi-loop controllers): they say nothing about how much work a run did. */
export const NOT_WORK = new Set([
  "codemode", "rlm_handles", "rlm_advise", "rlm_wait", "rlm_jobs",
  "LoopCreate", "LoopList", "LoopUpdate", "LoopDelete", "LoopHelp",
  "WorkflowCreate", "WorkflowClaim", "WorkflowRevise", "WorkflowTransition",
  "OrchestrationCreate", "OrchestrationGet",
  "MonitorCreate", "MonitorList", "MonitorUpdate", "MonitorStop",
  "TaskCreate", "TaskList", "TaskGet", "TaskClaim", "TaskHeartbeat", "TaskUpdate", "TaskDelete",
]);

interface LoopFirePayload {
  loopId?: string;
  trigger?: { type?: string; source?: string } | string;
  readOnly?: boolean;
  recurring?: boolean;
  taskBacklog?: boolean;
  dynamic?: unknown;
  orchestration?: unknown;
  workflow?: {
    currentState?: string;
    definition?: { states?: Record<string, { terminal?: string } | undefined> };
  };
}

/** True when a pi-loop wake is an intermediate/background turn rather than a final user-facing completion. */
export function isIntermediateLoopWake(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as LoopFirePayload;
  if (e.readOnly) return true;
  if (e.loopId?.startsWith("monitor:") || (typeof e.trigger === "object" && e.trigger?.source === "monitor:started")) return true;
  if (e.workflow) {
    const state = e.workflow.currentState ? e.workflow.definition?.states?.[e.workflow.currentState] : undefined;
    return state?.terminal !== "completed";
  }
  return Boolean(e.dynamic || e.taskBacklog || e.recurring || e.orchestration);
}

export interface LoopHarnessState {
  /** Consume any queued loop:fire wake for the starting run. */
  beginRun(): void;
  /** Clear active wake state once the run settles. */
  endRun(): void;
  /** Reset session-scoped flags on session_start / session_switch. */
  reset(): void;
  /** True when settle-time reminders must stand down for pi-loop. */
  suppressSettleHooks(): boolean;
}

/** Tracks pi-loop wakes and circuit-breaker signals on pi.events so pi-recurse does not hijack loop turns. */
export function createLoopHarnessState(pi: ExtensionAPI): LoopHarnessState {
  let pendingIntermediate: boolean | undefined;
  let activeIntermediate = false;
  let circuitBreakerTripped = false;
  const events = (pi as { events?: { on?: (channel: string, h: (data: unknown) => void) => void } }).events;
  events?.on?.("loop:fire", (data) => {
    pendingIntermediate = isIntermediateLoopWake(data);
  });
  events?.on?.("loops:circuit_breaker", () => {
    circuitBreakerTripped = true;
  });
  // Wakes delivered from agent_end skip before_agent_start; observe the delivered pi-loop message directly.
  pi.on("message_start", (event) => {
    const msg = (event as { message?: { role?: string; customType?: string; details?: unknown } } | undefined)?.message;
    if (msg?.role === "custom" && msg.customType === "pi-loop") {
      activeIntermediate = isIntermediateLoopWake(msg.details);
      pendingIntermediate = undefined;
    }
  });
  return {
    beginRun() {
      activeIntermediate = pendingIntermediate ?? false;
      pendingIntermediate = undefined;
    },
    endRun() {
      activeIntermediate = false;
    },
    reset() {
      pendingIntermediate = undefined;
      activeIntermediate = false;
      circuitBreakerTripped = false;
    },
    suppressSettleHooks() {
      return circuitBreakerTripped || activeIntermediate;
    },
  };
}

type Reminder = "missing" | "rejected";

/** What one run has done so far, and which reminder it needs before it may finish. */
export class ReviewTracker {
  private calls = 0;
  private changed = false;
  private verdict: Verdict | undefined;
  private failed = false;
  private reminded = false;

  record(tool: string, isError: boolean, details: unknown): void {
    if (tool === "rlm_advise") {
      this.failed = isError;
      this.reminded = false;
      if (!isError) this.verdict = (details as { verdict?: Verdict } | undefined)?.verdict ?? "unclear";
      return;
    }
    if (NOT_WORK.has(tool)) return;
    this.calls++;
    if (CHANGES_FILES.has(tool) && !isError) {
      this.changed = true;
      // an approval covers the files as they were
      if (this.verdict === "approve") {
        this.verdict = undefined;
        this.reminded = false;
      }
    }
  }

  /** Why work that called for a review ends without an approval; undefined when there is nothing to report. */
  unapproved(): string | undefined {
    if (this.verdict === "approve" || !this.substantial()) return undefined;
    if (this.failed) return "the review failed";
    if (this.verdict === undefined) return "no review was made";
    return this.verdict === "revise" ? "the advisor asked for changes" : "the advisor gave no clear verdict";
  }

  private substantial(): boolean {
    return this.verdict !== undefined || this.failed || this.changed || this.calls >= REVIEW_AFTER_CALLS;
  }

  /**
   * The reminder due now, if any. Resets whenever rlm_advise is called or approved files change,
   * so revision loops continue until approved, while ignoring a reminder still ends the run.
   */
  next(): Reminder | undefined {
    if (this.verdict === "approve" || this.failed || !this.substantial() || this.reminded) return undefined;
    this.reminded = true;
    return this.verdict === undefined ? "missing" : "rejected";
  }
}

export function reminderText(kind: Reminder, exposure: "codemode" | "direct"): string {
  const call = exposure === "codemode" ? "In a codemode script, call tools.rlm_advise" : "Call rlm_advise";
  const body =
    kind === "missing"
      ? `Your work has not been reviewed. Do not answer the user yet. ${call}({ task, work, evidence }): task is the user's request, work is your full answer or the changes you made, evidence is the source text it rests on. If the verdict is not "approve", fix each reported problem (or add missing evidence) and call it again until approved.`
      : `The advisor did not approve your work. Do not answer the user yet. Fix every problem it reported using your tools (or gather the missing evidence), then ${call}({ task, work, evidence }) again. Keep revising until the verdict is "approve".`;
  return `[pi-recurse] ${body} Only give the user your complete final answer once approved. Do not mention this reminder.`;
}

/**
 * Points the model at the RLM tools and, with an advisor configured, makes it have its work
 * reviewed: a guideline up front, and a reminder if it tries to finish without an approval.
 */
export function guideModel(pi: ExtensionAPI, config: RecurseConfig, advisor: Advisor | undefined, loopState?: LoopHarnessState): void {
  if (!config.steer) return;
  const reach = config.exposure === "direct" ? "direct" : "codemode";
  const gate = reach === "direct" ? "rlm_load" : "codemode";
  let run: ReviewTracker | undefined;

  pi.on("before_agent_start", (event, ctx) => {
    run = undefined;
    const options = event.systemPromptOptions as { selectedTools?: string[]; promptGuidelines?: string[] };
    if (!options.selectedTools?.includes(gate)) return;
    const add = (text: string) => {
      options.promptGuidelines ??= [];
      if (!options.promptGuidelines.includes(text)) options.promptGuidelines.push(text);
    };
    // `--tools` can leave out any of our tools, and a tool the model calls directly can be switched off.
    // Never point the model at one it cannot use.
    const available = (tool: string) =>
      reach === "direct" ? options.selectedTools?.includes(tool) : pi.getAllTools().some((t) => t.name === tool);
    if (available("rlm_load")) add(steeringGuideline(reach));
    const { provider, id } = ctx?.model ?? {};
    // A session already running on the advisor's model would only be reviewing itself.
    if (!advisor || !available("rlm_advise") || (provider === config.advisor?.provider && id === config.advisor?.model)) return;
    // Stand down completely while the advisor is paused for quota cooldown or disabled for billing limits.
    if (advisor.unavailableReason(ctx?.model)) return;
    if (advisor.callsLeft !== 0) add(advisorGuideline(reach));
    // Intermediate pi-loop turns (non-terminal workflow phases, polls, dynamic iterations) are not final answers.
    if (loopState?.suppressSettleHooks()) return;
    run = new ReviewTracker();
  });
  if (!advisor) return;

  pi.on("tool_result", (event) => {
    run?.record(event.toolName, event.isError, event.details);
  });

  pi.on("agent_before_settle", (event, ctx) => {
    // Leave aborted and failed runs alone, and runs that go on anyway.
    if (
      !run ||
      loopState?.suppressSettleHooks() ||
      event.outcome !== "completed" ||
      event.continue ||
      event.context.pendingMessages.length > 0 ||
      advisor.callsLeft === 0 ||
      advisor.unavailableReason(ctx?.model)
    ) return undefined;
    const due = run.next();
    if (!due) return undefined;
    const reminder = { type: "custom_message" as const, customType: "pi-recurse-review", content: reminderText(due, reach), display: false };
    return { entries: [...event.entries, reminder], continue: true };
  });

  // An unreviewed answer must not look like an approved one.
  pi.on("agent_settled", (event, ctx) => {
    const suppressed = loopState?.suppressSettleHooks() ?? false;
    const reason = event.aborted || suppressed ? undefined : run?.unapproved();
    run = undefined;
    if (!reason) return;
    // Quota/billing pause already notifies once on transition; avoid spamming per-turn failure warnings.
    if (reason === "the review failed" && advisor.unavailableReason(ctx?.model)) return;
    const budget = advisor.callsLeft === 0 ? " (advisorMaxCalls is used up)" : "";
    try {
      ctx.ui.notify(`pi-recurse: this answer is not approved by the advisor: ${reason}${budget}`, "warning");
    } catch {
      // no UI (print mode)
    }
  });
}
