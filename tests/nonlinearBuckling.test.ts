// Nonlinear buckling on the parts' own shapes (src/analysis/fe/tetStructural.ts tetLarge on crates/kerf-fe
// src/tet/large.rs): the Euler column drawn a little off true in its first buckled shape and loaded on past its
// buckling load bows as an imperfect column does (a further δ₀·λ/(λcr − λ) on the way up, Southwell's line giving back
// its buckling load), bends on without snapping once past it, and first yields where its bow's bending brings its stress
// to the yield stress; run unasked when the lowest factor is low and not when it is high or asked not to, said in words
// and judged, the study's own answers left as they were, and every model given back. Thin walls alike (shells.ts
// wallLarge on crates/kerf-fe src/shell, von Kármán in each triangle's plane): a square plate drawn off true bows as
// von Kármán's plate does on the way up, its buckling load read off its path, and carries twice it without collapsing.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shellModelsLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { mechMaterial } from "../src/analysis/materials";
import type { LoadSpec, RegionSpec, StructuralSpec } from "../src/analysis/spec";
import type { V3 } from "../src/analysis/fe/voxel";
import { bucklingText, bucklingVerdict } from "../src/analysis/thermalSummary";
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
const end = (fx: number): LoadSpec => ({ t: "force", region: { t: "face", part: "bar", dir: [1, 0, 0] }, f: [fx, 0, 0] });
/** a steel bar 200 × 10 × 10 held at its foot (x = 0), pushed along it at its free end */
const column = (push: number, rest: Partial<StructuralInput> = {}): StructuralInput => ({
  label: "column",
  parts: [{ id: "bar", name: "bar", mesh: box([0, 0, 0], [200, 10, 10]), material: 0 }],
  materials: [STEEL],
  supports: [{ region: { t: "face", part: "bar", dir: [-1, 0, 0] } }],
  loads: [end(-push)],
  target: 20000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...rest,
});
// Euler's load for a column fixed at its foot, π²EI/(4L²), over 1000 N
const EULER = (Math.PI ** 2 * 210000 * (10 ** 4 / 12)) / (4 * 200 * 200) / 1000;
const rel = (a: number, b: number) => Math.abs(a / b - 1);
/** an aluminium plate 200 × 200 × 2 mm as a thin wall, simply supported all round, pushed on two opposite edges */
const plate = (push: number, buckling: StructuralInput["buckling"]): StructuralInput => {
  const side = (dir: V3): RegionSpec => ({ t: "face", part: "plate", dir });
  const pin = (at: V3, dir: V3) => ({ region: { t: "sphere", at, r: 1 } as RegionSpec, dir });
  return {
    label: "plate",
    parts: [{ id: "plate", name: "plate", mesh: box([0, 0, 0], [200, 200, 2]), material: 0, shell: { kind: "sheet", t: 2 } }],
    materials: [{ ...STEEL, name: "aluminium", E: 70000, density: 2.7 }],
    elements: "shells",
    supports: [...([[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0]] as V3[]).map((d) => ({ region: side(d), dir: [0, 0, 1] as V3 })), pin([100, 100, 2], [1, 0, 0]), pin([100, 100, 2], [0, 1, 0]), pin([140, 100, 2], [0, 1, 0])],
    loads: [
      { t: "force", region: side([1, 0, 0]), f: [-push, 0, 0] },
      { t: "force", region: side([-1, 0, 0]), f: [push, 0, 0] },
    ],
    target: 20000,
    printed: false,
    buildDir: [0, 0, 1],
    safety: 2,
    buckling,
  };
};
// a simply supported square plate's buckling load (k = 4), 4π²D/b² per mm of its 200 mm edge, over 1000 N
const PLATE = ((4 * Math.PI ** 2 * ((70000 * 8) / (12 * (1 - 0.09)))) / 200 ** 2) * (200 / 1000);
const spec = (r: StructuralResult, imperfection?: number) =>
  ({ kind: "structural", label: r.label, safety: 2, supports: [], loads: [], buckling: { modes: 1, safety: 3, ...(imperfection !== undefined ? { imperfection } : {}) } }) as unknown as StructuralSpec;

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

describe("nonlinear buckling of a part drawn a little off true", { timeout: 300_000 }, () => {
  it("bows an imperfect column as Southwell says, bends on past its buckling load, and yields it where its bending does", () => {
    const r = runStructural(column(1000, { buckling: { modes: 1, imperfection: 0.2 } }));
    const b = r.buckling!;
    const lg = b.large!;
    expect(lg).toBeTruthy();
    expect(lg.given).toBe(true);
    expect(lg.imperfection).toBe(0.2);
    expect(rel(b.factors[0], EULER)).toBeLessThan(0.005);
    // the free end's corner is the point followed, bowing across the bar
    expect(lg.at[0]).toBeCloseTo(200, 6);
    expect(Math.abs(lg.dir[0])).toBeLessThan(0.1);
    // Southwell's line gives back its buckling load
    expect(rel(lg.southwell!, EULER)).toBeLessThan(0.01);
    // the bow on the way up, a further δ₀·λ/(λcr − λ) of the 0.2 mm drawn in
    const lcr = b.factors[0];
    const up = lg.path.filter((p) => p.lam > 0.2 * lcr && p.lam < 0.92 * lcr);
    expect(up.length).toBeGreaterThanOrEqual(3);
    for (const p of up) expect(rel(p.along, (0.2 * p.lam) / (lcr - p.lam))).toBeLessThan(0.03);
    // on past it without snapping: bowed a tenth of its length, carrying its buckling load and next to no more
    expect(lg.end).toBe("far");
    expect(lg.path[lg.path.length - 1].along).toBeGreaterThanOrEqual(20);
    expect(lg.path.every((p, i) => i === 0 || p.lam > lg.path[i - 1].lam)).toBe(true);
    expect(lg.top).toBeLessThan(lcr);
    expect(lg.top).toBeGreaterThan(0.98 * lcr);
    // first yield: at the foot, λ·P/A·(1 + δ·A/Z) with the free end bowed δ = δ₀·λcr/(λcr − λ) off true (A/Z = 6/10 per mm)
    // brings the stress to the yield stress where the straight column's safety factor Y is λ·(1 + δ·0.6)
    const Y = r.minSafety.nearBoundary && r.minSafety.away ? r.minSafety.away.value : r.minSafety.value;
    let [lo, hi] = [0, lcr];
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2;
      if (mid * (1 + 0.6 * ((0.2 * lcr) / (lcr - mid))) < Y) lo = mid;
      else hi = mid;
    }
    expect(Y).toBeGreaterThan(lcr);
    expect(rel(lg.firstYield!, lo)).toBeLessThan(0.03);
    // under the loads as given the bow barely raises its stress: (1 + 0.6·0.2·λcr/(λcr − 1)) − 1, 13 %
    expect(lg.growth!).toBeGreaterThan(0.05);
    expect(lg.growth!).toBeLessThan(0.25);
    // in words, and judged: it first yields near nine times the loads and collapses at none, so it passes
    const words = bucklingText(spec(r, 0.2), r)!.detail;
    expect(words).toMatch(/Drawn 0\.2 mm off true in its first buckled shape \(as asked\)/);
    expect(words).toMatch(/bends on without snapping/);
    expect(words).toMatch(/first reaches the allowable at 9\.\d\d× the loads/);
    expect(words).toMatch(/Southwell's estimate/);
    expect(bucklingVerdict(spec(r, 0.2), r)!.status).toBe("pass");
    expect(tetModelsLive()).toBe(0);
  });

  it("runs unasked where the lowest factor is low, not where it is high or asked not to, the study's answers alike", () => {
    // 2000 N: buckles at 5.4× the loads, so the part is drawn a thousandth of its 200 mm length off true by itself
    const auto = runStructural(column(2000, { buckling: { modes: 1 } }));
    const lg = auto.buckling!.large!;
    expect(lg.given).toBe(false);
    expect(lg.imperfection).toBeCloseTo(0.2, 9);
    expect(rel(lg.southwell!, EULER / 2)).toBeLessThan(0.01);
    expect(bucklingText(spec(auto), auto)!.detail).toMatch(/a thousandth of its longest side/);
    // asked not to: the perfect part's buckling loads alone, and its answers the same to the last bit
    const none = runStructural(column(2000, { buckling: { modes: 1, imperfection: 0 } }));
    expect(none.buckling!.large).toBeUndefined();
    expect(none.buckling!.factors[0]).toBe(auto.buckling!.factors[0]);
    expect(none.maxDisp.value).toBe(auto.maxDisp.value);
    expect(none.maxStress.value).toBe(auto.maxStress.value);
    expect(none.minSafety.value).toBe(auto.minSafety.value);
    // 1000 N buckles it at 10.8×: high enough that the imperfect part is not followed unasked
    const high = runStructural(column(1000, { buckling: { modes: 1 } }));
    expect(high.buckling!.large).toBeUndefined();
    expect(tetModelsLive()).toBe(0);
  });
});

describe("nonlinear buckling of thin walls drawn a little off true", { timeout: 300_000 }, () => {
  it("bows an imperfect plate as von Kármán's does, reads its buckling load off the path, and carries twice it", () => {
    const r = runStructural(plate(1000, { modes: 1, imperfection: 0.2 }));
    const b = r.buckling!;
    const lg = b.large!;
    expect(lg).toBeTruthy();
    expect(lg.given).toBe(true);
    expect(lg.imperfection).toBe(0.2);
    const lcr = b.factors[0];
    expect(rel(lcr, PLATE)).toBeLessThan(0.005);
    // its middle is the point followed, bowing out of the plate
    expect(Math.hypot(lg.at[0] - 100, lg.at[1] - 100)).toBeLessThan(5);
    expect(Math.abs(lg.dir[2])).toBeCloseTo(1, 6);
    // the bow on the way up, a further W₀·λ/(λcr − λ) of the 0.2 mm drawn in while it is small beside the 2 mm wall
    const up = lg.path.filter((p) => p.lam > 0.2 * lcr && p.lam < 0.45 * lcr);
    expect(up.length).toBeGreaterThanOrEqual(2);
    for (const p of up) expect(rel(p.along, (0.2 * p.lam) / (lcr - p.lam))).toBeLessThan(0.02);
    // its buckling load read off the path as von Kármán's plate bows; Southwell's line, which the plate's stiffening
    // bends up, is not used
    expect(rel(lg.readOff!, PLATE)).toBeLessThan(0.005);
    expect(lg.southwell).toBeNull();
    // a plate stiffens as it ripples: twice its buckling load without collapsing, the load rising all the way
    expect(lg.end).toBe("reached");
    expect(rel(lg.top, 2 * lcr)).toBeLessThan(1e-9);
    expect(lg.path.every((p, i) => i === 0 || p.lam > lg.path[i - 1].lam)).toBe(true);
    // its stresses along the way: the plate's own under the loads as given, then the bow's bending
    expect(lg.linearPeak).toBeGreaterThan(0.9 * (1000 / (200 * 2)));
    expect(lg.growth!).toBeGreaterThan(0.02);
    expect(lg.growth!).toBeLessThan(0.2);
    expect(lg.path[lg.path.length - 1].peak).toBeGreaterThan(20 * lg.linearPeak);
    // in words, and judged: it stays under the allowable to twice its buckling load, so it passes
    const words = bucklingText(spec(r, 0.2), r)!.detail;
    expect(words).toMatch(/Drawn 0\.2 mm off true in its first buckled shape \(as asked\)/);
    expect(words).toMatch(/carries twice its buckling load without collapsing/);
    expect(words).toMatch(/Its buckling load read off how it bows on the way up, 10\.1\d×, agrees with the buckling search's/);
    expect(words).not.toMatch(/Southwell/);
    expect(bucklingVerdict(spec(r, 0.2), r)!.status).toBe("pass");
    expect(shellModelsLive()).toBe(0);
  });

  it("runs unasked for walls where the lowest factor is low, not where it is high or asked not to, the study's answers alike", () => {
    // 2000 N: buckles at 5.1× the loads, so the plate is drawn a thousandth of its 200 mm side off true by itself
    const auto = runStructural(plate(2000, { modes: 1 }));
    const lg = auto.buckling!.large!;
    expect(lg.given).toBe(false);
    expect(lg.imperfection).toBeCloseTo(0.2, 9);
    expect(rel(lg.readOff!, PLATE / 2)).toBeLessThan(0.005);
    expect(bucklingText(spec(auto), auto)!.detail).toMatch(/a thousandth of its longest side/);
    // asked not to: the perfect walls' buckling loads alone, and their answers the same to the last bit
    const none = runStructural(plate(2000, { modes: 1, imperfection: 0 }));
    expect(none.buckling!.large).toBeUndefined();
    expect(none.buckling!.factors[0]).toBe(auto.buckling!.factors[0]);
    expect(none.maxDisp.value).toBe(auto.maxDisp.value);
    expect(none.maxStress.value).toBe(auto.maxStress.value);
    expect(none.minSafety.value).toBe(auto.minSafety.value);
    // 1000 N buckles it at 10.1×: high enough that the imperfect walls are not followed unasked
    const high = runStructural(plate(1000, { modes: 1 }));
    expect(high.buckling!.large).toBeUndefined();
    expect(shellModelsLive()).toBe(0);
  });
});
