// The bar over the 3D view (app/toolbar.ts): every tool reached in two clicks or one key, the modes and groups, the
// person's own bar, the order the bar takes from what is picked, the next-step slot, and a film for every tool.

import { describe, expect, it } from "vitest";
import { KEY_COMMANDS, effectiveKeys } from "../src/app/keymap";
import { BAR_BY_ID, BAR_TOOLS, DEFAULT_BAR, MODE_IDS, addHabit, barItems, cleanBar, modeForTask, modeTools, nextStep, reachOf, toolFromText, viewTools, type BarContext, type NextContext } from "../src/app/toolbar";
import { hasPreview, sceneSizes } from "../src/ui/toolbar/previewArt";

const keys = effectiveKeys({});
const keyed = (cmd: string) => (keys.get(cmd)?.length ?? 0) > 0;
const none: BarContext = { inSketch: false, parts: 0, edges: 0 };
const ids = (items: ReturnType<typeof barItems>) => items.map((i) => (i.kind === "tool" ? i.id : i.kind === "group" ? `[${i.top}]` : "|"));

describe("the bar's tools", () => {
  it("reaches every tool in two clicks or one key", () => {
    const far: string[] = [];
    for (const t of BAR_TOOLS) {
      const r = reachOf(t.id, keyed);
      if (!(r.clicks <= 2 || r.key)) far.push(`${t.id} (${r.clicks} clicks, no key)`);
      // and every tool is on some bar at all
      expect(r.clicks, t.id).toBeLessThan(Infinity);
    }
    expect(far).toEqual([]);
  });

  it("gives each tool in a flyout a key of its own, since its button may show another", () => {
    for (const t of BAR_TOOLS.filter((x) => x.group)) expect(!!t.sketchKey || (!!t.key && keyed(t.key)), t.id).toBe(true);
  });

  it("names real key commands, each for one tool", () => {
    const known = new Set(KEY_COMMANDS.map((c) => c.id));
    const used = BAR_TOOLS.filter((t) => t.key).map((t) => t.key!);
    for (const k of used) expect(known.has(k), k).toBe(true);
    expect(new Set(used).size).toBe(used.length);
    // the sketch's letters: shared only by tools that share a button (R cycles the rectangles, C the round ones)
    const byKey = new Map<string, string[]>();
    for (const t of BAR_TOOLS.filter((x) => x.sketchKey)) byKey.set(t.sketchKey!, [...(byKey.get(t.sketchKey!) ?? []), t.id]);
    for (const [k, list] of byKey) if (list.length > 1) expect(new Set(list.map((id) => BAR_BY_ID.get(id)!.group)).size, k).toBe(1);
  });

  it("keeps a group's tools together: one mode, one run of the bar", () => {
    const groups = new Map<string, typeof BAR_TOOLS>();
    for (const t of BAR_TOOLS) if (t.group) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
    for (const [g, list] of groups) {
      expect(list.length, g).toBeGreaterThan(1);
      expect(new Set(list.map((t) => t.modes.join())).size, g).toBe(1);
      expect(new Set(list.map((t) => t.section)).size, g).toBe(1);
    }
  });

  it("has unique ids, a label and a line on each, and a mode for each", () => {
    expect(new Set(BAR_TOOLS.map((t) => t.id)).size).toBe(BAR_TOOLS.length);
    for (const t of BAR_TOOLS) {
      expect(t.label.length, t.id).toBeGreaterThan(1);
      expect(t.label.length, t.id).toBeLessThanOrEqual(13);
      expect(t.hint.length, t.id).toBeGreaterThan(10);
      expect(t.modes.length, t.id).toBeGreaterThan(0);
    }
    // every mode has tools of its own
    for (const m of MODE_IDS) expect(modeTools(m).length, m).toBeGreaterThan(0);
  });

  it("has a film for every tool, drawing something all through its loop", () => {
    for (const t of BAR_TOOLS) {
      expect(hasPreview(t.id), t.id).toBe(true);
      for (const n of sceneSizes(t.id)) expect(n, t.id).toBeGreaterThan(0);
    }
  });
});

describe("laying a bar out", () => {
  it("starts Design with sketching and making, sections between dividers, no divider at either end", () => {
    const items = barItems("design", none);
    expect(ids(items)[0]).toBe("sketch.new");
    expect(items[0].kind).not.toBe("sep");
    expect(items[items.length - 1].kind).not.toBe("sep");
    for (let i = 1; i < items.length; i++) expect(items[i].kind === "sep" && items[i - 1].kind === "sep").toBe(false);
    // the box and the cylinder share a button; the first is on top until another is used
    expect(ids(items)).toContain("[box]");
    expect(ids(barItems("design", none, DEFAULT_BAR, { solid: "cylinder" }))).toContain("[cylinder]");
  });

  it("brings the tools for what is picked forward", () => {
    const parts = ids(barItems("design", { ...none, parts: 1 }));
    expect(parts.indexOf("[move]")).toBeLessThan(parts.indexOf("sketch.new"));
    const edges = ids(barItems("design", { ...none, edges: 2 }));
    expect(edges[0]).toBe("[fillet]");
  });

  it("shows the sketch tools only in a sketch, and the model's tools only outside one", () => {
    const inside = ids(barItems("sketch", { ...none, inSketch: true }));
    expect(inside).toContain("sk.line");
    expect(inside).toContain("sketch.finish");
    expect(inside).not.toContain("sketch.new");
    const outside = ids(barItems("sketch", none));
    expect(outside).toEqual(["sketch.new"]);
    expect(ids(barItems("design", { ...none, inSketch: true }))).not.toContain("[box]");
  });

  it("follows the person's own bar: order, tools taken off, pins on every mode", () => {
    const setup = cleanBar({ size: "touch", hidden: ["delete"], pinned: ["measure"], order: { design: ["hole", "sketch.new"] } });
    const items = ids(barItems("design", none, setup));
    expect(items[0]).toBe("measure");
    expect(items[1]).toBe("|");
    expect(items[2]).toBe("hole");
    expect(items).not.toContain("delete");
    // pinned shows on another mode too, once
    const make = ids(barItems("make", none, setup));
    expect(make[0]).toBe("measure");
    expect(ids(barItems("inspect", none, setup)).filter((x) => x === "measure")).toHaveLength(1);
    // a view control taken off leaves the view's run
    expect(viewTools(cleanBar({ hidden: ["turntable"] }))).not.toContain("turntable");
    // reached in one click when pinned
    expect(reachOf("cam", keyed, setup).clicks).toBe(2);
    expect(reachOf("cam", keyed, cleanBar({ pinned: ["cam"] })).clicks).toBe(1);
  });

  it("makes a stored bar safe", () => {
    const b = cleanBar({ size: "huge", hidden: ["nope", "box", "box", 3], pinned: Array.from({ length: 20 }, (_, i) => BAR_TOOLS[i].id), order: { design: ["sk.line", "hole"], wire: "x" } });
    expect(b.size).toBe("normal");
    expect(b.hidden).toEqual(["box"]);
    expect(b.pinned).toHaveLength(12);
    // a tool from another mode is not part of this mode's order
    expect(b.order.design).toEqual(["hole"]);
    expect(b.order.wire).toBeUndefined();
    expect(cleanBar(null)).toEqual({ size: "normal", hidden: [], pinned: [], order: {} });
  });

  it("puts each task layout's bar on its mode", () => {
    expect(modeForTask("model")).toBe("design");
    expect(modeForTask("simulate")).toBe("simulate");
    expect(modeForTask("wire")).toBe("wire");
    expect(modeForTask("make")).toBe("make");
  });
});

describe("the next step", () => {
  const ctx = (over: Partial<NextContext> = {}): NextContext => ({ ...none, closedOutline: false, extruding: false, faces: 0, last: null, ...over });

  it("offers what the picks call for first", () => {
    expect(nextStep(ctx({ inSketch: true, closedOutline: true }))).toBe("sk.extrude");
    expect(nextStep(ctx({ inSketch: true, closedOutline: true, extruding: true }))).toBeNull();
    expect(nextStep(ctx({ edges: 3 }))).toBe("fillet");
    expect(nextStep(ctx({ faces: 1 }))).toBe("hole");
    expect(nextStep(ctx({ parts: 2 }))).toBe("mate");
    expect(nextStep(ctx({ parts: 1 }))).toBe("move");
    expect(nextStep(ctx())).toBeNull();
  });

  it("then Claude's plan, then the person's habits, then what usually follows", () => {
    expect(nextStep(ctx({ last: "box" }))).toBe("fillet");
    expect(nextStep(ctx({ last: "box", plan: "shell" }))).toBe("shell");
    let h = {};
    h = addHabit(h, "box", "hole");
    expect(nextStep(ctx({ last: "box" }), h)).toBe("fillet");
    h = addHabit(h, "box", "hole");
    expect(nextStep(ctx({ last: "box" }), h)).toBe("hole");
    // the person's habit with edges: chamfers
    let e = addHabit({}, "edges", "chamfer");
    e = addHabit(e, "edges", "chamfer");
    expect(nextStep(ctx({ edges: 1 }), e)).toBe("chamfer");
    // never the tool just used, nor one that can't be used here
    expect(nextStep(ctx({ last: "fillet", edges: 1 }))).toBeNull();
    expect(nextStep(ctx({ inSketch: true, last: "box" }))).toBeNull();
  });

  it("keeps habits small", () => {
    let h = {};
    for (let i = 0; i < 60; i++) h = addHabit(h, `from${i}`, "box");
    expect(Object.keys(h).length).toBeLessThanOrEqual(40);
    let row = {};
    for (const t of BAR_TOOLS.slice(0, 20)) row = addHabit(row, "x", t.id);
    expect(Object.keys((row as Record<string, object>).x).length).toBeLessThanOrEqual(12);
  });

  it("reads the tool a step of Claude's plan is about", () => {
    expect(toolFromText("Fillet the lid's outside edges")).toBe("fillet");
    expect(toolFromText("Round off the corners")).toBe("fillet");
    expect(toolFromText("Drill the M3 holes for the lid")).toBe("hole");
    expect(toolFromText("Hollow out the case, 2 mm walls")).toBe("shell");
    expect(toolFromText("Make the drawings")).toBe("drawings");
    expect(toolFromText("Route the motor wiring")).toBe("wiring");
    expect(toolFromText("Check the brief")).toBeNull();
    expect(toolFromText("")).toBeNull();
  });
});
