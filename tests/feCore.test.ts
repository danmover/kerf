// The finite element core in Rust (crates/kerf-fe, in src/geom/kerf_geom.wasm) against today's solver
// (src/analysis/fe/solver.ts): the same grids, smoothers, coarse factor and solve must give the same numbers to the
// last bit, on a model with every feature the solver has (cells part full, two layered materials, held faces, springs
// that couple a node's directions, several grid levels), and after each way a model changes (new element matrices,
// new stiffnesses); and the same built with threads, solving on several.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, type FineInput } from "../src/analysis/fe/core";
import { elementMatricesFor, layeredConstitutive } from "../src/analysis/fe/element";
import { applyK, buildHierarchy, coarseningPlan, makeLevel, pcg, precondition, restiffen, singleVcycle, withFine, type NodeSprings } from "../src/analysis/fe/solver";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const single = FeCore.load(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

/** Where two vectors first differ, and by how much at most (-1 and 0 when they are the same, number for number). */
function differ(a: ArrayLike<number>, b: ArrayLike<number>): { first: number; most: number } {
  let first = a.length === b.length ? -1 : Math.min(a.length, b.length);
  let most = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (!(a[i] === b[i])) {
      if (first < 0) first = i;
      most = Math.max(most, Math.abs(a[i] - b[i]));
    }
  return { first, most };
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>) => expect(differ(a, b)).toEqual({ first: -1, most: 0 });

/** An L-shaped bracket of cells, some part full, two layered materials, held at one end, on springs at the other. */
function bracket(seed = 7) {
  const nu = 0.33;
  const n: [number, number, number] = [22, 8, 7];
  const dims: [number, number, number] = [1.5, 1, 0.75];
  // a small cost limit so the model has several levels
  const plan = coarseningPlan(n, dims, 2e4);
  const [nx, ny, nz] = plan.padded;
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const dense = new Float64Array(nx * ny * nz);
  const cls = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < n[2]; k++)
    for (let j = 0; j < n[1]; j++)
      for (let i = 0; i < n[0]; i++) {
        if (!(i < 6 || k < 3)) continue;
        const e = i + nx * (j + ny * k);
        dense[e] = 70000 * (rnd() < 0.15 ? 0.2 + 0.6 * rnd() : 1);
        if (i >= 12) cls[e] = 1 + (j % 2);
      }
  const mats = [elementMatricesFor(layeredConstitutive(nu, 0.6, 0.5, [0, 0, 1]), "fecore-z", nu, ...dims), elementMatricesFor(layeredConstitutive(nu, 0.5, 0.4, [1, 0, 0]), "fecore-x", nu, ...dims)];
  const NX = nx + 1,
    NY = ny + 1,
    NZ = nz + 1;
  const bc = new Uint8Array(3 * NX * NY * NZ);
  for (let k = 0; k < NZ; k++) for (let j = 0; j < NY; j++) bc.fill(1, 3 * NX * (j + NY * k), 3 * NX * (j + NY * k) + 3);
  // springs on the far end's top: across a pin's bore (coupled), plain, and one with a held direction
  const node: number[] = [];
  const k6: number[] = [];
  for (let j = 0; j <= n[1]; j += 2) {
    const nn = n[0] + NX * (j + NY * 3);
    node.push(nn);
    k6.push(...(j % 4 ? [900, 300, 50, 0, 0, 0] : [800, 500, 200, 120, -60, 40]));
  }
  const held = n[0] - 1 + NX * (1 + NY * 3);
  bc[3 * held + 2] = 1;
  node.push(held);
  k6.push(400, 400, 100, 90, 30, -20);
  const springs: NodeSprings = { node: Int32Array.from(node), k: Float64Array.from(k6) };
  const f = new Float64Array(3 * NX * NY * NZ);
  for (let j = 0; j <= n[1]; j++) f[3 * (n[0] + NX * (j + NY * 3)) + 2] = -10;
  f[3 * (n[0] + NX * (2 + NY * 1)) + 1] = 4;
  return { nu, plan, nx, ny, nz, dims, dense, cls, mats, bc, springs, f, rnd };
}

// the TypeScript's V-cycle in single precision, as the core's is, so the two give the same numbers to the last bit
beforeAll(() => {
  singleVcycle(true);
  return startHelpers(6);
});
afterAll(() => {
  singleVcycle(false);
  return stopHelpers();
});

describe.each([
  ["", () => single],
  [" on 4 threads", () => threadedCore(4)],
  [" on 3 threads", () => threadedCore(3)],
])("the finite element core in Rust%s", (_, make) => {
  let core: FeCore;
  beforeAll(() => {
    core = make();
  });
  afterAll(() => core.close());

  it("runs on the threads asked for", () => {
    expect(core.threads).toBe(_ ? +_.replace(/\D/g, "") : 1);
  });

  it("builds the same hierarchy and solves to the same numbers as the TypeScript", () => {
    const B = bracket();
    const { nu, plan, nx, ny, nz, dims, bc, springs } = B;
    const fine = makeLevel(nx, ny, nz, dims, nu, Float64Array.from(B.dense), bc, [0, 0, 0], { cls: B.cls, mats: B.mats }, springs);
    const H = buildHierarchy(fine, plan.shifts, nu);
    const input: FineInput = { nx, ny, nz, dims, nu, dense: Float64Array.from(B.dense), bc, classes: { cls: B.cls, mats: B.mats }, springs };
    const M = core.build(input, plan.shifts);
    try {
      const info = M.info();
      expect(H.levels.length).toBeGreaterThanOrEqual(3);
      expect(info.levels).toBe(H.levels.length);
      expect(info.coarseUnknowns).toBe(H.coarse!.n);
      expect(info.coarseBand).toBe(H.coarse!.bw);
      same(info.omega, H.levels.map((l) => l.omega));
      same(info.free, H.levels.map((l) => l.free.reduce((a, v) => a + v, 0)));
      // springs coupling a node's directions are smoothed by blocks here: the test has some
      expect(fine.blockNode.length).toBeGreaterThan(0);

      const n = fine.free.length;
      const x = new Float64Array(n).map((_, i) => (fine.free[i] ? B.rnd() - 0.5 : 0));
      // and with numbers on held dofs too, as a support moved a set distance gives them
      const xh = new Float64Array(n).map(() => B.rnd() - 0.5);
      for (const v of [x, xh])
        for (const masked of [true, false]) {
          const a = new Float64Array(n),
            b = new Float64Array(n);
          applyK(fine, v, a, masked);
          M.applyK(v, b, masked);
          same(b, a);
        }
      const a = new Float64Array(n),
        b = new Float64Array(n);
      precondition(H, x, a);
      M.precondition(x, b);
      same(b, a);

      const f = B.f.map((v, i) => (fine.free[i] ? v : 0));
      const its: number[] = [];
      const ts = pcg(H, f, { tol: 1e-9 });
      const rs = M.pcg(f, { tol: 1e-9, onIter: (it) => its.push(it) });
      expect(rs.stats.iterations).toBe(ts.stats.iterations);
      expect(rs.stats.residual).toBe(ts.stats.residual);
      expect(rs.stats.converged).toBe(true);
      same(rs.stats.history, ts.stats.history);
      expect(its).toEqual(ts.stats.history.map((_, i) => i + 1));
      same(rs.u, ts.u);

      // carried on from an answer near it
      const x0 = ts.u.map((v) => v * 0.97);
      same(M.pcg(f, { tol: 1e-9, x0 }).u, pcg(H, f, { tol: 1e-9, x0 }).u);
    } finally {
      M.drop();
    }
  });

  it("stays the same through a new fine level and new stiffnesses", () => {
    const B = bracket(11);
    const { nu, plan, nx, ny, nz, dims, bc, springs } = B;
    const fine = makeLevel(nx, ny, nz, dims, nu, Float64Array.from(B.dense), bc, [0, 0, 0], { cls: B.cls, mats: B.mats }, springs);
    let H = buildHierarchy(fine, plan.shifts, nu);
    const M = core.build({ nx, ny, nz, dims, nu, dense: Float64Array.from(B.dense), bc, classes: { cls: B.cls, mats: B.mats }, springs }, plan.shifts);
    try {
      const f = B.f.map((v, i) => (fine.free[i] ? v : 0));
      // contacts that part change the fine level's element matrices: here the two materials swap places
      const cls2 = B.cls.map((c) => (c ? 3 - c : 0));
      const fine2 = makeLevel(nx, ny, nz, dims, nu, Float64Array.from(B.dense), bc, [0, 0, 0], { cls: cls2, mats: B.mats }, springs);
      H = withFine(H, fine2, nu);
      M.withFine({ nx, ny, nz, dims, nu, dense: Float64Array.from(B.dense), bc, classes: { cls: cls2, mats: B.mats }, springs });
      same(M.info().omega, H.levels.map((l) => l.omega));
      same(M.pcg(f, { tol: 1e-8 }).u, pcg(H, f, { tol: 1e-8 }).u);
      // the material changes a little, as the topology optimiser changes it, with and without the coarse factor redone
      for (const refresh of [false, true]) {
        const d = B.dense.map((v) => (v > 0 ? v * (0.5 + B.rnd()) : 0));
        restiffen(H, Float64Array.from(d), refresh);
        M.restiffen(Float64Array.from(d), refresh);
        same(M.info().omega, H.levels.map((l) => l.omega));
        same(M.pcg(f, { tol: 1e-8 }).u, pcg(H, f, { tol: 1e-8 }).u);
      }
    } finally {
      M.drop();
    }
  });

  it("solves a model on one level (its coarse factor alone) the same", () => {
    const B = bracket(3);
    const { nu, nx, ny, nz, dims, bc, springs } = B;
    const fine = makeLevel(nx, ny, nz, dims, nu, Float64Array.from(B.dense), bc, [0, 0, 0], undefined, springs);
    const H = buildHierarchy(fine, [], nu);
    const M = core.build({ nx, ny, nz, dims, nu, dense: Float64Array.from(B.dense), bc, springs }, []);
    try {
      const f = B.f.map((v, i) => (fine.free[i] ? v : 0));
      const ts = pcg(H, f);
      const rs = M.pcg(f);
      expect(rs.stats.iterations).toBe(ts.stats.iterations);
      same(rs.u, ts.u);
    } finally {
      M.drop();
    }
  });
});
