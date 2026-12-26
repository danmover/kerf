// Kerf Light's screen, the part of it that is plain reading: what the parts list calls things and counts, how the
// story strip is laid out and what it hides, where a size came from, the Test room's questions, what the bubble over
// the ask line says, and what Export offers.

import { describe, expect, it } from "vitest";
import type { ChatItem } from "../src/ai/chat";
import type { CheckItem, CheckReport } from "../src/core/checks";
import { parseQuick, vocabOf } from "../src/core/quickCommands";
import { evaluate } from "../src/lang/evaluator";
import { waysOut } from "../src/light/Export";
import { factsFor } from "../src/light/facts";
import { sizeOrigins } from "../src/light/origins";
import { countThings, hardwareName, inWords, lineFor, lineOfAll, partLines } from "../src/light/parts";
import { testRows, verdict } from "../src/light/questions";
import { hiddenAt, layMarks, storyOf } from "../src/light/story";
import { talkOf } from "../src/light/talk";

const TROLLEY = `
param deck_l = 200 range 120..300 "Deck: how long the board is, mm"
param cam_tilt = 30 range 15..45 "Camera uptilt (degrees)"
part deck { label: "Deck"  group: "Body"  material: "Plywood"  body box(deck_l, 80, 6) }
part post_1 { label: "Post 1, left"  group: "Body"  material: "PETG"  at: (0, 0, 6)  body box(8, 8, 40) }
part post_2 { label: "Post 2, left"  group: "Body"  material: "PETG"  at: (60, 0, 6)  body box(8, 8, 40) }
component s_1 = lib.screw(M3, 12) { group: "Body"  at: (0, 0, 60) }
component s_2 = lib.screw(M3, 12) { group: "Body"  at: (60, 0, 60) }
part leg_l { label: "Left leg"  group: "Leg left"  material: "PETG"  body box(10, 10, 50, at: (0, 90, 0)) }
part leg_r { label: "Right leg"  group: "Leg right"  material: "PETG"  body box(10, 10, 50, at: (0, -90, 0)) }
part flag { material: "PETG"  body box(20, 2, 20, at: (0, 0, 100)) }
`;
const trolley = () => evaluate(TROLLEY);

const item = (o: Partial<CheckItem>): CheckItem => ({ id: "x", category: "fit", title: "t", detail: "d", status: "pass", ...o }) as CheckItem;
const report = (items: CheckItem[]) => ({ items }) as unknown as CheckReport;

describe("the parts list", () => {
  it("groups the parts, puts alike ones on one line and the fasteners last", () => {
    const l = partLines(trolley());
    expect(l.map((x) => x.name)).toEqual(["Body", "Leg left", "Leg right", "Flag"]);
    expect(l[0].kids.map((k) => k.name)).toEqual(["Deck", "Post, left", "2 screws"]);
    expect(countThings(l[0].kids[1].ids)).toBe(2);
    // a group of one part is that part
    expect(l[1].kids).toEqual([]);
    expect(l[1].note).toBe("Left leg");
  });

  it("finds the line of a picked solid, and the one whose parts are all picked", () => {
    const m = trolley();
    const l = partLines(m);
    expect(lineFor(l, "post_2")?.line.name).toBe("Post, left");
    expect(lineFor(l, "post_2")?.group?.name).toBe("Body");
    expect(lineOfAll(l, ["post_1", "post_2"])?.name).toBe("Post, left");
    expect(lineOfAll(l, ["post_1", "deck"])).toBeNull();
  });

  it("counts a bought part once, however many solids it is drawn with", () => {
    expect(countThings(["motor", "motor.shaft", "motor.bell", "s#1", "s#2"])).toBe(3);
  });

  it("names fasteners by the kinds there are", () => {
    const f = (libKind: string) => ({ libKind }) as never;
    expect(hardwareName([f("screw")])).toBe("1 screw");
    expect(hardwareName([f("screw"), f("nut")])).toBe("2 screws and nuts");
    expect(hardwareName([f("screw"), f("nut"), f("washer")])).toBe("3 screws, nuts and washers");
    expect(hardwareName([f("screw"), f("nut"), f("washer"), f("insert")])).toBe("4 screws and other fixings");
  });

  it("says a part's name as the list does, and leaves pins and plain words alone", () => {
    const say = inWords(trolley().parts);
    expect(say("post_1 hits deck as it moves")).toBe("Post 1, left hits deck as it moves");
    expect(say("post_1.POS is loose, other_1 is not")).toBe("post_1.POS is loose, other_1 is not");
  });

  it("tells how a part is made, its size and its weight", () => {
    const m = trolley();
    const deck = m.parts.find((p) => p.id === "deck")!;
    const mesh = (h: string) => (h === deck.hash ? ({ volume: 96000, bbox: [[0, 0, 0], [200, 80, 6]] } as never) : undefined);
    const f = factsFor(m, ["deck"], mesh);
    expect(f.find((x) => x.label === "Size")?.text).toBe("200 × 80 × 6 mm");
    expect(f.some((x) => x.label === "Made")).toBe(true);
    expect(f.some((x) => x.label === "Weighs")).toBe(true);
  });
});

describe("the story strip", () => {
  const s = storyOf(trolley());

  it("is one step for each group, several legs being one, screws after what they hold", () => {
    expect(s.steps.map((x) => x.name)).toEqual(["Body", "Legs", "Other parts"]);
    expect(s.order.slice(0, 5)).toEqual(["deck", "post_1", "post_2", "s_1", "s_2"]);
  });

  it("gives every name room, and drops the smallest step's first when there is not enough", () => {
    const wide = layMarks(s, 74);
    expect(wide.every((m) => m.named)).toBe(true);
    for (let i = 1; i < wide.length; i++) expect((wide[i].at - wide[i - 1].at) * 74).toBeGreaterThan(wide[i - 1].name.length);
    const tight = layMarks(s, 20);
    expect(tight.filter((m) => !m.named).map((m) => m.name)).toEqual(["Other parts"]);
    expect(tight.every((m) => m.at >= 0 && m.at <= 1)).toBe(true);
  });

  it("hides what comes after the point it is at, never everything, and nothing at the end", () => {
    const marks = layMarks(s, 74);
    expect(hiddenAt(s, marks, 0)).toHaveLength(s.order.length - 1);
    expect(hiddenAt(s, marks, marks[1].at)).toEqual(["leg_l", "leg_r", "flag"]);
    expect(hiddenAt(s, marks, marks[2].at)).toEqual(["flag"]);
    expect(hiddenAt(s, marks, 1)).toEqual([]);
    let last = s.order.length;
    for (let f = 0; f <= 1; f += 0.01) {
      const n = hiddenAt(s, marks, f).length;
      expect(n).toBeLessThanOrEqual(last);
      last = n;
    }
  });
});

describe("where a size came from", () => {
  const v = (ts: number, author: string, wall: number) => ({ ts, author, source: `param wall = ${wall} range 1..9 "Wall"\nparam h = 40` }) as never;
  const src = (wall: number) => `param wall = ${wall} range 1..9 "Wall"\nparam h = 40`;

  it("is the version that wrote the value it has now", () => {
    expect(sizeOrigins(src(3), [v(1, "claude", 2), v(2, "you", 3)]).get("wall")).toBe("you");
    expect(sizeOrigins(src(3), [v(1, "claude", 2), v(2, "you", 3)]).get("h")).toBe("claude");
    expect(sizeOrigins(src(4), [v(1, "you", 2), v(2, "claude", 4), v(3, "you", 4)]).get("wall")).toBe("claude");
  });

  it("is the person when no version has it yet, and the start again when it is put back", () => {
    expect(sizeOrigins(src(5), [v(1, "claude", 2)]).get("wall")).toBe("you");
    expect(sizeOrigins(src(2), [v(1, "claude", 2), v(2, "you", 3)]).get("wall")).toBe("claude");
  });
});

describe("the Test room's questions", () => {
  it("says not tested where nothing ran, and never yes by default", () => {
    const rows = testRows(report([]));
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.answer === "not-tested")).toBe(true);
    expect(verdict(rows).tone).toBe("warn");
    expect(testRows(null).every((r) => r.answer === "not-tested")).toBe(true);
  });

  it("answers no for a failure and puts it first, yes with things to look at for warnings", () => {
    const rows = testRows(report([item({ id: "a", status: "warn", title: "tight" }), item({ id: "b", status: "fail", title: "hits", parts: ["p"] }), item({ id: "c" }), item({ id: "d", category: "process", status: "warn" }), item({ id: "e", category: "process" })]));
    expect(rows[0]).toMatchObject({ answer: "no", why: "hits", parts: ["p"] });
    expect(rows[0].findings.map((f) => f.id)).toEqual(["b", "a"]);
    expect(rows[1]).toMatchObject({ answer: "yes", tested: 2 });
    expect(verdict(rows)).toMatchObject({ tone: "fail", text: "1 to fix" });
  });
});

describe("the bubble over the ask line", () => {
  const user = { kind: "user", id: "u", text: "x", ts: 0 } as ChatItem;
  it("says what Claude is doing, then what it said", () => {
    const tool = { kind: "tool", id: "t", toolUseId: "q", name: "edit", status: "running", title: "Adding the hook" } as ChatItem;
    expect(talkOf([user, tool], true)).toMatchObject({ doing: "Adding the hook", steps: 1 });
    const said = { kind: "assistant", id: "a", text: "Done.", thinking: "", streaming: false } as ChatItem;
    expect(talkOf([user, tool, said], false)).toMatchObject({ doing: "", text: "Done.", id: "a" });
  });

  it("shows a choice until it is made, and nothing before anything is asked", () => {
    const choice = { kind: "choice", id: "c", toolUseId: "q", question: "Which?", options: [] } as ChatItem;
    expect(talkOf([user, choice], false)?.choice).toBeTruthy();
    expect(talkOf([user, { ...choice, chosen: "A" } as ChatItem], false)?.choice).toBeNull();
    expect(talkOf([], false)).toBeNull();
  });
});

describe("Export", () => {
  it("offers printing for a printed design and always a CAD file, a picture and the project", () => {
    const ids = waysOut(trolley()).map((w) => w.id);
    expect(ids[0]).toBe("3mf-plate");
    expect(ids).toEqual(expect.arrayContaining(["step", "png", "project"]));
    expect(ids.length).toBeLessThan(7);
  });
});

describe("sizes typed on the ask line", () => {
  const vocab = vocabOf(trolley());
  it("go by the words the size is shown with, as well as its name in the design", () => {
    expect(parseQuick("camera uptilt 35", vocab)).toMatchObject({ k: "param", name: "cam_tilt", value: 35 });
    expect(parseQuick("deck 180", vocab)).toMatchObject({ k: "param", name: "deck_l", value: 180 });
    expect(parseQuick("cam_tilt 20", vocab)).toMatchObject({ k: "param", name: "cam_tilt", value: 20 });
  });
});
