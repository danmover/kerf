// Natural frequencies and buckling on the parts' own shapes (src/analysis/fe/tetStructural.ts on crates/kerf-fe
// src/tet/eigen.rs): a steel bar 200 × 10 × 10 held at one end, in one piece and glued from two halves meshed apart,
// rings at the same frequencies (Timoshenko's beam's, its moving mass nearly all of it); pushed at its free end it
// buckles at Euler's load, pulled it does not (but would with the load reversed), and under a push its frequencies
// drop; each part shows the shapes on its own surface. Shaken (vibration.ts from the modes), a flatter cantilever
// answers a sine sweep, random shaking and its loads swept up and down as beam theory and Miles' equation do, in one
// piece and glued alike. (NAFEMS FV32 and the Euler column are in the verify suite.)

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { G_MM } from "../src/analysis/fe/vibration";
import { mechMaterial } from "../src/analysis/materials";
import type { LoadSpec } from "../src/analysis/spec";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

function box(lo: number[], hi: number[]) {
  const P: number[] = [];
  const T: number[] = [];
  const [x0, y0, z0] = lo;
  const [x1, y1, z1] = hi;
  const quad = (a: number[], b: number[], c: number[], d: number[]) => {
    const o = P.length / 3;
    P.push(...a, ...b, ...c, ...d);
    T.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
  quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
  quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
  quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
  quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
  return { positions: new Float64Array(P), indices: new Uint32Array(T) };
}

const STEEL = { ...mechMaterial("Steel"), E: 210000, nu: 0.3, density: 7.85 };
const one = (rest: Partial<StructuralInput> = {}): StructuralInput => ({
  label: "bar",
  parts: [{ id: "bar", name: "bar", mesh: box([0, 0, 0], [200, 10, 10]), material: 0 }],
  materials: [STEEL],
  supports: [{ region: { t: "face", part: "bar", dir: [-1, 0, 0] } }],
  loads: [],
  target: 20000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...rest,
});
const two = (rest: Partial<StructuralInput> = {}): StructuralInput =>
  one({
    parts: [
      { id: "a", name: "a", mesh: box([0, 0, 0], [100, 10, 10]), material: 0 },
      { id: "b", name: "b", mesh: box([100, 0, 0], [200, 10, 10]), material: 0 },
    ],
    supports: [{ region: { t: "face", part: "a", dir: [-1, 0, 0] } }],
    ...rest,
  });
const end = (part: string, fx: number): LoadSpec => ({ t: "force", region: { t: "face", part, dir: [1, 0, 0] }, f: [fx, 0, 0] });

// Euler's load for a column fixed at its foot, π²EI/(4L²), over the 1000 N pushed
const EULER = (Math.PI ** 2 * 210000 * (10 ** 4 / 12)) / (4 * 200 * 200) / 1000;
// the first bending frequency of a Timoshenko cantilever 200 × 10 × 10 in this steel (eigen_tests.rs's beam), Hz
const BEAM_FIRST = 208.47;

beforeAll(async () => {
  await startHelpers(3);
  useFeCore(threadedCore(4));
  useTetMesh(true);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

const rel = (a: number, b: number) => Math.abs(a / b - 1);

describe("natural frequencies and buckling on the parts' own shapes", { timeout: 300_000 }, () => {
  let single: StructuralResult;
  let glued: StructuralResult;
  it("rings a bar glued from two halves as the bar in one piece, at its beam frequencies", () => {
    single = runStructural(one({ modes: 6 }));
    glued = runStructural(two({ modes: 6 }));
    for (const r of [single, glued]) {
      expect(r.mesh.tets).toBeTruthy();
      expect(r.modal!.converged).toBe(true);
      expect(r.modal!.modes).toHaveLength(6);
      // the first bending pair, either way across alike, within half a percent of the beam's
      for (const m of r.modal!.modes.slice(0, 2)) expect(rel(m.freq, BEAM_FIRST)).toBeLessThan(0.005);
      // the moving mass: all of the bar's 157 g but what its support holds
      expect(r.modal!.mass).toBeGreaterThan(0.99 * 157);
      expect(r.modal!.mass).toBeLessThan(157.01);
    }
    expect(glued.glued).toHaveLength(1);
    glued.modal!.modes.forEach((m, j) => {
      const s = single.modal!.modes[j];
      expect(rel(m.freq, s.freq)).toBeLessThan(5e-4);
      // its share of the moving mass across the bar, either way
      expect(Math.abs(m.share[1] + m.share[2] - (s.share[1] + s.share[2]))).toBeLessThan(0.01);
    });
    // each part's shapes on its own surface, scaled alike on both: the largest movement 1, at the free end, and the
    // halves meeting at the joint
    for (const p of glued.parts) {
      expect(p.modes).toHaveLength(6);
      for (const sh of p.modes!) expect(sh.length).toBe(p.positions.length);
    }
    const moves = (p: (typeof glued.parts)[number], at: (x: number) => boolean) => {
      let mx = 0;
      for (let i = 0; i < p.positions.length; i += 3) if (at(p.positions[i])) mx = Math.max(mx, Math.hypot(p.modes![0][i], p.modes![0][i + 1], p.modes![0][i + 2]));
      return mx;
    };
    const [a, b] = glued.parts;
    expect(moves(b, (x) => x > 199.9)).toBeCloseTo(1, 3);
    expect(moves(a, () => true)).toBeLessThan(0.5);
    expect(Math.abs(moves(a, (x) => x > 99.9) - moves(b, (x) => x < 100.1))).toBeLessThan(0.01);
  });

  it("buckles pushed at Euler's load, and pulled it does not but would with the load reversed", () => {
    const pushed = runStructural(two({ buckling: { modes: 2 }, loads: [end("b", -1000)] }));
    const b = pushed.buckling!;
    expect(b.factors).toHaveLength(2);
    for (const f of b.factors) expect(rel(f, EULER)).toBeLessThan(0.005);
    // found on a coarser mesh of their own
    expect(b.elements).toBeLessThan(pushed.mesh.elements);
    // the buckled shapes shown, the free end moving most
    expect(pushed.parts.every((p) => p.modes?.length === 2)).toBe(true);
    expect(b.peaks[0][0]).toBeGreaterThan(190);
    const pulled = runStructural(two({ buckling: { modes: 2 }, loads: [end("b", 1000)] }));
    expect(pulled.buckling!.factors).toHaveLength(0);
    expect(rel(pulled.buckling!.reversed!, EULER)).toBeLessThan(0.005);
    expect(pulled.warnings.join(" ")).toMatch(/with the loads reversed it would buckle at 10\.8× them/);
  });

  it("rings lower under a push, each mode beside the one it grew from", () => {
    const r = runStructural(two({ modes: 4, prestress: true, loads: [end("b", -5000)] }));
    const m = r.modal!;
    expect(m.buckles).toBe(false);
    expect(m.unloaded).toHaveLength(4);
    // a push of near half its buckling load: the first bending pair's square down by about that share
    for (let j = 0; j < 2; j++) {
      expect(rel(m.unloaded![j], glued.modal!.modes[j].freq)).toBeLessThan(1e-3);
      const drop = (m.modes[j].freq / m.unloaded![j]) ** 2;
      expect(drop).toBeGreaterThan(0.5);
      expect(drop).toBeLessThan(1 - 5 / EULER + 0.03);
    }
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});

// A steel cantilever 200 mm long, 10 wide (Y) and 6 deep (Z), bending first along Z (vibrationResponse.test.ts's, which
// the voxels answer): in one piece, or glued from two halves
const flat = (glued: boolean, rest: Partial<StructuralInput> = {}): StructuralInput =>
  one({
    parts: glued
      ? [
          { id: "a", name: "a", mesh: box([0, 0, 0], [100, 10, 6]), material: 0 },
          { id: "b", name: "b", mesh: box([100, 0, 0], [200, 10, 6]), material: 0 },
        ]
      : [{ id: "b", name: "b", mesh: box([0, 0, 0], [200, 10, 6]), material: 0 }],
    supports: [{ region: { t: "face", part: glued ? "a" : "b", dir: [-1, 0, 0] } }],
    target: 9000,
    safety: 1.5,
    modes: 6,
    ...rest,
  });
/** its first bending frequency by Euler–Bernoulli, (βL)²/2π·√(EI/ρAL⁴), Hz */
const FLAT_FIRST = (1.875104 ** 2 / (2 * Math.PI)) * Math.sqrt((STEEL.E * ((10 * 6 ** 3) / 12)) / (STEEL.density * 1e-9 * 60 * 200 ** 4));
/** a uniform cantilever's tip moves Γ₁φ₁(L) = 1.566 times its first mode's response (vibrationResponse.test.ts) */
const TIP = 1.56598;
/** Euler–Bernoulli's top-face stress at x per mm of tip movement in the first mode (βL = 1.8751) */
function stressPerTip(x: number): number {
  const bL = 1.875104;
  const sig = (Math.cosh(bL) + Math.cos(bL)) / (Math.sinh(bL) + Math.sin(bL));
  const phi = (s: number) => Math.cosh(bL * s) - Math.cos(bL * s) - sig * (Math.sinh(bL * s) - Math.sin(bL * s));
  const phi2 = (s: number) => Math.cosh(bL * s) + Math.cos(bL * s) - sig * (Math.sinh(bL * s) + Math.sin(bL * s));
  return (STEEL.E * 3 * (bL / 200) ** 2 * phi2(x / 200)) / phi(1);
}
/** the result's von Mises stress on the top face at x, half way across (from the fields inside) */
function topStress(r: StructuralResult, x: number): number {
  const v = r.interior!;
  const i = Math.round((x - v.origin[0]) / v.step[0]);
  const j = Math.round((5 - v.origin[1]) / v.step[1]);
  const k = Math.round((6 - v.origin[2]) / v.step[2]);
  return v.stress![i + v.n[0] * (j + v.n[1] * k)];
}

describe("shaking on the parts' own shapes", { timeout: 300_000 }, () => {
  const zeta = 0.02;
  it("answers a sine sweep through the first mode as beam theory does, in one piece and glued alike", () => {
    const sine = { shake: { lo: 20, hi: 400, accel: 1, dir: [0, 0, 1] as [number, number, number] }, damping: zeta };
    const [r, g] = [runStructural(flat(false, sine)), runStructural(flat(true, sine))];
    expect(g.glued).toHaveLength(1);
    for (const x of [r, g]) {
      expect(x.mesh.tets).toBeTruthy();
      const v = x.vibration!;
      expect(v.kind).toBe("sine");
      const f1 = x.modal!.modes[0].freq;
      // within a few tenths of a percent of Euler–Bernoulli's 125.3 Hz, the worst at it, shaking about Q = 1/2ζ = 25
      // times the slow answer
      expect(rel(f1, FLAT_FIRST)).toBeLessThan(0.005);
      expect(rel(v.at!, f1)).toBeLessThan(0.002);
      expect(v.gain!).toBeGreaterThan(24.5);
      expect(v.gain!).toBeLessThan(26);
      // the tip moves Γ₁φ₁(L)·Q·A/ω₁² relative to the base
      const w1 = 2 * Math.PI * f1;
      expect(rel(x.maxDisp.value, (TIP * G_MM) / (2 * zeta * w1 * w1))).toBeLessThan(0.002);
      expect(x.maxDisp.at[0]).toBeGreaterThan(199.9);
      // the top face stressed as the first mode's curvature says, half way along and near the root
      for (const at of [100, 40]) expect(rel(topStress(x, at), stressPerTip(at) * x.maxDisp.value)).toBeLessThan(0.01);
      // what the support pushes with: the moving mass times the base's acceleration, times the mode's gain
      expect(x.reaction[2]).toBeGreaterThan(13);
      expect(x.reaction[2]).toBeLessThan(15);
      // judged against the fatigue strength of machined steel for 10⁷ cycles
      expect(x.minSafety.mode).toBe("fatigue");
      expect(x.minSafety.allowable).toBeLessThan(190);
      expect(x.materials[0].basis).toBe("fatigue");
      expect(v.cycles).toBe(1e7);
    }
    // the glued halves answer as the one piece
    expect(rel(g.maxDisp.value, r.maxDisp.value)).toBeLessThan(2e-4);
    expect(rel(g.maxStress.value, r.maxStress.value)).toBeLessThan(2e-3);
    expect(rel(g.vibration!.gain!, r.vibration!.gain!)).toBeLessThan(1e-4);
  });

  it("gives the RMS movement of random shaking as Miles' equation does, glued", () => {
    const S = 0.01;
    const r = runStructural(flat(true, { random: { points: [[20, S], [2000, S]], dir: [0, 0, 1] }, damping: zeta, duration: 3600 }));
    const v = r.vibration!;
    expect(v.kind).toBe("random");
    const f1 = r.modal!.modes[0].freq;
    const w1 = 2 * Math.PI * f1;
    // σ = Γ₁φ₁(L)·√(π/2 · f₁ · Q · S)·g / ω₁²
    expect(rel(v.rms!.disp, (TIP * Math.sqrt((Math.PI / 2) * f1 * (1 / (2 * zeta)) * S) * G_MM) / (w1 * w1))).toBeLessThan(0.005);
    // the movement and the stresses shown are 3σ
    expect(rel(r.maxDisp.value, 3 * v.rms!.disp)).toBeLessThan(0.01);
    expect(rel(r.maxStress.value, 3 * v.rms!.stress)).toBeLessThan(0.01);
    // the stress swings at about the first mode's frequency, for an hour
    expect(v.nu0!).toBeGreaterThan(f1);
    expect(v.nu0!).toBeLessThan(2 * f1);
    expect(rel(v.cycles, 3600 * v.nu0!)).toBeLessThan(1e-9);
  });

  it("shakes its loads up and down when the sweep has no acceleration", () => {
    const zeta5 = 0.05;
    const r = runStructural(flat(false, { loads: [{ t: "force", region: { t: "face", part: "b", dir: [1, 0, 0] }, f: [0, 0, -2] }], shake: { lo: 50, hi: 300 }, damping: zeta5 }));
    const v = r.vibration!;
    expect(v.dir).toBeUndefined();
    const f1 = r.modal!.modes[0].freq;
    expect(rel(v.at!, f1)).toBeLessThan(0.01);
    // a 2 N tip force at resonance: the static tip deflection FL³/3EI times about Q = 10 (the first mode takes 97 % of it)
    const tStatic = (2 * 200 ** 3) / (3 * STEEL.E * ((10 * 6 ** 3) / 12));
    expect(r.maxDisp.value).toBeGreaterThan(0.95 * 10 * tStatic);
    expect(r.maxDisp.value).toBeLessThan(1.0 * 10 * tStatic);
    expect(v.gain!).toBeGreaterThan(9.5);
    expect(v.gain!).toBeLessThan(10);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});
