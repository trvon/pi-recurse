export type PromptPacingMode = "fixed" | "adaptive";

export type ContextPartKind = "file" | "literal" | "range" | "result";

/** A context part derived from handle metadata or an explicit literal/range selector. */
export interface PromptContextPart {
  label: string;
  text: string;
  kind: ContextPartKind;
  /** The text already carries its own file/source framing (as rlm_load file handles do). */
  framed?: boolean;
  /** This part starts after the source's embedded frame and needs a continuation marker. */
  continuation?: boolean;
  /** Stable source-segment identity retained when a rejected segment is split again. */
  lineage?: string;
}

export interface PromptContextChunk extends PromptContextPart {
  partIndex: number;
  chunkIndex: number;
  chunkCount: number;
}

export interface PromptPacingTelemetry {
  mode: "adaptive";
  calls: number;
  retries: number;
  partitions: number;
  synthesisDepth: number;
  initialWindowChars: number;
  finalWindowChars: number;
  rejectionBoundaryChars?: number;
}

export interface AdaptivePacingOptions {
  maxPromptChars: number;
  minPromptChars: number;
  maxCalls: number;
  maxDepth: number;
}

export function renderPrompt(prompt: string, context?: string): string {
  return context === undefined ? prompt : `<context>\n${context}\n</context>\n\n${prompt}`;
}

export function requestChars(prompt: string, context?: string): number {
  return renderPrompt(prompt, context).length;
}

/**
 * Provider-confirmed input-size failures only. Deliberately excludes generic "too large", output
 * limits, rate/overload/auth failures, and task-specific errors.
 */
function statusAfterLabel(message: string, label: string): number | undefined {
  const labelIndex = message.indexOf(label);
  if (labelIndex < 0) return undefined;
  let cursor = labelIndex + label.length;
  while (cursor < message.length && " \t\r\n".includes(message[cursor]!)) cursor++;
  if (message[cursor] === ":" || message[cursor] === "=") cursor++;
  while (cursor < message.length && " \t\r\n".includes(message[cursor]!)) cursor++;
  const digits = message.slice(cursor, cursor + 3);
  if (digits.length !== 3 || [...digits].some((char) => char < "0" || char > "9")) return undefined;
  const next = message[cursor + 3];
  if (next !== undefined && next >= "0" && next <= "9") return undefined;
  return Number(digits);
}

export function isInputSizeError(error: unknown): boolean {
  let raw: string;
  if (error instanceof Error) raw = error.message;
  else if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") raw = (error as { message: string }).message;
  else raw = String(error);
  const message = raw.toLowerCase();
  const details = error && typeof error === "object" ? error as { stopReason?: unknown; status?: unknown; statusCode?: unknown } : undefined;
  if (details?.stopReason === "aborted") return false;
  const excludedStatuses = [401, 403, 408, 429, 499, 500, 502, 503, 504];
  const status = typeof details?.status === "number" ? details.status : details?.statusCode;
  if (excludedStatuses.includes(typeof status === "number" ? status : -1)) return false;
  const textualHttpStatus = /\bhttp\/\d(?:\.\d)?\s+(\d{3})\b/.exec(message) ??
    /\bhttp error\s+(\d{3})\b/.exec(message) ??
    /\bhttp\s+(\d{3})\b/.exec(message);
  if (textualHttpStatus && excludedStatuses.includes(Number(textualHttpStatus[1]))) return false;
  const wrappedStatus = statusAfterLabel(message, "status code") ?? statusAfterLabel(message, "status");
  if (wrappedStatus !== undefined && excludedStatuses.includes(wrappedStatus)) return false;
  const bareStatus = /(?:^\s*|\bfailed:\s*)(\d{3})\b/.exec(message);
  if (bareStatus && excludedStatuses.includes(Number(bareStatus[1]))) return false;
  if (
    /\bhttp(?: error)?\s*429\b/.test(message) ||
    /\bhttp\/\d(?:\.\d)?\s+429\b/.test(message) ||
    /\b429\s*:/.test(message) ||
    /\b429\s+(?:too many (?:input tokens|requests)|rate limit)\b/.test(message)
  ) return false;
  if (/\b(rate limit|too many requests|quota|overload|overloaded|authentication|unauthori[sz]ed|forbidden|cancel(?:led|ed|ation)|aborted)\b/.test(message)) return false;
  if (/\bper (?:second|minute|hour)\b/.test(message)) return false;
  if (/\binput file\b/.test(message) || /\btask\b.{0,24}\b(input|prompt)\b/.test(message)) return false;

  const numericMessage = message.replace(/(?<=\d)[,_](?=\d)/g, "");
  const contextLimit = /(?:maximum context length|context window(?: size)?)\D{0,20}(\d+)/.exec(numericMessage);
  const completionCount =
    /(\d+)\s+(?:requested\s+)?(?:completion|output) tokens?/.exec(numericMessage) ??
    /requested (?:completion|output) tokens?\D{0,10}(\d+)/.exec(numericMessage) ??
    /(\d+)\s+(?:tokens?\s+)?(?:in|for) (?:the )?(?:completion|output)\b/.exec(numericMessage) ??
    /["']?(?:max_tokens|max_completion_tokens|max_output_tokens)["']?\s*(?:is\b\s*|=|:)\s*(\d+)/.exec(numericMessage);
  if (contextLimit && completionCount && Number(completionCount[1]) >= Number(contextLimit[1])) return false;

  const zeroInputBreakdown = /\b0\s+(?:tokens?\s+)?in (?:the )?messages\b/.test(message) &&
    /\b[1-9]\d*\s+(?:tokens?\s+)?in (?:the )?(?:completion|output)\b/.test(message);
  if (zeroInputBreakdown) return false;
  if (/\bimages?\b/.test(message) && /\b(?:size|count|number|limit|maximum)\b/.test(message)) return false;

  const causalInputOverflow = [
    /\b(?:input|prompt)(?:\s+tokens?(?:\s+count)?|\s+length|\s+size)\s+(?:exceed(?:s|ed|ing)?|overflow(?:s|ed|ing)?|(?:is|are)\s+too\s+(?:long|large)|too\s+(?:long|large))\b/,
    /\b(?:input|prompt)\s+(?:exceed(?:s|ed|ing)?|overflow(?:s|ed|ing)?).{0,30}\b(?:context|tokens?|length|characters?|bytes?)\b/,
    /\b(?:input|prompt)\s+(?:is|are)\s+too\s+(?:long|large)\b/,
    /\btoo many input tokens\b/,
  ].some((pattern) => pattern.test(message));
  if (causalInputOverflow) return true;

  const outputBudgetViolation =
    /["']?(?:max_tokens|max_completion_tokens|max_output_tokens)["']?.{0,48}(?:\b(?:exceed(?:s|ed|ing)?|(?:is\s+)?greater than|above|too (?:large|high)|must be (?:less|smaller|between)|must be in (?:the )?range|(?:must be\s+)?at most|no (?:more|greater) than|outside (?:the )?range)\b|(?:must be\s*)?(?:<=|<|≤))/.test(message);
  if (outputBudgetViolation) return false;

  const explicitOutputCause = /\b(?:requested\s+)?(?:output|completion|response)\b.{0,40}\b(?:exceed(?:s|ed|ing)?|too (?:long|large|high)|limit(?:ed)?|maximum|max)\b/.test(message);
  if (explicitOutputCause) return false;

  return [
    /context[_ -]?length[_ -]?exceeded/,
    /maximum context length/,
    /request.{0,40}(?:exceed(?:s|ed|ing)?|over).{0,30}available context size/,
    /request.{0,40}(?:exceed(?:s|ed|ing)?|over).{0,30}(?:context|input token).{0,20}(?:limit|maximum|max)/,
    /context window.{0,40}(?:exceed|overflow|too (?:long|large))/,
    /available context size.{0,40}(?:exceed|overflow|too (?:long|large))/,
    /(?:context|prompt|input).{0,30}(?:token|length|size).{0,30}(?:exceed|over).{0,20}(?:limit|maximum|max)/,
  ].some((pattern) => pattern.test(message));
}

/** Workflow-local adaptive state. It has no shared cache and closes idempotently. */
export class AdaptivePacingController {
  readonly initialWindowChars: number;
  private windowChars: number;
  private acceptedChars = 0;
  private rejectionChars: number | undefined;
  private calls = 0;
  private retries = 0;
  private partitions = 0;
  private synthesisDepth = 0;
  private closed = false;

  constructor(readonly options: AdaptivePacingOptions) {
    this.initialWindowChars = options.maxPromptChars;
    this.windowChars = options.maxPromptChars;
  }

  get window(): number {
    return this.windowChars;
  }

  get callsUsed(): number {
    return this.calls;
  }

  get callsLeft(): number {
    return Math.max(0, this.options.maxCalls - this.calls);
  }

  reserveCall(tool = "llm_query"): void {
    if (this.closed) throw new Error(`${tool} adaptive pacing workflow is closed`);
    if (this.calls >= this.options.maxCalls) {
      throw new Error(`${tool} adaptive call budget of ${this.options.maxCalls} physical calls is used up (adaptiveMaxCalls in pi-recurse.json)`);
    }
    this.calls++;
  }

  recordPartition(count = 1): void {
    if (count > 0) this.partitions += count;
  }

  recordSynthesisDepth(depth: number): void {
    this.synthesisDepth = Math.max(this.synthesisDepth, depth);
  }

  /** Aggressive recovery: move to 68% of the failed size/window and remember the boundary. */
  rejectInputSize(attemptedChars: number): boolean {
    this.retries++;
    this.rejectionChars = Math.min(this.rejectionChars ?? Number.POSITIVE_INFINITY, attemptedChars);
    const basis = Math.min(this.windowChars, attemptedChars);
    const next = Math.max(this.options.minPromptChars, Math.min(this.options.maxPromptChars, Math.floor(basis * 0.68), this.rejectionChars - 1));
    if (next >= this.windowChars || next >= attemptedChars) return false;
    this.windowChars = next;
    return true;
  }

  /** Grow quickly without a boundary, then probe within the known accepted/rejected interval. */
  accept(attemptedChars: number): void {
    this.acceptedChars = Math.max(this.acceptedChars, attemptedChars);
    if (this.rejectionChars === undefined) {
      this.windowChars = Math.min(this.options.maxPromptChars, Math.max(this.windowChars, Math.ceil(this.windowChars * 1.5)));
      return;
    }
    const ceiling = Math.min(this.options.maxPromptChars, this.rejectionChars - 1);
    if (this.windowChars >= ceiling) return;
    const gap = Math.max(0, ceiling - Math.max(this.acceptedChars, this.windowChars));
    const far = gap > Math.max(1024, Math.floor(ceiling * 0.2));
    const grown = far
      ? Math.ceil(this.windowChars * 1.35)
      : Math.max(this.windowChars + 1, Math.floor((Math.max(this.acceptedChars, this.windowChars) + ceiling) / 2));
    this.windowChars = Math.min(ceiling, grown);
  }

  close(): void {
    this.closed = true;
  }

  telemetry(): PromptPacingTelemetry {
    return {
      mode: "adaptive",
      calls: this.calls,
      retries: this.retries,
      partitions: this.partitions,
      synthesisDepth: this.synthesisDepth,
      initialWindowChars: this.initialWindowChars,
      finalWindowChars: this.windowChars,
      ...(this.rejectionChars !== undefined ? { rejectionBoundaryChars: this.rejectionChars } : {}),
    };
  }
}

function splitText(
  text: string,
  maxChars: number,
  maxPieces: number,
  minimumFirstChunkChars = 0,
  firstMaxChars = maxChars,
  preferNewlines = true,
): string[] | undefined {
  if (text.length <= firstMaxChars) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (out.length >= maxPieces) return undefined;
    const chunkLimit = start === 0 ? firstMaxChars : maxChars;
    let end = Math.min(text.length, start + chunkLimit);
    if (preferNewlines && end < text.length) {
      const newline = text.slice(start, end).lastIndexOf("\n");
      const minimumLineSplit = Math.min(256, Math.max(1, Math.floor(chunkLimit * 0.25)));
      const keepsFramedContent = start > 0 || newline + 1 > minimumFirstChunkChars;
      if (newline + 1 >= minimumLineSplit && keepsFramedContent) end = start + newline + 1;
    }
    if (end <= start) end = Math.min(text.length, start + chunkLimit);
    if (end < text.length) {
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
    }
    if (end <= start) end = Math.min(text.length, start + Math.max(2, chunkLimit));
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

function sourceHeader(chunk: PromptContextChunk): string {
  if (chunk.kind === "literal") return "";
  if (chunk.framed && !chunk.continuation && chunk.chunkIndex === 0) return "";
  const positions: string[] = [];
  if (chunk.lineage) positions.push(chunk.lineage);
  if (chunk.chunkCount > 1) positions.push(`${chunk.lineage ? "split" : "part"} ${chunk.chunkIndex + 1}/${chunk.chunkCount}`);
  const suffix = positions.length > 0 ? ` (${positions.join(", ")})` : "";
  const marker = chunk.framed || chunk.continuation ? "CONTINUATION" : "SOURCE";
  return `=== ${marker}: ${chunk.label}${suffix} ===\n`;
}

function maximumHeaderChars(part: PromptContextPart): number {
  if (part.kind === "literal") return 0;
  const marker = part.framed || part.continuation ? "CONTINUATION" : "SOURCE";
  const position = part.lineage ? `${part.lineage}, split 9999/9999` : "part 9999/9999";
  return `=== ${marker}: ${part.label} (${position}) ===\n`.length;
}

export function renderContextChunks(chunks: PromptContextChunk[]): string {
  return chunks.map((chunk) => `${sourceHeader(chunk)}${chunk.text}`).join("");
}

/**
 * Deterministically split by source part, preferring line boundaries and falling back to chars,
 * then greedily group chunks while every rendered request remains within the supplied limit.
 * `maxGroups` bounds synchronous allocation before any provider call is made.
 */
export function partitionContext(parts: PromptContextPart[], prompt: string, maxPromptChars: number, maxGroups = 1024): PromptContextChunk[][] {
  if (parts.length === 0 || maxGroups < 1) return [];
  const emptySize = requestChars(prompt, "");
  const available = maxPromptChars - emptySize;
  if (available < 1) return [];
  const maxChunks = 8192;
  const chunks: PromptContextChunk[] = [];
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part = parts[partIndex] as PromptContextPart;
    const single: PromptContextChunk = { ...part, partIndex, chunkIndex: 0, chunkCount: 1 };
    if (requestChars(prompt, renderContextChunks([single])) <= maxPromptChars) {
      chunks.push(single);
      if (chunks.length > maxChunks) return [];
      continue;
    }
    const payload = available - maximumHeaderChars(part);
    const embeddedFrameEnd = part.framed && !part.continuation ? part.text.indexOf("\n") + 1 : 0;
    const firstPayload = embeddedFrameEnd > 0 ? available : payload;
    const estimatedPieces = 1 + Math.ceil(Math.max(0, part.text.length - firstPayload) / Math.max(1, payload));
    if (payload < 1 || estimatedPieces > maxGroups) return [];
    let texts = splitText(part.text, payload, maxChunks - chunks.length, embeddedFrameEnd, firstPayload);
    if (!texts) return [];
    const compact = splitText(part.text, payload, maxChunks - chunks.length, embeddedFrameEnd, firstPayload, false);
    if (compact && compact.length < texts.length) texts = compact;
    for (let chunkIndex = 0; chunkIndex < texts.length; chunkIndex++) {
      const chunk: PromptContextChunk = { ...part, text: texts[chunkIndex] ?? "", partIndex, chunkIndex, chunkCount: texts.length };
      if (requestChars(prompt, renderContextChunks([chunk])) > maxPromptChars) return [];
      chunks.push(chunk);
      if (chunks.length > maxChunks) return [];
    }
  }

  const groups: PromptContextChunk[][] = [];
  for (const chunk of chunks) {
    const current = groups.at(-1);
    if (current && requestChars(prompt, renderContextChunks([...current, chunk])) <= maxPromptChars) current.push(chunk);
    else groups.push([chunk]);
    if (groups.length > maxGroups) return [];
  }
  return groups;
}

/** Coverage oracle used by tests and callers that need stable source labels. */
export function reassembleParts(groups: PromptContextChunk[][]): Map<number, string> {
  const byPart = new Map<number, string>();
  for (const chunk of groups.flat()) byPart.set(chunk.partIndex, (byPart.get(chunk.partIndex) ?? "") + chunk.text);
  return byPart;
}

export function progressMeasure(parts: readonly PromptContextPart[]): number {
  return parts.reduce((sum, part) => sum + part.text.length + 1, 0);
}
