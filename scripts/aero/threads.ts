// The CPU solver on several threads, for runs from Node (validation and
// long design studies): the lattices and record sums live in shared memory,
// each thread steps a slab of z planes (and a share of each finer level's
// slots, ghosts and filled cells), and they meet at a barrier after every
// phase. Same calls as the solvers in src/analysis/aero/solve.ts.

import { Worker } from "node:worker_threads";
import { availableParallelism } from "node:os";
import { CpuLbm, CpuLevels, levelArrays, type LevelArrays, type LevelShare } from "../../src/analysis/aero/cpu";
import { cellCount, coarseDims, FIELD_AVG, REC_AVG, type LbmCase } from "../../src/analysis/aero/case";
import { MOMENTS, Q } from "../../src/analysis/aero/lattice";
import type { SparseLevel } from "../../src/analysis/aero/levels";
import type { Solver } from "../../src/analysis/aero/solve";

const sab = (n: number) => new Float32Array(new SharedArrayBuffer(Math.max(4, n * 4)));

export class ThreadedCpuSolver implements Solver {
  readonly backend = "cpu" as const;
  msPerStep = 0;
  private main: CpuLbm;
  /** the box with its finer levels, when it has any (on the same shared arrays) */
  private levels: CpuLevels | null;
  private workers: Worker[] = [];
  private avg = false;
  private steps = 0;
  private fieldSamples = 0;
  private shared: { A: Float32Array; B: Float32Array; recForce: Float32Array; recAvg: Float32Array; recSlip: Float32Array; field: Float32Array; M: Float32Array };
  private fineShared: LevelArrays[];

  constructor(
    readonly c: LbmCase,
    workerFile: string,
    threads = availableParallelism(),
    fine: SparseLevel[] = [],
  ) {
    const N = cellCount(c);
    const [cx, cy, cz] = coarseDims(c);
    const R = c.rec.count;
    this.shared = { A: sab(Q * N), B: sab(Q * N), recForce: sab(3 * R), recAvg: sab(REC_AVG * R), recSlip: sab(3 * R), field: sab(cx * cy * cz * FIELD_AVG), M: sab(c.rec.mom ? 2 * R * MOMENTS : 0) };
    this.fineShared = fine.map((L) => levelArrays(L, sab));
    this.levels = fine.length ? new CpuLevels(c, fine, { box: this.shared, fine: this.fineShared }) : null;
    this.main = this.levels ? this.levels.box : new CpuLbm(c, this.shared);
    if (this.levels) this.levels.initShared();
    else this.main.init();
    const ctrl = new Int32Array(new SharedArrayBuffer(8));
    const T = Math.max(1, Math.min(threads, c.nz));
    const part = (n: number, t: number): [number, number] => [Math.round((t * n) / T), Math.round(((t + 1) * n) / T)];
    for (let t = 0; t < T; t++) {
      const share: LevelShare = {
        z: part(c.nz, t),
        slots: fine.map((L) => part(L.blocks.length / 3, t)),
        ghosts: fine.map((L) => part(L.ghosts.length, t)),
        fill: fine.map((L) => part(L.fill.length, t)),
        deep: fine.map((L) => part(L.deep.length, t)),
      };
      this.workers.push(new Worker(workerFile, { workerData: { c, shared: this.shared, ctrl, z: share.z, Z: part(cz, t), threads: T, fine, fineShared: this.fineShared, share } }));
    }
  }

  private send(msg: object): Promise<void> {
    return Promise.all(
      this.workers.map(
        (w) =>
          new Promise<void>((res, rej) => {
            const done = (m: unknown) => {
              w.off("error", rej);
              res(m as undefined);
            };
            w.once("message", done);
            w.once("error", rej);
            w.postMessage(msg);
          }),
      ),
    ).then(() => undefined);
  }

  async run(steps: number, fieldEvery: number) {
    const t0 = performance.now();
    await this.send({ cmd: "run", steps, fieldEvery, avg: this.avg, base: this.steps });
    const ms = (performance.now() - t0) / Math.max(1, steps);
    this.msPerStep = this.msPerStep ? 0.7 * this.msPerStep + 0.3 * ms : ms;
    for (let s = 1; s <= steps; s++) if (fieldEvery > 0 && this.avg && (this.steps + s) % fieldEvery === 0) this.fieldSamples++;
    if (this.avg) this.main.avgSteps += steps;
    this.steps += steps;
    // keep the main view of the lattices on the latest one, and its step counts with the threads'
    if (steps % 2) [this.main.A, this.main.B] = [this.main.B, this.main.A];
    this.main.steps += steps;
    for (const f of this.levels?.fine ?? []) {
      const n = steps * 2 ** f.L.level;
      if (n % 2) [f.A, f.B] = [f.B, f.A];
      f.steps += n;
      if (this.avg) f.avgSteps += n;
    }
  }

  setAveraging(on: boolean) {
    this.avg = on;
  }

  resetAverages() {
    this.shared.recAvg.fill(0);
    this.shared.field.fill(0);
    this.main.avgSteps = 0;
    this.fieldSamples = 0;
    for (const f of this.levels?.fine ?? []) f.resetAverages();
  }

  async forces() {
    return this.levels ? this.levels.partForces() : this.main.partForces();
  }

  async averages() {
    const fine = this.levels?.fine.map((f) => ({ rec: f.recAvg.slice(), avgSteps: f.avgSteps }));
    return { rec: this.shared.recAvg.slice(), field: this.shared.field.slice(), avgSteps: this.main.avgSteps, fieldSamples: this.fieldSamples, fine };
  }

  async snapshot() {
    this.levels?.fillCovered();
    const keep = this.shared.field.slice();
    this.shared.field.fill(0);
    this.main.sampleField();
    const out = this.shared.field.slice();
    this.shared.field.set(keep);
    return out;
  }

  async slice(y: number) {
    this.levels?.fillCovered();
    const { nx, nz } = this.c;
    const out = new Float32Array(nx * nz);
    for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) out[x + nx * z] = Math.hypot(...this.main.cell(x, Math.round(y), z).u) / Math.hypot(...this.c.u);
    return out;
  }

  dispose() {
    for (const w of this.workers) void w.terminate();
  }
}
