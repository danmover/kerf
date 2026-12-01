// The box beside the pointer while sketching (ui/sketch/entry.ts): typing into its fields, Tab between them, what
// a typed length or angle holds, a rectangle's typed sizes, and a line lining up with another as it is drawn.

import { describe, expect, it } from "vitest";
import { alongRay, angleStatement, entryKey, entryNum, entryTyped, lineTarget, lineUp, newEntry, normAngle, rectTarget, tangentUp, type Entry } from "../src/ui/sketch/entry";
import { evaluate } from "../src/lang/evaluator";
import { Projector, positionsOf, snapAt } from "../src/ui/sketch/geom";

const keys = (e: Entry, ...ks: string[]) => ks.reduce((x, k) => entryKey(x, k) ?? x, e);
const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

describe("the length and angle box", () => {
  it("types into the field that has the keys, Tab moves on, Backspace takes back", () => {
    let e = keys(newEntry("line"), "2", "5", ".", "5");
    expect(entryNum(e, "len")).toBe(25.5);
    e = keys(e, "Tab", "-", "3", "0");
    expect(e.at).toBe(1);
    expect(entryNum(e, "ang")).toBe(-30);
    // Tab again goes back round; Shift+Tab the other way
    expect(entryKey(e, "Tab")!.at).toBe(0);
    expect(entryKey(e, "Tab", true)!.at).toBe(0);
    // Backspace empties the field, then steps back into the one before
    e = keys(e, "Backspace", "Backspace", "Backspace");
    expect(entryNum(e, "ang")).toBeUndefined();
    expect(e.values.ang).toBeUndefined();
    e = keys(e, "Backspace");
    expect(e.at).toBe(0);
    // a key the box doesn't take is left for the sketch's own keys
    expect(entryKey(e, "l")).toBeNull();
    // only an angle goes below zero, and one point per number
    expect(entryKey(newEntry("line"), "-")).toBeNull();
    expect(entryNum(keys(newEntry("rect"), "1", ".", ".", "5"), "w")).toBe(1.5);
  });

  it("takes both sizes the older way too: 40,25 and 40x25", () => {
    for (const sep of [",", "x"]) {
      const e = keys(newEntry("rect"), "4", "0", sep, "2", "5");
      expect([entryNum(e, "w"), entryNum(e, "h")]).toEqual([40, 25]);
    }
    // a circle has one field: Tab is not the box's
    expect(entryKey(newEntry("circle"), "Tab")).toBeNull();
    expect(entryTyped(newEntry("circle"))).toBe(false);
    expect(entryTyped(keys(newEntry("circle"), "8"))).toBe(true);
    // zero is no size
    expect(entryNum(keys(newEntry("circle"), "0"), "d")).toBeUndefined();
  });

  it("holds a typed length or angle while the pointer gives the rest", () => {
    // nothing typed: to the pointer
    close(lineTarget([0, 0], [3, 4], null).end, [3, 4]);
    // the length holds, the pointer gives the way
    const len = lineTarget([1, 1], [1, 11], keys(newEntry("line"), "2", "5"));
    close(len.end, [1, 26]);
    expect(len.ang).toBeCloseTo(90, 9);
    // the angle holds, the pointer gives how far along it
    const ang = lineTarget([0, 0], [10, 3], keys(newEntry("line"), "Tab", "4", "5"));
    close(ang.end, [6.5, 6.5]);
    expect(ang.len).toBeCloseTo(13 / Math.SQRT2, 9);
    // both: the end is settled, wherever the pointer is
    close(lineTarget([0, 0], [-50, 2], keys(newEntry("line"), "1", "0", "Tab", "-", "9", "0")).end, [0, -10]);
    // pointing back past the start along a typed angle draws nothing, not a line the other way
    expect(lineTarget([0, 0], [-5, 0], keys(newEntry("line"), "Tab", "0")).len).toBe(0);
  });

  it("writes a typed angle as level, upright, or its angle from the x axis", () => {
    expect(angleStatement("l3", 0)).toBe("horizontal l3");
    expect(angleStatement("l3", 180)).toBe("horizontal l3");
    expect(angleStatement("l3", -90)).toBe("vertical l3");
    expect(angleStatement("l3", 270)).toBe("vertical l3");
    expect(angleStatement("l3", 30)).toBe("angle x_axis, l3 = 30");
    expect(angleStatement("l3", 210)).toBe("angle x_axis, l3 = -150");
    expect(normAngle(540)).toBe(180);
    expect(normAngle(-180)).toBe(180);
  });

  it("gives the solver the line it was drawn as: a typed 210° line keeps its way round", () => {
    const m = evaluate(`design "t"
sketch s {
  line l1 = (0, 0) -> (-8, -5)
  coincident l1.start, origin
  length l1 = 10
  ${angleStatement("l1", 210)}
}
`);
    expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const sk = m.sketches[0];
    const end = sk.points.find((p) => p.id === "l1.end")!;
    expect(end.x).toBeCloseTo(10 * Math.cos((210 * Math.PI) / 180), 3);
    expect(end.y).toBeCloseTo(10 * Math.sin((210 * Math.PI) / 180), 3);
    expect(sk.dof).toBe(0);
  });

  it("holds a rectangle's typed width or height, from a corner or the centre", () => {
    const e = keys(newEntry("rect"), "4", "0");
    const r = rectTarget([0, 0], [-7, 9], e);
    close(r.corner, [-40, 9]);
    expect([r.w, r.h]).toEqual([40, 9]);
    const c = rectTarget([0, 0], [3, -3], keys(newEntry("crect"), "Tab", "2", "0"), true);
    close(c.corner, [3, -10]);
    expect([c.w, c.h]).toEqual([6, 20]);
  });
});

describe("lining up while drawing", () => {
  const slant = { id: "l1", a: [0, 0] as [number, number], b: [10, 10] as [number, number] };
  it("runs with a nearby line's direction, or square to it, within a couple of degrees", () => {
    const par = lineUp([20, 0], [30, 10.3], [slant]);
    expect(par?.rel).toBe("parallel");
    expect(par?.id).toBe("l1");
    close(par!.dir, [Math.SQRT1_2, Math.SQRT1_2]);
    // the other way along it
    close(lineUp([20, 0], [10, -10.2], [slant])!.dir, [-Math.SQRT1_2, -Math.SQRT1_2]);
    const per = lineUp([20, 0], [10.2, 10], [slant]);
    expect(per?.rel).toBe("perpendicular");
    close(per!.dir, [-Math.SQRT1_2, Math.SQRT1_2]);
    // too far off either
    expect(lineUp([20, 0], [30, 14], [slant])).toBeNull();
  });

  it("leaves level and upright lines to horizontal and vertical", () => {
    expect(lineUp([0, 5], [10, 5.1], [{ id: "l2", a: [0, 0], b: [10, 0] }])).toBeNull();
    expect(lineUp([0, 0], [0, 0], [slant])).toBeNull();
  });

  it("runs on smoothly from the end of an arc, either way along it", () => {
    const arc = { id: "a1", c: [0, 0] as [number, number] };
    const on = tangentUp([10, 0], [10.2, 10], [arc]);
    expect(on?.id).toBe("a1");
    close(on!.dir, [0, 1]);
    close(tangentUp([10, 0], [10.3, -10], [arc])!.dir, [0, -1]);
    expect(tangentUp([10, 0], [15, 5], [arc])).toBeNull();
    // the end then sits on that way, as far along as the pointer
    close(alongRay([10, 0], [0, 1], [10.2, 10]), [10, 10]);
    close(alongRay([10, 0], [0, 1], [11, -4]), [10, 0]);
  });
});

describe("snapping while drawing", () => {
  // a flat view straight down on XY: 10 px to the millimetre, y up the screen
  const api = { toScreen: (p: number[]) => ({ x: 500 + p[0] * 10, y: 500 - p[1] * 10, front: true }), rayAt: (x: number, y: number) => ({ o: [(x - 500) / 10, (500 - y) / 10, 100] as [number, number, number], d: [0, 0, -1] as [number, number, number] }) };
  const sketch = (body: string) => {
    const m = evaluate(`design "t"\nsketch s {\n  plane: XY\n${body}\n}\n`);
    const sk = m.sketches[0];
    return { sk, P: positionsOf(sk), proj: new Projector(api, sk.frame) };
  };
  const at = (x: number, y: number) => ({ px: { x: 500 + x * 10, y: 500 - y * 10 }, raw: [x, y] as [number, number] });

  it("snaps where two curves cross, onto both", () => {
    const { sk, P, proj } = sketch("  circle c1 = (30, 3), d: 12");
    const c = at(35.3, 0.2);
    const sn = snapAt(sk, P, proj, c.px, c.raw);
    expect([sn.on, sn.on2].sort()).toEqual(["c1", "x_axis"]);
    close(sn.p, [30 + Math.sqrt(27), 0]);
    expect(sn.label).toBe("where c1 meets x_axis");
  });

  it("snaps to the quarter points of a circle, and of an arc only along its sweep", () => {
    const { sk, P, proj } = sketch("  circle c1 = (0, 20), d: 10\n  arc a1 = (40, 20) -> (30, 20), center: (35, 20)");
    const top = snapAt(sk, P, proj, at(0.2, 25.3).px, at(0.2, 25.3).raw);
    expect(top.on).toBe("c1");
    expect(top.quad).toEqual({ centre: sk.curves.find((q) => q.id === "c1")!.pts[0], way: "v" });
    expect(top.label).toBe("top of c1");
    close(top.p, [0, 25]);
    const right = snapAt(sk, P, proj, at(5.2, 20.3).px, at(5.2, 20.3).raw);
    expect(right.quad?.way).toBe("h");
    // the arc runs over the top from (40, 20) to (30, 20): its top is a quarter point, its bottom is not on it
    const arcTop = snapAt(sk, P, proj, at(35.1, 25.2).px, at(35.1, 25.2).raw);
    expect(arcTop.label).toBe("top of a1");
    const below = snapAt(sk, P, proj, at(35, 14.8).px, at(35, 14.8).raw);
    expect(below.quad).toBeUndefined();
  });
});
