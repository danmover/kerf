// Mechanism physics: rigid bodies on joints, gears, screws, cams, clutches,
// springs, wheels on a floor, catalog motors driving them, and the design
// language's sim.mechanism(...) resolved against built parts.

import { describe, expect, it } from "vitest";
import { MechSystem } from "../src/sim/mech/system";
import { FRAME, type MechBody, type MechModel } from "../src/sim/mech/model";
import { MechWorld } from "../src/sim/worlds/mechanism";
import { runMechanism } from "../src/sim/mech/runMech";
import { resolveMechanism } from "../src/sim/mech/resolve";
import { evaluate } from "../src/lang/evaluator";
import type { M3, V3 } from "../src/sim/mech/solver";
import type { MeshEntry } from "../src/core/engine";
import { emptyMachine, type MachineData } from "../src/machine/types";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runSpec } from "../src/sim/build";
import { outcomesFor } from "../src/sim/runtime";

const G = 9.80665;

function diag(a: number, b = a, c = a): M3 {
  return [a, 0, 0, 0, b, 0, 0, 0, c];
}

function body(id: string, mass: number, com: V3, I: M3 = diag(1e-6)): MechBody {
  return { id, label: id, parts: [], mass, com, inertia: I, points: [], boxes: [] };
}

function mech(m: Partial<MechModel>): MechModel {
  return { bodies: [], joints: [], drives: [], links: [], springs: [], loads: [], wheels: [], tracks: [], loose: [], ground: null, base: "fixed", gravity: [0, 0, -G], mounts: {}, power: {}, notes: [], ...m };
}

function run(sys: MechSystem, seconds: number, dt = 1e-3, each?: (t: number) => void) {
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) {
    sys.step(dt);
    each?.(sys.solver.t);
  }
}

describe("rigid bodies and joints", () => {
  it("a pendulum keeps its energy and swings at the right period", () => {
    const L = 0.5;
    const m = mech({ bodies: [body("bob", 1, [L, 0, 0])], joints: [{ kind: "pivot", name: "bob", body: "bob", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0] }] });
    const sys = new MechSystem(m);
    const j = sys.joints.get("bob")!;
    const e0 = sys.solver.energy();
    // released level, it passes the bottom after a quarter of its (large-swing) period
    let tBottom = -1;
    run(sys, 3, 1e-3, (t) => {
      if (tBottom < 0 && j.coord > Math.PI / 2) tBottom = t;
    });
    expect(Math.abs(sys.solver.energy() - e0) / (m.bodies[0].mass * G * L)).toBeLessThan(0.01);
    // a quarter period of a pendulum released from 90°: 1.8541 √(L/g)
    expect(tBottom).toBeCloseTo(1.8541 * Math.sqrt(L / G), 2);
  });

  it("a spring and mass ring at their natural frequency", () => {
    const k = 2000;
    const mass = 0.5;
    const m = mech({ gravity: [0, 0, 0], bodies: [body("slide", mass, [0, 0, 0])], joints: [{ kind: "slider", name: "slide", body: "slide", on: FRAME, at: [0, 0, 0], axis: [1, 0, 0], spring: k, free: 0.01 }] });
    const sys = new MechSystem(m);
    const j = sys.joints.get("slide")!;
    const crossings: number[] = [];
    let prev = j.coord - 0.01;
    run(sys, 1, 5e-4, (t) => {
      const x = j.coord - 0.01;
      if (prev < 0 && x >= 0) crossings.push(t);
      prev = x;
    });
    const period = (crossings.at(-1)! - crossings[0]) / (crossings.length - 1);
    expect(period).toBeCloseTo(2 * Math.PI * Math.sqrt(mass / k), 3);
  });

  it("a four-bar linkage stays closed as its crank turns", () => {
    // ground link 0.1 m, crank 0.03, coupler 0.09, rocker 0.07, all in the XZ plane turning about Y
    const A: V3 = [0, 0, 0];
    const D: V3 = [0.1, 0, 0];
    const B: V3 = [0, 0, 0.03];
    // C from the two circles: |C - B| = 0.09, |C - D| = 0.07
    const solveC = (bx: number, bz: number): V3 => {
      // C on the circle about D of radius 0.07 at distance 0.09 from B (upper branch)
      const dx = D[0] - bx;
      const dz = D[2] - bz;
      const d = Math.hypot(dx, dz);
      const a = (0.09 ** 2 - 0.07 ** 2 + d * d) / (2 * d);
      const h = Math.sqrt(0.09 ** 2 - a * a);
      return [bx + (a * dx) / d - (h * dz) / d, 0, bz + (a * dz) / d + (h * dx) / d];
    };
    const C = solveC(B[0], B[2]);
    const mid = (p: V3, q: V3): V3 => [(p[0] + q[0]) / 2, 0, (p[2] + q[2]) / 2];
    const m = mech({
      gravity: [0, 0, 0],
      bodies: [body("crank", 0.05, mid(A, B)), body("coupler", 0.08, mid(B, C)), body("rocker", 0.06, mid(D, C))],
      joints: [
        { kind: "pivot", name: "crank", body: "crank", on: FRAME, at: A, axis: [0, 1, 0] },
        { kind: "pivot", name: "coupler", body: "coupler", on: "crank", at: B, axis: [0, 1, 0] },
        { kind: "pivot", name: "rocker", body: "rocker", on: FRAME, at: D, axis: [0, 1, 0] },
        { kind: "pivot", name: "close", body: "coupler", on: "rocker", at: C, axis: [0, 1, 0] },
      ],
      drives: [{ kind: "turn", name: "hand", joint: "crank", speed: [[0, 2 * Math.PI]], limit: 50 }],
    });
    const sys = new MechSystem(m);
    const crank = sys.joints.get("crank")!;
    const rocker = sys.joints.get("rocker")!;
    let worst = 0;
    run(sys, 1, 1e-3, () => {
      // where the crank pin is, the rocker must follow the closed-form position
      const th = crank.coord;
      const b: V3 = [0.03 * Math.sin(th), 0, 0.03 * Math.cos(th)];
      const c = solveC(b[0], b[2]);
      const want = Math.atan2(c[0] - D[0], c[2] - D[2]) - Math.atan2(C[0] - D[0], C[2] - D[2]);
      // rotation about +Y takes +Z towards +X
      worst = Math.max(worst, Math.abs(Math.atan2(Math.sin(rocker.coord - want), Math.cos(rocker.coord - want))));
    });
    expect(crank.coord).toBeGreaterThan(2 * Math.PI * 0.95);
    expect(worst).toBeLessThan(0.01);
  });
});

describe("gears, screws, chains, cams and clutches", () => {
  const gearPair = (backlash: number) =>
    mech({
      gravity: [0, 0, 0],
      bodies: [body("g1", 0.05, [0, 0, 0], diag(2e-5)), body("g2", 0.2, [0.06, 0, 0], diag(3e-4))],
      joints: [
        { kind: "pivot", name: "g1", body: "g1", on: FRAME, at: [0, 0, 0], axis: [0, 0, 1], frictionPerLoad: 0 },
        { kind: "pivot", name: "g2", body: "g2", on: FRAME, at: [0.06, 0, 0], axis: [0, 0, 1], friction: 0.01 },
      ],
      links: [{ kind: "gears", name: "mesh", a: "g1", b: "g2", ca: [0, 0, 0], cb: [0.06, 0, 0], ra: 0.02, backlash, efficiency: 0.98 }],
      drives: [{ kind: "turn", name: "in", joint: "g1", speed: [[0, 2 * Math.PI], [0.5, 2 * Math.PI], [0.51, -2 * Math.PI]], limit: 5 }],
    });

  it("spur gears turn at their tooth ratio, the other way", () => {
    const sys = new MechSystem(gearPair(0));
    run(sys, 0.4);
    const g1 = sys.joints.get("g1")!;
    const g2 = sys.joints.get("g2")!;
    // 20 mm and 40 mm pitch radii: half the speed, opposite sense
    expect(g2.speed / g1.speed).toBeCloseTo(-0.5, 2);
    expect(sys.meshes[0].force).toBeGreaterThan(0.01 / 0.04 * 0.9);
  });

  it("backlash shifts the output by the gap when the drive reverses", () => {
    const bl = 0.0005;
    const sys = new MechSystem(gearPair(bl));
    const g1 = sys.joints.get("g1")!;
    const g2 = sys.joints.get("g2")!;
    // driving forward the teeth bear on one flank, driving back on the other: the output lags by the gap
    run(sys, 0.5);
    const fwd = g2.coord + 0.5 * g1.coord;
    run(sys, 0.4);
    const back = g2.coord + 0.5 * g1.coord;
    expect(Math.abs(back - fwd)).toBeGreaterThan((bl / 0.04) * 0.8);
    expect(Math.abs(back - fwd)).toBeLessThan((bl / 0.04) * 1.2);
  });

  const screwLift = (lead: number, mu: number, d: number) => {
    // a vertical screw on the frame, a 5 kg nut on a vertical slider; nothing turns the screw
    const frictionArm = (mu / Math.cos((15 * Math.PI) / 180)) * 0.45 * d;
    return new MechSystem(
      mech({
        bodies: [body("screw", 0.1, [0, 0, 0.1], diag(1e-5, 1e-5, 2e-6)), body("nut", 5, [0, 0, 0.1], diag(1e-3))],
        joints: [
          { kind: "pivot", name: "screw", body: "screw", on: FRAME, at: [0, 0, 0], axis: [0, 0, 1] },
          { kind: "slider", name: "nut", body: "nut", on: FRAME, at: [0, 0, 0.1], axis: [0, 0, 1] },
        ],
        links: [{ kind: "thread", name: "thread", screw: "screw", follower: "nut", point: [0, 0, 0.1], k: -lead / (2 * Math.PI), backlash: 0, frictionArm, what: "lead screw" }],
      }),
    );
  };

  it("a fine lead screw holds its load without power", () => {
    // 2 mm lead on 8 mm with a plastic nut: lead angle 4.5°, friction angle 8.8°
    const sys = screwLift(0.002, 0.15, 0.008);
    run(sys, 1);
    expect(Math.abs(sys.joints.get("nut")!.coord)).toBeLessThan(2e-4);
  });

  it("a steep ball screw is driven back by its load", () => {
    const sys = screwLift(0.01, 0.005, 0.012);
    run(sys, 0.3);
    const nut = sys.joints.get("nut")!;
    expect(nut.coord).toBeLessThan(-0.01);
    // the screw spins to let it down: turns = travel / lead
    expect(Math.abs(sys.joints.get("screw")!.coord / (2 * Math.PI)) * 0.01).toBeCloseTo(Math.abs(nut.coord), 3);
  });

  it("a chain drive turns its sprockets at the tooth ratio and a slipping clutch limits the torque", () => {
    const m = mech({
      gravity: [0, 0, 0],
      bodies: [body("s1", 0.05, [0, 0, 0], diag(1e-5)), body("s2", 0.1, [0.2, 0, 0], diag(1e-4)), body("drum", 0.5, [0.2, 0.05, 0], diag(2e-3))],
      joints: [
        { kind: "pivot", name: "s1", body: "s1", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0] },
        { kind: "pivot", name: "s2", body: "s2", on: FRAME, at: [0.2, 0, 0], axis: [0, 1, 0] },
        { kind: "pivot", name: "drum", body: "drum", on: FRAME, at: [0.2, 0.05, 0], axis: [0, 1, 0] },
      ],
      links: [
        { kind: "ratio", name: "chain", a: "s1", b: "s2", ratio: 15 / 45, slack: 0, efficiency: 0.98 },
        { kind: "clutch", name: "clutch", a: "s2", b: "drum", torque: 0.05, oneWay: false },
      ],
      drives: [{ kind: "turn", name: "in", joint: "s1", speed: [[0, 30]], limit: 10 }],
    });
    const sys = new MechSystem(m);
    run(sys, 0.5);
    expect(sys.joints.get("s2")!.speed).toBeCloseTo(10, 1);
    // the drum spins up through the slipping clutch at torque / inertia
    const cl = sys.clutches[0];
    expect(cl.slipTime).toBeGreaterThan(0.1);
    expect(sys.joints.get("drum")!.speed).toBeLessThan(10);
  });

  it("a spring-return cam follower leaves the cam when it turns too fast", () => {
    const lift = Array.from({ length: 72 }, (_, i) => 0.005 * (1 - Math.cos((2 * Math.PI * i) / 72)));
    const camRig = (rpm: number) =>
      new MechSystem(
        mech({
          gravity: [0, 0, 0],
          bodies: [body("cam", 0.2, [0, 0, 0], diag(1e-4)), body("follower", 0.2, [0, 0, 0.04])],
          joints: [
            { kind: "pivot", name: "cam", body: "cam", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0] },
            { kind: "slider", name: "follower", body: "follower", on: FRAME, at: [0, 0, 0.04], axis: [0, 0, 1] },
          ],
          links: [{ kind: "cam", name: "cam", cam: "cam", follower: "follower", lift, phase: 0, grooved: false }],
          springs: [{ name: "return", a: FRAME, b: "follower", pa: [0, 0, 0.1], pb: [0, 0, 0.04], k: 500, c: 0, free: 0.07, push: 0 }],
          drives: [{ kind: "turn", name: "motor", joint: "cam", speed: [[0, (rpm * 2 * Math.PI) / 60]], limit: 20 }],
        }),
      );
    const slow = camRig(60);
    run(slow, 2);
    expect(slow.cams[0].maxGap).toBeLessThan(2e-4);
    const fast = camRig(1200);
    run(fast, 0.5);
    expect(fast.cams[0].maxGap).toBeGreaterThan(5e-4);
  });
});

describe("wheels and the floor", () => {
  const cart = (slope: number) => {
    const s = (slope * Math.PI) / 180;
    const wheels = [
      ["fl", 0.1, 0.08],
      ["fr", 0.1, -0.08],
      ["rl", -0.1, 0.08],
      ["rr", -0.1, -0.08],
    ] as const;
    return mech({
      base: "free",
      gravity: [-G * Math.sin(s), 0, -G * Math.cos(s)],
      bodies: [{ ...body(FRAME, 2, [0, 0, 0.05], diag(0.01)), points: [] }, ...wheels.map(([id, x, y]) => body(id, 0.05, [x, y, 0.03], diag(2e-5, 4e-5, 2e-5)))],
      joints: wheels.map(([id, x, y]) => ({ kind: "pivot" as const, name: id, body: id, on: FRAME, at: [x, y, 0.03] as V3, axis: [0, 1, 0] as V3, frictionPerLoad: 0 })),
      wheels: wheels.map(([id, x, y]) => ({ name: id, joint: id, centre: [x, y, 0.03] as V3, axis: [0, 1, 0] as V3, radius: 0.03, grip: 0.8 })),
      ground: { floor: { p: [0, 0, 0], n: [0, 0, 1] }, blocks: [], mu: 0.8, roll: 0.01, label: "concrete" },
    });
  };

  it("a cart stands still on a level floor", () => {
    const sys = new MechSystem(cart(0));
    run(sys, 0.5);
    expect(Math.abs(sys.frame.x[0])).toBeLessThan(1e-4);
    expect(sys.frame.x[2]).toBeCloseTo(0.05, 3);
  });

  it("a cart rolls down a slope at about g sin θ", () => {
    const sys = new MechSystem(cart(10));
    run(sys, 1);
    // x = a t² / 2; the wheels' own inertia and rolling resistance take a little
    const a = (2 * -sys.frame.x[0]) / 1;
    const ideal = G * Math.sin((10 * Math.PI) / 180);
    expect(a).toBeGreaterThan(ideal * 0.8);
    expect(a).toBeLessThan(ideal * 1.01);
    // rolling, not sliding
    expect(sys.wheels.every((w) => w.slipTime < 0.05)).toBe(true);
  });
});

describe("catalog motors in the mechanism", () => {
  const machine = { components: [{ name: "m1", catalogId: "gobilda_5203_19.2".replace(".", "_"), kind: "gearmotor" }], wires: [], nets: [], calcs: [], firmware: [], tests: [], items: [], boards: [], belts: [] } as unknown as MachineData;

  it("a gearmotor lifting an arm slows under the load and draws more current", () => {
    // a 0.3 m arm with 0.5 kg at its end, level at the start, on the motor's shaft: 1.5 N·m of its 2.4 N·m stall
    const m = mech({
      bodies: [body("arm", 0.5, [0.3, 0, 0], diag(1e-4, 1e-3, 1e-3))],
      joints: [{ kind: "pivot", name: "arm", body: "arm", on: FRAME, at: [0, 0, 0], axis: [0, -1, 0], limits: [-0.1, 1.5], frictionPerLoad: 0 }],
      drives: [{ kind: "motor", joint: "arm", comp: "m1", sign: 1 }],
    });
    const r = runMechanism({ machine, world: (v) => new MechWorld(m, v, null, 20), duration: 1, variants: ["expected"] });
    const v = r.variants[0];
    expect(v.error).toBeUndefined();
    // it raises the arm onto its upper stop
    expect(v.results["arm.hit_stop"]).toBe(true);
    expect(v.results["arm.angle_max"] as number).toBeGreaterThan(80);
    // well below its 312 rpm free speed while lifting, and drawing far more than its 0.25 A free current
    expect(v.results["arm.max_rpm"] as number).toBeLessThan(250);
    expect(v.results["arm.max_rpm"] as number).toBeGreaterThan(60);
    expect(v.results["m1.peak_amps"] as number).toBeGreaterThan(3);
    expect(v.frames.series["arm.rpm"].length).toBeGreaterThan(50);
  });
});

describe("sim.mechanism in the design language", () => {
  const SRC = `design "Swing arm"
part base { material: "Aluminum 6061"  body box(120, 60, 10) }
part arm { material: "Aluminum 6061"  body box(200, 20, 10, at: (100, 0, 245)) }
scenario "Falls on its stop" {
  mechanism: sim.mechanism(
    sim.pivot(arm, at: (0, 0, 250), axis: -Y, limits: (-90deg, 10deg)),
    sim.payload(on: arm, mass: 200g, at: (100, 0, 250)),
  )
  duration: 8s
  expect "Hits the stop": arm.hit_stop
}
`;

  it("gives an L-shaped moving part boxes that follow its shape, so a thing can sit in its corner", () => {
    const model = evaluate(SRC.replace("body box(200, 20, 10, at: (100, 0, 245))", "body box(200, 20, 10, at: (100, 0, 245))  add box(10, 20, 60, at: (195, 0, 210))"));
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const def = model.scenarios![0];
    // the arm as an L: a long bar with a short leg hanging from its far end
    const geom = (hash: string): MeshEntry | undefined => {
      const p = model.parts.find((x) => x.hash === hash)!;
      if (p.name === "base") return boxMesh([120, 60, 10], [0, 0, 5]);
      return joinMeshes(boxMesh([200, 20, 10], [100, 0, 245]), boxMesh([10, 20, 60], [195, 0, 210]));
    };
    const r = resolveMechanism(def.spec, model, geom, true);
    if (!("mech" in r)) throw new Error(JSON.stringify(r));
    const arm = r.mech.bodies.find((b) => b.id === "arm")!;
    expect(arm.boxes.length).toBeGreaterThan(1);
    // nothing of it fills the open corner under the bar (x 0..190, z 180..240): one box round the lot would
    const inside = (b: (typeof arm.boxes)[number], q: V3) => Math.abs(q[0] - b.c[0]) < b.h[0] && Math.abs(q[1] - b.c[1]) < b.h[1] && Math.abs(q[2] - b.c[2]) < b.h[2];
    expect(arm.boxes.some((b) => inside(b, [0.1, 0, 0.2]))).toBe(false);
    expect(arm.boxes.some((b) => inside(b, [0.195, 0, 0.2]))).toBe(true);
    expect(arm.boxes.some((b) => inside(b, [0.05, 0, 0.245]))).toBe(true);
    // the frame's parts stay one box each: loose things lie on them
    expect(r.mech.bodies.find((b) => b.id === "frame")!.boxes.length).toBe(1);
  });

  it("reads the items and runs without firmware", () => {
    const model = evaluate(SRC);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const def = model.scenarios![0];
    expect(def.spec.physicsOnly).toBe(true);
    expect(def.spec.duration).toBe(8);
    expect(def.spec.mechanism!.items.map((i) => i.k)).toEqual(["pivot", "payload"]);
  });

  it("resolves masses from the parts' shapes and runs", () => {
    const model = evaluate(SRC);
    const def = model.scenarios![0];
    // a box mesh for every part from its recipe's box size
    const geom = (hash: string): MeshEntry | undefined => {
      const p = model.parts.find((x) => x.hash === hash)!;
      return p.name === "base" ? boxMesh([120, 60, 10], [0, 0, 5]) : boxMesh([200, 20, 10], [100, 0, 250]);
    };
    const r = resolveMechanism(def.spec, model, geom, true);
    if (!("mech" in r)) throw new Error(JSON.stringify(r));
    const arm = r.mech.bodies.find((b) => b.id === "arm")!;
    // 200 × 20 × 10 mm of aluminium (2.7 g/cm³) is 108 g, plus the 200 g payload
    expect(arm.mass).toBeCloseTo(0.308, 3);
    // a plain bar touches things as one box, and its corners are among the points it lands on
    expect(arm.boxes.length).toBe(1);
    expect(arm.points.some((q) => Math.abs(q[0] - 0.2) < 1e-6 && Math.abs(q[1] - 0.01) < 1e-6 && Math.abs(q[2] - 0.245) < 1e-6)).toBe(true);
    expect(r.mech.joints[0].limits![0]).toBeCloseTo(-Math.PI / 2, 5);
    expect(r.mech.notes.join(" ")).toMatch(/plain 8 mm pin/);
    // released level, the arm swings down (negative about -Y) onto its -90° stop, clear of the bench top
    const res = runSpec({ ...def.spec, mech: r.mech, variants: ["expected"] }, emptyMachine(), model.name);
    const v = res.variants[0];
    expect(v.results["arm.hit_stop"]).toBe(true);
    expect(v.results["arm.angle_min"] as number).toBeLessThan(-85);
    expect(v.results["arm.angle_min"] as number).toBeGreaterThan(-95);
    // it settles on the stop and the run ends early instead of idling to 8 s
    expect(v.stop).toBe("everything stopped");
    expect(v.frames.t[v.frames.t.length - 1]).toBeLessThan(6);
    expect(outcomesFor(def, res)!.map((o) => o.status)).toEqual(["pass"]);
    // playback draws each part on its body
    expect(v.scene.bodies.find((b) => b.id === "arm")?.parts).toEqual([model.parts.find((p) => p.name === "arm")!.id]);
  });
});

describe("timing belts in a mechanism", () => {
  // a 20-tooth drive pulley over a base plate (the bench top is under the plate, clear of the turning pulleys)
  const RIG = `design "Belt drive"
part base { material: "Aluminum 6061"  body box(500, 60, 5, at: (200, 0, -30)) }
component p = lib.pulley("gt2_pulley_20t_5mm") { at: (0, 0, 0), axis: Y }
`;
  /** box meshes: parts where the test puts them, components (pulleys) in their own axes, which their placement turns and moves */
  const placed = (model: ReturnType<typeof evaluate>, at: Record<string, V3>, size: Record<string, V3>) => (hash: string) => {
    const p = model.parts.find((x) => x.hash === hash)!;
    if (p.name === "base") return boxMesh([500, 60, 5], [200, 0, -27.5]);
    return boxMesh(size[p.name] ?? [12, 12, 8], at[p.name] ?? [0, 0, 0]);
  };
  const resolveRun = (src: string, at: Record<string, V3>, size: Record<string, V3>) => {
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const def = model.scenarios![0];
    const r = resolveMechanism(def.spec, model, placed(model, at, size), true);
    if (!("mech" in r)) throw new Error(JSON.stringify(r));
    const v = runSpec({ ...def.spec, mech: r.mech }, model.machine!, model.name).variants[0];
    expect(v.error).toBeUndefined();
    return { model, mech: r.mech, v };
  };

  it("a closed loop turns the big pulley a third as fast, and stretches under load by its own stiffness", () => {
    const { model, mech, v } = resolveRun(
      `${RIG}component q = lib.pulley("gt2_pulley_60t_8mm") { at: (150, 0, 0), axis: Y }
component loop = lib.belt("gt2_6mm_loop", path: [p, q], tension: 15N)
scenario "Belt ratio" {
  mechanism: sim.mechanism(sim.pivot(p, at: (0, 0, 0), axis: Y), sim.pivot(q, at: (150, 0, 0), axis: Y),
    sim.turn(p, speed: [(0s, 0rpm), (0.2s, 300rpm)]), sim.load(on: q, torque: 300, dir: -Y))
  duration: 1.5s
  variants: ["expected"]
}
`,
      {},
      // the 60-tooth pulley: about 30 g of aluminium
      { q: [38, 38, 8] },
    );
    const belt = model.machine!.belts[0];
    expect(belt.open).toBe(false);
    const link = mech.links.find((l) => l.name === "loop")!;
    expect(link.kind).toBe("ratio");
    if (link.kind !== "ratio") return;
    // both pulleys inside the loop turn the same way, 20:60
    expect(link.ratio).toBeCloseTo(1 / 3, 3);
    // both sides of the belt pull against each other: EA/La + EA/Lb, as torque at the 60-tooth pulley
    const rq = belt.nodes.find((n) => n.name === "q")!.r / 1000;
    expect(link.stiffness! / rq ** 2).toBeGreaterThan((4 * belt.belt.ea) / (belt.length / 1000) * 0.9);
    expect(mech.notes.join(" ")).toMatch(/loop: turns q at 3\.00:1/);
    const pt = v.results["p.turns"] as number;
    const qt = v.results["q.turns"] as number;
    expect(qt / pt).toBeCloseTo(1 / 3, 2);
    // held back by 0.3 N·m, the big pulley lags by the torque over the belt's stiffness
    const lag = (qt - pt * link.ratio) * 2 * Math.PI;
    expect(lag).toBeLessThan(0);
    expect(Math.abs(lag)).toBeGreaterThan((0.3 / link.stiffness!) * 0.8);
    expect(Math.abs(lag)).toBeLessThan((0.3 / link.stiffness!) * 1.25);
    expect(v.results["loop.peak_torque"] as number).toBeGreaterThan(290);
  });

  it("an open belt drives the carriage its ends are clamped to, 40 mm a turn of a 20-tooth pulley", () => {
    const PD = 12.732;
    const { mech, v } = resolveRun(
      `${RIG}component i = lib.pulley("gt2_idler_20t_5mm") { at: (400, 6.5, 0), axis: Y }
part carriage { material: "PETG"  body box(40, 20, 10, at: (205, 11.5, ${PD / 2})) }
component x_belt = lib.belt("gt2_6mm", path: [(180, 11.5, ${PD / 2}), p, i, (230, 11.5, ${PD / 2})], tension: 15N)
scenario "Carriage" {
  mechanism: sim.mechanism(sim.pivot(p, at: (0, 0, 0), axis: Y), sim.slider(carriage, axis: X), sim.turn(p, speed: 60rpm))
  duration: 1s
  variants: ["expected"]
}
`,
      { carriage: [205, 11.5, PD / 2 + 5] },
      { carriage: [40, 20, 10] },
    );
    const link = mech.links.find((l) => l.name === "x_belt")!;
    expect(link.kind === "ratio" && link.b).toBe("carriage");
    // turning p forward about +Y carries its top, and the belt clamped there, towards +X
    expect(v.results["carriage.pos"] as number).toBeCloseTo(40 * (v.results["p.turns"] as number), 0);
    expect(v.results["carriage.pos"] as number).toBeGreaterThan(30);
  });
});

describe("firmware driving a mechanism", () => {
  it("the Sand Tunneller's firmware turns its front screw as a rigid body through its real motor and driver", () => {
    const src = readFileSync(join(__dirname, "../src/demos/sand-tunneller.kerf"), "utf8");
    const model = evaluate(`${src}
scenario "Front screw on the bench" {
  world: sim.bench(load: 0)
  mechanism: sim.mechanism(sim.pivot(front_screw, drive: m_front), auto: false)
  duration: 180s
  variants: ["expected"]
  expect "Turns": abs(front_screw.turns) > 1
}
`);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const def = model.scenarios!.find((d) => d.label === "Front screw on the bench")!;
    expect(def.spec.physicsOnly).toBeUndefined();
    const r = resolveMechanism(def.spec, model, () => boxMesh([40, 40, 40]), true);
    if (!("mech" in r)) throw new Error(JSON.stringify(r));
    // the screw turns on its spin: axis, in the bearings found on it
    expect(r.mech.joints[0].axis).toEqual([1, 0, 0]);
    const res = runSpec({ ...def.spec, mech: r.mech }, model.machine!, model.name);
    const v = res.variants[0];
    expect(v.error).toBeUndefined();
    expect(v.results.faults).toBe(0);
    // the motor model and the rigid screw agree on how far it turned
    const screw = v.results["front_screw.turns"] as number;
    expect(Math.abs(screw)).toBeGreaterThan(1);
    expect(Math.abs(v.results["m_front.turns"] as number)).toBeGreaterThan(1);
    expect(v.frames.series["front_screw.rpm"]).toBeDefined();
    expect(outcomesFor(def, res)!.find((o) => o.label === "Turns")?.status).toBe("pass");
  }, 120_000);
});

/** a closed box mesh centred on the origin, the way the kernel would mesh `box(...)` centred */
/** two box meshes as one part's mesh (an L or a U, say) */
function joinMeshes(a: MeshEntry, b: MeshEntry): MeshEntry {
  const pa = a.preview!;
  const pb = b.preview!;
  const n = pa.positions.length / 3;
  const mesh = {
    positions: Float32Array.from([...pa.positions, ...pb.positions]),
    normals: new Float32Array(pa.positions.length + pb.positions.length),
    indices: Uint32Array.from([...pa.indices, ...Array.from(pb.indices, (i) => i + n)]),
    edges: new Float32Array(0),
  };
  const lo = a.bbox[0].map((v, i) => Math.min(v, b.bbox[0][i])) as V3;
  const hi = a.bbox[1].map((v, i) => Math.max(v, b.bbox[1][i])) as V3;
  return { preview: mesh, volume: a.volume + b.volume, bbox: [lo, hi], rev: 0 };
}

function boxMesh(s: V3, at: V3 = [0, 0, 0]): MeshEntry {
  const [a, b, c] = [s[0] / 2, s[1] / 2, s[2] / 2];
  const p: number[] = [];
  for (const z of [-c, c]) for (const y of [-b, b]) for (const x of [-a, a]) p.push(at[0] + x, at[1] + y, at[2] + z);
  // outward-facing triangles of the 6 faces
  const q = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const idx: number[] = [];
  for (const [i, j, k, l] of q) idx.push(i, j, k, i, k, l);
  const mesh = { positions: Float32Array.from(p), normals: new Float32Array(p.length), indices: Uint32Array.from(idx), edges: new Float32Array(0) };
  return { preview: mesh, volume: s[0] * s[1] * s[2], bbox: [[at[0] - a, at[1] - b, at[2] - c], [at[0] + a, at[1] + b, at[2] + c]], rev: 0 };
}

describe("a joint that starts away from the design pose", () => {
  it("starts a pendulum where start: says, with what hangs on it, and counts its angle from the design pose", () => {
    const L = 0.5;
    // a bob drawn hanging straight down, with a second bob on a pivot at its end
    const m = mech({
      bodies: [body("bob", 1, [0, 0, -L]), body("tail", 0.2, [0, 0, -L - 0.2])],
      joints: [
        { kind: "pivot", name: "bob", body: "bob", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0], start: Math.PI / 6 },
        { kind: "pivot", name: "tail", body: "tail", on: "bob", at: [0, 0, -L], axis: [0, 1, 0], limits: [0, 0] },
      ],
    });
    const sys = new MechSystem(m);
    const j = sys.joints.get("bob")!;
    sys.step(1e-4);
    // 30° about +Y swings a point below the pivot towards -X
    expect(j.coord).toBeCloseTo(Math.PI / 6, 3);
    const bob = sys.bodies.get("bob")!;
    expect(bob.x[0]).toBeCloseTo(-L * Math.sin(Math.PI / 6), 3);
    expect(bob.x[2]).toBeCloseTo(-L * Math.cos(Math.PI / 6), 3);
    const tail = sys.bodies.get("tail")!;
    expect(tail.x[0]).toBeCloseTo(-(L + 0.2) * Math.sin(Math.PI / 6), 3);
    expect(sys.joints.get("tail")!.coord).toBeCloseTo(0, 3);
    // released there, it swings through the bottom to nearly as far the other side, and never further than it started
    run(sys, 2);
    const st = sys.stats.get("bob")!;
    expect(st.max).toBeCloseTo(Math.PI / 6, 2);
    expect(st.min).toBeLessThan(-Math.PI / 6 + 0.03);
    expect(st.min).toBeGreaterThan(-Math.PI / 6 - 0.01);
  });

  it("reads start: from the design and refuses it on a driven joint", () => {
    const src = `
part base { body box(60, 60, 5, at: (0, 0, 0)) }
part arm { body box(80, 10, 5, at: (40, 0, 20)) }
component m = lib.servo("mg996r") { at: (0, 0, 10) }
scenario "swing" {
  world: sim.bench()
  mechanism: sim.mechanism(sim.pivot(arm, at: (0, 0, 22.5), axis: Y, limits: (-45, 45), start: -45))
  duration: 0.2s
}
scenario "driven" {
  world: sim.bench()
  mechanism: sim.mechanism(sim.pivot(arm, at: (0, 0, 22.5), axis: Y, drive: m, start: 20))
  duration: 0.2s
}`;
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const geom = (): MeshEntry | undefined => undefined;
    const swing = resolveMechanism(model.scenarios![0].spec, model, geom, true);
    expect("mech" in swing && swing.mech.joints[0].start).toBeCloseTo(-Math.PI / 4, 6);
    const driven = resolveMechanism(model.scenarios![1].spec, model, geom, true);
    expect("error" in driven && driven.error).toMatch(/start: its drive sets where it is/);
  });
});

describe("a payload taken from a bought part's weight", () => {
  const src = (payload: string) => `
part base { body box(60, 60, 5, at: (0, 0, 0)) }
part arm { material: "Aluminum 6061"  body box(10, 10, 10, at: (40, 0, 20)) }
component m = lib.servo("mg90d") { at: (60, 0, 25) }
scenario "swing" {
  world: sim.bench()
  mechanism: sim.mechanism(sim.pivot([arm, m], at: (0, 0, 22.5), axis: Y, limits: (-45, 45))${payload})
  duration: 0.2s
}`;
  // every solid as a 10 mm cube: the arm's at x 40, the servo's where it is placed (x 60)
  const resolve = (payload: string) => {
    const model = evaluate(src(payload));
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const geom = (hash: string): MeshEntry | undefined => {
      const p = model.parts.find((x) => x.hash === hash)!;
      return p.name === "m" ? boxMesh([10, 10, 10]) : boxMesh([10, 10, 10], [p.name === "arm" ? 40 : 0, 0, 25]);
    };
    return resolveMechanism(model.scenarios![0].spec, model, geom, true);
  };

  it("leaves the body's weight alone and moves its centre towards where the lead lies", () => {
    const plain = resolve("");
    const led = resolve(", sim.payload(on: arm, mass: 3g, at: (20, 0, 25), from: m, name: \"lead\")");
    if (!("mech" in plain) || !("mech" in led)) throw new Error(JSON.stringify([plain, led]));
    const a = plain.mech.bodies.find((b) => b.parts.includes("arm"))!;
    const b = led.mech.bodies.find((x) => x.parts.includes("arm"))!;
    // the servo's 13.4 g and the arm's 2.7 g either way
    expect(a.mass * 1000).toBeCloseTo(16.1, 1);
    expect(b.mass).toBeCloseTo(a.mass, 9);
    // 3 g moved 40 mm towards the pivot
    expect((b.com[0] - a.com[0]) * 1000).toBeCloseTo((-3 * 40) / 16.1, 2);
    // a plain payload still adds its weight
    const added = resolve(", sim.payload(on: arm, mass: 3g, at: (20, 0, 25))");
    if (!("mech" in added)) throw new Error(JSON.stringify(added));
    expect(added.mech.bodies.find((x) => x.parts.includes("arm"))!.mass * 1000).toBeCloseTo(19.1, 1);
  });

  it("refuses more than the part weighs, and a part with no catalogue weight", () => {
    const heavy = resolve(", sim.payload(on: arm, mass: 20g, at: (20, 0, 25), from: m)");
    expect("error" in heavy && heavy.error).toMatch(/weighs 13\.4 g in the catalogue, less than the 20\.0 g taken from it/);
    const printed = resolve(", sim.payload(on: arm, mass: 1g, at: (20, 0, 25), from: arm)");
    expect("error" in printed && printed.error).toMatch(/should be a bought part with a catalogue weight/);
  });
});

describe("independent fixed pivots", () => {
  const simple = () => mech({ bodies: [body("bob", 2, [0, 0, -0.5])], joints: [{ kind: "pivot", name: "arm", body: "bob", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0] }] });
  it("reports the stationary bob's weight and falls back when an external force appears", () => {
    const sys = new MechSystem(simple());
    sys.step(0.001);
    expect(sys.usingIdealPivots).toBe(true);
    expect(sys.stats.get("arm")!.reaction).toBeCloseTo(2 * G, 8);
    const b = sys.bodies.get("bob")!;
    expect(b.inertia[0]).toBe(1e-6);
    b.f = [2, 0, 0];
    sys.step(0.001);
    expect(sys.usingIdealPivots).toBe(false);
    expect(sys.solver.t).toBeCloseTo(0.002, 10);
    expect(b.v[0]).toBeGreaterThan(0);
    expect(b.inertia[0]).toBeGreaterThan(1e-6);
  });
  it.each([{ spring: 5 }, { friction: 1 }, { limits: [-0.2, 0.2] as [number, number] }])("keeps joint constraints %o", (opts) => {
    const model = simple();
    Object.assign(model.joints[0], opts);
    const sys = new MechSystem(model);
    sys.step(0.001);
    expect(sys.usingIdealPivots).toBe(false);
  });
  it.each([7, 20, 45, 90, 135])("bounds energy error and anchor drift at %i degrees", async (deg) => {
    const { pendulumTrial } = await import("../src/analysis/verify/pendulum");
    const r = pendulumTrial(true, { swing: (deg * Math.PI) / 180, seconds: 8 });
    expect(r.fast).toBe(true);
    expect(r.drift).toBeLessThan(1e-4);
    expect(r.gap).toBeLessThan(1e-9);
    expect(r.period).toBeGreaterThan(1.4);
  });
});
