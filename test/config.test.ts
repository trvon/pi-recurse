import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configPaths, DEFAULTS, describeConfig, loadConfig, parseModelSpec, resolveConfig, WORKER_SYSTEM_PROMPT } from "../src/config.js";

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("configuration edge cases", () => {
  it("validates worker controls and child cost fuses", () => {
    const file = { workerMaxTokens: 2048, workerThinking: "low", workerTemperature: 0.2, childConcurrency: 2, childMaxTurns: 12 };
    const valid = resolveConfig([{ source: "p", data: file }]);
    expect(valid.warnings).toEqual([]);
    expect(describeConfig(valid.config)).toMatchObject(file);
    for (const workerTemperature of [-1, 3, Infinity, NaN, "0"]) {
      const invalid = resolveConfig([{ source: "p", data: { workerTemperature } }]);
      expect(invalid.config.workerTemperature).toBe(0);
      expect(invalid.warnings).toHaveLength(1);
    }
    const invalid = resolveConfig([{ source: "p", data: { workerMaxTokens: 0, workerThinking: "fast", childConcurrency: 0, childMaxTurns: 1.5 } }]);
    expect(invalid.config).toEqual(DEFAULTS);
    expect(invalid.warnings).toHaveLength(4);
  });
  it("keeps the session model by default and preserves slash-containing model IDs", () => {
    expect(DEFAULTS.worker).toBeUndefined();
    expect(DEFAULTS.child).toBeUndefined();
    for (const value of [undefined, null, "", "/model", "provider/"]) expect(parseModelSpec(value)).toBeUndefined();
    expect(parseModelSpec("openrouter/vendor/model")).toEqual({ provider: "openrouter", model: "vendor/model" });
  });

  it("merges global/project model preferences and clears overrides with null", () => {
    const layers = [
      { source: "global", data: { worker: "local/worker", childModel: "local/child" } },
      { source: "project", data: { childModel: null, worker: null } },
    ];
    expect(resolveConfig(layers).config).toEqual(DEFAULTS);
    expect(describeConfig(resolveConfig(layers.slice(0, 1)).config)).toMatchObject({ worker: "local/worker", childModel: "local/child" });
  });

  it("warns about malformed objects, enums, model specs and integer settings", () => {
    const invalid = resolveConfig([
      { source: "null", data: null },
      { source: "scalar", data: 1 },
      { source: "invalid", data: { concurrency: 1.5, childThinking: "fast", childModel: 42, exposure: "hidden", $schema: "ignored" } },
    ]);
    expect(invalid.config).toEqual(DEFAULTS);
    expect(invalid.warnings).toHaveLength(6);
    expect(invalid.warnings.join("\n")).toContain("childThinking must be one of");
    expect(invalid.warnings.join("\n")).toContain("exposure must be");
  });

  it("formats every effective setting, including direct exposure", () => {
    expect(describeConfig({ ...DEFAULTS, exposure: "direct" })).toEqual({
      worker: null, workerFallback: null, advisor: null, advisorFallback: null, quotaCooldownMs: 60_000, advisorThinking: "medium", advisorMaxTokens: 8192, advisorMaxCalls: null, advisorMaxPromptChars: 200_000, preferLocalSessionModel: true, workerSystemPrompt: WORKER_SYSTEM_PROMPT, childModel: null, concurrency: 2, maxCalls: null, maxPromptChars: 200_000,
      promptPacing: "fixed", adaptiveMinPromptChars: 1000, adaptiveMaxCalls: 16, adaptiveMaxDepth: 4,
      maxLoadBytes: 67_108_864, maxLoadFiles: 5000, exposure: "direct", maxDepth: 2,
      childThinking: "low", childTimeoutMs: 600_000, steer: true,
      workerMaxTokens: 512, workerThinking: "off", workerTemperature: 0, childConcurrency: 1, childMaxTurns: 8,
    });
  });

  it("rejects timeouts setTimeout cannot hold, and keys inherited from Object", () => {
    const r = resolveConfig([{ source: "p", data: { childTimeoutMs: 2 ** 31, toString: 5 } }]);
    expect(r.config).toEqual(DEFAULTS);
    expect(r.warnings).toEqual(["p: childTimeoutMs must be an integer from 1000 to 2147483647; ignored", 'p: unknown key "toString"; ignored']);
    expect(resolveConfig([{ source: "p", data: { childTimeoutMs: 2 ** 31 - 1 } }]).warnings).toEqual([]);
  });

  it("validates adaptive pacing settings and keeps fixed mode as the default", () => {
    expect(DEFAULTS.promptPacing).toBe("fixed");
    const valid = resolveConfig([{ source: "p", data: {
      promptPacing: "adaptive", maxPromptChars: 8000, adaptiveMinPromptChars: 2000,
      adaptiveMaxCalls: 32, adaptiveMaxDepth: 6,
    } }]);
    expect(valid.warnings).toEqual([]);
    expect(describeConfig(valid.config)).toMatchObject({
      promptPacing: "adaptive", adaptiveMinPromptChars: 2000, adaptiveMaxCalls: 32, adaptiveMaxDepth: 6,
    });
    const invalid = resolveConfig([{ source: "p", data: {
      promptPacing: "aimd", adaptiveMinPromptChars: 9000, maxPromptChars: 8000,
      adaptiveMaxCalls: 257, adaptiveMaxDepth: 9,
    } }]);
    expect(invalid.config).toEqual({ ...DEFAULTS, maxPromptChars: 8000 });
    expect(invalid.warnings.join("\n")).toContain('promptPacing must be "fixed" or "adaptive"');
    expect(invalid.warnings.join("\n")).toContain("adaptiveMinPromptChars must not exceed maxPromptChars");
    expect(invalid.warnings.join("\n")).toContain("adaptiveMaxCalls must be an integer from 2 to 256");
    expect(invalid.warnings.join("\n")).toContain("adaptiveMaxDepth must be an integer from 1 to 8");
  });

  it("validates the steering switch without changing it on invalid input", () => {
    expect(resolveConfig([{ source: "p", data: { steer: false } }]).config.steer).toBe(false);
    const invalid = resolveConfig([{ source: "p", data: { steer: "no" } }]);
    expect(invalid.config.steer).toBe(true);
    expect(invalid.warnings).toEqual(["p: steer must be true or false; ignored"]);
  });

  it("uses Pi's agent-dir override for discovery (not for setting values)", () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", "/custom-agent");
    expect(configPaths("/project")).toEqual([join("/custom-agent", "pi-recurse.json"), join("/project", ".pi", "pi-recurse.json")]);
  });

  it("reports a non-object project file and retains global values", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-recurse-config-"));
    roots.push(root);
    const cwd = join(root, "project");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(root, "pi-recurse.json"), '{"worker":"local/worker"}');
    await writeFile(join(cwd, ".pi", "pi-recurse.json"), "false");
    const loaded = loadConfig({ cwd, agentDir: root });
    expect(loaded.config.worker).toEqual({ provider: "local", model: "worker" });
    expect(loaded.warnings).toEqual([`${join(cwd, ".pi", "pi-recurse.json")}: expected a JSON object`]);
  });
});
