// Spinning and tumbling against exact answers: a gyroscope's precession at any speed, a thrown body's wobble, the flip
// of a box spun about its middle axis, and a geared rotor that is no gyroscope at its output shaft.

import { describe, expect, it } from "vitest";
import { Body, Solver, cross, dot, len, norm, type M3, type Quat, type V3 } from "../src/sim/mech/solver";
import { Ball, Pivot } from "../src/sim/mech/joints";
import { FRAME, type MechModel } from "../src/sim/mech/model";
import { addAxisInertia, MechWorld } from "../src/sim/worlds/mechanism";
import type { PlantView } from "../src/sim/worlds/types";

const G = 9.80665;
const DT = 1e-3;
const R2D = 180 / Math.PI;
const diag = (a: number, b = a, c = a): M3 => [a, 0, 0, 0, b, 0, 0, 0, c];
const angle = (a: V3, b: V3) => Math.acos(Math.min(1, dot(norm(a), norm(b)))) * R2D;

/** a disc on an axle in a light frame that hangs on a ball joint at one end, its axle level, already precessing */
function gyroscope(rpm: number, Ia: number, It: number) {
  const s = new Solver();
  const spin = (rpm * 2 * Math.PI) / 60;
  const l = 0.03;
  const q: Quat = [Math.SQRT1_2, 0, Math.SQRT1_2, 0];
  const post = s.addBody(new Body("post", 0, diag(1), [0, 0, 0], [1, 0, 0, 0], true));
  const frame = s.addBody(new Body("frame", 0.01, diag(2e-6), [l, 0, 0], q));
  const rotor = s.addBody(new Body("rotor", 0.1, diag(It, It, Ia), [l, 0, 0], q));
  s.add(new Ball("ball", post, frame, [0, 0, 0]));
  s.add(new Pivot("axle", frame, rotor, [l, 0, 0], [1, 0, 0]));
  const rate = (0.11 * G * l) / (Ia * spin);
  frame.w = [0, 0, rate];
  frame.v = cross(frame.w, frame.x);
  rotor.w = [spin, 0, rate];
  rotor.v = [...frame.v];
  return { s, frame, rotor, rate, spin };
}

/** the complete elliptic integral of the first kind, by the arithmetic-geometric mean */
function K(k2: number): number {
  let a = 1;
  let b = Math.sqrt(1 - k2);
  while (Math.abs(a - b) > 1e-14) [a, b] = [(a + b) / 2, Math.sqrt(a * b)];
  return Math.PI / (2 * a);
}

describe("spinning and tumbling", () => {
  it.each([
    [300, 4e-4, 2e-4],
    [3000, 4e-5, 2e-5],
    [27600, 4.35e-6, 2.17e-6],
    [3000, 2e-5, 4e-5],
  ])("a gyroscope at %i rpm precesses at its weight's moment over its spin momentum", (rpm, Ia, It) => {
    const g = gyroscope(rpm, Ia, It);
    let turned = 0;
    let was = 0;
    let tilt = 0;
    for (let i = 0; i < 2000; i++) {
      g.s.step(DT);
      const at = Math.atan2(g.frame.x[1], g.frame.x[0]);
      turned += Math.atan2(Math.sin(at - was), Math.cos(at - was));
      was = at;
      tilt = Math.max(tilt, Math.abs(Math.asin(g.frame.x[2] / len(g.frame.x))) * R2D);
    }
    expect(turned / 2 / g.rate).toBeGreaterThan(0.99);
    expect(turned / 2 / g.rate).toBeLessThan(1.015);
    // it goes round level instead of dropping, and nothing but its bearings touches its spin
    expect(tilt).toBeLessThan(3);
    expect(dot(g.rotor.w, g.rotor.dir([0, 0, 1])) / g.spin).toBeCloseTo(1, 2);
  });

  it("a thrown body keeps its angular momentum and energy, and its axis goes round at the textbook rate", () => {
    const s = new Solver();
    s.gravity = [0, 0, 0];
    const A = 2e-3;
    const C = 3e-3;
    const b = s.addBody(new Body("disc", 1, diag(A, A, C), [0, 0, 0]));
    b.w = [4, 0, 20];
    const L0 = b.momentum();
    const E0 = dot(b.w, L0) / 2;
    const up = norm(L0);
    const side = norm(cross(up, [0, 1, 0]));
    const front = cross(up, side);
    const around = () => {
      const a = b.dir([0, 0, 1]);
      return Math.atan2(dot(a, front), dot(a, side));
    };
    let turned = 0;
    let was = around();
    for (let i = 0; i < 3000; i++) {
      s.step(DT);
      const at = around();
      turned += Math.atan2(Math.sin(at - was), Math.cos(at - was));
      was = at;
    }
    const L = b.momentum();
    expect(angle(L, L0)).toBeLessThan(0.3);
    expect(len(L) / len(L0)).toBeCloseTo(1, 4);
    expect(dot(b.w, L) / 2 / E0).toBeCloseTo(1, 4);
    // its axis circles the angular momentum at |L| / A
    expect(Math.abs(turned) / 3 / (len(L0) / A)).toBeCloseTo(1, 2);
  });

  it("a box spun about its middle axis flips over, when the exact solution says", () => {
    const s = new Solver();
    s.gravity = [0, 0, 0];
    const [I1, I2, I3] = [1e-3, 2e-3, 3e-3];
    const b = s.addBody(new Body("box", 1, diag(I1, I2, I3), [0, 0, 0]));
    b.w = [0.05, 10, 0.06];
    const L2 = (I1 * 0.05) ** 2 + (I2 * 10) ** 2 + (I3 * 0.06) ** 2;
    const E2 = I1 * 0.05 ** 2 + I2 * 10 ** 2 + I3 * 0.06 ** 2;
    // Euler's equations: the spin about the middle axis is a Jacobi sn with half period 2 K / λ
    const [fast, slow] = L2 > I2 * E2 ? [(I3 - I2) * (L2 - I1 * E2), (I2 - I1) * (I3 * E2 - L2)] : [(I2 - I1) * (I3 * E2 - L2), (I3 - I2) * (L2 - I1 * E2)];
    const half = (2 * K(slow / fast)) / Math.sqrt(fast / (I1 * I2 * I3));
    const flips: number[] = [];
    let was = 1;
    for (let i = 0; i < 6000; i++) {
      s.step(DT);
      const now = Math.sign(b.dirToLocal(b.w)[1]);
      if (now !== was) flips.push(s.t);
      was = now;
    }
    expect(flips.length).toBeGreaterThan(2);
    for (let i = 1; i < flips.length; i++) expect((flips[i] - flips[i - 1]) / half).toBeCloseTo(1, 1);
    expect(angle(b.momentum(), [I1 * 0.05, I2 * 10, I3 * 0.06])).toBeLessThan(0.5);
  });

  it("a motor's rotor seen through its gearbox resists being sped up but does not make its shaft a gyroscope", () => {
    const b = new Body("arm", 0.1, diag(1e-5), [0, 0, 0]);
    addAxisInertia(b, [0, 0, 1], 1e-3);
    b.w = [0, 0, 10];
    expect(b.invInertia([0, 0, 1])[2]).toBeCloseTo(1 / 1.01e-3, 6);
    expect(b.momentum()[2]).toBeCloseTo(1e-4, 12);
  });

  it("an IMU off the centre of a turning body feels itself going round and being sped up", () => {
    // a wheel turning on a fixed axle, its spin rising at 5 rad/s²; one IMU at its hub, one 50 mm out
    const m: MechModel = {
      bodies: [{ id: "wheel", label: "wheel", parts: [], mass: 1, com: [0, 0, 0], inertia: diag(1e-3), points: [], boxes: [] }],
      joints: [{ kind: "pivot", name: "wheel", body: "wheel", on: FRAME, at: [0, 0, 0], axis: [0, 0, 1] }],
      drives: [{ kind: "turn", name: "hand", joint: "wheel", speed: [[0, 0], [2, 10]], limit: 1e6 }],
      links: [], springs: [], loads: [], wheels: [], tracks: [], loose: [], ground: null, base: "fixed", gravity: [0, 0, 0], power: {}, notes: [],
      mounts: { hub: "wheel", rim: "wheel" },
      places: { hub: [0, 0, 0], rim: [0.05, 0, 0] },
    };
    const w = new MechWorld(m, "expected", null);
    const none = {} as PlantView;
    for (let i = 0; i < 1000; i++) {
      w.couple([], DT, i * DT);
      w.step(DT, i * DT, none);
    }
    const rim = w.orientation("rim");
    expect(rim.rate[2] / R2D).toBeCloseTo(5, 1);
    // in the board's own axes: in towards the axle at ω² r, forward at α r
    expect(rim.accel[0]).toBeCloseTo(-(5 ** 2) * 0.05, 1);
    expect(rim.accel[1]).toBeCloseTo(5 * 0.05, 2);
    expect(len(w.orientation("hub").accel as V3)).toBeLessThan(1e-6);
  });
});
