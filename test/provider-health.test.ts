import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdvisor } from "../src/advisor.js";
import { type RecurseConfigFile, resolveConfig } from "../src/config.js";
import piRecurse from "../src/index.js";
import { classifyProviderError, formatDuration, type HealthEvent, MAX_COOLDOWN_MS, ProviderHealth } from "../src/provider-health.js";
import { ProviderUnavailableError, Worker, type WorkerMessage, type ModelRuntime as WorkerModelRuntime } from "../src/worker.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  vi.unstubAllEnvs();
});

describe("classifyProviderError", () => {
  it.each([
    [{ status: 402, message: "Payment Required" }, "billing"],
    [new Error("HTTP 402: insufficient credits"), "billing"],
    [new Error("advisor cloud/strong failed: 429 You exceeded your current quota, please check your plan and billing details (insufficient_quota)"), "billing"],
    [new Error("Your credit balance is too low to access the API"), "billing"],
    [new Error("Monthly spend limit reached"), "billing"],
    [{ status: 429, message: "Too Many Requests" }, "quota"],
    [new Error("worker deepseek/flash failed: HTTP 429 rate limit exceeded, retry after 45s"), "quota"],
    [new Error("RESOURCE_EXHAUSTED: Quota exceeded for requests per minute"), "quota"],
    [new Error("Too many requests, try again in 2m"), "quota"],
  ])("classifies %j as %s", (err, expected) => {
    expect(classifyProviderError(err)?.kind).toBe(expected);
  });

  it("extracts retry-after durations and clamps to bounds", () => {
    expect(classifyProviderError(new Error("429 rate limit, retry after 45s"))?.retryAfterMs).toBe(45_000);
    expect(classifyProviderError(new Error("429 too many requests, try again in 2m"))?.retryAfterMs).toBe(120_000);
    expect(classifyProviderError({ status: 429, message: "rate limit", retryAfter: 30 })?.retryAfterMs).toBe(30_000);
    expect(classifyProviderError({ status: 429, message: "rate limit", retryAfterMs: 99_999_999 })?.retryAfterMs).toBe(MAX_COOLDOWN_MS);
  });

  it("ignores aborts, ordinary server errors, unrelated billing words, and input-size errors", () => {
    expect(classifyProviderError({ stopReason: "aborted", message: "429 rate limit" })).toBeUndefined();
    expect(classifyProviderError(new Error("HTTP 500 internal server error"))).toBeUndefined();
    expect(classifyProviderError(new Error("invalid request for billing_address field"))).toBeUndefined();
    expect(classifyProviderError(new Error("prompt is too long: 250000 tokens exceeds context window"))).toBeUndefined();
  });
});

describe("ProviderHealth", () => {
  it("backs off exponentially on quota errors, paces a single half-open probe, and recovers on success", () => {
    let now = 1_000;
    const events: HealthEvent[] = [];
    const health = new ProviderHealth({ baseCooldownMs: 10_000, now: () => now, onEvent: (e) => events.push(e) });

    expect(health.tryAcquire("p/m")).toEqual({ allowed: true, probe: false });
    health.recordFailure("p/m", new Error("429 rate limit"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "degraded", model: "p/m", kind: "quota", remainingMs: 10_000 });

    // Blocked during cooldown
    const blocked = health.tryAcquire("p/m");
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.remainingMs).toBe(10_000);

    // Cooldown elapses: exactly ONE caller wins the probe slot
    now += 10_000;
    expect(health.tryAcquire("p/m")).toEqual({ allowed: true, probe: true });
    expect(health.tryAcquire("p/m").allowed).toBe(false);

    // Probe fails again: doubles cooldown to 20s
    health.recordFailure("p/m", new Error("429 rate limit"));
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "degraded", remainingMs: 20_000 });

    // Cooldown elapses and probe succeeds: recovers and resets streak
    now += 20_000;
    expect(health.tryAcquire("p/m")).toEqual({ allowed: true, probe: true });
    health.recordSuccess("p/m");
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ type: "recovered", model: "p/m" });
    expect(health.summary()).toEqual([]);
  });

  it("disables a model for the session on billing errors until reset()", () => {
    let now = 0;
    const events: HealthEvent[] = [];
    const health = new ProviderHealth({ baseCooldownMs: 10_000, now: () => now, onEvent: (e) => events.push(e) });

    health.recordFailure("p/m", new Error("402 payment required: credit balance too low"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "degraded", kind: "billing" });

    // Even hours later, still disabled without spamming events
    now += 3_600_000;
    expect(health.tryAcquire("p/m")).toMatchObject({ allowed: false, kind: "billing", state: "disabled" });
    health.recordFailure("p/m", new Error("402 payment required"));
    expect(events).toHaveLength(1);

    health.reset();
    expect(health.tryAcquire("p/m")).toEqual({ allowed: true, probe: false });
  });

  it("formats durations cleanly", () => {
    expect(formatDuration(500)).toBe("1s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(95_000)).toBe("1m35s");
  });
});

describe("Worker fallback and circuit breaking", () => {
  const okMsg = (text: string): WorkerMessage => ({ content: [{ type: "text", text }], stopReason: "stop" });
  const errMsg = (errorMessage: string): WorkerMessage => ({ content: [], stopReason: "error", errorMessage });

  it("falls back to workerFallback on quota error and skips primary during cooldown", async () => {
    let now = 0;
    const health = new ProviderHealth({ baseCooldownMs: 30_000, now: () => now });
    const { config, warnings } = resolveConfig([{ source: "t", data: { worker: "cloud/primary", workerFallback: "cloud/backup", quotaCooldownMs: 30_000 } }]);
    expect(warnings).toEqual([]);
    const worker = new Worker(config, undefined, health);
    const called: string[] = [];
    const runtime: WorkerModelRuntime = {
      find: (provider, id) => ({ provider, id }),
      completeSimple: async (model) => {
        const m = model as { provider: string; id: string };
        const name = `${m.provider}/${m.id}`;
        called.push(name);
        if (name === "cloud/primary" && now < 30_000) return errMsg("HTTP 429 rate limit exceeded");
        return okMsg(`from:${name}`);
      },
    };

    // First call hits primary (429), immediately falls back to backup
    const r1 = await worker.query(runtime, { provider: "session", id: "main" }, { prompt: "q1" });
    expect(r1).toMatchObject({ text: "from:cloud/backup", model: "cloud/backup" });
    expect(called).toEqual(["cloud/primary", "cloud/backup"]);

    // Second call during cooldown skips primary completely
    const r2 = await worker.query(runtime, { provider: "session", id: "main" }, { prompt: "q2" });
    expect(r2).toMatchObject({ text: "from:cloud/backup", model: "cloud/backup" });
    expect(called).toEqual(["cloud/primary", "cloud/backup", "cloud/backup"]);

    // After cooldown elapses, primary is probed and recovers
    now += 30_000;
    const r3 = await worker.query(runtime, { provider: "session", id: "main" }, { prompt: "q3" });
    expect(r3).toMatchObject({ text: "from:cloud/primary", model: "cloud/primary" });
  });

  it("automatically falls back to the active session model when workerFallback is unset", async () => {
    const health = new ProviderHealth({ baseCooldownMs: 30_000 });
    const { config } = resolveConfig([{ source: "t", data: { worker: "cloud/primary", preferLocalSessionModel: false } }]);
    const worker = new Worker(config, undefined, health);
    const called: string[] = [];
    const runtime: WorkerModelRuntime = {
      find: (provider, id) => ({ provider, id }),
      completeSimple: async (model) => {
        const m = model as { provider: string; id: string };
        const name = `${m.provider}/${m.id}`;
        called.push(name);
        if (name === "cloud/primary") return errMsg("402 payment required: insufficient credits");
        return okMsg(`from:${name}`);
      },
    };

    const r = await worker.query(runtime, { provider: "session", id: "main" }, { prompt: "q1" });
    expect(r).toMatchObject({ text: "from:session/main", model: "session/main" });
    expect(called).toEqual(["cloud/primary", "session/main"]);
  });

  it("fails fast with ProviderUnavailableError when no fallback is available", async () => {
    const health = new ProviderHealth({ baseCooldownMs: 30_000 });
    const { config } = resolveConfig([{ source: "t", data: { worker: "cloud/primary" } }]);
    const worker = new Worker(config, undefined, health);
    let calls = 0;
    const runtime: WorkerModelRuntime = {
      find: (provider, id) => ({ provider, id }),
      completeSimple: async () => {
        calls++;
        return errMsg("402 credit balance is too low");
      },
    };

    await expect(worker.query(runtime, undefined, { prompt: "q1" })).rejects.toThrow(/credit balance/);
    await expect(worker.query(runtime, undefined, { prompt: "q2" })).rejects.toThrow(ProviderUnavailableError);
    expect(calls).toBe(1);
  });
});

describe("Advisor fallback and paced stand-down", () => {
  const okMsg = (text: string): WorkerMessage => ({ content: [{ type: "text", text }], stopReason: "stop" });
  const errMsg = (errorMessage: string): WorkerMessage => ({ content: [], stopReason: "error", errorMessage });

  it("uses advisorFallback on quota/billing but never self-reviews the session model", async () => {
    const health = new ProviderHealth({ baseCooldownMs: 30_000 });
    const { config } = resolveConfig([{ source: "t", data: { advisor: "cloud/a1", advisorFallback: "cloud/a2" } }]);
    const advisor = createAdvisor(config, health)!;
    const runtime: WorkerModelRuntime = {
      find: (provider, id) => ({ provider, id }),
      completeSimple: async (model) => {
        const m = model as { provider: string; id: string };
        if (m.id === "a1") return errMsg("429 RESOURCE_EXHAUSTED");
        return okMsg("Looks good.\nVERDICT: approve");
      },
    };

    // With a different session model, falls back cleanly to cloud/a2
    const r = await advisor.review(runtime, { task: "t", work: "w", evidence: [] }, undefined, { provider: "local", id: "small" });
    expect(r).toEqual({ verdict: "approve", advice: "Looks good.", model: "cloud/a2" });
    expect(advisor.status({ provider: "local", id: "small" })).toMatchObject({ mode: "fallback", primary: "cloud/a1", fallback: "cloud/a2" });

    // If session model IS cloud/a2, fallback is refused (no self-review)
    expect(advisor.unavailableReason({ provider: "cloud", id: "a2" })).toMatchObject({ mode: "paused", model: "cloud/a1" });
    await expect(advisor.review(runtime, { task: "t", work: "w", evidence: [] }, undefined, { provider: "cloud", id: "a2" })).rejects.toThrow(ProviderUnavailableError);

    // If advisorFallback is not registered in runtime.find, fails fast with ProviderUnavailableError instead of crashing on missing model
    const missingRuntime: WorkerModelRuntime = {
      find: (provider, id) => (id === "a1" ? { provider, id } : undefined),
      completeSimple: runtime.completeSimple,
    };
    await expect(advisor.review(missingRuntime, { task: "t", work: "w", evidence: [] }, undefined, { provider: "local", id: "small" })).rejects.toThrow(ProviderUnavailableError);
  });

  it("stands down review reminders and warnings on subsequent turns after advisor hits billing limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-recurse-health-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
    await mkdir(agentDir);
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "a.ts"), "const a = 1;\n");
    const cfg: RecurseConfigFile = { worker: "local/small", advisor: "cloud/strong" };
    await writeFile(join(agentDir, "pi-recurse.json"), JSON.stringify(cfg));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const local = fauxProvider({ provider: "local", api: "faux-local", models: [{ id: "small" }] });
    const cloud = fauxProvider({ provider: "cloud", api: "faux-cloud", models: [{ id: "strong" }] });
    const work = fauxAssistantMessage(
      fauxToolCall("codemode", { code: 'await tools.rlm_load({ paths: ["src"] }); await tools.rlm_peek({ list_files: true }); return await tools.rlm_peek({ list_files: true });' }),
      { stopReason: "toolUse" },
    );
    const advise = fauxAssistantMessage(
      fauxToolCall("codemode", { code: 'return await tools.rlm_advise({ task: "t", work: "w", evidence: [{ file: "a.ts" }] });' }),
      { stopReason: "toolUse" },
    );
    const seenRules: string[] = [];
    const capture = (msg: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep => (context) => {
      const sys = context.messages.filter((m) => m.role === "system").at(-1);
      seenRules.push(JSON.stringify(sys ?? ""));
      return msg;
    };
    local.setResponses([
      capture(work),
      advise,
      fauxAssistantMessage("turn1"),
      capture(work),
      fauxAssistantMessage("turn2"),
    ]);
    cloud.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "402 payment required: credit balance too low" }),
    ]);

    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createCodemodeExtension({ mode: "on" }), (pi: ExtensionAPI) => { pi.registerProvider(local.provider); pi.registerProvider(cloud.provider); }, piRecurse],
    });
    await resourceLoader.reload();
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
    settingsManager.applyOverrides({ defaultTools: ["+codemode"] });
    const { session } = await createAgentSession({
      cwd, agentDir, modelRuntime, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
      model: local.getModel(),
    });
    cleanup.push(() => session.dispose());
    const notices: string[] = [];
    const statuses: (string | undefined)[] = [];
    await session.bindExtensions({
      uiContext: {
        notify: (text: string) => notices.push(text),
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      } as never,
    });

    // Turn 1: advisor hits 402 billing limit -> notifies once, sets status bar, suppresses generic "the review failed" spam
    await session.prompt("q1");
    expect(notices).toEqual([expect.stringMatching(/disabled \(billing\/credit limit\)/)]);
    expect(statuses.at(-1)).toBe("◇ advisor off (billing)");

    // Turn 2: advisor stands down completely (no advisor guideline, no review reminder, no second warning)
    await session.prompt("q2");
    expect(seenRules[0]).toContain("rlm_advise");
    expect(seenRules[1]).not.toContain("rlm_advise");
    expect(session.messages.filter((m) => m.role === "custom" && m.customType === "pi-recurse-review")).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(session.getLastAssistantText()).toBe("turn2");
  });
});
