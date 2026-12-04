// Strength studies of thin walls or frame members with solid parts in one model (src/analysis/fe/mixed.ts on
// crates/kerf-fe/src/tet/walls.rs): the walls as shells in the middle of their material, the members as beams, the
// solid parts in tetrahedra, each wall or member following the solid where it rests on it. A plate carried on from a
// block's end face and a rib standing on a block bend as the same parts all solid do, in a few iterations where all
// solid takes tens; the load goes on whichever side its region reaches, a support holds whichever it reaches, and every
// part must be held; and where the solids cannot be solved in tetrahedra the study is solved all as solids, saying
// why. A tube standing on a block and a square bar pushed into a socket in one bend as the same in one piece all solid.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { findPatches, TriBVH, wallSide, weld } from "../src/analysis/fe/shellMesh";
import { thinByShape } from "../src/analysis/fe/shells";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { mechMaterial } from "../src/analysis/materials";
import { structuralInput } from "../src/analysis/runtime";
import type { StructuralSpec } from "../src/analysis/spec";
import { buildPart, meshShape } from "../src/kernel/build";
import { evaluate } from "../src/lang/evaluator";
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

/** a design's parts as the app builds them (their shapes built and meshed), and its study's input, changed by `over` */
function built(src: string, over: (spec: StructuralSpec, P: Float32Array, T: Uint32Array) => StructuralSpec = (s) => s) {
  const m = evaluate(src);
  expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const spec = m.analyses[0] as StructuralSpec;
  const parts = m.parts.filter((p) => spec.parts.includes(p.name) || (p.beam && spec.parts.includes(p.beam.frame)));
  const meshes = new Map(parts.map((p) => [p.hash, meshShape(buildPart(p.recipe), "preview")]));
  const first = meshes.get(parts[0].hash)!;
  const prep = structuralInput(over(spec, first.positions, first.indices), parts, false, new Map(), (h) => meshes.get(h));
  if (!prep?.input) throw new Error(prep?.error ?? "no input");
  return { input: prep.input, first };
}

describe("frame members with solid parts in one model", { timeout: 300_000 }, () => {
  beforeAll(initKernel);

  /** a member standing on a 60 × 60 × 30 steel block (or pushed into it), 200 mm up, pushed 100 N sideways at its top */
  const onBlock = (profile: string, from: number, cut = "") =>
    built(`design "post"
frame post {
  profile: "${profile}"
  material: "Steel"
  path: [(0, 0, ${from}), (0, 0, 200)]
}
part base {
  material: "Steel"
  body box(60, 60, 30, at: (0, 0, -30))
  ${cut}
}
analysis "Pushed" {
  parts: [post, base]
  fix: face(base, -Z)
  load: force(face(post, +Z), (100N, 0, 0))
}
`).input;
  /** the same in one piece, all solid: the block with the member grown out of it, pushed over the member's top */
  const onePiece = (grow: string) =>
    built(
      `design "post"
part base {
  material: "Steel"
  body box(60, 60, 30, at: (0, 0, -30))
  ${grow}
}
analysis "Pushed" {
  parts: [base]
  fix: face(base, -Z)
  load: force(face(base, +Z), (100N, 0, 0))
  elements: "solid"
}
`,
      (spec, P, T) => {
        const tris: number[] = [];
        for (let t = 0; t < T.length / 3; t++) if ([0, 1, 2].every((k) => P[3 * T[3 * t + k] + 2] > 199.999)) tris.push(t);
        return { ...spec, loads: [{ ...spec.loads[0], region: { t: "tris", part: "base", tris } }] } as StructuralSpec;
      },
    );
  /** how far the member's top moves sideways */
  const top = (r: StructuralResult, pi: number) => moveAt(r, pi, (p) => Math.abs(p[2] - 200) < 1e-3)[0];
  const TUBE_GROWN = "add tube(od: 20, id: 16, h: 200, at: (0, 0, 0), dir: Z) as post";

  it("bends a tube standing on a block as the two do in one piece all solid, picked by itself, in a few iterations", () => {
    const inp = onBlock("tube 20x2", 0);
    // left to pick: the member a beam, the block a solid
    expect(inp.elements).toBe("beams");
    expect(inp.elementsAuto).toBe(true);
    expect(inp.parts.map((p) => [p.name, !!p.beam])).toEqual([
      ["post_1", true],
      ["base", false],
    ]);
    const m = run(inp);
    const s = run(onePiece(TUBE_GROWN).input);
    // within 1% (0.16% measured; its end resting on 32 points round its outline was 2.3% softer)
    expect(Math.abs(top(m, 0) / top(s, 0) - 1)).toBeLessThan(0.01);
    expect(m.solve.iterations).toBeLessThan(s.solve.iterations / 2);
    expect(m.mesh.tets?.order).toBe(2);
    expect(m.beams?.members).toHaveLength(1);
    // joined over the tube's section, π (10² − 8²)
    expect(m.glued).toEqual([{ parts: ["base", "post_1"], area: expect.closeTo(36 * Math.PI, 6) }]);
    expect(m.supports[0].reaction[0]).toBeCloseTo(-100, 4);
    expect(m.equilibrium).toBeLessThan(1e-5);
    expect(m.parts.every((p) => p.disp.length === p.positions.length)).toBe(true);
    expect(m.warnings.some((w) => /next to where a frame member rests on it/.test(w))).toBe(true);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
    // where the solids cannot be solved in tetrahedra here: all as solids
    const v = run(inp, false);
    expect(v.beams).toBeUndefined();
    expect(v.supports[0].reaction[0]).toBeCloseTo(-100, 3);
  });

  it("bends a square bar pushed 15 mm into a socket as the two do in one piece all solid", () => {
    const m = run(onBlock("bar 20x20", -15, "cut box(20, 20, 15.01, at: (0, 0, -15)) as socket"));
    const s = run(onePiece("add box(20, 20, 200, at: (0, 0, 0)) as post").input);
    // within 1% (0.68% measured, 0.6% of it the beam's own: alone, held at its end, against the bar all solid)
    expect(Math.abs(top(m, 0) / top(s, 0) - 1)).toBeLessThan(0.01);
    expect(m.solve.iterations).toBeLessThan(30);
    // held by the socket's sides along it, at stations closest at its mouth and its bottom
    const rests = Number(/rest on the solid parts at (\d+) of their nodes/.exec(m.beams?.notes.join(" ") ?? "")?.[1]);
    expect(rests).toBeGreaterThanOrEqual(4);
    expect(m.glued?.[0].parts).toEqual(["base", "post_1"]);
    expect(m.glued?.[0].area).toBeGreaterThan(0.9 * 80 * 15);
    expect(m.supports[0].reaction[0]).toBeCloseTo(-100, 4);
  });

  it("solves a member lying along a solid part's face as a solid, saying so", () => {
    // a 20 mm square bar lying on a 60 × 40 × 30 block over its last 60 mm, pushed down at its far end: held by the one
    // face, its turns would follow strips of the face a few mm long (as a beam 1.4% stiffer than all solid, and slower)
    const m = run(
      built(`design "ledge"
frame rail {
  profile: "bar 20x20"
  material: "Steel"
  path: [(-200, 0, 0), (200, 0, 0)]
}
part block {
  material: "Steel"
  body box(60, 40, 30, at: (170, 0, -40))
}
analysis "Pushed" {
  parts: [rail, block]
  fix: face(block, -Z)
  load: force(face(rail, -X), (0, 0, -100N))
}
`).input,
    );
    expect(m.beams).toBeUndefined();
    expect(m.warnings.some((w) => /^rail_1 lies along a solid part for \d+ mm, so it was solved with solid elements\.$/.test(w))).toBe(true);
    // the same in one piece all solid: 0.5446 mm at the bar's end (0.07% apart)
    expect(Math.abs(m.maxDisp.value / 0.5446 - 1)).toBeLessThan(0.005);
    expect(m.supports[0].reaction[2]).toBeCloseTo(100, 3);
  });

  it("does not take a block with a tube grown out of it for one thin wall", () => {
    // its tube's faces are most of its surface, so it looks thin by its shape; its walls hold a fifth of its material
    const { first } = onePiece(TUBE_GROWN);
    expect(thinByShape(first.positions, first.indices)).toBe(true);
    const sm = weld(first.positions, first.indices, 1e-6);
    findPatches(sm, 30);
    const side = wallSide(sm, new TriBVH(sm.P, sm.T), 245);
    expect("why" in side && side.why).toMatch(/its walls hold only 1\d% of its material/);
  });
});

describe("walls and frame members together in one model", { timeout: 300_000 }, () => {
  beforeAll(initKernel);

  it("bends a plate lying on a bar as the two do in one piece all solid, solved at once", () => {
    // a 360 × 120 × 4 plate on a 20 mm square bar held at both ends, 2000 N down on the plate
    const { input } = built(`design "rail"
frame rail {
  profile: "bar 20x20"
  material: "Steel"
  path: [(-200, 0, 0), (200, 0, 0)]
}
part plate {
  material: "Steel"
  body box(360, 120, 4, at: (0, 0, 10))
}
analysis "Pressed" {
  parts: [rail, plate]
  fix: [face(rail, -X), face(rail, +X)]
  load: force(face(plate, +Z), (0, 0, -2000N))
}
`);
    // left to pick: the bar a beam, the plate a wall by its shape
    expect(input.parts.map((p) => [p.name, !!p.beam, !!p.shell])).toEqual([
      ["rail_1", true, false],
      ["plate", false, true],
    ]);
    const m = run(input);
    const s = run(
      built(`design "rail"
part base {
  material: "Steel"
  body box(400, 20, 20, at: (0, 0, -10))
  add box(360, 120, 4, at: (0, 0, 10)) as plate
}
analysis "Pressed" {
  parts: [base]
  fix: [face(base, -X), face(base, +X)]
  load: force(zone(at: (0, 0, 13.5), size: (360, 120, 1)), (0, 0, -2000N))
  elements: "solid"
}
`).input,
    );
    // within 1% (0.5% measured; with the plate turning as one with the bar's section, which then could not shear
    // under it, and the bar in its ten elements, 12% stiffer)
    expect(Math.abs(m.maxDisp.value / s.maxDisp.value - 1)).toBeLessThan(0.01);
    expect(m.solve.iterations).toBe(1);
    expect(m.beams?.members).toHaveLength(1);
    expect(m.shells?.parts.map((p) => p.part)).toEqual(["plate"]);
    expect(m.mesh.tets).toBeUndefined();
    // the bar's beam elements as short as the plate's triangles along it
    expect(Number(/\((\d+) elements\)/.exec(m.beams?.notes[0] ?? "")?.[1])).toBeGreaterThan(30);
    const tied = Number(/the walls lie on the members at ([\d,]+) of their points/.exec(m.beams?.notes.join(" ") ?? "")?.[1].replace(",", ""));
    expect(tied).toBeGreaterThan(100);
    expect(m.glued?.map((g) => [...g.parts].sort())).toEqual([["plate", "rail_1"]]);
    expect(m.reaction[2]).toBeCloseTo(2000, 3);
    expect(m.equilibrium).toBeLessThan(1e-6);
    expect(m.parts.every((p) => p.disp.length === p.positions.length)).toBe(true);
  });

  it("carries a cap plate on a post standing on a block: walls, members and solids in one model", () => {
    const { input } = built(`design "cap"
frame post {
  profile: "bar 20x20"
  material: "Steel"
  path: [(0, 0, 0), (0, 0, 150)]
}
part base {
  material: "Steel"
  body box(60, 60, 30, at: (0, 0, -30))
}
part cap {
  material: "Steel"
  body box(120, 120, 4, at: (0, 0, 150))
}
analysis "Pressed" {
  parts: [post, base, cap]
  fix: face(base, -Z)
  load: force(face(cap, +Z), (300N, 0, -1000N))
}
`);
    expect(input.parts.map((p) => [p.name, !!p.beam, !!p.shell])).toEqual([
      ["post_1", true, false],
      ["base", false, false],
      ["cap", false, true],
    ]);
    const m = run(input);
    // the same in one piece all solid moves 0.2677 mm at the cap's corner: within 2% (1.6% measured; the cap's foot on
    // the post is taken as rigid, a little stiffer than the solid's)
    expect(Math.abs(m.maxDisp.value / 0.2677 - 1)).toBeLessThan(0.02);
    expect(m.solve.iterations).toBeLessThan(30);
    expect(m.beams && m.shells && m.mesh.tets).toBeTruthy();
    expect(m.glued?.map((g) => [...g.parts].sort()).sort()).toEqual([
      ["base", "post_1"],
      ["cap", "post_1"],
    ]);
    expect(m.supports[0].reaction[0]).toBeCloseTo(-300, 3);
    expect(m.supports[0].reaction[2]).toBeCloseTo(1000, 3);
    expect(m.equilibrium).toBeLessThan(1e-5);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});
