// The opening a ducted fan's jet leaves by and the part of each vane that stands in it, read from shapes, and the
// vane's push that follows from them.

import { beforeAll, describe, expect, it } from "vitest";
import { bladeOf, boreOf, ductAt, endSpill, jetBend, jetExit, liftSlope, pushCoefficient, type Push, type Solid } from "../src/sim/mech/jetShape";
import { JetForces, type FanState, type JetVane } from "../src/sim/mech/forces";
import { Body, Solver, type V3 } from "../src/sim/mech/solver";
import { evaluate } from "../src/lang/evaluator";
import { buildPart, meshShape, solidVolume } from "../src/kernel/build";
import { resolveMechanism } from "../src/sim/mech/resolve";
import type { MeshEntry } from "../src/core/engine";
import { loadOC } from "./occt";

/** a ring about Z between two heights, its bore changing from r0 to r1; from and to: how much of the way round, in turns */
function ring(z0: number, z1: number, r0: number, r1: number, wall: number, from = 0, to = 1): Solid {
  const n = 96;
  const verts: number[] = [];
  const tri: number[] = [];
  const corner = (r: number, a: number, z: number) => verts.push(r * Math.cos(a), r * Math.sin(a), z);
  for (let i = 0; i <= n; i++) {
    const a = 2 * Math.PI * (from + ((to - from) * i) / n);
    corner(r0, a, z0);
    corner(r1, a, z1);
    corner(r1 + wall, a, z1);
    corner(r0 + wall, a, z0);
    if (i === n) break;
    const b = i * 4;
    for (let k = 0; k < 4; k++) {
      const p = b + k;
      const q = b + ((k + 1) % 4);
      tri.push(p, q, p + 4, q, q + 4, p + 4);
    }
  }
  return { verts, tri };
}

function box(min: V3, max: V3): Solid {
  const verts: number[] = [];
  for (let i = 0; i < 8; i++) verts.push(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
  const quad = (a: number, b: number, c: number, d: number) => [a, b, c, a, c, d];
  return { verts, tri: [quad(0, 2, 3, 1), quad(4, 5, 7, 6), quad(0, 1, 5, 4), quad(2, 6, 7, 3), quad(0, 4, 6, 2), quad(1, 3, 7, 5)].flat() };
}

const DOWN: V3 = [0, 0, -1];

describe("the opening a jet leaves by", () => {
  // a 70 mm fan whose housing ends at z = -40; its nozzle narrows to 57 mm at z = -100
  const housing = ring(-40, 0, 35, 35, 2);
  const nozzle = ring(-100, -42, 28.5, 35, 2);

  it("is the nozzle's own mouth, past the joint between it and the fan", () => {
    const e = jetExit(boreOf([housing, nozzle], [0, 0, 0], DOWN, 35), 40, 35)!;
    expect(e.s).toBeCloseTo(100, 0);
    expect(e.area / (Math.PI * 28.5 ** 2)).toBeCloseTo(1, 1);
  });

  it("does not move down to the ears that hold the vanes, which leave gaps between them", () => {
    const ears = [0, 0.25, 0.5, 0.75].map((f) => ring(-125, -100, 29, 29, 3, f, f + 0.14));
    expect(jetExit(boreOf([housing, nozzle, ...ears], [0, 0, 0], DOWN, 35), 40, 35)!.s).toBeCloseTo(100, 0);
  });

  it("is the fan's own when nothing carries the jet on", () => {
    const far = box([-60, -60, -200], [60, 60, -190]);
    expect(jetExit(boreOf([housing, far], [0, 0, 0], DOWN, 35), 40, 35)).toBeNull();
  });
});

describe("the part of a vane in the jet", () => {
  it("is its blade, without its hub, its pin or the horn outside the stream", () => {
    // hinge along X at z = 0, the jet along -Z out to 28 mm: a 24 mm blade from x = 10 to 32, a pin at its root, a horn outside
    const blade = box([10, -1, -18], [32, 1, 6]);
    const pin = box([4, -2, -2], [10, 2, 2]);
    const horn = box([40, -2, -30], [44, 2, 30]);
    const b = bladeOf([blade, pin, horn], [0, 0, 0], [1, 0, 0], DOWN, (s) => s <= 28)!;
    expect(b.chord).toBeCloseTo(24, 6);
    expect(b.span).toBeCloseTo(18, 0);
    expect(b.mid).toBeCloseTo(19, 0);
    // a quarter of the way back from its leading edge: that edge is 6 mm up the jet from the hinge
    expect(b.quarter).toBeCloseTo(0, 6);
    expect(bladeOf([horn], [0, 0, 0], [1, 0, 0], DOWN, (s) => s <= 28)).toBeNull();
  });

  it("knows a duct round it from open air", () => {
    const bore = boreOf([ring(-120, 0, 30, 30, 2)], [0, 0, 0], DOWN, 35);
    expect(ductAt(bore, 100)!.radius).toBeCloseTo(30, 1);
    expect(ductAt(bore, 130)).toBeNull();
  });
});

describe("what a vane pushes with", () => {
  const D2R = Math.PI / 180;
  const blade = (aspect: number, bend = 0): Push => ({ slope: liftSlope(aspect), spill: endSpill(aspect), bend });

  it("is what airflow runs of two plain wings give, one in the open and one standing on a wall", () => {
    // an 18 × 28 mm blade, 22 % thick, at 10°; the wall doubles its aspect ratio
    expect(pushCoefficient(10 * D2R, blade(0.647)) / 0.236).toBeGreaterThan(0.95);
    expect(pushCoefficient(10 * D2R, blade(0.647)) / 0.236).toBeLessThan(1.05);
    expect(pushCoefficient(10 * D2R, blade(1.294)) / 0.358).toBeGreaterThan(0.95);
    expect(pushCoefficient(10 * D2R, blade(1.294)) / 0.358).toBeLessThan(1.05);
  });

  it("falls by a third for four vanes that fill most of an open jet, as an airflow run of them gives", () => {
    // four 488 mm² blades under a 57 mm nozzle: 0.162 at 10° and 0.405 at 20°
    const v = blade(0.623, jetBend(4 * 488.4, 2547.5));
    expect(pushCoefficient(10 * D2R, v) / 0.1616).toBeGreaterThan(0.95);
    expect(pushCoefficient(10 * D2R, v) / 0.1616).toBeLessThan(1.05);
    expect(pushCoefficient(20 * D2R, v) / 0.4049).toBeGreaterThan(0.95);
    expect(pushCoefficient(20 * D2R, v) / 0.4049).toBeLessThan(1.05);
    expect(pushCoefficient(10 * D2R, v) / pushCoefficient(10 * D2R, blade(0.623))).toBeLessThan(0.72);
  });

  it("goes the other way when the vane turns the other way, and is a plain slope when the design gives one", () => {
    expect(pushCoefficient(-0.2, blade(0.6, 0.2))).toBeCloseTo(-pushCoefficient(0.2, blade(0.6, 0.2)), 12);
    expect(pushCoefficient(0.2, { slope: 1.5, spill: 0, bend: 0 })).toBeCloseTo(0.3, 12);
    // a blade with no ends in the stream has nothing to spill round them
    expect(endSpill(Infinity)).toBe(0);
  });

  it("is the jet's pressure at the opening on its blade", () => {
    const s = new Solver();
    s.gravity = [0, 0, 0];
    const unit = s.addBody(new Body("unit", 1, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0]));
    const at = 10 * (Math.PI / 180);
    const vane = (flow?: number): JetVane => ({ name: "v", body: unit, lp: [0.02, 0, -0.1], la: [1, 0, 0], lc: [0, -Math.sin(at), -Math.cos(at)], area: 4.88e-4, push: blade(0.623), ar: 0.623, flow, angle: 0, lift: 0, stalled: false });
    const fan: FanState = { thrust: 12.26, omega: 0, alpha: 0, drag: 0, J: 0, spin: 1, area: 2.83e-3 };
    const lift = (flow?: number) => {
      const v = vane(flow);
      s.add(new JetForces("jet", unit, [0, 0, 0], [0, 0, 1], [v], 0.5, 1, () => fan)).build(s, 1e-3, () => {});
      return Math.abs(v.lift);
    };
    // 2406 Pa out of a 57 mm nozzle; 2166 Pa over the fan's own area
    expect(lift(2.547e-3)).toBeCloseTo(2406 * 4.88e-4 * pushCoefficient(at, blade(0.623)), 3);
    expect(lift()).toBeCloseTo(2166 * 4.88e-4 * pushCoefficient(at, blade(0.623)), 3);
  });
});

describe("a fan with vanes in the design language", { timeout: 60_000 }, () => {
  beforeAll(loadOC, 60_000);

  /** a 64 mm fan blowing down a nozzle past two vanes, each a blade on a hub and a pin that reaches out of the jet */
  const design = (vaneZ: number, extra = "") => `design "Jet"
component edf = lib.bldc("xfly_edf_64_12b_3200kv") { at: (0, 0, 200), axis: Z }
part nozzle { material: "PETG"  body tube(76, 60, 60, at: (0, 0, 88)) }
${[1, -1].map((k, i) => `part vane${i + 1} { material: "PETG"
  body box(20, 2, 24, at: (${k * 19}, 0, ${vaneZ - 18}))
  body box(16, 6, 6, at: (${k * 40}, 0, ${vaneZ - 3}))
}`).join("\n")}
scenario "Blow" {
  mechanism: sim.mechanism(sim.free([edf, nozzle], name: "unit"), sim.pivot(vane1, on: "unit", at: (0, 0, ${vaneZ}), axis: X), sim.pivot(vane2, on: "unit", at: (0, 0, ${vaneZ}), axis: X), sim.jet(fan: edf, vanes: [vane1, vane2]${extra}))
  duration: 0.01s
}`;
  const cache = new Map<string, MeshEntry>();
  const resolved = (src: string) => {
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const geom = (h: string): MeshEntry | undefined => {
      if (!cache.has(h)) {
        const p = model.parts.find((x) => x.hash === h);
        if (!p) return undefined;
        const s = buildPart(p.recipe);
        cache.set(h, { preview: meshShape(s, "preview"), volume: solidVolume(s), bbox: s.boundingBox.bounds as [V3, V3], rev: 0 });
      }
      return cache.get(h);
    };
    const r = resolveMechanism(model.scenarios![0].spec, model, geom, true);
    if (!("mech" in r)) throw new Error(JSON.stringify(r));
    return r.mech;
  };

  it("takes the jet's speed from the nozzle and each vane's lift from the blade in the stream", () => {
    const m = resolved(design(75));
    const [v] = m.jets![0].vanes;
    expect(v.flow! / (Math.PI * 0.03 ** 2)).toBeCloseTo(1, 1);
    expect(v.area * 1e6).toBeCloseTo(24 * 20, -1);
    expect(v.ar).toBeCloseTo(20 / 24, 1);
    expect(v.push.slope).toBeCloseTo(liftSlope(v.ar), 6);
    // the two blades cover a third of the opening
    expect(v.push.bend).toBeCloseTo(jetBend(2 * v.area, v.flow!), 6);
    expect(Math.abs(v.cp[0]) * 1000).toBeCloseTo(19, 0);
    expect(v.cp[2] * 1000).toBeCloseTo(75, 0);
    expect(m.notes.join(" ")).toMatch(/in the open jet.*60 mm across/);
  });

  it("doubles the aspect ratio of a vane whose end runs close to the duct's wall", () => {
    const [v] = resolved(design(110)).jets![0].vanes;
    expect(v.ar).toBeCloseTo((2 * 20) / 24, 1);
    // the duct holds its jet straight
    expect(v.push.bend).toBe(0);
  });

  it("takes the opening from exit: when the design gives it", () => {
    const [v] = resolved(design(75, ", exit: 50")).jets![0].vanes;
    expect(v.flow!).toBeCloseTo(Math.PI * 0.025 ** 2, 6);
    expect(resolved(design(75, ", lift: 1.2")).jets![0].vanes[0].push).toEqual({ slope: 1.2, spill: 0, bend: 0 });
  });
});
