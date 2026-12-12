import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, matchesGlob, parse, relative, resolve, sep } from "node:path";

export interface LoadedFile {
  path: string;
  /** Character offsets of the file's content (after its header) in the handle text. */
  start: number;
  end: number;
  lines: number;
}

export interface Handle {
  id: string;
  label: string;
  text: string;
  files: LoadedFile[];
  bytes: number;
  lines: number;
}

export interface HandleSummary {
  handle: string;
  label: string;
  chars: number;
  bytes: number;
  lines: number;
  files: number;
  /** Binary files that were left out. */
  skipped: string[];
  /** Patterns that matched no file. */
  unmatched: string[];
}

export interface LoadOptions {
  cwd: string;
  maxBytes: number;
  maxFiles: number;
  exclude?: string[];
}

export interface GrepMatch {
  file: string | undefined;
  line: number;
  text: string;
  before: string[];
  after: string[];
}

/** Directories skipped below the one a pattern starts from, so naming one of these directly still loads it. */
const SKIPPED_DIRECTORY = /^(node_modules|\.git|dist|build|build[-_].*|\.venv|__pycache__)$/;

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

/** Split an absolute pattern into the existing directory it starts from and the glob below that. */
async function splitPattern(abs: string): Promise<{ base: string; rest: string }> {
  if (await isDirectory(abs)) return { base: abs, rest: "**/*" };
  let base = parse(abs).root;
  const segments = abs.slice(base.length).split(sep);
  while (segments.length > 1 && (await isDirectory(join(base, segments[0] ?? "")))) base = join(base, segments.shift() ?? "");
  return { base, rest: segments.join("/") };
}

const outside = (path: string) => isAbsolute(path) || path.split(sep)[0] === "..";

/**
 * A test for absolute paths at or below `base` against exclude patterns, which are relative to
 * `cwd` even when `base` is outside it. Directories are excluded as a whole.
 */
function excluder(cwd: string, base: string, patterns: string[]): (absolute: string, directory: boolean) => boolean {
  // Globs do not let "**" cross names with a leading dot. An exclude should, so hide those dots.
  const hide = (path: string) => path.split(sep).join("/").replace(/(^|[/{,])\.(?=[^/.])/g, "$1\uE000");
  // "**" does not cross ".." either, so any-depth patterns see paths from the nearest directory holding both.
  let shared = cwd;
  let up = "";
  while (outside(relative(shared, base)) && dirname(shared) !== shared) {
    shared = dirname(shared);
    up += "../";
  }
  const anyDepth: string[] = [];
  const fromCwd: string[] = [];
  for (const pattern of patterns) {
    let glob = pattern.split(sep).join("/");
    while (glob.endsWith("/")) glob = glob.slice(0, -1);
    if (isAbsolute(pattern)) fromCwd.push(hide(relative(cwd, pattern) || "**"));
    else if (glob.startsWith("**/")) anyDepth.push(hide(glob));
    // like .gitignore, a bare name or extension applies at any depth
    else if (!glob.includes("/") && glob !== "..") anyDepth.push(hide(`**/${glob}`));
    else fromCwd.push(hide(glob.replace(/^(\.\/)+/, "")), hide(relative(cwd, resolve(cwd, glob)) || "**"));
  }
  return (absolute, directory) => {
    const covers = (path: string) => (glob: string) =>
      matchesGlob(path, glob) || matchesGlob(path, `${glob}/**`) || (directory && glob.endsWith("/**") && matchesGlob(path, glob.slice(0, -3)));
    const path = hide(relative(shared, absolute));
    // a path inside cwd can be reached from above, so try both ways of writing it
    return anyDepth.some(covers(path)) || fromCwd.some(covers(up + path)) || (up !== "" && fromCwd.some(covers(hide(relative(cwd, absolute)))));
  };
}

/**
 * Files below `base` that match the glob `rest`, as absolute paths. This walks the tree itself:
 * the excludes of Node's glob stop working when the root has glob characters or the pattern is absolute.
 */
async function* walk(base: string, rest: string, excluded: (absolute: string, directory: boolean) => boolean): AsyncGenerator<string> {
  const depth = rest.includes("**") ? Number.POSITIVE_INFINITY : rest.split("/").length;
  const wantsDots = /(^|[/{,])\./.test(rest);
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await readdir(join(base, dir), { withFileTypes: true }).catch(() => [])) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      const absolute = join(base, path);
      if (entry.isDirectory()) {
        const hidden = entry.name.startsWith(".") && !wantsDots;
        if (!hidden && path.split("/").length < depth && !SKIPPED_DIRECTORY.test(entry.name) && !excluded(absolute, true)) pending.push(path);
      } else if (matchesGlob(path, rest) && !excluded(absolute, false) && (entry.isFile() || (await stat(absolute).catch(() => undefined))?.isFile())) {
        yield absolute;
      }
    }
  }
}

/** Lines [start, start+count) of a text, 1-based. */
export function lineSlice(text: string, start: number, count: number): string {
  if (count <= 0) return "";
  let from = 0;
  for (let line = 1; line < Math.max(1, start); line++) {
    const next = text.indexOf("\n", from);
    if (next < 0) return "";
    from = next + 1;
  }
  let end = from;
  for (let line = 0; line < count; line++) {
    const next = text.indexOf("\n", end);
    if (next < 0) return text.slice(from);
    if (line === count - 1) return text.slice(from, next);
    end = next + 1;
  }
  return "";
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export class HandleStore {
  private readonly owned = new Set<string>();
  private readonly slices = new Set<string>();
  private disposed = false;

  constructor(
    private readonly handles = new Map<string, Handle>(),
    /** Internal handles are hidden from root listings and default resolution. */
    private readonly internal = new Set<string>(),
    private readonly visible?: Set<string>,
    private readonly assigned?: string,
  ) {}

  /** Borrow selected handles without copying text. Borrowed handles cannot be dropped. */
  scope(ids: string[]): HandleStore {
    if (this.disposed) throw new Error("handle scope is disposed");
    // Snapshot references, not text: parent drops cannot invalidate an active child's input.
    const borrowed = new Map(ids.map((id) => [id, this.get(id)]));
    return new HandleStore(borrowed, new Set(), new Set(ids), ids[0]);
  }

  /** Drop only this view's allocations; late initialization cannot resurrect a disposed view. */
  dispose(): void {
    this.disposed = true;
    this.handles.clear();
    this.internal.clear();
    this.owned.clear();
    this.slices.clear();
    this.visible?.clear();
  }

  private has(id: string): boolean {
    return !this.disposed && this.handles.has(id) && (!this.visible || this.visible.has(id));
  }

  private retain(h: Handle, internal: boolean): void {
    if (this.disposed) throw new Error("handle scope is disposed");
    this.handles.set(h.id, h);
    this.owned.add(h.id);
    this.visible?.add(h.id);
    if (internal || this.visible) this.internal.add(h.id);
  }

  /**
   * Resolve a handle reference from a model or script: an id, a result object carrying `handle`,
   * or text that contains exactly one known id (as when a result rewriter turned the structured
   * result into text). With no reference, the most recently loaded handle.
   */
  resolve(ref?: unknown): string {
    const id = this.tryResolve(ref);
    if (id) return id;
    if (ref === undefined || ref === null || ref === "") throw new Error("no handle loaded: call rlm_load first");
    throw new Error(`unknown handle ${JSON.stringify(ref).slice(0, 80)} (handles live for this pi process; load again)`);
  }

  /** Like resolve(), but undefined instead of an error when nothing matches. */
  tryResolve(ref?: unknown): string | undefined {
    if (ref && typeof ref === "object" && typeof (ref as { handle?: unknown }).handle === "string") ref = (ref as { handle: string }).handle;
    if (ref === undefined || ref === null || ref === "") return this.latest();
    if (typeof ref !== "string") return undefined;
    if (this.has(ref)) return ref;
    const found = [...new Set(ref.match(/\b[0-9a-f]{8}\b/g) ?? [])].filter((id) => this.has(id));
    return found.length === 1 ? found[0] : undefined;
  }

  /** Most recently loaded handle that the user (not pi-recurse itself) created. */
  latest(): string | undefined {
    let last: string | undefined;
    for (const id of this.handles.keys()) {
      if (this.has(id) && (this.visible ? this.owned.has(id) && !this.slices.has(id) : !this.internal.has(id))) last = id;
    }
    return last ?? (this.assigned && this.has(this.assigned) ? this.assigned : undefined);
  }

  get(id: string): Handle {
    const h = this.has(id) ? this.handles.get(id) : undefined;
    if (!h) throw new Error(`unknown handle "${id}" (handles live for this pi process; load again)`);
    return h;
  }

  list(): HandleSummary[] {
    return [...this.handles.values()].filter((h) => this.has(h.id) && (this.visible ? !this.slices.has(h.id) : !this.internal.has(h.id))).map((h) => this.summary(h, []));
  }

  drop(id: string): boolean {
    if (!this.has(id) || (this.visible && !this.owned.has(id))) return false;
    this.internal.delete(id);
    this.slices.delete(id);
    this.owned.delete(id);
    this.visible?.delete(id);
    return this.handles.delete(id);
  }

  loadText(text: string, label = "text", options: { internal?: boolean } = {}): HandleSummary {
    const h: Handle = {
      id: randomUUID().slice(0, 8),
      label,
      text,
      files: [],
      bytes: Buffer.byteLength(text),
      lines: countLines(text),
    };
    this.retain(h, options.internal ?? false);
    if (options.internal) this.slices.add(h.id);
    return this.summary(h, []);
  }

  /** Load files matching `patterns` (paths or globs, relative to cwd) into one handle. */
  async loadFiles(patterns: string[], options: LoadOptions): Promise<HandleSummary> {
    const unmatched: string[] = [];
    const paths = new Set<string>();
    for (const pattern of patterns) {
      const abs = isAbsolute(pattern) ? pattern : resolve(options.cwd, pattern);
      const st = await stat(abs).catch(() => undefined);
      if (st?.isFile()) {
        if (excluder(options.cwd, abs, options.exclude ?? [])(abs, false)) unmatched.push(pattern);
        else paths.add(abs);
        continue;
      }
      const { base, rest } = await splitPattern(abs);
      let found = false;
      for await (const path of walk(base, rest, excluder(options.cwd, base, options.exclude ?? []))) {
        found = true;
        paths.add(path);
        if (paths.size > options.maxFiles) break;
      }
      if (!found) unmatched.push(pattern);
    }

    if (paths.size === 0) throw new Error(`no files match ${patterns.join(", ")} in ${options.cwd}`);
    const sorted = [...paths].sort();
    if (sorted.length > options.maxFiles) {
      throw new Error(`${sorted.length}+ files match; the limit is ${options.maxFiles}. Narrow the pattern.`);
    }

    const parts: string[] = [];
    const files: LoadedFile[] = [];
    const skipped: string[] = [];
    let offset = 0;
    let bytes = 0;
    for (const abs of sorted) {
      const st = await stat(abs).catch(() => undefined);
      if (!st?.isFile()) continue;
      const rel = relative(options.cwd, abs) || abs;
      if (bytes + st.size > options.maxBytes) {
        throw new Error(`input exceeds ${options.maxBytes} bytes at ${rel}. Narrow the pattern or raise maxLoadBytes in pi-recurse.json.`);
      }
      const buf = await readFile(abs);
      if (isBinary(buf)) {
        skipped.push(rel);
        continue;
      }
      const content = buf.toString("utf8");
      const header = `=== FILE: ${rel} ===\n`;
      const start = offset + header.length;
      parts.push(header, content, "\n");
      files.push({ path: rel, start, end: start + content.length, lines: countLines(content) });
      offset = start + content.length + 1;
      bytes += buf.length;
    }

    const text = parts.join("");
    const h: Handle = {
      id: randomUUID().slice(0, 8),
      label: patterns.join(", "),
      text,
      files,
      bytes,
      lines: countLines(text),
    };
    this.retain(h, false);
    return this.summary(h, skipped, unmatched);
  }

  /** Text of one loaded file, by exact or suffix path match. */
  fileText(id: string, path: string): { path: string; text: string } {
    const h = this.get(id);
    const exact = h.files.find((x) => x.path === path);
    const candidates = exact ? [exact] : h.files.filter((x) => x.path.endsWith(`/${path}`) || x.path.endsWith(`\\${path}`));
    if (candidates.length > 1) throw new Error(`ambiguous file "${path}" in handle ${id}; use an exact path`);
    const f = candidates[0];
    if (!f) throw new Error(`no file "${path}" in handle ${id}`);
    return { path: f.path, text: h.text.slice(f.start, f.end) };
  }

  /** Lines [start, start+count) of the handle text, 1-based. */
  lineRange(id: string, start: number, count: number): string {
    return lineSlice(this.get(id).text, start, count);
  }

  charRange(id: string, start: number, end: number): string {
    return this.get(id).text.slice(Math.max(0, start), Math.max(0, end));
  }

  /** File that contains a character offset, if the handle was loaded from files. */
  fileAt(id: string, offset: number): LoadedFile | undefined {
    return this.get(id).files.find((f) => offset >= f.start && offset <= f.end);
  }

  grep(id: string, pattern: string, options: { flags?: string; context?: number; maxMatches?: number } = {}): GrepMatch[] {
    const h = this.get(id);
    const flags = (options.flags ?? "").replace(/[gy]/g, "");
    const re = new RegExp(pattern, flags);
    const context = Math.max(0, options.context ?? 0);
    const max = Math.max(1, options.maxMatches ?? 50);
    const out: GrepMatch[] = [];
    const lines = h.text.split("\n");
    let offset = 0;
    let fileIdx = 0;
    let fileLine = 0;
    for (let i = 0; i < lines.length && out.length < max; i++) {
      const line = lines[i] ?? "";
      while (fileIdx < h.files.length && offset > (h.files[fileIdx]?.end ?? 0)) {
        fileIdx++;
        fileLine = 0;
      }
      const file = h.files[fileIdx];
      const inFile = file && offset >= file.start && offset <= file.end;
      if (inFile) fileLine++;
      // In a handle made from files, lines outside every file are the separators this store added.
      if ((inFile || h.files.length === 0) && re.test(line)) {
        // Context stops at the edges of the file the match is in.
        const first = inFile ? i - (fileLine - 1) : 0;
        const end = inFile ? first + Math.max(1, file.lines) : lines.length;
        out.push({
          file: inFile ? file.path : undefined,
          line: inFile ? fileLine : i + 1,
          text: line,
          before: lines.slice(Math.max(first, i - context), i),
          after: lines.slice(i + 1, Math.min(end, i + 1 + context)),
        });
      }
      offset += line.length + 1;
    }
    return out;
  }

  /** Matching paths only: stop at each file's first hit instead of allocating every match. */
  matchingFiles(id: string, pattern: string, flags = ""): string[] {
    const h = this.get(id);
    const re = new RegExp(pattern, flags.replace(/[gy]/g, ""));
    const paths: string[] = [];
    for (const file of h.files) {
      let start = file.start;
      while (start <= file.end) {
        const newline = h.text.indexOf("\n", start);
        const end = newline < 0 ? file.end : Math.min(newline, file.end);
        const line = h.text.slice(start, end);
        if (re.test(line)) {
          paths.push(file.path);
          break;
        }
        start = end + 1;
      }
    }
    return paths;
  }

  private summary(h: Handle, skipped: string[], unmatched: string[] = []): HandleSummary {
    return { handle: h.id, label: h.label, chars: h.text.length, bytes: h.bytes, lines: h.lines, files: h.files.length, skipped, unmatched };
  }
}
