// The sketch fillet and chamfer tools (ui/sketch/corner.ts): which corners they can take, the round or cut a size
// gives one, the size a drag gives, and that the statements they write round the profile.

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { cornerDefault, cornerFromPointer, cornerShape, cornerStatement, cornersOf } from "../src/ui/sketch/corner";
import { positionsOf } from "../src/ui/sketch/geom";

const plate = (more = "") => {
  const m = evaluate(`design "t"
sketch s1 {
  plane: XY
  line l1 = (0, 0) -> (40, 0)
  line l2 = l1.end -> (40, 25)
  line l3 = l2.end -> (0, 25)
  line l4 = l3.end -> l1.start
  line l5 = (60, 0) -> (60, 20) construction
  circle c1 = (20, 12.5), d: 8
${more}}
`);
  expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const sk = m.sketches[0];
  return { sk, P: positionsOf(sk) };
};
const close = (a: number[], b: number[], d = 6) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], d));

describe("corners for fillet and chamfer", () => {
  it("finds the four corners of a rectangle, not construction lines or circles", () => {
    const { sk, P } = plate();
    const cs = cornersOf(sk, P);
    expect(cs.map((c) => c.at.join(",")).sort()).toEqual(["0,0", "0,25", "40,0", "40,25"]);
    for (const c of cs) {
      expect(c.theta).toBeCloseTo(Math.PI / 2, 9);
      expect([...c.len].sort((a, b) => a - b)).toEqual([25, 40]);
      expect(c.by).toBeUndefined();
    }
    const c = cs.find((k) => k.at[0] === 40 && k.at[1] === 0)!;
    expect([...c.lines].sort()).toEqual(["l1", "l2"]);
    // a fifth of the shorter line on a round number; a chamfer a little less
    expect(cornerDefault(c, "fillet")).toBe(5);
    expect(cornerDefault(c, "chamfer")).toBe(3);
  });

  it("knows a corner that is rounded already, by its point or its two lines", () => {
    const { sk, P } = plate("  fillet l1.end = 3\n  chamfer l3, l4 = 2\n");
    const cs = cornersOf(sk, P);
    const at = (x: number, y: number) => cs.find((k) => k.at[0] === x && k.at[1] === y)!;
    expect(sk.constraints.find((q) => q.index === at(40, 0).by)?.kind).toBe("fillet");
    expect(sk.constraints.find((q) => q.index === at(0, 25).by)?.kind).toBe("chamfer");
    expect(at(0, 0).by).toBeUndefined();
  });

  it("rounds a square corner along an arc that meets both lines, and cuts one straight", () => {
    const { sk, P } = plate();
    const c = cornersOf(sk, P).find((k) => k.at[0] === 40 && k.at[1] === 0)!;
    const f = cornerShape(c, "fillet", 3);
    expect(f.fits).toBe(true);
    expect(f.back).toBeCloseTo(3, 9);
    // the arc's centre is 3 in from both lines, and every point of it 3 from there
    for (const p of f.pts) expect(Math.hypot(p[0] - 37, p[1] - 3)).toBeCloseTo(3, 9);
    close(f.pts[0], c.lines[0] === "l1" ? [37, 0] : [40, 3]);
    close(f.pts[f.pts.length - 1], c.lines[0] === "l1" ? [40, 3] : [37, 0]);
    const k = cornerShape(c, "chamfer", 4);
    expect(k.pts.length).toBe(2);
    expect(Math.hypot(k.pts[0][0] - k.pts[1][0], k.pts[0][1] - k.pts[1][1])).toBeCloseTo(4 * Math.SQRT2, 9);
    // more than the shorter line has room for
    expect(cornerShape(c, "fillet", 26).fits).toBe(false);
  });

  it("sizes from the pointer: the round starts as far back along the lines as the pointer is from the corner", () => {
    const { sk, P } = plate();
    const c = cornersOf(sk, P).find((k) => k.at[0] === 0 && k.at[1] === 0)!;
    expect(cornerFromPointer(c, "fillet", [3, 4])).toBeCloseTo(5, 9);
    expect(cornerFromPointer(c, "chamfer", [3, 4])).toBeCloseTo(5, 9);
  });

  it("writes statements the sketch rounds its profile with, corners in a row sharing one size", () => {
    expect(cornerStatement("fillet", ["l1.end", "l2.end"], "3")).toBe("fillet l1.end, l2.end = 3");
    const { sk } = plate(`  ${cornerStatement("fillet", ["l1.end", "l2.end"], "3")}\n  ${cornerStatement("chamfer", ["l1.start"], "2")}\n`);
    expect(sk.profile.corners.length).toBe(3);
    expect(sk.profile.cornerIssues).toEqual([]);
  });
});
