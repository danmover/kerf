// Whole strength studies solved by the finite element core in Rust, as the analysis worker runs them, against the
// same studies solved by the TypeScript: every number of the answer the same, through each way a study uses the
// solver (natural frequencies and buckling on the same grids, a pin with clearance that rebuilds them, parts that
// touch and change the fine grid, a shape the topology optimiser restiffens, large deflection), and nothing left in
// the core afterwards; and the same with the core built with threads, solving on three.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore } from "../src/analysis/fe/core";
import { feModelsLive, singleVcycle, useFeCore } from "../src/analysis/fe/solver";
import { runStructural, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { thermalMaterial } from "../src/analysis/thermalMaterials";
import { stressAreaOf } from "../src/analysis/fe/bolts";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const wasm = readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url));
const mod = new WebAssembly.Module(wasm);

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

/** A flat plate x0..x1 × y0..y1 × 0..t with a round hole through it along Z (as tests/connectors.test.ts makes it). */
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
  const IB = 0,
    IT = m,
    OB = 2 * m,
    OT = 3 * m;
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

const steel = mechMaterial("Steel");
const face = (part: string, dir: V3) => ({ t: "face" as const, part, dir });
const part = (name: string, mesh: TriMesh): FeaPart => ({ id: name, name, mesh, material: 0 });
const study = (over: Partial<StructuralInput>): StructuralInput => ({
  label: "core",
  parts: [],
  materials: [steel],
  supports: [],
  loads: [],
  target: 6000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...over,
});

/** The answer less what is only timing. */
function answer(r: StructuralResult): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object" && !ArrayBuffer.isView(v)) return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "ms" && k !== "time" && k !== "core" && k !== "threads").map(([k, x]) => [k, strip(x)]));
    return v;
  };
  return strip(r);
}

/** Where two answers differ (the first few), number for number: Object.is, so -0 is not 0. */
function differences(a: unknown, b: unknown, at = "", out: string[] = []): string[] {
  if (out.length >= 8) return out;
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const x = a as unknown as ArrayLike<number>,
      y = b as unknown as ArrayLike<number>;
    if (a.constructor !== b.constructor || x.length !== y.length) out.push(`${at}: ${a.constructor.name}(${x.length}) against ${b.constructor.name}(${y.length})`);
    else
      for (let i = 0; i < x.length; i++)
        if (!Object.is(x[i], y[i])) {
          out.push(`${at}[${i}]: ${x[i]} against ${y[i]}`);
          break;
        }
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) differences((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`, out);
  } else if (!Object.is(a, b)) out.push(`${at}: ${String(a)} against ${String(b)}`);
  return out;
}

/**
 * The study solved by the TypeScript, then by the core, then by the core on three threads: the same answer each time,
 * the core used, and nothing left in it.
 */
function both(inp: () => StructuralInput): { ts: StructuralResult; rs: StructuralResult } {
  useFeCore(null);
  const ts = runStructural(inp());
  expect(ts.solve.core).toBeUndefined();
  let rs: StructuralResult | undefined;
  for (const [what, core, threads] of [["the core", () => FeCore.of(mod), undefined], ["the core on 3 threads", () => threadedCore(3), 3]] as const) {
    useFeCore(core());
    try {
      rs = runStructural(inp());
      expect(feModelsLive(), what).toBe(0);
      expect(rs.solve.core, what).toBe(true);
      expect(rs.solve.threads, what).toBe(threads);
      expect(differences(answer(rs), answer(ts)), what).toEqual([]);
    } finally {
      useFeCore(null);
    }
  }
  return { ts, rs: rs! };
}

describe("strength studies on the finite element core in Rust", { timeout: 180000 }, () => {
  // the TypeScript's V-cycle in single precision, as the core's is, so the two give the same numbers to the last bit
  beforeAll(() => {
    singleVcycle(true);
    return startHelpers(2);
  });
  afterAll(() => {
    singleVcycle(false);
    return stopHelpers();
  });

  const bracket = (over: Partial<StructuralInput>) => () =>
    study({
      parts: [part("upright", gridBox([0, 0, 0], [20, 40, 100], [4, 8, 20])), part("foot", gridBox([20, 0, 0], [120, 40, 20], [20, 8, 4]))],
      supports: [{ region: face("upright", [0, 0, 1]) }],
      loads: [{ t: "force", region: face("foot", [1, 0, 0]), f: [0, 0, -2000] }],
      ...over,
    });

  it("an L-bracket and its natural frequencies", () => {
    const { rs } = both(bracket({ modes: 3 }));
    expect(rs.mesh.levels).toBeGreaterThan(1);
    expect(rs.modal?.modes.length).toBe(3);
  });

  it("an L-bracket buckling", () => {
    // (fewer elements: finding buckling loads takes many solves)
    const { rs } = both(bracket({ buckling: { modes: 2 }, target: 1500 }));
    expect(rs.buckling).toBeTruthy();
  });

  it("a lug on a pin with clearance, which rebuilds the grids as the pin settles", () => {
    both(() =>
      study({
        parts: [part("lug", plateWithHole(0, 60, 0, 20, 5, [10, 10], 4))],
        supports: [{ region: { t: "cyl", at: [10, 10, 0], axis: [0, 0, 1], d: 8, length: 5 }, pin: { slide: false, tight: false } }, { region: face("lug", [1, 0, 0]), dir: [0, 1, 0] }],
        loads: [{ t: "force", region: face("lug", [1, 0, 0]), f: [500, 0, 0] }],
        target: 8000,
      }),
    );
  });

  it("stacked plates that slide over each other, which change the fine grid", () => {
    const { rs } = both(() =>
      study({
        parts: [part("lower", gridBox([0, 0, 0], [100, 20, 10], [4, 4, 4])), part("upper", gridBox([0, 0, 10], [100, 20, 20], [4, 4, 4]))],
        supports: [{ region: face("lower", [-1, 0, 0]) }, { region: face("upper", [-1, 0, 0]) }],
        loads: [{ t: "force", region: face("upper", [1, 0, 0]), f: [0, 0, -200] }],
        touching: { pairs: [{ a: "lower", b: "upper", mu: 0, lift: true }] },
      }),
    );
    expect(rs.touching![0].cells).toBeGreaterThan(0);
  });

  it("a plate the topology optimiser shapes, restiffening the same grids each step", () => {
    const { rs } = both(() =>
      study({
        parts: [part("plate", gridBox([0, 0, 0], [80, 4, 40], [16, 2, 8]))],
        supports: [{ region: face("plate", [-1, 0, 0]) }],
        loads: [{ t: "force", region: face("plate", [1, 0, 0]), f: [0, 0, -500] }],
        topology: { keep: 0.4, preserve: [], preserveParts: [], symmetry: [], iterations: 8 },
        target: 3000,
      }),
    );
    expect(rs.topology).toBeTruthy();
  });

  // (the stresses: the core recovers them, with everything the study sets on its cells)
  it("a printed bracket, warmed: its layers' own elements, infill, and thermal strain in the stresses", () => {
    const { rs } = both(bracket({ materials: [mechMaterial("PLA")], thermalMaterials: [thermalMaterial("PLA")], printed: true, buildDir: [1, 0, 0], uniformTemp: 45, target: 3000 }));
    expect(rs.minSafety.mode).toBeTruthy();
  });

  it("an L-bracket shaken, whose strains follow each node's stiffness", () => {
    both(bracket({ loads: [], shake: { lo: 20, hi: 400, accel: 1, dir: [0, 0, 1] }, damping: 0.02, modes: 4, target: 3000 }));
  });

  it("a tightened bolt clamping two plates pushed past what friction holds: its tension and the friction in the stresses", () => {
    const cyl = (cx: number, cy: number, pieces: [number, number, number][], n = 32): TriMesh => {
      const pos: number[] = [],
        idx: number[] = [];
      for (const [r, z0, z1] of pieces) {
        const b = pos.length / 3;
        for (let i = 0; i < n; i++) {
          const t = (2 * Math.PI * i) / n;
          pos.push(cx + r * Math.cos(t), cy + r * Math.sin(t), z0, cx + r * Math.cos(t), cy + r * Math.sin(t), z1);
        }
        const cb = pos.length / 3;
        pos.push(cx, cy, z0, cx, cy, z1);
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n,
            bi = b + 2 * i,
            bj = b + 2 * j;
          idx.push(bi, bj, bj + 1, bi, bj + 1, bi + 1, cb + 1, bi + 1, bj + 1, cb, bj, bi);
        }
      }
      return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
    };
    const M8 = 0.75 * stressAreaOf(8, 1.25) * 580;
    const { rs } = both(() =>
      study({
        parts: [
          { ...part("screw", cyl(30, 30, [[6.5, 20, 28], [4, 4, 20.01]])), joining: true, bolt: { headTop: [30, 30, 28], outward: [0, 0, 1], size: "M8", headD: 13, grade: "8.8" } },
          part("top", gridBox([0, 0, 10], [60, 60, 20], [4, 4, 4])),
          part("base", gridBox([0, 0, 0], [60, 60, 10], [4, 4, 4])),
        ],
        supports: [{ region: face("base", [0, 0, -1]) }],
        loads: [{ t: "force", region: face("top", [1, 0, 0]), f: [-0.6 * M8, 0, 0] }],
        preload: [{ part: "screw" }],
        target: 8000,
      }),
    );
    expect(rs.bolts?.[0].preload).toBeGreaterThan(0);
    expect(rs.touching?.[0].sliding).toBeGreaterThan(0);
  });

  it("a cantilever bent far, solved on its tangent stiffness with the multigrid", () => {
    both(() =>
      study({
        parts: [part("strip", gridBox([0, 0, 0], [100, 10, 2], [20, 2, 1]))],
        supports: [{ region: face("strip", [-1, 0, 0]) }],
        loads: [{ t: "force", region: face("strip", [1, 0, 0]), f: [0, 0, -30] }],
        large: true,
        target: 3000,
      }),
    );
  });
});
