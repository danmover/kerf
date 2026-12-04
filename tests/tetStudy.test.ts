// The strength study on the part's own shape (src/analysis/fe/tetStructural.ts on crates/kerf-fe/src/tet): a bar
// bent by its end in quadratic tetrahedra against beam theory, the same to the last digit with threads as without,
// what it hands back, and the studies it leaves to the voxels.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { mechMaterial } from "../src/analysis/materials";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** A box's twelve triangles, facing out. */
function box(lo: number[], hi: number[]) {
  const P: number[] = [];
  const T: number[] = [];
  const [x0, y0, z0] = lo,
    [x1, y1, z1] = hi;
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

/** A steel bar 100 × 10 × 10 held at one end, 100 N down on the other. */
const bar = (over: Partial<StructuralInput> = {}): StructuralInput => ({
  label: "bar",
  parts: [{ id: "bar", name: "bar", mesh: box([0, 0, 0], [100, 10, 10]), material: 0 }],
  materials: [{ ...mechMaterial("Steel"), E: 210000, nu: 0.3 }],
  supports: [{ region: { t: "face", part: "bar", dir: [-1, 0, 0] } }],
  loads: [{ t: "force", region: { t: "face", part: "bar", dir: [1, 0, 0] }, f: [0, 0, -100] }],
  probes: [
    [100, 5, 5],
    [30, 5, 10],
  ],
  target: 4000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...over,
});

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

beforeAll(() => startHelpers(2));
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("strength studies on the part's own shape", () => {
  it("bends a bar as beam theory says, the same to the last digit with threads as without, and leaves no model behind", { timeout: 60_000 }, () => {
    useTetMesh(true);
    const one = on(FeCore.of(mod), bar());
    const three = on(threadedCore(3), bar());
    expect(one.mesh.tets?.order).toBe(2);
    expect(one.mesh.tets!.sharpCorners).toBe(8);
    expect(one.mesh.elements).toBeGreaterThan(10_000);
    // bending PL³/3EI and shear PL/κGA; the held end's face, kept from narrowing as it would, stiffens it a little
    const want = (100 * 100 ** 3) / (3 * 210000 * (10 ** 4 / 12)) + (100 * 100) / ((5 / 6) * (210000 / 2.6) * 100);
    const end = -one.probes![0]!.disp[2];
    expect(end / want - 1).toBeGreaterThan(-0.015);
    expect(end / want - 1).toBeLessThan(0.002);
    // the bending stress on top 70 from the end, away from the held face: M·c/I
    const sxx = one.probes![1]!.stress[0];
    expect(Math.abs(sxx / ((100 * 70 * 5) / (10 ** 4 / 12)) - 1)).toBeLessThan(0.02);
    // the support takes the load
    expect(one.supports[0].reaction[2]).toBeCloseTo(100, 6);
    expect(one.equilibrium).toBeLessThan(1e-6);
    // and the section through it is filled
    expect(one.interior!.stress!.some((v) => v > 0)).toBe(true);
    for (const k of ["maxDisp", "maxStress", "minSafety"] as const) expect(three[k].value).toBe(one[k].value);
    expect(Array.from(three.parts[0].stress)).toEqual(Array.from(one.parts[0].stress));
    expect(Array.from(three.parts[0].disp)).toEqual(Array.from(one.parts[0].disp));
    expect(tetModelsLive()).toBe(0);
  });

  it("leaves to the voxels what it cannot do, and runs on them when it is off", () => {
    useTetMesh(true);
    expect(on(FeCore.of(mod), bar({ printed: true })).mesh.tets).toBeUndefined();
    expect(on(FeCore.of(mod), bar({ large: true })).mesh.tets).toBeUndefined();
    useTetMesh(false);
    expect(on(FeCore.of(mod), bar()).mesh.tets).toBeUndefined();
    expect(tetModelsLive()).toBe(0);
  });
});
