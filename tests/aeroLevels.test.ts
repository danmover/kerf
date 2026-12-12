import { describe, expect, it } from "vitest";
import { buildGrid, sphereMesh, type V3 } from "../src/analysis/aero/geometry";
import { noRecords, type LbmCase } from "../src/analysis/aero/case";
import { CpuLbm, CpuLevels, CpuSparse } from "../src/analysis/aero/cpu";
import { blockCell, boxCells, buildSparse, levelBlocks, refine } from "../src/analysis/aero/levels";
import { COVERED, CX, CY, CZ, GHOST, Q, TYPE_MASK } from "../src/analysis/aero/lattice";
import { bulkKernel, deepKernel, handKernel, stepKernel } from "../src/analysis/aero/kernels";

/** A box of cells by hand: a sphere (radius r at c) or nothing, the free stream u, walls as the tunnel has them. */
function box(n: V3, opts: { sphere?: { c: V3; r: number }; u?: V3; tau0?: number; cs?: number; periodic?: [boolean, boolean, boolean] } = {}): LbmCase {
  const [nx, ny, nz] = n;
  const bodies = opts.sphere ? [{ ...sphereMesh(opts.sphere.c, opts.sphere.r, 24), part: 0 }] : [];
  const periodic = opts.periodic ?? [false, false, false];
  const g = bodies.length ? buildGrid({ nx, ny, nz, bodies, periodic }, 1) : { flags: buildGrid({ nx, ny, nz, bodies: [], periodic }, 1).flags, rec: noRecords(1) };
  return {
    nx,
    ny,
    nz,
    flags: g.flags,
    rec: g.rec,
    parts: [{ c: opts.sphere?.c ?? [0, 0, 0], w: [0, 0, 0], v: [0, 0, 0] }],
    u: opts.u ?? [0.05, 0, 0],
    tau0: opts.tau0 ?? 0.53,
    cs: opts.cs ?? 0.14,
    wallModel: true,
    spongeX: nx,
    spongeTau: 1,
    periodic,
    coarse: 2,
  };
}

/** every block of a level over a box, or those whose cells of the box lie in [lo, hi) */
function blocksOf(level: number, n: V3, lo: V3 = [0, 0, 0], hi: V3 = n): number[] {
  const s = 2 ** level;
  const out: number[] = [];
  for (let z = Math.floor((lo[2] * s) / 4); z < Math.ceil((hi[2] * s) / 4); z++)
    for (let y = Math.floor((lo[1] * s) / 4); y < Math.ceil((hi[1] * s) / 4); y++)
      for (let x = Math.floor((lo[0] * s) / 4); x < Math.ceil((hi[0] * s) / 4); x++) out.push(x, y, z);
  return out;
}

const velocity = (A: Float32Array, n: number): [number, number, number, number] => {
  let d = 0,
    jx = 0,
    jy = 0,
    jz = 0;
  for (let i = 0; i < Q; i++) {
    const v = A[n * Q + i];
    d += v;
    jx += CX[i] * v;
    jy += CY[i] * v;
    jz += CZ[i] * v;
  }
  return [jx / (1 + d), jy / (1 + d), jz / (1 + d), d];
};

describe("finer levels of cells near walls", () => {
  it("writes the GPU's kernels for them with every hole in the templates filled", () => {
    // (the WGSL itself is checked against the CPU on a GPU: WebGPU is not here)
    for (const half of [false, true]) {
      const kernels = [stepKernel(half), stepKernel(half, true), handKernel(half, "prolong"), handKernel(half, "restrict"), deepKernel(half), stepKernel(half, true, true), bulkKernel(half), bulkKernel(half, true)];
      for (const k of kernels) {
        expect(k).not.toMatch(/\$\{|undefined/);
        // A comment explains NaN propagation. Only generated WGSL code must be free of NaN literals.
        expect(k.replace(/\/\/[^\n]*/g, "")).not.toMatch(/NaN/);
        expect(k).toMatch(/fn main\(/);
      }
      // the finer level's step finds neighbours through its blocks and has no far field
      expect(kernels[1]).toMatch(/fn nbr\(/);
      expect(kernels[1]).not.toMatch(/farTab|farfield/);
    }
  });


  it("steps a level stored in blocks exactly as the box steps the same cells", () => {
    const n: V3 = [24, 20, 20];
    const c = box(n, { sphere: { c: [10.3, 9.7, 10.1], r: 4.2 } });
    const dense = new CpuLbm(c);
    // level 0 in blocks: the same cells, voxelised through the blocks
    const L = buildSparse(levelBlocks(0, n, blocksOf(0, n)), c, [{ ...sphereMesh([10.3, 9.7, 10.1], 4.2, 24), part: 0 }], undefined, 1);
    const sparse = new CpuSparse(L);
    expect(L.rec.count).toBe(c.rec.count);
    for (let s = 0; s < 3; s++) {
      dense.step(s > 0);
      sparse.step(s > 0);
    }
    // away from the edges (the box holds the free stream there, the blocks have no far field) every population agrees
    let checked = 0;
    for (let z = 5; z < n[2] - 5; z++)
      for (let y = 5; y < n[1] - 5; y++)
        for (let x = 5; x < n[0] - 5; x++) {
          const a = x + n[0] * (y + n[1] * z);
          const b = blockCell(L, x, y, z);
          for (let i = 0; i < Q; i++) expect(sparse.A[b * Q + i]).toBe(dense.A[a * Q + i]);
          checked++;
        }
    expect(checked).toBeGreaterThan(500);
  });

  it("passes a uniform stream through a finer level unchanged", () => {
    const n: V3 = [24, 16, 16];
    const c = box(n, { u: [0.06, 0.01, -0.02] });
    const L = buildSparse(levelBlocks(1, n, blocksOf(1, n, [6, 4, 4], [18, 12, 12])), c, [], undefined, 1);
    refine(boxCells(c), L, 1);
    const run = new CpuLevels(c, [L]);
    for (let s = 0; s < 30; s++) run.step();
    let worst = 0;
    for (const [A, flags] of [
      [run.box.A, c.flags],
      [run.fine[0].A, L.flags],
    ] as const)
      for (let k = 0; k < flags.length; k++) {
        const t = flags[k] & TYPE_MASK;
        if (t === COVERED || (flags === L.flags && t === GHOST && !L.ghosts.includes(k))) continue;
        const [ux, uy, uz, d] = velocity(A, k);
        worst = Math.max(worst, Math.abs(ux - 0.06), Math.abs(uy - 0.01), Math.abs(uz + 0.02), Math.abs(d));
      }
    expect(worst).toBeLessThan(2e-6);
    // the finer level's edge is ghosts; the box's cells from two in are covered, the outer layer of them overwritten
    expect(L.ghosts.length).toBeGreaterThan(0);
    expect(Array.from(c.flags).filter((f) => (f & TYPE_MASK) === COVERED).length).toBe(8 * 4 * 4);
    expect(L.fill.length).toBe(8 * 4 * 4 - 6 * 2 * 2);
  });

  it("lets a shear wave decay at its viscosity across the levels", () => {
    // u_x = U sin(2π z / nz) in a box that wraps round: it decays as exp(−ν k² t) at the molecular viscosity. Blending
    // the levels along straight lines decays it 1.2 % too far from step 100 to 300 and bends it 2.3 % at their edges
    const n: V3 = [16, 16, 32];
    const U = 0.02;
    const c = box(n, { u: [0, 0, 0], tau0: 0.8, cs: 0, periodic: [true, true, true] });
    const L = buildSparse(levelBlocks(1, n, blocksOf(1, n, [4, 4, 8], [12, 12, 24])), c, [], undefined, 1);
    refine(boxCells(c), L, 1);
    const run = new CpuLevels(c, [L]);
    // start every level on the wave, at equilibrium (the strain it lacks settles within a few steps)
    const k = (2 * Math.PI) / n[2];
    const set = (A: Float32Array, cell: number, z0: number) => {
      const ux = U * Math.sin(k * z0);
      for (let i = 0; i < Q; i++) {
        const cu = CX[i] * ux;
        A[cell * Q + i] = (i === 0 ? 1 / 3 : i < 7 ? 1 / 18 : 1 / 36) * (3 * cu + 4.5 * cu * cu - 1.5 * ux * ux);
      }
    };
    for (let z = 0; z < n[2]; z++) for (let y = 0; y < n[1]; y++) for (let x = 0; x < n[0]; x++) set(run.box.A, x + n[0] * (y + n[1] * z), z);
    const fine = run.fine[0];
    const fineZ = (cell: number) => (4 * L.blocks[3 * (cell >> 6) + 2] + ((cell & 63) >> 4) - 0.5) / 2;
    for (let cell = 0; cell < fine.N; cell++) set(fine.A, cell, fineZ(cell));
    run.box.B.set(run.box.A);
    fine.B.set(fine.A);
    // the wave's height in the box's stepped cells
    const height = () => {
      let s = 0,
        w = 0;
      for (let m = 0; m < c.flags.length; m++) {
        if ((c.flags[m] & TYPE_MASK) === COVERED) continue;
        const z = Math.floor(m / (n[0] * n[1]));
        s += velocity(run.box.A, m)[0] * Math.sin(k * z);
        w += Math.sin(k * z) ** 2;
      }
      return s / w;
    };
    const nu = (0.8 - 0.5) / 3;
    let h100 = 0;
    for (let s = 1; s <= 300; s++) {
      run.step();
      if (s === 100) h100 = height();
    }
    const h = height();
    // it decays at the viscosity (to 0.2 %) once started,
    expect(Math.abs(h / h100 / Math.exp(-nu * k * k * 200) - 1)).toBeLessThan(0.002);
    // keeps its shape on both levels and across their edge (to 0.5 % of its height) and its height (to 1 %)
    const exact = U * Math.exp(-nu * k * k * 300);
    let shape = 0,
      worst = 0;
    const check = (u: number, z: number) => {
      shape = Math.max(shape, Math.abs(u - h * Math.sin(k * z)));
      worst = Math.max(worst, Math.abs(u - exact * Math.sin(k * z)));
    };
    for (let m = 0; m < c.flags.length; m++) if ((c.flags[m] & TYPE_MASK) !== COVERED) check(velocity(run.box.A, m)[0], Math.floor(m / (n[0] * n[1])));
    for (let cell = 0; cell < fine.N; cell++) if ((L.flags[cell] & TYPE_MASK) === 0) check(velocity(fine.A, cell)[0], fineZ(cell));
    expect(shape).toBeLessThan(0.005 * h);
    expect(worst).toBeLessThan(0.01 * exact);
  }, 60_000);
});
