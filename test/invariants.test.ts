import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdvisor, parseVerdict, type Verdict } from "../src/advisor.js";
import { resolveConfig } from "../src/config.js";
import { REVIEW_AFTER_CALLS, ReviewTracker } from "../src/guide.js";
import { HandleStore } from "../src/handles.js";
import { JobStore, MAX_JOBS } from "../src/jobs.js";
import { Limiter } from "../src/limiter.js";
import type { ModelRuntime } from "../src/worker.js";

class Rng {
  constructor(private state: number) {}
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number { return min + Math.floor(this.next() * (max - min + 1)); }
  pick<T>(items: readonly T[]): T { return items[this.int(0, items.length - 1)] as T; }
}

describe("invariants: ReviewTracker", () => {
  it("terminates when a reminder is ignored, resets on re-review, and upholds approval/error soundness", () => {
    const tools = ["read", "bash", "grep", "edit", "write", "codemode", "rlm_handles", "rlm_wait", "rlm_jobs", "rlm_advise"] as const;
    const verdicts: Verdict[] = ["approve", "revise", "unclear"];
    const notWork = new Set(["codemode", "rlm_handles", "rlm_advise", "rlm_wait", "rlm_jobs"]);

    for (let seed = 1; seed <= 200; seed++) {
      const r = new Rng(seed);
      const tracker = new ReviewTracker();
      let workCalls = 0;
      let changed = false;
      let verdict: Verdict | undefined;
      let failed = false;
      let reminded = false;

      const steps = r.int(1, 25);
      for (let s = 0; s < steps; s++) {
        const tool = r.pick(tools);
        const isError = r.next() < 0.25;
        if (tool === "rlm_advise") {
          const v = r.pick(verdicts);
          tracker.record(tool, isError, isError ? undefined : { verdict: v });
          failed = isError;
          reminded = false;
          if (!isError) verdict = v;
        } else {
          tracker.record(tool, isError, undefined);
          if (!notWork.has(tool)) {
            workCalls++;
            if ((tool === "edit" || tool === "write") && !isError) {
              changed = true;
              if (verdict === "approve") {
                verdict = undefined;
                reminded = false;
              }
            }
          }
        }

        const substantial = verdict !== undefined || failed || changed || workCalls >= REVIEW_AFTER_CALLS;
        if (verdict === "approve" || !substantial) {
          expect(tracker.unapproved()).toBeUndefined();
          expect(tracker.next()).toBeUndefined();
        } else if (failed) {
          expect(tracker.unapproved()).toBe("the review failed");
          expect(tracker.next()).toBeUndefined();
        } else {
          expect(tracker.unapproved()).toBeDefined();
          if (r.next() < 0.4) {
            const due = tracker.next();
            if (reminded) expect(due).toBeUndefined();
            else {
              expect(due).toBe(verdict === undefined ? "missing" : "rejected");
              reminded = true;
              // Ignoring a reminder without calling rlm_advise always terminates immediately.
              expect(tracker.next()).toBeUndefined();
            }
          }
        }
      }
      // Draining without new tool calls always terminates in at most 1 reminder.
      tracker.next();
      expect(tracker.next()).toBeUndefined();
    }
  });
});

describe("invariants: HandleStore", () => {
  it("fileAt binary search, line counts, and grep/matchingFiles agree with oracles on edge regexes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-recurse-inv-"));
    try {
      const files: [string, string][] = [
        ["empty.txt", ""],
        ["single.txt", "alpha"],
        ["multi.txt", "foo\nbar\nbaz\n"],
        ["spaces.txt", "a\nb\na b\nfoo bar\n"],
        ["crossline.txt", "x\ny\n"],
        ["bin.dat", "hello\0world"],
      ];
      for (const [name, content] of files) await writeFile(join(cwd, name), content);

      const store = new HandleStore();
      const summary = await store.loadFiles(["."], { cwd, maxBytes: 1e6, maxFiles: 20 });
      const h = store.get(summary.handle);

      // Total line count and per-file line counts agree with split("\n")
      expect(h.lines).toBe(h.text === "" ? 0 : h.text.split("\n").length);
      for (const f of h.files) {
        const text = h.text.slice(f.start, f.end);
        expect(f.lines).toBe(text === "" ? 0 : text.split("\n").length);
        expect(store.fileText(summary.handle, f.path)).toEqual({ path: f.path, text });
      }

      // Intervals are strictly disjoint and ordered; fileAt matches the inclusive [start, end] contract at every offset
      for (let i = 1; i < h.files.length; i++) {
        expect(h.files[i - 1]!.end).toBeLessThan(h.files[i]!.start);
      }
      for (let offset = 0; offset <= h.text.length; offset++) {
        const expected = h.files.find((f) => offset >= f.start && offset <= f.end);
        expect(store.fileAt(summary.handle, offset)).toEqual(expected);
      }

      // Tricky patterns: cross-line \s and dotAll s (must NOT match crossline.txt), lookbehinds, anchors, empty match
      const cases: [string, string][] = [
        ["x\\sy", ""],
        ["x.*y", "s"],
        ["a\\sb", ""],
        ["foo.*bar", "s"],
        ["(?<!\\n)bar", ""],
        ["(?<=foo)", ""],
        ["^$", ""],
        ["^bar$", ""],
        ["alpha|baz", "i"],
      ];
      for (const [pattern, flags] of cases) {
        const re = new RegExp(pattern, flags);
        const expectedMatches: { file: string; line: number; text: string }[] = [];
        for (const f of h.files) {
          h.text.slice(f.start, f.end).split("\n").forEach((line, i) => {
            if (re.test(line)) expectedMatches.push({ file: f.path, line: i + 1, text: line });
          });
        }
        const all = store.grep(summary.handle, pattern, { flags, context: 2, maxMatches: 1000 });
        expect(all.map(({ file, line, text }) => ({ file, line, text }))).toEqual(expectedMatches);
        expect(store.matchingFiles(summary.handle, pattern, flags)).toEqual([...new Set(expectedMatches.map((m) => m.file))]);

        // Prefix invariant: maxMatches = k returns exact first k matches
        for (const k of [1, 2, 3]) {
          expect(store.grep(summary.handle, pattern, { flags, context: 2, maxMatches: k })).toEqual(all.slice(0, k));
        }
      }

      // Excluding "." or "./" excludes everything under cwd
      for (const dot of [".", "./"]) {
        await expect(store.loadFiles(["."], { cwd, maxBytes: 1e6, maxFiles: 20, exclude: [dot] })).rejects.toThrow(/no files match/);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("literal-text grep prefix and context invariants hold", () => {
    const store = new HandleStore();
    const { handle } = store.loadText("one\ntwo\nthree\nfour\ntwo\nfive");
    const all = store.grep(handle, "two", { context: 2, maxMatches: 10 });
    expect(all).toEqual([
      { file: undefined, line: 2, text: "two", before: ["one"], after: ["three", "four"] },
      { file: undefined, line: 5, text: "two", before: ["three", "four"], after: ["five"] },
    ]);
    expect(store.grep(handle, "two", { context: 2, maxMatches: 1 })).toEqual(all.slice(0, 1));
  });

  it("scope isolation preserves borrowed handles across parent drops and child disposal", () => {
    const parent = new HandleStore();
    const h1 = parent.loadText("alpha", "a").handle;
    const child = parent.scope([h1]);
    const h2 = child.loadText("beta", "b").handle;

    expect(child.drop(h1)).toBe(false);
    expect(parent.drop(h1)).toBe(true);
    // Child still has its snapshot of borrowed h1
    expect(child.get(h1).text).toBe("alpha");
    expect(child.drop(h2)).toBe(true);

    child.dispose();
    expect(() => child.get(h1)).toThrow(/unknown handle/);
    expect(() => child.loadText("gamma")).toThrow(/disposed/);
  });
});

describe("invariants: JobStore", () => {
  it("conserves jobs, collects each at most once, and aborts all on dispose", async () => {
    const store = new JobStore();
    const resolvers = new Map<string, () => void>();
    const signals = new Map<string, AbortSignal>();
    const abortedJobs = new Set<string>();
    const collected = new Set<string>();

    for (let i = 0; i < 12; i++) {
      const expectedId = `j${i + 1}`;
      const id = store.start("llm_query", `job-${i}`, (signal) => {
        signals.set(expectedId, signal);
        return new Promise((resolve, reject) => {
          if (i % 4 === 3) {
            reject(new Error(`boom-${i}`));
            return;
          }
          signal.addEventListener("abort", () => {
            abortedJobs.add(expectedId);
            reject(new Error("aborted"));
          }, { once: true });
          resolvers.set(expectedId, () => resolve({ ok: i }));
        });
      });
      expect(store.size).toBeLessThanOrEqual(MAX_JOBS);
      expect(store.running).toBeLessThanOrEqual(store.size);
      expect(store.list()).toHaveLength(store.size);
      expect(id).toBe(expectedId);
    }

    // Complete a few, cancel a few
    resolvers.get("j1")?.();
    resolvers.get("j2")?.();
    const cancelled = store.cancel(["j5", "j6"]);
    expect(cancelled).toEqual(["j5", "j6"]);
    expect(signals.get("j5")?.aborted).toBe(true);
    expect(signals.get("j6")?.aborted).toBe(true);

    // Wait with timeout 0 collects all settled (done + failed + cancelled) exactly once
    const r1 = await store.wait(undefined, { timeoutMs: 0 });
    for (const d of r1.done) {
      expect(collected.has(d.job)).toBe(false);
      collected.add(d.job);
    }
    expect(store.size).toBe(r1.pending.length);
    expect(store.running).toBe(r1.pending.length);

    // Dispose aborts every remaining running job, triggers their abort handlers, and refuses new ones
    store.dispose();
    expect(store.size).toBe(0);
    expect(store.running).toBe(0);
    for (const p of r1.pending) {
      expect(signals.get(p.job)?.aborted).toBe(true);
      expect(abortedJobs.has(p.job)).toBe(true);
    }
    expect(() => store.start("llm_query", "late", async () => "x")).toThrow(/session ended/);
  });
});

describe("invariants: Limiter", () => {
  it("never exceeds concurrency limit and wakes non-aborted waiters in strict FIFO order", async () => {
    for (const limit of [1, 2, 4]) {
      const limiter = new Limiter(limit);
      let active = 0;
      let peak = 0;
      const started: number[] = [];
      const tasks = Array.from({ length: 16 }, (_, i) => {
        const ac = new AbortController();
        if (i === limit + 2) queueMicrotask(() => ac.abort(new Error("skip")));
        return limiter
          .run(async () => {
            active++;
            peak = Math.max(peak, active);
            started.push(i);
            await Promise.resolve();
            active--;
            if (i % 5 === 0) throw new Error("task-error");
            return i;
          }, ac.signal)
          .catch(() => -1);
      });
      await Promise.all(tasks);
      expect(active).toBe(0);
      expect(peak).toBeLessThanOrEqual(limit);
      expect(started).toEqual(Array.from({ length: 16 }, (_, i) => i).filter((i) => i !== limit + 2));
    }
  });
});

describe("invariants: Advisor error branding and verdict safety", () => {
  it("brands prompt-limit and provider errors as advisor/rlm_advise, never worker/sub-query", async () => {
    const { config } = resolveConfig([{ source: "t", data: { advisor: "cloud/strong", advisorMaxPromptChars: 1000 } }]);
    const advisor = createAdvisor(config)!;
    const runtime: ModelRuntime = {
      find: () => ({ provider: "cloud", id: "strong" }),
      completeSimple: async () => ({ content: [], stopReason: "error", errorMessage: "upstream 503" }),
    };
    await expect(advisor.review(runtime, { task: "t", work: "x".repeat(1200), evidence: [] })).rejects.toThrow(/rlm_advise prompt.*advisorMaxPromptChars/);
    await expect(advisor.review(runtime, { task: "t", work: "short", evidence: [] })).rejects.toThrow(/advisor cloud\/strong failed: upstream 503/);
  });

  it("never approves any reply that also contains a revise verdict line", () => {
    const r = new Rng(42);
    for (let i = 0; i < 100; i++) {
      const mid = r.pick(["ok", "note\nVERDICT: revise", "VERDICT: revise\nmore"]);
      const reply = `VERDICT: approve\n${mid}\nVERDICT: approve`;
      const parsed = parseVerdict(reply);
      if (mid.includes("VERDICT: revise")) expect(parsed.verdict).toBe("unclear");
      else expect(parsed.verdict).toBe("approve");
    }
  });
});
