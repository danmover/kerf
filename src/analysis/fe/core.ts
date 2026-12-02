// The finite element core in Rust (crates/kerf-fe), loaded as WebAssembly from the same module as the geometry core
// (src/geom/kerf_geom.wasm): the multigrid hierarchy and the conjugate gradient solve of solver.ts, sum for sum, so
// the two give the same numbers to the last bit (tests/feCore.test.ts holds them to it). A model's grids are copied
// in once and kept under a handle; vectors go in and out through two buffers of its own.

import type { ElementMatrices } from "./element";
import type { NodeSprings, SolveStats } from "./solver";
import { instantiateThreaded, type ThreadStart } from "./threads";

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

type Numbers = Float64Array | Float32Array | Uint8Array | Int16Array | Uint32Array | Int32Array;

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
