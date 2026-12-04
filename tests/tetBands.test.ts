// The bands on a strength study on the part's own shape (src/analysis/fe/tetStructural.ts): the deciding peak and the
// probes looked at again with finer elements round them, the same to the last digit with threads as without; a sharp
// inside corner flagged, with the study's own value kept; bearing loads carried into the finer looks; and the master
// plan's gate, a standard study's largest movement within 2% of the converged one, inside its band.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import type { TriMesh } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { RESOLUTION_TARGET } from "../src/analysis/spec";
import { alongPath, quarterEllipse, stripPlate, type V2 } from "../src/analysis/verify/shapes";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** A closed solid of triangles, each turned to face `out`. */
class Solid {
  private P: number[] = [];
  private T: number[] = [];
  private pt(p: number[]) {
    this.P.push(p[0], p[1], p[2]);
    return this.P.length / 3 - 1;
  }
  tri(a: number[], b: number[], c: number[], out: number[]) {
    const [i, j, k] = [a, b, c].map((p) => this.pt(p));
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    this.T.push(...(n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0 ? [i, k, j] : [i, j, k]));
  }
  quad(a: number[], b: number[], c: number[], d: number[], out: number[]) {
    this.tri(a, b, c, out);
    this.tri(a, c, d, out);
  }
  mesh(): TriMesh {
    return { positions: new Float64Array(this.P), indices: new Uint32Array(this.T) };
  }
}

/** A polygon in XZ (anticlockwise with X right and Z up, its fan from the first corner inside it) swept along Y from 0 to w. */
function sweep(poly: V2[], w: number): TriMesh {
  const s = new Solid();
  for (let i = 1; i + 1 < poly.length; i++) {
    const [p, q, r] = [poly[0], poly[i], poly[i + 1]];
    s.tri([p[0], 0, p[1]], [q[0], 0, q[1]], [r[0], 0, r[1]], [0, -1, 0]);
    s.tri([p[0], w, p[1]], [q[0], w, q[1]], [r[0], w, r[1]], [0, 1, 0]);
  }
  poly.forEach((p, i) => {
    const q = poly[(i + 1) % poly.length];
    s.quad([p[0], 0, p[1]], [q[0], 0, q[1]], [q[0], w, q[1]], [p[0], w, p[1]], [q[1] - p[1], 0, p[0] - q[0]]);
  });
  return s.mesh();
}

/** A plate in XY, 0..L by 0..W and 0..t thick, with a round hole of radius r at c through it (n steps round). */
function holed(L: number, W: number, t: number, c: V2, r: number, n: number): TriMesh {
  const outer = alongPath([[L, 0], [L, W], [0, W], [0, 0], [L, 0]], n);
  const inner = outer.map((o) => {
    const d = Math.hypot(o[0] - c[0], o[1] - c[1]);
    return [c[0] + (r * (o[0] - c[0])) / d, c[1] + (r * (o[1] - c[1])) / d] as V2;
  });
  const s = new Solid();
  for (let i = 0; i < n; i++) {
    const [a, e, o, q] = [inner[i], inner[i + 1], outer[i], outer[i + 1]];
    s.quad([a[0], a[1], t], [o[0], o[1], t], [q[0], q[1], t], [e[0], e[1], t], [0, 0, 1]);
    s.quad([a[0], a[1], 0], [o[0], o[1], 0], [q[0], q[1], 0], [e[0], e[1], 0], [0, 0, -1]);
    s.quad([a[0], a[1], 0], [e[0], e[1], 0], [e[0], e[1], t], [a[0], a[1], t], [c[0] - (a[0] + e[0]) / 2, c[1] - (a[1] + e[1]) / 2, 0]);
    s.quad([o[0], o[1], 0], [q[0], q[1], 0], [q[0], q[1], t], [o[0], o[1], t], [q[1] - o[1], o[0] - q[0], 0]);
  }
  return s.mesh();
}

const study = (target: number, over: Partial<StructuralInput> & Pick<StructuralInput, "parts">): StructuralInput => ({
  label: "study",
  materials: [{ ...mechMaterial("Steel"), E: 210000, nu: 0.3 }],
  supports: [{ region: { t: "face", part: "p", dir: [-1, 0, 0] } }],
  loads: [],
  target,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  ...over,
});
const part = (mesh: TriMesh) => [{ id: "p", name: "p", mesh, material: 0 }];

/** A steel bar 100 × 10 × 10 held at one end, 100 N down on the other, with probes at the end and on top 70 from it. */
const bar = (target: number) =>
  study(target, {
    parts: part(sweep([[0, 0], [100, 0], [100, 10], [0, 10]], 10)),
    loads: [{ t: "force", region: { t: "face", part: "p", dir: [1, 0, 0] }, f: [0, 0, -100] }],
    probes: [
      [100, 5, 5],
      [30, 5, 10],
    ],
  });
/** An L-bracket 20 wide, its 60 × 10 foot held underneath and its 10 × 50 upright pushed along X on top: a sharp inside corner. */
const ell = (target: number) =>
  study(target, {
    parts: part(sweep([[0, 0], [60, 0], [60, 10], [10, 10], [10, 50], [0, 50]], 20)),
    supports: [{ region: { t: "face", part: "p", dir: [0, 0, -1] } }],
    loads: [{ t: "force", region: { t: "face", part: "p", dir: [0, 0, 1] }, f: [500, 0, 0] }],
  });
/** A plate 120 × 60 × 3 held along one end, 50 N down along the other. */
const thin = (target: number) =>
  study(target, {
    parts: part(sweep([[0, 0], [120, 0], [120, 3], [0, 3]], 60)),
    loads: [{ t: "force", region: { t: "face", part: "p", dir: [1, 0, 0] }, f: [0, 0, -50] }],
  });
/** A plate 80 × 40 × 6 held at one end, a pin in its 12 mm hole near the other pulling it 1 kN down in its plane. */
const holebar = (target: number) =>
  study(target, {
    parts: part(holed(80, 40, 6, [65, 20], 6, 120)),
    loads: [{ t: "bearing", region: { t: "cyl", at: [65, 20, -1], axis: [0, 0, 1], length: 8, d: 12 }, f: [0, -1000, 0] }],
  });
/** A lug 60 × 30 × 5 held at one end, a pin in its 10 mm hole pulling it 2 kN along its length: the stress peaks by the hole. */
const lug = (target: number) =>
  study(target, {
    parts: part(holed(60, 30, 5, [45, 15], 5, 120)),
    loads: [{ t: "bearing", region: { t: "cyl", at: [45, 15, -1], axis: [0, 0, 1], length: 7, d: 10 }, f: [2000, 0, 0] }],
  });

function on(core: FeCore, inp: StructuralInput): StructuralResult {
  useFeCore(core);
  try {
    return runStructural(inp);
  } finally {
    useFeCore(null);
  }
}

beforeAll(() => {
  useTetMesh(true);
  return startHelpers(2);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("bands on strength studies on the part's own shape", () => {
  it("looks again round the deciding peak and each probe, the same to the last digit with threads as without", { timeout: 120_000 }, () => {
    const one = on(FeCore.of(mod), bar(RESOLUTION_TARGET.draft));
    const three = on(threadedCore(3), bar(RESOLUTION_TARGET.draft));
    // the lowest safety factor is at the held face, so the one a short way off decides, and it settled
    const away = one.minSafety.away!;
    expect(one.minSafety.nearBoundary).toBe(true);
    expect(away.band!.rounds.length).toBeGreaterThanOrEqual(3);
    expect(away.band!.rel).toBeLessThanOrEqual(0.02);
    expect(away.band!.singular).toBeUndefined();
    // the bending stress on top 70 from the end, M·c/I, within its band (no less than 1%)
    const top = one.probes![1]!;
    expect(Math.abs(top.stress[0] / ((100 * 70 * 5) / (10 ** 4 / 12)) - 1)).toBeLessThan(top.band!.rel);
    expect(top.band!.stresses!.length).toBe(top.band!.rounds.length);
    // the movement's band, from the solve's energy error
    expect(one.maxDisp.band!.rel).toBeGreaterThanOrEqual(0.002);
    expect(one.maxDisp.band!.rel).toBeLessThan(0.01);
    expect(one.solve.ms.bands).toBeGreaterThan(0);
    expect(three.minSafety).toEqual(one.minSafety);
    expect(three.maxStress).toEqual(one.maxStress);
    expect(three.maxDisp).toEqual(one.maxDisp);
    expect(three.probes).toEqual(one.probes);
    expect(tetModelsLive()).toBe(0);
  });

  it("flags a peak at a sharp inside corner and keeps the study's own value there", { timeout: 120_000 }, () => {
    const r = on(threadedCore(3), ell(RESOLUTION_TARGET.draft));
    const b = r.maxStress.band!;
    expect(b.singular).toBe(true);
    expect(b.rel).toBe(Infinity);
    expect(r.maxStress.value).toBe(b.rounds[0]);
    for (let k = 1; k < b.rounds.length; k++) expect(b.rounds[k]).toBeGreaterThan(b.rounds[k - 1]);
    // in the corner, 10 up and 10 in from the held face's edge
    expect(Math.hypot(r.maxStress.at[0] - 10, r.maxStress.at[2] - 10)).toBeLessThan(2);
    expect(r.minSafety.band).toEqual(b);
    expect(tetModelsLive()).toBe(0);
  });

  it("carries a pin's bearing load into the finer looks round a hole", { timeout: 120_000 }, () => {
    const r = on(threadedCore(3), lug(RESOLUTION_TARGET.draft));
    // the peak is on the bore the pin bears on, so the one a short way off decides, and its look takes in the bore
    const away = r.minSafety.away!;
    expect(r.minSafety.nearBoundary).toBe(true);
    expect(Math.hypot(away.at[0] - 45, away.at[1] - 15)).toBeLessThan(5 + 3 * r.mesh.cell[0]);
    const b = away.band!;
    expect(b.rounds.length).toBeGreaterThanOrEqual(3);
    expect(Number.isFinite(b.rel)).toBe(true);
    // the first look agrees with the study, as it does only with the pin's load on the part of the bore in it
    expect(Math.abs(b.rounds[1] / b.rounds[0] - 1)).toBeLessThan(0.05);
    expect(tetModelsLive()).toBe(0);
  });

  it("flags a support that holds along a line, where the movement has no true value, and not those on faces", { timeout: 120_000 }, () => {
    // NAFEMS LE10: an elliptic plate 600 thick under pressure, its outer face held across it and, along its middle
    // only, up and down
    const s = stripPlate(quarterEllipse(2000, 1000, 64), quarterEllipse(3250, 2750, 64), -300, 300);
    const face = (f: string, within?: { t: "box"; at: [number, number, number]; size: [number, number, number] }) => ({ t: "tris" as const, part: "p", tris: s.faces[f], name: f, ...(within ? { within } : {}) });
    const middle = { t: "box" as const, at: [0, 0, 0] as [number, number, number], size: [1e7, 1e7, 0] as [number, number, number] };
    const r = on(
      threadedCore(3),
      study(RESOLUTION_TARGET.draft, {
        parts: part(s.mesh),
        supports: [
          { region: face("start"), dir: [0, 1, 0] },
          { region: face("end"), dir: [1, 0, 0] },
          { region: face("outer"), dir: [1, 0, 0] },
          { region: face("outer"), dir: [0, 1, 0] },
          { region: face("outer", middle), dir: [0, 0, 1] },
        ],
        loads: [{ t: "pressure", region: face("top"), p: 1 }],
      }),
    );
    expect(r.supports.map((x) => x.narrow)).toEqual([undefined, undefined, undefined, undefined, "line"]);
    expect(r.maxDisp.band!.rel).toBeGreaterThan(0.02);
  });

  // The largest movement each finer mesh gives, taken on to where it converges (from the draft, standard and fine
  // sizes, Richardson's way with the order they show: 1.1 to 1.2 at the bracket's sharp corner, 2.5 elsewhere; the
  // pinned plate's moves by 0.1% from size to size, as a bearing load's spreading over the nodes does).
  const CONVERGED: [string, (target: number) => StructuralInput, number][] = [
    ["bar", bar, 0.19121],
    ["L-bracket", ell, 0.04510],
    ["thin plate", thin, 0.97789],
    ["pinned plate", holebar, 0.02377],
  ];
  it.each(CONVERGED)("lands a standard study's largest movement within 2%% of converged, inside its band: %s", { timeout: 120_000 }, (_, make, converged) => {
    const r = on(threadedCore(3), make(RESOLUTION_TARGET.standard));
    const off = Math.abs(r.maxDisp.value / converged - 1);
    // the plan asks for 2%; the face-held parts land within 0.3%
    expect(off).toBeLessThan(0.005);
    expect(off).toBeLessThanOrEqual(r.maxDisp.band!.rel);
    expect(r.maxDisp.band!.rel).toBeLessThan(0.02);
  });
});
