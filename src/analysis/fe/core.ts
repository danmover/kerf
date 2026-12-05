// The finite element core in Rust (crates/kerf-fe), loaded as WebAssembly from the same module as the geometry core
// (src/geom/kerf_geom.wasm): the multigrid hierarchy and the conjugate gradient solve of solver.ts, sum for sum, so
// the two give the same numbers to the last bit (tests/feCore.test.ts holds them to it). A model's grids are copied
// in once and kept under a handle; vectors go in and out through two buffers of its own.

import type { ElementMatrices } from "./element";
import type { SurfaceMesh } from "./shellMesh";
import type { NodeSprings, SolveStats } from "./solver";
import { instantiateThreaded, type ThreadStart } from "./threads";
import type { V3 } from "./voxel";

interface Exports {
  memory: WebAssembly.Memory;
  kerf_alloc(bytes: number): number;
  kerf_free(ptr: number, bytes: number): void;
  fe_new(head: number, dense: number, bc: number, cls: number, mats: number, sprNode: number, sprK: number, shifts: number, nShifts: number): number;
  fe_with_fine(h: number, head: number, dense: number, bc: number, cls: number, mats: number, sprNode: number, sprK: number): number;
  fe_restiffen(h: number, dense: number, refresh: number): number;
  fe_apply_k(h: number, x: number, y: number, masked: number): number;
  fe_precondition(h: number, r: number, out: number): number;
  fe_pcg_start(h: number, f: number, tol: number, maxIter: number, x0: number): number;
  fe_pcg_step(h: number, n: number): number;
  fe_pcg_state(h: number, out: number, u: number): number;
  fe_info(h: number, out: number): number;
  fe_drop(h: number): void;
  fe_threads(n: number): number;
  fe_stress(head: number, at: number): number;
  tet_new(head: number, points: number, tris: number, faces: number, normals: number): number;
  tet_info(h: number, out: number): number;
  tet_nodes(h: number, out: number): number;
  tet_faces(h: number, out: number): number;
  tet_elements(h: number, out: number): number;
  tet_hold(h: number, held: number): number;
  tet_apply(h: number, x: number, y: number): number;
  tet_start(h: number, b: number, x0: number, tol: number, max: number): number;
  tet_step(h: number, n: number): number;
  tet_state(h: number, out: number, u: number): number;
  tet_stress(h: number, u: number, out: number): number;
  tet_sample(h: number, u: number, ns: number, points: number, n: number, out: number): number;
  tet_turn(h: number, u: number): number;
  tet_after(h: number, head: number, u: number, from: number, points: number, vm: number, sf: number, size: number, near: number, samples: number, picks: number): number;
  tet_after_ns?(h: number, head: number, u: number, ns: number, from: number, points: number, vm: number, sf: number, size: number, near: number, samples: number, picks: number): number;
  tet_stress_rows(h: number, nodes: number, n: number, out: number): number;
  tet_energy_error(h: number, u: number, out: number): number;
  tet_sub(h: number, head: number): number;
  tet_disp_at(h: number, u: number, points: number, n: number, out: number): number;
  tet_drop(h: number): void;
  tet_modes_start?(h: number, rho: number, under: number, k: number, start: number, ns: number, tol: number, max: number): number;
  tet_buckle_start?(h: number, u: number, reversed: number, k: number, start: number, ns: number, tol: number, max: number, most: number): number;
  tet_eig_step?(h: number, n: number): number;
  tet_eig_state?(h: number, out: number, room: number): number;
  tet_eig_vector?(h: number, j: number, out: number): number;
  tet_eig_drop?(h: number): void;
  tet_eig_at?(h: number, points: number, n: number, out: number): number;
  tet_mass_along?(h: number, rho: number, mr: number, along: number): number;
  tet_imperfect?(h: number, shape: number, amp: number): number;
  tet_large_begin?(h: number, b: number, ctrl: number, dir: number, first: number, upto: number, far: number, tol: number): number;
  tet_large_step?(h: number, n: number): number;
  tet_large_state?(h: number, out: number, room: number, u: number): number;
  tet_large_drop?(h: number): void;
  // the cooling flow (crates/kerf-wasm/src/flow.rs; absent from a module built before it)
  flow_new?(head: number, kind: number): number;
  flow_wall_areas?(h: number, n: number, axes: number, faces: number, shares: number): number;
  flow_push?(h: number, head: number, axes: number, faces: number, weights: number, curve: number): number;
  flow_start?(h: number, speed: number, intensity: number, ratio: number, ambIntensity: number, ambRatio: number): number;
  flow_recycle?(h: number, axis: number, by: number): number;
  flow_recycle_heat?(h: number, axis: number, by: number, bulk: number): number;
  flow_turbulence_every?(h: number, n: number): number;
  flow_project?(h: number, tol: number): number;
  flow_iterate?(h: number, n: number, out: number): number;
  flow_len?(h: number, what: number): number;
  flow_get?(h: number, what: number, out: number): number;
  flow_put?(h: number, what: number, from: number): number;
  flow_heat?(h: number, head: number, kc: number, q: number, rad: number): number;
  flow_heat_solve?(h: number, rounds: number, tol: number, max: number, relax: number, out: number): number;
  flow_heat_balance?(h: number, out: number): number;
  flow_stage_times?(h: number, on: number, out: number): number;
  flow_drop?(h: number): void;
  tet_large_peak?(h: number, u: number, out: number): number;
  tet_mass_apply?(h: number, rho: number, x: number, y: number): number;
  tet_disp_many?(h: number, us: number, nu: number, points: number, n: number, out: number): number;
  tet_shrink?(h: number, head: number): number;
  tet_shrink_load?(h: number, out: number): number;
  tet_section?(h: number, u: number, head: number, out: number): number;
  tet_energy?(h: number, u: number): number;
  tet_scalar_grid?(h: number, v: number, head: number, out: number, outside: number): number;
  tet_warm?(h: number, temps: number, alpha: number, t0: number): number;
  tet_warm_load?(h: number, out: number): number;
  tet_moduli?(h: number, e: number): number;
  tet_heat_set?(h: number, head: number, faces: number, fixed: number): number;
  tet_heat_steady?(h: number, start: number, tol: number, max: number, temps: number, info: number): number;
  tet_heat_radiate?(h: number, patches: number, rays: number, out: number): number;
  tet_heat_balance?(h: number, temps: number, out: number): number;
  tet_heat_made?(h: number, q: number, qt: number): number;
  tet_current_sigma?(h: number, sigma: number): number;
  tet_current_add?(h: number, from: number, nf: number, to: number, nt: number): number;
  tet_current_solve?(h: number, i: number, tol: number, max: number, phi: number, info: number): number;
  tet_current_power?(h: number, phi: number, power: number, density: number): number;
  tet_warm_begin?(h: number, end: number, start: number, rtol: number, stops: number, n: number): number;
  tet_warm_step?(h: number, n: number, tol: number, max: number): number;
  tet_warm_state?(h: number, out: number, temps: number): number;
  tet_scalar_at?(h: number, v: number, points: number, n: number, out: number, outside: number, near: number): number;
  tet_heats_new?(handles: number, n: number, pairs: number, m: number): number;
  tet_heats_new_with?(handles: number, n: number, pairs: number, m: number, open: number, k: number): number;
  tet_heats_made?(h: number, q: number, qt: number): number;
  tet_heats_current_sigma?(h: number, sigma: number): number;
  tet_heats_current_add?(h: number, from: number, nf: number, to: number, nt: number): number;
  tet_heats_current_solve?(h: number, i: number, tol: number, max: number, phi: number, info: number): number;
  tet_heats_current_power?(h: number, phi: number, power: number, density: number): number;
  tet_heats_info(h: number, out: number): number;
  tet_heats_pairs(h: number, out: number, buried: number): number;
  tet_heats_set(h: number, amb: number, mats: number, faces: number, fixed: number): number;
  tet_heats_steady(h: number, start: number, tol: number, max: number, temps: number, info: number): number;
  tet_heats_radiate?(h: number, patches: number, rays: number, out: number): number;
  tet_heats_balance(h: number, temps: number, out: number): number;
  tet_heats_warm_begin(h: number, end: number, start: number, rtol: number, stops: number, n: number): number;
  tet_heats_warm_step(h: number, n: number, tol: number, max: number): number;
  tet_heats_warm_state(h: number, out: number, temps: number): number;
  tet_heats_drop(h: number): void;
  tet_join?(handles: number, n: number): number;
  tet_join_info(h: number, out: number): number;
  tet_join_pairs(h: number, out: number): number;
  tet_join_touched(h: number, out: number): number;
  tet_join_hold(h: number, held: number): number;
  tet_join_apply(h: number, x: number, y: number): number;
  tet_join_fold(h: number, b: number, out: number): number;
  tet_join_start(h: number, b: number, x0: number, tol: number, max: number): number;
  tet_join_step(h: number, n: number): number;
  tet_join_state(h: number, out: number, u: number): number;
  tet_join_drop(h: number): void;
  tet_join_buried?(h: number, out: number): number;
  tet_join_ties?(h: number, out: number): number;
  tet_join_levels?(h: number): number;
  tet_join_contacts?(h: number, pairs: number, n: number, adjust: number): number;
  tet_join_contact_info?(h: number, out: number): number;
  tet_join_contact_read?(h: number, u: number, b: number, out: number): number;
  tet_join_contact_update?(h: number, read: number, gap: number, pull: number, stiff: number, out: number): number;
  tet_join_contact_states?(h: number, states: number, friction: number): number;
  tet_join_contact_set?(h: number, states: number, friction: number): number;
  tet_join_contact_scale?(h: number, k: number): number;
  tet_join_contact_loose?(h: number, held: number, out: number): number;
  tet_join_contact_fix?(h: number, list: number, n: number): number;
  tet_join_walls?(h: number, shell: number, pos: number, spots: number, nspots: number, held: number, vals: number, f: number, ne: number, eidx: number, evals: number): number;
  tet_join_wall_info?(h: number, out: number): number;
  tet_join_wall_rests?(h: number, out: number): number;
  tet_join_wall_moves?(h: number, u: number, out: number): number;
  tet_join_unwalls?(h: number): number;
  tet_join_probe?(h: number, pts: number, ways: number, n: number, out: number): number;
  tet_join_modes_start?(h: number, rho: number, under: number, k: number, start: number, ns: number, tol: number, max: number): number;
  tet_join_buckle_start?(h: number, u: number, reversed: number, k: number, start: number, ns: number, tol: number, max: number, most: number): number;
  tet_join_eig_step?(h: number, n: number): number;
  tet_join_eig_state?(h: number, out: number, room: number): number;
  tet_join_eig_vector?(h: number, j: number, out: number): number;
  tet_join_eig_drop?(h: number): void;
  tet_join_mass_along?(h: number, rho: number, mr: number, along: number): number;
  tet_join_mass_apply?(h: number, rho: number, x: number, y: number): number;
  shell_new(head: number, pos: number, tris: number, dirs: number, secs: number, links: number): number;
  shell_new_bars?(head: number, pos: number, tris: number, dirs: number, secs: number, links: number, bars: number, kb: number): number;
  shell_info(h: number, out: number): number;
  shell_diag(h: number, out: number): number;
  shell_hold(h: number, fixed: number, n: number, idx: number, val: number): number;
  shell_held_load(h: number, vals: number, out: number): number;
  shell_solve(h: number, x: number): number;
  shell_internal(h: number, u: number, out: number): number;
  shell_strains(h: number, u: number, out: number): number;
  shell_frames(h: number, out: number): number;
  shell_buckling(h: number, n: number): number;
  shell_buckling_mul(h: number, x: number, y: number): number;
  shell_stands?(h: number, lambda: number): number;
  shell_drop(h: number): void;
  shell_imperfect?(h: number, shape: number, amp: number): number;
  shell_large_begin?(h: number, b: number, ctrl: number, dir: number, first: number, upto: number, far: number, tol: number): number;
  shell_large_step?(h: number, n: number): number;
  shell_large_state?(h: number, out: number, room: number, u: number): number;
  shell_large_strains?(h: number, u: number, out: number): number;
  shell_large_drop?(h: number): void;
  remesh_new?(head: number, pos: number, tris: number, patch: number): number;
  remesh_info?(h: number, out: number): number;
  remesh_take?(h: number, pos: number, tris: number, patch: number): number;
}

/** A fine level as makeLevel takes it. */
export interface FineInput {
  nx: number;
  ny: number;
  nz: number;
  dims: [number, number, number];
  nu: number;
  dense: Float64Array;
  bc: Uint8Array;
  classes?: { cls: Uint8Array; mats: ElementMatrices[] };
  springs?: NodeSprings | null;
  smooth?: number;
}

export interface FeInfo {
  levels: number;
  dofs: number;
  coarseUnknowns: number;
  coarseBand: number;
  /** each level's Jacobi damping (the coarsest's is never used) */
  omega: number[];
  /** each level's free dofs */
  free: number[];
}

export type Numbers = Float64Array | Float32Array | Uint8Array | Int16Array | Uint32Array | Int32Array;

/** What stress recovery takes (the strength study's stress loop), a number a cell unless said. */
export interface StressInput {
  /** cells along x, y and z */
  n: [number, number, number];
  /** displacements, 3 a node */
  u: Float64Array;
  active: Uint8Array;
  /** the element class: mats[cls] */
  cls: Uint8Array;
  owner: Int16Array;
  fill: Float32Array;
  kfac: Float32Array;
  kPrint: Float32Array;
  sPrint: Float32Array;
  /** thermal strain α·ΔT, where there are temperatures */
  eth: Float64Array | null;
  /** 1 where a cell's strain is left out (a contact cell sliding or apart), where there are contacts */
  loose: Uint8Array | null;
  /** the isotropic element, then the classes' */
  mats: ElementMatrices[];
  /** each part's material, and each material's Young's modulus */
  partMat: Int16Array;
  E: Float64Array;
  /** stresses set on cells, 7 each (the cell, then Voigt), by cell, added in this order */
  adds: Float64Array;
  /** room for the active cells' stresses (0: not wanted) */
  cells: number;
  /** Σ fill·E at each node wanted */
  moduli: boolean;
  /** Σ fill without the loose cells wanted */
  strainWeights: boolean;
}

/** Stress recovery's sums at the nodes (6 a node for s and e, else 1), and the active cells' stresses. */
export interface StressOutput {
  s: Float64Array;
  e: Float64Array;
  w: Float64Array;
  strength: Float64Array;
  we: Float64Array | null;
  ee: Float64Array | null;
  matW: Float32Array;
  mat: Int16Array;
  part: Int16Array;
  cellList: Int32Array | null;
  cellStress: Float64Array | null;
  /** Gives back the module's memory the numbers above lie in, where they were left there (see FeCore.stress). */
  release(): void;
}

/**
 * For a worker: the core's module compiled from Kerf's own file (src/geom/kerf_geom.wasm), or null where it cannot
 * load, and the TypeScript solves as it did before there was a core.
 */
export function compileCore(url: string): Promise<WebAssembly.Module | null> {
  return fetch(url)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${r.status}`))))
    .then((b) => WebAssembly.compile(b))
    .catch(() => null);
}

/** A core of its own for one job, so its memory goes when the job ends; null where the module did not load. */
export function coreFor(mod: WebAssembly.Module | null): FeCore | null {
  try {
    return mod && FeCore.of(mod);
  } catch {
    return null;
  }
}

export class FeCore {
  /** how many threads the solve runs on, the caller's included */
  threads = 1;

  private constructor(readonly x: Exports) {}

  /** Compiles the module. Synchronous: call it in a worker (or Node), not on the page. */
  static load(bytes: BufferSource): FeCore {
    return FeCore.of(new WebAssembly.Module(bytes));
  }

  /** A core of its own from a compiled module: its memory goes when it does. */
  static of(mod: WebAssembly.Module): FeCore {
    return new FeCore(new WebAssembly.Instance(mod, {}).exports as unknown as Exports);
  }

  /**
   * A core of its own from the module built with threads (threads.ts), solving on `threads` threads (the caller's
   * included), each started by `start` in a helper already running. Null where shared memory cannot be had; with
   * fewer threads where some did not start. close() ends them, then calls `ended` (once).
   */
  static threaded(mod: WebAssembly.Module, wanted: { initial: number; maximum: number }, threads: number, start: (t: ThreadStart) => boolean, opts: { log?: (s: string) => void; ended?: () => void } = {}): FeCore | null {
    const inst = instantiateThreaded(mod, wanted, start, opts.log);
    if (!inst) return null;
    const c = new FeCore(inst.exports as unknown as Exports);
    c.ended = opts.ended;
    c.threads = c.x.fe_threads(threads);
    return c;
  }

  private ended?: () => void;

  /** Ends the core's threads: their helpers are free again (or can be ended) once this returns. */
  close() {
    if (this.threads > 1) this.threads = this.x.fe_threads(1);
    const ended = this.ended;
    this.ended = undefined;
    ended?.();
  }

  /** Copies `a` into the module; returns where (0 for null), to be given back with free(). */
  put(a: Numbers | null): number {
    if (!a || !a.byteLength) return a ? this.x.kerf_alloc(8) : 0;
    const ptr = this.x.kerf_alloc(a.byteLength);
    new Uint8Array(this.x.memory.buffer, ptr, a.byteLength).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    return ptr;
  }

  free(ptr: number, a: Numbers | null) {
    if (ptr) this.x.kerf_free(ptr, Math.max(8, a?.byteLength ?? 8));
  }

  /** The fine level's arguments, copied in, and a way to give them back. */
  private fineArgs(f: FineInput): { args: number[]; done: () => void } {
    const nMats = f.classes ? f.classes.mats.length : 0;
    const head = Float64Array.of(f.nx, f.ny, f.nz, f.dims[0], f.dims[1], f.dims[2], f.nu, nMats, f.springs?.node.length ?? 0, f.smooth ?? 2);
    const mats = f.classes ? new Float64Array(600 * Math.max(1, nMats)) : null;
    if (f.classes)
      f.classes.mats.forEach((m, c) => {
        mats!.set(m.K, 600 * c);
        mats!.set(m.diag, 600 * c + 576);
      });
    const sprNode = f.springs?.node.length ? Uint32Array.from(f.springs.node) : null;
    const sprK = f.springs?.node.length ? f.springs.k : null;
    const parts: [Numbers | null, number][] = [head, f.dense, f.bc, f.classes ? f.classes.cls : null, mats, sprNode, sprK].map((a) => [a, this.put(a)]);
    return { args: parts.map((p) => p[1]), done: () => parts.forEach(([a, p]) => this.free(p, a)) };
  }

  /** A model's hierarchy: the fine level and a coarser one for each merge in `shifts` (coarseningPlan). */
  build(fine: FineInput, shifts: [number, number, number][]): FeModel {
    const { args, done } = this.fineArgs(fine);
    const sh = Uint32Array.from(shifts.flat());
    const shp = this.put(sh);
    try {
      const h = this.x.fe_new(args[0], args[1], args[2], args[3], args[4], args[5], args[6], shp, shifts.length);
      try {
        return new FeModel(this, h, 3 * (fine.nx + 1) * (fine.ny + 1) * (fine.nz + 1));
      } catch (e) {
        this.x.fe_drop(h);
        throw e;
      }
    } finally {
      this.free(shp, sh);
      done();
    }
  }

  /**
   * Stress recovery (structural.ts's stress loop), sum for sum, on the core's threads. Where the module's memory is
   * shared (the core with threads), the answers stay in it and are read there, not copied out (a few hundred
   * megabytes on a big model, a tenth of a second): it stays put when it grows, and release() gives them back once
   * they are no longer read. Elsewhere they are copied out, as growing would leave them behind.
   */
  stress(i: StressInput): StressOutput {
    const x = this.x;
    const nn = (i.n[0] + 1) * (i.n[1] + 1) * (i.n[2] + 1);
    const mats = new Float64Array(1188 * i.mats.length);
    i.mats.forEach((m, k) => {
      m.strainGauss.forEach((T, g) => mats.set(T, 1188 * k + 144 * g));
      mats.set(m.D, 1188 * k + 1152);
    });
    const flags = (i.eth ? 1 : 0) | (i.loose ? 2 : 0) | (i.cells ? 4 : 0) | (i.moduli ? 8 : 0) | (i.strainWeights ? 16 : 0);
    const head = Float64Array.of(i.n[0], i.n[1], i.n[2], i.mats.length, i.E.length, i.partMat.length, i.adds.length / 7, flags, i.cells);
    const ins: (Numbers | null)[] = [i.u, i.active, i.cls, i.owner, i.fill, i.kfac, i.kPrint, i.sPrint, i.eth, i.loose, mats, i.mats[0].extrap, i.partMat, i.E, i.adds];
    // the outs' sizes in bytes (0: left out)
    const outs = [48 * nn, 48 * nn, 8 * nn, 8 * nn, i.strainWeights ? 8 * nn : 0, i.moduli ? 8 * nn : 0, 4 * nn, 2 * nn, 2 * nn, 4 * i.cells, 48 * i.cells];
    const inAt = ins.map((a) => this.put(a));
    const outAt = outs.map((b) => (b ? x.kerf_alloc(b) : 0));
    const headAt = this.put(head);
    const at = new Uint32Array([...inAt, ...outAt]);
    const atAt = this.put(at);
    let kept = false;
    try {
      if (!x.fe_stress(headAt, atAt)) throw new Error("the finite element core did not recover the stresses");
      const buf = x.memory.buffer;
      kept = typeof SharedArrayBuffer === "function" && buf instanceof SharedArrayBuffer;
      const own = <A extends Numbers>(a: A): A => (kept ? a : (a.slice() as A));
      const f64 = (k: number, n: number) => (outAt[k] ? own(new Float64Array(buf, outAt[k], n)) : null);
      let given = !kept;
      return {
        s: f64(0, 6 * nn)!,
        e: f64(1, 6 * nn)!,
        w: f64(2, nn)!,
        strength: f64(3, nn)!,
        we: f64(4, nn),
        ee: f64(5, nn),
        matW: own(new Float32Array(buf, outAt[6], nn)),
        mat: own(new Int16Array(buf, outAt[7], nn)),
        part: own(new Int16Array(buf, outAt[8], nn)),
        cellList: outAt[9] ? own(new Int32Array(buf, outAt[9], i.cells)) : null,
        cellStress: f64(10, 6 * i.cells),
        release: () => {
          if (given) return;
          given = true;
          outs.forEach((b, k) => outAt[k] && x.kerf_free(outAt[k], b));
        },
      };
    } finally {
      ins.forEach((a, k) => this.free(inAt[k], a));
      if (!kept) outs.forEach((b, k) => outAt[k] && x.kerf_free(outAt[k], b));
      this.free(headAt, head);
      this.free(atAt, at);
    }
  }

  /**
   * A part meshed in quadratic tetrahedra on its own surface (crates/kerf-fe tet): its points and triangles, each
   * triangle's face of the solid (or null: faces found where neighbouring triangles meet at more than `angle`
   * degrees), the lattice's spacing h (mm) and the material. Null where the part has no inside at that spacing.
   */
  tet(points: Float64Array, tris: Uint32Array, faces: Uint32Array | null, angle: number, h: number, E: number, nu: number, normals: Float64Array | null = null): TetModel | null {
    const nr = normals && normals.length === points.length ? normals : null;
    const head = Float64Array.of(points.length / 3, tris.length / 3, faces ? 1 : 0, angle, h, E, nu, nr ? 1 : 0);
    const ins: (Numbers | null)[] = [head, points, tris, faces, nr];
    const at = ins.map((a) => this.put(a));
    try {
      const handle = this.x.tet_new(at[0], at[1], at[2], at[3], at[4]);
      return handle < 0 ? null : new TetModel(this, handle);
    } finally {
      ins.forEach((a, k) => this.free(at[k], a));
    }
  }

  /**
   * Parts meshed apart (tet) as one mesh for heat (crates/kerf-fe tet::heat_parts): heat passes where they touch as
   * through one piece (the finer part's temperatures there following the other's, as join() glues movements), or for
   * the pairs given (the parts by their places among these) through a contact conductance hc, W/(mm²·K). The parts may
   * be given back once it is made, but their meshes read its answers part by part. Null where the core does not have it.
   * With `open` (for currents through them: TetHeats.currentSigma …), current passes between parts that touch as
   * through one piece except between the pairs it lists (a thermal pad or paste between them), and none there.
   */
  heats(parts: TetModel[], pairs: { a: number; b: number; hc: number }[], open?: { a: number; b: number }[]): TetHeats | null {
    if (!this.x.tet_heats_new) return null;
    if (open && !this.x.tet_heats_new_with) return null;
    const hs = Uint32Array.from(parts.map((m) => m.handle));
    const pr = Float64Array.from(pairs.flatMap((p) => [p.a, p.b, p.hc]));
    const op = Float64Array.from((open ?? []).flatMap((p) => [p.a, p.b]));
    const [ah, ap, ao] = [this.put(hs), this.put(pr), this.put(op)];
    try {
      const handle = open ? this.x.tet_heats_new_with!(ah, hs.length, ap, pairs.length, ao, open.length) : this.x.tet_heats_new(ah, hs.length, ap, pairs.length);
      return handle < 0 ? null : new TetHeats(this, handle, parts);
    } finally {
      this.free(ah, hs);
      this.free(ap, pr);
      this.free(ao, op);
    }
  }

  /** Whether the core can solve heat through parts that touch (heats). */
  get heatsParts(): boolean {
    return !!this.x.tet_heats_new;
  }

  /** Whether the core can solve parts glued together (join). */
  get joins(): boolean {
    return !!this.x.tet_join;
  }

  /**
   * Parts meshed apart (tet) solved as one, glued where they touch (crates/kerf-fe tet::joined): each part's nodes
   * within a share of its lattice spacing of the faces of a part of coarser lattice, facing them, follow them, faces
   * covered all over by mortar ties. The parts' models must outlive it. Null where the core does not have it.
   */
  join(parts: TetModel[]): JoinedTets | null {
    if (!this.x.tet_join) return null;
    const hs = Uint32Array.from(parts.map((m) => m.handle));
    const at = this.put(hs);
    try {
      const handle = this.x.tet_join(at, hs.length);
      return handle < 0 ? null : new JoinedTets(this, handle, parts);
    } finally {
      this.free(at, hs);
    }
  }

  /**
   * A study's thin walls as shells (crates/kerf-fe shell): its nodes (3 numbers each), triangles (corners
   * counter-clockwise seen from the face the sections are given about), each triangle's corners' surface normals (9
   * numbers a triangle, or null: each triangle's own), each triangle's section (SHELL_SECTION numbers: A, B and D
   * row-major about that face, where the middle of the wall lies from it along the normal, and G·t), and pairs of
   * nodes the study joins. Null where the core does not have shells.
   */
  shells(pos: Float64Array, tris: Uint32Array, dirs: Float64Array | null, secs: Float64Array, links: Uint32Array, bars?: ShellBars): ShellCore | null {
    if (!this.x.shell_new) return null;
    const nb = bars ? bars.nodes.length / 2 : 0;
    if (nb && !this.x.shell_new_bars) return null;
    const head = nb ? Float64Array.of(pos.length / 3, tris.length / 3, dirs ? 1 : 0, links.length / 2, nb) : Float64Array.of(pos.length / 3, tris.length / 3, dirs ? 1 : 0, links.length / 2);
    const ins: (Numbers | null)[] = [head, pos, tris, dirs, secs, links.length ? links : null];
    if (nb && bars) ins.push(bars.nodes, bars.k);
    const at = ins.map((a) => this.put(a));
    try {
      const handle = nb ? this.x.shell_new_bars!(at[0], at[1], at[2], at[3], at[4], at[5], at[6], at[7]) : this.x.shell_new(at[0], at[1], at[2], at[3], at[4], at[5]);
      return handle < 0 ? null : new ShellCore(this, handle, pos.length / 3, tris.length / 3);
    } finally {
      ins.forEach((a, k) => this.free(at[k], a));
    }
  }

  /**
   * An even triangle mesh over a wall's surface, its edges near the size wanted there: shellMesh.ts sizeField(src,
   * h, hMin, grade) then remesh(src, field, iterations), the same mesh to the bit. Null where the core does not have it.
   */
  remesh(src: SurfaceMesh, h: number, hMin: number, grade = 0.35, iterations = 6): SurfaceMesh | null {
    const x = this.x;
    if (!x.remesh_new || !x.remesh_info || !x.remesh_take) return null;
    const head = Float64Array.of(src.P.length / 3, src.T.length / 3, h, hMin, grade, iterations);
    const ins: Numbers[] = [head, src.P, src.T, src.patch];
    const at = ins.map((a) => this.put(a));
    let handle = -1;
    try {
      handle = x.remesh_new(at[0], at[1], at[2], at[3]);
    } finally {
      ins.forEach((a, k) => this.free(at[k], a));
    }
    if (handle < 0) return null;
    const info = new Float64Array(2);
    const ip = this.put(info);
    x.remesh_info(handle, ip);
    info.set(new Float64Array(x.memory.buffer, ip, 2));
    this.free(ip, info);
    const out = { P: new Float64Array(3 * info[0]), T: new Int32Array(3 * info[1]), patch: new Int32Array(info[1]) };
    const outs: Numbers[] = [out.P, out.T, out.patch];
    const op = outs.map((a) => this.put(a));
    try {
      if (!x.remesh_take(handle, op[0], op[1], op[2])) return null;
      outs.forEach((a, k) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(new Uint8Array(x.memory.buffer, op[k], a.byteLength)));
    } finally {
      outs.forEach((a, k) => this.free(op[k], a));
    }
    return out;
  }

  /** (for FeModel) */
  withFine(h: number, fine: FineInput) {
    const { args, done } = this.fineArgs(fine);
    try {
      if (!this.x.fe_with_fine(h, args[0], args[1], args[2], args[3], args[4], args[5], args[6])) throw new Error("no such model in the finite element core");
    } finally {
      done();
    }
  }
}

export class FeModel {
  /** two vectors of the fine level's size in the module, for what goes in and comes out */
  private a: number;
  private b: number;
  private dropped = false;

  constructor(
    private core: FeCore,
    readonly handle: number,
    readonly dofs: number,
  ) {
    this.a = core.x.kerf_alloc(8 * dofs);
    this.b = core.x.kerf_alloc(8 * dofs);
  }

  /** how many threads its core solves on, the caller's included */
  get threads(): number {
    return this.core.threads;
  }

  /** false once given back (drop) */
  get alive(): boolean {
    return !this.dropped;
  }

  private vec(ptr: number): Float64Array {
    return new Float64Array(this.core.x.memory.buffer, ptr, this.dofs);
  }

  /** (a call into the core, which answers 1 when it has the model) */
  private ok(done: number) {
    if (!done) throw new Error("the finite element core no longer holds this model");
  }

  private live() {
    if (this.dropped) throw new Error("this finite element model was given back");
  }

  /** y = K x on the fine level (zeroed on held dofs unless masked is false). */
  applyK(x: Float64Array, y: Float64Array, masked = true) {
    this.live();
    this.vec(this.a).set(x);
    this.ok(this.core.x.fe_apply_k(this.handle, this.a, this.b, masked ? 1 : 0));
    y.set(this.vec(this.b));
  }

  /** out ≈ K⁻¹ r by one V-cycle. */
  precondition(r: Float64Array, out: Float64Array) {
    this.live();
    this.vec(this.a).set(r);
    this.ok(this.core.x.fe_precondition(this.handle, this.a, this.b));
    out.set(this.vec(this.b));
  }

  /** A new fine level over the same cells, supports and springs (withFine). */
  withFine(fine: FineInput) {
    this.live();
    this.core.withFine(this.handle, fine);
  }

  /** New element stiffnesses on the same cells (restiffen). */
  restiffen(dense: Float64Array, refresh = false) {
    this.live();
    const p = this.core.put(dense);
    try {
      this.ok(this.core.x.fe_restiffen(this.handle, p, refresh ? 1 : 0));
    } finally {
      this.core.free(p, dense);
    }
  }

  /** Preconditioned conjugate gradients on the fine level (pcg). f must be zero on dofs that are not free. */
  pcg(f: Float64Array, opts: { tol?: number; maxIter?: number; onIter?: (it: number, rel: number) => void; x0?: Float64Array } = {}): { u: Float64Array; stats: SolveStats } {
    this.live();
    const x = this.core.x;
    this.vec(this.a).set(f);
    if (opts.x0) this.vec(this.b).set(opts.x0);
    this.ok(x.fe_pcg_start(this.handle, this.a, opts.tol ?? 1e-6, opts.maxIter ?? 400, opts.x0 ? this.b : 0));
    const st = x.kerf_alloc(32);
    const history: number[] = [];
    try {
      const state = () => {
        x.fe_pcg_state(this.handle, st, 0);
        const o = new Float64Array(x.memory.buffer, st, 4);
        return { it: o[0], rel: o[1], converged: o[2] === 1 };
      };
      let seen = 0;
      // an iteration at a time, each reported as the TypeScript solve reports it
      while (x.fe_pcg_step(this.handle, 1)) {
        const s = state();
        if (s.it > seen) {
          seen = s.it;
          history.push(s.rel);
          opts.onIter?.(s.it, s.rel);
        }
      }
      const s = state();
      if (s.it > seen) {
        history.push(s.rel);
        opts.onIter?.(s.it, s.rel);
      }
      x.fe_pcg_state(this.handle, st, this.a);
      const u = this.vec(this.a).slice();
      return { u, stats: { iterations: s.it, residual: s.rel, converged: s.converged, history } };
    } finally {
      x.kerf_free(st, 32);
    }
  }

  info(): FeInfo {
    this.live();
    const x = this.core.x;
    const p = x.kerf_alloc(8 * 24);
    try {
      this.ok(x.fe_info(this.handle, p));
      const o = new Float64Array(x.memory.buffer, p, 24);
      const n = o[0];
      return { levels: n, dofs: o[1], coarseUnknowns: o[2], coarseBand: o[3], omega: Array.from({ length: n }, (_, i) => o[4 + 2 * i]), free: Array.from({ length: n }, (_, i) => o[5 + 2 * i]) };
    } finally {
      x.kerf_free(p, 8 * 24);
    }
  }

  drop() {
    if (this.dropped) return;
    this.dropped = true;
    try {
      this.core.x.fe_drop(this.handle);
      this.core.x.kerf_free(this.a, 8 * this.dofs);
      this.core.x.kerf_free(this.b, 8 * this.dofs);
    } catch {
      // (a core that stopped on an error holds nothing worth giving back)
    }
  }
}

/** What a tetrahedral mesh is (TetModel.info). */
export interface TetInfo {
  nodes: number;
  corners: number;
  elements: number;
  faces: number;
  h: number;
  /** the smallest dihedral angle of any element, degrees */
  smallest: number;
  /** the surface's edges not shared by exactly two triangles (0: closed) */
  openEdges: number;
  surfaceVolume: number;
  volume: number;
  /** corners of the part kept sharp, and missed (the move would flatten an element) */
  sharpCorners: number;
  missedCorners: number;
  /** nodes moved onto the part's edges, and boundary edges still across one */
  edgeNodes: number;
  across: number;
  /** the slabs the elements run in on the threads, and the preconditioner's levels */
  slabs: number;
  levels: number;
}

/**
 * Conductors carrying currents through a heat study's mesh (TetModel, or TetHeats for parts that touch): each element's
 * conductivity (currentSigma), each current between two sets of nodes (currentAdd), its potential with 1 V across it
 * and the conductance between its ends (currentSolve, each from the last one found), the heat a potential makes in
 * each element and how dense its current runs there (currentPower); and the heat made in each element set to
 * q + qt·T (heatMade: a current's heat, which moves with its conductor's resistance as it warms).
 */
export interface Conductors {
  readonly canCurrent: boolean;
  /** S/mm an element (0 where it does not conduct) */
  currentSigma(sigma: Float64Array): void;
  /** its number, or null where no conductor joins the two sets of nodes */
  currentAdd(from: Uint32Array, to: Uint32Array): number | null;
  currentSolve(i: number, tol: number, max: number): { phi: Float64Array; conductance: number; iterations: number; converged: boolean };
  /** W and A/mm² an element */
  currentPower(phi: Float64Array): { power: Float64Array; density: Float64Array };
  /** W/mm³ and W/(mm³·K) an element (qt null: none) */
  heatMade(q: Float64Array, qt: Float64Array | null): void;
}

/** Radiation between faces that see one another (TetModel.heatRadiate): its patches, the rays traced, and the share of the radiating faces' view that falls on other faces. */
export interface Radiating {
  patches: number;
  rays: number;
  shared: number;
}

/** How many of the nodes moving within a few parts in 10⁹ of the most TetModel.after names (MOVED_FIRST in kerf_fe::tet::after). */
const MOVED_FIRST = 64;

/** What follows a tetrahedral solve, per node and at the points asked for (TetModel.after). */
export interface TetAfter {
  /** von Mises stress and safety factor per node */
  vm: Float32Array;
  sf: Float32Array;
  /** the strain tensor's size per node (Frobenius: no principal strain is larger) */
  size: Float64Array;
  /** per node, 1 within r of a node given */
  near: Uint8Array;
  /** 10 numbers a point: 1 where it was found, the movement (3) and the stress (6) */
  samples: Float64Array;
  /** the nodes of the largest strain size, stress and least safety factor, and of the last two not near (-1: none) */
  big: number;
  top: number;
  least: number;
  topAway: number;
  leastAway: number;
  /** how many nodes move within a few parts in 10⁹ of the most, and the first of them (all where there are few) */
  moved: number;
  movedFirst: number[];
}

/**
 * A part in quadratic tetrahedra held by the core in Rust (tet_* in crates/kerf-wasm): its nodes (the corners first,
 * then the middles of the edges) and boundary faces, the unknowns it holds, its solve stepped an iteration at a
 * time, and its stresses and samples. Vectors are 3 numbers a node unless said.
 */
/** An eigen search's settings: the shapes to start from (the rest random), its tolerance and steps, and each step's report. */
export interface EigenOpts {
  start?: Float64Array[];
  tol?: number;
  maxIter?: number;
  onIter?: (it: number, res: number) => void;
  /** points (3 numbers each) to read the shapes at too, located once for all of them */
  at?: Float64Array;
}

/** An eigen search's answer: the values θ of the pairs wanted (lowest first), their shapes (3 a node), and how it went. */
export interface EigenSolve {
  theta: number[];
  shapes: Float64Array[];
  iterations: number;
  residual: number;
  converged: boolean;
  /** the shapes at the points asked for (3 numbers a point; NaN far from the mesh) */
  at?: Float64Array[];
}

/** One settled point of a large-deflection path (TetModel.largePath). */
export interface LargePoint {
  /** the load factor */
  lam: number;
  /** how far the control node has moved along its way, mm */
  along: number;
  /** the control node's whole movement, mm */
  moved: V3;
  /** the largest von Mises stress anywhere, MPa, and where (as the part is drawn) */
  peak: number;
  peakAt: V3;
}

/**
 * How a large-deflection path ended: at the load factor it was to reach; past a collapse (the load it carries fell from
 * its largest); with the control node moved as far as it was to; its steps would not settle however small; or cut short
 * at the Newton iterations it was given.
 */
export type LargeEnd = "reached" | "collapsed" | "far" | "stuck" | "cut";

/** A large-deflection path: how it ended, its settled points from nothing loaded up, its last settled movements (3 a node), and its cost. */
export interface LargePath {
  end: LargeEnd;
  points: LargePoint[];
  u: Float64Array;
  steps: number;
  rejected: number;
  newtons: number;
  cgs: number;
  /** how often its preconditioner was drawn again on the part as bent */
  redrawn: number;
  ms: number;
}

/** tet_large_state's numbers before its points, and for each point */
const LARGE_HEAD = 8;
const LARGE_POINT = 11;
const LARGE_ENDS: LargeEnd[] = ["cut", "reached", "collapsed", "far", "stuck"];

/** A joined eigen search's options: as EigenOpts, but the points each part's shapes are read at, part by part (null: none). */
export type JoinedEigenOpts = Omit<EigenOpts, "at"> & { at?: (Float64Array | null)[] };

/** A joined eigen search's answer: as EigenSolve, each part's shapes at its points (one array a shape) for atParts. */
export type JoinedEigenSolve = Omit<EigenSolve, "at"> & { atParts?: Float64Array[][] };

/** Shapes one after another in one array, for the core (null for none). */
function shapesIn(start: Float64Array[] | undefined, n: number): Float64Array | null {
  if (!start?.length) return null;
  const all = new Float64Array(start.length * n);
  start.forEach((v, j) => all.set(v.subarray(0, n), j * n));
  return all;
}

let tetsLive = 0;
/** How many tetrahedral models are not given back yet (for the tests: none once a run has ended). */
export const tetModelsLive = () => tetsLive;

export class TetModel implements Conductors {
  private dropped = false;
  readonly info: TetInfo;

  constructor(
    private core: FeCore,
    readonly handle: number,
  ) {
    tetsLive++;
    const x = core.x;
    const p = x.kerf_alloc(8 * 16);
    try {
      x.tet_info(handle, p);
      const o = new Float64Array(x.memory.buffer, p, 16);
      this.info = {
        nodes: o[0],
        corners: o[1],
        elements: o[2],
        faces: o[3],
        h: o[4],
        smallest: o[5],
        openEdges: o[6],
        surfaceVolume: o[7],
        volume: o[8],
        sharpCorners: o[9],
        missedCorners: o[10],
        edgeNodes: o[11],
        across: o[12],
        slabs: o[13],
        levels: o[14],
      };
    } finally {
      x.kerf_free(p, 8 * 16);
    }
  }

  get threads(): number {
    return this.core.threads;
  }

  private live() {
    if (this.dropped) throw new Error("this tetrahedral model was given back");
  }

  /** Calls f with room for `n` numbers of a kind in the module, then copies them out. */
  private out<A extends Float64Array | Uint32Array>(make: (buf: ArrayBufferLike, at: number, n: number) => A, bytes: number, n: number, f: (at: number) => number): A {
    this.live();
    const x = this.core.x;
    const at = x.kerf_alloc(bytes * n);
    try {
      if (!f(at)) throw new Error("the finite element core no longer holds this model");
      return make(x.memory.buffer, at, n).slice() as A;
    } finally {
      x.kerf_free(at, bytes * n);
    }
  }

  private f64(n: number, f: (at: number) => number): Float64Array {
    return this.out((b, a, k) => new Float64Array(b, a, k), 8, n, f);
  }

  /** node positions, 3 a node */
  nodes(): Float64Array {
    return this.f64(3 * this.info.nodes, (at) => this.core.x.tet_nodes(this.handle, at));
  }

  /** boundary faces, 8 numbers each: six nodes (corners facing out, then the middles of ab, bc, ca), the part's face, the input triangle */
  faces(): Uint32Array {
    return this.out((b, a, k) => new Uint32Array(b, a, k), 4, 8 * this.info.faces, (at) => this.core.x.tet_faces(this.handle, at));
  }

  /** elements, 10 nodes each */
  elements(): Uint32Array {
    return this.out((b, a, k) => new Uint32Array(b, a, k), 4, 10 * this.info.elements, (at) => this.core.x.tet_elements(this.handle, at));
  }

  /** Holds the unknowns marked 1 (3 a node) and builds the preconditioner. */
  hold(held: Uint8Array) {
    this.live();
    const p = this.core.put(held);
    try {
      if (!this.core.x.tet_hold(this.handle, p)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(p, held);
    }
  }

  /** K·x, not masked: on a held unknown, the force that holds it (less what is put on it there). */
  apply(x: Float64Array): Float64Array {
    this.live();
    const px = this.core.put(x);
    try {
      return this.f64(x.length, (at) => this.core.x.tet_apply(this.handle, px, at));
    } finally {
      this.core.free(px, x);
    }
  }

  /** Solves K·u = b on the free unknowns from x0 (the held ones' set values), reporting each iteration. */
  solve(b: Float64Array, x0: Float64Array | null, opts: { tol?: number; maxIter?: number; onIter?: (it: number, rel: number) => void } = {}): { u: Float64Array; stats: SolveStats } {
    this.live();
    const x = this.core.x;
    const pb = this.core.put(b);
    const px = this.core.put(x0);
    const st = x.kerf_alloc(32);
    const history: number[] = [];
    try {
      if (!x.tet_start(this.handle, pb, px, opts.tol ?? 1e-6, opts.maxIter ?? 1000)) throw new Error("the tetrahedral model has no supports set (hold) or is gone");
      const state = () => {
        x.tet_state(this.handle, st, 0);
        const o = new Float64Array(x.memory.buffer, st, 4);
        return { it: o[0], rel: o[1], converged: o[2] === 1 };
      };
      let seen = 0;
      for (;;) {
        const more = x.tet_step(this.handle, 1);
        const s = state();
        if (s.it > seen) {
          seen = s.it;
          history.push(s.rel);
          opts.onIter?.(s.it, s.rel);
        }
        if (!more) break;
      }
      const s = state();
      const u = this.f64(b.length, (at) => x.tet_state(this.handle, st, at));
      return { u, stats: { iterations: s.it, residual: s.rel, converged: s.converged, history } };
    } finally {
      x.kerf_free(st, 32);
      this.core.free(pb, b);
      this.core.free(px, x0);
    }
  }

  /** The stress at each node (6 a node: xx, yy, zz, xy, yz, zx), averaged over the elements round it. */
  stress(u: Float64Array): Float64Array {
    this.live();
    const pu = this.core.put(u);
    try {
      return this.f64(6 * this.info.nodes, (at) => this.core.x.tet_stress(this.handle, pu, at));
    } finally {
      this.core.free(pu, u);
    }
  }

  /** At each point (3 numbers each): 10 numbers, 1 where it was found, the movement (3) and the stress (6). */
  sample(u: Float64Array, ns: Float64Array, points: Float64Array): Float64Array {
    this.live();
    const n = points.length / 3;
    const ins = [u, ns, points];
    const at = ins.map((a) => this.core.put(a));
    try {
      return this.f64(10 * n, (o) => this.core.x.tet_sample(this.handle, at[0], at[1], at[2], n, o));
    } finally {
      ins.forEach((a, k) => this.core.free(at[k], a));
    }
  }

  /** The most any element turns (radians) under movements u: half the curl of its movement from its corners'. */
  turn(u: Float64Array): number {
    this.live();
    const pu = this.core.put(u);
    try {
      const w = this.core.x.tet_turn(this.handle, pu);
      if (w < 0) throw new Error("the finite element core no longer holds this model");
      return w;
    } finally {
      this.core.free(pu, u);
    }
  }

  /**
   * What follows a solve with movements u, in one call on the core's threads: the nodal stresses (kept in the core
   * for stressRows), per node its von Mises stress and safety factor on `allowable`, the strain's size from the
   * material's E, ν and G, and whether it is within r of a node of `from` (looked for in cells `cell` across, at
   * least r), the nodes of the largest of those, and the movement and stress at the points (3 numbers each). With ns,
   * those nodal stresses (6 a node) rather than u's own (shaking's: each node's own peak).
   */
  after(u: Float64Array, from: Uint32Array, r: number, cell: number, allowable: number, k: { E: number; nu: number; G: number }, points: Float64Array, ns?: Float64Array): TetAfter {
    this.live();
    const x = this.core.x;
    const nn = this.info.nodes;
    const n = points.length / 3;
    const ins = [Float64Array.of(from.length, r, cell, allowable, k.E, k.nu, k.G, n), u, from, points, ...(ns ? [ns] : [])];
    const at = ins.map((a) => this.core.put(a));
    const bytes = [4 * nn, 4 * nn, 8 * nn, nn, 80 * n, 8 * (6 + MOVED_FIRST)].map((b) => Math.max(8, b));
    const outs = bytes.map((b) => x.kerf_alloc(b));
    try {
      const done = ns
        ? x.tet_after_ns!(this.handle, at[0], at[1], at[4], at[2], at[3], outs[0], outs[1], outs[2], outs[3], outs[4], outs[5])
        : x.tet_after(this.handle, at[0], at[1], at[2], at[3], outs[0], outs[1], outs[2], outs[3], outs[4], outs[5]);
      if (!done) throw new Error("the finite element core no longer holds this model");
      // (the module's memory may have grown in the call: its buffer read after)
      const buf = x.memory.buffer;
      const picks = new Float64Array(buf, outs[5], 6 + MOVED_FIRST);
      return {
        vm: new Float32Array(buf, outs[0], nn).slice(),
        sf: new Float32Array(buf, outs[1], nn).slice(),
        size: new Float64Array(buf, outs[2], nn).slice(),
        near: new Uint8Array(buf, outs[3], nn).slice(),
        samples: new Float64Array(buf, outs[4], 10 * n).slice(),
        big: picks[0],
        top: picks[1],
        least: picks[2],
        topAway: picks[3],
        leastAway: picks[4],
        moved: picks[5],
        movedFirst: Array.from(picks.subarray(6, 6 + Math.min(picks[5], MOVED_FIRST))),
      };
    } finally {
      ins.forEach((a, k) => this.core.free(at[k], a));
      outs.forEach((p, k) => x.kerf_free(p, bytes[k]));
    }
  }

  /** The nodal stresses (6 numbers each: xx, yy, zz, xy, yz, zx) of the last after() at the nodes given. */
  stressRows(nodes: ArrayLike<number>): Float64Array {
    this.live();
    const list = Uint32Array.from(nodes);
    const pn = this.core.put(list);
    try {
      return this.f64(6 * list.length, (o) => this.core.x.tet_stress_rows(this.handle, pn, list.length, o));
    } finally {
      this.core.free(pn, list);
    }
  }

  /**
   * The whole mesh's error and its energy under the movements u, with the last after()'s nodal stresses (Zienkiewicz
   * and Zhu's: the recovered stresses less the elements' own, through the material's compliance): their ratio is about
   * the share by which the solve's strain energy, and so its movements, are off.
   */
  energyError(u: Float64Array): { error: number; energy: number } {
    this.live();
    const pu = this.core.put(u);
    try {
      const o = this.f64(2, (at) => this.core.x.tet_energy_error(this.handle, pu, at));
      return { error: o[0], energy: o[1] };
    } finally {
      this.core.free(pu, u);
    }
  }

  /**
   * The region of this part within the box lo..hi meshed alone with lattice spacing h (a submodel), or null where the
   * box holds none of it. Where the box cuts the part, its boundary faces have no face of the part and no input
   * triangle (4294967295 in faces()), for holding at the movements of this model's solve.
   */
  sub(lo: [number, number, number], hi: [number, number, number], h: number, E: number, nu: number): TetModel | null {
    this.live();
    const head = Float64Array.of(...lo, ...hi, h, E, nu);
    const ph = this.core.put(head);
    try {
      const handle = this.core.x.tet_sub(this.handle, ph);
      return handle < 0 ? null : new TetModel(this.core, handle);
    } finally {
      this.core.free(ph, head);
    }
  }

  /** Whether the core can find natural frequencies and buckling loads (modes, buckling, massAlong). */
  get canEigen(): boolean {
    const x = this.core.x;
    return !!x.tet_modes_start && !!x.tet_buckle_start && !!x.tet_eig_step && !!x.tet_eig_state && !!x.tet_eig_vector && !!x.tet_eig_drop && !!x.tet_mass_along && !!x.tet_mass_apply && !!x.tet_eig_at;
  }

  /** Whether the core can follow a part's large-deflection path (imperfect, largePath). */
  get canLarge(): boolean {
    const x = this.core.x;
    return !!x.tet_imperfect && !!x.tet_large_begin && !!x.tet_large_step && !!x.tet_large_state && !!x.tet_large_drop && !!x.tet_large_peak;
  }

  /** Whether the core can solve heat through the part (heatSet, heatSteady, warmBegin...). */
  get canHeat(): boolean {
    const x = this.core.x;
    return !!x.tet_heat_set && !!x.tet_heat_steady && !!x.tet_heat_balance && !!x.tet_warm_begin && !!x.tet_warm_step && !!x.tet_warm_state && !!x.tet_scalar_at;
  }

  /**
   * Sets the part's heat problem: its conductivity (W/(mm·K)), heat capacity (J/(mm³·K)) and heat made (W/mm³), the
   * surroundings' temperature for radiation (°C); per boundary face (4 numbers each) its film (W/(mm²·K)), the film's
   * air (°C), emissivity and heat let in (W/mm²); per node the temperature it is held at (°C, NaN where free).
   */
  heatSet(k: number, rc: number, q: number, amb: number, faces: Float64Array, fixed: Float64Array) {
    this.live();
    const head = Float64Array.of(k, rc, q, amb);
    const [ph, pf, px] = [this.core.put(head), this.core.put(faces), this.core.put(fixed)];
    try {
      if (!this.core.x.tet_heat_set!(this.handle, ph, pf, px)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(ph, head);
      this.core.free(pf, faces);
      this.core.free(px, fixed);
    }
  }

  /**
   * Radiation between the part's faces that see one another (heatSet first), in about `patches` patches from about
   * `rays` rays: its patches, the rays traced, and the share of the radiating faces' view that falls on other faces;
   * null where no face sees another (each then radiating to the surroundings alone).
   */
  heatRadiate(patches: number, rays: number): Radiating | null {
    this.live();
    const x = this.core.x;
    if (!x.tet_heat_radiate) return null;
    const at = x.kerf_alloc(8 * 3);
    try {
      if (!x.tet_heat_radiate(this.handle, patches, rays, at)) return null;
      const o = new Float64Array(x.memory.buffer, at, 3);
      return { patches: o[0], rays: o[1], shared: o[2] };
    } finally {
      x.kerf_free(at, 8 * 3);
    }
  }

  /** The steady temperatures (one a node, °C) from start, Newton's method on radiation, each solve to tol. */
  heatSteady(start: Float64Array, tol: number, max: number): { temps: Float64Array; iterations: number; residual: number; newtons: number; converged: boolean } {
    this.live();
    const n = this.info.nodes;
    const ps = this.core.put(start);
    try {
      const o = this.f64(n + 4, (at) => this.core.x.tet_heat_steady!(this.handle, ps, tol, max, at, at + 8 * n));
      return { temps: o.subarray(0, n), iterations: o[n], residual: o[n + 1], newtons: o[n + 2], converged: o[n + 3] === 1 };
    } finally {
      this.core.free(ps, start);
    }
  }

  /** Where the heat goes at these temperatures, W: made, into the films, out by radiation, into the held nodes. */
  heatBalance(temps: Float64Array): { made: number; film: number; radiation: number; held: number } {
    this.live();
    const pt = this.core.put(temps);
    try {
      const o = this.f64(4, (at) => this.core.x.tet_heat_balance!(this.handle, pt, at));
      return { made: o[0], film: o[1], radiation: o[2], held: o[3] };
    } finally {
      this.core.free(pt, temps);
    }
  }

  /** Whether the core carries currents through the part (Conductors). */
  get canCurrent(): boolean {
    const x = this.core.x;
    return !!x.tet_current_sigma && !!x.tet_current_add && !!x.tet_current_solve && !!x.tet_current_power && !!x.tet_heat_made;
  }

  /** Conductors.currentSigma: S/mm an element. */
  currentSigma(sigma: Float64Array) {
    this.live();
    const p = this.core.put(sigma);
    try {
      if (!this.core.x.tet_current_sigma!(this.handle, p)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(p, sigma);
    }
  }

  /** Conductors.currentAdd: the current's number, or null where no conductor joins the nodes `from` to the nodes `to`. */
  currentAdd(from: Uint32Array, to: Uint32Array): number | null {
    this.live();
    const [pf, pt] = [this.core.put(from), this.core.put(to)];
    try {
      const i = this.core.x.tet_current_add!(this.handle, pf, from.length, pt, to.length);
      if (i < -1) throw new Error("the finite element core no longer holds this model, or its conductivities are not set");
      return i < 0 ? null : i;
    } finally {
      this.core.free(pf, from);
      this.core.free(pt, to);
    }
  }

  /** Conductors.currentSolve: current i's potential with 1 V across it (one a node, V), and the conductance between its ends (S). */
  currentSolve(i: number, tol: number, max: number): { phi: Float64Array; conductance: number; iterations: number; converged: boolean } {
    const n = this.info.nodes;
    const o = this.f64(n + 3, (at) => this.core.x.tet_current_solve!(this.handle, i, tol, max, at, at + 8 * n));
    return { phi: o.subarray(0, n), conductance: o[n], iterations: o[n + 1], converged: o[n + 2] === 1 };
  }

  /** Conductors.currentPower: the heat the potential phi (one a node, V) makes in each element (W), and how dense its current runs there (A/mm²). */
  currentPower(phi: Float64Array): { power: Float64Array; density: Float64Array } {
    const ne = this.info.elements;
    const pp = this.core.put(phi);
    try {
      const o = this.f64(2 * ne, (at) => this.core.x.tet_current_power!(this.handle, pp, at, at + 8 * ne));
      return { power: o.subarray(0, ne), density: o.subarray(ne) };
    } finally {
      this.core.free(pp, phi);
    }
  }

  /** Conductors.heatMade: the heat made in each element as q + qt·T (W/mm³ and W/(mm³·K); qt null: none), heatSet first. */
  heatMade(q: Float64Array, qt: Float64Array | null) {
    this.live();
    const [pq, pt] = [this.core.put(q), this.core.put(qt)];
    try {
      if (!this.core.x.tet_heat_made!(this.handle, pq, pt)) throw new Error("the finite element core no longer holds this model, or its heat problem is not set");
    } finally {
      this.core.free(pq, q);
      this.core.free(pt, qt);
    }
  }

  /** Starts a warm-up of `end` seconds from `start` °C, each step's error kept to rtol of how far the temperatures have moved, its steps landing on the moments `stops` (s). */
  warmBegin(end: number, start: number, rtol: number, stops: number[] = []) {
    this.live();
    const st = Float64Array.from(stops);
    const ps = this.core.put(st);
    try {
      if (!this.core.x.tet_warm_begin!(this.handle, end, start, rtol, ps, st.length)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(ps, st);
    }
  }

  /** Up to n steps of the warm-up; false once it has reached its end. */
  warmStep(n: number, tol: number, max: number): boolean {
    this.live();
    return this.core.x.tet_warm_step!(this.handle, n, tol, max) === 1;
  }

  /** The warm-up so far: the time reached (s), steps taken and taken again, iterations, the worst residual, whether done, and with temps the temperatures reached (one a node). */
  warmState(temps: boolean): { t: number; steps: number; rejected: number; iterations: number; residual: number; done: boolean; temps: Float64Array | null } {
    this.live();
    const n = temps ? this.info.nodes : 0;
    const o = this.f64(6 + n, (at) => this.core.x.tet_warm_state!(this.handle, at, temps ? at + 48 : 0));
    return { t: o[0], steps: o[1], rejected: o[2], iterations: o[3], residual: o[4], done: o[5] === 1, temps: temps ? o.subarray(6) : null };
  }

  /** A field of one number a node (temperatures) at each point (3 numbers each), through the element it is in (NaN far off). */
  scalarAt(v: Float64Array, points: Float64Array): Float64Array {
    return this.scalarOutside(v, points).values;
  }

  /**
   * scalarAt, and how far outside the element it was read from each point lies (its barycentric coordinates' most below
   * nothing: 0 inside, NaN far off); near: the rings of the core's boxes (a lattice spacing each) round each point's own
   * searched for its element: 2, or 1 for a grid through the part, which needs no number further off it.
   */
  scalarOutside(v: Float64Array, points: Float64Array, near = 2): { values: Float64Array; outside: Float64Array } {
    this.live();
    const n = points.length / 3;
    if (!n) return { values: new Float64Array(0), outside: new Float64Array(0) };
    const [pv, pp] = [this.core.put(v), this.core.put(points)];
    try {
      const o = this.f64(2 * n, (at) => this.core.x.tet_scalar_at!(this.handle, pv, pp, n, at, at + 8 * n, near));
      return { values: o.subarray(0, n), outside: o.subarray(n) };
    } finally {
      this.core.free(pv, v);
      this.core.free(pp, points);
    }
  }

  /**
   * scalarOutside on a grid (its first point, spacing and points each way, x fastest): each point through the element
   * it is in, or the one it is least outside of among those whose corners' box it is within `reach` (mm) of, clamped
   * into it; and how far outside that element it lies (0 inside; NaN, and the value NaN, where none is that near).
   * Each element visits the points round it, far quicker where much of the grid lies outside the part. Null where the
   * core is too old for it.
   */
  scalarGrid(v: Float64Array, grid: { origin: V3; step: V3; n: [number, number, number] }, reach: number): { values: Float64Array; outside: Float64Array } | null {
    if (!this.core.x.tet_scalar_grid) return null;
    this.live();
    const n = grid.n[0] * grid.n[1] * grid.n[2];
    if (!n) return { values: new Float64Array(0), outside: new Float64Array(0) };
    const head = Float64Array.of(...grid.origin, ...grid.step, ...grid.n, reach);
    const [pv, ph] = [this.core.put(v), this.core.put(head)];
    try {
      const o = this.f64(2 * n, (at) => this.core.x.tet_scalar_grid!(this.handle, pv, ph, at, at + 8 * n));
      return { values: o.subarray(0, n), outside: o.subarray(n) };
    } finally {
      this.core.free(pv, v);
      this.core.free(ph, head);
    }
  }

  /** The largest von Mises stress at any element's corners under the movements u (3 a node), as a large-deflection path's points give it (MPa), and where. */
  largePeak(u: Float64Array): { value: number; at: V3 } {
    this.live();
    const pu = this.core.put(u);
    try {
      const o = this.f64(4, (at) => this.core.x.tet_large_peak!(this.handle, pu, at));
      return { value: o[0], at: [o[1], o[2], o[3]] };
    } finally {
      this.core.free(pu, u);
    }
  }

  /**
   * Draws the part imperfect: its corners moved off where they are drawn by amp × shape (3 a node), its middles kept at
   * their edges' middles (its elements straight-sided); amp 0 draws it as it was, to the last bit. Its preconditioner
   * stays hold()'s, for a part drawn a small share of its size off.
   */
  imperfect(shape: Float64Array, amp: number) {
    this.live();
    const p = this.core.put(shape);
    try {
      if (!this.core.x.tet_imperfect!(this.handle, p, amp)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(p, shape);
    }
  }

  /**
   * The part's large-deflection path under the loads b (3 a node; held as hold() holds it, the held unknowns at
   * nothing), from the part as drawn now (imperfect, for a buckling path): by the load to the factor `first`, then in
   * how far node `ctrl` moves along `dir` (a unit), each step's load factor found with it (so it passes a buckling load
   * and a collapse alike); to the factor `upto`, until that node has moved `far` mm, or past a collapse. Each step
   * settles to a residual of tol of the loads; at most maxNewton Newton iterations in all (then "cut"). onStep after
   * each settled step.
   */
  largePath(
    b: Float64Array,
    o: { ctrl: number; dir: V3; first: number; upto: number; far: number; tol?: number; maxNewton?: number; onStep?: (p: LargePoint, steps: number) => void },
  ): LargePath {
    this.live();
    const x = this.core.x;
    const t0 = Date.now();
    const dir = Float64Array.from(o.dir);
    const [pb, pd] = [this.core.put(b), this.core.put(dir)];
    let room = LARGE_HEAD + LARGE_POINT * 256;
    let out = x.kerf_alloc(8 * room);
    const read = (u = 0) => {
      x.tet_large_state!(this.handle, out, room, u);
      return new Float64Array(x.memory.buffer, out, room).slice();
    };
    const pointOf = (s: Float64Array, k: number): LargePoint => {
      const a = LARGE_HEAD + LARGE_POINT * k;
      return { lam: s[a], along: s[a + 1], moved: [s[a + 2], s[a + 3], s[a + 4]], peak: s[a + 5], peakAt: [s[a + 6], s[a + 7], s[a + 8]] };
    };
    try {
      if (!x.tet_large_begin!(this.handle, pb, o.ctrl, pd, o.first, o.upto, o.far, o.tol ?? 1e-6)) throw new Error("the tetrahedral model has no supports set (hold) or is gone");
      let seen = 0;
      let cut = false;
      for (;;) {
        const more = x.tet_large_step!(this.handle, 1);
        let s = read();
        const n = s[6];
        if (n > (room - LARGE_HEAD) / LARGE_POINT) {
          x.kerf_free(out, 8 * room);
          room = LARGE_HEAD + LARGE_POINT * 2 * n;
          out = x.kerf_alloc(8 * room);
          s = read();
        }
        for (; seen < n; seen++) o.onStep?.(pointOf(s, seen), s[1]);
        if (!more) break;
        if (s[3] >= (o.maxNewton ?? 300)) {
          cut = true;
          break;
        }
      }
      const s = read();
      const u = this.f64(3 * this.info.nodes, (at) => x.tet_large_state!(this.handle, out, room, at));
      const n = s[6];
      return {
        end: cut ? "cut" : (LARGE_ENDS[s[0]] ?? "stuck"),
        points: Array.from({ length: n }, (_, k) => pointOf(s, k)),
        u,
        steps: s[1],
        rejected: s[2],
        newtons: s[3],
        cgs: s[4],
        redrawn: s[7],
        ms: Date.now() - t0,
      };
    } finally {
      x.kerf_free(out, 8 * room);
      this.core.free(pb, b);
      this.core.free(pd, dir);
      x.tet_large_drop!(this.handle);
    }
  }

  /** M·x for elements of densities rho (t/mm³, one an element). */
  massApply(rho: Float64Array, v: Float64Array): Float64Array {
    this.live();
    const [pr, pv] = [this.core.put(rho), this.core.put(v)];
    try {
      return this.f64(v.length, (at) => this.core.x.tet_mass_apply!(this.handle, pr, pv, at));
    } finally {
      this.core.free(pr, rho);
      this.core.free(pv, v);
    }
  }

  /**
   * The k lowest natural frequencies of the part held as hold() holds it, its elements' densities rho (t/mm³, one an
   * element): θ = ω² (1/s², K in N/mm and M in t) and the shapes, mass-normal (φᵀ·M·φ = 1). With `under`, the
   * movements of a solve whose loads they are found under (their stresses' geometric stiffness added: a θ below
   * nothing is a mode the loads leave no stiffness in). From the shapes `start`, the rest random, to a residual of tol.
   */
  modes(rho: Float64Array, k: number, opts: EigenOpts & { under?: Float64Array | null } = {}): EigenSolve {
    this.live();
    const x = this.core.x;
    const st = shapesIn(opts.start, 3 * this.info.nodes);
    const [pr, pu, ps] = [this.core.put(rho), this.core.put(opts.under ?? null), this.core.put(st)];
    try {
      return this.eigen(() => x.tet_modes_start!(this.handle, pr, pu, k, ps, opts.start?.length ?? 0, opts.tol ?? 1e-3, opts.maxIter ?? 200), k, opts);
    } finally {
      this.core.free(pr, rho);
      this.core.free(pu, opts.under ?? null);
      this.core.free(ps, st);
    }
  }

  /**
   * The k lowest buckling load factors of the loads whose solve left the movements u, as θ = −1/factor (a θ of nothing
   * or more buckles under no load as given), and the shapes (φᵀ·K·φ = 1), up to the factor `most` (none past it is
   * looked for: a search that finds none ends after a few steps). With `reversed`, of the loads reversed.
   */
  buckling(u: Float64Array, k: number, most: number, opts: EigenOpts & { reversed?: boolean } = {}): EigenSolve {
    this.live();
    const x = this.core.x;
    const st = shapesIn(opts.start, 3 * this.info.nodes);
    const [pu, ps] = [this.core.put(u), this.core.put(st)];
    try {
      return this.eigen(() => x.tet_buckle_start!(this.handle, pu, opts.reversed ? 1 : 0, k, ps, opts.start?.length ?? 0, opts.tol ?? 1e-3, opts.maxIter ?? 200, most), k, opts);
    } finally {
      this.core.free(pu, u);
      this.core.free(ps, st);
    }
  }

  /** Runs an eigen search begun by `begin` a step at a time, reporting each, and gives back its values and shapes. */
  private eigen(begin: () => number, k: number, opts: EigenOpts): EigenSolve {
    const x = this.core.x;
    const room = 3 + k;
    const out = x.kerf_alloc(8 * room);
    try {
      if (!begin()) throw new Error("the tetrahedral model has no supports set (hold) or is gone");
      const state = () => {
        x.tet_eig_state!(this.handle, out, room);
        const o = new Float64Array(x.memory.buffer, out, room);
        return { it: o[0], res: o[1], converged: o[2] === 1, theta: Array.from(o.subarray(3, room)) };
      };
      let seen = 0;
      for (;;) {
        const more = x.tet_eig_step!(this.handle, 1);
        const s = state();
        if (s.it > seen) {
          seen = s.it;
          opts.onIter?.(s.it, s.res);
        }
        if (!more) break;
      }
      const s = state();
      const shapes = s.theta.map((_, j) => this.f64(3 * this.info.nodes, (at) => x.tet_eig_vector!(this.handle, j, at)));
      const res: EigenSolve = { theta: s.theta, shapes, iterations: s.it, residual: s.res, converged: s.converged };
      const np = (opts.at?.length ?? 0) / 3;
      if (opts.at && np) {
        const pp = this.core.put(opts.at);
        try {
          const all = this.f64(3 * np * k, (o) => x.tet_eig_at!(this.handle, pp, np, o));
          res.at = s.theta.map((_, j) => all.subarray(3 * np * j, 3 * np * (j + 1)));
        } finally {
          this.core.free(pp, opts.at);
        }
      }
      return res;
    } finally {
      x.kerf_free(out, 8 * room);
      x.tet_eig_drop!(this.handle);
    }
  }

  /**
   * What shaking the supports puts on the part held as hold() holds it, and the mass that moves with them: M·r for r
   * the unit movement along x, y and z (a mode's participation along each is φᵀ·M·r), and the moving mass along each,
   * t: what every mode's effective mass along it adds up to (all of the mass but what the supports hold).
   */
  massAlong(rho: Float64Array): { mr: [Float64Array, Float64Array, Float64Array]; along: V3 } {
    this.live();
    const x = this.core.x;
    const n = 3 * this.info.nodes;
    const pr = this.core.put(rho);
    const pa = x.kerf_alloc(24);
    try {
      const all = this.f64(3 * n, (at) => x.tet_mass_along!(this.handle, pr, at, pa));
      const a = new Float64Array(x.memory.buffer, pa, 3);
      return { mr: [all.subarray(0, n), all.subarray(n, 2 * n), all.subarray(2 * n)], along: [a[0], a[1], a[2]] };
    } finally {
      this.core.free(pr, rho);
      x.kerf_free(pa, 24);
    }
  }

  /** Whether the core can shrink a part's length (a tightened bolt: shrink, shrinkLoad, section, energy). */
  get canShrink(): boolean {
    return !!this.core.x.tet_shrink && !!this.core.x.tet_shrink_load && !!this.core.x.tet_section && !!this.core.x.tet_energy;
  }

  /** The strain energy the movements u store in this part, its shrink taken off, N·mm. */
  energy(u: Float64Array): number {
    this.live();
    const pu = this.core.put(u);
    try {
      const e = this.core.x.tet_energy!(this.handle, pu);
      if (e < 0) throw new Error("the finite element core no longer holds this model");
      return e;
    } finally {
      this.core.free(pu, u);
    }
  }

  /**
   * Shrinks this part's length where (x − c)·a lies between t0 and t1 by delta, mm, as a tightened bolt's free length
   * is shorter than the grip it is stretched across (a unit, from its head toward its thread): everything before t0
   * moved delta along a, nothing past t1, in proportion between. Its stresses come from its movements less that from
   * then on, so it carries what the bolt drawn delta short and pulled into place carries. delta 0 takes it off.
   */
  shrink(c: V3, a: V3, t0: number, t1: number, delta: number) {
    this.live();
    const head = Float64Array.of(...c, ...a, t0, t1, delta);
    const ph = this.core.put(head);
    try {
      if (!this.core.x.tet_shrink!(this.handle, ph)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(ph, head);
    }
  }

  /** What the shrink puts on the nodes (3 a node): add it to the loads, as what holds the part where it is drawn. */
  shrinkLoad(): Float64Array {
    return this.f64(3 * this.info.nodes, (at) => this.core.x.tet_shrink_load!(this.handle, at));
  }

  /** Whether the core can warm a part (thermal stress: warm, warmLoad, moduli). */
  get canWarm(): boolean {
    return !!this.core.x.tet_warm && !!this.core.x.tet_warm_load && !!this.core.x.tet_moduli;
  }

  /**
   * Warms the part to T (every node's temperature, °C), expanding alpha (1/K) for each degree over t0: its stresses
   * come from its strain less that from then on (each element taking its temperature's linear part, which makes
   * exactly the load the whole does). null takes it off.
   */
  warm(T: Float64Array | null, alpha: number, t0: number) {
    this.live();
    const pt = this.core.put(T);
    try {
      if (!this.core.x.tet_warm!(this.handle, pt, alpha, t0)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(pt, T);
    }
  }

  /** What the warmth puts on the nodes (3 a node), ∫Bᵀ·C·ε₀ dV: added to the loads, it moves a free part as its expansion does. */
  warmLoad(): Float64Array {
    return this.f64(3 * this.info.nodes, (at) => this.core.x.tet_warm_load!(this.handle, at));
  }

  /** Sets each element's modulus (MPa, in the order of elements()), as a hot plastic softens: before hold(). */
  moduli(E: Float64Array) {
    this.live();
    const pe = this.core.put(E);
    try {
      if (!this.core.x.tet_moduli!(this.handle, pe)) throw new Error("the finite element core no longer holds this model");
    } finally {
      this.core.free(pe, E);
    }
  }

  /** The force across the plane through c square to a (what the side a points from pulls on the other), N, and the area it cuts, mm², from the movements u. */
  section(u: Float64Array, c: V3, a: V3): { force: V3; area: number } {
    this.live();
    const head = Float64Array.of(...c, ...a);
    const [pu, ph] = [this.core.put(u), this.core.put(head)];
    try {
      const o = this.f64(4, (at) => this.core.x.tet_section!(this.handle, pu, ph, at));
      return { force: [o[0], o[1], o[2]], area: o[3] };
    } finally {
      this.core.free(pu, u);
      this.core.free(ph, head);
    }
  }

  /** The movement at each point (3 numbers each) from the movements u, through the element it is in (NaN far off). */
  dispAt(u: Float64Array, points: Float64Array): Float64Array {
    this.live();
    const n = points.length / 3;
    if (!n) return new Float64Array(0);
    const [pu, pp] = [this.core.put(u), this.core.put(points)];
    try {
      return this.f64(3 * n, (o) => this.core.x.tet_disp_at(this.handle, pu, pp, n, o));
    } finally {
      this.core.free(pu, u);
      this.core.free(pp, points);
    }
  }

  /** dispAt for several movement fields at once, the points located once: each field's movements at the points. */
  dispMany(fields: Float64Array[], points: Float64Array): Float64Array[] {
    this.live();
    const n = points.length / 3;
    if (!n || !fields.length) return fields.map(() => new Float64Array(0));
    const all = shapesIn(fields, 3 * this.info.nodes)!;
    const [pu, pp] = [this.core.put(all), this.core.put(points)];
    try {
      const out = this.f64(3 * n * fields.length, (o) => this.core.x.tet_disp_many!(this.handle, pu, fields.length, pp, n, o));
      return fields.map((_, j) => out.subarray(3 * n * j, 3 * n * (j + 1)));
    } finally {
      this.core.free(pu, all);
      this.core.free(pp, points);
    }
  }

  drop() {
    if (this.dropped) return;
    this.dropped = true;
    tetsLive--;
    try {
      this.core.x.tet_drop(this.handle);
    } catch {
      // (a core that stopped on an error holds nothing worth giving back)
    }
  }
}

/** Two parts glued: the part followed and the part that follows it (by their places in the parts given), the nodes tied, and the area glued (mm²). */
export interface GluedPair {
  to: number;
  from: number;
  nodes: number;
  area: number;
}

let joinsLive = 0;
/** How many joined models are not given back yet (for the tests: none once a run has ended). */
export function joinedLive(): number {
  return joinsLive;
}

/**
 * Parts solved as one, glued where they touch (FeCore.join). Unknowns are 3 a node over all the parts' nodes in turn
 * (part k's from 3 × first[k]); a part's own movements are its slice of them, for its own model's after() and the rest.
 */
/** A joined model's contact nodes (JoinedTets.contacts). */
export interface ContactNodes {
  n: number;
  /** each one's node over all the parts' nodes, and the part it presses on */
  node: Int32Array;
  part: Int32Array;
  /** its normal, 3 a node (out of its own part), its share of the area (mm²), and its gap at the start (mm) */
  normal: Float64Array;
  d: Float64Array;
  g0: Float64Array;
}

/** Where a joined model's parts touch, node by node (JoinedTets.ties). */
export interface JoinTies {
  node: Int32Array;
  part: Int32Array;
  inside: Uint8Array;
}

/** Parts that touch, as one mesh for heat (FeCore.heats): numbers a node, face or part over all the parts' in turn. */
export class TetHeats implements Conductors {
  private dropped = false;
  /** each part's first node and first boundary face over all of them (parts + 1 numbers each) */
  readonly first: number[];
  readonly ffirst: number[];
  readonly nodes: number;
  readonly faces: number;
  readonly elements: number;
  /** the nodes that follow another part, and the faces that pass heat through a contact conductance */
  readonly followers: number;
  readonly through: number;
  readonly pairs: GluedPair[];
  /** a byte a boundary face in turn: 1 where it lies on another part (no film, no radiation there) */
  readonly buried: Uint8Array;

  constructor(
    private core: FeCore,
    readonly handle: number,
    parts: TetModel[],
  ) {
    heatsLive++;
    this.first = [0];
    this.ffirst = [0];
    for (const m of parts) {
      this.first.push(this.first[this.first.length - 1] + m.info.nodes);
      this.ffirst.push(this.ffirst[this.ffirst.length - 1] + m.info.faces);
    }
    const info = this.f64(6, (at) => core.x.tet_heats_info(handle, at));
    [this.nodes, this.faces, this.elements, this.followers, this.through] = [info[0], info[1], info[2], info[3], info[4]];
    const n = info[5];
    const x = core.x;
    const bp = x.kerf_alloc(Math.max(8, this.faces));
    try {
      const pr = this.f64(4 * n, (at) => x.tet_heats_pairs(handle, at, bp));
      this.pairs = Array.from({ length: n }, (_, i) => ({ to: pr[4 * i], from: pr[4 * i + 1], nodes: pr[4 * i + 2], area: pr[4 * i + 3] }));
      this.buried = new Uint8Array(x.memory.buffer, bp, this.faces).slice();
    } finally {
      x.kerf_free(bp, Math.max(8, this.faces));
    }
  }

  private live() {
    if (this.dropped) throw new Error("this model of parts for heat was given back");
  }

  private f64(n: number, f: (at: number) => number): Float64Array {
    const x = this.core.x;
    const at = x.kerf_alloc(8 * Math.max(1, n));
    try {
      if (!f(at)) throw new Error("the finite element core no longer holds this model of parts for heat");
      return new Float64Array(x.memory.buffer, at, n).slice();
    } finally {
      x.kerf_free(at, 8 * Math.max(1, n));
    }
  }

  /**
   * Sets the heat problem: the surroundings' temperature for radiation (°C); per part (3 numbers each) its conductivity
   * (W/(mm·K)), heat capacity (J/(mm³·K)) and heat made (W/mm³); per boundary face in turn (4 numbers each) its film
   * (W/(mm²·K)), the film's air (°C), emissivity and heat let in (W/mm²); per node in turn the temperature it is held
   * at (°C, NaN where free).
   */
  set(amb: number, mats: Float64Array, faces: Float64Array, fixed: Float64Array) {
    this.live();
    const [pm, pf, px] = [this.core.put(mats), this.core.put(faces), this.core.put(fixed)];
    try {
      if (!this.core.x.tet_heats_set(this.handle, amb, pm, pf, px)) throw new Error("the finite element core no longer holds this model of parts for heat");
    } finally {
      this.core.free(pm, mats);
      this.core.free(pf, faces);
      this.core.free(px, fixed);
    }
  }

  /** Radiation between the parts' faces that see one another (set first), as TetModel.heatRadiate. */
  radiate(patches: number, rays: number): Radiating | null {
    this.live();
    const x = this.core.x;
    if (!x.tet_heats_radiate) return null;
    const at = x.kerf_alloc(8 * 3);
    try {
      if (!x.tet_heats_radiate(this.handle, patches, rays, at)) return null;
      const o = new Float64Array(x.memory.buffer, at, 3);
      return { patches: o[0], rays: o[1], shared: o[2] };
    } finally {
      x.kerf_free(at, 8 * 3);
    }
  }

  /** The steady temperatures (one a node in turn, °C) from start, Newton's method on radiation, each solve to tol. */
  steady(start: Float64Array, tol: number, max: number): { temps: Float64Array; iterations: number; residual: number; newtons: number; converged: boolean } {
    this.live();
    const n = this.nodes;
    const ps = this.core.put(start);
    try {
      const o = this.f64(n + 4, (at) => this.core.x.tet_heats_steady(this.handle, ps, tol, max, at, at + 8 * n));
      return { temps: o.subarray(0, n), iterations: o[n], residual: o[n + 1], newtons: o[n + 2], converged: o[n + 3] === 1 };
    } finally {
      this.core.free(ps, start);
    }
  }

  /** Where the heat goes at these temperatures, W: made, into the films, out by radiation, into the held nodes. */
  balance(temps: Float64Array): { made: number; film: number; radiation: number; held: number } {
    this.live();
    const pt = this.core.put(temps);
    try {
      const o = this.f64(4, (at) => this.core.x.tet_heats_balance(this.handle, pt, at));
      return { made: o[0], film: o[1], radiation: o[2], held: o[3] };
    } finally {
      this.core.free(pt, temps);
    }
  }

  /** Whether the core carries currents through the parts (Conductors; current passes where they touch, made with `open`). */
  get canCurrent(): boolean {
    const x = this.core.x;
    return !!x.tet_heats_current_sigma && !!x.tet_heats_current_add && !!x.tet_heats_current_solve && !!x.tet_heats_current_power && !!x.tet_heats_made;
  }

  /** Conductors.currentSigma: S/mm an element over the parts in turn. */
  currentSigma(sigma: Float64Array) {
    this.live();
    const p = this.core.put(sigma);
    try {
      if (!this.core.x.tet_heats_current_sigma!(this.handle, p)) throw new Error("the finite element core no longer holds this model of parts for heat");
    } finally {
      this.core.free(p, sigma);
    }
  }

  /** Conductors.currentAdd (nodes in turn over the parts'). */
  currentAdd(from: Uint32Array, to: Uint32Array): number | null {
    this.live();
    const [pf, pt] = [this.core.put(from), this.core.put(to)];
    try {
      const i = this.core.x.tet_heats_current_add!(this.handle, pf, from.length, pt, to.length);
      if (i < -1) throw new Error("the finite element core no longer holds this model of parts for heat, or its conductivities are not set");
      return i < 0 ? null : i;
    } finally {
      this.core.free(pf, from);
      this.core.free(pt, to);
    }
  }

  /** Conductors.currentSolve (the potential one a node in turn). */
  currentSolve(i: number, tol: number, max: number): { phi: Float64Array; conductance: number; iterations: number; converged: boolean } {
    this.live();
    const n = this.nodes;
    const o = this.f64(n + 3, (at) => this.core.x.tet_heats_current_solve!(this.handle, i, tol, max, at, at + 8 * n));
    return { phi: o.subarray(0, n), conductance: o[n], iterations: o[n + 1], converged: o[n + 2] === 1 };
  }

  /** Conductors.currentPower (phi one a node in turn; one an element over the parts in turn). */
  currentPower(phi: Float64Array): { power: Float64Array; density: Float64Array } {
    this.live();
    const ne = this.elements;
    const pp = this.core.put(phi);
    try {
      const o = this.f64(2 * ne, (at) => this.core.x.tet_heats_current_power!(this.handle, pp, at, at + 8 * ne));
      return { power: o.subarray(0, ne), density: o.subarray(ne) };
    } finally {
      this.core.free(pp, phi);
    }
  }

  /** Conductors.heatMade (one an element over the parts in turn), set first. */
  heatMade(q: Float64Array, qt: Float64Array | null) {
    this.live();
    const [pq, pt] = [this.core.put(q), this.core.put(qt)];
    try {
      if (!this.core.x.tet_heats_made!(this.handle, pq, pt)) throw new Error("the finite element core no longer holds this model of parts for heat, or its heat problem is not set");
    } finally {
      this.core.free(pq, q);
      this.core.free(pt, qt);
    }
  }

  /** Starts a warm-up of `end` seconds from `start` °C, as TetModel.warmBegin. */
  warmBegin(end: number, start: number, rtol: number, stops: number[] = []) {
    this.live();
    const st = Float64Array.from(stops);
    const ps = this.core.put(st);
    try {
      if (!this.core.x.tet_heats_warm_begin(this.handle, end, start, rtol, ps, st.length)) throw new Error("the finite element core no longer holds this model of parts for heat");
    } finally {
      this.core.free(ps, st);
    }
  }

  /** Up to n steps of the warm-up; false once it has reached its end. */
  warmStep(n: number, tol: number, max: number): boolean {
    this.live();
    return this.core.x.tet_heats_warm_step(this.handle, n, tol, max) === 1;
  }

  /** The warm-up so far, as TetModel.warmState (temperatures one a node in turn). */
  warmState(temps: boolean): { t: number; steps: number; rejected: number; iterations: number; residual: number; done: boolean; temps: Float64Array | null } {
    this.live();
    const n = temps ? this.nodes : 0;
    const o = this.f64(6 + n, (at) => this.core.x.tet_heats_warm_state(this.handle, at, temps ? at + 48 : 0));
    return { t: o[0], steps: o[1], rejected: o[2], iterations: o[3], residual: o[4], done: o[5] === 1, temps: temps ? o.subarray(6) : null };
  }

  drop() {
    if (this.dropped) return;
    this.dropped = true;
    heatsLive--;
    this.core.x.tet_heats_drop(this.handle);
  }
}

let heatsLive = 0;
/** How many models of parts for heat are held in the core (tests: none left over). */
export const tetHeatsLive = () => heatsLive;

export class JoinedTets {
  private dropped = false;
  /** each part's first node over all of them (parts + 1 numbers) */
  readonly first: number[];
  readonly nodes: number;
  readonly pairs: GluedPair[];

  constructor(
    private core: FeCore,
    readonly handle: number,
    readonly parts: TetModel[],
  ) {
    joinsLive++;
    this.first = [0];
    for (const m of parts) this.first.push(this.first[this.first.length - 1] + m.info.nodes);
    const info = this.f64(4, (at) => core.x.tet_join_info(handle, at));
    this.nodes = info[0];
    const n = info[2];
    const pr = n ? this.f64(4 * n, (at) => core.x.tet_join_pairs(handle, at)) : new Float64Array(0);
    this.pairs = Array.from({ length: n }, (_, i) => ({ to: pr[4 * i], from: pr[4 * i + 1], nodes: pr[4 * i + 2], area: pr[4 * i + 3] }));
  }

  get threads(): number {
    return this.core.threads;
  }

  private live() {
    if (this.dropped) throw new Error("this joined model was given back");
  }

  private f64(n: number, f: (at: number) => number): Float64Array {
    const x = this.core.x;
    const at = x.kerf_alloc(8 * Math.max(1, n));
    try {
      if (!f(at)) throw new Error("the finite element core no longer holds this joined model");
      return new Float64Array(x.memory.buffer, at, n).slice();
    } finally {
      x.kerf_free(at, 8 * Math.max(1, n));
    }
  }

  /** A byte a node: 1 where it touches another part's face or is inside it (glued there). */
  touched(): Uint8Array {
    this.live();
    const x = this.core.x;
    const at = x.kerf_alloc(Math.max(8, this.nodes));
    try {
      if (!x.tet_join_touched(this.handle, at)) throw new Error("the finite element core no longer holds this joined model");
      return new Uint8Array(x.memory.buffer, at, this.nodes).slice();
    } finally {
      x.kerf_free(at, Math.max(8, this.nodes));
    }
  }

  /**
   * A byte a boundary face, the parts' faces in turn (part k's from the sum of the earlier parts' info.faces): 1 where the
   * face lies against another part's (glued, inside the assembly), so it is no outer face for a support or a load.
   */
  buried(): Uint8Array {
    this.live();
    const n = this.parts.reduce((a, m) => a + m.info.faces, 0);
    const x = this.core.x;
    if (!x.tet_join_buried) return new Uint8Array(n);
    const at = x.kerf_alloc(Math.max(8, n));
    try {
      if (!x.tet_join_buried(this.handle, at)) throw new Error("the finite element core no longer holds this joined model");
      return new Uint8Array(x.memory.buffer, at, n).slice();
    } finally {
      x.kerf_free(at, Math.max(8, n));
    }
  }

  /**
   * Where the parts touch, node by node: each tie's node (over all the parts' nodes), the part it is glued to (by its
   * place among this model's parts), and 1 where the node is inside that part (the two drawn overlapping), else 0 (on
   * its face). null: the core cannot say.
   */
  ties(): JoinTies | null {
    this.live();
    const x = this.core.x;
    if (!x.tet_join_ties) return null;
    const n = this.f64(4, (at) => x.tet_join_info(this.handle, at))[1];
    const o = n ? this.f64(3 * n, (at) => x.tet_join_ties!(this.handle, at)) : new Float64Array(0);
    const out: JoinTies = { node: new Int32Array(n), part: new Int32Array(n), inside: new Uint8Array(n) };
    for (let i = 0; i < n; i++) {
      out.node[i] = o[3 * i];
      out.part[i] = o[3 * i + 1];
      out.inside[i] = o[3 * i + 2];
    }
    return out;
  }

  /** Whether the core can make parts touch as contacts (contacts). */
  get canTouch(): boolean {
    return !!this.core.x.tet_join_contacts && !!this.core.x.tet_join_contact_loose && !!this.core.x.tet_join_contact_fix;
  }

  /**
   * Makes the pairs of parts given (by their places among this model's parts) touch as contacts that press, part and
   * slide, rather than glued where they touch (mu: Infinity never slides; lift: whether they may come apart); gaps
   * within `adjust` mm are taken as nothing. hold after. The contact nodes: each one's node (over all the parts'
   * nodes), the part it presses on, its normal (3 a node, out of its own part), its share of the area (mm²), and its
   * gap at the start (mm).
   */
  contacts(pairs: { a: number; b: number; mu: number; lift: boolean }[], adjust: number): ContactNodes {
    this.live();
    const x = this.core.x;
    if (!x.tet_join_contacts || !x.tet_join_contact_info) throw new Error("the finite element core cannot make parts touch as contacts");
    const rec = Float64Array.from(pairs.flatMap((p) => [p.a, p.b, p.mu, p.lift ? 1 : 0]));
    const pp = this.core.put(rec);
    let n = 0;
    try {
      n = x.tet_join_contacts(this.handle, pp, pairs.length, adjust);
    } finally {
      this.core.free(pp, rec);
    }
    const info = n ? this.f64(7 * n, (at) => x.tet_join_contact_info!(this.handle, at)) : new Float64Array(0);
    const out: ContactNodes = { n, node: new Int32Array(n), part: new Int32Array(n), normal: new Float64Array(3 * n), d: new Float64Array(n), g0: new Float64Array(n) };
    for (let i = 0; i < n; i++) {
      out.node[i] = info[7 * i];
      out.part[i] = info[7 * i + 1];
      out.normal.set(info.subarray(7 * i + 2, 7 * i + 5), 3 * i);
      out.d[i] = info[7 * i + 5];
      out.g0[i] = info[7 * i + 6];
    }
    return out;
  }

  /**
   * What the contact does at each node, from the movements u (as solve gives them) and the loads b (as solve took
   * them), 8 numbers a node: the force pressing it (N; less than nothing: pulling), the force along the face on it (3),
   * its gap (mm), and how far it has slid on the other (3, mm).
   */
  contactRead(u: Float64Array, b: Float64Array, n: number): Float64Array {
    this.live();
    const pu = this.core.put(u);
    const pb = this.core.put(b);
    try {
      return this.f64(8 * n, (at) => this.core.x.tet_join_contact_read!(this.handle, pu, pb, at));
    } finally {
      this.core.free(pu, u);
      this.core.free(pb, b);
    }
  }

  /**
   * One round of the contact nodes' states from what a solve read (contactRead): gap (mm) and pull (N/mm²) the
   * tolerances past which a node closes or lets go, stiff (N/mm²) the stiffness that weighs slip against force. How
   * many changed (hold again before solving when any did) and how far the friction moved.
   */
  contactUpdate(read: Float64Array, gap: number, pull: number, stiff: number): { changed: number; moved: number } {
    this.live();
    const pr = this.core.put(read);
    try {
      const o = this.f64(2, (at) => this.core.x.tet_join_contact_update!(this.handle, pr, gap, pull, stiff, at));
      return { changed: o[0], moved: o[1] };
    } finally {
      this.core.free(pr, read);
    }
  }

  /** The contact nodes' states (0 stuck, 1 sliding, 2 apart). */
  contactStates(n: number): Uint8Array {
    this.live();
    const x = this.core.x;
    const at = x.kerf_alloc(Math.max(8, n));
    try {
      if (!x.tet_join_contact_states!(this.handle, at, 0)) throw new Error("the finite element core no longer holds this joined model");
      return new Uint8Array(x.memory.buffer, at, n).slice();
    } finally {
      x.kerf_free(at, Math.max(8, n));
    }
  }

  /** Whether the core can scale the contacts' friction (contactScale). */
  get canScale(): boolean {
    return !!this.core.x.tet_join_contact_scale;
  }

  /** Scales the sliding contact nodes' friction forces by k: the loads scaled by k, the answer scales with them (as the contacts stay as they are). */
  contactScale(k: number) {
    this.live();
    if (!this.core.x.tet_join_contact_scale?.(this.handle, k)) throw new Error("the finite element core cannot scale the contacts' friction");
  }

  /** The contact nodes' friction forces (3 a node, N; nothing but on sliding ones). */
  contactFriction(n: number): Float64Array {
    this.live();
    const x = this.core.x;
    const st = x.kerf_alloc(Math.max(8, n));
    try {
      return this.f64(3 * n, (at) => x.tet_join_contact_states!(this.handle, st, at));
    } finally {
      x.kerf_free(st, Math.max(8, n));
    }
  }

  /**
   * Holds the parts nothing holds but contacts that do not hold them all ways (pulled off, or sliding with nothing to
   * stop them): per group so held, the contact nodes pinned for good along the ways nothing else holds it. hold after,
   * when any.
   */
  contactLoose(held: Uint8Array): number[][] {
    this.live();
    const x = this.core.x;
    const ph = this.core.put(held);
    const room = 6 * Math.max(1, this.parts.length);
    const at = x.kerf_alloc(8 * room);
    try {
      const n = x.tet_join_contact_loose!(this.handle, ph, at);
      const o = new Float64Array(x.memory.buffer, at, 6 * n);
      return Array.from({ length: n }, (_, i) => Array.from(o.subarray(6 * i, 6 * i + 6)).filter((c) => c >= 0));
    } finally {
      x.kerf_free(at, 8 * room);
      this.core.free(ph, held);
    }
  }

  /** Holds the contact nodes given (by their places among them) stuck for good. hold after. */
  contactFix(list: number[]) {
    this.live();
    const x = this.core.x;
    if (!list.length) return;
    const l = Uint32Array.from(list);
    const pl = this.core.put(l);
    try {
      if (!x.tet_join_contact_fix!(this.handle, pl, l.length)) throw new Error("the finite element core no longer holds this joined model");
    } finally {
      this.core.free(pl, l);
    }
  }

  /** Whether the core can find the glued parts' natural frequencies and buckling loads (and each part's shapes at points: dispMany). */
  get canEigen(): boolean {
    const x = this.core.x;
    return !!x.tet_join_modes_start && !!x.tet_join_buckle_start && !!x.tet_join_eig_step && !!x.tet_join_eig_state && !!x.tet_join_eig_vector && !!x.tet_join_eig_drop && !!x.tet_join_mass_along && !!x.tet_join_mass_apply && !!x.tet_disp_many;
  }

  /** M·x over all the parts' nodes, each part's own (rho: a density an element over all the parts' elements in turn, t/mm³). */
  massApply(rho: Float64Array, v: Float64Array): Float64Array {
    this.live();
    const [pr, pv] = [this.core.put(rho), this.core.put(v)];
    try {
      return this.f64(v.length, (at) => this.core.x.tet_join_mass_apply!(this.handle, pr, pv, at));
    } finally {
      this.core.free(pr, rho);
      this.core.free(pv, v);
    }
  }

  /**
   * The k lowest natural frequencies of the parts glued and held as hold() holds them (TetModel.modes over all of them:
   * rho a density an element over all the parts' elements in turn, the shapes and `under` 3 × all the parts' nodes,
   * the tied nodes' movements filled in). With `at`, each part's shapes at its points (null: none), as atParts.
   */
  modes(rho: Float64Array, k: number, opts: JoinedEigenOpts & { under?: Float64Array | null } = {}): JoinedEigenSolve {
    this.live();
    const x = this.core.x;
    const st = shapesIn(opts.start, 3 * this.nodes);
    const [pr, pu, ps] = [this.core.put(rho), this.core.put(opts.under ?? null), this.core.put(st)];
    try {
      return this.eigen(() => x.tet_join_modes_start!(this.handle, pr, pu, k, ps, opts.start?.length ?? 0, opts.tol ?? 1e-3, opts.maxIter ?? 200), k, opts);
    } finally {
      this.core.free(pr, rho);
      this.core.free(pu, opts.under ?? null);
      this.core.free(ps, st);
    }
  }

  /** The k lowest buckling load factors of the loads whose solve left the whole movement u (TetModel.buckling over all the parts). */
  buckling(u: Float64Array, k: number, most: number, opts: JoinedEigenOpts & { reversed?: boolean } = {}): JoinedEigenSolve {
    this.live();
    const x = this.core.x;
    const st = shapesIn(opts.start, 3 * this.nodes);
    const [pu, ps] = [this.core.put(u), this.core.put(st)];
    try {
      return this.eigen(() => x.tet_join_buckle_start!(this.handle, pu, opts.reversed ? 1 : 0, k, ps, opts.start?.length ?? 0, opts.tol ?? 1e-3, opts.maxIter ?? 200, most), k, opts);
    } finally {
      this.core.free(pu, u);
      this.core.free(ps, st);
    }
  }

  private eigen(begin: () => number, k: number, opts: JoinedEigenOpts): JoinedEigenSolve {
    const x = this.core.x;
    const room = 3 + k;
    const out = x.kerf_alloc(8 * room);
    try {
      if (!begin()) throw new Error("the joined model has no supports set (hold), has walls joined, or is gone");
      const state = () => {
        x.tet_join_eig_state!(this.handle, out, room);
        const o = new Float64Array(x.memory.buffer, out, room);
        return { it: o[0], res: o[1], converged: o[2] === 1, theta: Array.from(o.subarray(3, room)) };
      };
      let seen = 0;
      for (;;) {
        const more = x.tet_join_eig_step!(this.handle, 1);
        const s = state();
        if (s.it > seen) {
          seen = s.it;
          opts.onIter?.(s.it, s.res);
        }
        if (!more) break;
      }
      const s = state();
      const shapes = s.theta.map((_, j) => this.f64(3 * this.nodes, (at) => x.tet_join_eig_vector!(this.handle, j, at)));
      const res: JoinedEigenSolve = { theta: s.theta, shapes, iterations: s.it, residual: s.res, converged: s.converged };
      if (opts.at)
        res.atParts = this.parts.map((m, p) => {
          const pts = opts.at![p];
          return pts?.length ? m.dispMany(shapes.map((v) => v.subarray(3 * this.first[p], 3 * this.first[p + 1])), pts) : [];
        });
      return res;
    } finally {
      x.kerf_free(out, 8 * room);
      x.tet_join_eig_drop!(this.handle);
    }
  }

  /**
   * What shaking the supports puts on the parts glued and held as hold() holds them, and the mass that moves with them
   * (TetModel.massAlong over all the parts: M·r each part's own, so a whole movement's participation is φᵀ·M·r).
   */
  massAlong(rho: Float64Array): { mr: [Float64Array, Float64Array, Float64Array]; along: V3 } {
    this.live();
    const x = this.core.x;
    const n = 3 * this.nodes;
    const pr = this.core.put(rho);
    const pa = x.kerf_alloc(24);
    try {
      const all = this.f64(3 * n, (at) => x.tet_join_mass_along!(this.handle, pr, at, pa));
      const a = new Float64Array(x.memory.buffer, pa, 3);
      return { mr: [all.subarray(0, n), all.subarray(n, 2 * n), all.subarray(2 * n)], along: [a[0], a[1], a[2]] };
    } finally {
      this.core.free(pr, rho);
      x.kerf_free(pa, 24);
    }
  }

  /** After hold: the unknowns tied (each following those of another part), and the preconditioner's levels. */
  held(): { tied: number; levels: number } {
    this.live();
    const info = this.f64(4, (at) => this.core.x.tet_join_info(this.handle, at));
    return { tied: info[3], levels: this.core.x.tet_join_levels?.(this.handle) ?? 0 };
  }

  /** Holds the unknowns marked 1 (3 a node), ties the rest where the parts touch, and builds the preconditioner. */
  hold(held: Uint8Array) {
    this.live();
    const p = this.core.put(held);
    try {
      if (!this.core.x.tet_join_hold(this.handle, p)) throw new Error("the finite element core no longer holds this joined model");
    } finally {
      this.core.free(p, held);
    }
  }

  /** Tᵀ·K·T·x, not masked: on a held unknown, the force that holds it (a tied one's nothing). */
  apply(x: Float64Array): Float64Array {
    this.live();
    const px = this.core.put(x);
    try {
      return this.f64(x.length, (at) => this.core.x.tet_join_apply(this.handle, px, at));
    } finally {
      this.core.free(px, x);
    }
  }

  /** Loads with those on tied nodes handed to the nodes they follow (Tᵀ·b). */
  fold(b: Float64Array): Float64Array {
    this.live();
    const pb = this.core.put(b);
    try {
      return this.f64(b.length, (at) => this.core.x.tet_join_fold(this.handle, pb, at));
    } finally {
      this.core.free(pb, b);
    }
  }

  /**
   * Solves on the free unknowns from x0 (the held ones' set values), reporting each iteration: the movements, the tied
   * ones' from those they follow. Stopped where giveUp says so (the movements then as far as they got).
   */
  solve(
    b: Float64Array,
    x0: Float64Array | null,
    opts: { tol?: number; maxIter?: number; onIter?: (it: number, rel: number) => void; giveUp?: (it: number, rel: number) => boolean } = {},
  ): { u: Float64Array; stats: SolveStats } {
    this.live();
    const x = this.core.x;
    const pb = this.core.put(b);
    const px = this.core.put(x0);
    const st = x.kerf_alloc(32);
    const history: number[] = [];
    try {
      if (!x.tet_join_start(this.handle, pb, px, opts.tol ?? 1e-6, opts.maxIter ?? 1000)) throw new Error("the joined model has no supports set (hold) or is gone");
      const state = () => {
        x.tet_join_state(this.handle, st, 0);
        const o = new Float64Array(x.memory.buffer, st, 4);
        return { it: o[0], rel: o[1], converged: o[2] === 1 };
      };
      let seen = 0;
      for (;;) {
        const more = x.tet_join_step(this.handle, 1);
        const s = state();
        if (s.it > seen) {
          seen = s.it;
          history.push(s.rel);
          opts.onIter?.(s.it, s.rel);
          if (opts.giveUp?.(s.it, s.rel)) break;
        }
        if (!more) break;
      }
      const s = state();
      const u = this.f64(b.length, (at) => x.tet_join_state(this.handle, st, at));
      return { u, stats: { iterations: s.it, residual: s.rel, converged: s.converged, history } };
    } finally {
      x.kerf_free(st, 32);
      this.core.free(pb, b);
      this.core.free(px, x0);
    }
  }

  /** Whether the core can join thin walls and frame members to the parts (attachWalls). */
  get canWall(): boolean {
    return !!this.core.x.tet_join_walls;
  }

  /**
   * Joins thin walls and frame members (`walls`, made by FeCore.shells and not held) to the parts, before hold: where
   * a wall node rests on a part (`spots`), it follows the part as a rigid body there (crates/kerf-fe tet::walls), and
   * the rest of the walls are solved with each step of the parts' solve. The walls' own supports `held` (6 a node) at
   * `vals`, their loads `f`, and entries as ShellCore.hold takes them. Returns −1 when joined (the ShellCore is lent
   * to this model till detachWalls), or a wall freedom nothing holds (6·node + freedom; the walls stay as they were).
   */
  attachWalls(walls: ShellCore, pos: Float64Array, spots: WallSpot[], held: Uint8Array, vals: Float64Array, f: Float64Array, idx: Uint32Array, val: Float64Array): number {
    this.live();
    const x = this.core.x;
    if (!x.tet_join_walls) throw new Error("the finite element core cannot join walls to parts");
    const rec: number[] = [];
    for (const s of spots) {
      if ("pts" in s) {
        rec.push(1, s.node, s.pts.length);
        for (const p of s.pts) rec.push(p[0], p[1], p[2]);
        rec.push(...s.w);
      } else rec.push(0, s.node, ...s.a, ...s.b, s.ends ? 1 : 0, ...(s.ends ? [...s.ends[0], ...s.ends[1]] : [0, 0, 0, 0, 0, 0]));
    }
    const sp = Float64Array.from(rec);
    const ins: (Numbers | null)[] = [pos, sp.length ? sp : null, held, vals, f, idx.length ? idx : null, val.length ? val : null];
    const at = ins.map((a) => this.core.put(a));
    try {
      const r = x.tet_join_walls(this.handle, walls.handle, at[0], at[1], spots.length, at[2], at[3], at[4], val.length, at[5], at[6]);
      if (r < 0) throw new Error("the finite element core no longer holds this joined model or these walls");
      if (r > 0) return r - 1;
      walls.lend(this);
      this.lent = walls;
      return -1;
    } finally {
      ins.forEach((a, k) => this.core.free(at[k], a));
    }
  }

  /** The walls joined (attachWalls), or null. */
  lent: ShellCore | null = null;

  /**
   * Where each point (3 a point) would rest on the parts, as a member's footprint point does (attachWalls), of faces
   * as near (at an edge) the one whose normal lies most along the point's way (3 a point, or null): 5 numbers a
   * point, the part (its place in parts; −1: none), how far it is from where it rests (mm), and the outward normal of
   * the face it rests on (0 inside a part). Null where the core cannot say.
   */
  probe(pts: Float64Array, ways: Float64Array | null): Float64Array | null {
    this.live();
    const x = this.core.x;
    if (!x.tet_join_probe) return null;
    const n = pts.length / 3;
    if (!n) return new Float64Array(0);
    const at = this.core.put(pts);
    const aw = this.core.put(ways);
    try {
      return this.f64(5 * n, (o) => x.tet_join_probe!(this.handle, at, aw, n, o));
    } finally {
      this.core.free(at, pts);
      this.core.free(aw, ways);
    }
  }

  /** The wall nodes that rest on the parts: the node, the part (its place in parts), how far the point it follows is from where it rests (mm), and whether it rests inside the part rather than on its face. */
  wallRests(): { node: number; part: number; gap: number; inside: boolean }[] {
    this.live();
    const x = this.core.x;
    if (!this.lent || !x.tet_join_wall_info || !x.tet_join_wall_rests) return [];
    const info = this.f64(3, (at) => x.tet_join_wall_info!(this.handle, at));
    const n = info[0];
    const r = n ? this.f64(4 * n, (at) => x.tet_join_wall_rests!(this.handle, at)) : new Float64Array(0);
    return Array.from({ length: n }, (_, i) => ({ node: r[4 * i], part: r[4 * i + 1], gap: r[4 * i + 2], inside: r[4 * i + 3] === 1 }));
  }

  /** The walls' movement (6 a wall node) for the parts' movement u (as solve gives it). */
  wallMoves(u: Float64Array): Float64Array {
    this.live();
    const w = this.lent;
    if (!w || !this.core.x.tet_join_wall_moves) throw new Error("no walls are joined to this model");
    const pu = this.core.put(u);
    try {
      return this.f64(6 * w.nodes, (at) => this.core.x.tet_join_wall_moves!(this.handle, pu, at));
    } finally {
      this.core.free(pu, u);
    }
  }

  /** Gives the walls back to their ShellCore (held as they were joined: their supports and the freedoms that followed the parts). */
  detachWalls() {
    const w = this.lent;
    if (!w) return;
    this.lent = null;
    try {
      this.core.x.tet_join_unwalls?.(this.handle);
    } finally {
      w.lend(null);
    }
  }

  drop() {
    if (this.dropped) return;
    this.dropped = true;
    joinsLive--;
    try {
      // (the walls go back to their ShellCore first)
      this.detachWalls();
      this.core.x.tet_join_drop(this.handle);
    } catch {
      // (a core that stopped on an error holds nothing worth giving back)
    }
  }
}

/** Frame members as FeCore.shells takes them with the walls: each member's two nodes, and its stiffness in world axes (144 numbers a member, row-major, its first node's six freedoms then its second's). */
export interface ShellBars {
  nodes: Uint32Array;
  k: Float64Array;
}

/**
 * Where a wall node may rest on a joined model's parts (JoinedTets.attachWalls): a wall's node, with its fibre through
 * the wall from one face (a) to the other (b) and, on the wall's outline, its share of the wall's edge (from one end
 * to the other); or a member's end, with its section's footprint (points and their weights).
 */
export type WallSpot = { node: number; a: P3; b: P3; ends?: [P3, P3] } | { node: number; pts: P3[]; w: number[] };
type P3 = [number, number, number];

/** Numbers a triangle's section takes in FeCore.shells. */
export const SHELL_SECTION = 29;

let shellsLive = 0;
/** How many shell models are not given back yet (for the tests: none once a run has ended). */
export const shellModelsLive = () => shellsLive;

/**
 * A study's thin walls in the finite element core: their equations held and factored once (hold), then solved for
 * each load, and each triangle's strains, the forces at the nodes and the stiffness against buckling read back.
 * Vectors are 6 numbers a node (three moves, three turns). drop() gives it back.
 */
export class ShellCore {
  private dropped = false;
  /** the joined model this is lent to (its equations are there till it gives them back) */
  private lentTo: JoinedTets | null = null;
  /** the scale held freedoms and joins take: the triangles' mean stiffness along their moves */
  readonly scale: number;
  /** the factor's supernodes, its numbers, and the multiplications its making takes */
  readonly factor: { supernodes: number; numbers: number; work: number };

  constructor(
    private core: FeCore,
    readonly handle: number,
    readonly nodes: number,
    readonly triangles: number,
  ) {
    shellsLive++;
    const o = this.f64(4, (at) => core.x.shell_info(handle, at));
    this.scale = o[0];
    this.factor = { supernodes: o[1], numbers: o[2], work: o[3] };
  }

  private live() {
    if (this.dropped) throw new Error("this shell model was given back");
    if (this.lentTo) throw new Error("this shell model is joined to parts (JoinedTets.attachWalls) till they give it back");
  }

  /** (for JoinedTets) */
  lend(to: JoinedTets | null) {
    this.lentTo = to;
  }

  private f64(n: number, f: (at: number) => number): Float64Array {
    const x = this.core.x;
    const at = x.kerf_alloc(8 * Math.max(1, n));
    try {
      if (!f(at)) throw new Error("the finite element core no longer holds this shell model");
      return new Float64Array(x.memory.buffer, at, n).slice();
    } finally {
      x.kerf_free(at, 8 * Math.max(1, n));
    }
  }

  /** with `a` copied in for the call */
  private with<T>(a: Numbers, f: (at: number) => T): T {
    const p = this.core.put(a);
    try {
      return f(p);
    } finally {
      this.core.free(p, a);
    }
  }

  /** each freedom's stiffness from the triangles alone */
  diag(): Float64Array {
    this.live();
    return this.f64(6 * this.nodes, (at) => this.core.x.shell_diag(this.handle, at));
  }

  /**
   * Holds the freedoms marked 1 (6 a node), adds the entries (4 numbers each in idx: node a, its freedom, node b,
   * its freedom; val at (a, b) and its mirror) and factors. Returns −1, or the first freedom with nothing to stop it
   * (6·node + freedom).
   */
  hold(fixed: Uint8Array, idx: Uint32Array, val: Float64Array): number {
    this.live();
    const x = this.core.x;
    const pf = this.core.put(fixed);
    const pi = this.core.put(idx.length ? idx : null);
    const pv = this.core.put(val.length ? val : null);
    try {
      const r = x.shell_hold(this.handle, pf, val.length, pi, pv);
      if (r === -2) throw new Error("the finite element core no longer holds this shell model");
      return r;
    } finally {
      this.core.free(pf, fixed);
      this.core.free(pi, idx.length ? idx : null);
      this.core.free(pv, val.length ? val : null);
    }
  }

  /** what holding the held freedoms at `vals` puts on the free ones */
  heldLoad(vals: Float64Array): Float64Array {
    this.live();
    return this.with(vals, (p) => this.f64(6 * this.nodes, (at) => this.core.x.shell_held_load(this.handle, p, at)));
  }

  /** solves the held equations for x, in place */
  solve(x: Float64Array) {
    this.live();
    const c = this.core.x;
    const p = this.core.put(x);
    try {
      if (!c.shell_solve(this.handle, p)) throw new Error("the shell model is not held yet, or is gone");
      x.set(new Float64Array(c.memory.buffer, p, x.length));
    } finally {
      this.core.free(p, x);
    }
  }

  /** the forces the triangles carry at the nodes, K·u */
  internal(u: Float64Array): Float64Array {
    this.live();
    return this.with(u, (p) => this.f64(6 * this.nodes, (at) => this.core.x.shell_internal(this.handle, p, at)));
  }

  /** each triangle's [ε_x ε_y γ_xy κ_x κ_y κ_xy] at its corners, then its centre (24 numbers a triangle), on the face its section was given about, in its own axes */
  strains(u: Float64Array): Float64Array {
    this.live();
    return this.with(u, (p) => this.f64(24 * this.triangles, (at) => this.core.x.shell_strains(this.handle, p, at)));
  }

  /** each triangle's axes in the world (9 numbers a triangle, rows x, y, z) */
  frames(): Float64Array {
    this.live();
    return this.f64(9 * this.triangles, (at) => this.core.x.shell_frames(this.handle, at));
  }

  /** the stiffness against buckling under in-plane forces per width (3 a triangle, in its axes) */
  buckling(n: Float64Array) {
    this.live();
    this.with(n, (p) => {
      if (!this.core.x.shell_buckling(this.handle, p)) throw new Error("the finite element core no longer holds this shell model");
    });
  }

  /**
   * Whether the walls stand `lambda` times their loads without buckling: K + λ·Kg positive definite, as it is exactly
   * when no load factor up to λ buckles them (one factor, made and dropped). Null where the core cannot say (an older
   * core, or before hold() and buckling()).
   */
  stands(lambda: number): boolean | null {
    this.live();
    const r = this.core.x.shell_stands?.(this.handle, lambda);
    return r === 1 ? true : r === 0 ? false : null;
  }

  /** y = Kg·x */
  bucklingMul(x: Float64Array, y: Float64Array) {
    this.live();
    y.set(this.with(x, (p) => this.f64(6 * this.nodes, (at) => this.core.x.shell_buckling_mul(this.handle, p, at))));
  }

  /** Whether the core can follow the walls' large-deflection path (imperfect, largePath, largeStrains). */
  get canLarge(): boolean {
    const x = this.core.x;
    return !!x.shell_imperfect && !!x.shell_large_begin && !!x.shell_large_step && !!x.shell_large_state && !!x.shell_large_strains && !!x.shell_large_drop;
  }

  /** Draws the walls off true by amp × shape (6 a node: moves and turns), strain-free; amp 0 draws them as they were. */
  imperfect(shape: Float64Array, amp: number) {
    this.live();
    this.with(shape, (p) => {
      if (!this.core.x.shell_imperfect!(this.handle, p, amp)) throw new Error("the finite element core no longer holds this shell model");
    });
  }

  /** each triangle's strains bent far at the movements u (the slopes' squares on the membrane), as strains() lays them out */
  largeStrains(u: Float64Array): Float64Array {
    this.live();
    return this.with(u, (p) => this.f64(24 * this.triangles, (at) => this.core.x.shell_large_strains!(this.handle, p, at)));
  }

  /**
   * The walls' large-deflection path under the loads b (6 a node; held as hold() holds them), from the walls as drawn
   * now (imperfect): by the load to the factor `first`, then in how far node `ctrl` moves along `dir` (a unit), each
   * step's load factor found with it; to the factor `upto`, until that node has moved `far` mm, or past a collapse.
   * Each step settles to a residual of tol of the loads; at most maxNewton Newton iterations in all (then "cut").
   * onStep after each settled step with its movements (6 a node), for the study to read its stresses; the points'
   * peak and peakAt are what it returns.
   */
  largePath(
    b: Float64Array,
    o: { ctrl: number; dir: V3; first: number; upto: number; far: number; tol?: number; maxNewton?: number; onStep?: (p: LargePoint, u: Float64Array, steps: number) => { value: number; at: V3 } | void },
  ): LargePath {
    this.live();
    const x = this.core.x;
    const t0 = Date.now();
    const dir = Float64Array.from(o.dir);
    const [pb, pd] = [this.core.put(b), this.core.put(dir)];
    let room = LARGE_HEAD + LARGE_POINT * 256;
    let out = x.kerf_alloc(8 * room);
    const n6 = 6 * this.nodes;
    const read = (u = 0) => {
      x.shell_large_state!(this.handle, out, room, u);
      return new Float64Array(x.memory.buffer, out, room).slice();
    };
    const pointOf = (s: Float64Array, k: number): LargePoint => {
      const a = LARGE_HEAD + LARGE_POINT * k;
      return { lam: s[a], along: s[a + 1], moved: [s[a + 2], s[a + 3], s[a + 4]], peak: s[a + 5], peakAt: [s[a + 6], s[a + 7], s[a + 8]] };
    };
    const peaks: { value: number; at: V3 }[] = [{ value: 0, at: [0, 0, 0] }];
    try {
      if (!x.shell_large_begin!(this.handle, pb, o.ctrl, pd, o.first, o.upto, o.far, o.tol ?? 1e-6)) throw new Error("the shell model is not held yet, or is gone");
      let cut = false;
      for (;;) {
        const more = x.shell_large_step!(this.handle, 1);
        let s = read();
        const n = s[6];
        if (n > (room - LARGE_HEAD) / LARGE_POINT) {
          x.kerf_free(out, 8 * room);
          room = LARGE_HEAD + LARGE_POINT * 2 * n;
          out = x.kerf_alloc(8 * room);
          s = read();
        }
        if (n > peaks.length) {
          // a step settled: its movements, for its stresses
          const u = this.f64(n6, (at) => x.shell_large_state!(this.handle, out, room, at));
          const pt = pointOf(s, n - 1);
          const pk = o.onStep?.(pt, u, s[1]);
          peaks.push(pk ?? { value: 0, at: [0, 0, 0] });
        }
        if (!more) break;
        if (s[3] >= (o.maxNewton ?? 300)) {
          cut = true;
          break;
        }
      }
      const s = read();
      const u = this.f64(n6, (at) => x.shell_large_state!(this.handle, out, room, at));
      const n = s[6];
      return {
        end: cut ? "cut" : (LARGE_ENDS[s[0]] ?? "stuck"),
        points: Array.from({ length: n }, (_, k) => ({ ...pointOf(s, k), peak: peaks[k]?.value ?? 0, peakAt: peaks[k]?.at ?? [0, 0, 0] })),
        u,
        steps: s[1],
        rejected: s[2],
        newtons: s[3],
        cgs: s[4],
        redrawn: s[7],
        ms: Date.now() - t0,
      };
    } finally {
      x.kerf_free(out, 8 * room);
      this.core.free(pb, b);
      this.core.free(pd, dir);
      x.shell_large_drop!(this.handle);
    }
  }

  drop() {
    if (this.dropped) return;
    // (lent: the joined model gives it back first)
    this.lentTo?.detachWalls();
    this.dropped = true;
    shellsLive--;
    this.core.x.shell_drop(this.handle);
  }
}
