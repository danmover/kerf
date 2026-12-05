// Natural frequencies and buckling on the parts' own shapes (src/analysis/fe/tetStructural.ts on crates/kerf-fe
// src/tet/eigen.rs): a steel bar 200 × 10 × 10 held at one end, in one piece and glued from two halves meshed apart,
// rings at the same frequencies (Timoshenko's beam's, its moving mass nearly all of it); pushed at its free end it
// buckles at Euler's load, pulled it does not (but would with the load reversed), and under a push its frequencies
// drop; each part shows the shapes on its own surface. (NAFEMS FV32 and the Euler column are in the verify suite.)

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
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
