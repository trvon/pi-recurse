import { describe, expect, it } from "vitest";
import {
  AdaptivePacingController,
  isInputSizeError,
  partitionContext,
  reassembleParts,
  renderContextChunks,
  requestChars,
} from "../src/prompt-pacing.js";

describe("adaptive prompt pacing seam", () => {
  it("classifies only provider input-size failures", () => {
    for (const message of [
      "maximum context length is 4096 tokens",
      "context_length_exceeded",
      "prompt is too long for this model",
      "too many input tokens",
      "request exceeds the context token limit",
      "Your input exceeds the context window of this model",
      "the request exceeds the available context size, try increasing it",
      "maximum context length is 8192 tokens; input is 7000 tokens and max_tokens is 2000",
      "maximum context length is 4096 tokens; requested 5000 tokens (4500 in the messages, 500 in the completion)",
      "maximum context length is 4,096 tokens; requested 5000 tokens (4500 in the messages, 500 in the completion)",
      "maximum context length is 4_096 tokens; requested 5000 tokens (4500 in the messages, 500 in the output)",
      "Input exceeds the context window. Reduce the output token limit.",
      "Input exceeds the context window. max_tokens must be less than 512.",
      "prompt is too long: 429 tokens > 400 maximum",
      "prompt is too long: 429 prompt tokens > 400 maximum",
    ]) expect(isInputSizeError(new Error(message))).toBe(true);
    expect(isInputSizeError({ message: "context window overflow" })).toBe(true);

    for (const message of [
      "output too long",
      "completion length limit reached",
      "rate limit exceeded",
      "rate limit exceeded: too many input tokens per minute",
      "HTTP 429: too many input tokens",
      "HTTP/1.1 429: too many input tokens",
      "HTTP/1.1 429 Too Many Input Tokens",
      "HTTP/1.1 429: prompt is too long",
      "HTTP 503: context_length_exceeded",
      "HTTP error 503: context_length_exceeded",
      "Request failed with status code 503: context_length_exceeded",
      "Request failed with status code: 503: context_length_exceeded",
      "Request failed with status code = 503: context_length_exceeded",
      "503: context_length_exceeded",
      "HTTP 401: prompt is too long",
      "429: too many input tokens",
      "429: context_length_exceeded",
      "429 context_length_exceeded",
      "429 prompt is too long",
      "429 Your input exceeds the context window",
      "429 too many input tokens",
      "429: too many input tokens per minute",
      "server overloaded: request too large for the queue",
      "authentication failed",
      "requested output exceeds maximum context length",
      "requested output exceeds maximum context length; input tokens: 0",
      "requested output exceeds maximum context length; input is 10 tokens",
      "maximum context length is 4096 tokens; requested 5000 tokens (0 in the messages, 5000 in the completion)",
      "maximum context length is 4096 tokens; requested 5000 tokens (0 in the messages, 5000 in the output)",
      "maximum context length is 4096 tokens; 10 tokens in the messages; 4990 requested completion tokens",
      "maximum context length is 4096 tokens; input is 10 tokens and max_tokens is 5000",
      "maximum context length is 4096 tokens; max_tokens=5000",
      "maximum context length is 4096 tokens; \"max_tokens\": 5000",
      "maximum context length is 4096 tokens; input is 10 tokens and \"max_tokens\": 4096",
      "maximum context length is 4096 tokens; requested 5000 output tokens",
      "maximum context length is 4096 tokens; requested 5000 tokens for the completion",
      "maximum context length is 1_000_000 tokens; requested 1_100_000 output tokens",
      "maximum context length is 4096 tokens; requested 5000 tokens (10 in the messages, 4990 in the output)",
      "10 tokens in the messages; requested output exceeds maximum context length",
      "max_tokens must be less than 4096",
      "max_tokens must be <= 4096 (maximum context length)",
      "max_tokens must be smaller than the maximum context length",
      "max_tokens must be at most 4096 (maximum context length)",
      "max_tokens must be between 1 and 4096 (maximum context length)",
      "max_tokens must be in the range [1, 4096] (maximum context length)",
      "max_tokens exceeds maximum context length",
      "Error message: max_tokens exceeds maximum context length",
      "max_completion_tokens exceeds maximum context length",
      "max_output_tokens exceeds maximum context length",
      "max_tokens exceeds maximum context length of 4096; input tokens: 0",
      "max_completion_tokens exceeds maximum context length of 4096; input tokens: 10",
      "max_output_tokens too high for maximum context length; prompt tokens: 20",
      "max_tokens is greater than the maximum context length of 4096; input tokens: 10",
      "input tokens: 10; max_tokens exceeds maximum context length",
      "10 tokens in the messages; max_tokens exceeds maximum context length",
      "Input exceeds the maximum allowed number of images",
      "Input exceeds the maximum image size",
      "Input size exceeds the maximum image size",
      "task input file is too large",
      "task prompt is too long",
      "context lookup task failed",
      "invalid request: 10 tokens in the messages",
    ]) expect(isInputSizeError(new Error(message))).toBe(false);
  });

  it("shrinks aggressively after rejection, then grows and probes below the boundary", () => {
    const pacing = new AdaptivePacingController({ maxPromptChars: 10_000, minPromptChars: 1000, maxCalls: 8, maxDepth: 4 });
    expect(pacing.window).toBe(10_000);
    expect(pacing.rejectInputSize(10_000)).toBe(true);
    expect(pacing.window).toBe(6800);
    pacing.accept(5000);
    expect(pacing.window).toBe(9180);
    pacing.accept(9000);
    expect(pacing.window).toBeGreaterThan(9180);
    expect(pacing.window).toBeLessThan(10_000);
    expect(pacing.telemetry()).toMatchObject({ retries: 1, rejectionBoundaryChars: 10_000 });

    const belowMinimum = new AdaptivePacingController({ maxPromptChars: 2000, minPromptChars: 1000, maxCalls: 8, maxDepth: 4 });
    expect(belowMinimum.rejectInputSize(700)).toBe(false);
    expect(belowMinimum.window).toBe(2000);
  });

  it("partitions deterministically with exact per-source coverage and bounded requests", () => {
    const parts = [
      { label: "a.ts", text: "a1\na2\na3\n".repeat(80), kind: "file" as const },
      { label: "literal", text: "z".repeat(700), kind: "literal" as const },
    ];
    const first = partitionContext(parts, "find", 1000);
    const second = partitionContext(parts, "find", 1000);
    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(1);
    for (const group of first) expect(requestChars("find", renderContextChunks(group))).toBeLessThanOrEqual(1000);
    const rebuilt = reassembleParts(first);
    expect(rebuilt.get(0)).toBe(parts[0]?.text);
    expect(rebuilt.get(1)).toBe(parts[1]?.text);
    expect(first.flat().every((chunk) => chunk.text.length > 0)).toBe(true);

    const manyFiles = partitionContext(
      Array.from({ length: 65 }, (_, index) => ({ label: `${index}.ts`, text: `const x${index} = 1;\n`, kind: "file" as const })),
      "q",
      2000,
      16,
    );
    expect(manyFiles.length).toBeGreaterThan(0);
    expect(manyFiles.length).toBeLessThanOrEqual(2);

    const framedHeader = "=== FILE: big.ts ===\n";
    const framed = partitionContext([{ label: "big.ts", text: `${framedHeader}${"x".repeat(1600)}`, kind: "file", framed: true }], "q", 1000);
    expect(framed).toHaveLength(2);
    expect(framed.flat()[0]?.text.length).toBeGreaterThan(framedHeader.length);
    expect(renderContextChunks(framed[1] ?? [])).toContain("=== CONTINUATION: big.ts");

    const longPath = `${"nested/".repeat(50)}big.ts`;
    const longHeader = `=== FILE: ${longPath} ===\n`;
    const longFramed = partitionContext([{ label: longPath, text: `${longHeader}${"x".repeat(1100)}`, kind: "file", framed: true }], "q", 1000);
    expect(longFramed).toHaveLength(2);
    expect(longFramed.flat()[0]?.text.length).toBeGreaterThan(longHeader.length);

    const tight = partitionContext([{ label: "text", text: `${"a".repeat(300)}\n${"b".repeat(1500)}`, kind: "literal" }], "q", 1000, 2);
    expect(tight).toHaveLength(2);

    const emojiText = "😀".repeat(700);
    const emoji = partitionContext([{ label: "emoji", text: emojiText, kind: "literal" }], "q", 1000);
    expect(reassembleParts(emoji).get(0)).toBe(emojiText);
    for (const chunk of emoji.flat()) {
      expect(chunk.text.charCodeAt(0)).not.toBeGreaterThanOrEqual(0xdc00);
      const last = chunk.text.charCodeAt(chunk.text.length - 1);
      expect(last < 0xd800 || last > 0xdbff).toBe(true);
    }
  });

  it("returns no partition when the prompt or framing consumes the cap without allocating unbounded chunks", () => {
    expect(partitionContext([{ label: "x", text: "data", kind: "literal" }], "q".repeat(1000), 1000)).toEqual([]);
    expect(partitionContext([{ label: "a-very-long-source-name.ts", text: "x".repeat(1_000_000), kind: "file" }], "q".repeat(970), 1000, 8)).toEqual([]);
  });

  it("enforces and closes the per-workflow call budget", () => {
    const pacing = new AdaptivePacingController({ maxPromptChars: 2000, minPromptChars: 1000, maxCalls: 2, maxDepth: 2 });
    pacing.reserveCall();
    pacing.reserveCall();
    expect(() => pacing.reserveCall()).toThrow(/adaptive call budget of 2/);
    pacing.close();
    pacing.close();
    expect(() => new AdaptivePacingController({ maxPromptChars: 2000, minPromptChars: 1000, maxCalls: 2, maxDepth: 2 }).telemetry()).not.toThrow();
    expect(() => pacing.reserveCall()).toThrow(/closed/);
  });
});
