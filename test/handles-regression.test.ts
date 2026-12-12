import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HandleStore } from "../src/handles.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function fixture(files: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-recurse-handles-"));
  roots.push(cwd);
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(cwd, name), text)));
  const store = new HandleStore();
  const loaded = await store.loadFiles(Object.keys(files), { cwd, maxBytes: 4 * 1024 * 1024, maxFiles: 100 });
  return { store, id: loaded.handle };
}

describe("handle range/search regressions", () => {
  it("matches split/slice semantics across line boundaries without splitting the whole input", () => {
    const store = new HandleStore();
    for (const text of ["", "a", "a\n", "\na\n\nb", "a\r\nb\r\n", "😀\nx\n"]) {
      const id = store.loadText(text).handle;
      for (let start = -1; start < 8; start++) {
        for (let count = -1; count < 8; count++) {
          const from = Math.max(1, start) - 1;
          expect(store.lineRange(id, start, count)).toBe(text.split("\n").slice(from, from + Math.max(0, count)).join("\n"));
        }
      }
    }
  });

  it("keeps exact file-relative line numbers at headers, empty lines and trailing newlines", async () => {
    const { store, id } = await fixture({ "a.txt": "first\n\nthird\n", "b.txt": "only", "c.txt": "" });
    const matches = store.grep(id, ".*", { flags: "gy", maxMatches: 100 });
    expect(matches.filter((m) => m.file).map(({ file, line, text }) => ({ file, line, text }))).toEqual([
      { file: "a.txt", line: 1, text: "first" },
      { file: "a.txt", line: 2, text: "" },
      { file: "a.txt", line: 3, text: "third" },
      { file: "a.txt", line: 4, text: "" },
      { file: "b.txt", line: 1, text: "only" },
      { file: "c.txt", line: 1, text: "" },
    ]);
    expect(store.fileAt(id, store.get(id).files[0]?.start ?? 0)?.path).toBe("a.txt");
    expect(store.fileAt(id, -1)).toBeUndefined();
  });

  it("returns the same paths as a full grep, including empty files and regex flags", async () => {
    const { store, id } = await fixture({ "a.txt": "needle\nneedle", "b.txt": "NEEDLE\n", "empty.txt": "", "headers.txt": "=== FILE: not-a-real-header ===\n" });
    for (const pattern of ["needle", "^NEEDLE$", "^$", "FILE", "missing", "only|needle"]) {
      for (const flags of ["", "i", "giy"]) {
        const expected = [...new Set(store.grep(id, pattern, { flags, maxMatches: 10_000 }).map((m) => m.file).filter(Boolean))];
        expect(store.matchingFiles(id, pattern, flags)).toEqual(expected);
      }
    }
    const literal = store.loadText("needle").handle;
    expect(store.matchingFiles(literal, "needle")).toEqual([]);
    expect(() => store.matchingFiles(id, "[invalid")).toThrow();
  });

  it("enforces maxFiles for explicit paths as well as glob patterns", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-recurse-count-"));
    roots.push(root);
    await writeFile(join(root, "one.txt"), "one");
    await writeFile(join(root, "two.txt"), "two");
    await expect(new HandleStore().loadFiles(["one.txt", "two.txt"], { cwd: root, maxBytes: 100, maxFiles: 1 })).rejects.toThrow(/limit is 1/);
  });
});

describe("loading directories", () => {
  async function tree(...paths: string[]) {
    const root = await mkdtemp(join(tmpdir(), "pi-recurse-tree-"));
    roots.push(root);
    for (const path of paths) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), path);
    }
    return async (patterns: string[], exclude: string[] = [], cwd = root) => {
      const store = new HandleStore();
      const { handle } = await store.loadFiles(patterns, { cwd, maxBytes: 1e6, maxFiles: 100, exclude });
      return store.get(handle).files.map((f) => f.path.replaceAll("\\", "/"));
    };
  }

  it("skips dependency and build directories at any depth, however the directory is named", async () => {
    const load = await tree("src/a.ts", "src/build.ts", "src/builder/x.ts", "src/node_modules/d/i.js", "src/dist/o.js", "src/build/o.js", "src/build-debug/o.js", "src/gen/g.ts", "node_modules/d/i.js");
    const kept = ["src/a.ts", "src/build.ts", "src/builder/x.ts", "src/gen/g.ts"];
    for (const pattern of ["src", "src/", "src/**/*", ".", "**/*", "./src"]) expect(await load([pattern])).toEqual(kept);
    for (const exclude of ["**/gen/**", "src/gen/**", "src/gen", "./src/gen/", "s*/gen/**", "gen", "gen/", "g.*"]) expect(await load(["src"], [exclude])).toEqual(kept.slice(0, 3));
  });

  it("loads an excluded kind of directory when it is named directly", async () => {
    const load = await tree("node_modules/dep/i.js", "node_modules/dep/node_modules/x/i.js");
    expect(await load(["node_modules/dep"])).toEqual(["node_modules/dep/i.js"]);
  });

  it("treats glob characters in existing directory names literally", async () => {
    const load = await tree("app/[id]/page.ts", "app/i/wrong.ts");
    expect(await load(["app/[id]"])).toEqual(["app/[id]/page.ts"]);
    expect(await load(["app/[id]/*.ts"])).toEqual(["app/[id]/page.ts"]);
  });

  it("applies excludes to directories outside the working directory", async () => {
    const load = await tree("cwd/x.ts", "other/a.ts", "other/node_modules/i.js", "other/gen/g.ts");
    const cwd = join(roots.at(-1) ?? "", "cwd");
    const gen = join(roots.at(-1) ?? "", "other", "gen");
    for (const exclude of ["**/gen/**", "gen", "g.*", "../other/gen/**", "../other/gen", "../*/gen/", "../cwd/../other/gen", gen, join(gen, "**")]) {
      expect(await load(["../other"], [exclude], cwd)).toEqual(["../other/a.ts"]);
      expect(await load(["../other/a.ts", "../other/gen/g.ts"], [exclude], cwd)).toEqual(["../other/a.ts"]);
    }
    // relative to the working directory, not to the directory being loaded
    for (const exclude of ["gen/**", "other/gen", "./gen/g.ts"]) expect(await load(["../other"], [exclude], cwd)).toEqual(["../other/a.ts", "../other/gen/g.ts"]);
  });

  it("applies excludes inside the working directory when loading a directory above it", async () => {
    const load = await tree("[cwd]/gen/g.ts", "[cwd]/x.ts", "other/gen/g.ts");
    const root = roots.at(-1) ?? "";
    const cwd = join(root, "[cwd]");
    const other = "../other/gen/g.ts";
    for (const exclude of ["gen/**", "./gen", "./**/gen", join(cwd, "gen")]) expect(await load([".."], [exclude], cwd)).toEqual(["x.ts", other]);
    for (const exclude of ["gen", "../*/gen"]) expect(await load([".."], [exclude], cwd)).toEqual(["x.ts"]);
    expect(await load([".."], [cwd], cwd)).toEqual([other]);
  });

  it("applies excludes to files named directly, and reports them as unmatched", async () => {
    const load = await tree("src/a.ts", "src/b.ts");
    for (const exclude of ["src/a.ts", "a.ts", "src/a.*", "**/a.ts"]) {
      expect(await load(["src/a.ts", "src/b.ts"], [exclude])).toEqual(["src/b.ts"]);
      expect(await load(["src", "src/a.ts"], [exclude])).toEqual(["src/b.ts"]);
    }
    // a bare name covers every directory on the way to the file, inside the working directory or out
    const beside = join(roots.at(-1) ?? "", "other");
    for (const pattern of ["../src", "../src/a.ts"]) await expect(load([pattern], ["src"], beside)).rejects.toThrow(/no files match/);
    await expect(load(["src/a.ts"], ["src"])).rejects.toThrow(/no files match src\/a\.ts/);
    const summary = await new HandleStore().loadFiles(["src/a.ts", "src/b.ts"], { cwd: roots.at(-1) ?? "", maxBytes: 1e6, maxFiles: 100, exclude: ["a.ts"] });
    expect(summary.unmatched).toEqual(["src/a.ts"]);
  });
});
