// Current through conductors in quadratic tetrahedra on the parts' own shapes (src/analysis/fe/tetCurrent.ts, the
// core's kerf_fe::tet::current) against the textbook: a copper bar's resistance ρL/A and its I²R warming, steady and
// over a warm-up, against the exact answers with its resistance rising as it warms; a heater driven by a voltage;
// bars of two metals in series, and a thermal pad between them that carries none; the current crowding round a hole;
// and a current that runs away, unless radiation holds it red hot.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetHeatsLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { FeaError, runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { ThermalInput } from "../src/analysis/fe/thermal";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { electricMaterial } from "../src/analysis/electricMaterials";
import { mechMaterial } from "../src/analysis/materials";
import { thermalMaterial } from "../src/analysis/thermalMaterials";
import { currentText, temperatureText } from "../src/analysis/thermalSummary";
import type { CurrentSpec } from "../src/analysis/spec";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** A box's twelve triangles, facing out. */
function box(lo: number[], hi: number[]): TriMesh {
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

/** A flat plate x0..x1 × y0..y1 × 0..t with a round hole through it along Z (the rectangle's sides seen from it). */
function plateWithHole(x0: number, x1: number, y0: number, y1: number, t: number, c: [number, number], r: number, n = 96): TriMesh {
  const corners = [
    [x1, y1],
    [x0, y1],
    [x0, y0],
    [x1, y0],
  ].map(([x, y]) => Math.atan2(y - c[1], x - c[0]));
  const angles = [...Array.from({ length: n }, (_, i) => -Math.PI + (2 * Math.PI * i) / n), ...corners].sort((a, b) => a - b);
  const outer = angles.map((a) => {
    const d = [Math.cos(a), Math.sin(a)];
    let s = Infinity;
    if (d[0] > 1e-12) s = Math.min(s, (x1 - c[0]) / d[0]);
    if (d[0] < -1e-12) s = Math.min(s, (x0 - c[0]) / d[0]);
    if (d[1] > 1e-12) s = Math.min(s, (y1 - c[1]) / d[1]);
    if (d[1] < -1e-12) s = Math.min(s, (y0 - c[1]) / d[1]);
    return [c[0] + s * d[0], c[1] + s * d[1]];
  });
  const inner = angles.map((a) => [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  const pos: number[] = [];
  const m = angles.length;
  for (const [x, y] of inner) pos.push(x, y, 0);
  for (const [x, y] of inner) pos.push(x, y, t);
  for (const [x, y] of outer) pos.push(x, y, 0);
  for (const [x, y] of outer) pos.push(x, y, t);
  const [IB, IT, OB, OT] = [0, m, 2 * m, 3 * m];
  const idx: number[] = [];
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    idx.push(IT + i, OT + i, OT + j, IT + i, OT + j, IT + j);
    idx.push(IB + i, OB + j, OB + i, IB + i, IB + j, OB + j);
    idx.push(OB + i, OB + j, OT + j, OB + i, OT + j, OT + i);
    idx.push(IB + i, IT + j, IB + j, IB + i, IT + i, IT + j);
  }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

const part = (name: string, lo: V3, hi: V3, material = 0): FeaPart => ({ id: name, name, mesh: box(lo, hi), material });
const face = (name: string, dir: V3) => ({ t: "face" as const, part: name, dir });
const along = (name: string, amps: number, label: string, to = name): CurrentSpec => ({ from: face(name, [-1, 0, 0]), to: face(to, [1, 0, 0]), amps, label });
const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

/** Still air (10 W/m²K) at 20 °C, the currents and the rest as given. */
function heat(currents: CurrentSpec[], over: Partial<ThermalInput> = {}): ThermalInput {
  return { heat: [], currents, fixed: [], cooling: 10, coolingText: "still air", films: [], ambient: 20, ...over };
}

function input(parts: FeaPart[], materials: string[], thermal: ThermalInput, over: Partial<StructuralInput> = {}): StructuralInput {
  return {
    label: "joule",
    parts,
    materials: materials.map((m) => mechMaterial(m)),
    thermalMaterials: materials.map((m) => thermalMaterial(m)),
    electricMaterials: materials.map((m) => electricMaterial(m)),
    supports: [],
    loads: [],
    target: 30000,
    printed: false,
    buildDir: [0, 0, 1],
    safety: 2,
    thermal,
    ...over,
  };
}

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

/** Copper's resistivity at 20 °C (Ω·m) and how fast it rises (1/K); a 100 × 10 × 2 mm copper bar's, 100 A along it. */
const [RHO, ALPHA] = [1.72e-8, 0.00393];
const busbar = (over: Partial<ThermalInput> = {}) => input([part("bus", [0, 0, 0], [100, 10, 2])], ["Copper"], heat([along("bus", 100, "busbar")], over));
/** its resistance at 20 °C (ρL/A, Ω), heat then (W), and the air's cooling over its 2440 mm² (W/K) */
const [R20, P20, HA] = [(RHO * 0.1) / 20e-6, 1e4 * ((RHO * 0.1) / 20e-6), 10 * 2440e-6];

beforeAll(async () => {
  await startHelpers(2);
  useTetMesh(true);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("current through the parts' own shapes", () => {
  it("gives a copper bar the resistance ρL/A and warms it by I²R as the exact answer says, its resistance rising as it warms", { timeout: 60_000 }, () => {
    // its heat grows in a straight line with its temperature, P = P₂₀·(1 + α·θ) (θ over 20 °C), all of it into the air:
    // h·A·θ = P, so θ = P₂₀/(h·A − α·P₂₀), some 41 K, and the resistance with it
    const inp = busbar();
    const r = on(FeCore.of(mod), inp);
    expect(r.mesh.tets).toBeDefined();
    const c = r.thermal!.currents![0];
    expect(rel(c.cold.ohms, R20)).toBeLessThan(1e-9);
    expect(c.amps).toBeCloseTo(100, 9);
    expect(c.driven).toBe("amps");
    const rise = P20 / (HA - ALPHA * P20);
    expect(rel(r.thermal!.parts[0].mean - 20, rise)).toBeLessThan(1e-4);
    expect(rel(c.ohms, R20 * (1 + ALPHA * rise))).toBeLessThan(1e-4);
    expect(rel(c.watts, 1e4 * c.ohms)).toBeLessThan(1e-9);
    expect(c.parts).toEqual([{ name: "bus", share: 1 }]);
    // all the heat made is the current's, and it all leaves through the air
    const b = r.thermal!.balance!;
    expect(rel(b.made, c.watts)).toBeLessThan(1e-6);
    expect(rel(b.film, c.watts)).toBeLessThan(1e-6);
    expect(r.thermal!.sources).toEqual([{ label: "busbar", watts: c.watts, why: expect.stringMatching(/^I²R, 100 A through 99\.\d µΩ$/) }]);
    // I/A = 5 A/mm² all along it, on its surface and through it
    const J = r.parts[0].current!;
    expect(J.length).toBe(r.parts[0].positions.length / 3);
    for (const v of J) expect(Math.abs(v - 5)).toBeLessThan(5e-3);
    const pk = r.thermal!.currentPeak!;
    expect(Math.abs(pk.value - 5)).toBeLessThan(5e-3);
    expect(Math.abs(pk.typical - 5)).toBeLessThan(5e-3);
    expect(r.ranges.current![0]).toBe(0);
    expect(Math.abs(r.ranges.current![1] - 5)).toBeLessThan(5e-3);
    const v = r.interior!;
    expect(Math.abs(v.current![Math.round(50 / v.step[0]) + v.n[0] * (Math.round(5 / v.step[1]) + v.n[1] * Math.round(1 / v.step[2]))] - 5)).toBeLessThan(5e-3);
    expect(currentText(r)).toMatch(/busbar: 100 A from bus -X face to bus \+X face through 99\.\d µΩ drops 9\.98 mV and makes 0\.998 W \(86 µΩ and 0\.86 W at 20 °C, before it warms\)\. It runs about evenly, at 5 A\/mm²\./);
    expect(r.warnings).toEqual([]);
    // the same to the last digit on threads, and nothing left behind
    const t = on(threadedCore(3), inp);
    expect(Array.from(t.parts[0].temp!)).toEqual(Array.from(r.parts[0].temp!));
    expect(Array.from(t.parts[0].current!)).toEqual(Array.from(J));
    expect(t.thermal!.currents![0].ohms).toBe(c.ohms);
    expect(tetModelsLive()).toBe(0);
  });

  it("warms the bar up as the exact exponential says, the heat rising with its resistance at every step", { timeout: 60_000 }, () => {
    // ρc·V·θ' = P₂₀·(1 + α·θ) − h·A·θ: θ = θ∞·(1 − exp(−t/τ)), τ = ρc·V/(h·A − α·P₂₀), some 330 s
    const r = on(FeCore.of(mod), busbar({ time: 600 }));
    const tm = thermalMaterial("Copper");
    const rise = P20 / (HA - ALPHA * P20);
    const tau = ((tm.density / 1000) * tm.cp * 2000) / (HA - ALPHA * P20);
    const tr = r.thermal!.transient!;
    expect(tr.times.length).toBeGreaterThan(10);
    let worst = 0;
    tr.times.forEach((t, i) => {
      if (t > 0) worst = Math.max(worst, rel(tr.max[i] - 20, rise * (1 - Math.exp(-t / tau))));
    });
    expect(worst).toBeLessThan(4e-3);
    // what the current did at the end, and where it would settle
    const end = tr.max.at(-1)! - 20;
    const c = r.thermal!.currents![0];
    expect(rel(c.ohms, R20 * (1 + ALPHA * end))).toBeLessThan(1e-3);
    expect(rel(c.cold.ohms, R20)).toBeLessThan(1e-9);
    expect(rel(tr.settles! - 20, rise)).toBeLessThan(1e-3);
    expect(tr.runsAway).toBeUndefined();
    expect(tetModelsLive()).toBe(0);
  });

  it("drives a heater with a voltage: V²/R, less as it warms, as the exact answer says", { timeout: 60_000 }, () => {
    // stainless strip 80 × 4 × 1 mm: R = 14.4 mΩ cold, 6.25 W at 0.3 V; a fan (25 W/m²K over 808 mm²) takes
    // h·A·θ = V²/(R₂₀·(1 + α·θ)), a quadratic in θ: some 248 K
    const r = on(FeCore.of(mod), input([part("strip", [0, 0, 0], [80, 4, 1])], ["Stainless 304"], heat([{ from: face("strip", [-1, 0, 0]), to: face("strip", [1, 0, 0]), volts: 0.3, label: "heater" }], { cooling: 25, coolingText: "fan" })));
    const c = r.thermal!.currents![0];
    const [R, a, hA] = [(7.2e-7 * 0.08) / 4e-6, 0.001, 25 * 808e-6];
    expect(c.driven).toBe("volts");
    expect(c.volts).toBe(0.3);
    expect(rel(c.cold.ohms, R)).toBeLessThan(1e-9);
    expect(rel(c.watts, (0.3 * 0.3) / c.ohms)).toBeLessThan(1e-9);
    const rise = (-hA + Math.sqrt(hA * hA + (4 * a * hA * 0.09) / R)) / (2 * a * hA);
    expect(rel(r.thermal!.parts[0].mean - 20, rise)).toBeLessThan(2e-3);
    expect(c.ohms).toBeGreaterThan(c.cold.ohms);
    expect(c.watts).toBeLessThan(c.cold.watts);
    expect(currentText(r)).toMatch(/heater: 300 mV from strip -X face to strip \+X face across 1\d(\.\d+)? mΩ drives 16\.\d A and makes 5\.0\d W \(14\.4 mΩ and 6\.25 W at 20 °C, before it warms\)/);
  });

  it("adds the resistances of bars of two metals in series, heats the worse conductor more, and stops at a thermal pad", { timeout: 60_000 }, () => {
    // copper then aluminium, 60 × 10 × 3 mm each, meshed apart: ρL/A of each in series, most of the heat in the aluminium
    const parts = [part("cu", [0, 0, 0], [60, 10, 3], 0), part("al", [60, 0, 0], [120, 10, 3], 1)];
    const feed = [along("cu", 80, "feed", "al")];
    const r = on(FeCore.of(mod), input(parts, ["Copper", "Aluminum 6061"], heat(feed)));
    expect(r.mesh.tets).toBeDefined();
    const c = r.thermal!.currents![0];
    const [rCu, rAl] = [(RHO * 0.06) / 30e-6, (3.99e-8 * 0.06) / 30e-6];
    expect(rel(c.cold.ohms, rCu + rAl)).toBeLessThan(1e-9);
    expect(c.parts.map((p) => p.name)).toEqual(["al", "cu"]);
    expect(Math.abs(c.parts[0].share - rAl / (rCu + rAl))).toBeLessThan(5e-3);
    // the density I/A = 2.67 A/mm² in both
    expect(Math.abs(r.thermal!.currentPeak!.value - 80 / 30)).toBeLessThan(5e-3);
    expect(r.parts.every((p) => p.current!.every((v) => Math.abs(v - 80 / 30) < 5e-3))).toBe(true);
    // bare metal pressed together passes the current as one piece, while the heat crosses through its contact resistance
    const dry = on(FeCore.of(mod), input(parts, ["Copper", "Aluminum 6061"], heat(feed, { joints: [{ a: "cu", b: "al", h: 2000, text: "bare surfaces pressed together in air" }] })));
    expect(rel(dry.thermal!.currents![0].cold.ohms, rCu + rAl)).toBeLessThan(1e-9);
    expect(dry.thermal!.parts.find((p) => p.name === "al")!.max).toBeGreaterThan(r.thermal!.parts.find((p) => p.name === "al")!.max);
    // a thermal pad between them carries none: the study says so, rather than the voxels passing it through
    let err: unknown = null;
    try {
      on(FeCore.of(mod), input(parts, ["Copper", "Aluminum 6061"], heat(feed, { joints: [{ a: "cu", b: "al", h: 5000, text: "a thermal pad between them", insulates: true }] })));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FeaError);
    expect(String(err)).toMatch(/Current 1 \(feed\): no metal joins where it goes in \(cu -X face\) to where it comes out \(al \+X face\).*a thermal pad or paste between two of them \(joint "pad" or "paste"\) carries none/);
    expect(tetModelsLive()).toBe(0);
    expect(tetHeatsLive()).toBe(0);
  });

  it("crowds the current round a hole, densest at its sides", { timeout: 60_000 }, () => {
    // a copper strip 120 × 40 × 2 mm with a 10 mm hole: I/A = 2 A/mm² away from it, about twice that beside it (twice in
    // a plate without end, a little more for the strip's sides closing in)
    const strip: FeaPart = { id: "plate", name: "plate", mesh: plateWithHole(0, 120, 0, 40, 2, [60, 20], 5), material: 0 };
    const r = on(FeCore.of(mod), input([strip], ["Copper"], heat([along("plate", 160, "strip")])));
    expect(r.mesh.tets).toBeDefined();
    const pk = r.thermal!.currentPeak!;
    expect(Math.abs(pk.typical - 2)).toBeLessThan(0.04);
    expect(pk.value / 2).toBeGreaterThan(2);
    expect(pk.value / 2).toBeLessThan(2.6);
    expect(Math.abs(pk.at[0] - 60)).toBeLessThan(2.5);
    expect(Math.abs(Math.abs(pk.at[1] - 20) - 5)).toBeLessThan(0.5);
    expect(temperatureText(r)!.detail).toMatch(/densest in plate near .*: [\d.]+ A\/mm², 2\.\d× its typical 2(\.0\d)? A\/mm², so it crowds there/);
  });

  it("stops a current that runs away, and lets radiation hold it red hot", { timeout: 60_000 }, () => {
    // a thin steel wire with 25 A: its heat rises 45 mW for each degree, ten times what still air takes away
    const wire = (over: Partial<ThermalInput>) => input([part("w", [0, 0, 0], [100, 1, 1])], ["Steel"], heat([along("w", 25, "wire")], over), { target: 20000 });
    let err: unknown = null;
    try {
      on(FeCore.of(mod), wire({}));
    } catch (e) {
      err = e;
    }
    expect(String(err)).toMatch(/The current runs away: its heat rises as the conductor warms \(10 W cold, 45 mW more for each degree\) faster than the cooling can take it away \(4\.02 mW for each degree\)/);
    // a warm-up of it runs, and says it would never settle
    const w = on(FeCore.of(mod), wire({ time: 5 }));
    const tr = w.thermal!.transient!;
    expect(tr.settles).toBeNull();
    expect(tr.runsAway).toBe(true);
    expect(temperatureText(w)!.detail).toMatch(/Left running it would never settle: its current's heat grows faster as it warms than the cooling can take it away/);
    // painted (emissivity 0.9), its radiation grows with the fourth power of its temperature and holds it, glowing:
    // P₂₀·(1 + α·θ) = h·A·θ + ε·σ·A·(T⁴ − T₀⁴) over its 402 mm², about 960 °C
    const hot = on(FeCore.of(mod), wire({ emissivity: 0.9 }));
    const [P, a, A] = [625 * ((1.6e-7 * 0.1) / 1e-6), 0.0045, 402e-6];
    const gap = (T: number) => P * (1 + a * (T - 20)) - 10 * A * (T - 20) - 0.9 * 5.670374419e-8 * A * ((T + 273.15) ** 4 - 293.15 ** 4);
    let [lo, hi] = [20, 3000];
    for (let i = 0; i < 100; i++) {
      const m = (lo + hi) / 2;
      if (gap(m) > 0) lo = m;
      else hi = m;
    }
    expect(rel(hot.thermal!.parts[0].mean - 20, lo - 20)).toBeLessThan(0.01);
    expect(hot.thermal!.currents![0].watts).toBeGreaterThan(5 * P);
    expect(tetModelsLive()).toBe(0);
  });
});
