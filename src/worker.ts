import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { RecurseConfig, ThinkingLevel } from "./config.js";
import { parseModelSpec } from "./config.js";
import { Limiter } from "./limiter.js";
import {
  AdaptivePacingController,
  isInputSizeError,
  type PromptContextChunk,
  type PromptContextPart,
  type PromptPacingTelemetry,
  partitionContext,
  progressMeasure,
  renderContextChunks,
  renderPrompt,
  requestChars,
} from "./prompt-pacing.js";
import { formatDuration, ProviderHealth, type ProviderLimitKind } from "./provider-health.js";

/** The parts of pi's model registry this extension uses. */
export interface ModelRuntime {
  find(provider: string, modelId: string): unknown | undefined;
  completeSimple(model: unknown, context: unknown, options?: { signal?: AbortSignal; maxTokens?: number; reasoning?: Exclude<ThinkingLevel, "off">; temperature?: number }): Promise<WorkerMessage>;
}

/** Adapt Pi's extension facade, which exposes streamSimple but not completeSimple. */
export function workerRuntime(registry: Pick<ModelRegistry, "find" | "streamSimple">): ModelRuntime {
  return {
    find: (provider, id) => registry.find(provider, id),
    completeSimple: (model, context, options) => registry.streamSimple(
      // Models come from this registry; Worker builds a single-user-message Context.
      model as Parameters<ModelRegistry["streamSimple"]>[0],
      context as Parameters<ModelRegistry["streamSimple"]>[1],
      options,
    ).result(),
  };
}

/** The parts of an assistant message this extension reads. */
export interface WorkerMessage {
  content: { type: string; text?: string }[];
  stopReason?: string;
  errorMessage?: string;
  usage?: { input?: number; output?: number };
}

export interface QueryInput {
  prompt: string;
  /** Text inserted before the prompt as context. */
  context?: string;
  /** Structural source parts used only by adaptive partitioning; context remains the fixed-mode payload. */
  contextParts?: PromptContextPart[];
  system?: string;
  model?: string;
  maxTokens?: number;
}

export interface QueryResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  stopReason: string;
  truncated: boolean;
  empty: boolean;
  /** Wall time including limiter queueing and all adaptive physical calls. */
  durationMs: number;
  /** Present only in adaptive mode; fixed output remains byte-for-byte compatible. */
  pacing?: PromptPacingTelemetry;
}

/**
 * Whether a model is served from this machine or the local network, judged by its base URL:
 * loopback, private IPv4 ranges, link-local, IPv6 unique-local, and `.local` / `.localhost` names.
 */
export function isLocalModel(model: unknown): boolean {
  const baseUrl = (model as { baseUrl?: unknown } | undefined)?.baseUrl;
  if (typeof baseUrl !== "string" || !baseUrl) return false;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || host.startsWith("fe80:")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** What differs between the worker and the advisor beyond their settings. */
export interface WorkerRole {
  /** Tool and setting named when the call budget is used up. */
  tool: string;
  budgetKey: string;
  promptLimitKey: string;
  label: string;
  /** undefined leaves the provider's default; some reasoning models reject any other. */
  temperature: number | undefined;
}

interface ResolvedModel {
  model: unknown;
  name: string;
}

class ProviderResponseError extends Error {
  constructor(readonly stopReason: string, message: string) {
    super(message);
  }
}

export class ProviderUnavailableError extends Error {
  constructor(
    readonly label: string,
    readonly model: string,
    readonly kind: ProviderLimitKind,
    readonly state: "cooldown" | "disabled",
    readonly remainingMs?: number,
    readonly detail?: string,
  ) {
    const why =
      state === "disabled"
        ? `${kind} limit reached (disabled for this session; run /recurse reset after resolving)`
        : remainingMs && remainingMs > 0
          ? `${kind} limit reached (paused for ${formatDuration(remainingMs)})`
          : `${kind} limit reached (probe already in progress)`;
    super(`${label} ${model} unavailable: ${why}`);
  }
}

class InputSizeRejection extends Error {
  constructor(readonly attemptedChars: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const SYNTHESIS_PREFIX =
  "Synthesize the partial worker results into one answer to the original task. Use only the supplied results. " +
  "Preserve source paths, exact quotes, and repeated occurrences unless the original task explicitly requests deduplication. " +
  "Follow the original task's required output format. " +
  "When the partial results contain no answer, use the original task's requested empty or no-match representation.\n\nOriginal task:\n";

function synthesisPrompt(original: string): string {
  return `${SYNTHESIS_PREFIX}${original}`;
}

function forbidsEmptyResult(prompt: string): boolean {
  const directive = String.raw`(?:return|use|respond with|produce)\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})`;
  const explicit = /\b(?:(?:do not|don't|must not|mustn't|should not|shouldn't|may not|cannot|can't)\s+(?:(?:ever|under any circumstances)\s+)?(?:return|use|respond with|produce)|not (?:allowed|permitted) to\s+(?:return|use|respond with|produce))\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})/i;
  const neverDirect = /\bnever\s+(?:(?:(?:should|must|may|can)\s+you\s+(?:ever\s+)?)|(?:(?:ever|under (?:any|no) circumstances)\s+)?)(?:return|use|respond with|produce)\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})/i;
  const parentheticalProhibition = /\b(?:never|do not|don't|must not|mustn't|should not|shouldn't|may not|cannot|can't|not (?:allowed|permitted)(?: to)?)\s*(?:ever\s*)?(?:,|—|–|\()\s*[^,—–()\n]{1,60}(?:,|—|–|\))\s*(?:(?:should|must|may|can)\s+)?(?:you\s+)?(?:ever\s+)?(?:to\s+)?(?:return|use|respond with|produce)\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})/i;
  const invertedParenthetical = /\bnever\s+(?:should|must|may|can)\s+you(?:\s+ever)?\s*(?:,|—|–|\()\s*[^,—–()\n]{1,60}(?:,|—|–|\))\s*(?:ever\s+)?(?:return|use|respond with|produce)\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})/i;
  const precedingNegation = new RegExp(String.raw`\bno circumstances\b[^,.!?;\n]{0,100}\b${directive}`, "i");
  return explicit.test(prompt) || neverDirect.test(prompt) || parentheticalProhibition.test(prompt) || invertedParenthetical.test(prompt) || precedingNegation.test(prompt);
}

function allowsEmptyResult(prompt: string): boolean {
  const emptyContract = /\b(?:return|use|respond with|produce)\s+(?:(?:an?\s+)?empty (?:string|output)|["']{2})/i;
  return emptyContract.test(prompt) && !forbidsEmptyResult(prompt);
}

function groupLabel(parts: readonly PromptContextPart[], index: number): string {
  const compact = (label: string) => (label.length > 120 ? `…${label.slice(-119)}` : label);
  const labels = [...new Set(parts.map((part) => compact(part.label)))];
  const joined = labels.slice(0, 3).join(", ");
  return labels.length > 3 ? `${joined}, +${labels.length - 3} more [group ${index + 1}]` : `${joined || "context"} [group ${index + 1}]`;
}

interface UsageAccumulator {
  input: number;
  output: number;
  inputComplete: boolean;
  outputComplete: boolean;
}

function recordUsageFields(usage: UsageAccumulator, fields: { input?: number; output?: number } | undefined): void {
  if (fields?.input === undefined) usage.inputComplete = false;
  else usage.input += fields.input;
  if (fields?.output === undefined) usage.outputComplete = false;
  else usage.output += fields.output;
}

function recordUsage(usage: UsageAccumulator, message: WorkerMessage): void {
  recordUsageFields(usage, message.usage);
}

function usageValue(usage: UsageAccumulator, key: "input" | "output"): number | undefined {
  return usage[key === "input" ? "inputComplete" : "outputComplete"] ? usage[key] : undefined;
}

function chunksToParts(chunks: readonly PromptContextChunk[]): PromptContextPart[] {
  const parts: PromptContextPart[] = [];
  let priorIndex: number | undefined;
  for (const chunk of chunks) {
    const prior = parts.at(-1);
    if (prior && priorIndex === chunk.partIndex && prior.label === chunk.label && prior.kind === chunk.kind) {
      prior.text += chunk.text;
      continue;
    }
    const part: PromptContextPart = { label: chunk.label, text: chunk.text, kind: chunk.kind };
    if (chunk.framed) part.framed = true;
    if (chunk.framed && (chunk.continuation || chunk.chunkIndex > 0)) part.continuation = true;
    if (chunk.lineage) part.lineage = chunk.lineage;
    else if (chunk.chunkCount > 1) part.lineage = `remaining from part ${chunk.chunkIndex + 1}/${chunk.chunkCount}`;
    parts.push(part);
    priorIndex = chunk.partIndex;
  }
  return parts;
}

interface StageOutput {
  result: QueryResult;
  label: string;
}

export class Worker {
  private calls = 0;
  private readonly limiter: Limiter;
  private readonly childLimiters = new Map<number, Limiter>();
  private readonly health: ProviderHealth;

  constructor(
    private readonly config: RecurseConfig,
    private readonly role: WorkerRole = {
      tool: "llm_query",
      budgetKey: "maxCalls",
      promptLimitKey: "maxPromptChars",
      label: "worker",
      temperature: config.workerTemperature,
    },
    health?: ProviderHealth,
  ) {
    this.limiter = new Limiter(config.concurrency);
    this.health = health ?? new ProviderHealth({ baseCooldownMs: config.quotaCooldownMs });
  }

  get providerHealth(): ProviderHealth {
    return this.health;
  }

  /** Limit active children per depth, not globally: a parent must be able to await a descendant. */
  runChild<T>(depth: number, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let limiter = this.childLimiters.get(depth);
    if (!limiter) {
      limiter = new Limiter(this.config.childConcurrency);
      this.childLimiters.set(depth, limiter);
    }
    return limiter.run(task, signal);
  }

  get callsUsed(): number {
    return this.calls;
  }

  get callsLeft(): number | undefined {
    return this.config.maxCalls === undefined ? undefined : Math.max(0, this.config.maxCalls - this.calls);
  }

  /**
   * Model to use: the per-call override; else the session model when it is local and
   * `preferLocalSessionModel` is on (it is already loaded); else `configured` (the worker, or the
   * child model for rlm_query); else the session model.
   */
  resolveModel(
    runtime: ModelRuntime, sessionModel: unknown, override?: string, configured: RecurseConfig["worker"] = this.config.worker,
  ): ResolvedModel {
    const parsed = override ? parseModelSpec(override) : undefined;
    if (override && !parsed) throw new Error(`model "${override}" must look like "provider/model"`);
    const preferSession = !parsed && this.config.preferLocalSessionModel && sessionModel !== undefined && isLocalModel(sessionModel);
    const spec = parsed ?? (preferSession ? undefined : configured);
    if (spec) {
      const model = runtime.find(spec.provider, spec.model);
      if (!model) throw new Error(`model ${spec.provider}/${spec.model} is not configured in pi`);
      return { model, name: `${spec.provider}/${spec.model}` };
    }
    if (!sessionModel) throw new Error("no worker model: set worker in pi-recurse.json or pick a session model");
    const m = sessionModel as { provider?: string; id?: string };
    return { model: sessionModel, name: `${m.provider ?? "?"}/${m.id ?? "?"}` };
  }

  /** Try configured workerFallback, then active sessionModel (when distinct from primary). Never used for rlm_advise. */
  private tryAcquireFallback(runtime: ModelRuntime, sessionModel: unknown, primaryName: string): ResolvedModel | undefined {
    if (this.role.tool === "rlm_advise") return undefined;
    const candidates: ResolvedModel[] = [];
    const fb = this.config.workerFallback;
    if (fb) {
      const fbName = `${fb.provider}/${fb.model}`;
      if (fbName !== primaryName) {
        const model = runtime.find(fb.provider, fb.model);
        if (model) candidates.push({ model, name: fbName });
      }
    }
    if (sessionModel !== undefined) {
      const m = sessionModel as { provider?: string; id?: string };
      const sessionName = `${m.provider ?? "?"}/${m.id ?? "?"}`;
      if (sessionName !== primaryName && !candidates.some((c) => c.name === sessionName)) {
        candidates.push({ model: sessionModel, name: sessionName });
      }
    }
    for (const candidate of candidates) {
      if (this.health.tryAcquire(candidate.name).allowed) return candidate;
    }
    return undefined;
  }

  /**
   * Resolve a healthy model for worker or child calls: prefers primary, falls back to
   * workerFallback or sessionModel when primary is in quota cooldown or billing-disabled.
   */
  resolveAvailableModel(
    runtime: ModelRuntime,
    sessionModel: unknown,
    override?: string,
    configured: RecurseConfig["worker"] = this.config.worker,
  ): ResolvedModel {
    const primary = this.resolveModel(runtime, sessionModel, override, configured);
    const acq = this.health.tryAcquire(primary.name);
    if (acq.allowed) return primary;
    const fallback = this.tryAcquireFallback(runtime, sessionModel, primary.name);
    if (fallback) return fallback;
    throw new ProviderUnavailableError(this.role.label, primary.name, acq.kind, acq.state, acq.remainingMs, acq.detail);
  }

  buildPrompt(input: QueryInput): string {
    const prompt = renderPrompt(input.prompt, input.context);
    if (prompt.length > this.config.maxPromptChars) {
      const hint =
        this.role.tool === "rlm_advise"
          ? `Reduce work/evidence or raise ${this.role.promptLimitKey} in pi-recurse.json.`
          : "Split the context into smaller pieces (rlm_peek ranges or files).";
      throw new Error(`${this.role.tool} prompt is ${prompt.length} chars; the limit is ${this.config.maxPromptChars}. ${hint}`);
    }
    return prompt;
  }

  private async physicalQuery(
    runtime: ModelRuntime,
    resolved: ResolvedModel,
    input: QueryInput,
    prompt: string,
    signal?: AbortSignal,
    pacing?: AdaptivePacingController,
    usage?: UsageAccumulator,
  ): Promise<QueryResult> {
    const started = performance.now();
    let message: WorkerMessage;
    try {
      message = await this.limiter.run(() => {
        if (this.config.maxCalls !== undefined && this.calls >= this.config.maxCalls) {
          throw new Error(`${this.role.tool} budget of ${this.config.maxCalls} calls is used up (${this.role.budgetKey} in pi-recurse.json)`);
        }
        pacing?.reserveCall(this.role.tool);
        this.calls++;
        // completeSimple maps provider-neutral reasoning to the model's native options.
        // "off" is represented by an absent reasoning level in Pi's simple API.
        return runtime.completeSimple(
          resolved.model,
          {
            systemPrompt: input.system ?? this.config.workerSystemPrompt,
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
          },
          {
            signal,
            maxTokens: input.maxTokens ?? this.config.workerMaxTokens,
            reasoning: this.config.workerThinking === "off" ? undefined : this.config.workerThinking,
            temperature: this.role.temperature,
          },
        );
      }, signal);
    } catch (error) {
      if (usage) {
        const thrownUsage = error && typeof error === "object"
          ? (error as { usage?: { input?: number; output?: number } }).usage
          : undefined;
        recordUsageFields(usage, thrownUsage);
      }
      this.health.recordFailure(resolved.name, error);
      throw error;
    }
    if (usage) recordUsage(usage, message);
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      const err = new ProviderResponseError(
        message.stopReason,
        `${this.role.label} ${resolved.name} failed: ${message.errorMessage ?? message.stopReason}`,
      );
      if (message.stopReason === "error") this.health.recordFailure(resolved.name, err);
      else this.health.releaseProbe(resolved.name);
      throw err;
    }
    this.health.recordSuccess(resolved.name);
    const text = message.content
      .filter((content) => content.type === "text")
      .map((content) => content.text ?? "")
      .join("");
    return {
      text,
      model: resolved.name,
      inputTokens: message.usage?.input,
      outputTokens: message.usage?.output,
      stopReason: message.stopReason ?? "unknown",
      truncated: message.stopReason === "length",
      empty: text.trim().length === 0,
      durationMs: Math.round(performance.now() - started),
    };
  }

  private adaptiveFailure(reason: string): Error {
    return new Error(`${this.role.tool} adaptive pacing could not complete: ${reason}`);
  }

  private async adaptiveCall(
    runtime: ModelRuntime,
    resolved: ResolvedModel,
    base: QueryInput,
    prompt: string,
    context: string | undefined,
    pacing: AdaptivePacingController,
    usage: UsageAccumulator,
    signal?: AbortSignal,
  ): Promise<QueryResult> {
    const rendered = renderPrompt(prompt, context);
    if (rendered.length > this.config.maxPromptChars) {
      throw this.adaptiveFailure(`a physical request would be ${rendered.length} chars, above maxPromptChars=${this.config.maxPromptChars}`);
    }
    try {
      const result = await this.physicalQuery(runtime, resolved, { ...base, prompt, context, contextParts: undefined }, rendered, signal, pacing, usage);
      pacing.accept(rendered.length);
      return result;
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (isInputSizeError(error)) throw new InputSizeRejection(rendered.length, error);
      throw error;
    }
  }

  private resizeAfterRejection(pacing: AdaptivePacingController, rejection: InputSizeRejection): void {
    if (!pacing.rejectInputSize(rejection.attemptedChars)) {
      throw this.adaptiveFailure(
        `provider rejected ${rejection.attemptedChars} input chars and the window cannot shrink below adaptiveMinPromptChars=${this.config.adaptiveMinPromptChars}`,
      );
    }
  }

  /** Process source parts without repeating successful groups after a later size rejection. */
  private async processParts(
    runtime: ModelRuntime,
    resolved: ResolvedModel,
    input: QueryInput,
    prompt: string,
    initial: PromptContextPart[],
    stage: string,
    pacing: AdaptivePacingController,
    usage: UsageAccumulator,
    signal?: AbortSignal,
    requireSingleOutput = false,
  ): Promise<StageOutput[]> {
    const outputs: StageOutput[] = [];
    let remaining = initial;
    let ordinal = 0;
    while (remaining.length > 0) {
      signal?.throwIfAborted();
      if (pacing.callsLeft === 0) pacing.reserveCall(this.role.tool);
      const groups = partitionContext(remaining, prompt, pacing.window, pacing.callsLeft);
      if (groups.length === 0) {
        throw this.adaptiveFailure(
          `no ${stage} partition fits the ${pacing.window}-character window and remaining adaptive call budget of ${pacing.callsLeft}`,
        );
      }
      if (requireSingleOutput && outputs.length + groups.length !== 1) {
        throw this.adaptiveFailure(`${stage} cannot produce one final result within adaptiveMaxDepth=${this.config.adaptiveMaxDepth}`);
      }
      if (outputs.length + groups.length > 1 && groups.length >= pacing.callsLeft) {
        throw this.adaptiveFailure(
          `${stage} needs ${groups.length} calls plus at least one synthesis call, but only ${pacing.callsLeft} adaptive calls remain`,
        );
      }
      let resized = false;
      let replanned = false;
      for (let index = 0; index < groups.length; index++) {
        signal?.throwIfAborted();
        const group = groups[index] ?? [];
        try {
          pacing.recordPartition(1);
          const windowBefore = pacing.window;
          const result = await this.adaptiveCall(runtime, resolved, input, prompt, renderContextChunks(group), pacing, usage, signal);
          const intermediate = outputs.length + groups.length > 1;
          if (intermediate && result.truncated) {
            throw this.adaptiveFailure(
              `an intermediate ${stage} reply hit the output token limit; raise max_tokens or workerMaxTokens (input pacing is not retried for output truncation)`,
            );
          }
          if (intermediate && result.empty && !allowsEmptyResult(input.prompt)) {
            throw this.adaptiveFailure(`an intermediate ${stage} reply was empty`);
          }
          outputs.push({ result, label: groupLabel(group, ordinal++) });
          const tail = groups.slice(index + 1).flat();
          if (tail.length > 0 && pacing.window > windowBefore) {
            remaining = chunksToParts(tail);
            replanned = true;
            break;
          }
        } catch (error) {
          if (!(error instanceof InputSizeRejection)) throw error;
          this.resizeAfterRejection(pacing, error);
          remaining = chunksToParts(groups.slice(index).flat());
          resized = true;
          break;
        }
      }
      if (!resized && !replanned) remaining = [];
    }
    return outputs;
  }

  private async synthesize(
    runtime: ModelRuntime,
    resolved: ResolvedModel,
    input: QueryInput,
    items: PromptContextPart[],
    pacing: AdaptivePacingController,
    usage: UsageAccumulator,
    signal?: AbortSignal,
  ): Promise<QueryResult> {
    const prompt = synthesisPrompt(input.prompt);
    let current = items;
    for (let depth = 1; depth <= this.config.adaptiveMaxDepth; depth++) {
      pacing.recordSynthesisDepth(depth);
      const outputs = await this.processParts(
        runtime, resolved, input, prompt, current, "synthesis", pacing, usage, signal,
        depth === this.config.adaptiveMaxDepth,
      );
      if (outputs.length === 1 || (allowsEmptyResult(input.prompt) && outputs.every(({ result }) => result.empty))) {
        const final = outputs[0]!.result;
        if (final.empty && forbidsEmptyResult(input.prompt)) throw this.adaptiveFailure("the final synthesis reply was empty despite the original task forbidding empty output");
        return final;
      }
      const next: PromptContextPart[] = outputs.map(({ result }, index) => {
        if (result.truncated) {
          throw this.adaptiveFailure("an intermediate synthesis reply hit the output token limit; raise max_tokens or workerMaxTokens (input pacing is not retried for output truncation)");
        }
        if (result.empty && !allowsEmptyResult(input.prompt)) throw this.adaptiveFailure("an intermediate synthesis reply was empty");
        return { label: `synthesis depth ${depth}, group ${index + 1}`, text: result.text, kind: "result" };
      });
      if (progressMeasure(next) >= progressMeasure(current)) {
        throw this.adaptiveFailure(`synthesis made no strict progress at depth ${depth}`);
      }
      current = next;
    }
    throw this.adaptiveFailure(`synthesis exceeded adaptiveMaxDepth=${this.config.adaptiveMaxDepth}`);
  }

  private async adaptiveQuery(runtime: ModelRuntime, sessionModel: unknown, input: QueryInput, signal?: AbortSignal, resolvedOverride?: ResolvedModel): Promise<QueryResult> {
    const started = performance.now();
    const resolved = resolvedOverride ?? this.resolveAvailableModel(runtime, sessionModel, input.model);
    const pacing = new AdaptivePacingController({
      maxPromptChars: this.config.maxPromptChars,
      minPromptChars: this.config.adaptiveMinPromptChars,
      maxCalls: this.config.adaptiveMaxCalls,
      maxDepth: this.config.adaptiveMaxDepth,
    });
    const usage: UsageAccumulator = { input: 0, output: 0, inputComplete: true, outputComplete: true };
    try {
      const fullChars = requestChars(input.prompt, input.context);
      if (input.context === undefined && fullChars > this.config.maxPromptChars) {
        throw this.adaptiveFailure(`the prompt is ${input.prompt.length} chars; maxPromptChars=${this.config.maxPromptChars} is an absolute cap`);
      }
      if (fullChars <= pacing.window) {
        try {
          const direct = await this.adaptiveCall(runtime, resolved, input, input.prompt, input.context, pacing, usage, signal);
          if (direct.empty && forbidsEmptyResult(input.prompt)) {
            throw this.adaptiveFailure("the direct reply was empty despite the original task forbidding empty output");
          }
          return {
            ...direct,
            inputTokens: usageValue(usage, "input"),
            outputTokens: usageValue(usage, "output"),
            durationMs: Math.round(performance.now() - started),
            pacing: pacing.telemetry(),
          };
        } catch (error) {
          if (!(error instanceof InputSizeRejection)) throw error;
          this.resizeAfterRejection(pacing, error);
        }
      }
      if (input.context === undefined) {
        throw this.adaptiveFailure(`the prompt alone is ${fullChars} chars and does not fit the ${pacing.window}-character adaptive window`);
      }
      const synthesisBaseline = requestChars(synthesisPrompt(input.prompt), "");
      if (synthesisBaseline > pacing.window) {
        throw this.adaptiveFailure(
          `the synthesis prompt baseline is ${synthesisBaseline} chars and cannot fit the ${pacing.window}-character adaptive window`,
        );
      }
      const parts = input.contextParts?.length
        ? input.contextParts
        : [{ label: "context", text: input.context, kind: "literal" as const }];
      const mapped = await this.processParts(runtime, resolved, input, input.prompt, parts, "context", pacing, usage, signal);
      if (mapped.some(({ result: mappedResult }) => mappedResult.empty) && forbidsEmptyResult(input.prompt)) {
        throw this.adaptiveFailure("a context reply was empty despite the original task forbidding empty output");
      }
      let result: QueryResult;
      if (mapped.length === 1 || (allowsEmptyResult(input.prompt) && mapped.every(({ result: mappedResult }) => mappedResult.empty))) {
        result = mapped[0]!.result;
      } else {
        const summaries = mapped.map(({ result: mappedResult, label }) => {
          if (mappedResult.truncated) {
            throw this.adaptiveFailure("an intermediate map reply hit the output token limit; raise max_tokens or workerMaxTokens (input pacing is not retried for output truncation)");
          }
          if (mappedResult.empty && !allowsEmptyResult(input.prompt)) throw this.adaptiveFailure("an intermediate map reply was empty");
          return { label, text: mappedResult.text, kind: "result" as const };
        });
        result = await this.synthesize(runtime, resolved, input, summaries, pacing, usage, signal);
      }
      return {
        ...result,
        inputTokens: usageValue(usage, "input"),
        outputTokens: usageValue(usage, "output"),
        durationMs: Math.round(performance.now() - started),
        pacing: pacing.telemetry(),
      };
    } finally {
      pacing.close();
    }
  }

  async query(runtime: ModelRuntime, sessionModel: unknown, input: QueryInput, signal?: AbortSignal): Promise<QueryResult> {
    signal?.throwIfAborted();
    const resolved = this.resolveAvailableModel(runtime, sessionModel, input.model);
    const runWith = (target: ResolvedModel) => {
      if (this.config.promptPacing === "adaptive" && this.role.tool === "llm_query") {
        return this.adaptiveQuery(runtime, sessionModel, input, signal, target);
      }
      const prompt = this.buildPrompt(input);
      return this.physicalQuery(runtime, target, input, prompt, signal);
    };
    try {
      return await runWith(resolved);
    } catch (error) {
      this.health.releaseProbe(resolved.name);
      if (signal?.aborted) throw error;
      // If primary just tripped quota/billing, immediately retry once on a healthy fallback.
      if (this.health.blocked(resolved.name)) {
        const fallback = this.tryAcquireFallback(runtime, sessionModel, resolved.name);
        if (fallback) {
          try {
            return await runWith(fallback);
          } catch (fallbackError) {
            this.health.releaseProbe(fallback.name);
            throw fallbackError;
          }
        }
      }
      throw error;
    }
  }
}
