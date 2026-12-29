import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolExposure } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";
export type PromptPacing = "fixed" | "adaptive";

export interface RecurseConfig {
  /** Worker model as "provider/model". Unset: the session's current model. */
  worker: { provider: string; model: string } | undefined;
  /** Optional fallback worker/child model as "provider/model" on quota/billing limits. Unset: falls back to session model. */
  workerFallback: { provider: string; model: string } | undefined;
  /**
   * When the session model is served from this machine or the local network (llama.cpp, Ollama,
   * LM Studio, vLLM...), use it for workers and children instead of `worker` / `childModel`: it is
   * already loaded, while a different local model would have to be loaded next to it.
   */
  preferLocalSessionModel: boolean;
  /** System prompt for worker calls without their own `system`; undefined sends none. */
  workerSystemPrompt: string | undefined;
  /** Maximum concurrent worker calls; tune against measured server throughput. */
  concurrency: number;
  /** Output budget per worker call, including reasoning tokens. */
  workerMaxTokens: number;
  /** Provider-neutral reasoning control (where supported by the model). */
  workerThinking: ThinkingLevel;
  /** Sampling temperature for extraction workers. */
  workerTemperature: number;
  /** Optional llm_query cap per process; unset means unlimited. */
  maxCalls: number | undefined;
  /** Largest prompt (context + question) sent in one physical sub-query, in characters. */
  maxPromptChars: number;
  /** Fixed preserves one-call behavior; adaptive partitions and synthesizes oversized context. */
  promptPacing: PromptPacing;
  /** Smallest adaptive request window after provider-confirmed input-size rejection. */
  adaptiveMinPromptChars: number;
  /** Physical-call budget for one adaptive public query operation. */
  adaptiveMaxCalls: number;
  /** Maximum hierarchical synthesis rounds for one adaptive operation. */
  adaptiveMaxDepth: number;
  /** Largest total size one rlm_load may read, in bytes. */
  maxLoadBytes: number;
  /** Most files one rlm_load may read. */
  maxLoadFiles: number;
  /** How the model reaches the tools: only from codemode scripts, or directly too. */
  exposure: ToolExposure;
  /** Deepest rlm_query recursion: a child at this depth gets no rlm_query tool. */
  maxDepth: number;
  /** Model for rlm_query children as "provider/model". Unset: the worker, then the session model. */
  child: { provider: string; model: string } | undefined;
  /** Thinking level for rlm_query children. */
  childThinking: ThinkingLevel;
  /** Wall-clock limit for one rlm_query child, in milliseconds. */
  childTimeoutMs: number;
  /** Concurrent child sessions at each depth; separate levels avoid recursive deadlocks. */
  childConcurrency: number;
  /** Maximum assistant turns per child. */
  childMaxTurns: number;
  /** Stronger model that reviews work through rlm_advise. Unset: no rlm_advise tool. */
  advisor: { provider: string; model: string } | undefined;
  /** Optional fallback advisor model as "provider/model" on quota/billing limits. Never self-reviews the session model. */
  advisorFallback: { provider: string; model: string } | undefined;
  /** Base cooldown in ms after a quota/rate-limit error before a paced probe (doubles up to 15m). */
  quotaCooldownMs: number;
  /** Thinking level for reviews. */
  advisorThinking: ThinkingLevel;
  /** Output budget per review, including reasoning tokens. */
  advisorMaxTokens: number;
  /** Optional review cap per process; unset means unlimited. */
  advisorMaxCalls: number | undefined;
  /** Largest prompt (task + work + evidence) sent to the advisor, in characters. */
  advisorMaxPromptChars: number;
  /** Point the model at the RLM tools for large inputs, and at the advisor when there is one. */
  steer: boolean;
}

/** The JSON file format: every key optional, models as "provider/model" strings. */
export interface RecurseConfigFile {
  worker?: string | null;
  workerFallback?: string | null;
  preferLocalSessionModel?: boolean;
  workerSystemPrompt?: string | null;
  concurrency?: number;
  workerMaxTokens?: number;
  workerThinking?: ThinkingLevel;
  workerTemperature?: number;
  maxCalls?: number | null;
  maxPromptChars?: number;
  promptPacing?: PromptPacing;
  adaptiveMinPromptChars?: number;
  adaptiveMaxCalls?: number;
  adaptiveMaxDepth?: number;
  maxLoadBytes?: number;
  maxLoadFiles?: number;
  exposure?: "codemode" | "direct";
  maxDepth?: number;
  childModel?: string | null;
  childThinking?: ThinkingLevel;
  childTimeoutMs?: number;
  childConcurrency?: number;
  childMaxTurns?: number;
  advisor?: string | null;
  advisorFallback?: string | null;
  quotaCooldownMs?: number;
  advisorThinking?: ThinkingLevel;
  advisorMaxTokens?: number;
  advisorMaxCalls?: number | null;
  advisorMaxPromptChars?: number;
  steer?: boolean;
}

export const CONFIG_FILE = "pi-recurse.json";

/** Default worker system prompt: grounded, quoted, short. Small local models follow it noticeably better than a bare question. */
export const WORKER_SYSTEM_PROMPT =
  "You answer one question about the text inside <context>. Use only that text, not prior knowledge. " +
  "Support each claim with a short exact quote and its file path when the context names files. " +
  "If the context does not contain the answer, reply exactly NONE. " +
  "Reply with the answer only: no preamble, no restating the question, no description of your process.";

export const DEFAULTS: RecurseConfig = {
  worker: undefined,
  workerFallback: undefined,
  preferLocalSessionModel: true,
  workerSystemPrompt: WORKER_SYSTEM_PROMPT,
  concurrency: 2,
  workerMaxTokens: 512,
  workerThinking: "off",
  workerTemperature: 0,
  maxCalls: undefined,
  maxPromptChars: 200_000,
  promptPacing: "fixed",
  adaptiveMinPromptChars: 1000,
  adaptiveMaxCalls: 16,
  adaptiveMaxDepth: 4,
  maxLoadBytes: 64 * 1024 * 1024,
  maxLoadFiles: 5000,
  exposure: "codemode",
  maxDepth: 2,
  child: undefined,
  childThinking: "low",
  childTimeoutMs: 600_000,
  childConcurrency: 1,
  childMaxTurns: 8,
  advisor: undefined,
  advisorFallback: undefined,
  quotaCooldownMs: 60_000,
  advisorThinking: "medium",
  advisorMaxTokens: 8192,
  advisorMaxCalls: undefined,
  advisorMaxPromptChars: 200_000,
  steer: true,
};

const THINKING: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

/** Integer keys with their minimum allowed value. */
const INTEGERS = {
  concurrency: 1,
  workerMaxTokens: 1,
  childConcurrency: 1,
  childMaxTurns: 1,
  advisorMaxTokens: 1,
  advisorMaxPromptChars: 1000,
  maxPromptChars: 1000,
  adaptiveMinPromptChars: 1000,
  adaptiveMaxCalls: 2,
  adaptiveMaxDepth: 1,
  maxLoadBytes: 1024,
  maxLoadFiles: 1,
  maxDepth: 0,
  childTimeoutMs: 1000,
  quotaCooldownMs: 1000,
} as const satisfies Partial<Record<keyof RecurseConfigFile, number>>;

/** setTimeout fires at once for longer delays. */
const INTEGER_MAXIMUMS: Partial<Record<keyof RecurseConfigFile, number>> = {
  adaptiveMaxCalls: 256,
  adaptiveMaxDepth: 8,
  quotaCooldownMs: 15 * 60_000,
};

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function parseModelSpec(spec: string | undefined | null): { provider: string; model: string } | undefined {
  if (!spec) return undefined;
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

export interface LoadedConfig {
  config: RecurseConfig;
  /** Files that were read, lowest precedence first. */
  sources: string[];
  /** Problems found; the affected keys keep their earlier value. */
  warnings: string[];
}

/**
 * Merge config layers over the defaults, later layers winning. Invalid values are reported
 * and skipped, so a typo never turns into a surprising setting.
 */
export function resolveConfig(layers: { source: string; data: unknown }[]): LoadedConfig {
  const config: RecurseConfig = { ...DEFAULTS };
  const warnings: string[] = [];
  for (const { source, data } of layers) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      warnings.push(`${source}: expected a JSON object`);
      continue;
    }
    const raw = data as Record<string, unknown>;
    const before = { ...config };
    const bad = (key: string, why: string) => warnings.push(`${source}: ${key} ${why}; ignored`);
    for (const key of Object.keys(raw)) {
      const value = raw[key];
      if (Object.hasOwn(INTEGERS, key)) {
        const min = INTEGERS[key as keyof typeof INTEGERS];
        const max = key === "childTimeoutMs" ? MAX_TIMEOUT_MS : (INTEGER_MAXIMUMS[key as keyof RecurseConfigFile] ?? Number.MAX_SAFE_INTEGER);
        if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) config[key as keyof typeof INTEGERS] = value;
        else bad(key, max < Number.MAX_SAFE_INTEGER ? `must be an integer from ${min} to ${max}` : `must be an integer >= ${min}`);
      } else if (key === "worker" || key === "childModel") {
        const target = key === "worker" ? "worker" : "child";
        if (value === null) config[target] = undefined;
        else if (typeof value === "string" && parseModelSpec(value)) config[target] = parseModelSpec(value);
        else bad(key, 'must look like "provider/model" (or null for the session model)');
      } else if (key === "advisor" || key === "advisorFallback" || key === "workerFallback") {
        if (value === null) config[key] = undefined;
        else if (typeof value === "string" && parseModelSpec(value)) config[key] = parseModelSpec(value);
        else bad(key, 'must look like "provider/model" (or null to unset)');
      } else if (key === "maxCalls" || key === "advisorMaxCalls") {
        if (value === null) config[key] = undefined;
        else if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= Number.MAX_SAFE_INTEGER) config[key] = value;
        else bad(key, "must be an integer >= 1 (or null for no limit)");
      } else if (key === "exposure") {
        if (value === "codemode" || value === "direct") config.exposure = value;
        else bad(key, 'must be "codemode" or "direct"');
      } else if (key === "promptPacing") {
        if (value === "fixed" || value === "adaptive") config.promptPacing = value;
        else bad(key, 'must be "fixed" or "adaptive"');
      } else if (key === "steer" || key === "preferLocalSessionModel") {
        if (typeof value === "boolean") config[key] = value;
        else bad(key, "must be true or false");
      } else if (key === "workerSystemPrompt") {
        if (value === null) config.workerSystemPrompt = undefined;
        else if (typeof value === "string") config.workerSystemPrompt = value;
        else bad(key, "must be a string (or null for no system prompt)");
      } else if (key === "childThinking" || key === "workerThinking" || key === "advisorThinking") {
        if (typeof value === "string" && (THINKING as readonly string[]).includes(value)) config[key] = value as ThinkingLevel;
        else bad(key, `must be one of ${THINKING.join(", ")}`);
      } else if (key === "workerTemperature") {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 2) config.workerTemperature = value;
        else bad(key, "must be a finite number between 0 and 2");
      } else if (key !== "$schema") {
        warnings.push(`${source}: unknown key "${key}"; ignored`);
      }
    }
    if (config.adaptiveMinPromptChars > config.maxPromptChars) {
      if (Object.hasOwn(raw, "adaptiveMinPromptChars")) {
        config.adaptiveMinPromptChars = before.adaptiveMinPromptChars;
        bad("adaptiveMinPromptChars", "must not exceed maxPromptChars");
      }
      if (config.adaptiveMinPromptChars > config.maxPromptChars && Object.hasOwn(raw, "maxPromptChars")) {
        config.maxPromptChars = before.maxPromptChars;
        bad("maxPromptChars", "must be >= adaptiveMinPromptChars");
      }
    }
  }
  return { config, sources: layers.map((l) => l.source), warnings };
}

/** Global file in the pi agent dir, then the project's `.pi/` file (which wins). */
export function configPaths(cwd: string, agentDir = defaultAgentDir()): string[] {
  return [join(agentDir, CONFIG_FILE), join(cwd, ".pi", CONFIG_FILE)];
}

function defaultAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function loadConfig(options: { cwd?: string; agentDir?: string } = {}): LoadedConfig {
  const layers: { source: string; data: unknown }[] = [];
  const warnings: string[] = [];
  for (const path of configPaths(options.cwd ?? process.cwd(), options.agentDir)) {
    if (!existsSync(path)) continue;
    try {
      layers.push({ source: path, data: JSON.parse(readFileSync(path, "utf8")) });
    } catch (e) {
      warnings.push(`${path}: ${e instanceof Error ? e.message : String(e)}; file ignored`);
    }
  }
  const loaded = resolveConfig(layers);
  return { ...loaded, warnings: [...warnings, ...loaded.warnings] };
}

/** The effective settings in file format, for display. */
export function describeConfig(config: RecurseConfig): RecurseConfigFile {
  const spec = (m: RecurseConfig["worker"]) => (m ? `${m.provider}/${m.model}` : null);
  return {
    worker: spec(config.worker),
    workerFallback: spec(config.workerFallback),
    preferLocalSessionModel: config.preferLocalSessionModel,
    workerSystemPrompt: config.workerSystemPrompt ?? null,
    concurrency: config.concurrency,
    workerMaxTokens: config.workerMaxTokens,
    workerThinking: config.workerThinking,
    workerTemperature: config.workerTemperature,
    maxCalls: config.maxCalls ?? null,
    maxPromptChars: config.maxPromptChars,
    promptPacing: config.promptPacing,
    adaptiveMinPromptChars: config.adaptiveMinPromptChars,
    adaptiveMaxCalls: config.adaptiveMaxCalls,
    adaptiveMaxDepth: config.adaptiveMaxDepth,
    maxLoadBytes: config.maxLoadBytes,
    maxLoadFiles: config.maxLoadFiles,
    exposure: config.exposure === "direct" ? "direct" : "codemode",
    maxDepth: config.maxDepth,
    childModel: spec(config.child),
    childThinking: config.childThinking,
    childTimeoutMs: config.childTimeoutMs,
    childConcurrency: config.childConcurrency,
    childMaxTurns: config.childMaxTurns,
    advisor: spec(config.advisor),
    advisorFallback: spec(config.advisorFallback),
    quotaCooldownMs: config.quotaCooldownMs,
    advisorThinking: config.advisorThinking,
    advisorMaxTokens: config.advisorMaxTokens,
    advisorMaxCalls: config.advisorMaxCalls ?? null,
    advisorMaxPromptChars: config.advisorMaxPromptChars,
    steer: config.steer,
  };
}
