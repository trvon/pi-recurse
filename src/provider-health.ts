export type ProviderLimitKind = "quota" | "billing";

export interface ProviderLimitError {
  kind: ProviderLimitKind;
  retryAfterMs?: number;
  detail: string;
}

export interface ModelHealthStatus {
  model: string;
  kind: ProviderLimitKind;
  state: "cooldown" | "disabled";
  /** Milliseconds until next paced probe (only for cooldown). */
  remainingMs?: number;
  streak: number;
  detail: string;
}

export interface HealthEvent {
  type: "degraded" | "recovered";
  model: string;
  kind?: ProviderLimitKind;
  remainingMs?: number;
  detail?: string;
}

export const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
export const MAX_COOLDOWN_MS = 15 * 60_000;

function statusAfterLabel(message: string, label: string): number | undefined {
  const idx = message.indexOf(label);
  if (idx < 0) return undefined;
  let cursor = idx + label.length;
  while (cursor < message.length && " \t\r\n".includes(message[cursor]!)) cursor++;
  if (message[cursor] === ":" || message[cursor] === "=") cursor++;
  while (cursor < message.length && " \t\r\n".includes(message[cursor]!)) cursor++;
  const digits = message.slice(cursor, cursor + 3);
  if (digits.length !== 3 || [...digits].some((c) => c < "0" || c > "9")) return undefined;
  const next = message[cursor + 3];
  if (next !== undefined && next >= "0" && next <= "9") return undefined;
  return Number(digits);
}

function extractHttpStatus(error: unknown, lower: string): number | undefined {
  if (error && typeof error === "object") {
    const o = error as { status?: unknown; statusCode?: unknown };
    if (typeof o.status === "number") return o.status;
    if (typeof o.statusCode === "number") return o.statusCode;
  }
  const textual =
    /\bhttp\/\d(?:\.\d)?\s+(\d{3})\b/.exec(lower) ??
    /\bhttp error\s+(\d{3})\b/.exec(lower) ??
    /\bhttp\s+(\d{3})\b/.exec(lower);
  if (textual) return Number(textual[1]);
  const wrapped = statusAfterLabel(lower, "status code") ?? statusAfterLabel(lower, "status");
  if (wrapped !== undefined) return wrapped;
  const bare = /(?:^\s*|\bfailed:\s*)(\d{3})\b/.exec(lower);
  return bare ? Number(bare[1]) : undefined;
}

function parseDurationMs(value: string, unit: string | undefined): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const u = (unit ?? "s").toLowerCase();
  const ms = u === "ms" ? n : u.startsWith("m") ? n * 60_000 : u.startsWith("h") ? n * 3_600_000 : n * 1_000;
  return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, Math.round(ms)));
}

function extractRetryAfterMs(error: unknown, lower: string): number | undefined {
  if (error && typeof error === "object") {
    const o = error as { retryAfterMs?: unknown; retryAfter?: unknown };
    if (typeof o.retryAfterMs === "number" && Number.isFinite(o.retryAfterMs) && o.retryAfterMs > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, Math.round(o.retryAfterMs)));
    }
    if (typeof o.retryAfter === "number" && Number.isFinite(o.retryAfter) && o.retryAfter > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, Math.round(o.retryAfter * 1_000)));
    }
  }
  const m =
    /\bretry[- ]?after(?:\s*[:=]\s*|\s+)(\d+(?:\.\d+)?)\s*(ms|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?)?\b/.exec(lower) ??
    /\btry again in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?)\b/.exec(lower) ??
    /\bretrydelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|s|m)\b/.exec(lower);
  return m ? parseDurationMs(m[1]!, m[2]) : undefined;
}

const BILLING_PATTERNS = [
  /\binsufficient[_ ]quota\b/,
  /\bexceeded your current quota\b/,
  /\bcheck your plan and billing\b/,
  /\bcredit balance\b/,
  /\b(?:out of|no|insufficient)\s+(?:credits?|balance|funds)\b/,
  /\bpayment required\b/,
  /\bbilling\s+(?:limit|hard limit|quota|not active|disabled|error|issue|threshold|cap|required|details)\b/,
  /\b(?:spend|spending|monthly|hard|usage)\s+limit\b/,
  /\baccount\s+(?:suspended|disabled|deactivated)\b/,
  /\bplan\s+limit\b/,
];

const QUOTA_PATTERNS = [
  /\brate[_ ]?limit(?:ed|ing|s)?\b/,
  /\btoo many requests\b/,
  /\bresource[_ ]exhausted\b/,
  /\bquota[_ ]exceeded\b/,
  /\bover\s+quota\b/,
  /\b(?:requests?|tokens?)\s+per\s+(?:second|minute|hour|day)\b/,
  /\bthrottl(?:ed|ing)\b/,
];

/**
 * Classify provider errors into hard billing/credit limits vs transient rate/quota limits.
 * Returns undefined for aborts, input-size errors, or ordinary non-limit failures.
 */
export function classifyProviderError(error: unknown): ProviderLimitError | undefined {
  if (error && typeof error === "object" && (error as { stopReason?: unknown }).stopReason === "aborted") {
    return undefined;
  }
  const raw =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error);
  const lower = raw.toLowerCase();
  const status = extractHttpStatus(error, lower);

  if (status === 402 || BILLING_PATTERNS.some((p) => p.test(lower))) {
    return { kind: "billing", detail: raw };
  }
  if (status === 429 || QUOTA_PATTERNS.some((p) => p.test(lower))) {
    return { kind: "quota", retryAfterMs: extractRetryAfterMs(error, lower), detail: raw };
  }
  return undefined;
}

interface Entry {
  kind: ProviderLimitKind;
  state: "cooldown" | "disabled";
  until: number;
  streak: number;
  probing: boolean;
  detail: string;
}

export type AcquireResult =
  | { allowed: true; probe: boolean }
  | { allowed: false; kind: ProviderLimitKind; state: "cooldown" | "disabled"; remainingMs?: number; detail: string };

/**
 * Per-model paced circuit breaker for quota and billing limit errors.
 * - Quota/rate-limit errors enter exponential cooldown (base * 2^(streak-1), capped at 15 min)
 *   and allow one paced probe at a time once the cooldown elapses.
 * - Billing/credit errors disable the model for the session until manually reset.
 */
export class ProviderHealth {
  private readonly entries = new Map<string, Entry>();
  private readonly baseCooldownMs: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: HealthEvent) => void;

  constructor(options: { baseCooldownMs?: number; now?: () => number; onEvent?: (event: HealthEvent) => void } = {}) {
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  /** Inspect current unavailability without consuming a probe slot. */
  blocked(model: string): { kind: ProviderLimitKind; state: "cooldown" | "disabled"; remainingMs?: number; detail: string } | undefined {
    const e = this.entries.get(model);
    if (!e) return undefined;
    if (e.state === "disabled") return { kind: e.kind, state: "disabled", detail: e.detail };
    const remaining = e.until - this.now();
    if (remaining > 0) return { kind: e.kind, state: "cooldown", remainingMs: remaining, detail: e.detail };
    if (e.probing) return { kind: e.kind, state: "cooldown", remainingMs: 0, detail: e.detail };
    return undefined;
  }

  /**
   * Attempt to acquire permission to call `model`.
   * When a cooldown has elapsed, exactly one caller receives `{ allowed: true, probe: true }`.
   */
  tryAcquire(model: string): AcquireResult {
    const e = this.entries.get(model);
    if (!e) return { allowed: true, probe: false };
    if (e.state === "disabled") {
      return { allowed: false, kind: e.kind, state: "disabled", detail: e.detail };
    }
    const remaining = e.until - this.now();
    if (remaining > 0) {
      return { allowed: false, kind: e.kind, state: "cooldown", remainingMs: remaining, detail: e.detail };
    }
    if (e.probing) {
      return { allowed: false, kind: e.kind, state: "cooldown", remainingMs: 0, detail: e.detail };
    }
    e.probing = true;
    return { allowed: true, probe: true };
  }

  /** Release an in-flight probe slot when a call fails for a non-limit reason (e.g. abort or network). */
  releaseProbe(model: string): void {
    const e = this.entries.get(model);
    if (e) e.probing = false;
  }

  recordSuccess(model: string): void {
    const prev = this.entries.get(model);
    if (!prev) return;
    this.entries.delete(model);
    this.onEvent?.({ type: "recovered", model });
  }

  recordFailure(model: string, error: unknown): ProviderLimitError | undefined {
    const classified = classifyProviderError(error);
    if (!classified) {
      this.releaseProbe(model);
      return undefined;
    }
    const prev = this.entries.get(model);
    const streak = (prev?.streak ?? 0) + 1;
    if (classified.kind === "billing") {
      const wasDisabled = prev?.state === "disabled";
      this.entries.set(model, {
        kind: "billing",
        state: "disabled",
        until: Number.POSITIVE_INFINITY,
        streak,
        probing: false,
        detail: classified.detail,
      });
      if (!wasDisabled) {
        this.onEvent?.({ type: "degraded", model, kind: "billing", detail: classified.detail });
      }
      return classified;
    }
    const backoff = Math.min(MAX_COOLDOWN_MS, this.baseCooldownMs * 2 ** Math.min(streak - 1, 10));
    const cooldownMs = Math.max(backoff, classified.retryAfterMs ?? 0);
    this.entries.set(model, {
      kind: "quota",
      state: "cooldown",
      until: this.now() + cooldownMs,
      streak,
      probing: false,
      detail: classified.detail,
    });
    if (!prev || prev.probing || prev.state !== "cooldown") {
      this.onEvent?.({ type: "degraded", model, kind: "quota", remainingMs: cooldownMs, detail: classified.detail });
    }
    return classified;
  }

  summary(): ModelHealthStatus[] {
    const now = this.now();
    const out: ModelHealthStatus[] = [];
    for (const [model, e] of this.entries) {
      if (e.state === "disabled") {
        out.push({ model, kind: e.kind, state: "disabled", streak: e.streak, detail: e.detail });
      } else {
        const remaining = Math.max(0, e.until - now);
        out.push({ model, kind: e.kind, state: "cooldown", remainingMs: remaining, streak: e.streak, detail: e.detail });
      }
    }
    return out;
  }

  reset(model?: string): void {
    if (model) this.entries.delete(model);
    else this.entries.clear();
  }
}

export function formatDuration(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1_000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m${rem}s` : `${mins}m`;
}
