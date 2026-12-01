// An edit's answer gives what changed since the reader's last results, not the whole design summary and every check
// again: the robot dog's was about 34,000 characters, read again at every later step. Kerf's chat keeps one record
// per conversation and Claude Code one per project, numbered for its subagents. No test here touches the network.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { forget, newShown, reportChanges, resultsLabel, summaryChanges, type SummaryEntry } from "../src/ai/shown";
import { runTool } from "../src/ai/tools";
import { callTool, type McpToolResult } from "../src/ai/claudeCode";
import { endOutsideNow } from "../src/ai/outside";
import { chatHistory, clearChat, sendMessage, setClientFactory, useChat } from "../src/ai/chat";
import { useDesign } from "../src/core/engine";
import { useProject } from "../src/app/project";
import { useSettings } from "../src/app/settings";
import type { CheckItem, CheckReport } from "../src/core/checks";

const item = (id: string, status: CheckItem["status"], detail = "as drawn", title = `Check ${id}`): CheckItem => ({ id, category: "assembly", status, title, detail, basis: "geometry" });
const report = (items: CheckItem[]): CheckReport => {
  const counts = { pass: 0, fail: 0, warn: 0, pending: 0, info: 0 };
  for (const i of items) counts[i.status]++;
  return { items, counts, ms: 1 } as CheckReport;
};

describe("what changed since the last results", () => {
  const others = ["b=2", "height=40", "width=120", "wall=2.4", "boss_d=6", "screw_len=12", "rib_t=1.6"];
  const entries = (x: number, sketch = true): SummaryEntry[] => [
    { key: "Design", text: `Design "t": ${x} solids.`, always: true },
    { key: "Parameters", text: `Parameters: a=${x}, ${others.join(", ")}`, items: [{ name: "a", text: `a=${x}` }, ...others.map((o) => ({ name: o.split("=")[0], text: o }))] },
    { key: "Parts by group", text: "Parts by group: Body: lid, base, " + "wall, ".repeat(20) + "foot", items: [{ name: "lid", text: "lid (Body)" }, { name: "base", text: "base (Body)" }] },
    ...(sketch ? [{ key: "Sketches", text: "Sketches:\n  - s1 on XY: fully defined" }] : []),
  ];

  it("gives the summary whole the first time, then only the entries that changed", () => {
    const shown = newShown();
    expect(summaryChanges(entries(1), shown)).toBe(entries(1).map((e) => e.text).join("\n"));
    const next = summaryChanges(entries(3, false), shown);
    expect(next).toContain('Design "t": 3 solids.');
    expect(next).toContain("Parameters, what changed (the rest as before): a=3");
    expect(next).not.toContain("b=2");
    expect(next).toContain("Sketches: none now.");
    expect(next).toContain("The rest of the design summary is as in your last results.");
    expect(next).not.toContain("Parts by group");
    // what is not shown is not remembered as shown
    expect(summaryChanges(entries(3, false), shown, "peek")).not.toContain("Parameters");
    expect(summaryChanges(entries(4, false), shown, "peek")).toContain("a=4");
    expect(summaryChanges(entries(4, false), shown, "peek")).toContain("a=4");
    expect(summaryChanges(entries(4, false), shown, "full")).toContain("b=2");
    expect(summaryChanges(entries(4, false), shown)).not.toContain("Parameters");
  });

  it("lists every failing check, the others that are new or changed, and counts the rest", () => {
    const shown = newShown();
    const full = (r: CheckReport) => `FULL ${r.items.length}`;
    const first = report([item("f", "fail"), item("w1", "warn"), item("w2", "warn"), item("i", "info"), item("p", "pass"), item("gone", "warn")]);
    expect(reportChanges(first, shown, full)).toBe("FULL 6");
    const second = report([item("f", "fail"), item("w1", "warn", "now 2 mm"), item("w2", "warn"), item("i", "info"), item("p", "warn", "broke"), item("new", "pass"), item("ok", "pass")]);
    const text = reportChanges(second, shown, full);
    expect(text).toContain("Checks: 2 pass, 1 fail, 3 warn, 0 pending, 1 info.");
    expect(text).toContain("[fail] (assembly) Check f: as drawn");
    expect(text).toContain("Check w1: now 2 mm");
    expect(text).toContain("Check p: broke (was pass)");
    expect(text).not.toContain("Check w2");
    expect(text).toContain("Now passing: Check new; Check ok");
    expect(text).toContain("No longer reported: Check gone (was warn)");
    expect(text).toContain("as in your last results, not repeated here: 1 warn, 1 info (run_checks lists every check)");
    // a peek leaves the last results as they were; then nothing has changed but the failing check
    expect(reportChanges(second, shown, full, "peek")).toBe(reportChanges(second, shown, full));
    const same = reportChanges(second, shown, full);
    expect(same).toContain("Check f");
    expect(same).not.toContain("Check w1");
    expect(same).not.toContain("Now passing");
    const clean = report([item("ok", "pass")]);
    reportChanges(clean, shown, full);
    expect(reportChanges(clean, shown, full)).toContain("Nothing changed since your last results.");
    forget(shown);
    expect(reportChanges(clean, shown, full)).toBe("FULL 1");
  });

  it("numbers a shared reader's answers, saying which results the changes are since", () => {
    const shown = newShown(true);
    const full = () => "FULL";
    reportChanges(report([item("w", "warn"), item("x", "warn")]), shown, full);
    expect(resultsLabel(shown)).toBe("Results 1.");
    reportChanges(report([item("w", "warn", "moved"), item("x", "warn")]), shown, full);
    expect(resultsLabel(shown)).toMatch(/^Results 2: what changed since results 1\. If results 1 are not the last you read .* call run_checks/);
    expect(resultsLabel(newShown())).toBe("");
  });
});

/** Stands in for the kernel: every new revision gets the checks `next` gives for its source straight away. */
function fakePipeline(next: (source: string) => CheckReport) {
  return useDesign.subscribe((s) => {
    if (s.rev > s.reportRev) useDesign.setState({ report: next(s.source), reportRev: s.rev, stage: "done" });
  });
}

/** Checks for a block design: one warning per mm the block is under 30 wide, and many that never change. */
const checksFor = (source: string) => {
  const w = Number(/box\((\d+),/.exec(source)?.[1] ?? 0);
  return report([
    item("width", w >= 30 ? "pass" : "warn", `${w} mm wide, 30 wanted`, "Wide enough"),
    ...Array.from({ length: 40 }, (_, i) => item(`mill${i}`, "info", "Machining plan: 3 setups on a 3-axis mill, end mills Ø8 and Ø3, stock 60 × 40 × 20 mm", `Machining plan ${i}`)),
    ...Array.from({ length: 40 }, (_, i) => item(`req${i}`, "pass", "holds", `Requirement ${i}`)),
  ]);
};

describe("edits through Kerf's tools", () => {
  let stop: () => void;
  beforeEach(() => {
    useDesign.setState({ source: 'design "t"\npart a { body box(10, 10, 10) }\n', model: null, report: null });
    stop = fakePipeline(checksFor);
  });
  afterEach(() => stop());

  it("gives the reader everything after its first edit, then what changed, and everything again from run_checks", async () => {
    const shown = newShown();
    const edit = (from: number, to: number) => runTool("edit_design", { summary: "Wider", edits: [{ old_text: `box(${from},`, new_text: `box(${to},` }] }, { check: true, shown, toolUseId: `e${to}` });
    const first = String((await edit(10, 20)).content);
    expect(first).toContain("Machining plan 39");
    expect(first).toContain("Passing: Requirement 0");
    const second = String((await edit(20, 32)).content);
    expect(second).toContain("Now passing: Wide enough");
    expect(second).not.toContain("Machining plan");
    expect(second).toContain("not repeated here: 40 info");
    expect(second.length).toBeLessThan(first.length / 4);
    expect(shown.ref).toBe("e20");
    const all = String((await runTool("run_checks", {}, { shown, toolUseId: "c1" })).content);
    expect(all).toContain("Machining plan 39");
    expect(String((await edit(32, 33)).content)).toContain("Nothing changed: the checks are as in your last results");
    // a later change in the same response gives the summary's changes, and the last one the checks'
    const later = String((await runTool("edit_design", { summary: "Wider", edits: [{ old_text: "box(33,", new_text: "box(34," }] }, { check: false, shown })).content);
    expect(later).toContain("The build and check results come after your last change in this response.");
    expect(later).not.toContain("Machining plan");
  });

  it("numbers Claude Code's answers and starts again from everything once it reads the design", async () => {
    const signal = new AbortController().signal;
    useProject.setState({ current: { id: "shown-p" } as never });
    const textOf = (r: McpToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const edit = (from: number, to: number) => callTool({ name: "edit_design", arguments: { summary: "Wider", edits: [{ old_text: `box(${from},`, new_text: `box(${to},` }] } }, signal);
    await callTool({ name: "get_design" }, signal);
    const first = textOf(await edit(10, 20));
    const n = Number(/^Results (\d+)\./.exec(first)?.[1]);
    expect(n).toBeGreaterThan(0);
    expect(first).toContain("Machining plan 39");
    const second = textOf(await edit(20, 21));
    expect(second.startsWith(`Results ${n + 1}: what changed since results ${n}.`)).toBe(true);
    expect(second).not.toContain("Machining plan");
    await callTool({ name: "get_design" }, signal);
    const third = textOf(await edit(21, 22));
    expect(third.startsWith(`Results ${n + 2}.`)).toBe(true);
    expect(third).toContain("Machining plan 39");
    // Claude Code has finished (Kerf's chat takes messages again)
    endOutsideNow();
    useProject.setState({ current: null });
  });
});

describe("the chat", () => {
  type Block = Record<string, unknown> & { type: string };
  type Reply = { content: Block[]; stop_reason: string };
  let stop: () => void;
  const requests: { messages: { role: string; content: Block[] | string }[] }[] = [];
  const replies: Reply[] = [];
  const textOf = (content: Block[] | string) =>
    typeof content === "string" ? content : content.map((b) => (typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : "")).join("\n");
  beforeEach(async () => {
    await clearChat();
    useSettings.setState({ model: "claude-opus-5-5", webSearch: false, maxSteps: 30, selfReview: "off", routeQuick: false, fasterFollowUps: false });
    useDesign.setState({ source: 'design "t"\npart a { body box(10, 10, 10) }\n', model: null, report: null });
    stop = fakePipeline(checksFor);
    requests.length = 0;
    const client = {
      beta: {
        messages: {
          stream(params: Record<string, unknown>) {
            requests.push(JSON.parse(JSON.stringify(params)));
            const r = replies.shift() ?? { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" };
            return {
              on() {
                return this;
              },
              async finalMessage() {
                return { id: "msg", type: "message", role: "assistant", model: params.model, content: r.content, stop_reason: r.stop_reason, usage: {} };
              },
            };
          },
        },
      },
    };
    setClientFactory(() => client as unknown as Anthropic);
  });
  afterEach(() => {
    stop();
    setClientFactory(null);
    useChat.setState({ busy: false });
  });

  const editTurn = (id: string, from: number, to: number) =>
    replies.push(
      { stop_reason: "tool_use", content: [{ type: "tool_use", id, name: "edit_design", input: { summary: "Wider", edits: [{ old_text: `box(${from},`, new_text: `box(${to},` }] } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] },
    );

  it("tells Claude what changed in each later edit and message, and everything again in a new conversation", async () => {
    editTurn("a1", 10, 20);
    await sendMessage("Make it wider");
    const results = () => chatHistory().flatMap((m) => (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result")) as unknown as Block[];
    expect(textOf(results()[0].content as string)).toContain("Machining plan 39");

    editTurn("a2", 20, 32);
    await sendMessage("Wider still");
    const second = textOf(results()[1].content as string);
    expect(second).toContain("Now passing: Wide enough");
    expect(second).not.toContain("Machining plan");
    // the message's context note says only what changed since: here, nothing
    const note = textOf(chatHistory().filter((m) => m.role === "user").at(-2)!.content as Block[]);
    expect(note).toContain("<context>");
    expect(note).not.toContain("Machining plan");
    expect(note).toContain("Nothing changed: the checks are as in your last results");

    await clearChat();
    editTurn("b1", 32, 33);
    await sendMessage("Wider again");
    expect(textOf(results()[0].content as string)).toContain("Machining plan 39");
  });
});
