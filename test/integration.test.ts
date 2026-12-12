import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import piRecurse from "../src/index.js";

// The real SDK, codemode and extension, with scripted models. No network and no user settings.
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  vi.unstubAllEnvs();
});

async function start(main: FauxResponseStep[], remote: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "pi-recurse-sdk-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
  await mkdir(agentDir);
  await mkdir(join(cwd, "src"), { recursive: true });
  for (const name of ["a", "b", "c"]) await writeFile(join(cwd, "src", `${name}.ts`), `const ${name} = 1;\n`);
  await writeFile(join(agentDir, "pi-recurse.json"), JSON.stringify({ worker: "local/small" }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

  const local = fauxProvider({ provider: "local", api: "faux-local", models: [{ id: "small" }] });
  const cloud = fauxProvider({ provider: "cloud", api: "faux-cloud", models: [{ id: "strong" }] });
  local.setResponses(main);
  cloud.setResponses(remote.map((text) => fauxAssistantMessage(text)));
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
  await session.bindExtensions({});
  return { session };
}

const script = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage(text);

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
    ]);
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
    ], ["worker answer"]);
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
    ]);
    await s.session.prompt("question");
    const results = JSON.stringify(s.session.messages.filter((m) => m.role === "toolResult"));
    expect(results).toContain("child saw true");
    expect(s.session.getLastAssistantText()).toBe("done");
  });
});
