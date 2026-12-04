// Strength studies of assemblies on the parts' own shapes (src/analysis/fe/tetStructural.ts runJoined on
// crates/kerf-fe/src/tet/joined.rs): a bar cut in two and glued bends as the whole bar does, of two materials as beam
// theory says, the same to the last digit with threads as without; parts drawn overlapping join through the overlap;
// supports and loads go on the assembly's outside only; a part nothing holds is left to the voxels, which say so; and a
// library screw joins its tapped hole and the plate under its head.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { joinedWhy } from "../src/analysis/fe/tetStructural";
import { mechMaterial } from "../src/analysis/materials";
import { structuralInput } from "../src/analysis/runtime";
import type { StructuralSpec } from "../src/analysis/spec";
import { buildPart, meshShape } from "../src/kernel/build";
import { evaluate } from "../src/lang/evaluator";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";
import { initKernel } from "./helpers/kernel";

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

const steel = { ...mechMaterial("Steel"), E: 210000, nu: 0.3 };
const alu = { ...mechMaterial("Aluminium 6061-T6"), E: 70000, nu: 0.33 };

/** A steel bar 100 × 10 × 10 held at x = 0, 100 N down at x = 100: whole, or as parts (each [name, from x, to x, material]). */
const bar = (parts: [string, number, number, number][] = [["bar", 0, 100, 0]], over: Partial<StructuralInput> = {}): StructuralInput => ({
  label: "bar",
  parts: parts.map(([name, a, b, material]) => ({ id: name, name, mesh: box([a, 0, 0], [b, 10, 10]), material })),
  materials: [steel, alu],
  supports: [{ region: { t: "face", part: parts[0][0], dir: [-1, 0, 0] } }],
  loads: [{ t: "force", region: { t: "face", part: parts[parts.length - 1][0], dir: [1, 0, 0] }, f: [0, 0, -100] }],
  probes: [
    [100, 5, 5],
    [30, 5, 10],
    [50, 5, 10],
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

beforeAll(async () => {
  await initKernel();
  await startHelpers(2);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("strength studies of assemblies on the parts' own shapes", () => {
  it("bends a bar cut in two and glued as the whole bar, the same to the last digit with threads as without", { timeout: 120_000 }, () => {
    useTetMesh(true);
    const whole = on(FeCore.of(mod), bar());
    const halves: [string, number, number, number][] = [
      ["inner", 0, 50, 0],
      ["outer", 50, 100, 0],
    ];
    const one = on(FeCore.of(mod), bar(halves));
    const three = on(threadedCore(3), bar(halves));
    expect(one.mesh.tets?.order).toBe(2);
    expect(one.parts.map((p) => p.name)).toEqual(["inner", "outer"]);
    // glued over the whole cut, 10 × 10
    expect(one.glued).toHaveLength(1);
    expect(one.glued![0].area).toBeCloseTo(100, 6);
    // the end's movement and the bending stress, at 30 from the end and right at the cut, as the whole bar's
    const end = (r: StructuralResult) => -r.probes![0]!.disp[2];
    expect(Math.abs(end(one) / end(whole) - 1)).toBeLessThan(0.003);
    expect(Math.abs(one.probes![1]!.stress[0] / whole.probes![1]!.stress[0] - 1)).toBeLessThan(0.01);
    expect(Math.abs(one.probes![2]!.stress[0] / ((100 * 50 * 5) / (10 ** 4 / 12)) - 1)).toBeLessThan(0.02);
    // the look round the probe at the cut takes in both halves
    expect(one.probes![2]!.band).toBeDefined();
    expect(one.supports[0].reaction[2]).toBeCloseTo(100, 5);
    expect(one.equilibrium).toBeLessThan(1e-6);
    expect(Math.abs(one.maxStress.value / whole.maxStress.value - 1)).toBeLessThan(0.02);
    // the deciding peak's band: the lowest safety factor's, or where that is at the held end, the lowest a short way off
    expect((one.minSafety.nearBoundary ? one.minSafety.away! : one.minSafety).band).toBeDefined();
    expect(one.maxDisp.band).toBeDefined();
    expect(Math.abs(one.mass / whole.mass - 1)).toBeLessThan(1e-3);
    expect(one.interior!.stress!.some((v) => v > 0)).toBe(true);
    for (const k of ["maxDisp", "maxStress", "minSafety"] as const) expect(three[k].value).toBe(one[k].value);
    for (let i = 0; i < 2; i++) {
      expect(Array.from(three.parts[i].stress)).toEqual(Array.from(one.parts[i].stress));
      expect(Array.from(three.parts[i].disp)).toEqual(Array.from(one.parts[i].disp));
    }
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });

  it("bends a bar of steel and aluminium as beam theory says, each part judged by its own material", { timeout: 60_000 }, () => {
    useTetMesh(true);
    const r = on(
      FeCore.of(mod),
      bar([
        ["root", 0, 50, 0],
        ["tip", 50, 100, 1],
      ]),
    );
    expect(r.mesh.tets).toBeDefined();
    // ∫M·m/EI over each half, and the shear, as for the whole bar (whose held face stiffens it a little)
    const I = 10 ** 4 / 12;
    const want = (100 * (100 ** 3 - 50 ** 3)) / (3 * steel.E * I) + (100 * 50 ** 3) / (3 * alu.E * I) + (100 * 50) / ((5 / 6) * (steel.E / 2.6) * 100) + (100 * 50) / ((5 / 6) * (alu.E / 2.66) * 100);
    const end = -r.probes![0]!.disp[2];
    expect(end / want - 1).toBeGreaterThan(-0.015);
    expect(end / want - 1).toBeLessThan(0.003);
    // the highest stress is at the steel root, judged on steel
    expect(r.minSafety.material).toBe(steel.name);
    expect(r.maxStress.at[0]).toBeLessThan(25);
    expect(tetModelsLive()).toBe(0);
  });

  it("joins parts drawn overlapping through the overlap", { timeout: 60_000 }, () => {
    useTetMesh(true);
    const whole = on(FeCore.of(mod), bar());
    const r = on(
      FeCore.of(mod),
      bar([
        ["inner", 0, 52, 0],
        ["outer", 48, 100, 0],
      ]),
    );
    expect(r.mesh.tets).toBeDefined();
    expect(r.glued).toHaveLength(1);
    // a little stiffer for the overlap's double material (about 1% at the end, from the bending moment there)
    const ratio = -r.probes![0]!.disp[2] / -whole.probes![0]!.disp[2];
    expect(ratio).toBeLessThan(1);
    expect(ratio).toBeGreaterThan(0.97);
    expect(r.supports[0].reaction[2]).toBeCloseTo(100, 5);
    expect(tetModelsLive()).toBe(0);
  });

  it("puts supports and loads on the assembly's outside only, and leaves a part nothing holds to the voxels", { timeout: 60_000 }, () => {
    useTetMesh(true);
    const stack: [string, number, number, number][] = [
      ["lower", 0, 50, 0],
      ["upper", 50, 100, 0],
    ];
    // the lower half's end at the cut lies on the upper half: no load goes on it, here or with voxels
    expect(() => on(FeCore.of(mod), bar(stack, { loads: [{ t: "force", region: { t: "face", part: "lower", dir: [1, 0, 0] }, f: [0, 0, -100] }] }))).toThrow(/does not touch/);
    // a zone round the cut holds the sides there, not the faces glued together
    const zone = bar(stack, { supports: [{ region: { t: "box", at: [50, 5, 5], size: [2, 12, 12] } }] });
    const r = on(FeCore.of(mod), zone);
    expect(r.mesh.tets).toBeDefined();
    const held = r.supports[0].markers;
    for (let i = 0; i < held.length; i += 6) {
      const [y, z] = [held[i + 1], held[i + 2]];
      expect(Math.min(y, 10 - y, z, 10 - z)).toBeLessThan(1e-6);
    }
    // a part 10 mm off the other, held by nothing: the voxels say so (a gap under a voxel across they fill)
    expect(() =>
      on(
        FeCore.of(mod),
        bar([
          ["held", 0, 45, 0],
          ["loose", 55, 100, 0],
        ]),
      ),
    ).toThrow(/not connected to any support/);
    expect(joinedWhy).toMatch(/loose is held by no support/);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });

  it("glues a library screw into its tapped hole and under its head, and the plates it holds together", { timeout: 120_000 }, () => {
    useTetMesh(true);
    const m = evaluate(`design "bolted"
part top {
  material: "Steel"
  body box(60, 60, 10, at: (30, 30, 10))
  cut hole(d: 8.4, through: true, at: (30, 30, 20))
}
part base {
  material: "Aluminium 6061-T6"
  body box(60, 60, 10, at: (30, 30, 0))
  cut hole(d: 6.8, depth: 9, at: (30, 30, 10))
}
component bolt_1 = lib.screw(M8, 16, grade: "8.8") { at: (30, 30, 20), axis: -Z }
analysis "Bolted" {
  parts: [top, base, bolt_1]
  fix: face(base, -Z)
  load: force(face(top, +X), (2kN, 0, 0))
  resolution: 1.6mm
}
`);
    expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const spec = m.analyses[0] as StructuralSpec;
    const parts = m.parts.filter((p) => spec.parts.includes(p.name));
    const meshes = new Map(parts.map((p) => [p.hash, meshShape(buildPart(p.recipe), "preview")]));
    const r = on(threadedCore(3), structuralInput(spec, parts, false, new Map(), (h) => meshes.get(h))!.input!);
    expect(r.mesh.tets).toBeDefined();
    const glued = new Map(r.glued!.map((g) => [[...g.parts].sort().join("+"), g.area]));
    // the plates over all their faces that meet (less the holes), the thread over its engagement in the tapped hole
    // (drawn as the screw's full diameter in the tap drill's hole: they overlap), the head on the top plate
    expect(glued.get("base+top")!).toBeGreaterThan(0.95 * (3600 - Math.PI * 4.2 ** 2));
    expect(glued.get("base+bolt_1")!).toBeGreaterThan(0.8 * Math.PI * 6.8 * 6);
    expect(glued.get("bolt_1+top")!).toBeGreaterThan(30);
    expect(r.reaction[0]).toBeCloseTo(-2000, 3);
    expect(r.equilibrium).toBeLessThan(1e-6);
    expect(r.parts.map((p) => p.name).sort()).toEqual(["base", "bolt_1", "top"]);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});
