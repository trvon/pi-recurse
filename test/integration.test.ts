import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecurseConfigFile } from "../src/config.js";
import piRecurse from "../src/index.js";

// The real SDK, codemode and extension, with scripted models. No network and no user settings.
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  vi.unstubAllEnvs();
});

async function start(main: FauxResponseStep[], advisor: string[], config: RecurseConfigFile = {}, model = "small", tools?: string[]) {
  const root = await mkdtemp(join(tmpdir(), "pi-recurse-sdk-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
  await mkdir(agentDir);
  await mkdir(join(cwd, "src"), { recursive: true });
  for (const name of ["a", "b", "c"]) await writeFile(join(cwd, "src", `${name}.ts`), `const ${name} = 1;\n`);
  await writeFile(join(agentDir, "pi-recurse.json"), JSON.stringify({ worker: "local/small", advisor: "cloud/strong", ...config }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

  const local = fauxProvider({ provider: "local", api: "faux-local", models: [{ id: "small" }] });
  const cloud = fauxProvider({ provider: "cloud", api: "faux-cloud", models: [{ id: "strong" }] });
  local.setResponses(main);
  const reviews: string[] = [];
  cloud.setResponses(advisor.map((text) => (context) => {
    reviews.push(JSON.stringify(context.messages));
    return fauxAssistantMessage(text);
  }));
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
    model: model === "small" ? local.getModel() : cloud.getModel(),
    ...(tools ? { tools } : {}),
  });
  cleanup.push(() => session.dispose());
  const notices: string[] = [];
  // SAFETY: the extension only uses notify.
  await session.bindExtensions({ uiContext: { notify: (text: string) => notices.push(text) } as never });
  const reminders = () => session.messages.flatMap((m) => (m.role === "custom" && m.customType === "pi-recurse-review" ? [String(m.content)] : []));
  return { session, local, cloud, reviews, reminders, notices };
}

const script = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
const WORK = script('const h = await tools.rlm_load({ paths: ["src"] }); await tools.rlm_peek({ list_files: true }); return (await tools.rlm_peek({ pattern: "const", files_only: true })).files;');
const ADVISE = script('return await tools.rlm_advise({ task: "t", work: "w", evidence: [{ file: "a.ts" }] });');
const say = (text: string) => fauxAssistantMessage(text);

describe("automatic review in a real session", () => {
  it("sends unreviewed work back once, then accepts the approved answer", async () => {
    const s = await start([WORK, say("draft"), ADVISE, say("final")], ["VERDICT: approve"]);
    await s.session.prompt("question");
    expect(s.reminders()).toEqual([expect.stringMatching(/tools\.rlm_advise[\s\S]*verdict is not "approve"/)]);
    expect(s.session.messages.flatMap((m) => (m.role === "custom" && m.customType === "pi-recurse-review" ? [m.display] : []))).toEqual([false]);
    expect(s.reviews).toHaveLength(1);
    expect(s.reviews[0]).toContain("const a = 1;");
    expect(s.session.getLastAssistantText()).toBe("final");
    expect(s.local.getPendingResponseCount()).toBe(0);
    expect(s.notices).toEqual([]);
  });

  it("does not interrupt a model that asked for the review itself", async () => {
    let seen = "";
    const s = await start([(context) => { seen = JSON.stringify(context); return WORK; }, ADVISE, say("final")], ["VERDICT: approve"]);
    await s.session.prompt("question");
    expect(s.reminders()).toEqual([]);
    // the guideline reaches the model before it starts
    expect(seen).toContain("tools.rlm_advise({ task, work, evidence })");
  });

  it("keeps asking after multiple rejections until approved", async () => {
    const s = await start(
      [WORK, ADVISE, say("first draft"), ADVISE, say("second draft"), ADVISE, say("fixed")],
      ["VERDICT: revise\nwrong 1", "VERDICT: revise\nwrong 2", "VERDICT: approve"],
    );
    await s.session.prompt("question");
    expect(s.reminders()).toHaveLength(2);
    expect(s.reminders().every((r) => r.includes("did not approve"))).toBe(true);
    expect(s.session.getLastAssistantText()).toBe("fixed");
    expect(s.notices).toEqual([]);
  });

  it("ends even if the model ignores every reminder, and starts afresh on the next prompt", async () => {
    const s = await start([WORK, say("one"), say("two"), WORK, say("three"), say("four")], []);
    await s.session.prompt("question");
    expect(s.session.getLastAssistantText()).toBe("two");
    expect(s.reminders()).toHaveLength(1);
    expect(s.notices).toEqual([expect.stringContaining("no review was made")]);
    await s.session.prompt("again");
    expect(s.reminders()).toHaveLength(2);
    expect(s.local.getPendingResponseCount()).toBe(0);
  });

  it("waits for background jobs before asking for a review, and reminds about each only once", async () => {
    const background = script('await tools.rlm_load({ paths: ["src"] }); for (let i = 0; i < 3; i++) await tools.rlm_peek({ list_files: true }); return (await tools.llm_query({ prompt: "q", text: "t", model: "cloud/strong", background: true })).job;');
    const s = await start([background, say("one"), say("two"), say("three")], ["worker answer"]);
    await s.session.prompt("question");
    const order = s.session.messages.flatMap((m) => (m.role === "custom" ? [m.customType] : []));
    expect(order).toEqual(["pi-recurse-jobs", "pi-recurse-review"]);
    expect(s.session.getLastAssistantText()).toBe("three");
    expect(s.notices).toEqual([expect.stringContaining("no review was made")]);
  });

  it("says nothing about tools that an allowlist leaves out", async () => {
    let seen = "";
    const read = fauxAssistantMessage(["a", "b", "c"].map((n) => fauxToolCall("read", { path: `src/${n}.ts` })), { stopReason: "toolUse" });
    const s = await start([(context) => { seen = JSON.stringify(context); return read; }, say("final")], [], {}, "small", ["read", "codemode"]);
    await s.session.prompt("question");
    expect(seen).not.toMatch(/rlm_(load|advise)/);
    expect(s.reminders()).toEqual([]);
    expect(s.notices).toEqual([]);
    expect(s.session.getLastAssistantText()).toBe("final");
  });

  it("tells the user when the review budget is used up, and stops asking the model", async () => {
    const s = await start([WORK, ADVISE, say("first"), WORK, say("second")], ["VERDICT: approve"], { advisorMaxCalls: 1 });
    await s.session.prompt("question");
    expect(s.notices).toEqual([]);
    await s.session.prompt("again");
    expect(s.session.getLastAssistantText()).toBe("second");
    expect(s.reminders()).toEqual([]);
    expect(s.notices).toEqual([expect.stringMatching(/no review was made \(advisorMaxCalls is used up\)/)]);
  });

  it("tells the user when the advisor fails or never approves", async () => {
    const failed = await start([WORK, ADVISE, say("answer")], ["  "]);
    await failed.session.prompt("question");
    expect(failed.reminders()).toEqual([]);
    expect(failed.notices).toEqual([expect.stringContaining("the review failed")]);
    const rejected = await start([WORK, ADVISE, say("a"), ADVISE, say("b"), say("c")], ["VERDICT: revise\nx", "VERDICT: revise\ny"]);
    await rejected.session.prompt("question");
    expect(rejected.notices).toEqual([expect.stringContaining("asked for changes")]);
  });

  it("stays quiet for short answers, without steering, without an advisor, and on the advisor's own model", async () => {
    const short = await start([say("hi")], []);
    await short.session.prompt("hello");
    expect(short.reminders()).toEqual([]);
    for (const config of [{ steer: false }, { advisor: null }]) {
      let seen = "";
      const s = await start([(context) => { seen = JSON.stringify(context); return WORK; }, say("done")], [], config);
      await s.session.prompt("question");
      expect(s.reminders()).toEqual([]);
      expect(seen).not.toContain("rlm_advise({");
    }
    const strong = await start([], [], {}, "strong");
    strong.cloud.setResponses([WORK, say("done")]);
    await strong.session.prompt("question");
    expect(strong.reminders()).toEqual([]);
  });
});

describe("scripts in a real session", () => {
  it("get values, not summary text, from every tool", async () => {
    const s = await start([
      script(`
        const h = await tools.rlm_load({ paths: ["src"] });
        const list = await tools.rlm_peek({ handle: h.handle, list_files: true });
        const { matches } = await tools.rlm_peek({ pattern: "const b" });
        const at = { file: matches[0].file, lines: { start: matches[0].line, count: 1 } };
        const { text } = await tools.rlm_peek(at);
        const one = await tools.llm_query({ prompt: "q", ...at });
        const { results } = await tools.llm_query_batched({ queries: list.files.map((f) => ({ prompt: "q", file: f.path })) });
        const { handles } = await tools.rlm_handles({});
        return [list.files.length, text, one.text, results.map((r) => r.text).join(), handles[0].files].join("|");`),
      ...Array.from({ length: 4 }, () => say("ok")),
      say("done"),
    ], [], { advisor: null });
    await s.session.prompt("question");
    expect(JSON.stringify(s.session.messages)).toContain("3|const b = 1;|ok|ok,ok,ok|3");
  });
});

describe("job reminder in a real session", () => {
  it("is given once, even to a model that ignores it", async () => {
    const s = await start([
      script('return (await tools.llm_query({ prompt: "q", text: "t", model: "cloud/strong", background: true })).job;'),
      say("one"),
      say("two"),
    ], ["worker answer"], { advisor: null });
    await s.session.prompt("question");
    expect(s.session.messages.flatMap((m) => (m.role === "custom" ? [m.customType] : []))).toEqual(["pi-recurse-jobs"]);
    expect(s.session.getLastAssistantText()).toBe("two");
  });
});

describe("rlm_query in a real session", () => {
  it("runs a child on an extension's provider, with its own slice as the default handle", async () => {
    const s = await start([
      script('await tools.rlm_load({ text: "parent" }); return await tools.rlm_query({ task: "read it", text: "only the slice" });'),
      script("return (await tools.rlm_peek({ lines: { start: 1, count: 1 } })).text;"),
      (context) => say(`child saw ${JSON.stringify(context.messages).includes("only the slice")}`),
      say("done"),
    ], [], { advisor: null });
    await s.session.prompt("question");
    const results = JSON.stringify(s.session.messages.filter((m) => m.role === "toolResult"));
    expect(results).toContain("child saw true");
    expect(s.session.getLastAssistantText()).toBe("done");
  });
});
