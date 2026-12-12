import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { evaluate } from "../src/lang/evaluator";
import { initKernel } from "./helpers/kernel";
import { KernelCore } from "../src/kernel/core";
import { structuralInput } from "../src/analysis/runtime";
import { FeCore } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { useTetMesh } from "../src/analysis/fe/structural";
import { loadSweep } from "../src/analysis/fe/loadSweep";
import { sweepForce } from "../src/analysis/fe/sweepRequest";

it("checks warm solves against independent shelf loads with constant gravity", async () => {
  await initKernel();
  const model = evaluate(readFileSync("src/demos/shelf.kerf", "utf8"));
  const spec = model.analyses.find((a) => a.kind === "structural")!;
  const p = model.parts.find((x) => x.name === "bracket")!;
  const kernel = new KernelCore();
  kernel.build(p, "preview");
  const input = structuralInput(spec, [p], false, new Map(), () => kernel.mesh(p.hash, "preview"))!.input!;
  expect(sweepForce(input)).toBeCloseTo(8 * 9.81);
  for (const opts of [{ touching: {} }, { large: true }, { modes: 2 }, { converge: true }, { loads: [...input.loads, ...input.loads] }]) {
    expect(sweepForce({ ...input, ...opts } as typeof input)).toBe(0);
  }
  const fixture = { input, spec, low: 3 * 9.81, high: 12.5 * 9.81, count: 5 };
  expect(() => loadSweep({ ...fixture, count: 41 }, true)).toThrow();
  useFeCore(FeCore.load(readFileSync("src/geom/kerf_geom.wasm")));
  useTetMesh(true);
  try {
    const full = loadSweep(fixture, false),
      warm = loadSweep(fixture, true);
    expect(warm.rows.filter((r) => r.reused)).toHaveLength(3);
    expect(warm.rows[0].verdict).toBe("pass");
    expect(warm.rows[4].verdict).toBe("fail");
    expect(warm.rows.map((r) => r.verdict)).toEqual(full.rows.map((r) => r.verdict));
    for (const [i, r] of warm.rows.entries()) {
      expect(r.rust).toBe(true);
      expect(r.residual).toBeLessThanOrEqual(1e-6);
      expect(r.displacement).toBeCloseTo(full.rows[i].displacement, 5);
      expect(r.stress).toBeCloseTo(full.rows[i].stress, 4);
      expect(r.safety).toBeCloseTo(full.rows[i].safety, 4);
      if (r.reused) expect(r.iterations).toBeLessThan(full.rows[i].iterations);
    }
    expect(sweepForce(input)).toBeCloseTo(8 * 9.81);
  } finally {
    useFeCore(null);
    useTetMesh(false);
  }
}, 90000);
