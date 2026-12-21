// One way of weighing parts everywhere (core/weights.ts): a stated mass:, a bought part's catalogue weight shared
// over its solids, and a printed part weighed as printed (mfg/printedShare.ts) rather than solid.

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { printedShare } from "../src/mfg/printedShare";
import { weigher } from "../src/core/weights";
import { catalogPart } from "../src/machine/catalog";
import type { ProcessSpec } from "../src/mfg/types";

/** A closed box mesh from (0, 0, 0) to (x, y, z), its triangles facing out. */
function box(x: number, y: number, z: number) {
  const v = [
    [0, 0, 0],
    [x, 0, 0],
    [x, y, 0],
    [0, y, 0],
    [0, 0, z],
    [x, 0, z],
    [x, y, z],
    [0, y, z],
  ];
  const quads = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  const indices: number[] = [];
  for (const [a, b, c, d] of quads) indices.push(a, b, c, a, c, d);
  return { positions: new Float32Array(v.flat()), indices: new Uint32Array(indices) };
}

const fdm = (settings: ProcessSpec["settings"] = {}): ProcessSpec => ({ id: "fdm", settings });

describe("a printed part's share of its solid", () => {
  it("counts the walls, the solid top and bottom layers and the infill", () => {
    // Kerf's defaults: 4 walls of 0.44 mm lines, 5 layers of 0.2 mm top and bottom, 40 % infill. A 40 mm cube:
    // 4 × 1600 mm² × 1.76 mm of walls, 2 × 1600 mm² × 1 mm of skins, and 40 % of the 49,536 mm³ inside
    const share = printedShare(fdm(), box(40, 40, 40));
    expect(share).toBeCloseTo((11264 + 3200 + 0.4 * (64000 - 14464)) / 64000, 3);
    expect(share).toBeGreaterThan(0.5);
    expect(share).toBeLessThan(0.56);
  });

  it("counts a wall thinner than its two shells once, not once from each side", () => {
    // a 1 mm fin standing beside the cube: 1.76 mm of walls from both sides would make it three and a half times its
    // own plastic, and the extra would fill in the cube
    const cube = box(40, 40, 40);
    const fin = box(100, 1, 100);
    const both = {
      positions: new Float32Array([...cube.positions, ...Array.from(fin.positions, (x, i) => (i % 3 === 1 ? x + 60 : x))]),
      indices: new Uint32Array([...cube.indices, ...Array.from(fin.indices, (i) => i + 8)]),
    };
    const share = printedShare(fdm(), both);
    expect(share).toBeCloseTo((64000 * printedShare(fdm(), cube) + 10000) / 74000, 2);
    // and the same mesh turned inside out weighs the same
    const flipped = { positions: both.positions, indices: new Uint32Array(both.indices.length) };
    for (let t = 0; t < both.indices.length; t += 3) flipped.indices.set([both.indices[t], both.indices[t + 2], both.indices[t + 1]], t);
    expect(printedShare(fdm(), flipped)).toBeCloseTo(share, 2);
  });

  it("reads the part's own print settings and build direction", () => {
    const cube = box(40, 40, 40);
    expect(printedShare(fdm({ infill: 1 }), cube)).toBe(1);
    expect(printedShare(fdm({ infill: 0.15, walls: 2 }), cube)).toBeLessThan(printedShare(fdm(), cube));
    // a tall bar laid on its side prints its long faces as skins (1 mm) instead of walls (1.76 mm)
    const bar = box(10, 10, 100);
    expect(printedShare(fdm({ build: [1, 0, 0] }), bar)).toBeLessThan(printedShare(fdm(), bar));
  });

  it("prints a part thinner than its walls and skins solid, and anything not printed as drawn", () => {
    expect(printedShare(fdm(), box(40, 40, 2))).toBe(1);
    expect(printedShare({ id: "cnc_mill", settings: {} } as ProcessSpec, box(40, 40, 40))).toBe(1);
    expect(printedShare(undefined, box(40, 40, 40))).toBe(1);
    expect(printedShare(fdm(), undefined)).toBe(1);
  });
});

describe("weighing a design's parts", () => {
  const src = `
design "weights"
part bracket { material: "PETG"  process: mfg.fdm()  body box(40, 40, 40) }
part frame { material: "Carbon fiber"  process: mfg.cnc_mill(tool_d: 6)  mass: 120g  body box(200, 20, 20, at: (0, 0, 60)) }
part plate { material: "Aluminum 6061"  process: mfg.cnc_mill(tool_d: 6)  body box(40, 40, 5, at: (0, 0, 100)) }
component battery = lib.battery("lipo_6s_1300_xt60") { at: (0, 100, 0) }
`;
  const model = evaluate(src);

  it("takes a bought part's catalogue weight, shared over its solids by volume", () => {
    const solids = model.parts.filter((p) => p.id.split(".")[0] === "battery");
    expect(solids.length).toBeGreaterThan(1);
    const weigh = weigher(model.parts, (p) => ({ volume: 1000 + 10 * p.id.length }));
    const total = solids.reduce((s, p) => s + weigh(p)!, 0);
    expect(total).toBeCloseTo(catalogPart("lipo_6s_1300_xt60")!.specs.mass_g as number, 6);
    // while one of its solids is not built, it is not weighed
    const partial = weigher(model.parts, (p) => (p.id === solids[1].id ? undefined : { volume: 1000 }));
    expect(partial(solids[0])).toBeUndefined();
  });

  it("keeps a stated mass, weighs a printed part as printed and a machined one solid", () => {
    const weigh = weigher(model.parts, (p) => (p.name === "bracket" ? { volume: 64000, mesh: box(40, 40, 40) } : { volume: 1000 }));
    const byName = (n: string) => weigh(model.parts.find((p) => p.name === n)!)!;
    expect(byName("frame")).toBe(120);
    // PETG at 1.27 g/cm³: 81.3 g solid, about 43.5 g printed
    expect(byName("bracket")).toBeCloseTo(64 * 1.27 * printedShare(fdm(), box(40, 40, 40)), 1);
    expect(byName("bracket")).toBeLessThan(0.6 * 64 * 1.27);
    expect(byName("plate")).toBeCloseTo(2.7, 1);
  });
});
