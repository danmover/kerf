// A hole slid on its face (app/holePlace.ts): measured in from the face's edges along the part's own ways across it,
// in steps from the nearer edge, catching on the face's middle and on what lines up with it, or as typed; and what
// its pill says.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { slideFace, slideOn, slidWords, type LineUp, type SlideFace } from "../src/app/holePlace";
import { DRAG_STEPS, TURN_STEPS, dragStepFor, nextStep, snapAngle, stepFor, stepKey } from "../src/app/handleMath";

const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);
const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const r3 = (p: THREE.Vector3) => p.toArray().map((x) => Math.round(x * 1000) / 1000 + 0);

/** A rectangle's outline (its four sides as pairs of points) from corner a to corner b, on the plane z. */
function rect(x0: number, y0: number, x1: number, y1: number, z: number): number[] {
  const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  return c.flatMap(([x, y], i) => [x, y, z, c[(i + 1) % 4][0], c[(i + 1) % 4][1], z]);
}

/** A plate's top, 60 by 40, at z 10, slid from its middle. */
const plate = (lineUps: LineUp[] = []): SlideFace => slideFace(rect(-30, -20, 30, 20, 10), Z, v(0, 0, 10), [X, Y, Z], lineUps)!;

describe("a hole slid on its face", () => {
  it("measures the face along the part's ways across it, from where the slide began", () => {
    const f = plate();
    expect(r3(f.axes[0])).toEqual([1, 0, 0]);
    expect(r3(f.axes[1])).toEqual([0, 1, 0]);
    expect(f.edges).toEqual([[-30, 30], [-20, 20]]);
    expect(f.names).toEqual(["X", "Y"]);
    // a side face, facing along X: measured along Y and Z
    const side = rect(-20, 0, 20, 10, 30).map((_, i, r) => (i % 3 === 0 ? r[i + 2] : r[i - 1]));
    const sf = slideFace(side, X, v(30, 0, 5), [X, Y, Z])!;
    expect(sf.names).toEqual(["Y", "Z"]);
    expect(sf.edges).toEqual([[-20, 20], [-5, 5]]);
    // a face facing down is measured the same ways, along +Y still
    const under = slideFace(rect(-30, -20, 30, 20, 0), v(0, 0, -1), v(5, 5, 0), [X, Y, Z])!;
    expect(r3(under.axes[0])).toEqual([1, 0, 0]);
    expect(r3(under.axes[1])).toEqual([0, 1, 0]);
    expect(under.edges).toEqual([[-35, 25], [-25, 15]]);
    expect(slideFace([], Z, v(0, 0, 0), [X, Y, Z])).toBeNull();
  });

  it("steps in from the nearer edge each way, and puts the dimension lines' far ends on those edges", () => {
    const s = slideOn(plate(), v(-17.3, 12.6, 10), 1, "step", 0);
    // 12.7 in from the left edge, 7.4 down from the far one: whole millimetres
    expect(s.ins).toEqual([13, 7]);
    expect(r3(s.at)).toEqual([-17, 13, 10]);
    expect(r3(s.from[0])).toEqual([-30, 13, 10]);
    expect(r3(s.from[1])).toEqual([-17, 20, 10]);
    expect(slidWords(s)).toBe("X 13 mm, Y 7 mm in from the edges");
    // Shift: tenths of the step; Ctrl: as it is
    expect(slideOn(plate(), v(-17.34, 12.66, 10), 1, "fine", 0).ins).toEqual([12.7, 7.3]);
    expect(slideOn(plate(), v(-17.3456, 12.6, 10), 1, "free", 0).ins[0]).toBeCloseTo(12.654, 6);
  });

  it("stops at the face's edges while dragged, and takes a typed distance as it is", () => {
    const past = slideOn(plate(), v(-35, 3, 10), 1, "step", 0);
    expect(past.ins[0]).toBe(0);
    expect(r3(past.at)).toEqual([-30, 3, 10]);
    const typed = slideOn(plate(), v(-17.3, 12.6, 10), 1, "step", 0, [8.5, null]);
    expect(typed.ins).toEqual([8.5, 7]);
    expect(r3(typed.at)).toEqual([-21.5, 13, 10]);
    expect(typed.caught).toEqual([null, null]);
  });

  it("catches on the face's middle", () => {
    const s = slideOn(plate(), v(0.4, -0.3, 10), 5, "step", 1);
    expect(r3(s.at)).toEqual([0, 0, 10]);
    expect(slidWords(s)).toBe("X 30 mm, Y 20 mm in from the edges · in the face's middle");
    const one = slideOn(plate(), v(0.4, 7.2, 10), 1, "step", 1);
    expect(slidWords(one)).toBe("X 30 mm, Y 13 mm in from the edges · half way across");
  });

  it("lines up with a hole in the part above, on its axis or in line one way, and not with one facing across", () => {
    const rim: LineUp = { c: v(10.3, 5.6, 30), r: 3, n: v(0, 0, -1), what: "Bracket's Ø6 rim" };
    const side: LineUp = { c: v(-12, -8, 40), r: 3, n: X, what: "Arm's Ø6 rim" };
    const f = plate([rim, side]);
    const on = slideOn(f, v(10.9, 5.1, 10), 1, "step", 1);
    expect(r3(on.at)).toEqual([10.3, 5.6, 10]);
    expect(slidWords(on)).toBe("X 19.7 mm, Y 14.4 mm in from the edges · on the axis of Bracket's Ø6 rim");
    // in line one way only, stepping the other
    const one = slideOn(f, v(10.5, -8.2, 10), 1, "step", 1);
    expect(r3(one.at)).toEqual([10.3, -8, 10]);
    expect(slidWords(one)).toBe("X 19.7 mm, Y 12 mm in from the edges · in line with Bracket's Ø6 rim");
    // Shift passes catches by
    expect(slideOn(f, v(10.9, 5.1, 10), 1, "fine", 1).caught).toEqual([null, null]);
    expect(f.catches[0].map((c) => c.what)).not.toContain("in line with Arm's Ø6 rim");
    // a part's middle lines up any way; one well off the face does not
    const g = plate([{ c: v(-8, 4, 50), r: 0, what: "Lid's middle" }, { c: v(80, 4, 50), r: 0, what: "Far's middle" }]);
    expect(slidWords(slideOn(g, v(-8.4, 4.3, 10), 1, "step", 1))).toBe("X 22 mm, Y 16 mm in from the edges · in line with Lid's middle");
    expect(g.catches[0].map((c) => c.what)).not.toContain("in line with Far's middle");
    // a hole in a part's middle is caught as the hole, its middle (a hair off, as a rim's centre is) left out
    const h = plate([{ c: v(6, 4, 30), r: 2, n: Z, what: "Lid's Ø4 rim" }, { c: v(6.004, 3.997, 32), r: 0, what: "Lid's middle" }]);
    expect(slidWords(slideOn(h, v(6.4, 4.3, 10), 1, "step", 1))).toBe("X 24 mm, Y 16 mm in from the edges · on the axis of Lid's Ø4 rim");
  });

  it("measures a turned part along its own ways", () => {
    // the plate turned 30° about Z: its sides run along its own X and Y, not the world's
    const q = new THREE.Quaternion().setFromAxisAngle(Z, Math.PI / 6);
    const ax = [X, Y, Z].map((a) => a.clone().applyQuaternion(q));
    const corners = rect(-30, -20, 30, 20, 10);
    for (let i = 0; i < corners.length; i += 3) {
      const p = v(corners[i], corners[i + 1], corners[i + 2]).applyQuaternion(q);
      [corners[i], corners[i + 1], corners[i + 2]] = [p.x, p.y, p.z];
    }
    const f = slideFace(corners, Z, v(0, 0, 10), ax)!;
    expect(f.axes[0].dot(ax[0])).toBeCloseTo(1, 9);
    expect(f.edges[0][0]).toBeCloseTo(-30, 9);
    expect(f.edges[1][1]).toBeCloseTo(20, 9);
    const s = slideOn(f, v(-17.3, 12.6, 10).applyQuaternion(q), 1, "step", 0);
    expect(s.ins).toEqual([13, 7]);
    expect(r3(s.at)).toEqual(r3(v(-17, 13, 10).applyQuaternion(q)));
  });

  it("measures a sloping face along the part's way that lies on it, and across it up the slope", () => {
    // a ramp rising along Y: its normal is between Y and Z, so it is measured along X and up the slope
    const n = v(0, -1, 1).normalize();
    const f = slideFace([-10, 0, 0, 10, 0, 0, 10, 0, 0, 10, 10, 10, 10, 10, 10, -10, 10, 10, -10, 10, 10, -10, 0, 0], n, v(0, 5, 5), [X, Y, Z])!;
    expect(r3(f.axes[0])).toEqual([1, 0, 0]);
    expect(f.axes[1].dot(Y)).toBeGreaterThan(0);
    expect(f.axes[1].dot(n)).toBeCloseTo(0, 9);
    expect(f.edges[1][1] - f.edges[1][0]).toBeCloseTo(10 * Math.SQRT2, 9);
  });
});

describe("steps that are set", () => {
  it("takes the step set, or where none is, the one that suits the zoom", () => {
    expect(dragStepFor(1, 0)).toBe(stepFor(1));
    expect(dragStepFor(1, 2)).toBe(2);
    expect(dragStepFor(0.001, 25)).toBe(25);
  });

  it("goes finer and coarser through the steps, staying at the ends, from a step between them too", () => {
    expect(nextStep(DRAG_STEPS, 1, 1)).toBe(2);
    expect(nextStep(DRAG_STEPS, 1, -1)).toBe(0.5);
    expect(nextStep(DRAG_STEPS, 25, 1)).toBe(25);
    expect(nextStep(DRAG_STEPS, 0.1, -1)).toBe(0.1);
    // a zoom's step of 20 lies between 10 and 25
    expect(nextStep(DRAG_STEPS, 20, 1)).toBe(25);
    expect(nextStep(DRAG_STEPS, 20, -1)).toBe(10);
    expect(nextStep(TURN_STEPS, 15, 1)).toBe(30);
    expect(nextStep(TURN_STEPS, 15, -1)).toBe(5);
    expect(stepKey("]")).toBe(1);
    expect(stepKey("[")).toBe(-1);
    expect(stepKey("a")).toBeNull();
  });

  it("turns in the step set: 1° with Shift (a tenth of a degree with steps of 1°)", () => {
    expect(snapAngle(37, "step", 5)).toBe(35);
    expect(snapAngle(37, "step", 90)).toBe(0);
    expect(snapAngle(52, "step", 90)).toBe(90);
    expect(snapAngle(37.4, "fine", 5)).toBe(37);
    expect(snapAngle(37.44, "fine", 1)).toBe(37.4);
    expect(snapAngle(37, "step")).toBe(30);
  });
});
