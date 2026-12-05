// Thermal stress in quadratic tetrahedra on the parts' own shapes (src/analysis/fe/tetStructural.ts Warmth, the core's
// kerf_fe::tet::Tet10::set_warm) against the textbook: a bar warmed evenly grows α·ΔT·L free and pushes with E·α·ΔT
// held, whether its temperature is set or comes from a heat study; a hot plastic softens and weakens as its curve
// says; a temperature that runs straight through a free bar, or through a plate's thickness, bends them without any
// stress, exactly as the free expansion says; parts glued together carry the heat study's temperatures each on its own;
// and a bimetal strip bends as Timoshenko says.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetHeatsLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { ThermalInput } from "../src/analysis/fe/thermal";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { strengthAt, thermalMaterial } from "../src/analysis/thermalMaterials";
import type { SupportSpec } from "../src/analysis/spec";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** A box's surface on a grid of div squares each way (its vertices where the fields are read). */
function gridBox(lo: V3, hi: V3, div: V3): TriMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let a = 0; a < 3; a++)
    for (const side of [0, 1]) {
      const u = (a + 1) % 3,
        v = (a + 2) % 3;
      const nu = div[u],
        nv = div[v];
      const base = pos.length / 3;
      for (let j = 0; j <= nv; j++)
        for (let i = 0; i <= nu; i++) {
          const p = [0, 0, 0];
          p[a] = side ? hi[a] : lo[a];
          p[u] = lo[u] + ((hi[u] - lo[u]) * i) / nu;
          p[v] = lo[v] + ((hi[v] - lo[v]) * j) / nv;
          pos.push(...p);
        }
      for (let j = 0; j < nv; j++)
        for (let i = 0; i < nu; i++) {
          const q = base + i + (nu + 1) * j;
          if (side) idx.push(q, q + 1, q + nu + 2, q, q + nu + 2, q + nu + 1);
          else idx.push(q, q + nu + 2, q + 1, q, q + nu + 1, q + nu + 2);
        }
    }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

const part = (name: string, lo: V3, hi: V3, div: V3, material = 0): FeaPart => ({ id: name, name, mesh: gridBox(lo, hi, div), material });
const bar = () => part("bar", [0, 0, 0], [100, 10, 10], [20, 4, 4]);
const face = (dir: V3, name = "bar") => ({ t: "face" as const, part: name, dir });
const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

/** Held at three corners of its underside, so that it is free to grow and bend: all ways at the first, across and up at the second (along X), up at the third (along Y). */
function threeCorners(lx: number, ly: number): SupportSpec[] {
  const at = (p: V3) => ({ t: "box" as const, at: p, size: [0, 0, 0] as V3 });
  return [
    { region: at([0, 0, 0]) },
    { region: at([lx, 0, 0]), dir: [0, 1, 0] },
    { region: at([lx, 0, 0]), dir: [0, 0, 1] },
    { region: at([0, ly, 0]), dir: [0, 0, 1] },
  ];
}

/** Rollers on the bar's three faces at the origin: it grows any way it likes. */
const rollers: SupportSpec[] = [
  { region: face([-1, 0, 0]), dir: [1, 0, 0] },
  { region: face([0, -1, 0]), dir: [0, 1, 0] },
  { region: face([0, 0, -1]), dir: [0, 0, 1] },
];

/** Sealed (no cooling) at 20 °C, with what is given. */
function heat(over: Partial<ThermalInput>): ThermalInput {
  return { heat: [], fixed: [], cooling: 0, coolingText: "sealed", films: [], ambient: 20, ...over };
}

function input(parts: FeaPart[], materials: string[], over: Partial<StructuralInput>): StructuralInput {
  return {
    label: "thermal stress",
    parts,
    materials: materials.map((m) => mechMaterial(m)),
    thermalMaterials: materials.map((m) => thermalMaterial(m)),
    supports: [],
    loads: [],
    target: 30000,
    printed: false,
    buildDir: [0, 0, 1],
    safety: 2,
    ...over,
  };
}

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

/** Each surface vertex's movement against the exact one (exact(x, y, z)), the worst; and the largest movement. */
function offExact(r: StructuralResult, k: number, exact: (p: V3) => V3): { worst: number; most: number } {
  const f = r.parts[k];
  let worst = 0,
    most = 0;
  for (let v = 0; v < f.positions.length / 3; v++) {
    const e = exact([f.positions[3 * v], f.positions[3 * v + 1], f.positions[3 * v + 2]]);
    worst = Math.max(worst, Math.hypot(f.disp[3 * v] - e[0], f.disp[3 * v + 1] - e[1], f.disp[3 * v + 2] - e[2]));
    most = Math.max(most, Math.hypot(...e));
  }
  return { worst, most };
}

/**
 * The curvatures of part k's underside (z = 0) over x0..x1 × y0..y1 (1/mm, positive where it bows up in the middle):
 * a quadratic fitted to the vertices' movement up by least squares.
 */
function curvatures(r: StructuralResult, k: number, x0: number, x1: number, y0: number, y1: number): { n: number; along: number; across: number; twist: number } {
  const f = r.parts[k];
  const A = Array.from({ length: 6 }, () => new Array<number>(7).fill(0));
  let n = 0;
  for (let v = 0; v < f.positions.length / 3; v++) {
    const [x, y, z] = [f.positions[3 * v], f.positions[3 * v + 1], f.positions[3 * v + 2]];
    if (Math.abs(z) > 1e-9 || x < x0 - 1e-9 || x > x1 + 1e-9 || y < y0 - 1e-9 || y > y1 + 1e-9) continue;
    const row = [1, x, y, x * x, x * y, y * y];
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 6; b++) A[a][b] += row[a] * row[b];
      A[a][6] += row[a] * f.disp[3 * v + 2];
    }
    n++;
  }
  for (let c = 0; c < 6; c++) {
    let p = c;
    for (let q = c + 1; q < 6; q++) if (Math.abs(A[q][c]) > Math.abs(A[p][c])) p = q;
    [A[c], A[p]] = [A[p], A[c]];
    for (let q = 0; q < 6; q++)
      if (q !== c) {
        const m = A[q][c] / A[c][c];
        for (let b = c; b < 7; b++) A[q][b] -= m * A[c][b];
      }
  }
  const s = A.map((row, i) => row[6] / row[i]);
  return { n, along: -2 * s[3], across: -2 * s[5], twist: -s[4] };
}

/**
 * Timoshenko's bimetal strip (1925): the curvature, 1/mm, of two layers t1 under t2 thick (moduli e1, e2; expansions
 * a1, a2) glued and warmed by dt, the second's expanding more bowing it up in the middle.
 */
function timoshenko(t1: number, t2: number, e1: number, e2: number, a1: number, a2: number, dt: number): number {
  const m = t1 / t2,
    n = e1 / e2;
  return (6 * (a2 - a1) * dt * (1 + m) ** 2) / ((t1 + t2) * (3 * (1 + m) ** 2 + (1 + m * n) * (m * m + 1 / (m * n))));
}

beforeAll(async () => {
  await startHelpers(2);
  useTetMesh(true);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("thermal stress on the parts' own shapes", () => {
  const STEEL = { E: mechMaterial("Steel").E, alpha: thermalMaterial("Steel").alpha };

  it("lets a free bar grow by α·ΔT·L without stress", { timeout: 60_000 }, () => {
    // a steel bar 100 × 10 × 10 mm set to 70 °C on rollers: it grows 12e-6 × 50 K = 0.06 % every way, freely
    const inp = input([bar()], ["Steel"], { supports: rollers, uniformTemp: 70 });
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    const grow = STEEL.alpha * 50;
    const { worst, most } = offExact(r, 0, ([x, y, z]) => [grow * x, grow * y, grow * z]);
    expect(rel(most, grow * Math.hypot(100, 10, 10))).toBeLessThan(1e-12);
    expect(worst / most).toBeLessThan(1e-6);
    expect(rel(r.maxDisp.value, most)).toBeLessThan(1e-6);
    // no stress: what is left is the solve's own tolerance, some hundred-thousandths of E·α·ΔT
    expect(r.maxStress.value).toBeLessThan(1e-4 * STEEL.E * grow);
    // the temperature set, where it starts from, and how hot that is for steel
    expect(r.thermal!.refTemp).toBe(20);
    expect(r.thermal!.ambient).toBe(70);
    expect(r.thermal!.ambientWhy).toBe("the temperature: set for the whole model");
    expect(r.thermal!.parts).toEqual([expect.objectContaining({ name: "bar", max: 70, mean: 70, limit: 350, material: "Steel (mild, S275)" })]);
    expect(r.ranges.temp).toEqual([70, 70]);
    for (const t of r.parts[0].temp!) expect(t).toBe(70);
    expect(r.minSafety.tempC).toBe(70);
    const inside = r.interior!.temp!;
    expect(inside.some((t) => t === 70)).toBe(true);
    for (const t of inside) expect(t === 0 || t === 70).toBe(true);
    expect(r.warnings).toEqual([]);
    // the same to the last digit on threads, and nothing left behind
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[0].disp)).toEqual(Array.from(r.parts[0].disp));
    expect(Array.from(t.parts[0].stress)).toEqual(Array.from(r.parts[0].stress));
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("gives E·α·ΔT in a bar held at both ends, set to a temperature or warmed so by a heat study", { timeout: 60_000 }, () => {
    const held: SupportSpec[] = [...rollers, { region: face([1, 0, 0]), dir: [1, 0, 0] }];
    const push = STEEL.E * STEEL.alpha * 50;
    const r = on(FeCore.of(mod), input([bar()], ["Steel"], { supports: held, uniformTemp: 70 }));
    expect(r.mesh.tets).toBeDefined();
    expect(rel(r.maxStress.value, push)).toBeLessThan(1e-5);
    expect(rel(r.minSafety.value, 275 / push)).toBeLessThan(1e-5);
    expect(r.minSafety).toEqual(expect.objectContaining({ tempC: 70, allowable: 275 }));
    // the same from a heat study: both ends held at 70 °C and no cooling, so the whole bar sits at 70 °C
    const h = on(FeCore.of(mod), input([bar()], ["Steel"], { supports: held, refTemp: 20, thermal: heat({ fixed: [{ region: face([-1, 0, 0]), temp: 70 }, { region: face([1, 0, 0]), temp: 70 }] }) }));
    expect(h.mesh.tets).toBeDefined();
    expect(h.heatOnly).toBeFalsy();
    expect(rel(h.maxStress.value, push)).toBeLessThan(1e-5);
    for (const t of h.parts[0].temp!) expect(Math.abs(t - 70)).toBeLessThan(1e-5);
    expect(Math.abs(h.thermal!.maxTemp.value - 70)).toBeLessThan(1e-5);
    expect(h.thermal!.refTemp).toBe(20);
    expect(h.thermal!.ambient).toBe(20);
    expect(Math.abs(h.ranges.temp![0] - 70)).toBeLessThan(1e-5);
    expect(Math.abs(h.ranges.temp![1] - 70)).toBeLessThan(1e-5);
    expect(h.warnings).toEqual([]);
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("softens and weakens a hot plastic as its curve says", { timeout: 60_000 }, () => {
    // a PLA bar held at one end with 5 N down on the other, cold and at 45 °C (set to start from there: no expansion):
    // as stiff as the share of its strength it keeps there, the same stresses, and that much less allowed
    const load = [{ t: "force" as const, region: face([1, 0, 0]), f: [0, 0, -5] as V3 }];
    const fix = [{ region: face([-1, 0, 0]) }];
    const cold = on(FeCore.of(mod), input([bar()], ["PLA"], { supports: fix, loads: load }));
    const warm = on(FeCore.of(mod), input([bar()], ["PLA"], { supports: fix, loads: load, uniformTemp: 45, refTemp: 45 }));
    expect(cold.mesh.tets).toBeDefined();
    expect(warm.mesh.tets).toBeDefined();
    const keeps = strengthAt(thermalMaterial("PLA"), 45);
    expect(keeps).toBeCloseTo(0.62, 2);
    expect(rel(warm.maxDisp.value, cold.maxDisp.value / keeps)).toBeLessThan(1e-6);
    expect(rel(warm.maxStress.value, cold.maxStress.value)).toBeLessThan(1e-6);
    expect(rel(warm.minSafety.value, cold.minSafety.value * keeps)).toBeLessThan(1e-6);
    expect(warm.minSafety.tempC).toBe(45);
    expect(rel(warm.minSafety.allowable!, 45 * keeps)).toBeLessThan(1e-12);
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("carries no stress from a temperature that runs straight along a free bar", { timeout: 60_000 }, () => {
    // its ends held at 20 and 120 °C by the heat study, sealed: 1 K/mm along it, and so free strains α·x every way,
    // which fit together with no stress at all: u = α·(x² − y² − z², 2xy, 2xz)/2 from the corner held
    const r = on(FeCore.of(mod), input([bar()], ["Steel"], { supports: threeCorners(100, 10), refTemp: 20, thermal: heat({ fixed: [{ region: face([-1, 0, 0]), temp: 20 }, { region: face([1, 0, 0]), temp: 120 }] }) }));
    expect(r.mesh.tets).toBeDefined();
    const a = STEEL.alpha;
    const { worst, most } = offExact(r, 0, ([x, y, z]) => [(a * (x * x - y * y - z * z)) / 2, a * x * y, a * x * z]);
    expect(rel(most, (a * (100 ** 2 + 10 ** 2 + 10 ** 2)) / 2)).toBeLessThan(1e-12);
    expect(worst / most).toBeLessThan(1e-5);
    expect(r.maxStress.value).toBeLessThan(1e-4 * STEEL.E * a * 100);
    // its temperatures on its surface, as the heat study has them
    const f = r.parts[0];
    for (let v = 0; v < f.positions.length / 3; v++) expect(Math.abs(f.temp![v] - (20 + f.positions[3 * v]))).toBeLessThan(1e-5);
    expect(r.warnings).toEqual([]);
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("carries the heat study's temperatures into each of the parts glued together", { timeout: 60_000 }, () => {
    // the bar as two halves glued end to end, warmed 1 K/mm along it as one piece: still no stress, and the same
    // movement through both halves as through the bar in one piece
    const halves = [part("a", [0, 0, 0], [50, 10, 10], [10, 4, 4]), part("b", [50, 0, 0], [100, 10, 10], [10, 4, 4])];
    const r = on(FeCore.of(mod), input(halves, ["Steel"], { supports: threeCorners(100, 10), refTemp: 20, thermal: heat({ fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }, { region: face([1, 0, 0], "b"), temp: 120 }] }) }));
    expect(r.mesh.tets).toBeDefined();
    expect(r.parts.map((p) => p.name)).toEqual(["a", "b"]);
    const a = STEEL.alpha;
    const exact = ([x, y, z]: V3): V3 => [(a * (x * x - y * y - z * z)) / 2, a * x * y, a * x * z];
    for (const k of [0, 1]) expect(offExact(r, k, exact).worst / ((a * 10200) / 2)).toBeLessThan(1e-4);
    expect(r.maxStress.value).toBeLessThan(1e-3 * STEEL.E * a * 100);
    r.parts.forEach((f) => {
      for (let v = 0; v < f.positions.length / 3; v++) expect(Math.abs(f.temp![v] - (20 + f.positions[3 * v]))).toBeLessThan(1e-5);
    });
    expect(r.thermal!.parts.map((p) => p.name)).toEqual(["a", "b"]);
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("bends a bimetal strip as Timoshenko says", { timeout: 120_000 }, () => {
    // steel 1 mm thick under brass 1 mm thick, 60 × 12 mm, glued and warmed evenly from 20 to 120 °C: brass expands
    // more and bows it up in the middle. Read away from its ends and sides (where it settles within a thickness or
    // so), it bends the same both ways, as Timoshenko's strip: the two given one Poisson's ratio, as his strip has
    // (unlike ones bend it a few hundredths of a percent apart along and across, by how its sides pull it)
    const strip = [part("steel", [0, 0, 0], [60, 12, 1], [30, 6, 1], 0), part("brass", [0, 0, 1], [60, 12, 2], [30, 6, 1], 1)];
    const [s, b] = [mechMaterial("Steel"), mechMaterial("Brass")].map((m) => ({ ...m, nu: 0.3 }));
    const inp = input(strip, ["Steel", "Brass"], { supports: threeCorners(60, 12), uniformTemp: 120, materials: [s, b] });
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    const k = timoshenko(1, 1, s.E, b.E, STEEL.alpha, thermalMaterial("Brass").alpha, 100);
    const c = curvatures(r, 0, 6, 54, 4, 8);
    expect(c.n).toBe(75);
    expect(rel(c.along, k)).toBeLessThan(3e-5);
    expect(rel(c.across, k)).toBeLessThan(3e-5);
    expect(Math.abs(c.twist)).toBeLessThan(1e-6 * k);
    // the brass at 120 °C: still within its limit (200 °C)
    expect(r.thermal!.parts.map((p) => [p.name, p.max])).toEqual([
      ["steel", 120],
      ["brass", 120],
    ]);
    // the same to the last digit on threads, and nothing left behind
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[0].disp)).toEqual(Array.from(r.parts[0].disp));
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });

  it("bends a plate warmed through its thickness without stress, and says when it turns too far for a small-deflection answer", { timeout: 120_000 }, () => {
    // a steel plate 300 × 20 × 2 mm, its underside held at 20 °C and its top at 300 °C (140 K/mm through it), sealed:
    // it curls up into a bowl of curvature α·140 K/mm both ways with no stress, its ends turning some 14°
    const plate = part("plate", [0, 0, 0], [300, 20, 2], [60, 4, 1]);
    const r = on(FeCore.of(mod), input([plate], ["Steel"], { supports: threeCorners(300, 20), refTemp: 20, thermal: heat({ fixed: [{ region: face([0, 0, -1], "plate"), temp: 20 }, { region: face([0, 0, 1], "plate"), temp: 300 }] }) }));
    expect(r.mesh.tets).toBeDefined();
    const k = STEEL.alpha * 140;
    const c = curvatures(r, 0, 10, 290, 5, 15);
    expect(rel(c.along, k)).toBeLessThan(1e-4);
    expect(rel(c.across, k)).toBeLessThan(1e-3);
    expect(r.maxStress.value).toBeLessThan(1e-4 * STEEL.E * STEEL.alpha * 300);
    expect(r.warnings).toEqual([expect.stringMatching(/^Parts turn up to 1[45]° under the loads, where a small-deflection answer is only rough; with temperatures Kerf cannot solve it for large deflection yet\.$/)]);
    expect([tetModelsLive(), tetHeatsLive()]).toEqual([0, 0]);
  });
});
