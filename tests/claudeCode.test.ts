// Kerf's design tools for the person's own Claude Code: the local MCP server
// (desktop/mcp.ts) and the page side that runs the calls (src/ai/claudeCode.ts).

import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { startMcp, type McpBackend, type McpSeen, type RunningMcp } from "../desktop/mcp";
import { PART_CHARS, SOURCE_PART_CHARS, callTool, mcpTools, toMcp, type McpToolResult } from "../src/ai/claudeCode";
import { TOOL_DEFS, numbered } from "../src/ai/tools";
import { systemPrompt } from "../src/ai/prompt";
import { pieces, referenceText } from "../src/ai/leanReference";
import { useProject } from "../src/app/project";
import { useChat } from "../src/ai/chat";
import { useDesign } from "../src/core/engine";
import { evaluate } from "../src/lang/evaluator";
import { templateById } from "../src/demos/templates";
import { clearAsks } from "../src/ai/asks";
import { updateSettings } from "../src/app/settings";
import { useView } from "../src/app/view";

const TOKEN = "t".repeat(43);
const textOf = (r: McpToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
let running: RunningMcp[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function serve(request: McpBackend["request"], port = 0, onSeen?: (s: McpSeen) => void) {
  const r = await startMcp({ port, token: TOKEN, backend: { request, instructions: "Use kerf_instructions first.", version: "9.9.9" }, onSeen });
  running.push(r);
  return r;
}

const post = (url: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

describe("Kerf's MCP server", () => {
  it("only answers with the token, and never a web page", async () => {
    const r = await serve(async () => ({}));
    expect(r.url).toBe(`http://127.0.0.1:${r.port}/mcp`);
    expect((await post(r.url, { jsonrpc: "2.0", id: 1, method: "ping" }, {})).status).toBe(401);
    expect((await post(r.url, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(r.url, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `Bearer ${TOKEN}`, origin: "https://example.com" })).status).toBe(403);
    expect((await post(r.url.replace("/mcp", "/other"), {})).status).toBe(404);
    expect((await fetch(r.url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
  });

  it("initializes with Kerf's instructions and acknowledges notifications", async () => {
    const r = await serve(async () => ({}));
    const init = await (await post(r.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2" } } })).json();
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toBeTruthy();
    expect(init.result.serverInfo).toMatchObject({ name: "kerf", version: "9.9.9" });
    expect(init.result.instructions).toContain("kerf_instructions");
    const unknown = await (await post(r.url, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).json();
    expect(unknown.result.protocolVersion).toBe("2025-11-25");
    expect((await post(r.url, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    // Kerf has tools, prompts and resources, and nothing else
    expect(init.result.capabilities).toMatchObject({ prompts: {}, resources: {} });
    const missing = await (await post(r.url, { jsonrpc: "2.0", id: 3, method: "completion/complete" })).json();
    expect(missing.error.code).toBe(-32601);
  });

  it("says why a token was turned away and reports who connected, for Settings", async () => {
    const seen: McpSeen[] = [];
    const r = await serve(async () => ({}), 0, (s) => seen.push(s));
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    // mcp-remote with the token split off its header sends just "Bearer"
    const none = await post(r.url, ping, { authorization: "Bearer" });
    expect(none.status).toBe(401);
    expect((await none.json()).error.message).toMatch(/got no token/);
    const old = await post(r.url, ping, { authorization: "Bearer old-token" });
    expect((await old.json()).error.message).toMatch(/old or mistyped/);
    // a GET probe isn't counted
    expect((await fetch(r.url, { headers: { authorization: "Bearer old-token" } })).status).toBe(401);
    await post(r.url, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "claude-code", version: "2.1.323" } } });
    expect(seen).toEqual([
      { kind: "refused", why: "no-token" },
      { kind: "refused", why: "wrong-token" },
      { kind: "connected", client: "claude-code 2.1.323" },
    ]);
  });

  it("sends every reply with a length, never chunked, whichever protocol version", async () => {
    const r = await serve(async () => ({}));
    for (const v of ["2025-06-18", "2025-11-25"]) {
      const init = await post(r.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v } }, { authorization: `Bearer ${TOKEN}`, "mcp-protocol-version": v });
      expect(init.headers.get("transfer-encoding")).toBeNull();
      expect(Number(init.headers.get("content-length"))).toBe(new TextEncoder().encode(await init.text()).length);
    }
    const note = await post(r.url, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect([note.status, note.headers.get("content-length"), note.headers.get("transfer-encoding")]).toEqual([202, "0", null]);
    const stream = await fetch(r.url, { headers: { authorization: `Bearer ${TOKEN}`, accept: "text/event-stream" } });
    expect([stream.status, stream.headers.get("content-length"), stream.headers.get("allow")]).toEqual([405, "0", "POST"]);
  });

  it("passes tool calls to the page and returns its answer or its error", async () => {
    const seen: unknown[] = [];
    const r = await serve(async (method, params) => {
      seen.push([method, params]);
      if ((params as { name?: string }).name === "boom") throw new Error("the page broke");
      return method === "tools/list" ? { tools: [{ name: "get_design" }] } : { content: [{ type: "text", text: "ok" }] };
    });
    const list = await (await post(r.url, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    expect(list.result.tools[0].name).toBe("get_design");
    const call = await (await post(r.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_design", arguments: {} } })).json();
    expect(call).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }] } });
    const bad = await (await post(r.url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boom" } })).json();
    expect(bad.error.message).toBe("the page broke");
    expect(seen[1]).toEqual(["tools/call", { name: "get_design", arguments: {} }]);
  });

  it("aborts a call Claude Code cancels", async () => {
    let aborted = false;
    const r = await serve(
      (_m, _p, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ content: [{ type: "text", text: "Cancelled." }], isError: true });
          }),
        ),
    );
    const call = post(r.url, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "run_analysis" } });
    await new Promise((res) => setTimeout(res, 50));
    expect((await post(r.url, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })).status).toBe(202);
    expect((await (await call).json()).result.isError).toBe(true);
    expect(aborted).toBe(true);
  });

  it("moves to the next port when its own is taken", async () => {
    const blocker = createServer();
    await new Promise<void>((res) => blocker.listen(0, "127.0.0.1", () => res()));
    const taken = (blocker.address() as { port: number }).port;
    try {
      const r = await serve(async () => ({}), taken);
      expect(r.port).toBeGreaterThan(taken);
      expect(r.port).toBeLessThanOrEqual(taken + 10);
    } finally {
      blocker.close();
    }
  });
});

describe("Kerf's tools in Claude Code", () => {
  afterEach(() => {
    useProject.setState({ current: null });
    useChat.setState({ busy: false });
  });

  it("offers the chat's tools except those that need Kerf's own chat, plus the design guide and the build's", () => {
    const names = mcpTools().map((t) => t.name);
    expect(names.slice(0, 2)).toEqual(["kerf_instructions", "read_reference"]);
    for (const n of ["get_design", "edit_design", "write_design", "capture_view", "run_checks", "update_plan", "catalog_lookup", "review_design", "build_subassemblies"]) expect(names).toContain(n);
    for (const n of ["ask_user", "suggest_next_steps"]) expect(names).not.toContain(n);
    // the guide and the reference, then the chat's tools, then the 10 a parallel build's subagents and its lead use
    expect(names.length).toBe(2 + TOOL_DEFS.length - 2 + 10);
    expect(new Set(names).size).toBe(names.length);
    for (const t of mcpTools()) expect((t.inputSchema as { type: string }).type).toBe("object");
    // the review is Claude Code's own: what Kerf's reviewer is shown, for a subagent of its own to review
    const review = mcpTools().find((t) => t.name === "review_design")!;
    expect(review.description).toContain("subagent");
    expect(Object.keys((review.inputSchema as { properties: object }).properties)).toEqual(["asked", "focus", "parts", "earlier"]);
  });

  it("turns tool results into MCP content", () => {
    expect(toMcp("")).toEqual([{ type: "text", text: "Done." }]);
    expect(
      toMcp([
        { type: "text", text: "Front view" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: "BBBB" }, title: "Datasheet" },
      ]),
    ).toEqual([
      { type: "text", text: "Front view" },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      { type: "resource", resource: { uri: "kerf://document/3.pdf", mimeType: "application/pdf", blob: "BBBB" } },
    ]);
  });

  it("gives the guide, runs tools on the open project and says when it can't", async () => {
    const signal = new AbortController().signal;
    const guide = await callTool({ name: "kerf_instructions" }, signal);
    expect(textOf(guide)).toContain("through Claude Code");
    expect(textOf(guide)).toContain("design engineer inside Kerf");
    expect(textOf(guide)).not.toContain("Lessons this user taught you");
    updateSettings({ lessons: ["Prints in PETG on a 0.4 mm nozzle."], useLessons: true });
    expect(textOf(await callTool({ name: "kerf_instructions" }, signal))).toContain("- Prints in PETG on a 0.4 mm nozzle.");
    updateSettings({ useLessons: false });
    expect(textOf(await callTool({ name: "kerf_instructions" }, signal))).not.toContain("Lessons this user taught you");
    updateSettings({ lessons: [], useLessons: true });

    expect((await callTool({ name: "nope" }, signal)).isError).toBe(true);
    const closed = await callTool({ name: "catalog_lookup", arguments: { id: "lipo_3s_2200" } }, signal);
    expect(closed.isError).toBe(true);
    expect(textOf(closed)).toContain("No project is open");

    useProject.setState({ current: { id: "p1" } as never });
    const ok = await callTool({ name: "catalog_lookup", arguments: { id: "lipo_3s_2200" } }, signal);
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("lipo_3s_2200");

    useChat.setState({ busy: true });
    const clash = await callTool({ name: "catalog_lookup", arguments: { id: "lipo_3s_2200" } }, signal);
    expect(textOf(clash)).toContain("Kerf's own chat is working");
  });

  it("says what the person has chosen in Kerf with the design, and when they have changed it since", async () => {
    const signal = new AbortController().signal;
    const source = templateById("enclosure")!.source;
    useDesign.setState({ source, model: evaluate(source) });
    useProject.setState({ current: { id: "p2" } as never });
    useView.setState({ selected: ["lid"] });
    const read = await callTool({ name: "get_design" }, signal);
    expect(textOf(read)).toContain("<in_kerf");
    expect(textOf(read)).toContain("Selected: lid.");
    useView.setState({ selected: [] });
    expect(textOf(await callTool({ name: "get_design" }, signal))).not.toContain("<in_kerf");
    const lookup = () => callTool({ name: "catalog_lookup", arguments: { id: "lipo_3s_2200" } }, signal);
    expect(textOf(await lookup())).not.toContain("changed the design");
    // an edit by hand in Kerf: said with every answer until the design is read again
    useDesign.setState({ source: `${source}\n// moved by hand\n` });
    expect(textOf(await lookup())).toContain("The person changed the design in Kerf's window since you last read it");
    expect(textOf(await lookup())).toContain("changed the design");
    await callTool({ name: "get_design" }, signal);
    expect(textOf(await lookup())).not.toContain("changed the design");
  });

  it("gives a large design in parts that Claude Code keeps whole, the summary first", async () => {
    const signal = new AbortController().signal;
    const small = templateById("enclosure")!.source;
    useProject.setState({ current: { id: "p3" } as never });
    useDesign.setState({ source: small, model: evaluate(small) });
    const whole = textOf(await callTool({ name: "get_design" }, signal));
    expect(whole.startsWith(`<source>\n${numbered(small)}\n</source>`)).toBe(true);
    expect((await callTool({ name: "get_design", arguments: { part: 2 } }, signal)).isError).toBe(true);

    let big = "";
    for (let i = 0; big.length < 90_000; i++) big += `// copy ${i}\n${small}\n`;
    useDesign.setState({ source: big });
    const first = textOf(await callTool({ name: "get_design" }, signal));
    const total = Number(/comes in (\d+) parts/.exec(first)?.[1]);
    expect(total).toBeGreaterThan(4);
    expect(first).toContain(`call get_design for parts 2 to ${total} now, in one response`);
    expect(first).toContain('Design "');
    expect(first).not.toContain("<source>");
    const rest: string[] = [];
    for (let k = 2; k <= total; k++) rest.push(textOf(await callTool({ name: "get_design", arguments: { part: k } }, signal)));
    for (const r of [first, ...rest]) expect(r.length).toBeLessThan(SOURCE_PART_CHARS + 300);
    const bodies = rest.map((r) => /<source>\n([\s\S]*)\n<\/source>/.exec(r)![1]);
    expect(bodies.join("\n")).toBe(numbered(big));
    // each part says its lines, and starts a statement of its own
    expect(rest[1]).toMatch(new RegExp(`part 3 of ${total}, lines \\d+ to \\d+:`));
    for (const b of bodies.slice(1)) expect(b).toMatch(/^ *\d+\| [^\s)\]}]/);
    expect((await callTool({ name: "get_design", arguments: { part: total + 1 } }, signal)).isError).toBe(true);
  });

  it("gives a review's materials only with a project open and a 3D view to render them in", async () => {
    const signal = new AbortController().signal;
    expect(textOf(await callTool({ name: "review_design" }, signal))).toContain("No project is open");
    useProject.setState({ current: { id: "p1" } as never });
    const none = await callTool({ name: "review_design", arguments: { asked: "a lighter lid" } }, signal);
    expect(none.isError).toBe(true);
    expect(textOf(none)).toContain("The 3D view is not available");
    const bad = await callTool({ name: "review_design", arguments: { parts: "lid" } }, signal);
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("parts is a list of names");
  });

  it("gives the guide, and the reference's sections it leaves out, in parts that Claude Code keeps whole", async () => {
    const signal = new AbortController().signal;
    /** a part read, as Claude Code gets it, and what it is a part of (after its first line) */
    const read = async (name: string, args: Record<string, unknown>) => {
      const r = await callTool({ name, arguments: args }, signal);
      expect(r.isError).toBeUndefined();
      const t = textOf(r);
      // Claude Code saves a text result over 50,000 characters to a file instead, and warns over 10,000 tokens
      expect(t.length).toBeLessThan(PART_CHARS + 2_000);
      return { head: t.slice(0, t.indexOf("\n\n")), body: t.slice(t.indexOf("\n\n") + 2) };
    };
    const first = await read("kerf_instructions", {});
    const n = Number(first.head.match(/comes in (\d+) parts/)![1]);
    expect(n).toBeGreaterThan(3);
    expect(first.head).toContain(`call kerf_instructions for parts 2 to ${n} now, in one response`);
    expect(first.head).toContain("Detailed modelling");
    const bodies = [first.body];
    for (let i = 2; i <= n; i++) {
      const p = await read("kerf_instructions", { part: i });
      expect(p.head).toMatch(new RegExp(`^Kerf's guide, part ${i} of ${n}: .+\\.$`));
      bodies.push(p.body);
    }
    expect((await read("kerf_instructions", { part: 1 })).body).toBe(first.body);
    // all of the slimmer prompt, after what is different here
    const whole = bodies.join("");
    expect(whole.startsWith("You are working in Kerf through Claude Code.")).toBe(true);
    expect(whole.endsWith(systemPrompt({ lean: true }))).toBe(true);
    expect(whole).toContain('call read_reference with section "machines"');
    expect((await callTool({ name: "kerf_instructions", arguments: { part: n + 1 } }, signal)).isError).toBe(true);
    expect((await callTool({ name: "kerf_instructions", arguments: { part: 0 } }, signal)).isError).toBe(true);

    // a section several times what an answer carries, in parts
    const m = await read("read_reference", { section: "machines" });
    const k = Number(m.head.match(/comes in (\d+) parts/)![1]);
    expect(k).toBeGreaterThan(2);
    const machines = [m.body];
    for (let i = 2; i <= k; i++) machines.push((await read("read_reference", { section: "machines", part: i })).body);
    expect(machines.join("")).toBe(referenceText("machines"));
    // a short one whole
    const step = await read("read_reference", { section: "step" });
    expect([step.head, step.body]).toEqual(["The reference's step section.", referenceText("step")]);
    expect((await callTool({ name: "read_reference", arguments: { section: "nope" } }, signal)).isError).toBe(true);
    expect((await callTool({ name: "read_reference", arguments: { section: "step", part: 2 } }, signal)).isError).toBe(true);
  });

  it("cuts a text into pieces at its headings, then blank lines and lines, that give it back whole", () => {
    const sec = (h: string, n: number) => `## ${h}\n${Array.from({ length: n }, (_, i) => `Line ${i} of ${h}.`).join("\n")}\n`;
    const text = `Opening.\n${sec("A", 3)}${sec("B", 40)}${sec("C", 2)}### Under C\n${"x".repeat(250)}\n\nAfter.\n${sec("D", 1)}`;
    for (const limit of [60, 100, 300, 1000, text.length]) {
      const p = pieces(text, limit);
      expect(p.join("")).toBe(text);
      for (const q of p) expect(q.length).toBeLessThanOrEqual(limit);
    }
    // at the headings where the sections fit (the text is 928 characters)
    expect(pieces(text, 800).map((q) => q.split("\n")[0])).toEqual(["Opening.", "## C"]);
    // and within a section too long for one piece: at its "### " headings, else at its lines
    expect(pieces(text, 300).map((q) => q.split("\n")[0])).toEqual(["Opening.", "## B", "Line 21 of B.", "## C", "### Under C"]);
    expect(pieces(sec("A", 3) + sec("B", 3), sec("A", 3).length + 5)).toEqual([sec("A", 3), sec("B", 3)]);
  });

  it("measures Claude Code's asks against the design as it was when it noted them", async () => {
    const source = templateById("enclosure")!.source;
    const s = useDesign.getState();
    useDesign.setState({ source, model: evaluate(source), reportRev: s.rev });
    useProject.setState({ current: { id: "p1" } as never });
    clearAsks();
    const r = await callTool({ name: "record_asks", arguments: { asks: [{ ask: "keep the lid screws", keep: true, part: "lid_fasteners" }] } }, new AbortController().signal);
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain("✓ keep: keep the lid screws (lid_fasteners unchanged)");
    clearAsks();
  });
});
