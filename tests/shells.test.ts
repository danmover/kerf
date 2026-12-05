import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runStructural, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { structuralInput } from "../src/analysis/runtime";
import type { StructuralSpec } from "../src/analysis/spec";
import { structuralSummary } from "../src/analysis/summary";
import { KernelCore } from "../src/kernel/core";
import { evaluate } from "../src/lang/evaluator";
import { initKernel } from "./helpers/kernel";
import type { V3 } from "../src/analysis/fe/voxel";
import { mechMaterial, type MechMaterial } from "../src/analysis/materials";
import { BlockSystem, factorBlocks, nodeLinks } from "../src/analysis/fe/sparse";
import { shellFrame, shellLocalK, shellStrains, toWorld18 } from "../src/analysis/fe/shellElement";
import { findPatches, ontoSmooth, remesh, sizeField, weld, type SurfaceMesh } from "../src/analysis/fe/shellMesh";
import { FeCore } from "../src/analysis/fe/core";
import { feCoreNow, useFeCore } from "../src/analysis/fe/solver";

const STEEL = mechMaterial("Steel");

type Mesh = { positions: Float32Array; indices: Uint32Array };

/** A closed box surface, two triangles a face, outward. */
function boxMesh(lo: V3, hi: V3): Mesh {
  const [x0, y0, z0] = lo,
    [x1, y1, z1] = hi;
  const P: number[] = [];
  const T: number[] = [];
  const quad = (a: V3, b: V3, c: V3, d: V3) => {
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
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

/** A closed box surface with each face split into a grid (so results can be read across it), outward. */
function gridBox(lo: V3, hi: V3, div: V3): Mesh {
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
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

/** A closed cylinder (a rod) along z, n sides, outward. */
function rodMesh(R: number, L: number, n: number): Mesh {
  const P: number[] = [0, 0, 0, 0, 0, L];
  const T: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    P.push(R * Math.cos(a), R * Math.sin(a), 0, R * Math.cos(a), R * Math.sin(a), L);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const b0 = 2 + 2 * i,
      t0 = 3 + 2 * i,
      b1 = 2 + 2 * j,
      t1 = 3 + 2 * j;
    T.push(b0, b1, t1, b0, t1, t0, 0, b1, b0, 1, t0, t1);
  }
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

/** A thin cylindrical panel about the x axis: radius R (mid-surface), length L, half-angle th, wall t; outward. */
function roofMesh(R: number, L: number, th: number, t: number, nArc: number, nLen: number): Mesh {
  const P: number[] = [];
  const T: number[] = [];
  const at = (r: number, i: number, k: number) => {
    const a = -th + (2 * th * i) / nArc;
    return [(L * k) / nLen, r * Math.sin(a), r * Math.cos(a)];
  };
  const id = (side: number, i: number, k: number) => side * (nArc + 1) * (nLen + 1) + k * (nArc + 1) + i;
  for (const side of [0, 1]) for (let k = 0; k <= nLen; k++) for (let i = 0; i <= nArc; i++) P.push(...at(side ? R - t / 2 : R + t / 2, i, k));
  for (let k = 0; k < nLen; k++)
    for (let i = 0; i < nArc; i++) {
      const a = id(0, i, k),
        b = id(0, i + 1, k),
        c = id(0, i + 1, k + 1),
        d = id(0, i, k + 1);
      T.push(a, c, b, a, d, c);
      const A = id(1, i, k),
        B = id(1, i + 1, k),
        C = id(1, i + 1, k + 1),
        D = id(1, i, k + 1);
      T.push(A, B, C, A, C, D);
    }
  // the four edges
  for (let k = 0; k < nLen; k++) {
    for (const [i, flip] of [
      [0, false],
      [nArc, true],
    ] as [number, boolean][]) {
      const a = id(0, i, k),
        b = id(0, i, k + 1),
        c = id(1, i, k + 1),
        d = id(1, i, k);
      if (flip) T.push(a, b, c, a, c, d);
      else T.push(a, c, b, a, d, c);
    }
  }
  for (let i = 0; i < nArc; i++) {
    for (const [k, flip] of [
      [0, false],
      [nLen, true],
    ] as [number, boolean][]) {
      const a = id(0, i, k),
        b = id(0, i + 1, k),
        c = id(1, i + 1, k),
        d = id(1, i, k);
      if (flip) T.push(a, c, b, a, d, c);
      else T.push(a, b, c, a, c, d);
    }
  }
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

const part = (name: string, m: Mesh, shell: FeaPart["shell"], material = 0): FeaPart => ({ id: name, name, mesh: m, material, shell });

const base = (over: Partial<StructuralInput>): StructuralInput => ({
  label: "wall",
  parts: [],
  materials: [STEEL],
  supports: [],
  loads: [],
  target: 30000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  elements: "shells",
  ...over,
});

const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

/** the movement at the mesh vertex nearest p */
function dispAt(r: StructuralResult, p: V3, pi = 0): V3 {
  const f = r.parts[pi];
  let best = 0,
    bd = Infinity;
  for (let i = 0; i < f.positions.length / 3; i++) {
    const dd = Math.hypot(f.positions[3 * i] - p[0], f.positions[3 * i + 1] - p[1], f.positions[3 * i + 2] - p[2]);
    if (dd < bd) {
      bd = dd;
      best = i;
    }
  }
  return [f.disp[3 * best], f.disp[3 * best + 1], f.disp[3 * best + 2]];
}

describe("block sparse solver", () => {
  it("solves a mesh's system exactly", () => {
    const nx = 30,
      ny = 20,
      B = 6;
    const n = nx * ny;
    const pos = new Float64Array(3 * n);
    const els: number[][] = [];
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const v = j * nx + i;
        pos[3 * v] = i;
        pos[3 * v + 1] = j;
        pos[3 * v + 2] = 0.1 * Math.sin(i);
      }
    for (let j = 0; j + 1 < ny; j++)
      for (let i = 0; i + 1 < nx; i++) {
        const a = j * nx + i;
        els.push([a, a + 1, a + nx + 1], [a, a + nx + 1, a + nx]);
      }
    const { ptr, idx } = nodeLinks(n, els);
    const sys = new BlockSystem(n, B, pos, ptr, idx);
    const A = sys.matrix();
    let seed = 1;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    for (const e of els) {
      const N = 3 * B;
      const M = Array.from({ length: N * N }, rnd);
      const ke = new Float64Array(N * N);
      for (let r = 0; r < N; r++)
        for (let c = 0; c < N; c++) {
          let s = 0;
          for (let m = 0; m < N; m++) s += M[r * N + m] * M[c * N + m];
          ke[r * N + c] = s + (r === c ? 0.01 : 0);
        }
      A.addElement(e, ke);
    }
    const f = factorBlocks(A);
    expect(f.ok).toBe(true);
    if (!f.ok) return;
    const xTrue = Float64Array.from({ length: n * B }, rnd);
    const b = new Float64Array(n * B);
    A.mul(xTrue, b);
    f.solve(b);
    let err = 0;
    for (let i = 0; i < n * B; i++) err = Math.max(err, Math.abs(b[i] - xTrue[i]));
    expect(err).toBeLessThan(1e-9);
    // a fill far below a band's: nested dissection keeps the factor sparse
    expect(sys.fill / n).toBeLessThan(30);
  });
  it("finds a freedom with no stiffness", () => {
    const pos = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const { ptr, idx } = nodeLinks(3, [[0, 1, 2]]);
    const sys = new BlockSystem(3, 6, pos, ptr, idx);
    const A = sys.matrix();
    const ke = new Float64Array(18 * 18);
    for (let i = 0; i < 18; i++) ke[19 * i] = i === 8 ? 0 : 1;
    A.addElement([0, 1, 2], ke);
    const f = factorBlocks(A);
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.dof).toBe(8);
  });
});

describe("the shells' surface", () => {
  /** a surface from strips of quads between rows of points (each row along the strips), two triangles a quad */
  function strips(rows: V3[][], normal: (p: V3) => V3) {
    const P: number[] = [],
      T: number[] = [];
    rows.forEach((r) => r.forEach((p) => P.push(...p)));
    const n = rows[0].length;
    for (let j = 0; j + 1 < rows.length; j++)
      for (let i = 0; i + 1 < n; i++) {
        const [a, b, c, d] = [j * n + i, j * n + i + 1, (j + 1) * n + i + 1, (j + 1) * n + i];
        T.push(a, b, c, a, c, d);
      }
    const m = weld(P, T, 1e-7);
    findPatches(m, 30);
    // the true surface's normals at each triangle's corners, as the kernel gives them
    const cn = new Float64Array(3 * m.T.length);
    for (let k = 0; k < m.T.length; k++) cn.set(normal([m.P[3 * m.T[k]], m.P[3 * m.T[k] + 1], m.P[3 * m.T[k] + 2]]), 3 * k);
    return { m, cn };
  }
  const remeshed = (m: SurfaceMesh, h: number) => remesh(m, sizeField(m, h, h));
  const points = (m: SurfaceMesh) => Array.from({ length: m.P.length / 3 }, (_, i) => [m.P[3 * i], m.P[3 * i + 1], m.P[3 * i + 2]] as V3);

  it("lays a faceted tube's triangles on the round tube, its rims round too", () => {
    const R = 20,
      N = 24;
    const rows = Array.from({ length: N + 1 }, (_, i) => Array.from({ length: 9 }, (_, k) => [R * Math.cos((2 * Math.PI * i) / N), R * Math.sin((2 * Math.PI * i) / N), 12.5 * k] as V3));
    const { m, cn } = strips(rows, (p) => [p[0] / R, p[1] / R, 0]);
    const out = remeshed(m, 2);
    const sag = R * (1 - Math.cos(Math.PI / N));
    const off = (q: V3) => Math.abs(Math.hypot(q[0], q[1]) - R);
    // on the facets, as far off as their sag
    expect(Math.max(...points(out).map(off))).toBeGreaterThan(0.5 * sag);
    ontoSmooth(m, out, cn);
    const ps = points(out);
    expect(Math.max(...ps.map(off))).toBeLessThan(0.05 * sag);
    // the rims among them, exactly: on the circle through each piece's ends that leans as the rim does there
    const rims = ps.filter((q) => q[2] < 1e-9 || q[2] > 100 - 1e-9);
    expect(rims.length).toBeGreaterThan(2 * N);
    expect(Math.max(...rims.map(off))).toBeLessThan(1e-9 * R);
  });

  it("lays a plate's round hole's corners on the hole, finer towards it, and turns no triangle over", () => {
    // rings from the hole out to five times its radius, 64 pieces round
    const [R, N, K] = [10, 64, 12];
    const rows = Array.from({ length: K + 1 }, (_, j) => Array.from({ length: N + 1 }, (_, i) => [R * 5 ** (j / K) * Math.cos((-2 * Math.PI * i) / N), R * 5 ** (j / K) * Math.sin((-2 * Math.PI * i) / N), 0] as V3));
    const { m, cn } = strips(rows, () => [0, 0, 1]);
    for (const [h, hMin] of [[3, 0.6], [6, 0.8]]) {
      const out = remesh(m, sizeField(m, h, hMin));
      ontoSmooth(m, out, cn);
      const ps = points(out);
      const rim = ps.filter((q) => Math.hypot(q[0], q[1]) < R + 0.3);
      expect(rim.length).toBeGreaterThan(12);
      expect(Math.max(...rim.map((q) => Math.abs(Math.hypot(q[0], q[1]) - R)))).toBeLessThan(1e-9 * R);
      for (let t = 0; t < out.T.length / 3; t++) {
        const [a, b, c] = [0, 1, 2].map((k) => ps[out.T[3 * t + k]]);
        expect((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])).toBeGreaterThan(0);
      }
    }
  });

  it("keeps a bent sheet's flat faces flat up to the bend, however big their triangles", () => {
    // flat for 60 mm (in two long pieces), a quarter turn of radius 5 in six facets, then 20 mm up
    const [Rb, W] = [5, 40];
    const prof: V3[] = [[0, 0, 0], [30, 0, 0], [60, 0, 0]];
    for (let j = 1; j <= 6; j++) {
      const a = -Math.PI / 2 + (j * Math.PI) / 12;
      prof.push([60 + Rb * Math.cos(a), 0, Rb + Rb * Math.sin(a)]);
    }
    prof.push([65, 0, 25]);
    const rows = prof.map((p) => [-W / 2, W / 2].map((y) => [p[0], y, p[2]] as V3));
    const normal = (p: V3): V3 => (p[0] <= 60 + 1e-9 ? [0, 0, -1] : p[2] >= Rb - 1e-9 ? [1, 0, 0] : [(p[0] - 60) / Rb, 0, (p[2] - Rb) / Rb]);
    const { m, cn } = strips(rows, normal);
    const out = remeshed(m, 1.5);
    ontoSmooth(m, out, cn);
    const ps = points(out);
    const flat = ps.filter((q) => q[0] < 60 - 1e-6);
    expect(flat.length).toBeGreaterThan(100);
    expect(Math.max(...flat.map((q) => Math.abs(q[2])))).toBeLessThan(1e-9);
    const up = ps.filter((q) => q[2] > Rb + 1e-6);
    expect(Math.max(...up.map((q) => Math.abs(q[0] - 65)))).toBeLessThan(1e-9);
    // inside the bend, on the round
    const sag = Rb * (1 - Math.cos(Math.PI / 24));
    const bend = ps.filter((q) => q[0] > 60 + 1e-6 && q[2] < Rb - 1e-6 && Math.abs(q[1]) < W / 2 - 1e-6);
    expect(bend.length).toBeGreaterThan(20);
    expect(Math.max(...bend.map((q) => Math.abs(Math.hypot(q[0] - 60, q[2] - Rb) - Rb)))).toBeLessThan(0.1 * sag);
  });

  it("keeps a sheet's straight edges on its outline where a coarse bend starts", () => {
    // flat for 60 mm in one piece, then a quarter turn of radius 3 in three facets (as the kernel shows a sheet's bend)
    // and 20 mm up: the remesh once took the bend's first corner out and laid the edge from the next one, lifting the
    // sheet's edges along the whole flat (up to 1.4 mm here; 0.4 mm on a sheet() bracket, its stress there 25% high)
    const [Rb, W] = [3, 40];
    const prof: V3[] = [[0, 0, 0], [60, 0, 0]];
    for (let j = 1; j <= 3; j++) {
      const a = -Math.PI / 2 + (j * Math.PI) / 6;
      prof.push([60 + Rb * Math.cos(a), 0, Rb + Rb * Math.sin(a)]);
    }
    prof.push([60 + Rb, 0, 23]);
    const rows = prof.map((p) => [-W / 2, W / 2].map((y) => [p[0], y, p[2]] as V3));
    const normal = (p: V3): V3 => (p[0] <= 60 + 1e-9 ? [0, 0, -1] : p[2] >= Rb - 1e-9 ? [1, 0, 0] : [(p[0] - 60) / Rb, 0, (p[2] - Rb) / Rb]);
    const { m, cn } = strips(rows, normal);
    for (const h of [2, 3, 4]) {
      const out = remeshed(m, h);
      ontoSmooth(m, out, cn);
      const flat = points(out).filter((q) => q[0] < 60 - 1e-6);
      expect(flat.filter((q) => Math.abs(Math.abs(q[1]) - W / 2) < 1e-9).length).toBeGreaterThan(10);
      expect(Math.max(...flat.map((q) => Math.abs(q[2])))).toBeLessThan(1e-9);
    }
  });
});

describe("shell triangle", () => {
  const p1 = [0.3, -0.2, 0.1],
    p2 = [10.2, 1.1, -0.5],
    p3 = [3.1, 7.7, 2.2];
  const fr = shellFrame(p1, p2, p3);
  const el = shellLocalK(fr.xy, { E: 200000, nu: 0.3, z0: -2, z1: 0 });
  it("moves and turns freely as a rigid body", () => {
    const Kw = toWorld18(el.K, fr.R);
    const P = [p1, p2, p3];
    const modes: number[][] = [];
    for (let k = 0; k < 3; k++) {
      const q = new Array(18).fill(0);
      for (let a = 0; a < 3; a++) q[6 * a + k] = 1;
      modes.push(q);
    }
    for (let k = 0; k < 3; k++) {
      const w = [0, 0, 0];
      w[k] = 1;
      const q = new Array(18).fill(0);
      for (let a = 0; a < 3; a++) {
        const r = P[a];
        q[6 * a] = w[1] * r[2] - w[2] * r[1];
        q[6 * a + 1] = w[2] * r[0] - w[0] * r[2];
        q[6 * a + 2] = w[0] * r[1] - w[1] * r[0];
        q[6 * a + 3] = w[0];
        q[6 * a + 4] = w[1];
        q[6 * a + 5] = w[2];
      }
      modes.push(q);
    }
    let kmax = 0;
    for (let i = 0; i < 324; i++) kmax = Math.max(kmax, Math.abs(Kw[i]));
    for (const q of modes) {
      let f = 0;
      for (let i = 0; i < 18; i++) {
        let s = 0;
        for (let j = 0; j < 18; j++) s += Kw[i * 18 + j] * q[j];
        f = Math.max(f, Math.abs(s));
      }
      expect(f / kmax).toBeLessThan(1e-9);
    }
  });
  it("stretches and bends exactly as an even field asks (patch tests)", () => {
    const xy = fr.xy;
    const ql = new Float64Array(18);
    for (let a = 0; a < 3; a++) {
      const x = xy[2 * a],
        y = xy[2 * a + 1];
      ql[6 * a] = 0.001 * x + 0.002 * y;
      ql[6 * a + 1] = -0.0005 * x + 0.003 * y;
      ql[6 * a + 5] = 0.5 * (-0.0005 - 0.002);
      ql[6 * a + 2] = 0.005 * x * x - 0.01 * y * y + 0.004 * x * y;
      ql[6 * a + 3] = -0.02 * y + 0.004 * x;
      ql[6 * a + 4] = -(0.01 * x + 0.004 * y);
    }
    const out = new Float64Array(6);
    for (const L of [
      [1, 0, 0],
      [0.2, 0.3, 0.5],
      [0, 0, 1],
    ] as [number, number, number][]) {
      shellStrains(el, L, ql, out);
      expect(out[0]).toBeCloseTo(0.001, 9);
      expect(out[1]).toBeCloseTo(0.003, 9);
      expect(out[2]).toBeCloseTo(0.0015, 9);
      expect(out[3]).toBeCloseTo(-0.01, 9);
      expect(out[4]).toBeCloseTo(0.02, 9);
      expect(out[5]).toBeCloseTo(-0.008, 9);
    }
  });
});

/** A block's tests again on the finite element core (crates/kerf-fe shell), as the app solves thin walls. */
function onCore(name: string, opts: { timeout: number }, body: () => void) {
  describe(`${name}, in the finite element core`, opts, () => {
    beforeAll(() => useFeCore(FeCore.load(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)))));
    afterAll(() => useFeCore(null));
    body();
  });
}

const textbook = () => {
  it("a cantilever strip bends as beam theory says", () => {
    const mat: MechMaterial = { ...STEEL, nu: 0 };
    const L = 200,
      b = 20,
      t = 2;
    const r = runStructural(
      base({
        parts: [part("strip", boxMesh([0, 0, 0], [L, b, t]), { kind: "wall" })],
        materials: [mat],
        supports: [{ region: { t: "face", part: "strip", dir: [-1, 0, 0] } }],
        loads: [{ t: "force", region: { t: "face", part: "strip", dir: [1, 0, 0] }, f: [0, 0, -10] }],
      }),
    );
    const I = (b * t ** 3) / 12;
    const exact = (10 * L ** 3) / (3 * mat.E * I);
    const tip = dispAt(r, [L, b / 2, t]);
    expect(rel(-tip[2], exact)).toBeLessThan(0.03);
    // the root's stress: M c / I
    const sRoot = (10 * L * (t / 2)) / I;
    expect(rel(r.maxStress.value, sRoot)).toBeLessThan(0.08);
    expect(r.equilibrium).toBeLessThan(1e-6);
  });
  it("a simply supported square plate under pressure deflects as Timoshenko's table says", () => {
    const a = 200,
      t = 2,
      q = 0.01;
    const r = runStructural(
      base({
        parts: [part("plate", boxMesh([0, 0, 0], [a, a, t]), { kind: "wall" })],
        supports: [
          { region: { t: "face", part: "plate", dir: [-1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, -1, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, 1, 0] }, dir: [0, 0, 1] },
          { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [1, 0, 0] },
          { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [0, 1, 0] },
          { region: { t: "sphere", at: [a / 2 + 40, a / 2, t], r: 1 }, dir: [0, 1, 0] },
        ],
        loads: [{ t: "pressure", region: { t: "face", part: "plate", dir: [0, 0, 1] }, p: q }],
      }),
    );
    const D = (STEEL.E * t ** 3) / (12 * (1 - STEEL.nu ** 2));
    const exact = (0.00406 * q * a ** 4) / D;
    expect(rel(r.maxDisp.value, exact)).toBeLessThan(0.03);
  });
  it("a simply supported square plate pushed on two edges buckles at k = 4", () => {
    const a = 200,
      t = 2,
      F = 1000;
    const AL: MechMaterial = { ...STEEL, name: "plate", E: 70000, nu: 0.3 };
    const r = runStructural(
      base({
        parts: [part("plate", boxMesh([0, 0, 0], [a, a, t]), { kind: "sheet", t })],
        materials: [AL],
        supports: [
          { region: { t: "face", part: "plate", dir: [-1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, -1, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, 1, 0] }, dir: [0, 0, 1] },
          { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [1, 0, 0] },
          { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [0, 1, 0] },
          { region: { t: "sphere", at: [a / 2 + 40, a / 2, t], r: 1 }, dir: [0, 1, 0] },
        ],
        loads: [
          { t: "force", region: { t: "face", part: "plate", dir: [1, 0, 0] }, f: [-F, 0, 0] },
          { t: "force", region: { t: "face", part: "plate", dir: [-1, 0, 0] }, f: [F, 0, 0] },
        ],
        buckling: { modes: 1 },
      }),
    );
    // N_cr = k π² D / b², k = 4 for a square plate, over the 200 mm edge
    const D = (AL.E * t ** 3) / (12 * (1 - AL.nu ** 2));
    const exact = (4 * Math.PI ** 2 * D) / a ** 2 * a / F;
    expect(rel(r.buckling!.factors[0], exact)).toBeLessThan(0.03);
    // one half-wave each way: the middle moves most
    expect(Math.hypot(r.buckling!.peaks[0][0] - a / 2, r.buckling!.peaks[0][1] - a / 2)).toBeLessThan(0.15 * a);
  });
  it("a simply supported square plate vibrates at Navier's frequencies and in Navier's shapes", () => {
    const a = 200,
      t = 2;
    const steel: MechMaterial = { ...STEEL, E: 210000, nu: 0.3, density: 7.85 };
    const r = runStructural(
      base({
        parts: [part("plate", gridBox([0, 0, 0], [a, a, t], [20, 20, 1]), { kind: "sheet", t })],
        materials: [steel],
        supports: [
          { region: { t: "face", part: "plate", dir: [-1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, -1, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "plate", dir: [0, 1, 0] }, dir: [0, 0, 1] },
          // in its plane at corners, which the edges' holds keep from turning
          { region: { t: "sphere", at: [0, 0, t / 2], r: 4 }, dir: [1, 0, 0] },
          { region: { t: "sphere", at: [0, 0, t / 2], r: 4 }, dir: [0, 1, 0] },
          { region: { t: "sphere", at: [a, 0, t / 2], r: 4 }, dir: [0, 1, 0] },
        ],
        modes: 4,
        target: 8000,
      }),
    );
    const m = r.modal!;
    expect(m.converged).toBe(true);
    expect(m.residual).toBeLessThan(1e-4);
    // f = (π/2)·(m² + n²)/a²·√(D/ρt): one half-wave each way, one and two (twice: across either way), two and two
    const D = (steel.E * t ** 3) / (12 * (1 - steel.nu ** 2));
    const f = (i: number, j: number) => (Math.PI / 2) * ((i * i + j * j) / a ** 2) * Math.sqrt(D / (steel.density * 1e-9 * t));
    [f(1, 1), f(1, 2), f(2, 1), f(2, 2)].forEach((x, i) => expect(rel(m.modes[i].freq, x), `mode ${i + 1}: ${m.modes[i].freq} Hz against ${x}`).toBeLessThan(0.005));
    // the first moves 64/π⁴ of the plate's mass up and down (of the mass its edges' holds leave free to), the next
    // two none, and none of them moves any along the plate
    expect(m.modes[0].share[2]).toBeGreaterThan(64 / Math.PI ** 4);
    expect(m.modes[0].share[2]).toBeLessThan(0.75);
    for (const i of [1, 2]) expect(m.modes[i].share[2]).toBeLessThan(1e-3);
    for (const md of m.modes) expect(Math.max(md.share[0], md.share[1])).toBeLessThan(1e-3);
    // the moving mass (g): along the plate all of it, up and down all but the edges'
    const plate = a * a * t * steel.density * 1e-3;
    expect(m.mass).toBeLessThan(plate);
    expect(m.mass).toBeGreaterThan(0.95 * plate);
    // the first's peak in the middle, and each shape on the surface (its grid's vertices), its largest movement 1
    expect(Math.hypot(m.modes[0].peak.at[0] - a / 2, m.modes[0].peak.at[1] - a / 2)).toBeLessThan(0.1 * a);
    const shapes = r.parts[0].modes!;
    expect(shapes.length).toBe(4);
    const P = r.parts[0].positions;
    shapes.forEach((sh, i) => {
      let big = 0,
        at = 0;
      for (let v = 0; v < sh.length / 3; v++) {
        const d = Math.hypot(sh[3 * v], sh[3 * v + 1], sh[3 * v + 2]);
        if (d > big) [big, at] = [d, v];
      }
      expect(big, `mode ${i + 1}`).toBeGreaterThan(0.97);
      expect(big, `mode ${i + 1}`).toBeLessThan(1.01);
      // across the plate: the first's in the middle; the next two's half way from the middle to an edge
      const [x, y] = [P[3 * at] - a / 2, P[3 * at + 1] - a / 2];
      if (i === 0) expect(Math.hypot(x, y)).toBeLessThan(0.06 * a);
      if (i === 1 || i === 2) expect(Math.abs(Math.hypot(x, y) - a / 4)).toBeLessThan(0.06 * a);
    });
    // natural frequencies alone: no loads, so no peak stress to look at again
    expect(r.maxStress.band).toBeUndefined();
    expect(r.minSafety.band).toBeUndefined();
  });
  it("checks a pushed plate for buckling unasked: warns under 3× its loads, gives the factor up to 10×, and is quiet above", () => {
    const a = 200,
      t = 2;
    const AL: MechMaterial = { ...STEEL, name: "plate", E: 70000, nu: 0.3 };
    const pushed = (F: number) =>
      runStructural(
        base({
          parts: [part("plate", boxMesh([0, 0, 0], [a, a, t]), { kind: "sheet", t })],
          materials: [AL],
          supports: [
            { region: { t: "face", part: "plate", dir: [-1, 0, 0] }, dir: [0, 0, 1] },
            { region: { t: "face", part: "plate", dir: [1, 0, 0] }, dir: [0, 0, 1] },
            { region: { t: "face", part: "plate", dir: [0, -1, 0] }, dir: [0, 0, 1] },
            { region: { t: "face", part: "plate", dir: [0, 1, 0] }, dir: [0, 0, 1] },
            { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [1, 0, 0] },
            { region: { t: "sphere", at: [a / 2, a / 2, t], r: 1 }, dir: [0, 1, 0] },
            { region: { t: "sphere", at: [a / 2 + 40, a / 2, t], r: 1 }, dir: [0, 1, 0] },
          ],
          loads: [
            { t: "force", region: { t: "face", part: "plate", dir: [1, 0, 0] }, f: [-F, 0, 0] },
            { t: "force", region: { t: "face", part: "plate", dir: [-1, 0, 0] }, f: [F, 0, 0] },
          ],
          band: false,
        }),
      );
    // the plate buckles at k π² D / b² over its 200 mm edge: 10,123 N
    const D = (AL.E * t ** 3) / (12 * (1 - AL.nu ** 2));
    const Ncr = ((4 * Math.PI ** 2 * D) / a ** 2) * a;
    const buckleWarnings = (r: StructuralResult) => r.warnings.filter((w) => /buckle/.test(w));
    const hard = pushed(Ncr / 2.02);
    expect(buckleWarnings(hard).join(" ")).toMatch(/plate would buckle at 2\.0\d× these loads/);
    const near = pushed(Ncr / 6.75);
    expect(buckleWarnings(near)).toEqual([]);
    expect(rel(near.shells!.buckling!.factor, 6.75)).toBeLessThan(0.03);
    // 20 times: no warning (the core's factor of K + 10·Kg says it stands 10 times, and that is all it looks at)
    const far = pushed(Ncr / 20);
    expect(buckleWarnings(far)).toEqual([]);
    if (feCoreNow()) expect(far.shells!.buckling).toBeUndefined();
  });
  it("a thin carbon tube made as its outer surface bends as a tube of that wall", () => {
    const CF = mechMaterial("Carbon fiber");
    const R = 20,
      L = 400,
      t = 1;
    const r = runStructural(
      base({
        parts: [part("tube", rodMesh(R, L, 64), { kind: "laminate", t })],
        materials: [CF],
        supports: [{ region: { t: "face", part: "tube", dir: [0, 0, -1] } }],
        loads: [{ t: "force", region: { t: "face", part: "tube", dir: [0, 0, 1] }, f: [100, 0, 0] }],
      }),
    );
    const I = (Math.PI / 4) * (R ** 4 - (R - t) ** 4);
    const G = CF.E / (2 * (1 + CF.nu));
    const exact = (100 * L ** 3) / (3 * CF.E * I) + (100 * L) / (0.5 * G * 2 * Math.PI * (R - t / 2) * t);
    const tip = dispAt(r, [0, 0, L]);
    expect(rel(tip[0], exact)).toBeLessThan(0.04);
    // its weight is the laminate's, not a solid rod's
    const lam = CF.density * 1e-3 * (2 * Math.PI * (R - t / 2) * t * L + 2 * Math.PI * R * R * t);
    expect(rel(r.mass, lam)).toBeLessThan(0.05);
  });
  it("the Scordelis–Lo roof sags as the benchmark says", () => {
    // R 25, L 50, 40° each side, t 0.25, E 4.32e8, ν 0, its own weight 90 per area, held by end diaphragms
    const R = 25,
      L = 50,
      t = 0.25;
    const q = 90;
    const mat: MechMaterial = { ...STEEL, name: "roof", E: 4.32e8, nu: 0, density: q / (t * 1e-6 * 9.80665) };
    const r = runStructural(
      base({
        parts: [part("roof", roofMesh(R, L, (40 * Math.PI) / 180, t, 32, 8), { kind: "wall" })],
        materials: [mat],
        supports: [
          { region: { t: "face", part: "roof", dir: [-1, 0, 0] }, dir: [0, 1, 0] },
          { region: { t: "face", part: "roof", dir: [-1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "face", part: "roof", dir: [1, 0, 0] }, dir: [0, 1, 0] },
          { region: { t: "face", part: "roof", dir: [1, 0, 0] }, dir: [0, 0, 1] },
          { region: { t: "sphere", at: [L / 2, 0, R + t / 2], r: 0.6 }, dir: [1, 0, 0] },
        ],
        loads: [],
        accel: [0, 0, -1],
      }),
    );
    const s = Math.sin((40 * Math.PI) / 180),
      c = Math.cos((40 * Math.PI) / 180);
    const edge = dispAt(r, [L / 2, (R + t / 2) * s, (R + t / 2) * c]);
    expect(rel(edge[2], -0.3024)).toBeLessThan(0.04);
  });
};
describe("shells against textbook answers", { timeout: 60_000 }, textbook);
onCore("shells against textbook answers", { timeout: 60_000 }, textbook);

const inBlocks = () => {
  beforeAll(initKernel);
  /** evaluate a design and build its first structural analysis's input from the parts' real meshes */
  function prepare(src: string) {
    const m = evaluate(src);
    const errs = m.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
    if (errs.length) throw new Error(errs.join("; "));
    const spec = m.analyses.find((a) => a.kind === "structural") as StructuralSpec;
    const parts = m.parts.filter((p) => spec.parts.includes(p.name));
    const core = new KernelCore();
    for (const p of parts) core.build({ hash: p.hash, recipe: p.recipe, label: p.label });
    const prep = structuralInput(spec, parts, false, new Map(), (h) => core.mesh(h, "preview"));
    if (!prep?.input) throw new Error(prep?.error ?? "no input");
    return { spec, input: prep.input };
  }
  const TUBE = `part tube {
  material: "Carbon fiber"
  process: mfg.carbon_layup(pull: Y, wall: 1.2)
  body cylinder(d: 40, h: 400)
}
`;

  it("analyses a carbon layup on its own as its laminate", () => {
    const { spec, input } = prepare(`design "t"
${TUBE}analysis "Bend" {
  parts: [tube]
  fix: face(tube, -Z)
  load: force(face(tube, +Z), (100, 0, 0))
}
`);
    expect(input.elements).toBe("shells");
    expect(input.elementsAuto).toBe(true);
    const r = runStructural(input);
    const w = r.shells!.parts[0];
    expect(w.kind).toBe("laminate");
    expect(w.t).toBeCloseTo(1.2, 6);
    // a cantilever tube of that wall under its outer surface: bending plus shear (half the wall's area carries it)
    const E = 50000,
      G = E / 2.6,
      R = 20,
      t = 1.2,
      L = 400;
    const I = (Math.PI / 4) * (R ** 4 - (R - t) ** 4);
    const A = Math.PI * (R ** 2 - (R - t) ** 2);
    const exact = (100 * L ** 3) / (3 * E * I) + (100 * L) / (G * (A / 2));
    expect(rel(r.maxDisp.value, exact)).toBeLessThan(0.03);
    // the laminate's own mass: the wall's volume (the tube's and the ends') behind the outer surface
    expect(rel(r.mass, ((Math.PI * (R ** 2 * L - (R - t) ** 2 * (L - 2 * t))) / 1000) * 1.55)).toBeLessThan(0.01);
    const text = structuralSummary(spec, { status: "done", result: r, resolution: "standard" });
    expect(text).toMatch(/tube as a 1\.2 mm laminate under its outer surface/);
    expect(text).toMatch(/Walls: tube \(1\.2 mm laminate/);
  });

  it("analyses a sheet() bracket as its sheet", () => {
    const { input } = prepare(`design "b"
part bracket {
  material: "Aluminum 5052"
  body sheet(rect(60, 40), t: 1.5, flanges: [flange("left", 15)])
}
analysis "Push" {
  parts: [bracket]
  fix: face(bracket, -X)
  load: force(face(bracket, +X), (0, 0, -10))
}
`);
    expect(input.elements).toBe("shells");
    const r = runStructural(input);
    const w = r.shells!.parts[0];
    expect(w.kind).toBe("sheet");
    expect(w.t).toBeCloseTo(1.5, 6);
    // the base bends as a cantilever plate from the bend: about 58 mm long, 40 wide, 1.5 thick
    const I = (40 * 1.5 ** 3) / 12;
    const beam = (10 * 58 ** 3) / (3 * 70300 * I);
    expect(r.maxDisp.value).toBeGreaterThan(0.9 * beam);
    expect(r.maxDisp.value).toBeLessThan(1.25 * beam);
    // the bend carries the whole moment
    const sigma = (6 * 10 * 58) / (40 * 1.5 ** 2);
    expect(rel(w.stress, sigma)).toBeLessThan(0.15);
  });

  it("finds a sheet strip's natural frequencies as its sheet: alone, and not shaken or with solid parts", () => {
    const strip = `part strip {
  material: "Aluminum 5052"
  body sheet(rect(200, 10), t: 1)
}
`;
    const block = `part block {
  material: "Aluminum 6061"
  body box(20, 20, 20)
}
`;
    const ring = (extra: string, parts = "strip") => `design "s"
${strip}${block}analysis "Ring" {
  parts: [${parts}]
  fix: face(strip, -X)
  modes: 3
${extra}}
`;
    const { spec, input } = prepare(ring(""));
    expect(input.elements).toBe("shells");
    expect(input.elementsAuto).toBe(true);
    const r = runStructural(input);
    expect(r.shells!.parts[0].kind).toBe("sheet");
    // a cantilever 200 long, 10 wide and 1 thick: f = λ²/(2πL²)·√(EI/ρA), λ = 1.8751 and 4.6941, across its thickness
    const al = mechMaterial("Aluminum 5052");
    const beam = (lam: number) => ((lam * lam) / (2 * Math.PI * 200 ** 2)) * Math.sqrt((al.E * (10 / 12)) / (al.density * 1e-9 * 10));
    const m = r.modal!;
    expect(rel(m.modes[0].freq, beam(1.875104)), `${m.modes[0].freq} Hz`).toBeLessThan(0.03);
    expect(rel(m.modes[1].freq, beam(4.694091)), `${m.modes[1].freq} Hz`).toBeLessThan(0.03);
    expect(m.modes[0].share[2]).toBeGreaterThan(0.5);
    expect(r.parts[0].modes?.length).toBe(3);
    expect(structuralSummary(spec, { status: "done", result: r, resolution: "draft" })).toMatch(/first mode 2\d\.\d Hz|2\d\.\d Hz/);
    // shaken, or with a solid part: all as solids (the solids find their frequencies alone so far)
    expect(prepare(ring("  shake: sine(10Hz, 200Hz, 1g, Z)\n")).input.elements).toBeUndefined();
    expect(prepare(ring("  fix: face(block, -Z)\n", "strip, block")).input.elements).toBeUndefined();
  });

  it("bands a sheet bracket's peak tightly at the draft size, its edges where the sheet's are", () => {
    const { input } = prepare(`design "b"
part bracket {
  material: "Aluminum 5052"
  body sheet(rect(60, 40), t: 1.5, flanges: [flange("left", 15)])
}
analysis "Push" {
  parts: [bracket]
  fix: face(bracket, -X)
  load: force(face(bracket, +X), (0, 0, -10))
  resolution: "draft"
}
`);
    const away = runStructural(input).maxStress.away!;
    // (with its edges lifted 0.4 mm where the bend starts, the study read 46 MPa there and its looks fell to 39: ±42%)
    const sigma = (6 * 10 * 58) / (40 * 1.5 ** 2);
    expect(away.band!.rel).toBeLessThan(0.05);
    expect(away.band!.rounds[0]).toBeLessThan(1.1 * sigma);
    expect(rel(away.value, sigma)).toBeLessThan(0.1);
  });

  it("finds a plate's peak at a round hole with a band that holds the true value", () => {
    const { input } = prepare(`design "h"
part plate {
  material: "Steel"
  body box(200, 100, 2)
  cut hole(d: 20, through: true, at: (0, 0, 2))
}
analysis "Pull" {
  parts: [plate]
  fix: face(plate, -X)
  load: force(face(plate, +X), (10000N, 0, 0))
  elements: "shells"
}
`);
    const s = runStructural(input).maxStress;
    // at the hole's edge, 157.2 MPa (meshes down to 0.5 mm; Howland: 3.14 times the 50 MPa pulling the plate)
    expect(s.nearBoundary).toBe(false);
    expect(Math.hypot(s.at[0], s.at[1])).toBeCloseTo(10, 0);
    const b = s.band!;
    expect(b.singular).toBeFalsy();
    expect(b.rel).toBeLessThan(0.03);
    expect(Math.abs(s.value - 157.2)).toBeLessThan(b.rel * s.value);
    // the study's own: the edge as stretched along it, not averaged with the triangles behind it (128 MPa)
    expect(b.rounds[0]).toBeGreaterThan(0.9 * 157.2);
  });

  it("warns that a thin sheet pulled past a hole wrinkles beside it, behind the easy folds it would make pushed", () => {
    // (the core's check: one factor of K + λ·Kg says whether anything buckles below λ. The TS fallback only
    // searches, from the few largest |μ|, and here those are all the backward folds of the plate pushed)
    if (!feCoreNow()) return;
    const sheet = (t: number, F: number) =>
      prepare(`design "h"
part plate {
  material: "Steel"
  body box(200, 100, ${t})
  cut hole(d: 20, through: true, at: (0, 0, ${t}))
}
analysis "Pull" {
  parts: [plate]
  fix: face(plate, -X)
  load: force(face(plate, +X), (${F}N, 0, 0))
  elements: "shells"
}
`).input;
    const buckleWarnings = (inp: StructuralInput) => {
      inp.band = false;
      return runStructural(inp).warnings.filter((w) => /buckle/.test(w));
    };
    // 0.25 mm pulled at 120 MPa: the hoop push beside the hole (as much as the pull) wrinkles it at under 3 times
    // that (k π² E (t/R)² / 12(1 − ν²) is about 110 MPa for k = 1)
    expect(buckleWarnings(sheet(0.25, 3000)).join(" ")).toMatch(/would buckle at under 3× these loads/);
    // 2 mm at 50 MPa: 64 times the bending stiffness, nowhere near
    expect(buckleWarnings(sheet(2, 10000))).toEqual([]);
  });

  it("solves a layup with solid parts in one model, the layup as its laminate, and a thin plate as a wall", () => {
    const { input } = prepare(`design "t"
${TUBE}part block {
  material: "Steel"
  body box(60, 60, 20, at: (0, 0, -20), center: false)
}
part plate {
  material: "Steel"
  body box(60, 60, 5, at: (0, 0, -25), center: false)
}
analysis "Bend" {
  parts: [tube, block, plate]
  fix: face(plate, -Z)
  load: force(face(tube, +Z), (100, 0, 0))
}
`);
    expect(input.elements).toBe("shells");
    expect(input.elementsAuto).toBe(true);
    // the layup as its laminate, the 5 mm plate (12 times as wide) as a wall by its shape, the block a solid
    expect(input.parts.map((p) => p.shell?.kind ?? "solid")).toEqual(["laminate", "solid", "wall"]);
    expect(input.parts[2].shell?.byShape).toBe(true);
    expect(input.inputWarnings ?? []).toEqual([]);
  });

  it("refuses shells with what they cannot follow, and takes shell or shells", () => {
    const errs = (extra: string) =>
      evaluate(`design "t"
${TUBE}analysis "a" {
  parts: [tube]
  fix: face(tube, -Z)
  load: force(face(tube, +Z), (100, 0, 0))
${extra}}
`)
        .diagnostics.filter((d) => d.severity === "error")
        .map((d) => d.message)
        .join(" ");
    // natural frequencies as they are; not shaken or under the loads, and not of frames as beams
    expect(errs('  elements: "shells"\n  modes: 3\n')).toBe("");
    expect(errs('  elements: "shells"\n  modes: 3\n  shake: sine(20Hz, 200Hz)\n')).toMatch(/elements: "shells" cannot follow shaking yet/);
    expect(errs('  elements: "shells"\n  modes: 3\n  prestressed\n')).toMatch(/elements: "shells" cannot follow natural frequencies under the loads \(prestressed\) yet/);
    expect(errs('  elements: "beams"\n  modes: 3\n')).toMatch(/elements: "beams" cannot follow natural frequencies yet/);
    expect(errs('  elements: "shell"\n')).toBe("");
    expect(errs('  elements: "plates"\n')).toMatch(/"shells" \(thin walls as their surface/);
  });

  it("falls back to solids for a part that is not one wall, unless shells were asked for", () => {
    const block = (auto: boolean) =>
      base({
        parts: [part("block", boxMesh([0, 0, 0], [20, 20, 20]), { kind: "wall" })],
        supports: [{ region: { t: "face", part: "block", dir: [0, 0, -1] } }],
        loads: [{ t: "force", region: { t: "face", part: "block", dir: [0, 0, 1] }, f: [0, 0, -100] }],
        target: 2000,
        ...(auto ? { elementsAuto: true } : {}),
      });
    expect(() => runStructural(block(false))).toThrow(/block .*Use elements: "solid"/);
    const r = runStructural(block(true));
    expect(r.shells).toBeUndefined();
    expect(r.warnings[0]).toMatch(/so it was solved with solid elements/);
  });
};
describe("thin walls in an analysis block", { timeout: 120_000 }, inBlocks);
onCore("thin walls in an analysis block", { timeout: 120_000 }, inBlocks);
