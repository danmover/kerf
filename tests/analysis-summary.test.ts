import { describe, expect, it } from "vitest";
import { runStructural, type StructuralInput } from "../src/analysis/fe/structural";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { structuralSummary, structuralVerdict, strengthVerdict, stiffnessVerdict, analysisLine, bandText } from "../src/analysis/summary";
import type { StructuralSpec } from "../src/analysis/spec";

function box(lo: V3, hi: V3): TriMesh {
  const [a, b, c] = lo;
  const [x, y, z] = hi;
  const P = [a, b, c, x, b, c, x, y, c, a, y, c, a, b, z, x, b, z, x, y, z, a, y, z];
  const I = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 1, 2, 6, 1, 6, 5, 3, 0, 4, 3, 4, 7];
  return { positions: new Float64Array(P), indices: new Uint32Array(I) };
}

const spec: StructuralSpec = {
  kind: "structural",
  label: "Cantilever",
  parts: ["beam"],
  supports: [{ region: { t: "face", part: "beam", dir: [-1, 0, 0] } }],
  loads: [{ t: "force", region: { t: "face", part: "beam", dir: [1, 0, 0] }, f: [0, 0, -100] }],
  safety: 2,
  maxDeflection: 0.1,
  buildDir: [0, 0, 1],
  resolution: "draft",
  span: { start: 0, end: 0 },
};

const input: StructuralInput = {
  label: spec.label,
  parts: [{ id: "beam", name: "beam", mesh: box([0, 0, 0], [100, 10, 10]), material: 0 }],
  materials: [mechMaterial("Steel")],
  supports: spec.supports,
  loads: spec.loads,
  target: 4000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  maxDeflection: 0.1,
};

describe("analysis summaries for the assistant", () => {
  const r = runStructural(input);
  const run = { status: "done" as const, result: r, resolution: "draft" };

  it("states the verdict, the numbers and what they are judged against", () => {
    const text = structuralSummary(spec, run);
    // a 100 N tip load on a 10 mm square steel cantilever deflects ~0.2 mm, over the 0.1 mm limit
    expect(structuralVerdict(spec, r)).toBe("fail");
    expect(text).toMatch(/^Analysis "Cantilever" \(structural; parts: beam\): FAIL\./);
    expect(text).toMatch(/judged against the yield strength of Steel/);
    expect(text).toMatch(/limit 0\.1 mm: FAILS/);
    expect(text).toMatch(/Supports: fixed beam -X face/);
    expect(text).toMatch(/Loads: force totalling 100 N on beam \+X face/);
    expect(text).toMatch(/Reactions balance the loads/);
    expect(analysisLine(spec, run, undefined)).toMatch(/"Cantilever" structural \(beam; 1 support\(s\), 1 load\(s\); safety target 2\): fail, safety \d/);
  });

  it("passes when stiffness and strength both hold", () => {
    expect(structuralVerdict({ ...spec, maxDeflection: undefined }, r)).toBe("pass");
  });

  it("reports set-up errors as something to fix", () => {
    const text = structuralSummary(spec, { status: "error", error: "Nothing holds the part along Z.", setup: true, resolution: "draft" });
    expect(text).toMatch(/cannot be solved as written\. Nothing holds the part along Z\. Fix the analysis block/);
  });
});

describe("verdicts that should not pass", () => {
  const r = runStructural({ ...input, maxDeflection: undefined });
  const free = { ...spec, maxDeflection: undefined };

  it("passes a known material that converged", () => {
    expect(strengthVerdict(free, r).status).toBe("pass");
  });

  it("caps an assumed material at a warning", () => {
    const assumed = { ...r, materials: r.materials.map((m) => ({ ...m, assumed: true, name: "Oak" })) };
    const v = strengthVerdict(free, assumed);
    expect(v.status).toBe("warn");
    expect(v.note).toMatch(/no strength data for Oak/);
    expect(structuralVerdict(free, assumed)).toBe("warn");
  });

  it("neither passes nor fails an unconverged solve", () => {
    const loose = { ...r, solve: { ...r.solve, residual: 0.05 } };
    expect(strengthVerdict(free, loose).status).toBe("warn");
    expect(stiffnessVerdict({ ...spec, maxDeflection: 0.001 }, loose)).toBe("warn");
    expect(structuralVerdict({ ...spec, maxDeflection: 0.001 }, loose)).toBe("warn");
  });

  it("only softens a low safety factor at a support when it holds a short way off", () => {
    const low = { ...r.minSafety, value: 0.8 };
    const atWall = { ...r, minSafety: { ...low, nearBoundary: true, away: { ...low, value: 3, at: [20, 5, 5] as [number, number, number] } } };
    expect(strengthVerdict(free, atWall).status).toBe("warn");
    expect(strengthVerdict(free, atWall).note).toMatch(/a short way off the lowest safety factor is 3/);
    const weakOff = { ...atWall, minSafety: { ...atWall.minSafety, away: { ...low, value: 1.2 } } };
    expect(strengthVerdict(free, weakOff).status).toBe("fail");
  });
});

describe("verdicts on a value with a band", () => {
  const r = runStructural({ ...input, maxDeflection: undefined });
  const free = { ...spec, maxDeflection: undefined };
  const lowest = (value: number, band: { rel: number; rounds: number[]; singular?: boolean }) => ({ ...r, minSafety: { ...r.minSafety, value, nearBoundary: false, away: null, band } });

  it("passes or fails only when the band clears the line", () => {
    expect(bandText({ rel: 0.013, rounds: [1, 2] })).toBe(" ± 1.3%");
    expect(bandText({ rel: Infinity, rounds: [1, 2], singular: true })).toBe("");
    expect(strengthVerdict(free, lowest(2.1, { rel: 0.01, rounds: [100, 101] })).status).toBe("pass");
    const close = strengthVerdict(free, lowest(2.1, { rel: 0.08, rounds: [100, 108] }));
    expect(close.status).toBe("warn");
    expect(close.note).toMatch(/Too close to call: the safety factor is 2\.1 ± 8% .*does not clear the target of 2/);
    expect(strengthVerdict(free, lowest(0.95, { rel: 0.01, rounds: [100, 101] })).status).toBe("fail");
    expect(strengthVerdict(free, lowest(0.97, { rel: 0.05, rounds: [100, 105] })).status).toBe("warn");
  });

  it("judges a peak at a sharp inside corner by its finest look", () => {
    const grows = (sf: number, rounds: number[]) => strengthVerdict(free, lowest(sf, { rel: Infinity, rounds, singular: true }));
    // it grew from 60 to 96 MPa: at 4 in the study, 2.5 at the finest, which still clears 2
    const holds = grows(4, [60, 67, 96]);
    expect(holds.status).toBe("pass");
    expect(holds.note).toMatch(/sharp inside corner or edge: it grew each time .* \(60, 67, 96 MPa\).*Even with elements 4 times smaller round it the safety factor is 2\.5/);
    expect(grows(2.5, [60, 67, 96]).status).toBe("warn");
    expect(grows(1.5, [60, 67, 96]).status).toBe("warn");
    // the least it can be already breaks it
    expect(grows(0.9, [60, 67, 96]).note).toMatch(/It fails already/);
    expect(grows(0.9, [60, 67, 96]).status).toBe("fail");
  });

  it("judges a deflection by its band", () => {
    const moved = (value: number, rel: number) => ({ ...r, maxDisp: { ...r.maxDisp, value, band: { rel, rounds: [value] } } });
    const lim = { ...spec, maxDeflection: 1 };
    expect(stiffnessVerdict(lim, moved(0.95, 0.01))).toBe("pass");
    expect(stiffnessVerdict(lim, moved(0.99, 0.02))).toBe("warn");
    expect(stiffnessVerdict(lim, moved(1.05, 0.01))).toBe("fail");
    expect(stiffnessVerdict(lim, moved(1.01, 0.02))).toBe("warn");
    expect(structuralSummary(lim, { status: "done", result: moved(0.99, 0.02), resolution: "draft" })).toMatch(/Largest deflection 0\.99 mm ± 2% at .*limit 1 mm: too close to call within its band/);
  });
});
