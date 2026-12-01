// Claude Code at work in Kerf (src/ai/outside.ts): its steps show in Kerf's chat as it takes them, a message typed
// in the chat reaches it with its next tool answer, Pause holds its calls and Stop refuses them, and once it has
// finished its change is shown first, to keep or discard, and can be replayed as a film. No test touches the network.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callTool, type McpToolResult } from "../src/ai/claudeCode";
import { endOutsideNow, pauseOutside, stopOutside, useOutside } from "../src/ai/outside";
import { clearChat, sendMessage, setClientFactory, useChat, type ChatItem } from "../src/ai/chat";
import { messageState, usePlan } from "../src/ai/plan";
import { useProposal } from "../src/app/proposal";
import { filmSteps } from "../src/app/buildFilm";
import { feedRows } from "../src/ui/chatFeed";
import { useDesign } from "../src/core/engine";
import { useProject } from "../src/app/project";
import { useSettings } from "../src/app/settings";
import { evaluate } from "../src/lang/evaluator";
import type { CheckReport } from "../src/core/checks";

const signal = new AbortController().signal;
const textOf = (r: McpToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
const call = (name: string, args: object = {}) => callTool({ name, arguments: args }, signal);
const widen = (from: number, to: number) => call("edit_design", { summary: "Wider", edits: [{ old_text: `box(${from},`, new_text: `box(${to},` }] });
const SOURCE = 'design "t"\npart a { body box(10, 10, 10) }\n';
const items = () => useChat.getState().items;
const ofKind = <K extends ChatItem["kind"]>(k: K) => items().filter((i): i is Extract<ChatItem, { kind: K }> => i.kind === k);

describe("Claude Code at work in Kerf", () => {
  let stop: () => void;
  const requests: unknown[] = [];
  beforeEach(async () => {
    await clearChat();
    useSettings.setState({ changesFirst: true });
    useProject.setState({ current: { id: "live-p" } as never });
    useChat.setState({ projectId: "live-p", busy: false });
    useDesign.setState({ source: SOURCE, model: evaluate(SOURCE), report: null });
    useProposal.setState({ p: null });
    // stands in for the kernel: every new revision gets its checks straight away
    const report = { items: [], counts: { pass: 3, fail: 0, warn: 0, pending: 0, info: 0 }, ms: 1 } as unknown as CheckReport;
    stop = useDesign.subscribe((s) => {
      if (s.rev > s.reportRev) useDesign.setState({ report, reportRev: s.rev, stage: "done" });
    });
    // Kerf's own Claude is never asked while Claude Code works
    requests.length = 0;
    setClientFactory(() => ({ beta: { messages: { stream: (p: unknown) => requests.push(p) } } }) as never);
  });
  afterEach(() => {
    endOutsideNow();
    stop();
    setClientFactory(null);
    useProject.setState({ current: null });
  });

  it("shows each step in the chat as it takes it, then its change to keep or discard and replay", async () => {
    await call("kerf_instructions");
    expect(useOutside.getState().client).toBe("Claude Code");
    await call("get_design");
    expect(textOf(await widen(10, 20))).toContain("Checks");
    const [line] = ofKind("outside");
    expect(line).toMatchObject({ client: "Claude Code" });
    // reading the guide is not a step of its own in the chat
    expect(ofKind("tool").map((t) => [t.name, t.status])).toEqual([
      ["get_design", "done"],
      ["edit_design", "done"],
    ]);
    expect(ofKind("tool")[1].diff?.after).toContain("box(20,");
    expect(useOutside.getState().steps).toBe(3);
    // the chat's work log gathers its steps under its line, as a reply's
    const rows = feedRows(items(), true);
    const log = rows.find((r) => r.kind === "log");
    expect(log?.kind === "log" && log.summary).toMatchObject({ steps: 2, running: true, from: line.started });

    endOutsideNow();
    expect(useOutside.getState().client).toBeNull();
    expect(ofKind("outside")[0]).toMatchObject({ steps: 3 });
    expect(ofKind("outside")[0].ended).toBeGreaterThanOrEqual(line.started);
    const [turn] = ofKind("turn");
    expect(turn).toMatchObject({ before: SOURCE, edits: 1 });
    expect(turn.after).toContain("box(20,");
    expect(useProposal.getState().p).toMatchObject({ turn: turn.id, by: "Claude Code" });
    expect(filmSteps(items(), turn.id)).toMatchObject({ ask: "Claude Code's work", steps: [{ source: SOURCE }, { title: expect.any(String) }] });
    expect(requests).toEqual([]);
  });

  it("gives it what the person writes in Kerf's chat with its next step, without starting Kerf's own Claude", async () => {
    await call("get_design");
    await sendMessage("Make the walls thicker");
    const [note] = ofKind("user");
    expect(note).toMatchObject({ midRun: true, outside: "Claude Code" });
    expect(messageState(usePlan.getState(), note.id)?.delivered).toBe(false);
    const answer = textOf(await widen(10, 12));
    expect(answer).toContain("<user-messages>");
    expect(answer).toContain("Make the walls thicker");
    expect(messageState(usePlan.getState(), note.id)?.delivered).toBe(true);
    // once read it is not given again
    expect(textOf(await call("run_checks"))).not.toContain("Make the walls thicker");
    expect(useChat.getState().busy).toBe(false);
    expect(requests).toEqual([]);
  });

  it("holds its calls while paused and refuses them once stopped, keeping its work", async () => {
    await call("get_design");
    pauseOutside(true);
    const held = widen(10, 14);
    const first = await Promise.race([held.then(() => "answered"), new Promise((r) => setTimeout(() => r("held"), 60))]);
    expect(first).toBe("held");
    expect(useDesign.getState().source).toContain("box(10,");
    pauseOutside(false);
    expect(textOf(await held)).toContain("Checks");
    expect(useDesign.getState().source).toContain("box(14,");

    stopOutside();
    // nothing was running, so its work ends at once: the change waits to be kept or discarded
    expect(ofKind("outside")[0]).toMatchObject({ stopped: true });
    expect(ofKind("turn")).toHaveLength(1);
    const refused = await widen(14, 16);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("The person stopped you in Kerf");
    expect(useDesign.getState().source).toContain("box(14,");
    // after a quiet spell it can work again, in a stretch of its own
    endOutsideNow();
    expect((await widen(14, 16)).isError).toBeFalsy();
    expect(ofKind("outside")).toHaveLength(2);
  });
});
