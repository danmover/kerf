// Touching parts on the parts' own shapes (src/analysis/fe/tetStructural.ts on crates/kerf-fe/src/tet/joined.rs
// contacts): the voxels' touching studies (touching.test.ts) in quadratic tetrahedra, where each pair's faces meet node
// to node and what passes between them is read off the nodes exactly. Stacked plates slide over each other as beam
// theory says, a block pushed over lifts its heel, friction holds what it can and says when it cannot, a part pulled
// off is said to be, "all" finds the touching pairs, and the answers are the same to the last digit on threads.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import type { StructuralSpec, TouchingSpec } from "../src/analysis/spec";
import { touchingText } from "../src/analysis/summary";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** Closed box surface with its faces split into a grid. */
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

const part = (name: string, lo: V3, hi: V3, more: Partial<FeaPart> = {}): FeaPart => ({ id: name, name, mesh: gridBox(lo, hi, [4, 4, 4]), material: 0, ...more });

// (a quarter of the voxels' element target: tetrahedra this size are still far closer than the voxels)
const input = (parts: FeaPart[], rest: Partial<StructuralInput>, touching?: TouchingSpec): StructuralInput => ({ label: "t", parts, materials: [mechMaterial("Steel")], supports: [], loads: [], target: 2000, printed: false, buildDir: [0, 0, 1], safety: 2, ...rest, ...(touching ? { touching } : {}) });

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}
const run = (parts: FeaPart[], rest: Partial<StructuralInput>, touching?: TouchingSpec) => on(FeCore.of(mod), input(parts, rest, touching));

const pair = (a: string, b: string, mu: number | "rough" | "glued", lift = true): TouchingSpec => ({ pairs: [{ a, b, mu, lift }] });

beforeAll(async () => {
  useTetMesh(true);
  await startHelpers(2);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("touching parts on the parts' own shapes", { timeout: 180_000 }, () => {
  // two steel plates stacked into a 100 mm cantilever, loaded on the top one's free end
  const plates = [part("lower", [0, 0, 0], [100, 20, 10]), part("upper", [0, 0, 10], [100, 20, 20])];
  const cantilever = (touching?: TouchingSpec) =>
    run(
      plates,
      {
        supports: [{ region: { t: "face", part: "lower", dir: [-1, 0, 0] } }, { region: { t: "face", part: "upper", dir: [-1, 0, 0] } }],
        loads: [{ t: "force", region: { t: "face", part: "upper", dir: [1, 0, 0] }, f: [0, 0, -200] }],
      },
      touching,
    );

  it("lets stacked plates slide over each other as beam theory says, and keeps rough ones together", () => {
    const glued = cantilever();
    const free = cantilever(pair("lower", "upper", 0));
    const rough = cantilever(pair("lower", "upper", "rough"));
    for (const r of [glued, free, rough]) expect(r.mesh.tets?.order).toBe(2);
    expect(glued.glued![0].area).toBeCloseTo(2000, 6);
    // sliding freely they bend as two 10 mm beams sharing the load: by beam theory with shear (L/h 5), 3.91 times as
    // far as glued, a little less held flat at the wall
    const ratio = free.maxDisp.value / glued.maxDisp.value;
    expect(ratio).toBeGreaterThan(3.75);
    expect(ratio).toBeLessThan(3.95);
    expect(rough.maxDisp.value / glued.maxDisp.value).toBeLessThan(1.05);
    const t = free.touching![0];
    // the faces' whole area, node for node, and not glued as well
    expect(t.area).toBeCloseTo(2000, 6);
    expect(free.glued ?? []).toHaveLength(0);
    expect(t.held).toBeUndefined();
    expect(t.settled).toBe(true);
    expect(t.rounds).toBeLessThanOrEqual(8);
    // the tip of the top plate presses on the bottom one with half the load, and next to the wall they press a little
    // more, where it stops the plates' faces spreading as they bend (the more, the coarser the elements there: 106 N
    // at the voxels' element target); with no friction nothing passes along the faces
    expect(t.force).toBeGreaterThan(98);
    expect(t.force).toBeLessThan(135);
    expect(t.open).toBeGreaterThan(0.1);
    expect(t.shear).toBeLessThan(1e-4);
    expect(t.peak.at[0]).toBeGreaterThan(95);
    // rough: the shear between them carries the bending, the force pressing them what the tip puts on
    const g = rough.touching![0];
    expect(g.shear).toBeGreaterThan(1000);
    expect(g.sliding).toBe(0);
    for (const r of [free, rough]) {
      expect(r.equilibrium).toBeLessThan(1e-6);
      expect(r.warnings.join(" ")).not.toMatch(/not quite settled/);
    }
  });

  // a 20 mm steel block on a plate, pressed down and pushed sideways near its top
  const blockOnPlate = [part("plate", [0, 0, 0], [60, 60, 10]), part("block", [20, 20, 10], [40, 40, 30])];
  const pushed = (side: number, touching?: TouchingSpec, down = -200, core?: FeCore) =>
    on(
      core ?? FeCore.of(mod),
      input(
        blockOnPlate,
        {
          supports: [{ region: { t: "face", part: "plate", dir: [0, 0, -1] } }],
          loads: [
            { t: "force", region: { t: "face", part: "block", dir: [0, 0, 1] }, f: [0, 0, down] },
            ...(side ? [{ t: "force" as const, region: { t: "face" as const, part: "block", dir: [1, 0, 0] as V3 }, f: [-side, 0, 0] as V3 }] : []),
          ],
        },
        touching,
      ),
    );

  it("lifts the heel of a block pushed over, unless it may not part", () => {
    const lifts = pushed(120, pair("plate", "block", "rough"));
    const held = pushed(120, pair("plate", "block", "rough", false));
    const a = lifts.touching![0];
    expect(a.area).toBeCloseTo(400, 6);
    expect(a.open).toBeGreaterThan(0.1);
    expect(a.open).toBeLessThan(0.5);
    // what presses it down and what pushes it across cross the faces, all of it
    expect(a.force).toBeCloseTo(200, 4);
    expect(a.shear).toBeCloseTo(120, 4);
    expect(a.gap).toBeGreaterThan(0);
    expect(held.touching![0].open).toBe(0);
    expect(lifts.maxDisp.value).toBeGreaterThan(held.maxDisp.value);
    // it rocks onto its toe: the peak pressure is higher than with the heel held down, and at the toe
    expect(a.peak.value).toBeGreaterThan(held.touching![0].peak.value);
    expect(a.peak.at[0]).toBeLessThan(25);
  });

  it("holds a block that friction can hold, the same to the last digit on threads, and says when it slides away", () => {
    const holds = pushed(20, pair("plate", "block", 0.3));
    const t = holds.touching![0];
    expect(t.held).toBeUndefined();
    expect(t.settled).toBe(true);
    // the 20 N pushing it, all of it, by friction within 0.3 × 200 N; its edges at the friction's hold slide a little
    expect(t.shear).toBeCloseTo(20, 4);
    expect(t.force).toBeCloseTo(200, 4);
    expect(t.sliding).toBeGreaterThan(0);
    expect(t.sliding).toBeLessThan(0.3);
    expect(touchingText({ touching: pair("plate", "block", 0.3) } as StructuralSpec, holds)!.status).toBe("info");
    const three = pushed(20, pair("plate", "block", 0.3), -200, threadedCore(3));
    expect(three.touching![0]).toEqual(t);
    expect(Array.from(three.parts[1].disp)).toEqual(Array.from(holds.parts[1].disp));
    // 100 N sideways against 0.3 × 200 N of friction: nothing stops it
    const slides = pushed(100, pair("plate", "block", 0.3));
    expect(slides.touching![0].held).toBe("slides");
    const tt = touchingText({ touching: pair("plate", "block", 0.3) } as StructuralSpec, slides)!;
    expect(tt.status).toBe("fail");
    expect(tt.detail).toMatch(/slides away/);
  });

  it("says when the loads pull a part off", () => {
    const off = pushed(0, pair("plate", "block", 0.3), 50);
    expect(off.touching![0].held).toBe("apart");
    const tt = touchingText({ touching: pair("plate", "block", 0.3) } as StructuralSpec, off)!;
    expect(tt.status).toBe("fail");
    expect(tt.detail).toMatch(/pull block and plate apart/);
  });

  it('finds every touching pair with "all", leaving fasteners glued, and warns of pairs that do not touch', () => {
    const three = [...blockOnPlate, part("cap", [25, 25, 30], [35, 35, 36], { joining: true }), part("far", [0, 0, 40], [5, 5, 45])];
    const r = run(three, { supports: [{ region: { t: "face", part: "plate", dir: [0, 0, -1] } }, { region: { t: "face", part: "far", dir: [0, 0, 1] } }], loads: [{ t: "force", region: { t: "face", part: "cap", dir: [0, 0, 1] }, f: [0, 0, -100] }] }, { pairs: [{ a: "plate", b: "far", mu: 0.3, lift: true }], all: { mu: 0.2, lift: true } });
    expect(r.mesh.tets?.order).toBe(2);
    const names = r.touching!.map((t) => `${t.a}-${t.b}${t.auto ? "*" : ""}`);
    // the plate and block pair is found; the cap (a fastener) stays glued to the block
    expect(names).toContain("plate-block*");
    expect(names.some((n) => n.includes("cap"))).toBe(false);
    expect(r.glued!.map((g) => g.parts.join("-"))).toEqual(["block-cap"]);
    const t = r.touching!.find((t) => t.b === "block")!;
    expect(t.mu).toBe(0.2);
    // pressed straight down it carries the 100 N, its edges spreading out under the friction's hold, and settles
    expect(t.force).toBeCloseTo(100, 4);
    expect(t.shear).toBeLessThan(1e-3);
    expect(t.sliding).toBeGreaterThan(0.2);
    expect(t.settled).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/plate and far do not touch/);
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});
