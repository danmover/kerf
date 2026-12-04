// Strength studies of thin walls with solid parts in one model (src/analysis/fe/mixed.ts on
// crates/kerf-fe/src/tet/walls.rs): the walls as shells in the middle of their material, the solid parts in
// tetrahedra, each wall following the solid where it rests on it. A plate carried on from a block's end face and a rib
// standing on a block bend as the same parts all solid do, in a few iterations where all solid takes tens; the load
// goes on whichever side its region reaches, a support holds whichever it reaches, and every part must be held; and
// where the solids cannot be solved in tetrahedra the study is solved all as solids, saying why.

import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { FeCore, joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { mechMaterial } from "../src/analysis/materials";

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

type Part = StructuralInput["parts"][number];
const solid = (name: string, lo: number[], hi: number[]): Part => ({ id: name, name, mesh: box(lo, hi), material: 0 });
const sheet = (name: string, lo: number[], hi: number[], t: number): Part => ({ ...solid(name, lo, hi), shell: { kind: "sheet", t } });
/** the parts as walls with solids (the walls' parts with shell), or all solid */
const study = (parts: Part[], over: Partial<StructuralInput>, mixed = true): StructuralInput => ({
  label: "mixed",
  parts: mixed ? parts : parts.map((p) => ({ ...p, shell: undefined })),
  materials: [steel],
  supports: [],
  loads: [],
  target: 20000,
  h: 1.5,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...(mixed ? { elements: "shells" as const } : {}),
  ...over,
});

function run(inp: StructuralInput, tets = true): StructuralResult {
  useFeCore(FeCore.of(mod));
  useTetMesh(tets);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

/** the mean movement of part pi's surface points where pick says */
function moveAt(r: StructuralResult, pi: number, pick: (p: number[]) => boolean): number[] {
  const f = r.parts[pi];
  const m = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < f.positions.length / 3; i++) {
    if (!pick([f.positions[3 * i], f.positions[3 * i + 1], f.positions[3 * i + 2]])) continue;
    for (let k = 0; k < 3; k++) m[k] += f.disp[3 * i + k];
    n++;
  }
  return m.map((x) => x / n);
}

afterAll(() => useTetMesh(false));

describe("thin walls with solid parts in one model", { timeout: 120_000 }, () => {
  // a block held at its back face, a 2 mm plate carried on from its front face, 80 mm out, 10 N down at its end
  const carried = [solid("block", [0, 0, 0], [20, 20, 20]), sheet("plate", [20, 0, 9], [100, 20, 11], 2)];
  const carriedOver: Partial<StructuralInput> = {
    supports: [{ region: { t: "face", part: "block", dir: [-1, 0, 0] } }],
    loads: [{ t: "force", region: { t: "face", part: "plate", dir: [1, 0, 0] }, f: [0, 0, -10] }],
  };

  it("bends a plate carried on from a block's face as the two do all solid, in a few iterations", () => {
    const m = run(study(carried, carriedOver));
    const s = run(study(carried, carriedOver, false));
    const tip = (r: StructuralResult) => -moveAt(r, 1, (p) => Math.abs(p[0] - 100) < 1e-6)[2];
    // the plate as a shell, the block in tetrahedra; all solid within 1% (0.26% measured; beam theory says 0.610)
    expect(m.shells?.parts.map((p) => p.part)).toEqual(["plate"]);
    expect(m.mesh.tets?.order).toBe(2);
    expect(Math.abs(tip(m) / tip(s) - 1)).toBeLessThan(0.01);
    expect(m.solve.iterations).toBeLessThan(s.solve.iterations / 2);
    // joined over the plate's edge, 20 × 2
    expect(m.glued).toEqual([{ parts: ["block", "plate"], area: expect.closeTo(40, 6) }]);
    expect(m.supports[0].reaction[2]).toBeCloseTo(10, 4);
    expect(m.equilibrium).toBeLessThan(1e-5);
    expect(m.parts.map((p) => p.name)).toEqual(["block", "plate"]);
    expect(m.parts.every((p) => p.disp.length === p.positions.length)).toBe(true);
    // the peak is in the block at the plate's edge, where the joint is rough, and says so
    expect(m.warnings.some((w) => /next to where a wall rests on it/.test(w))).toBe(true);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });

  it("bends a rib standing on a block as the two do all solid", () => {
    const parts = [solid("block", [0, 0, 0], [40, 40, 10]), sheet("rib", [19, 5, 10], [21, 35, 50], 2)];
    const over: Partial<StructuralInput> = {
      supports: [{ region: { t: "face", part: "block", dir: [0, 0, -1] } }],
      loads: [{ t: "force", region: { t: "face", part: "rib", dir: [0, 0, 1] }, f: [10, 0, 0] }],
    };
    const m = run(study(parts, over));
    const s = run(study(parts, over, false));
    const top = (r: StructuralResult) => moveAt(r, 1, (p) => Math.abs(p[2] - 50) < 1e-6)[0];
    // within 1.5% (0.61% measured; the rib all solid, 2 mm thick in tetrahedra, is a little stiff itself)
    expect(Math.abs(top(m) / top(s) - 1)).toBeLessThan(0.015);
    expect(m.glued).toEqual([{ parts: ["block", "rib"], area: expect.closeTo(60, 6) }]);
    expect(m.supports[0].reaction[0]).toBeCloseTo(-10, 4);
  });

  it("holds on whichever side a support reaches, and loads whichever a load's region reaches", () => {
    // held at the plate's far edge instead, and the block pushed down: the same bending the other way about
    const m = run(
      study(carried, {
        supports: [{ region: { t: "face", part: "plate", dir: [1, 0, 0] } }],
        loads: [{ t: "force", region: { t: "face", part: "block", dir: [-1, 0, 0] }, f: [0, 0, -10] }],
      }),
    );
    expect(m.supports[0].reaction[2]).toBeCloseTo(10, 4);
    expect(m.equilibrium).toBeLessThan(1e-5);
    expect(-moveAt(m, 0, (p) => Math.abs(p[0]) < 1e-6)[2]).toBeGreaterThan(0.5);
    // a region on both sides (the extreme bottom: the block's and the plate's) splits the load by area
    const both = run(study(carried, { ...carriedOver, loads: [{ t: "force", region: { t: "extreme", dir: [0, 0, -1] }, f: [0, 0, -10] }] }));
    expect(both.loads[0].vector[2]).toBeCloseTo(-10, 6);
    expect(both.supports[0].reaction[2]).toBeCloseTo(10, 4);
  });

  it("says when a part is held by nothing, and when a load or a support reaches no part", () => {
    const apart = [solid("block", [0, 0, 0], [20, 20, 20]), sheet("plate", [40, 0, 9], [120, 20, 11], 2)];
    expect(() => run(study(apart, carriedOver))).toThrow(/plate is not held/);
    expect(() => run(study(carried, { ...carriedOver, loads: [{ t: "force", region: { t: "sphere", at: [500, 0, 0], r: 1 }, f: [0, 0, -10] }] }))).toThrow(/Load 1 .* reaches none of the parts/);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });

  it("solves it all as solids where the solids cannot be solved in tetrahedra here, saying so for a layup", () => {
    // no tetrahedra (the analysis workers solve in them; here they are off): the voxels, all solid; a sheet solves as
    // a solid well enough, a carbon layup looks far stiffer and stronger, so that is said
    const r = run({ ...study(carried, carriedOver), elementsAuto: true }, false);
    expect(r.shells).toBeUndefined();
    expect(r.warnings.some((w) => /solid/.test(w))).toBe(false);
    const layup = carried.map((p) => (p.shell ? { ...p, shell: { kind: "laminate" as const, t: 2 } } : p));
    const l = run({ ...study(layup, carriedOver), elementsAuto: true }, false);
    expect(l.warnings.some((w) => /plate was solved as solid carbon with the other parts \(solid parts are solved in tetrahedra only in the analysis workers\)/.test(w))).toBe(true);
    expect(() => run(study(carried, carriedOver), false)).toThrow(/The walls could not be solved with the solid parts here/);
  });
});
