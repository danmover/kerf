// Extruding some of a sketch's closed regions (extrude(region:) in sketch/fns.ts), named by a curve along each one's
// outline, and the feature the sketch editor writes for them (sketch/edits.ts addFeature with region).

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { addFeature, regionRef } from "../src/sketch/edits";

const SK = `design "t"
sketch s1 {
  plane: XY
  line l1 = (0, 0) -> (40, 0)
  line l2 = l1.end -> (40, 25)
  line l3 = l2.end -> (0, 25)
  line l4 = l3.end -> l1.start
  circle c1 = (20, 12.5), d: 8
  circle c2 = (70, 10), d: 10
}
`;
const regionsOf = (m: ReturnType<typeof evaluate>, part = 0) => (m.parts[part].recipe.base as unknown as { regions: { outer: { k: string; c?: number[] }[]; holes: unknown[] }[] }).regions;
const errors = (m: ReturnType<typeof evaluate>) => m.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

describe("extruding some regions of a sketch", () => {
  it("takes every region without region:, and only the named ones with it", () => {
    expect(regionsOf(evaluate(SK + "part a { body extrude(s1, 5) }"))).toHaveLength(2);
    const plate = evaluate(SK + "part a { body extrude(s1, 5, region: s1.l3) }");
    expect(errors(plate)).toEqual([]);
    const r = regionsOf(plate);
    expect(r).toHaveLength(1);
    // the plate keeps its hole
    expect(r[0].holes).toHaveLength(1);
    const disc = regionsOf(evaluate(SK + "part a { body extrude(s1, 5, region: s1.c2) }"));
    expect(disc).toHaveLength(1);
    expect(disc[0].outer[0].c).toEqual([70, 10]);
    expect(regionsOf(evaluate(SK + "part a { body extrude(s1, 5, region: [s1.c2, s1.l1]) }"))).toHaveLength(2);
    // with a taper (made as an extrusion of the profile), and revolved
    expect(errors(evaluate(SK + "part a { body extrude(s1, 5, taper: 3, region: s1.c2) }"))).toEqual([]);
    expect(errors(evaluate(SK + "part a { body revolve(s1, axis: s1.x_axis, angle: 90, region: s1.c2) }"))).toEqual([]);
  });

  it("takes the face in a hole when its outline is named", () => {
    const plug = evaluate(SK + "part a { body extrude(s1, 5, region: s1.c1) }");
    expect(errors(plug)).toEqual([]);
    const r = regionsOf(plug);
    expect(r).toHaveLength(1);
    expect(r[0].outer[0].c).toEqual([20, 12.5]);
    expect(r[0].holes).toHaveLength(0);
    // a whole sketch leaves it out: the plate keeps its hole
    expect(evaluate(SK).sketches[0].profile.holeFills.map((f) => f.curves)).toEqual([["c1"]]);
  });

  it("says why a curve does not name a region", () => {
    const loose = SK.replace("  circle c2", "  line l9 = (100, 0) -> (110, 0)\n  circle c2");
    expect(errors(evaluate(loose + "part a { body extrude(s1, 5, region: s1.l9) }"))[0]).toMatch(/s1\.l9 is not along the outline of a closed region/);
    expect(errors(evaluate(SK + "part a { body extrude(s1, 5, region: 3) }"))[0]).toMatch(/region: should be a curve of sketch s1/);
    // a revolve that would cross its axis with every region is fine with the one that does not
    const across = SK.replace("  circle c2", "  circle c3 = (0, 50), d: 10\n  circle c2");
    expect(errors(evaluate(across + "part a { body revolve(s1, axis: s1.y_axis) }"))[0]).toMatch(/crosses the axis/);
    expect(errors(evaluate(across + "part a { body revolve(s1, axis: s1.y_axis, region: s1.c2) }"))).toEqual([]);
  });

  it("writes the regions picked into the feature, by a curve of each", () => {
    const m = evaluate(SK);
    const sk = m.sketches[0];
    const r = addFeature(SK, sk, { kind: "extrude", op: "new", depth: 12, region: [regionRef(sk, "c2")] });
    expect(r.src).toContain("body extrude(s1, 12, region: s1.c2)");
    const two = addFeature(SK, sk, { kind: "extrude", op: "new", depth: 3, reverse: true, region: [regionRef(sk, "c2"), regionRef(sk, "l1")] });
    expect(two.src).toContain("extrude(s1, 3, reverse: true, region: [s1.c2, s1.l1])");
    expect(errors(evaluate(two.src))).toEqual([]);
  });
});
