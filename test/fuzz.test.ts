import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseVerdict } from "../src/advisor.js";
import { DEFAULTS, resolveConfig } from "../src/config.js";
import { HandleStore, lineSlice } from "../src/handles.js";
import { Limiter } from "../src/limiter.js";
import { preparePeekArguments, prepareQueryArguments, prepareQueryItem } from "../src/tools.js";
import { type ModelRuntime, Worker } from "../src/worker.js";

// Seeded property tests. Replay a failure with FUZZ_SEED=<seed> FUZZ_RUNS=1; search harder with FUZZ_RUNS=20000.
const RUNS = Number(process.env.FUZZ_RUNS ?? 200);
const SEED = Number(process.env.FUZZ_SEED ?? 1);

class Random {
  constructor(private state: number) {}
  /** mulberry32 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number { return min + Math.floor(this.next() * (max - min + 1)); }
  pick<T>(items: readonly T[]): T { return items[this.int(0, items.length - 1)] as T; }
  list<T>(max: number, make: () => T): T[] { return Array.from({ length: this.int(0, max) }, make); }
  text(max = 30): string { return this.list(max, () => this.pick(["a", "b", "needle", " ", "\n", "\n", "\r\n", "\t", "é", "😀", "\ud800", " ", "=== FILE: ", "$&", "\\"])).join(""); }
  json(depth = 3): unknown {
    const kind = this.int(0, depth > 0 ? 7 : 5);
    if (kind === 0) return null;
    if (kind === 1) return this.next() < 0.5;
    if (kind === 2) return this.pick([0, -1, 1, 1.5, 1e21, 5000, Number.MAX_SAFE_INTEGER]);
    if (kind <= 5) return this.pick(["", "a/b", "/", "a/", "codemode", "direct", "low", this.text(5)]);
    if (kind === 6) return this.list(4, () => this.json(depth - 1));
    return this.object(depth - 1);
  }
  object(depth = 2, keys = ["handle", "pattern", "grep", "query", "prompt", "task", "toString", "constructor", "x"]): Record<string, unknown> {
    return Object.fromEntries(this.list(6, () => [this.pick(keys), this.json(depth)]));
  }
}

async function fuzz(run: (r: Random) => unknown, runs = RUNS): Promise<void> {
  for (let seed = SEED; seed < SEED + runs; seed++) {
    try {
      await run(new Random(seed));
    } catch (e) {
      throw new Error(`failed with FUZZ_SEED=${seed}`, { cause: e });
    }
  }
}

describe("fuzz: handles", () => {
  it("ranges agree with split and slice", () => fuzz((r) => {
    const text = r.text();
    const store = new HandleStore();
    const { handle, lines, chars } = store.loadText(text);
    expect(chars).toBe(text.length);
    expect(lines).toBe(text === "" ? 0 : text.split("\n").length);
    const start = r.int(-2, 35);
    const n = r.int(-2, 35);
    const from = Math.max(1, start) - 1;
    expect(store.lineRange(handle, start, n)).toBe(text.split("\n").slice(from, from + Math.max(0, n)).join("\n"));
    expect(store.charRange(handle, start, n)).toBe(text.slice(Math.max(0, start), Math.max(0, n)));
  }));

  it("files round-trip, and search agrees with a per-file oracle", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-recurse-fuzz-"));
    try {
      await fuzz(async (r) => {
        const names = ["0.txt", "1.txt", "2.txt"].slice(0, r.int(1, 3));
        const contents = new Map<string, string>();
        for (const name of names) {
          const text = Buffer.from(r.text()).toString();
          contents.set(name, text);
          await writeFile(join(cwd, name), text);
        }
        const store = new HandleStore();
        const { handle } = await store.loadFiles(names, { cwd, maxBytes: 1e6, maxFiles: 10 });
        const pattern = r.pick(["needle", "^$", "a|b", "^a", "\\s$", "😀", "."]);
        const flags = r.pick(["", "i", "g", "y", "u"]);
        const re = new RegExp(pattern, flags.replace(/[gy]/g, ""));
        const expected: { file: string; line: number; text: string }[] = [];
        for (const [file, text] of contents) {
          expect(store.fileText(handle, file)).toEqual({ path: file, text });
          text.split("\n").forEach((line, i) => { if (re.test(line)) expected.push({ file, line: i + 1, text: line }); });
        }
        const context = r.int(0, 3);
        const all = store.grep(handle, pattern, { flags, maxMatches: 10_000, context });
        expect(all.map(({ file, line, text }) => ({ file, line, text }))).toEqual(expected);
        for (const m of all) {
          const lines = contents.get(m.file ?? "")?.split("\n") ?? [];
          expect([...m.before, m.text, ...m.after]).toEqual(lines.slice(Math.max(0, m.line - 1 - context), m.line + context));
          expect(lineSlice(store.fileText(handle, m.file ?? "").text, m.line, 1)).toBe(m.text);
        }
        expect(store.matchingFiles(handle, pattern, flags)).toEqual([...new Set(expected.map((m) => m.file))]);
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("fuzz: loading trees", () => {
  const SKIPPED = ["node_modules", ".git", "dist", "build", "build-x"];

  it("loads exactly the files below a directory that no exclude covers, and finds each by suffix", () => fuzz(async (r) => {
    const parent = await mkdtemp(join(tmpdir(), "pi-recurse-tree-"));
    try {
      // the working directory itself may have an excluded or glob-like name
      const cwd = join(parent, r.pick(["plain", "dist", "build-x", "[proj]", "a{b}", "(x)", "a{b,c}", "!(x)", ".hidden"]));
      const tree = new Set<string>();
      for (let i = r.int(1, 12); i > 0; i--) {
        const dirs = r.list(3, () => r.pick(["src", "lib", "gen", "[id]", "builder", ".github", ...SKIPPED]));
        tree.add([...dirs, r.pick(["a.ts", "ba.ts", "build.ts", "dist.ts", "file"])].join("/"));
      }
      for (const path of tree) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), path);
      }
      const top = r.pick([...tree]).split("/").slice(0, -1);
      const base = top.slice(0, r.int(0, top.length)).join("/");
      const [pattern, exclude] = [r.pick([base || ".", `${base ? `${base}/` : ""}**/*`, join(cwd, base)]), r.pick([[], ["**/gen/**"], ["gen"], ["**/*.ts"], [join(cwd, "src")]])];
      const below = (path: string) => (base ? path.slice(base.length + 1) : path).split("/").slice(0, -1);
      const expected = [...tree].filter((path) => {
        if (base && !path.startsWith(`${base}/`)) return false;
        if (below(path).some((dir) => SKIPPED.includes(dir))) return false;
        if (below(path).some((dir) => dir.startsWith("."))) return false;
        if (exclude[0] === "**/gen/**") return !path.split("/").slice(0, -1).includes("gen");
        if (exclude[0] === "gen") return !path.split("/").includes("gen");
        if (exclude[0] === "**/*.ts") return !path.endsWith(".ts");
        return exclude.length === 0 || !path.startsWith("src/");
      }).sort();
      const store = new HandleStore();
      const load = store.loadFiles([pattern], { cwd, maxBytes: 1e6, maxFiles: 100, exclude });
      if (expected.length === 0) {
        await expect(load).rejects.toThrow(/no files match/);
        return;
      }
      const { handle } = await load;
      expect(store.get(handle).files.map((f) => f.path.replaceAll("\\", "/")).sort()).toEqual(expected);
      for (const path of expected) {
        const suffix = join(...path.split("/").slice(-r.int(1, 3)));
        const owners = expected.filter((p) => p === suffix.replaceAll("\\", "/") || `/${p}`.endsWith(`/${suffix.replaceAll("\\", "/")}`));
        const exact = expected.includes(suffix.replaceAll("\\", "/"));
        if (owners.length > 1 && !exact) expect(() => store.fileText(handle, suffix)).toThrow(/ambiguous file/);
        else expect(store.fileText(handle, suffix).text).toBe(exact ? suffix.replaceAll("\\", "/") : path);
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }));
});

describe("fuzz: scheduling", () => {
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

  it("the limiter keeps its limit, is FIFO with one slot, and leaks no slot under failures and aborts", () => fuzz(async (r) => {
    const limit = r.int(1, 4);
    const limiter = new Limiter(limit);
    let active = 0;
    const started: number[] = [];
    const jobs: Promise<unknown>[] = [];
    const total = r.int(1, 25);
    for (let i = 0; i < total; i++) {
      const controller = new AbortController();
      const work = r.int(0, 6);
      const fails = r.next() < 0.2;
      jobs.push(limiter.run(async () => {
        started.push(i);
        expect(++active).toBeLessThanOrEqual(limit);
        await ticks(work);
        active--;
        if (fails) throw new Error("task");
      }, controller.signal).catch((e: Error) => { if (!["task", "abort"].includes(e.message)) throw e; }));
      if (r.next() < 0.3) {
        const delay = r.int(0, 8);
        jobs.push(ticks(delay).then(() => controller.abort(new Error("abort"))));
      }
      await ticks(r.int(0, 3));
    }
    await Promise.all(jobs);
    // With several slots, a queued task and a newcomer can each own a slot and start a microtask apart.
    if (limit === 1) expect(started).toEqual([...started].sort((a, b) => a - b));
    // every slot is free again: `limit` tasks can run at once
    let release = () => {};
    const gate = new Promise<void>((done) => { release = done; });
    let running = 0;
    const full = Array.from({ length: limit }, () => limiter.run(async () => { running++; await gate; }));
    await ticks(5);
    expect(running).toBe(limit);
    release();
    await Promise.all(full);
  }));

  it("the worker never sends more than its budget", () => fuzz(async (r) => {
    const maxCalls = r.int(1, 8);
    const worker = new Worker({ ...DEFAULTS, maxCalls, concurrency: r.int(1, 4) });
    let sent = 0;
    const runtime: ModelRuntime = {
      find: () => ({}),
      completeSimple: async () => { sent++; await ticks(r.int(0, 4)); if (r.next() < 0.2) throw new Error("down"); return { content: [] }; },
    };
    const attempts = r.int(1, 16);
    await Promise.allSettled(Array.from({ length: attempts }, () => {
      const controller = new AbortController();
      const query = worker.query(runtime, { id: "m" }, { prompt: "q" }, controller.signal);
      if (r.next() < 0.3) controller.abort(new Error("abort"));
      return query;
    }));
    expect(sent).toBeLessThanOrEqual(maxCalls);
    expect(worker.callsUsed).toBe(sent);
    expect(worker.callsLeft).toBe(maxCalls - worker.callsUsed);
  }));
});

describe("fuzz: untrusted shapes", () => {
  const KEYS = [...Object.keys(DEFAULTS).filter((k) => k !== "child"), "childModel", "$schema", "toString", "constructor", "__proto__", "nope"];

  it("any config yields valid settings and leaves the defaults alone", () => {
    const defaults = structuredClone(DEFAULTS);
    return fuzz((r) => {
      const layers = r.list(3, () => ({ source: "f", data: r.next() < 0.1 ? r.json() : r.object(2, KEYS) }));
      const { config } = resolveConfig(layers);
      expect(Object.keys(config).sort()).toEqual(Object.keys(DEFAULTS).sort());
      for (const key of ["concurrency", "maxLoadFiles"] as const) expect(Number.isInteger(config[key]) && config[key] >= 1).toBe(true);
      for (const key of ["maxCalls", "advisorMaxCalls"] as const) expect(config[key] === undefined || (Number.isInteger(config[key]) && config[key] >= 1)).toBe(true);
      for (const key of ["worker", "child", "advisor"] as const) {
        const m = config[key];
        if (m) expect(m.provider.length > 0 && m.model.length > 0).toBe(true);
      }
      expect(["codemode", "direct"]).toContain(config.exposure);
      expect(typeof config.steer).toBe("boolean");
      expect(DEFAULTS).toEqual(defaults);
    });
  });

  it("argument preparation never throws or changes its input", () => fuzz((r) => {
    const args = r.next() < 0.2 ? r.json() : r.object();
    const before = structuredClone(args);
    for (const prepare of [preparePeekArguments, prepareQueryArguments, prepareQueryItem]) prepare(args);
    expect(args).toEqual(before);
  }));

  it("a verdict is only ever read from the first or last line", () => fuzz((r) => {
    const body = r.text();
    const verdict = r.pick(["approve", "revise"] as const);
    expect(parseVerdict(`VERDICT: ${verdict}\n${body}`)).toEqual({ verdict, advice: body.trim() });
    expect(parseVerdict(`Note.\n${body}\nVERDICT: ${verdict}`).verdict).toBe(verdict);
    expect(parseVerdict(`Note.\n${body}\nVERDICT: ${verdict}\nNote.`).verdict).toBe("unclear");
    const other = verdict === "approve" ? "revise" : "approve";
    expect(parseVerdict(`${body}\nVERDICT: ${other}\n${body}\nVERDICT: ${verdict}`).verdict).toBe("unclear");
  }));
});
