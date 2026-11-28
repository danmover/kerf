// The build as a film: a reply's steps read from the chat (the source each of Claude's steps left, its words and
// checks), what the clip says over each step, and the clip's size from the 3D view's pixels.

import { describe, expect, it } from "vitest";
import type { ChatItem } from "../src/ai/chat";
import { filmSteps } from "../src/app/buildFilm";
import { clipSize, endWords, stepCaption } from "../src/film/buildClip";

const user = (id: string, text = "make a box", extra: Partial<Extract<ChatItem, { kind: "user" }>> = {}): ChatItem => ({ kind: "user", id, text, ts: 1000, ...extra });
const said = (id: string, text: string): ChatItem => ({ kind: "assistant", id, text, thinking: "", streaming: false });
const edit = (id: string, before: string, after: string, title: string, extra: Partial<Extract<ChatItem, { kind: "tool" }>> = {}): ChatItem => ({ kind: "tool", id, toolUseId: `tu-${id}`, name: "edit_design", status: "done", title, diff: { before, after }, ...extra });
const look = (id: string): ChatItem => ({ kind: "tool", id, toolUseId: `tu-${id}`, name: "run_checks", status: "done", title: "Ran the checks" });
const turn = (id: string, before: string, after: string): ChatItem => ({ kind: "turn", id, before, after, edits: 1 });
const checks = { pass: 31, fail: 2, warn: 1, kinds: [], fixed: ["Lid clears the board"], broke: [] };

describe("a reply's steps", () => {
  it("starts from the design as the reply found it and takes each step's source and words, skipping steps that changed nothing", () => {
    const items = [user("u1", "earlier"), said("a0", "ok"), turn("t0", "", "A"), user("u2", "add a lid"), edit("e1", "A", "B", "Added a lid", { checks }), look("c1"), edit("e2", "B", "B", "Tried again"), edit("e3", "B", "C", "Added screws"), said("a1", "Done."), turn("t1", "A", "C")];
    const f = filmSteps(items, "t1")!;
    expect(f.ask).toBe("add a lid");
    expect(f.steps.map((s) => s.source)).toEqual(["A", "B", "C"]);
    expect(f.steps.map((s) => s.title)).toEqual(["", "Added a lid", "Added screws"]);
    expect(f.steps[1].checks?.fail).toBe(2);
  });

  it("keeps a message sent while Claude worked in the same reply, and leaves firmware changes out", () => {
    const items = [user("u1", "build it"), edit("e1", "A", "B", "Base"), user("m", "make it taller", { midRun: true }), { ...edit("f1", "int x;", "int y;", "Changed main.cpp"), name: "edit_firmware" } as ChatItem, edit("e2", "B", "C", "Taller base"), turn("t1", "A", "C")];
    const f = filmSteps(items, "t1")!;
    expect(f.ask).toBe("build it");
    expect(f.steps.map((s) => s.source)).toEqual(["A", "B", "C"]);
  });

  it("ends on the design as the reply left it, and marks a step that left errors", () => {
    const items = [user("u1"), edit("e1", "A", "B", "Broke it", { status: "error" }), turn("t1", "A", "D")];
    const f = filmSteps(items, "t1")!;
    expect(f.steps.map((s) => s.source)).toEqual(["A", "B", "D"]);
    expect(f.steps[1].error).toBe(true);
    expect(f.steps[2].title).toBe("Finished");
  });

  it("still has a before and after when the reply's steps are gone from the chat", () => {
    const f = filmSteps([turn("t1", "A", "B")], "t1")!;
    expect(f.ask).toBe("");
    expect(f.steps.map((s) => s.source)).toEqual(["A", "B"]);
  });

  it("is nothing for an item that is not a change of Claude's", () => {
    expect(filmSteps([user("u1")], "u1")).toBeNull();
    expect(filmSteps([], "nope")).toBeNull();
  });
});

describe("the clip", () => {
  it("captions the start with what Claude was asked, and each step with its words, place and checks", () => {
    const f = filmSteps([user("u1", "a  box\nfor an Arduino"), edit("e1", "A", "B", "Added a lid", { checks }), edit("e2", "B", "C", "Added screws", { checks: { ...checks, fail: 0 } }), turn("t1", "A", "C")], "t1")!;
    expect(stepCaption(f, 0)).toEqual({ title: "“a box for an Arduino”", text: "What Claude was asked" });
    expect(stepCaption(f, 1)).toEqual({ title: "Added a lid", text: "Step 1 of 2 · 31 checks pass, 2 to fix" });
    expect(stepCaption(f, 2)).toEqual({ title: "Added screws", text: "Step 2 of 2 · all 31 checks pass" });
    expect(endWords(f, "Sensor box")).toEqual({ title: "Sensor box", line: "Built by Claude in Kerf, 2 steps" });
    const bare = filmSteps([turn("t1", "A", "B")], "t1")!;
    expect(stepCaption(bare, 0)).toEqual({ title: "The design before", text: "1 step to come" });
    expect(stepCaption(bare, 1).text).toBe("Step 1 of 1");
  });

  it("is 16:9 from the middle of the view: 1080p when the view has the pixels, else 720p, else its own size", () => {
    expect(clipSize(2600, 1500)).toEqual({ width: 1920, height: 1080, crop: { x: 0, y: 19, w: 2600, h: 1463 } });
    expect(clipSize(1400, 1000).width).toBe(1280);
    expect(clipSize(1400, 1000).height).toBe(720);
    // a tall view is cut top and bottom; a wide one at the sides
    expect(clipSize(1000, 1400).crop).toEqual({ x: 0, y: 419, w: 1000, h: 563 });
    expect(clipSize(3000, 900).crop).toEqual({ x: 700, y: 0, w: 1600, h: 900 });
    const small = clipSize(900, 600);
    expect(small.width % 2 + small.height % 2).toBe(0);
    expect(small.width).toBe(900);
  });
});
