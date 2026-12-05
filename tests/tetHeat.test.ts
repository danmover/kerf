// Heat in quadratic tetrahedra on the part's own shape (src/analysis/fe/tetHeat.ts, the core's kerf_fe::tet::heat)
// against the textbook: Fourier's law along a bar, a cooling fin, a block cooled by radiation alone, a channel whose
// faces see one another (kerf_fe::tet::radiation), a bar cooling from a held end at every step of its warm-up against
// the exact series, heating with no way out, and a part passing its limit on the way; and through an assembly of two
// bars meshed apart, as one piece and through a joint's contact resistance, steady and warming up, and of two plates
// facing each other across a gap.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetHeatsLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { radiationBudget } from "../src/analysis/fe/tetHeat";
import { FeaError, runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { ThermalInput } from "../src/analysis/fe/thermal";
import type { V3 } from "../src/analysis/fe/voxel";
import { electricMaterial } from "../src/analysis/electricMaterials";
import { mechMaterial } from "../src/analysis/materials";
import { thermalMaterial } from "../src/analysis/thermalMaterials";
import { stripPlate } from "../src/analysis/verify/shapes";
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

/**
 * Two bars 50 × 10 × 10 mm end to end, a (x 0..50, the first material) and b (x 50..100, the second: unless one is
 * given, aluminium and steel), heat as given, nothing holding them.
 */
function two(over: Partial<StructuralInput>, bMaterial = 1): StructuralInput {
  return input("Aluminum 6061", {
    parts: [part("a", [0, 0, 0], [50, 10, 10]), { ...part("b", [50, 0, 0], [100, 10, 10]), material: bMaterial }],
    materials: [mechMaterial("Aluminum 6061"), mechMaterial("Steel")],
    thermalMaterials: [thermalMaterial("Aluminum 6061"), thermalMaterial("Steel")],
    ...over,
  });
}

/** Temperature on a part's surface (the first, or the one named) nearest a point. */
function tempAt(r: StructuralResult, p: V3, name?: string): number {
  const f = name ? r.parts.find((q) => q.name === name)! : r.parts[0];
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

/** Aligned parallel rectangles x by y, l apart: the share of one's view the other takes (Incropera, Table 13.2). */
function facing(x: number, y: number, l: number): number {
  const [a, b] = [x / l, y / l];
  const [a2, b2] = [a * a, b * b];
  const s = Math.log(Math.sqrt(((1 + a2) * (1 + b2)) / (1 + a2 + b2))) + a * Math.sqrt(1 + b2) * Math.atan(a / Math.sqrt(1 + b2)) + b * Math.sqrt(1 + a2) * Math.atan(b / Math.sqrt(1 + a2)) - a * Math.atan(a) - b * Math.atan(b);
  return (2 / (Math.PI * a * b)) * s;
}

/**
 * Rectangles at a right angle with a common edge x long, the first y across it and the second z: the share of the
 * first's view the second takes (Incropera, Table 13.2).
 */
function corner(x: number, y: number, z: number): number {
  const [h, w] = [z / x, y / x];
  const [h2, w2] = [h * h, w * w];
  const d = Math.sqrt(h2 + w2);
  const log = Math.log(((1 + w2) * (1 + h2)) / (1 + w2 + h2)) + w2 * Math.log((w2 * (1 + w2 + h2)) / ((1 + w2) * (w2 + h2))) + h2 * Math.log((h2 * (1 + h2 + w2)) / ((1 + h2) * (h2 + w2)));
  return (w * Math.atan(1 / w) + h * Math.atan(1 / h) - d * Math.atan(1 / d) + log / 4) / (Math.PI * w);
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
    // the section through it: the grid point nearest the middle of the bar halfway up, against Fourier's law where it is
    const v = r.interior!;
    const i = Math.round(50 / v.step[0]);
    const mid = v.temp![i + v.n[0] * (Math.round(5 / v.step[1]) + v.n[1] * Math.round(5 / v.step[2]))];
    expect(rel(mid - 20, (5 * i * v.step[0]) / (k * 100))).toBeLessThan(1e-4);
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
    // (a block's faces see none of one another: nothing traced between them)
    expect(r.thermal!.radiation).toBeUndefined();
  });

  it("sends heat between faces that see one another: a black channel keeps what its cavity's view factors say", { timeout: 120_000 }, () => {
    // a copper U 60 × 50 mm across and 100 long, its walls 10 thick, black, 10 W in it and nothing but radiation to
    // take it away; its cavity's three faces, 40 × 100 each, see one another: each wall the other (aligned rectangles)
    // and the floor (at a right angle, a common edge), so near one temperature all over it loses σ·(T⁴ − T∞⁴) over
    // its 32800 mm² less what of them the cavity's faces see of one another
    const s = stripPlate([[10, 50], [10, 10], [50, 10], [50, 50]], [[0, 50], [0, 0], [60, 0], [60, 50]], 0, 100);
    const inp = input("Copper", { parts: [{ id: "u", name: "u", mesh: s.mesh, material: 0 }], thermal: heat({ emissivity: 1, coolingText: "radiation only", heat: [{ part: "u", watts: 10, label: "chip" }] }) });
    const seen = 4000 * (2 * facing(40, 100, 40) + 4 * corner(100, 40, 40));
    const rise = (area: number) => (10 / (5.670374e-14 * area) + 293.15 ** 4) ** 0.25 - 293.15;
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    const rad = r.thermal!.radiation!;
    expect(rad.patches).toBeGreaterThan(100);
    expect(rel(rad.shared, seen / 32800)).toBeLessThan(0.005);
    expect(rel(r.thermal!.parts[0].mean - 20, rise(32800 - seen))).toBeLessThan(0.002);
    expect(r.thermal!.balance!.radiation).toBeCloseTo(10, 6);
    // each face radiating to the surroundings alone, as though it saw nothing of the rest: over all 32800 mm²
    radiationBudget(0, 0);
    let alone: StructuralResult;
    try {
      alone = on(FeCore.of(mod), inp);
    } finally {
      radiationBudget();
    }
    expect(alone.thermal!.radiation).toBeUndefined();
    expect(rel(alone.thermal!.parts[0].mean - 20, rise(32800))).toBeLessThan(5e-4);
    // the same to the last digit on threads
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[0].temp!)).toEqual(Array.from(r.parts[0].temp!));
    expect(tetModelsLive()).toBe(0);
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

  it("carries heat along two bars of different metals end to end, meshed apart, as along one", { timeout: 60_000 }, () => {
    // aluminium (x 0..50) and steel (x 50..100), 5 W in at x = 100, x = 0 held at 20 °C, the sides sealed: each bar's
    // Q·L/(k·A) in series
    const inp = two({ thermal: heat({ heat: [{ region: face([1, 0, 0], "b"), watts: 5, label: "heater" }], fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }] }) });
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    expect(r.heatOnly).toBe(true);
    const [ka, kb] = [thermalMaterial("Aluminum 6061").k / 1000, thermalMaterial("Steel").k / 1000];
    const joint = (5 * 50) / (ka * 100);
    const end = joint + (5 * 50) / (kb * 100);
    expect(rel(r.thermal!.maxTemp.value - 20, end)).toBeLessThan(1e-6);
    expect(r.thermal!.maxTemp.part).toBe("b");
    expect(rel(tempAt(r, [100, 5, 5], "b") - 20, end)).toBeLessThan(1e-4);
    // both sides of the joint at the one temperature
    expect(rel(tempAt(r, [50, 5, 5], "a") - 20, joint)).toBeLessThan(1e-4);
    expect(rel(tempAt(r, [50, 5, 5], "b") - 20, joint)).toBeLessThan(1e-4);
    expect(r.thermal!.parts.map((p) => p.name)).toEqual(["a", "b"]);
    expect(rel(r.thermal!.parts[0].max - 20, joint)).toBeLessThan(1e-4);
    // (the faces where they touch are inside the assembly: no film, no radiation, no hot spot there)
    const b = r.thermal!.balance!;
    expect(b.held).toBeCloseTo(5, 6);
    // the section through them: the grid points nearest halfway along each bar, from the bar each lies in, against the
    // series where they are
    const v = r.interior!;
    const at = (x: number) => {
      const i = Math.round((x - v.origin[0]) / v.step[0]);
      return { x: v.origin[0] + i * v.step[0], t: v.temp![i + v.n[0] * (Math.round((5 - v.origin[1]) / v.step[1]) + v.n[1] * Math.round((5 - v.origin[2]) / v.step[2]))] };
    };
    const [qa, qb] = [at(25), at(75)];
    expect(rel(qa.t - 20, (5 * qa.x) / (ka * 100))).toBeLessThan(1e-4);
    expect(rel(qb.t - 20, joint + (5 * (qb.x - 50)) / (kb * 100))).toBeLessThan(1e-4);
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[1].temp!)).toEqual(Array.from(r.parts[1].temp!));
    expect(tetModelsLive()).toBe(0);
    expect(tetHeatsLive()).toBe(0);
  });

  it("puts a joint's contact resistance between them: the temperature jumps by Q/(h·A) across it", { timeout: 60_000 }, () => {
    // bare metal pressed together, 2000 W/(m²·K) over 100 mm²: 5 W jumps 25 K
    const joints = [{ a: "a", b: "b", h: 2000, text: "dry" }];
    const r = on(FeCore.of(mod), two({ thermal: heat({ heat: [{ region: face([1, 0, 0], "b"), watts: 5, label: "heater" }], fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }], joints }) }));
    expect(r.mesh.tets).toBeDefined();
    const [ka, kb] = [thermalMaterial("Aluminum 6061").k / 1000, thermalMaterial("Steel").k / 1000];
    const jump = 5 / (2000e-6 * 100);
    const joint = (5 * 50) / (ka * 100);
    expect(rel(r.thermal!.maxTemp.value - 20, joint + jump + (5 * 50) / (kb * 100))).toBeLessThan(1e-6);
    expect(rel(tempAt(r, [50, 5, 5], "a") - 20, joint)).toBeLessThan(1e-4);
    expect(rel(tempAt(r, [50, 5, 5], "b") - 20, joint + jump)).toBeLessThan(1e-4);
    expect(r.thermal!.balance!.held).toBeCloseTo(5, 6);
    // joint("all", …) does the same for every pair that touches
    const all = on(FeCore.of(mod), two({ thermal: heat({ heat: [{ region: face([1, 0, 0], "b"), watts: 5, label: "heater" }], fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }], joints: [{ a: "all", b: "", h: 2000, text: "dry" }] }) }));
    expect(all.thermal!.maxTemp.value).toBeCloseTo(r.thermal!.maxTemp.value, 9);
    expect(tetHeatsLive()).toBe(0);
  });

  it("warms the bar in two pieces across the joint as the exact series says", { timeout: 60_000 }, () => {
    const tm = thermalMaterial("Aluminum 6061");
    const alpha = tm.k / 1000 / ((tm.density / 1000) * tm.cp);
    const time = 10000 / alpha;
    const r = on(FeCore.of(mod), two({ materials: [mechMaterial("Aluminum 6061")], thermalMaterials: [tm], thermal: heat({ fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }], time, start: 100 }) }, 0));
    expect(r.mesh.tets).toBeDefined();
    const tr = r.thermal!.transient!;
    expect(tr.times.at(-1)).toBeCloseTo(time, 6);
    expect(tr.parts.map((p) => p.name)).toEqual(["a", "b"]);
    // the far end (in b) is the hottest point: within a percent of the change at every step
    let worst = 0;
    tr.times.forEach((t, i) => (worst = Math.max(worst, Math.abs((100 - tr.max[i]) / 80 - sealedEnd((alpha * t) / 10000)))));
    expect(worst).toBeLessThan(0.01);
    expect(tr.settles).toBeCloseTo(20, 6);
  });

  it("says which parts hold heat with nowhere to go, counting what they touch", { timeout: 60_000 }, () => {
    // c touches neither bar: its watt cannot reach the held end
    const three = (watts: number) =>
      two({
        parts: [part("a", [0, 0, 0], [50, 10, 10]), { ...part("b", [50, 0, 0], [100, 10, 10]), material: 1 }, part("c", [0, 20, 0], [10, 30, 10])],
        thermal: heat({ heat: [{ part: "b", watts: 1, label: "chip" }, { part: "c", watts, label: "lamp" }], fixed: [{ region: face([-1, 0, 0], "a"), temp: 20 }] }),
      });
    expect(() => on(FeCore.of(mod), three(1))).toThrow(/1 W made in c has nowhere to go/);
    // without it, b's watt goes through a
    expect(on(FeCore.of(mod), three(0)).thermal!.balance!.held).toBeCloseTo(1, 6);
    expect(tetHeatsLive()).toBe(0);
  });

  it("warms a plate by what a heated one facing it across a gap sends it, as the view factor between them says", { timeout: 120_000 }, () => {
    // two copper plates 100 × 100 × 5 mm, one over the other 50 mm apart, black, 5 W in the lower and nothing but
    // radiation: the faces between them see each other by Hottel's view factor and nothing else sees anything (their
    // sides lie in one plane), so near one temperature each, with u and v their σ·T⁴ over the surroundings':
    // 22000·u − x·v = 5 W and 22000·v − x·u = 0, x the faces' exchange area
    const inp = input("Copper", {
      parts: [part("a", [0, 0, 0], [100, 100, 5]), part("b", [0, 0, 55], [100, 100, 60])],
      thermal: heat({ emissivity: 1, coolingText: "radiation only", heat: [{ part: "a", watts: 5, label: "lamp" }] }),
    });
    const x = 10000 * facing(100, 100, 50);
    const u = 5 / (22000 - (x * x) / 22000);
    const above = (s: number) => (s / 5.670374e-14 + 293.15 ** 4) ** 0.25 - 293.15;
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    const rad = r.thermal!.radiation!;
    expect(rad.patches).toBeGreaterThan(100);
    expect(rel(rad.shared, (2 * x) / 44000)).toBeLessThan(0.005);
    const [a, b] = r.thermal!.parts;
    expect(rel(a.mean - 20, above(u))).toBeLessThan(0.002);
    expect(rel(b.mean - 20, above((x * u) / 22000))).toBeLessThan(0.002);
    expect(r.thermal!.balance!.radiation).toBeCloseTo(5, 6);
    // each radiating to the surroundings alone, b stays at the air's 20 °C
    radiationBudget(0, 0);
    let alone: StructuralResult;
    try {
      alone = on(FeCore.of(mod), inp);
    } finally {
      radiationBudget();
    }
    expect(alone.thermal!.radiation).toBeUndefined();
    expect(alone.thermal!.parts[1].max).toBeCloseTo(20, 9);
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[1].temp!)).toEqual(Array.from(r.parts[1].temp!));
    expect(tetHeatsLive()).toBe(0);
  });

  it("leaves current to the voxels, which say they leave the joints out", { timeout: 60_000 }, () => {
    const r = on(
      FeCore.of(mod),
      two({
        electricMaterials: [electricMaterial("Aluminum 6061"), electricMaterial("Steel")],
        thermal: heat({ cooling: 10, coolingText: "still air", currents: [{ from: face([-1, 0, 0], "a"), to: face([1, 0, 0], "b"), amps: 20, label: "feed" }], joints: [{ a: "a", b: "b", h: 2000, text: "dry" }] }),
      }),
    );
    expect(r.mesh.tets).toBeUndefined();
    expect(r.warnings.some((w) => w.includes("contact resistance (dry) is left out"))).toBe(true);
    expect(tetModelsLive()).toBe(0);
  });
});
