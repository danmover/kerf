// The stress in rounded corners: stepped steel shafts pulled along their axis (100 MPa in the thin end), solved on the
// shapes the app solves on, against a separate axisymmetric calculation of the same shafts with 4,000 quadratic
// elements crowded into the fillet (gmsh and scikit-fem; its last two meshes within 1%). Kerf used to read the 2 mm
// fillet 28% low and call it a sharp corner. And a part with a wide fillet and a tight one reports the tight one,
// which the study's own elements hardly see, and a real sharp corner is still called one.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useFeCore } from "../src/analysis/fe/solver";
import { SharpEdges } from "../src/analysis/fe/sharp";
import { runStructural, useTetMesh, type StructuralResult } from "../src/analysis/fe/structural";
import { structuralInput } from "../src/analysis/runtime";
import type { StructuralSpec } from "../src/analysis/spec";
import { KernelCore } from "../src/kernel/core";
import { evaluate } from "../src/lang/evaluator";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";
import { initKernel } from "./helpers/kernel";

const kernel = new KernelCore();

const shaft = (body: string) => `design "Shaft"
part a { material: "Steel" process: mfg.cnc_mill(tool_d: 6)  body cylinder(d: 30, h: 60)  add cylinder(d: 20, h: 60, at: (0, 0, 60)) as neck ${body} }
analysis "Pull" { parts: [a]  fix: face(a, -Z)  load: force(face(a, +Z), (0, 0, 31416N)) }`;

function solve(src: string): StructuralResult {
  const model = evaluate(src);
  expect(model.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  for (const p of model.parts) kernel.build({ hash: p.hash, recipe: p.recipe, label: p.label }, "solve");
  const spec = model.analyses[0] as StructuralSpec;
  const prep = structuralInput(spec, model.parts, false, new Map(), (h) => kernel.mesh(h, "preview"), undefined, (h) => kernel.mesh(h, "solve"));
  const r = runStructural(prep!.input!, () => {});
  expect(r.mesh.tets).toBeDefined();
  return r;
}

beforeAll(async () => {
  await initKernel();
  await startHelpers(2);
  useTetMesh(true);
  useFeCore(threadedCore(3));
});
afterAll(() => stopHelpers());

describe("stress in rounded corners", () => {
  // radius, the right answer (the largest von Mises stress, MPa), how close Kerf comes (a share of it)
  for (const [r, truth, within] of [
    [4, 156, 0.02],
    [2, 191, 0.02],
    [1, 242, 0.04],
    [0.5, 313, 0.08],
  ] as const)
    it(`reads a ${r} mm fillet's stress, with the right answer inside its error band`, () => {
      const p = solve(shaft(`fillet(${r}, edges: neck.root)`)).maxStress;
      const peak = p.away ?? p;
      expect(peak.band?.singular).toBeUndefined();
      expect(Math.abs(peak.value / truth - 1)).toBeLessThan(within);
      expect(Math.abs(peak.value / truth - 1)).toBeLessThan(peak.band!.rel);
      // on the fillet, not at an end
      expect(peak.at[2]).toBeGreaterThan(59.9);
      expect(peak.at[2]).toBeLessThan(60.1 + r);
    }, 120_000);

  it("reports the tight fillet of two, though the study's elements read the wide one higher", () => {
    const r = solve(shaft("fillet(4, edges: neck.root) add cylinder(d: 30, h: 60, at: (0, 0, 120)) as cap fillet(0.5, edges: cap.root)"));
    const peak = r.maxStress.away ?? r.maxStress;
    expect(Math.abs(peak.value / 313 - 1)).toBeLessThan(0.08);
    expect(peak.at[2]).toBeGreaterThan(119);
    // the safety factor is judged there too
    const s = r.minSafety.away ?? r.minSafety;
    expect(s.at).toEqual(peak.at);
    expect(s.value).toBeCloseTo(r.materials[0].allowable / peak.value, 6);
  }, 120_000);

  it("still calls a step with no fillet a sharp corner", () => {
    const r = solve(shaft(""));
    expect((r.maxStress.away ?? r.maxStress).band?.singular).toBe(true);
  }, 120_000);
});

describe("what a part's shape says about its corners", () => {
  const of = (body: string) => {
    const p = evaluate(shaft(body)).parts[0];
    kernel.build({ hash: p.hash, recipe: p.recipe, label: p.label }, "solve");
    const m = kernel.mesh(p.hash, "solve");
    return SharpEdges.of({ mesh: m, normals: m.normals });
  };
  it("tells a fillet from a step, with the fillet's radius", () => {
    const step = of("");
    expect(step.near([10, 0, 60], 0.1)).toBe(true);
    // the shaft's other edges stand out: none is an inside corner
    expect(step.near([15, 0, 60], 1)).toBe(false);
    expect(step.near([15, 0, 0], 1)).toBe(false);
    const round = of("fillet(2, edges: neck.root)");
    expect(round.segments.length).toBe(0);
    const s = 2 * (1 - Math.SQRT1_2);
    expect(round.tightest([10 + s, 0, 60 + s]).hollow).toBeCloseTo(2, 0);
    // on the shaft itself, which stands out
    expect(round.tightest([15, 0, 30])).toEqual({ finest: expect.closeTo(15 / 13, 1), hollow: 0 });
  });
});
