// Kerf's slash commands and @-mentions for Claude Code (src/ai/mcpExtras.ts: MCP prompts and resources), served by
// the desktop app and its bridge (desktop/mcp.ts, desktop/bridge.ts), and Kerf in the Claude desktop app
// (desktop/claudeApp.ts). No test here touches the network or the person's own files.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRpc, initializeResult, pipePath, startMcp, type McpBackend, type RunningMcp } from "../desktop/mcp";
import { runBridge, saveList, TOOLS_CACHE } from "../desktop/bridge";
import { addToApp, appFolders, appState, removeFromApp, APP_CONFIG, BEFORE_KERF } from "../desktop/claudeApp";
import { PROMPTS, RESOURCES, getPrompt, readResource } from "../src/ai/mcpExtras";
import { answerMcp, clientTitle } from "../src/ai/claudeCode";
import { endOutsideNow, useOutside } from "../src/ai/outside";
import { useDesign } from "../src/core/engine";
import { useProject } from "../src/app/project";
import { useView } from "../src/app/view";
import { resetPlan, updatePlanFromClaude } from "../src/ai/plan";
import { evaluate } from "../src/lang/evaluator";
import type { CheckReport } from "../src/core/checks";

const TOKEN = "k".repeat(43);
let dirs: string[] = [];
let servers: RunningMcp[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const SOURCE = 'design "Bracket"\nparam w = 60\npart plate { body box(w, 40, 4) material: "PETG" }\n';
const report = (fails: { title: string; detail: string }[], warn = 0) =>
  ({
    items: fails.map((f, i) => ({ id: `c${i}`, category: "fit", status: "fail", basis: "geometry", ...f })),
    counts: { pass: 3, fail: fails.length, warn, pending: 0, info: 0 },
    ms: 1,
  }) as unknown as CheckReport;

describe("Kerf's slash commands and @-mentions", () => {
  beforeEach(() => {
    useProject.setState({ current: { id: "extras-p", name: "Bracket project" } as never });
    useDesign.setState({ source: SOURCE, model: evaluate(SOURCE), report: report([{ title: "post only rests on plate", detail: "nothing holds it" }], 1) });
    useView.setState({ selected: [] });
    resetPlan();
  });
  afterEach(() => {
    endOutsideNow();
    useProject.setState({ current: null });
  });

  it("starts Kerf's jobs in a line, with what Kerf knows now", () => {
    expect(PROMPTS.map((p) => p.name)).toEqual(["build", "fix_checks", "review", "continue_plan"]);
    const text = (name: string, args?: object) => getPrompt({ name, arguments: args }).messages[0].content.text;
    const build = text("build", { brief: "a wall bracket for a 30 mm tube" });
    expect(build).toMatch(/^Build this in Kerf: a wall bracket for a 30 mm tube/);
    expect(build).toContain("kerf_instructions");
    expect(build).toContain("build_subassemblies");
    expect(text("build")).toContain("First ask me what to build");
    // the failing checks come with the command, so the work starts from them
    const fix = text("fix_checks");
    expect(fix).toContain("(“Bracket”)");
    expect(fix).toContain("1 check fails now:\n- post only rests on plate: nothing holds it");
    useDesign.setState({ report: report([], 2) });
    expect(text("fix_checks")).toContain("nothing failing right now, with 2 warnings");
    expect(text("review", { focus: "printing" })).toContain("looking hardest at printing");
    expect(text("review")).toContain("Don't change the design until I say");
    expect(text("continue_plan")).toContain("There is no plan");
    updatePlanFromClaude({ goal: "A wider bracket", steps: [{ id: "s1", title: "Widen the plate", status: "doing" }] });
    expect(text("continue_plan")).toContain("- s1 [doing] Widen the plate");
    expect(() => getPrompt({ name: "nope" })).toThrow(/no prompt nope/);
  });

  it("gives what is open in Kerf to mention: the design, its checks, parts list, brief, the plan and the selection", () => {
    expect(RESOURCES.map((r) => r.uri)).toEqual(["kerf://design", "kerf://checks", "kerf://parts", "kerf://brief", "kerf://plan", "kerf://selection"]);
    const read = (uri: string) => readResource({ uri }).contents[0].text;
    expect(read("kerf://design")).toBe(SOURCE);
    expect(read("kerf://checks")).toContain("post only rests on plate");
    expect(read("kerf://parts")).toMatch(/Parts list of “Bracket”: 1 line\n- 1 × plate \(Make\)/);
    expect(read("kerf://brief")).toBeTruthy();
    expect(read("kerf://plan")).toBe("There is no plan in Kerf's plan panel.");
    expect(read("kerf://selection")).toContain("Nothing is selected");
    useView.setState({ selected: ["plate"] });
    expect(read("kerf://selection")).toBe("Selected: plate.");
    expect(readResource({ uri: "kerf://design" }).contents[0]).toMatchObject({ uri: "kerf://design", mimeType: "text/plain" });
    expect(() => readResource({ uri: "kerf://nope" })).toThrow(/no resource/);
  });

  it("answers each MCP method in the page, naming the program that asked", async () => {
    const signal = new AbortController().signal;
    expect(await answerMcp("prompts/list", {}, signal)).toEqual({ prompts: PROMPTS });
    expect(await answerMcp("resources/templates/list", {}, signal)).toEqual({ resourceTemplates: [] });
    expect(((await answerMcp("resources/read", { uri: "kerf://design" }, signal)) as { contents: { text: string }[] }).contents[0].text).toBe(SOURCE);
    await expect(answerMcp("sampling/createMessage", {}, signal)).rejects.toThrow(/no method/);
    expect(clientTitle("claude-code 2.1.40")).toBe("Claude Code");
    expect(clientTitle("claude-ai 0.14.10")).toBe("Claude Desktop");
    expect(clientTitle("A program")).toBe("Claude Code");
    expect(clientTitle("")).toBe("Claude Code");
    expect(clientTitle("cursor 1.2")).toBe("Cursor");
    await answerMcp("tools/call", { name: "get_design", arguments: {} }, signal, "claude-ai 0.14.10");
    expect(useOutside.getState().client).toBe("Claude Desktop");
  });
});

describe("Kerf's server and bridge with prompts and resources", () => {
  const dataDir = () => {
    const d = tmp("kerf-extras-");
    writeFileSync(join(d, "desktop-settings.json"), JSON.stringify({ claudeCode: { enabled: true, port: 0, token: TOKEN } }));
    return d;
  };
  const bridge = (dir: string) => {
    const input = new PassThrough();
    const waiting = new Map<unknown, (m: Record<string, any>) => void>();
    void runBridge({ dataDir: dir, input, write: (line) => waiting.get(JSON.parse(line).id)?.(JSON.parse(line)), version: "9.9.9", launch: () => {}, launchWaitMs: 300, pollMs: 50 });
    let id = 0;
    return {
      ask: (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, any>>((resolve) => {
          const i = ++id;
          waiting.set(i, resolve);
          input.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
        }),
      end: () => input.end(),
    };
  };

  it("says it has prompts and resources, and passes them and the client's name to the page", async () => {
    expect(initializeResult({ id: 1, params: {} }, "", "1").result.capabilities).toEqual({ tools: { listChanged: false }, prompts: { listChanged: false }, resources: { listChanged: false } });
    const asked: [string, string][] = [];
    const backend: McpBackend = { request: async (method, _p, _s, client) => (asked.push([method, client]), { ok: method }), instructions: "", version: "1" };
    const signal = new AbortController().signal;
    for (const method of ["prompts/list", "prompts/get", "resources/list", "resources/read", "resources/templates/list"]) {
      expect(await handleRpc({ jsonrpc: "2.0", id: 1, method }, backend, signal, new Map(), "claude-ai 0.14")).toMatchObject({ result: { ok: method } });
    }
    expect(asked.every(([, c]) => c === "claude-ai 0.14")).toBe(true);
    expect(await handleRpc({ jsonrpc: "2.0", id: 2, method: "completion/complete" }, backend, signal, new Map())).toMatchObject({ error: { code: -32601 } });
  });

  it("offers the prompts and resources Kerf kept while Kerf is closed, and none it never kept, without opening Kerf", async () => {
    const dir = dataDir();
    const cc = bridge(dir);
    expect((await cc.ask("prompts/list")).result).toEqual({ prompts: [] });
    expect((await cc.ask("resources/list")).result).toEqual({ resources: [] });
    saveList(dir, "tools", [{ name: "get_design" }], "9.9.9");
    saveList(dir, "prompts", [{ name: "build" }], "9.9.9");
    saveList(dir, "resources", [{ uri: "kerf://design" }], "9.9.9");
    // each list kept beside the others
    expect(JSON.parse(readFileSync(join(dir, TOOLS_CACHE), "utf8"))).toMatchObject({ version: "9.9.9", tools: [{ name: "get_design" }], prompts: [{ name: "build" }] });
    expect((await cc.ask("prompts/list")).result.prompts).toEqual([{ name: "build" }]);
    expect((await cc.ask("resources/list")).result.resources).toEqual([{ uri: "kerf://design" }]);
    expect((await cc.ask("tools/list")).result.tools).toEqual([{ name: "get_design" }]);
    cc.end();
  });

  it("passes a slash command to the running Kerf with who asked", async () => {
    const dir = dataDir();
    const seen: string[] = [];
    const s = await startMcp({
      port: 0,
      token: TOKEN,
      pipe: pipePath(dir),
      backend: { request: async (method, _p, _s, client) => (seen.push(`${method} ${client}`), { messages: [] }), instructions: "", version: "9.9.9" },
    });
    servers.push(s);
    writeFileSync(join(dir, "desktop-settings.json"), JSON.stringify({ claudeCode: { enabled: true, port: s.port, token: TOKEN } }));
    const cc = bridge(dir);
    await cc.ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-ai", version: "0.14.10" } });
    expect((await cc.ask("prompts/get", { name: "review" })).result).toEqual({ messages: [] });
    expect(seen).toEqual(["prompts/get claude-ai 0.14.10"]);
    cc.end();
  });
});

describe("Kerf in the Claude desktop app", () => {
  const spec = {
    command: "C:\\Kerf\\Kerf.exe",
    args: ["C:\\Kerf\\resources\\app.asar.unpacked\\mcp-bridge.cjs", "--kerf-data", "C:\\Users\\me\\AppData\\Roaming\\Kerf"],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const windows = () => {
    const home = tmp("kerf-home-");
    const env = { APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local") };
    return { home, env, folder: join(env.APPDATA, "Claude") };
  };

  it("finds the app where it keeps its settings, and only once it has run", () => {
    const { home, env, folder } = windows();
    expect(appFolders(home, "win32", env)).toEqual([]);
    expect(appState(home, spec, "win32", env)).toEqual({ installed: false, added: false });
    expect(addToApp(home, spec, "win32", env)).toMatchObject({ ok: false, steps: [{ t: "The Claude app isn't on this computer" }] });
    mkdirSync(folder, { recursive: true });
    // a Microsoft Store install keeps its own copy
    const store = join(env.LOCALAPPDATA, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
    mkdirSync(store, { recursive: true });
    expect(appFolders(home, "win32", env)).toEqual([folder, store]);
    expect(appFolders("/Users/me", "darwin", {})).toEqual([]);
  });

  it("adds Kerf beside the app's other servers and settings, keeping the file as it was before", () => {
    const { home, env, folder } = windows();
    mkdirSync(folder, { recursive: true });
    const file = join(folder, APP_CONFIG);
    const before = { globalShortcut: "Ctrl+Space", mcpServers: { files: { command: "npx", args: ["files-server"] }, kerf: { type: "http", url: "http://127.0.0.1:47615/mcp" } } };
    writeFileSync(file, JSON.stringify(before));
    const r = addToApp(home, spec, "win32", env);
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.t)).toEqual(["Replaced the Claude app's old kerf", "Added Kerf to the Claude app", "Quit the Claude app and open it again"]);
    const now = JSON.parse(readFileSync(file, "utf8"));
    expect(now).toEqual({ globalShortcut: "Ctrl+Space", mcpServers: { files: before.mcpServers.files, kerf: { command: spec.command, args: spec.args, env: spec.env } } });
    expect(JSON.parse(readFileSync(join(folder, BEFORE_KERF), "utf8"))).toEqual(before);
    expect(appState(home, spec, "win32", env)).toEqual({ installed: true, added: true });
    // added again: the copy stays the file as it was before Kerf first changed it
    expect(addToApp(home, spec, "win32", env).steps[0].t).toBe("Added Kerf to the Claude app");
    expect(JSON.parse(readFileSync(join(folder, BEFORE_KERF), "utf8"))).toEqual(before);
    // taken out: only Kerf's own entry goes
    expect(removeFromApp(home, spec, "win32", env)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ globalShortcut: "Ctrl+Space", mcpServers: { files: before.mcpServers.files } });
    expect(removeFromApp(home, spec, "win32", env)).toBe(false);
  });

  it("makes the file when the app has none yet, and leaves one it can't read alone", () => {
    const { home, env, folder } = windows();
    mkdirSync(folder, { recursive: true });
    expect(addToApp(home, spec, "win32", env).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(folder, APP_CONFIG), "utf8")).mcpServers.kerf.command).toBe(spec.command);
    expect(existsSync(join(folder, BEFORE_KERF))).toBe(false);
    writeFileSync(join(folder, APP_CONFIG), "{ mcpServers: oops");
    const r = addToApp(home, spec, "win32", env);
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toMatchObject({ ok: false, t: "Kerf couldn't add itself to the Claude app's settings" });
    expect(readFileSync(join(folder, APP_CONFIG), "utf8")).toBe("{ mcpServers: oops");
  });
});
