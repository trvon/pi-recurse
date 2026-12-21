import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULTS, loadConfig, parseModelSpec, type RecurseConfigFile, resolveConfig, WORKER_SYSTEM_PROMPT } from "../src/config.js";
import { type ModelRuntime, Worker, type WorkerMessage } from "../src/worker.js";

const cfg = (file: RecurseConfigFile) => resolveConfig([{ source: "test", data: file }]).config;

function runtime(reply: (prompt: string) => WorkerMessage | Promise<WorkerMessage>, known = ["llamacpp/flint"]) {
  const seen: { model: unknown; prompt: string; system?: string }[] = [];
  const rt: ModelRuntime = {
    find: (provider, id) => (known.includes(`${provider}/${id}`) ? { provider, id } : undefined),
    async completeSimple(model, context) {
      const c = context as { systemPrompt?: string; messages: { content: string }[] };
      const prompt = c.messages[0]?.content ?? "";
      seen.push({ model, prompt, system: c.systemPrompt });
      return reply(prompt);
    },
  };
  return { rt, seen };
}

const text = (t: string): WorkerMessage => ({ content: [{ type: "thinking", text: "hmm" }, { type: "text", text: t }], usage: { input: 10, output: 2 } });

describe("config", () => {
  it("parses model specs", () => {
    expect(parseModelSpec("llamacpp/flint")).toEqual({ provider: "llamacpp", model: "flint" });
    expect(parseModelSpec("openrouter/google/gemma")).toEqual({ provider: "openrouter", model: "google/gemma" });
    expect(parseModelSpec("flint")).toBeUndefined();
    expect(parseModelSpec("/x")).toBeUndefined();
  });

  it("layers files over defaults and skips invalid values with warnings", () => {
    const r = resolveConfig([
      { source: "global", data: { worker: "llamacpp/flint", concurrency: 4, childThinking: "medium" } },
      { source: "project", data: { concurrency: 0, exposure: "direct", worker: "nope", colour: "blue" } },
    ]);
    expect(r.config.worker).toEqual({ provider: "llamacpp", model: "flint" });
    expect(r.config.concurrency).toBe(4);
    expect(r.config.exposure).toBe("direct");
    expect(r.config.childThinking).toBe("medium");
    expect(r.config.maxDepth).toBe(2);
    expect(r.warnings).toEqual([
      "project: concurrency must be an integer >= 1; ignored",
      'project: worker must look like "provider/model" (or null for the session model); ignored',
      'project: unknown key "colour"; ignored',
    ]);
    expect(resolveConfig([{ source: "p", data: { worker: null } }]).config.worker).toBeUndefined();
    expect(resolveConfig([{ source: "p", data: [] }]).warnings).toEqual(["p: expected a JSON object"]);
  });

  it("reads the global file then the project file", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recurse-"));
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(agentDir);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "pi-recurse.json"), JSON.stringify({ worker: "llamacpp/flint", concurrency: 3 }));
    writeFileSync(join(cwd, ".pi", "pi-recurse.json"), "{ not json");
    const r = loadConfig({ cwd, agentDir });
    expect(r.config.concurrency).toBe(3);
    expect(r.sources).toEqual([join(agentDir, "pi-recurse.json")]);
    expect(r.warnings[0]).toMatch(/pi-recurse\.json: .*file ignored/);
    writeFileSync(join(cwd, ".pi", "pi-recurse.json"), JSON.stringify({ concurrency: 1 }));
    expect(loadConfig({ cwd, agentDir }).config.concurrency).toBe(1);
    expect(loadConfig({ cwd: root, agentDir: root }).config).toEqual(DEFAULTS);
  });
});

describe("Worker", () => {
  it("uses the configured worker, returns only text, and wraps context", async () => {
    const w = new Worker(cfg({ worker: "llamacpp/flint" }));
    const { rt, seen } = runtime(() => text("42"));
    const r = await w.query(rt, { provider: "x", id: "session" }, { prompt: "answer?", context: "data", system: "be brief" });
    expect(r).toMatchObject({ text: "42", model: "llamacpp/flint", inputTokens: 10, outputTokens: 2, stopReason: "unknown", empty: false, truncated: false, durationMs: expect.any(Number) });
    expect(seen[0]?.prompt).toBe("<context>\ndata\n</context>\n\nanswer?");
    expect(seen[0]?.system).toBe("be brief");
    expect(w.callsUsed).toBe(1);
  });

  it("falls back to the session model, and honours per-call overrides", async () => {
    const w = new Worker(cfg({}));
    const { rt, seen } = runtime(() => text("ok"), ["llamacpp/flint", "local/small"]);
    expect((await w.query(rt, { provider: "p", id: "m" }, { prompt: "a" })).model).toBe("p/m");
    expect((await w.query(rt, undefined, { prompt: "a", model: "local/small" })).model).toBe("local/small");
    expect(seen[1]?.model).toEqual({ provider: "local", id: "small" });
    await expect(w.query(rt, undefined, { prompt: "a" })).rejects.toThrow(/no worker model/);
    await expect(w.query(rt, undefined, { prompt: "a", model: "missing/m" })).rejects.toThrow(/not configured/);
  });

  it("rejects oversized prompts and enforces the call budget", async () => {
    const w = new Worker(cfg({ worker: "llamacpp/flint", maxPromptChars: 1000, maxCalls: 1 }));
    const { rt } = runtime(() => text("ok"));
    await expect(w.query(rt, undefined, { prompt: "x".repeat(2000) })).rejects.toThrow(/limit is 1000/);
    await w.query(rt, undefined, { prompt: "a" });
    await expect(w.query(rt, undefined, { prompt: "a" })).rejects.toThrow(/budget/);
    expect(w.callsLeft).toBe(0);
  });

  it("surfaces worker errors", async () => {
    const w = new Worker(cfg({ worker: "llamacpp/flint" }));
    const { rt } = runtime(() => ({ content: [], stopReason: "error", errorMessage: "boom" }));
    await expect(w.query(rt, undefined, { prompt: "a" })).rejects.toThrow(/boom/);
  });

  it("limits concurrency", async () => {
    const w = new Worker(cfg({ worker: "llamacpp/flint", concurrency: 2 }));
    let active = 0;
    let peak = 0;
    const { rt } = runtime(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return text("ok");
    });
    await Promise.all(Array.from({ length: 6 }, () => w.query(rt, undefined, { prompt: "a" })));
    expect(peak).toBe(2);
  });
});

describe("Worker adaptive pacing", () => {
  it("locally partitions an oversized context and synthesizes under the absolute cap", async () => {
    let calls = 0;
    const { rt, seen } = runtime(() => text(`summary-${++calls}`));
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, { prompt: "find", context: "line\n".repeat(500) });
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((call) => call.prompt.length <= 1000)).toBe(true);
    expect(result.pacing).toMatchObject({ mode: "adaptive", retries: 0, calls: seen.length, synthesisDepth: 1 });
    expect(result.text).toMatch(/^summary-/);
  });

  it("keeps embedded file framing with content under a three-call budget", async () => {
    const { rt } = runtime(() => text("short"));
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 3,
    }));
    const path = `${"nested/".repeat(50)}big.ts`;
    const context = `=== FILE: ${path} ===\n${"x".repeat(1100)}`;
    const result = await worker.query(rt, undefined, {
      prompt: "q", context,
      contextParts: [{ label: path, text: context, kind: "file", framed: true }],
    });
    expect(result.pacing?.calls).toBe(3);
    expect(result.pacing?.synthesisDepth).toBe(1);

    const tightWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 3,
    }));
    const tight = await tightWorker.query(rt, undefined, { prompt: "q", context: `${"a".repeat(300)}\n${"b".repeat(1500)}` });
    expect(tight.pacing?.calls).toBe(3);
  });

  it("recovers internally from a provider context rejection and grows below its boundary", async () => {
    const seen: number[] = [];
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const size = (context as { messages: { content: string }[] }).messages[0]?.content.length ?? 0;
        seen.push(size);
        if (size > 1300) return { content: [], stopReason: "error", errorMessage: "Input exceeds the context window. max_tokens must be less than 512.", usage: { input: 100, output: 0 } };
        return text("short summary");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, { prompt: "find", context: "x".repeat(1500) });
    expect(seen[0]).toBeGreaterThan(1300);
    expect(result.pacing?.retries).toBeGreaterThanOrEqual(1);
    expect(result.pacing?.rejectionBoundaryChars).toBeLessThanOrEqual(seen[0] ?? 0);
    expect(result.pacing?.finalWindowChars).toBeLessThan(seen[0] ?? 0);
    expect(result.inputTokens).toBe(100 + ((result.pacing?.calls ?? 1) - 1) * 10);
    expect(result.outputTokens).toBe(((result.pacing?.calls ?? 1) - 1) * 2);
  });

  it("does not confuse a token count of 429 with an HTTP status", async () => {
    let first = true;
    const { rt } = runtime(() => {
      if (first) {
        first = false;
        return { content: [], stopReason: "error", errorMessage: "prompt is too long: 429 tokens > 400 maximum" };
      }
      return text("short");
    });
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, { prompt: "q", context: "x".repeat(1200) });
    expect(result.pacing?.retries).toBe(1);
  });

  it("replans pending input after success grows the adaptive window", async () => {
    const mapSizes: number[] = [];
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        const size = prompt.length;
        if (!prompt.includes("Synthesize the partial worker results")) mapSizes.push(size);
        if (size > 1300) return { content: [], stopReason: "error", errorMessage: "maximum context length exceeded" };
        return text("short");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 6000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24,
    }));
    await worker.query(rt, undefined, { prompt: "find", context: "x".repeat(5000) });
    const firstAccepted = mapSizes.findIndex((size) => size <= 1300);
    expect(firstAccepted).toBeGreaterThan(0);
    expect(mapSizes.slice(firstAccepted + 1).some((size) => size > (mapSizes[firstAccepted] ?? 0))).toBe(true);
  });

  it("omits aggregate usage when a thrown overflow has no usage metadata", async () => {
    let first = true;
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple() {
        if (first) {
          first = false;
          throw new Error("maximum context length exceeded");
        }
        return text("short");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, { prompt: "find", context: "x".repeat(1500) });
    expect(result.pacing?.retries).toBe(1);
    expect(result.inputTokens).toBeUndefined();
    expect(result.outputTokens).toBeUndefined();
  });

  it("includes usage metadata carried by a thrown overflow", async () => {
    let first = true;
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple() {
        if (first) {
          first = false;
          throw Object.assign(new Error("maximum context length exceeded"), { usage: { input: 100, output: 0 } });
        }
        return text("short");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, { prompt: "find", context: "x".repeat(1500) });
    expect(result.inputTokens).toBe(100 + ((result.pacing?.calls ?? 1) - 1) * 10);
    expect(result.outputTokens).toBe(((result.pacing?.calls ?? 1) - 1) * 2);
  });

  it("does not resize for rate, auth, output, or task errors", async () => {
    for (const errorMessage of [
      "rate limit exceeded", "HTTP 429: too many input tokens", "HTTP/1.1 429: too many input tokens",
      "HTTP/1.1 429 Too Many Input Tokens", "HTTP/1.1 429: prompt is too long",
      "HTTP 503: context_length_exceeded", "HTTP error 503: context_length_exceeded", "Request failed with status code 503: context_length_exceeded", "Request failed with status code: 503: context_length_exceeded", "Request failed with status code = 503: context_length_exceeded", "503: context_length_exceeded", "HTTP 401: prompt is too long",
      "429: too many input tokens", "429: context_length_exceeded", "429 context_length_exceeded", "429 prompt is too long", "429 Your input exceeds the context window", "429 too many input tokens", "authentication failed",
      "output too long", "requested output exceeds maximum context length; input tokens: 0",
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
      "max_tokens exceeds maximum context length of 4096; input tokens: 0",
      "max_completion_tokens exceeds maximum context length of 4096; input tokens: 10",
      "max_output_tokens too high for maximum context length; prompt tokens: 20",
      "max_tokens must be <= 4096 (maximum context length)",
      "max_tokens must be smaller than the maximum context length",
      "max_tokens must be at most 4096 (maximum context length)",
      "max_tokens must be between 1 and 4096 (maximum context length)",
      "max_tokens must be in the range [1, 4096] (maximum context length)",
      "max_tokens is greater than the maximum context length of 4096; input tokens: 10",
      "input tokens: 10; max_tokens exceeds maximum context length",
      "10 tokens in the messages; max_tokens exceeds maximum context length",
      "Input exceeds the maximum allowed number of images", "Input exceeds the maximum image size", "Input size exceeds the maximum image size",
      "task input file is too large", "task prompt is too long", "invalid request: 10 tokens in the messages",
    ]) {
      const { rt } = runtime(() => ({ content: [], stopReason: "error", errorMessage }));
      const worker = new Worker(cfg({ worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000 }));
      await expect(worker.query(rt, undefined, { prompt: "q", context: "x".repeat(1200) })).rejects.toThrow(errorMessage);
      expect(worker.callsUsed).toBe(1);
    }
    const { rt: abortedRuntime } = runtime(() => ({ content: [], stopReason: "aborted", errorMessage: "maximum context length exceeded" }));
    const abortedWorker = new Worker(cfg({ worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000 }));
    await expect(abortedWorker.query(abortedRuntime, undefined, { prompt: "q", context: "x".repeat(1200) })).rejects.toThrow(/failed: maximum context length exceeded/);
    expect(abortedWorker.callsUsed).toBe(1);
  });

  it("preserves successful map groups when a later group must be repartitioned", async () => {
    const prompts: string[] = [];
    let rejectedB = 0;
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        prompts.push(prompt);
        const hasA = prompt.includes("A".repeat(100));
        const hasB = prompt.includes("B".repeat(100));
        if (hasA && hasB) return { content: [], stopReason: "error", errorMessage: "maximum context length exceeded" };
        if (hasB && rejectedB < 2) {
          rejectedB++;
          return { content: [], stopReason: "error", errorMessage: "maximum context length exceeded" };
        }
        return text("short");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 6000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24,
    }));
    const context = `=== FILE: big.ts ===\n${"A".repeat(2600)}\n${"B".repeat(2600)}`;
    const result = await worker.query(rt, undefined, {
      prompt: "q",
      context,
      contextParts: [{ label: "big.ts", text: context, kind: "file", framed: true }],
    });
    expect(result.pacing?.retries).toBe(3);
    expect(prompts.filter((prompt) => prompt.includes("A".repeat(100)) && !prompt.includes("B".repeat(100)))).toHaveLength(1);
    const bOnly = prompts.filter((prompt) => prompt.includes("B".repeat(100)) && !prompt.includes("A".repeat(100)));
    expect(bOnly.length).toBeGreaterThan(2);
    expect(bOnly.every((prompt) => prompt.includes("=== CONTINUATION: big.ts") && prompt.includes("part 2/2"))).toBe(true);
    const labels = bOnly.flatMap((prompt) => prompt.split("\n").filter((line) => line.startsWith("=== CONTINUATION: big.ts")));
    expect(new Set(labels).size).toBeGreaterThan(1);
    expect(labels.some((label) => label.includes("split"))).toBe(true);
    expect(result.pacing?.partitions).toBe((result.pacing?.calls ?? 0) - 1);
  });

  it("stops immediately after an empty or truncated intermediate result", async () => {
    for (const reply of [
      { content: [] as WorkerMessage["content"], stopReason: "stop" },
      { content: [{ type: "text", text: "partial" }], stopReason: "length" },
    ]) {
      let calls = 0;
      const { rt } = runtime(() => {
        calls++;
        return reply;
      });
      const worker = new Worker(cfg({
        worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
        adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
      }));
      await expect(worker.query(rt, undefined, { prompt: "q", context: "x".repeat(3000) })).rejects.toThrow(/intermediate context reply/);
      expect(calls).toBe(1);
    }
  });

  it("terminates on adaptive budget exhaustion and non-progressing synthesis", async () => {
    const preflightWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 2,
    }));
    const { rt: preflightRuntime } = runtime(() => text("map"));
    await expect(preflightWorker.query(preflightRuntime, undefined, { prompt: "q", context: "x".repeat(5000) })).rejects.toThrow(/remaining adaptive call budget of 2/);
    expect(preflightWorker.callsUsed).toBe(0);

    const budgetWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 2000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 3,
    }));
    const budgetRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const size = (context as { messages: { content: string }[] }).messages[0]?.content.length ?? 0;
        return size > 1200
          ? { content: [], stopReason: "error", errorMessage: "maximum context length exceeded" }
          : text("map");
      },
    };
    await expect(budgetWorker.query(budgetRuntime, undefined, { prompt: "q", context: "x".repeat(1500) })).rejects.toThrow(/needs 2 calls plus at least one synthesis call/);
    expect(budgetWorker.callsUsed).toBe(1);

    const impossibleSynthesisWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 8,
    }));
    const { rt: impossibleSynthesisRuntime } = runtime(() => text("unused"));
    await expect(impossibleSynthesisWorker.query(impossibleSynthesisRuntime, undefined, {
      prompt: "p".repeat(850), context: "x".repeat(500),
    })).rejects.toThrow(/synthesis prompt baseline/);
    expect(impossibleSynthesisWorker.callsUsed).toBe(0);

    const noProgressWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16, adaptiveMaxDepth: 3,
    }));
    const { rt: noProgressRuntime } = runtime(() => text("x".repeat(600)));
    await expect(noProgressWorker.query(noProgressRuntime, undefined, { prompt: "q", context: "y".repeat(1600) })).rejects.toThrow(/no strict progress/);
  });

  it("supports successful multi-round synthesis with strict progress", async () => {
    let synthesisCalls = 0;
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("m".repeat(300));
        synthesisCalls++;
        return text(synthesisCalls < 4 ? "s".repeat(100) : "final");
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24, adaptiveMaxDepth: 4,
    }));
    const result = await worker.query(rt, undefined, { prompt: "q", context: "z".repeat(4000) });
    expect(result.text).toBe("final");
    expect(result.pacing?.synthesisDepth).toBeGreaterThanOrEqual(2);
  });

  it("keeps the original structured-output contract during synthesis", async () => {
    let synthesisPrompt = "";
    let mapCalls = 0;
    const rt: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (prompt.includes("Synthesize the partial worker results")) {
          synthesisPrompt = prompt;
          return text(JSON.stringify(Array.from({ length: mapCalls }, () => "x")));
        }
        mapCalls++;
        return text('["x"]');
      },
    };
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const result = await worker.query(rt, undefined, {
      prompt: "Return a JSON array with every occurrence, including duplicates. Return [] when there are no matches.", context: "z".repeat(2200),
    });
    expect(JSON.parse(result.text)).toEqual(Array.from({ length: mapCalls }, () => "x"));
    expect(mapCalls).toBeGreaterThan(1);
    expect(synthesisPrompt.split('["x"]').length - 1).toBe(mapCalls);
    expect(synthesisPrompt).toContain("Follow the original task's required output format");
    expect(synthesisPrompt).toContain("Preserve source paths, exact quotes, and repeated occurrences");
    expect(synthesisPrompt).not.toContain("reply exactly NONE");
  });

  it("supports explicitly requested empty intermediate results", async () => {
    const empty = (): WorkerMessage => ({ content: [], stopReason: "stop", usage: { input: 10, output: 0 } });
    let allEmptySynthesisCalls = 0;
    const allEmptyRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (prompt.includes("Synthesize the partial worker results")) allEmptySynthesisCalls++;
        return empty();
      },
    };
    const allEmptyWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const allEmpty = await allEmptyWorker.query(allEmptyRuntime, undefined, {
      prompt: 'Return an empty string when there are no matches.', context: "z".repeat(2200),
    });
    expect(allEmpty).toMatchObject({ text: "", empty: true });
    expect(allEmptySynthesisCalls).toBe(0);

    const conditionalWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const conditionalEmpty = await conditionalWorker.query(allEmptyRuntime, undefined, {
      prompt: 'If you cannot find a match then return an empty string.', context: "z".repeat(2200),
    });
    expect(conditionalEmpty).toMatchObject({ text: "", empty: true });

    const { rt: conditionalDirectRuntime } = runtime(() => empty());
    const conditionalDirectWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const conditionalDirect = await conditionalDirectWorker.query(conditionalDirectRuntime, undefined, {
      prompt: 'If you cannot find a match then return an empty string.', context: "short",
    });
    expect(conditionalDirect).toMatchObject({ text: "", empty: true });

    let conditionalSynthesisCalls = 0;
    const conditionalSynthesisRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("hit");
        conditionalSynthesisCalls++;
        return empty();
      },
    };
    const conditionalSynthesisWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const conditionalSynthesis = await conditionalSynthesisWorker.query(conditionalSynthesisRuntime, undefined, {
      prompt: 'If you cannot find a match then return an empty string.', context: "z".repeat(2200),
    });
    expect(conditionalSynthesis).toMatchObject({ text: "", empty: true });
    expect(conditionalSynthesisCalls).toBe(1);

    let mapCall = 0;
    let mixedSynthesisCalls = 0;
    const mixedRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (prompt.includes("Synthesize the partial worker results")) {
          mixedSynthesisCalls++;
          return text("hit");
        }
        mapCall++;
        return mapCall % 2 === 1 ? empty() : text("hit");
      },
    };
    const mixedWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const mixed = await mixedWorker.query(mixedRuntime, undefined, {
      prompt: 'Return matches, or return an empty string when there are none.', context: "z".repeat(2200),
    });
    expect(mixed.text).toBe("hit");
    expect(mixedSynthesisCalls).toBe(1);

    let deepSynthesisCalls = 0;
    const deepRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("m".repeat(300));
        deepSynthesisCalls++;
        if (deepSynthesisCalls === 1) return empty();
        return deepSynthesisCalls === 2 ? text("s".repeat(100)) : text("hit");
      },
    };
    const deepWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24, adaptiveMaxDepth: 4,
    }));
    const deep = await deepWorker.query(deepRuntime, undefined, {
      prompt: 'Return matches, or return an empty string when there are none.', context: "z".repeat(4000),
    });
    expect(deep.text).toBe("hit");
    expect(deepSynthesisCalls).toBeGreaterThan(2);

    for (const forbiddenPrompt of ['Never return an empty string.', 'Never return "".', 'Do not return empty output.', 'Do not return an empty output.', 'Do not produce empty output.', 'You should not return an empty string.', 'You are not allowed to return an empty string.', "You mustn't return an empty string.", 'Do not ever return an empty string.', 'Under no circumstances return an empty string.', 'Under no circumstances should you return an empty string.', 'Do not under any circumstances return an empty string.', 'Do not, under any circumstances, return an empty string.', 'Do not ever, under any circumstances, return an empty string.', 'Do not ever—under any circumstances—return an empty string.', 'Do not, for any reason, return an empty string.', 'You must not, under any circumstances, return an empty string.', 'Never, for any reason, return an empty string.', 'Never under any circumstances return an empty string.', 'Never, under any circumstances, should you return an empty string.', 'Never should you return an empty string.', 'Never, for any reason, should you ever return an empty string.', 'Never should you, under any circumstances, return an empty string.', 'Never should you ever, under any circumstances, return an empty string.', 'Never should you—under any circumstances—return an empty string.', 'Never should you (under any circumstances) return an empty string.', 'Never should you (under any circumstances) ever return an empty string.', 'You are not allowed to, under any circumstances, return an empty string.', 'You are not permitted to, under any circumstances, return an empty string.', 'You are not allowed, under any circumstances, to return an empty string.', 'You are not permitted, under any circumstances, to return an empty string.']) {
      let forbiddenCalls = 0;
      const { rt: forbiddenRuntime } = runtime(() => {
        forbiddenCalls++;
        return empty();
      });
      const forbiddenWorker = new Worker(cfg({
        worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
        adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
      }));
      await expect(forbiddenWorker.query(forbiddenRuntime, undefined, {
        prompt: forbiddenPrompt, context: "z".repeat(2200),
      })).rejects.toThrow(/intermediate context reply was empty/);
      expect(forbiddenCalls).toBe(1);
    }

    let forbiddenSynthesisCalls = 0;
    const forbiddenSynthesisRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("hit");
        forbiddenSynthesisCalls++;
        return empty();
      },
    };
    const forbiddenSynthesisWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    await expect(forbiddenSynthesisWorker.query(forbiddenSynthesisRuntime, undefined, {
      prompt: 'Never should you (under any circumstances) ever return an empty string.', context: "z".repeat(2200),
    })).rejects.toThrow(/final synthesis reply was empty/);
    expect(forbiddenSynthesisCalls).toBe(1);

    const { rt: forbiddenDirectRuntime } = runtime(() => empty());
    const forbiddenDirectWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    await expect(forbiddenDirectWorker.query(forbiddenDirectRuntime, undefined, {
      prompt: 'Never should you (under any circumstances) ever return an empty string.', context: "short",
    })).rejects.toThrow(/direct reply was empty/);
    expect(forbiddenDirectWorker.callsUsed).toBe(1);

    let synthesisOnlyCalls = 0;
    const synthesisEmptyRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("m".repeat(300));
        synthesisOnlyCalls++;
        return empty();
      },
    };
    const synthesisEmptyWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24, adaptiveMaxDepth: 4,
    }));
    const synthesisEmpty = await synthesisEmptyWorker.query(synthesisEmptyRuntime, undefined, {
      prompt: 'Return matches, or return an empty string when there are none.', context: "z".repeat(4000),
    });
    expect(synthesisEmpty.empty).toBe(true);
    expect(synthesisEmpty.pacing?.synthesisDepth).toBe(1);
    expect(synthesisOnlyCalls).toBeGreaterThan(1);
  });

  it("preserves a final truncated synthesis result and stops before impossible final-depth work", async () => {
    let synthesisCalls = 0;
    const finalRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (!prompt.includes("Synthesize the partial worker results")) return text("short");
        synthesisCalls++;
        return { content: [{ type: "text", text: "partial final" }], stopReason: "length", usage: { input: 10, output: 2 } };
      },
    };
    const finalWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const final = await finalWorker.query(finalRuntime, undefined, { prompt: "q", context: "z".repeat(2200) });
    expect(final).toMatchObject({ text: "partial final", truncated: true, stopReason: "length" });
    expect(synthesisCalls).toBe(1);

    let impossibleSynthesisCalls = 0;
    const impossibleRuntime: ModelRuntime = {
      find: () => ({ provider: "llamacpp", id: "flint" }),
      async completeSimple(_model, context) {
        const prompt = (context as { messages: { content: string }[] }).messages[0]?.content ?? "";
        if (prompt.includes("Synthesize the partial worker results")) impossibleSynthesisCalls++;
        return text("m".repeat(400));
      },
    };
    const impossibleWorker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 24, adaptiveMaxDepth: 1,
    }));
    await expect(impossibleWorker.query(impossibleRuntime, undefined, { prompt: "q", context: "z".repeat(4000) })).rejects.toThrow(/cannot produce one final result/);
    expect(impossibleSynthesisCalls).toBe(0);
  });

  it("completes with concurrency one without holding the limiter across orchestration", async () => {
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", concurrency: 1, maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16,
    }));
    const { rt } = runtime(async () => {
      await Promise.resolve();
      return text("short");
    });
    const result = await Promise.race([
      worker.query(rt, undefined, { prompt: "q", context: "z".repeat(2200) }),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("deadlock")), 1000)),
    ]);
    expect(result.pacing?.calls).toBeGreaterThan(1);
  });

  it("shares the global call budget across separately owned child operations", async () => {
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 8, maxCalls: 4,
    }));
    const { rt } = runtime(() => text("short"));
    const first = await worker.runChild(1, () => worker.query(rt, undefined, { prompt: "q", context: "a".repeat(1200) }));
    expect(first.pacing?.calls).toBeGreaterThan(1);
    await expect(worker.runChild(1, () => worker.query(rt, undefined, { prompt: "q", context: "b".repeat(1200) }))).rejects.toThrow(/budget of 4 calls is used up/);
    expect(worker.callsUsed).toBe(4);
  });

  it("keeps a fresh adaptive budget for each public query operation", async () => {
    const worker = new Worker(cfg({
      worker: "llamacpp/flint", promptPacing: "adaptive", maxPromptChars: 1000,
      adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 4,
    }));
    const { rt } = runtime(() => text("short"));
    const first = await worker.query(rt, undefined, { prompt: "q", context: "a".repeat(1200) });
    const second = await worker.query(rt, undefined, { prompt: "q", context: "b".repeat(1200) });
    expect(first.pacing?.calls).toBeGreaterThan(1);
    expect(second.pacing?.calls).toBe(first.pacing?.calls);
    expect(worker.callsUsed).toBe((first.pacing?.calls ?? 0) + (second.pacing?.calls ?? 0));
  });
});

describe("worker system prompt", () => {
  const known = (provider: string, id: string) => ({ provider, id });
  const local = { provider: "llamacpp", id: "qwen3.6-35b", baseUrl: "http://127.0.0.1:8080/v1" };
  const cfg = (data: object) => resolveConfig([{ source: "t", data }]).config;

  it("sends the default worker system prompt unless the call or the config replaces it", async () => {
    const seen: (string | undefined)[] = [];
    const capture: ModelRuntime = {
      find: known,
      async completeSimple(_m, c) {
        seen.push((c as { systemPrompt?: string }).systemPrompt);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    await new Worker(cfg({})).query(capture, local, { prompt: "q" });
    await new Worker(cfg({})).query(capture, local, { prompt: "q", system: "own" });
    await new Worker(cfg({ workerSystemPrompt: null })).query(capture, local, { prompt: "q" });
    await new Worker(cfg({ workerSystemPrompt: "custom" })).query(capture, local, { prompt: "q" });
    expect(seen).toEqual([WORKER_SYSTEM_PROMPT, "own", undefined, "custom"]);
  });
});
