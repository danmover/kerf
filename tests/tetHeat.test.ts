// Heat in quadratic tetrahedra on the part's own shape (src/analysis/fe/tetHeat.ts, the core's kerf_fe::tet::heat)
// against the textbook: Fourier's law along a bar, a cooling fin, a block cooled by radiation alone, a bar cooling from
// a held end at every step of its warm-up against the exact series, heating with no way out, and a part passing its
// limit on the way.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { FeaError, runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { ThermalInput } from "../src/analysis/fe/thermal";
import type { V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { thermalMaterial } from "../src/analysis/thermalMaterials";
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

const part = (name: string, lo: V3, hi: V3): FeaPart => ({ id: name, name, mesh: box(lo, hi), material: 0 });

function heat(over: Partial<ThermalInput>): ThermalInput {
  return { heat: [], fixed: [], cooling: 0, coolingText: "sealed", films: [], ambient: 20, ...over };
}

/** A bar 100 × 10 × 10 mm of the material, heat as given, nothing holding it. */
function input(material: string, over: Partial<StructuralInput>): StructuralInput {
  return {
    label: "test",
    parts: [part("bar", [0, 0, 0], [100, 10, 10])],
    materials: [mechMaterial(material)],
    thermalMaterials: [thermalMaterial(material)],
    supports: [],
    loads: [],
    target: 30000,
    printed: false,
    buildDir: [0, 0, 1],
    safety: 2,
    ...over,
  };
}

const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);
const face = (dir: V3, name = "bar") => ({ t: "face" as const, part: name, dir });

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

/** Temperature on the part's surface nearest a point. */
function tempAt(r: StructuralResult, p: V3): number {
  const f = r.parts[0];
  let best = 0,
    bd = Infinity;
  for (let v = 0; v < f.positions.length / 3; v++) {
    const d = Math.hypot(f.positions[3 * v] - p[0], f.positions[3 * v + 1] - p[1], f.positions[3 * v + 2] - p[2]);
    if (d < bd) {
      bd = d;
      best = v;
    }
  }
  return f.temp![best];
}

/** How far a slab's sealed face has gone towards the temperature its other face is held at, at Fourier number Fo. */
function sealedEnd(fo: number): number {
  let s = 0;
  for (let n = 0; n < 200; n++) {
    const term = ((4 * (n % 2 ? -1 : 1)) / ((2 * n + 1) * Math.PI)) * Math.exp(-((((2 * n + 1) * Math.PI) / 2) ** 2) * fo);
    s += term;
    if (Math.abs(term) < 1e-16) break;
  }
  return 1 - s;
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

describe("heat on the part's own shape", () => {
  it("carries heat along a bar by Fourier's law, the same to the last digit with threads as without, and leaves no model behind", { timeout: 60_000 }, () => {
    // 5 W in at one end, the other held at 20 °C, the sides sealed: ΔT = Q·L/(k·A)
    const inp = input("Aluminum 6061", { thermal: heat({ heat: [{ region: face([1, 0, 0]), watts: 5, label: "heater" }], fixed: [{ region: face([-1, 0, 0]), temp: 20 }] }) });
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    expect(r.heatOnly).toBe(true);
    const k = thermalMaterial("Aluminum 6061").k / 1000;
    expect(rel(r.thermal!.maxTemp.value - 20, (5 * 100) / (k * 100))).toBeLessThan(1e-6);
    expect(rel(tempAt(r, [100, 5, 5]) - 20, (5 * 100) / (k * 100))).toBeLessThan(1e-4);
    const b = r.thermal!.balance!;
    expect(b.made).toBeCloseTo(5, 9);
    expect(b.held).toBeCloseTo(5, 6);
    expect(r.ranges.temp![0]).toBeCloseTo(20, 4);
    // the section through it: the middle of the bar halfway up
    const v = r.interior!;
    const at = (x: number) => v.temp![Math.round(x / v.step[0]) + v.n[0] * (Math.round(5 / v.step[1]) + v.n[1] * Math.round(5 / v.step[2]))];
    expect(rel(at(50) - 20, (5 * 50) / (k * 100))).toBeLessThan(0.01);
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[0].temp!)).toEqual(Array.from(r.parts[0].temp!));
    expect(t.thermal!.maxTemp.value).toBe(r.thermal!.maxTemp.value);
    expect(tetModelsLive()).toBe(0);
  });

  it("matches the fin equation for a steel bar cooled along its sides", { timeout: 60_000 }, () => {
    // base held at 80 °C in 20 °C air at 25 W/(m²·K): the fin with a cooled tip (Incropera, table 3.4, case A)
    const r = on(FeCore.of(mod), input("Steel", { thermal: heat({ cooling: 25, coolingText: "breeze", fixed: [{ region: face([-1, 0, 0]), temp: 80 }] }) }));
    expect(r.mesh.tets).toBeDefined();
    const k = thermalMaterial("Steel").k / 1000,
      h = 25e-6;
    const m = Math.sqrt((h * 40) / (k * 100));
    const [c, s, bb] = [Math.cosh(m * 100), Math.sinh(m * 100), h / (m * k)];
    const b = r.thermal!.balance!;
    expect(rel(b.film, (Math.sqrt(h * 40 * k * 100) * 60 * (s + bb * c)) / (c + bb * s))).toBeLessThan(0.003);
    // (the held base gives up to the air nothing: it is pressed against what holds it)
    expect(rel(b.held, -b.film)).toBeLessThan(1e-6);
    expect(rel(tempAt(r, [100, 5, 5]) - 20, 60 / (c + bb * s))).toBeLessThan(0.003);
  });

  it("cools a copper block by radiation alone as Stefan and Boltzmann say", { timeout: 60_000 }, () => {
    const r = on(FeCore.of(mod), input("Copper", { parts: [part("block", [0, 0, 0], [20, 20, 20])], thermal: heat({ emissivity: 0.9, coolingText: "radiation only", heat: [{ part: "block", watts: 10, label: "chip" }] }) }));
    expect(r.mesh.tets).toBeDefined();
    const want = (10 / (0.9 * 5.670374e-14 * 2400) + 293.15 ** 4) ** 0.25 - 293.15;
    expect(rel(r.thermal!.maxTemp.value - 20, want)).toBeLessThan(0.001);
    const b = r.thermal!.balance!;
    expect(b.radiation).toBeCloseTo(10, 6);
    expect(b.film).toBe(0);
    expect(r.thermal!.parts[0]).toMatchObject({ name: "block", limit: thermalMaterial("Copper").maxC });
  });

  it("cools a bar from its held end as the exact series says, at every step of the way", { timeout: 60_000 }, () => {
    const tm = thermalMaterial("Aluminum 6061");
    const alpha = tm.k / 1000 / ((tm.density / 1000) * tm.cp);
    const time = 10000 / alpha;
    const r = on(FeCore.of(mod), input("Aluminum 6061", { thermal: heat({ fixed: [{ region: face([-1, 0, 0]), temp: 20 }], time, start: 100 }) }));
    expect(r.mesh.tets).toBeDefined();
    const tr = r.thermal!.transient!;
    expect(tr.times[0]).toBe(0);
    expect(tr.max[0]).toBe(100);
    expect(tr.times.at(-1)).toBeCloseTo(time, 6);
    expect(tr.times.length).toBeGreaterThan(20);
    // the sealed end is the hottest point: within a percent of the change at every step
    let worst = 0;
    tr.times.forEach((t, i) => (worst = Math.max(worst, Math.abs((100 - tr.max[i]) / 80 - sealedEnd((alpha * t) / 10000)))));
    expect(worst).toBeLessThan(0.01);
    // and it settles at the held temperature
    expect(tr.settles).toBeCloseTo(20, 6);
    expect(r.thermal!.balance).toBeNull();
  });

  it("refuses a steady state when the heat has nowhere to go, and warms it up as a lumped mass", { timeout: 60_000 }, () => {
    expect(() => on(FeCore.of(mod), input("PLA", { thermal: heat({ heat: [{ part: "bar", watts: 1, label: "chip" }] }) }))).toThrow(FeaError);
    const r = on(FeCore.of(mod), input("PLA", { thermal: heat({ heat: [{ part: "bar", watts: 1, label: "chip" }], time: 600 }) }));
    expect(r.mesh.tets).toBeDefined();
    const tr = r.thermal!.transient!;
    expect(tr.settles).toBeNull();
    // 1 W for 600 s into the bar's 12.4 g of PLA at its heat capacity: uniform all the way
    const tm = thermalMaterial("PLA");
    const rise = 600 / ((10000 / 1000) * tm.density * tm.cp);
    expect(rel(tr.max.at(-1)! - 20, rise)).toBeLessThan(1e-6);
    expect(rel(r.thermal!.minTemp.value - 20, rise)).toBeLessThan(1e-6);
    expect(tr.overLimit).toBeNull();
  });

  it("says when a part passes its limit during a warm-up", { timeout: 60_000 }, () => {
    const tm = thermalMaterial("PLA");
    const r = on(FeCore.of(mod), input("PLA", { thermal: heat({ heat: [{ part: "bar", watts: 2, label: "chip" }], time: 900 }) }));
    const over = r.thermal!.transient!.overLimit!;
    expect(over.part).toBe("bar");
    expect(rel(over.time, ((tm.maxC - 20) * 10 * tm.density * tm.cp) / 2)).toBeLessThan(0.01);
  });

  it("leaves assemblies and current to the voxels", { timeout: 60_000 }, () => {
    const two = input("Aluminum 6061", {
      parts: [part("a", [0, 0, 0], [50, 10, 10]), part("b", [50, 0, 0], [100, 10, 10])],
      thermal: heat({ heat: [{ part: "b", watts: 1, label: "chip" }], fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }] }),
    });
    expect(on(FeCore.of(mod), two).mesh.tets).toBeUndefined();
    expect(tetModelsLive()).toBe(0);
  });
});
