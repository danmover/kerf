/// <reference types="@webgpu/types" />
// The airflow solver on the GPU through WebGPU: buffers for two lattices,
// the cell flags, the boundary records and their outputs, and the pipelines
// for a step, the per-part force sums, the averaged field and start-up.
// Steps ping-pong between the lattices; work is submitted in batches sized
// to a few tens of milliseconds so the rest of the app keeps drawing. Finer
// levels of cells near the walls (levels.ts) live on the same device, each
// stepped twice per step of the level above with the hand-over between.

import { REC_AVG, FIELD_AVG, cellCount, coarseDims, startAt, type LbmCase, type Records } from "./case";
import {
  BLOCK_WORDS,
  CLEAR_SUMS_KERNEL,
  MAX_PARTS,
  MODE_AVERAGE,
  MODE_PX,
  MODE_PY,
  MODE_PZ,
  MODE_WALL,
  PARAMS_BYTES,
  REC_LAMINAR,
  REC_MOMENTS,
  REC_OUT,
  REC_PART,
  REC_WORDS,
  REDUCE_KERNEL,
  WORKGROUP,
  bulkKernel,
  deepKernel,
  fieldKernel,
  handKernel,
  initKernel,
  sliceKernel,
  stepKernel,
} from "./kernels";
import { toHalf } from "./half";
import { equilibrium } from "./cpu";
import { blockXyz, type SparseLevel } from "./levels";
import { COVERED, CX, CY, CZ, FARFIELD, FLUID, INDEX_SHIFT, MOMENTS, Q, SOLID, TYPE_MASK } from "./lattice";

export class GpuError extends Error {}

/** Bytes per cell the solver needs on the GPU (two lattices, flags), for sizing a grid. */
export const gpuBytesPerCell = (half: boolean) => 2 * 19 * (half ? 2 : 4) + 4;

/** The WebGPU adapter and the largest buffers it allows, or null where WebGPU is missing or blocked. */
export async function gpuAdapter(): Promise<GPUAdapter | null> {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  if (!nav?.gpu) return null;
  try {
    return await nav.gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch {
    return null;
  }
}

/** Adapters a solver has taken its device from. */
const used = new WeakSet<GPUAdapter>();

/** The most cells one lattice can hold on this adapter (each half of a lattice is one storage binding). */
export function gpuCellLimit(a: GPUAdapter, half: boolean): number {
  const bind = Math.min(a.limits.maxStorageBufferBindingSize, a.limits.maxBufferSize);
  return Math.floor(bind / (10 * (half ? 2 : 4)));
}

export class GpuLbm {
  readonly N: number;
  readonly NP: number;
  private A: GPUBuffer[];
  private B: GPUBuffer[];
  private flags: GPUBuffer;
  private recs: GPUBuffer;
  private recOut: GPUBuffer;
  private far: GPUBuffer;
  private partF: GPUBuffer;
  private field: GPUBuffer;
  private params: GPUBuffer;
  private paramData: ArrayBuffer;
  /** the step: bulkPipe over every storage unit, then wallPipe over the units it leaves (wallUnits) */
  private bulkPipe: GPUComputePipeline;
  private wallPipe: GPUComputePipeline;
  private wallCount: number;
  private reducePipe: GPUComputePipeline;
  private fieldPipe: GPUComputePipeline;
  private clearPipe: GPUComputePipeline;
  private clearGroup: GPUBindGroup;
  /** step bind groups, A→B and B→A: the bulk's and the wall list's */
  private bulkGroups: GPUBindGroup[];
  private wallGroups: GPUBindGroup[];
  private fieldGroups: GPUBindGroup[];
  private reduceGroup: GPUBindGroup;
  /** which lattice the next step reads: A (0) or B (1) */
  parity = 0;
  private mode = 0;
  /** the finer levels near the walls, first (inside the box) to finest */
  readonly fine: GpuLevel[] = [];
  /** the step uniforms (V.mslot: where this step's moments go) by parity, and the levels' pipelines */
  private stepUni: GPUBuffer[];
  private kit?: LevelKit;
  avgSteps = 0;
  fieldSamples = 0;
  steps = 0;
  /** milliseconds per step, measured */
  msPerStep = 0;
  private lost = false;
  private uNow: [number, number, number];

  private constructor(
    readonly device: GPUDevice,
    readonly c: LbmCase,
    readonly half: boolean,
    levels: SparseLevel[] = [],
  ) {
    this.N = cellCount(c);
    if (half && c.nx % 2) throw new GpuError("the half-precision lattice needs an even number of cells along x");
    this.NP = half ? this.N / 2 : this.N;
    const d = device;
    const latt = () => [0, 1].map((k) => d.createBuffer({ size: Math.max(16, (k ? 9 : 10) * this.NP * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
    this.A = latt();
    this.B = latt();
    this.flags = this.upload(c.flags, GPUBufferUsage.STORAGE);
    // the records, then the units the wall kernel steps
    const units = wallUnits(c.flags, half, [c.nx, c.ny, c.nz]);
    this.wallCount = units.length - 1;
    this.recs = this.upload(withList(c.rec, units), GPUBufferUsage.STORAGE);
    this.recOut = d.createBuffer({ size: recOutBytes(c.rec), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.far = this.upload(c.far?.length ? c.far : new Float32Array(4), GPUBufferUsage.STORAGE);
    this.partF = d.createBuffer({ size: Math.max(16, c.parts.length * 16), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const [cx, cy, cz] = coarseDims(c);
    this.field = d.createBuffer({ size: Math.max(16, cx * cy * cz * FIELD_AVG * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.uNow = [...c.u];
    this.paramData = new ArrayBuffer(PARAMS_BYTES);
    this.params = d.createBuffer({ size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.mode = (c.periodic[0] ? MODE_PX : 0) | (c.periodic[1] ? MODE_PY : 0) | (c.periodic[2] ? MODE_PZ : 0) | (c.wallModel ? MODE_WALL : 0);
    this.writeParams();

    const mod = (code: string) => d.createShaderModule({ code });
    this.bulkPipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(bulkKernel(half)), entryPoint: "main" } });
    this.wallPipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(stepKernel(half, false, true)), entryPoint: "main" } });
    this.reducePipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(REDUCE_KERNEL), entryPoint: "main" } });
    this.fieldPipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(fieldKernel(half)), entryPoint: "main" } });
    this.clearPipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(CLEAR_SUMS_KERNEL), entryPoint: "main" } });
    const initPipe = d.createComputePipeline({ layout: "auto", compute: { module: mod(initKernel(half)), entryPoint: "main" } });

    const ent = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    // a step from parity p leaves its moments in slot p ^ 1 (the state after step t at t & 1, as on the CPU)
    this.stepUni = [1, 0].map((m) => this.upload(new Uint32Array([m, 0, 0, 0]), GPUBufferUsage.UNIFORM));
    const lattices = (src: GPUBuffer[], dst: GPUBuffer[]) => [ent(0, this.params), ent(1, src[0]), ent(2, src[1]), ent(3, dst[0]), ent(4, dst[1]), ent(5, this.flags), ent(8, this.far)];
    this.bulkGroups = [0, 1].map((p) => d.createBindGroup({ layout: this.bulkPipe.getBindGroupLayout(0), entries: p ? lattices(this.B, this.A) : lattices(this.A, this.B) }));
    this.wallGroups = !this.wallCount
      ? []
      : [0, 1].map((p) =>
          d.createBindGroup({
            layout: this.wallPipe.getBindGroupLayout(0),
            entries: (p ? lattices(this.B, this.A) : lattices(this.A, this.B)).concat([ent(6, this.recs), ent(7, this.recOut), ent(9, this.stepUni[p])]),
          }),
        );
    const fieldGroup = (src: GPUBuffer[]) => d.createBindGroup({ layout: this.fieldPipe.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, src[0]), ent(2, src[1]), ent(5, this.flags), ent(6, this.field)] });
    // the field is read from the lattice the last step wrote
    this.fieldGroups = [fieldGroup(this.A), fieldGroup(this.B)];
    this.reduceGroup = d.createBindGroup({ layout: this.reducePipe.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, this.recOut), ent(2, this.partF)] });
    this.clearGroup = d.createBindGroup({ layout: this.clearPipe.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, this.recOut)] });

    const enc = d.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(initPipe);
    // the flow to start from: a coarser run's, or the free stream
    const st = c.start;
    const startBuf = this.upload(st ? st.data : new Float32Array(4), GPUBufferUsage.STORAGE);
    const startPar = new ArrayBuffer(32);
    if (st) {
      new Uint32Array(startPar, 0, 4).set([...st.dims, 1]);
      new Float32Array(startPar, 16, 4).set([...st.offset, st.scale]);
    }
    const startUni = this.upload(new Uint8Array(startPar), GPUBufferUsage.UNIFORM);
    pass.setBindGroup(0, d.createBindGroup({ layout: initPipe.getBindGroupLayout(0), entries: [ent(0, this.params), ent(3, this.A[0]), ent(4, this.A[1]), ent(5, this.flags), ent(6, startBuf), ent(7, startUni)] }));
    this.dispatch(pass, this.NP);
    pass.end();
    d.queue.submit([enc.finish()]);
    // the moments the finer levels read first: the start state's, in both slots
    if (c.rec.mom) {
      const fe = new Float64Array(Q);
      const s4 = new Float64Array(4);
      const free = new Float64Array(Q);
      equilibrium(0, c.u[0], c.u[1], c.u[2], free);
      const mom = startMoments(c.rec, (n) => {
        if (!st) return free;
        startAt(st, n % c.nx, Math.floor(n / c.nx) % c.ny, Math.floor(n / (c.nx * c.ny)), s4);
        equilibrium(s4[3], s4[0], s4[1], s4[2], fe);
        return fe;
      });
      d.queue.writeBuffer(this.recOut, c.rec.count * REC_OUT * 4, mom);
    }
    if (levels.length) {
      this.kit = {
        bulk: d.createComputePipeline({ layout: "auto", compute: { module: mod(bulkKernel(half, true)), entryPoint: "main" } }),
        wall: d.createComputePipeline({ layout: "auto", compute: { module: mod(stepKernel(half, true, true)), entryPoint: "main" } }),
        prolong: d.createComputePipeline({ layout: "auto", compute: { module: mod(handKernel(half, "prolong")), entryPoint: "main" } }),
        restrict: d.createComputePipeline({ layout: "auto", compute: { module: mod(handKernel(half, "restrict")), entryPoint: "main" } }),
        deep: d.createComputePipeline({ layout: "auto", compute: { module: mod(deepKernel(half)), entryPoint: "main" } }),
      };
      for (const [l, L] of levels.entries()) {
        const lv = new GpuLevel(d, L, half, this.mode & MODE_WALL ? L.wallModel : false, { ...this.kit, reduce: this.reducePipe, clear: this.clearPipe }, this.stepUni);
        this.fine.push(lv);
        const up = l === 0 ? this.upper() : this.fine[l - 1].upper();
        lv.join(up, this.kit);
      }
    }
    void d.queue.onSubmittedWorkDone().then(() => {
      startBuf.destroy();
      startUni.destroy();
    });
    device.lost.then(() => {
      this.lost = true;
    });
  }

  /** A solver for one case, on a device of its own sized for it. */
  static async create(c: LbmCase, half = true, adapter?: GPUAdapter | null, levels: SparseLevel[] = []): Promise<GpuLbm> {
    const a = adapter ?? (await gpuAdapter());
    if (!a) throw new GpuError("WebGPU is not available");
    if (c.parts.length > MAX_PARTS) throw new GpuError(`at most ${MAX_PARTS} parts can be analysed at once`);
    const N = cellCount(c);
    // the biggest binding: a lattice's half (the box's or a finer level's), a level's record outputs or stencils
    let need = Math.max(10 * (half ? N / 2 : N) * 4, recOutBytes(c.rec));
    for (const L of levels) {
      const n = (L.blocks.length / 3) * 64;
      need = Math.max(need, 10 * (half ? n / 2 : n) * 4, recOutBytes(L.rec), 4 * L.corners.length, 4 * L.children.length);
    }
    if (need > a.limits.maxStorageBufferBindingSize || need > a.limits.maxBufferSize) throw new GpuError(`the grid is too big for this GPU (${Math.round(need / 1e6)} MB per buffer)`);
    const want: GPUDeviceDescriptor = {
      requiredLimits: {
        maxStorageBufferBindingSize: Math.max(need, 134217728),
        maxBufferSize: Math.max(need, 268435456),
        maxStorageBuffersPerShaderStage: 8,
      },
    };
    // an adapter gives one device (browsers now mark it used up after that), and a run makes a solver for each tunnel
    // level: a fresh adapter for each after the first
    let device: GPUDevice;
    try {
      if (used.has(a)) throw new Error("used");
      used.add(a);
      device = await a.requestDevice(want);
    } catch {
      const b = await gpuAdapter();
      if (!b) throw new GpuError("WebGPU is not available");
      try {
        device = await b.requestDevice(want);
      } catch (e) {
        throw new GpuError(`the GPU solver could not start: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const errors: string[] = [];
    device.onuncapturederror = (e) => errors.push(e.error.message);
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    const s = new GpuLbm(device, c, half, levels);
    const oom = await device.popErrorScope();
    const val = await device.popErrorScope();
    if (oom || val) {
      s.dispose();
      throw new GpuError(oom ? "the GPU ran out of memory for this grid" : `the GPU solver could not start: ${val!.message}`);
    }
    return s;
  }

  private upload(data: ArrayBufferView, usage: number): GPUBuffer {
    const size = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
    const b = this.device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
    new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    b.unmap();
    return b;
  }

  private dispatch(pass: GPUComputePassEncoder, threads: number) {
    const groups = Math.ceil(threads / WORKGROUP);
    const x = Math.min(groups, 32768);
    pass.dispatchWorkgroups(x, Math.ceil(groups / x));
  }

  /** The uniform block: grid, relaxation, free stream, part motions and record runs. */
  private writeParams() {
    const c = this.c;
    const u32 = new Uint32Array(this.paramData);
    const f32 = new Float32Array(this.paramData);
    const [cx, cy, cz] = coarseDims(c);
    u32.set([c.nx, c.ny, c.nz, this.NP, this.mode, c.parts.length, c.rec.count, c.coarse]);
    f32.set([c.tau0, 18 * c.cs * c.cs, c.spongeX, c.spongeTau], 8);
    f32.set([this.uNow[0], this.uNow[1], this.uNow[2], (c.tau0 - 0.5) / 3], 12);
    u32.set([cx, cy, cz, 0], 16);
    let o = 20;
    for (const m of c.parts) {
      f32.set([...m.c, 0, ...m.w, 0, ...m.v, 0], o);
      o += 12;
    }
    const ps = 20 + 4 * (3 * MAX_PARTS + 3);
    for (let k = 0; k < c.rec.partStart.length; k++) u32[ps + k] = c.rec.partStart[k];
    this.device.queue.writeBuffer(this.params, 0, this.paramData);
  }


  /** Change the free stream held at the far field (a gust, a ramp). */
  setInflow(u: [number, number, number]) {
    this.uNow = [...u];
    this.writeParams();
    for (const lv of this.fine) lv.setInflow(u);
  }

  /** Average (or stop averaging) the wall forces and the near-wall flow from the next step on. */
  setAveraging(on: boolean) {
    this.mode = on ? this.mode | MODE_AVERAGE : this.mode & ~MODE_AVERAGE;
    this.writeParams();
    for (const lv of this.fine) lv.setAveraging(on);
  }

  get averaging() {
    return (this.mode & MODE_AVERAGE) !== 0;
  }

  /** Run a number of steps, sampling the averaged field every fieldEvery steps while averaging (0: never). */
  async run(steps: number, fieldEvery = 0, budgetMs = 40): Promise<void> {
    let done = 0;
    let batch = this.msPerStep > 0 ? Math.max(1, Math.min(200, Math.floor(budgetMs / this.msPerStep))) : 4;
    while (done < steps) {
      if (this.lost) throw new GpuError("the GPU device was lost (a driver reset or the tab was hidden too long)");
      const n = Math.min(batch, steps - done);
      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      for (let k = 0; k < n; k++) {
        this.encodeStep(pass);
        if (fieldEvery > 0 && this.averaging && this.steps % fieldEvery === 0) {
          this.encodeDeep(pass);
          pass.setPipeline(this.fieldPipe);
          // after a step from A the latest lattice is B (parity now 1): field group 1 reads B
          pass.setBindGroup(0, this.fieldGroups[this.parity]);
          this.dispatch(pass, this.fieldCells);
          this.fieldSamples++;
        }
      }
      pass.end();
      const t0 = performance.now();
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      const ms = (performance.now() - t0) / n;
      this.msPerStep = this.msPerStep ? 0.7 * this.msPerStep + 0.3 * ms : ms;
      done += n;
      batch = Math.max(1, Math.min(200, Math.floor(budgetMs / Math.max(this.msPerStep, 1e-3))));
    }
  }

  /** One step of the box, with its finer levels' steps and hand-overs between. */
  private encodeStep(pass: GPUComputePassEncoder) {
    pass.setPipeline(this.bulkPipe);
    pass.setBindGroup(0, this.bulkGroups[this.parity]);
    this.dispatch(pass, this.NP);
    if (this.wallCount) {
      pass.setPipeline(this.wallPipe);
      pass.setBindGroup(0, this.wallGroups[this.parity]);
      this.dispatch(pass, this.wallCount);
    }
    this.parity ^= 1;
    this.steps++;
    if (this.averaging) this.avgSteps++;
    if (this.fine.length) this.encodeLevel(pass, 0);
  }

  /** Finer level l's two steps for one step of the level above (its ghosts rebuilt before each), then the hand-back. */
  private encodeLevel(pass: GPUComputePassEncoder, l: number) {
    const lv = this.fine[l];
    const up = l === 0 ? this.upper() : this.fine[l - 1].upper();
    const kit = this.kit!;
    const t = up.steps() & 1;
    for (let k = 0; k < 2; k++) {
      if (lv.ghostUnits) {
        pass.setPipeline(kit.prolong);
        pass.setBindGroup(0, lv.prolongGroups[(lv.parity * 2 + k) * 2 + t]);
        this.dispatch(pass, lv.ghostUnits);
      }
      pass.setPipeline(kit.bulk);
      pass.setBindGroup(0, lv.bulkGroups[lv.parity]);
      this.dispatch(pass, lv.NP);
      if (lv.wallCount) {
        pass.setPipeline(kit.wall);
        pass.setBindGroup(0, lv.wallGroups[lv.parity]);
        this.dispatch(pass, lv.wallCount);
      }
      lv.parity ^= 1;
      lv.steps++;
      if (this.averaging) lv.avgSteps++;
      if (l + 1 < this.fine.length) this.encodeLevel(pass, l + 1);
    }
    if (lv.fillUnits) {
      pass.setPipeline(kit.restrict);
      pass.setBindGroup(0, lv.restrictGroups[up.parity() * 2 + (lv.steps & 1)]);
      this.dispatch(pass, lv.fillUnits);
    }
  }

  /** Every level's deep covered cells from the flow below them, finest first: before pictures of the flow. */
  private encodeDeep(pass: GPUComputePassEncoder) {
    for (let l = this.fine.length - 1; l >= 0; l--) {
      const lv = this.fine[l];
      if (!lv.deepUnits) continue;
      const up = l === 0 ? this.upper() : this.fine[l - 1].upper();
      pass.setPipeline(this.kit!.deep);
      pass.setBindGroup(0, lv.deepGroups[up.parity() * 2 + lv.parity]);
      this.dispatch(pass, lv.deepUnits);
    }
  }

  private submitDeep() {
    if (!this.fine.length) return;
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    this.encodeDeep(pass);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  /** The box as the level above its first finer level sees it. */
  private upper(): UpperLevel {
    return { A: this.A, B: this.B, NP: this.NP, recOut: this.recOut, nRec: this.c.rec.count, tau0: this.c.tau0, cs: this.c.cs, parity: () => this.parity, steps: () => this.steps };
  }

  private get fieldCells() {
    const [cx, cy, cz] = coarseDims(this.c);
    return cx * cy * cz;
  }

  /** Instantaneous force on each part from the last step, lattice units (3 per part). */
  async partForces(): Promise<Float64Array> {
    const nP = this.c.parts.length;
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.reducePipe);
    pass.setBindGroup(0, this.reduceGroup);
    if (nP) pass.dispatchWorkgroups(nP);
    for (const lv of this.fine) {
      pass.setBindGroup(0, lv.reduceGroup);
      if (nP) pass.dispatchWorkgroups(nP);
    }
    pass.end();
    // the box's sums and each level's after them, read at once
    const bytes = nP * 16;
    const st = this.device.createBuffer({ size: Math.max(16, bytes * (1 + this.fine.length)), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    if (nP) for (const [k, b] of [this.partF, ...this.fine.map((lv) => lv.partF)].entries()) enc.copyBufferToBuffer(b, 0, st, k * bytes, bytes);
    this.device.queue.submit([enc.finish()]);
    await st.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(st.getMappedRange().slice(0));
    st.unmap();
    st.destroy();
    const out = new Float64Array(nP * 3);
    // each finer level's forces in the box's units: a quarter per level (cells half the size, the same speed)
    for (let l = 0; l <= this.fine.length; l++)
      for (let p = 0; p < nP; p++) for (let j = 0; j < 3; j++) out[3 * p + j] += 4 ** -l * raw[l * 4 * nP + 4 * p + j];
    return out;
  }

  /** The averaged wall data (REC_AVG floats per record) and field (FIELD_AVG per coarse cell) summed so far. */
  async averages(): Promise<{ rec: Float32Array; field: Float32Array; avgSteps: number; fieldSamples: number; fine?: { rec: Float32Array; avgSteps: number }[] }> {
    // the record sums of the box and of each finer level (REC_AVG floats per record, from REC_OUT)
    const sums = async (buf: GPUBuffer, R: number) => {
      const raw = R ? await this.read(buf, R * REC_OUT * 4) : new Float32Array(0);
      const rec = new Float32Array(R * REC_AVG);
      for (let r = 0; r < R; r++) for (let k = 0; k < 7; k++) rec[r * REC_AVG + k] = raw[r * REC_OUT + 4 + k];
      return rec;
    };
    const rec = await sums(this.recOut, this.c.rec.count);
    const field = await this.read(this.field, this.fieldCells * FIELD_AVG * 4);
    const fine = this.fine.length ? await Promise.all(this.fine.map(async (lv) => ({ rec: await sums(lv.recOut, lv.L.rec.count), avgSteps: lv.avgSteps }))) : undefined;
    return { rec, field, avgSteps: this.avgSteps, fieldSamples: this.fieldSamples, fine };
  }

  /** Start the averages again (after the flow has settled, or for another yaw). */
  resetAverages() {
    const enc = this.device.createCommandEncoder();
    if (this.c.rec.count) {
      const pass = enc.beginComputePass();
      pass.setPipeline(this.clearPipe);
      pass.setBindGroup(0, this.clearGroup);
      this.dispatch(pass, this.c.rec.count);
      pass.end();
    }
    for (const lv of this.fine) {
      if (!lv.L.rec.count) continue;
      const pass = enc.beginComputePass();
      pass.setPipeline(this.clearPipe);
      pass.setBindGroup(0, lv.clearGroup);
      this.dispatch(pass, lv.L.rec.count);
      pass.end();
      lv.avgSteps = 0;
    }
    enc.clearBuffer(this.field);
    this.device.queue.submit([enc.finish()]);
    this.avgSteps = 0;
    this.fieldSamples = 0;
  }

  /** The instantaneous flow on the coarse grid (velocity, density change, |u|² per block), for eddies and a live view. */
  async snapshot(): Promise<Float32Array> {
    const avg = this.averaging;
    if (avg) this.setAveraging(false);
    const tmp = this.device.createBuffer({ size: this.field.size, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const enc = this.device.createCommandEncoder();
    // copy the sums aside, write the snapshot over the field, read it, and put the sums back
    enc.copyBufferToBuffer(this.field, 0, tmp, 0, this.field.size);
    const pass = enc.beginComputePass();
    this.encodeDeep(pass);
    pass.setPipeline(this.fieldPipe);
    pass.setBindGroup(0, this.fieldGroups[this.parity]);
    this.dispatch(pass, this.fieldCells);
    pass.end();
    const out = await this.read(this.field, this.fieldCells * FIELD_AVG * 4, enc);
    const enc2 = this.device.createCommandEncoder();
    enc2.copyBufferToBuffer(tmp, 0, this.field, 0, this.field.size);
    this.device.queue.submit([enc2.finish()]);
    tmp.destroy();
    if (avg) this.setAveraging(true);
    return out;
  }

  private sliceKit?: { pipe: GPUComputePipeline; out: GPUBuffer; uni: GPUBuffer; groups: GPUBindGroup[] };

  /** Speed as a share of the free stream on the plane y (nx × nz, x fastest; −1 in solids), for the live view. */
  async slice(y: number): Promise<Float32Array> {
    const { nx, nz } = this.c;
    const d = this.device;
    if (!this.sliceKit) {
      const pipe = d.createComputePipeline({ layout: "auto", compute: { module: d.createShaderModule({ code: sliceKernel(this.half) }), entryPoint: "main" } });
      const out = d.createBuffer({ size: Math.max(16, nx * nz * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const uni = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const ent = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
      const groups = [this.A, this.B].map((src) =>
        d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, src[0]), ent(2, src[1]), ent(5, this.flags), ent(6, out), ent(7, uni)] }),
      );
      this.sliceKit = { pipe, out, uni, groups };
    }
    const k = this.sliceKit;
    d.queue.writeBuffer(k.uni, 0, new Uint32Array([Math.min(this.c.ny - 1, Math.max(0, Math.round(y))), 0, 0, 0]));
    const enc = d.createCommandEncoder();
    const pass = enc.beginComputePass();
    this.encodeDeep(pass);
    pass.setPipeline(k.pipe);
    // the latest lattice: A after an even number of steps, B after an odd
    pass.setBindGroup(0, k.groups[this.parity]);
    this.dispatch(pass, nx * nz);
    pass.end();
    return this.read(k.out, nx * nz * 4, enc);
  }

  /**
   * The latest populations as plain floats, Q per cell in SoA order (tests: compare with the CPU solver): the box's,
   * or finer level l's (1: the first). With deep set, every level's deep covered cells are filled first.
   */
  async populations(l = 0, deep = false): Promise<Float32Array> {
    if (deep) this.submitDeep();
    const lv = l ? this.fine[l - 1] : null;
    const src = (lv ? lv.parity : this.parity) ? (lv ? lv.B : this.B) : lv ? lv.A : this.A;
    const N = lv ? lv.N : this.N;
    const NP = lv ? lv.NP : this.NP;
    const out = new Float32Array(19 * N);
    for (const [k, buf] of src.entries()) {
      const dirs = k ? 9 : 10;
      const raw = await this.read(buf, dirs * NP * 4);
      for (let i = 0; i < dirs; i++) {
        const dir = k * 10 + i;
        if (!this.half) out.set(raw.subarray(i * N, (i + 1) * N), dir * N);
        else {
          const w = new Uint32Array(raw.buffer, raw.byteOffset + i * NP * 4, NP);
          for (let p = 0; p < NP; p++) {
            out[dir * N + 2 * p] = fromHalf(w[p] & 0xffff);
            out[dir * N + 2 * p + 1] = fromHalf(w[p] >>> 16);
          }
        }
      }
    }
    return out;
  }

  private async read(buf: GPUBuffer, bytes: number, enc = this.device.createCommandEncoder()): Promise<Float32Array> {
    const size = Math.max(16, Math.ceil(bytes / 4) * 4);
    const st = this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyBufferToBuffer(buf, 0, st, 0, size);
    this.device.queue.submit([enc.finish()]);
    await st.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(st.getMappedRange().slice(0, bytes));
    st.unmap();
    st.destroy();
    return out;
  }

  dispose() {
    for (const lv of this.fine) lv.dispose();
    for (const b of [...this.A, ...this.B, this.flags, this.recs, this.recOut, this.far, this.partF, this.field, this.params, ...this.stepUni]) b.destroy();
    this.sliceKit?.out.destroy();
    this.sliceKit?.uni.destroy();
    this.device.destroy();
  }
}

/** Boundary records as the kernel reads them: REC_WORDS u32 per record, halves packed in pairs. */
export function packRecords(rec: Records): Uint32Array {
  const R = rec.count;
  const out = new Uint32Array(Math.max(1, R) * REC_WORDS);
  const pk = (a: number, b: number) => (toHalf(a) | (toHalf(b) << 16)) >>> 0;
  for (let r = 0; r < R; r++) {
    const o = r * REC_WORDS;
    for (let k = 0; k < 9; k++) out[o + k] = pk(rec.q[r * 18 + 2 * k], rec.q[r * 18 + 2 * k + 1]);
    out[o + 9] = pk(rec.nrm[3 * r], rec.nrm[3 * r + 1]);
    out[o + 10] = pk(rec.nrm[3 * r + 2], rec.dist[r]);
    out[o + 11] = ((rec.part[r] & REC_PART) | (rec.mom?.[r] ? REC_MOMENTS : 0) | (rec.laminar?.[r] ? REC_LAMINAR : 0) | (toHalf(rec.phi[r]) << 16)) >>> 0;
  }
  return out;
}

/** Bytes of a level's record outputs: REC_OUT floats per record, then two slots of moments where records write them. */
const recOutBytes = (rec: Records) => Math.max(16, 4 * rec.count * (REC_OUT + (rec.mom ? 2 * MOMENTS : 0)));

/**
 * Moments (density change and velocity, no strain) of the records that write them, in both slots, from the start
 * state at each one's cell.
 */
function startMoments(rec: Records, start: (n: number) => Float64Array): Float32Array<ArrayBuffer> {
  const R = rec.count;
  const M = new Float32Array(2 * R * MOMENTS);
  for (let r = 0; r < R; r++) {
    if (!rec.mom?.[r]) continue;
    const f = start(rec.cell[r]);
    let d = 0,
      jx = 0,
      jy = 0,
      jz = 0;
    for (let i = 0; i < Q; i++) {
      // as the CPU sums them, from its 32-bit lattice
      const v = Math.fround(f[i]);
      d += v;
      jx += CX[i] * v;
      jy += CY[i] * v;
      jz += CZ[i] * v;
    }
    for (const t of [0, 1]) M.set([d, jx / (1 + d), jy / (1 + d), jz / (1 + d)], (t * R + r) * MOMENTS);
  }
  return M;
}

/** The finer levels' pipelines: the step's two parts and the hand-over. */
interface LevelKit {
  bulk: GPUComputePipeline;
  wall: GPUComputePipeline;
  prolong: GPUComputePipeline;
  restrict: GPUComputePipeline;
  deep: GPUComputePipeline;
}

/**
 * The storage units (pairs of cells along x when half, else cells) bulkKernel leaves for the wall kernel, after their
 * count: those with a fluid cell holding a record (a wall, thin geometry, moments another level reads) or, in the box
 * (dims given), a fluid cell on its edge. The same test as the kernel's, so every unit is stepped once.
 */
export function wallUnits(flags: Uint32Array, half: boolean, dims?: [number, number, number]): Uint32Array {
  const left = (n: number) => {
    const t = flags[n] & TYPE_MASK;
    if (!dims) return t === FLUID && flags[n] >>> INDEX_SHIFT !== 0;
    if (t === SOLID || t === COVERED || t === FARFIELD) return false;
    if (flags[n] >>> INDEX_SHIFT !== 0) return true;
    const [nx, ny, nz] = dims;
    const x = n % nx,
      y = Math.floor(n / nx) % ny,
      z = Math.floor(n / (nx * ny));
    return !(x > 0 && x < nx - 1 && y > 0 && y < ny - 1 && z > 0 && z < nz - 1);
  };
  const units = [0];
  const NP = half ? flags.length / 2 : flags.length;
  for (let u = 0; u < NP; u++) if (half ? left(2 * u) || left(2 * u + 1) : left(u)) units.push(u);
  units[0] = units.length - 1;
  return Uint32Array.from(units);
}

/** The packed records with the wall kernel's units after them, where it looks (its binding 6, word nRec · REC_WORDS). */
function withList(rec: Records, units: Uint32Array): Uint32Array {
  const at = rec.count * REC_WORDS;
  const out = new Uint32Array(at + units.length);
  out.set(packRecords(rec).subarray(0, at));
  out.set(units, at);
  return out;
}

/** What a finer level reads of the level above it: its lattices, record outputs (moments) and relaxation settings. */
interface UpperLevel {
  A: GPUBuffer[];
  B: GPUBuffer[];
  NP: number;
  recOut: GPUBuffer;
  nRec: number;
  tau0: number;
  cs: number;
  parity: () => number;
  steps: () => number;
}

const NONE = 0xffffffff;

/**
 * The storage units (pairs of cells along x when half, else cells) holding a list of cells, three u32 each: the unit,
 * and the list entry of each of its cells (NONE where a cell is not in the list).
 */
function handUnits(cells: Int32Array, half: boolean): Uint32Array {
  if (!half) {
    const out = new Uint32Array(3 * cells.length);
    for (let e = 0; e < cells.length; e++) out.set([cells[e], e, NONE], 3 * e);
    return out;
  }
  const at = new Map<number, number>();
  const list: number[] = [];
  for (let e = 0; e < cells.length; e++) {
    const p = Math.floor(cells[e] / 2);
    let u = at.get(p);
    if (u === undefined) {
      u = list.length;
      at.set(p, u);
      list.push(p, NONE, NONE);
    }
    list[u + 1 + (cells[e] & 1)] = e;
  }
  return Uint32Array.from(list);
}

/**
 * A finer level of cells (levels.ts) on the box's device: its lattices, walls, record outputs (and the moments the
 * level above reads), and the hand-over lists with the level above. GpuLbm steps it.
 */
class GpuLevel {
  readonly N: number;
  readonly NP: number;
  readonly A: GPUBuffer[];
  readonly B: GPUBuffer[];
  readonly recOut: GPUBuffer;
  readonly partF: GPUBuffer;
  /** the step's bind groups by parity: the bulk's, and the wall list's (wallCount units; none when empty) */
  readonly bulkGroups: GPUBindGroup[];
  readonly wallGroups: GPUBindGroup[];
  readonly wallCount: number;
  readonly reduceGroup: GPUBindGroup;
  readonly clearGroup: GPUBindGroup;
  /**
   * the hand-over's bind groups: ghosts at ((parity · 2 + k) · 2 + t), filled cells at (the level above's parity · 2 +
   * slot), deep cells at (its parity · 2 + parity)
   */
  prolongGroups: GPUBindGroup[] = [];
  restrictGroups: GPUBindGroup[] = [];
  deepGroups: GPUBindGroup[] = [];
  /** units of the hand-over lists: ghosts here, the level above's filled and deep covered cells */
  readonly ghostUnits: number;
  readonly fillUnits: number;
  readonly deepUnits: number;
  parity = 0;
  steps = 0;
  avgSteps = 0;
  private flags: GPUBuffer;
  private recs: GPUBuffer;
  private blk: GPUBuffer;
  private params: GPUBuffer;
  private paramData = new ArrayBuffer(PARAMS_BYTES);
  private mode: number;
  private u: [number, number, number];
  private lists: GPUBuffer[] = [];
  private uniforms: GPUBuffer[] = [];

  constructor(
    readonly device: GPUDevice,
    readonly L: SparseLevel,
    readonly half: boolean,
    wallModel: boolean,
    pipes: { bulk: GPUComputePipeline; wall: GPUComputePipeline; reduce: GPUComputePipeline; clear: GPUComputePipeline },
    stepUni: GPUBuffer[],
  ) {
    const d = device;
    const S = L.blocks.length / 3;
    this.N = S * 64;
    this.NP = half ? this.N / 2 : this.N;
    this.u = [...L.u];
    this.mode = wallModel ? MODE_WALL : 0;
    const latt = () => [0, 1].map((k) => d.createBuffer({ size: Math.max(16, (k ? 9 : 10) * this.NP * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
    this.A = latt();
    this.B = latt();
    this.flags = this.upload(L.flags);
    const units = wallUnits(L.flags, half);
    this.wallCount = units.length - 1;
    this.recs = this.upload(withList(L.rec, units));
    this.recOut = d.createBuffer({ size: recOutBytes(L.rec), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.partF = d.createBuffer({ size: Math.max(16, L.parts.length * 16), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    // each block's 27 neighbours (NONE: not refined) and its place
    const blk = new Uint32Array(Math.max(1, S) * BLOCK_WORDS);
    for (let s = 0; s < S; s++) {
      for (let k = 0; k < 27; k++) blk[s * BLOCK_WORDS + k] = L.nbr[27 * s + k] < 0 ? NONE : L.nbr[27 * s + k];
      blk.set([L.blocks[3 * s], L.blocks[3 * s + 1], L.blocks[3 * s + 2]], s * BLOCK_WORDS + 27);
    }
    this.blk = this.upload(blk);
    this.params = d.createBuffer({ size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.writeParams();
    const ent = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    const lattices = (src: GPUBuffer[], dst: GPUBuffer[]) => [ent(0, this.params), ent(1, src[0]), ent(2, src[1]), ent(3, dst[0]), ent(4, dst[1]), ent(5, this.flags), ent(8, this.blk)];
    this.bulkGroups = [0, 1].map((p) => d.createBindGroup({ layout: pipes.bulk.getBindGroupLayout(0), entries: p ? lattices(this.B, this.A) : lattices(this.A, this.B) }));
    this.wallGroups = !this.wallCount
      ? []
      : [0, 1].map((p) =>
          d.createBindGroup({
            layout: pipes.wall.getBindGroupLayout(0),
            entries: (p ? lattices(this.B, this.A) : lattices(this.A, this.B)).concat([ent(6, this.recs), ent(7, this.recOut), ent(9, stepUni[p])]),
          }),
        );
    this.reduceGroup = d.createBindGroup({ layout: pipes.reduce.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, this.recOut), ent(2, this.partF)] });
    this.clearGroup = d.createBindGroup({ layout: pipes.clear.getBindGroupLayout(0), entries: [ent(0, this.params), ent(1, this.recOut)] });
    this.ghostUnits = L.ghosts.length ? handUnits(L.ghosts, half).length / 3 : 0;
    this.fillUnits = L.fill.length ? handUnits(L.fill, half).length / 3 : 0;
    this.deepUnits = L.deep.length ? handUnits(L.deep, half).length / 3 : 0;
    this.start();
  }

  private upload(data: ArrayBufferView, usage: number = GPUBufferUsage.STORAGE): GPUBuffer {
    const size = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
    const b = this.device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
    new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    b.unmap();
    return b;
  }

  /** Lattice A at the start (as CpuSparse.init: the free stream's or start field's equilibrium), and the moments. */
  private start() {
    const { L, N, NP, half } = this;
    const lo = half ? new Uint32Array(10 * NP) : new Float32Array(10 * NP);
    const hi = half ? new Uint32Array(9 * NP) : new Float32Array(9 * NP);
    const free = new Float64Array(Q);
    equilibrium(0, L.u[0], L.u[1], L.u[2], free);
    const fe = new Float64Array(Q);
    const s4 = new Float64Array(4);
    const p = new Int32Array(3);
    const k = 2 ** -L.level;
    const o = (1 - k) / 2;
    const at = (n: number) => {
      if (!L.start) return free;
      blockXyz(L, n, p);
      startAt(L.start, k * p[0] - o, k * p[1] - o, k * p[2] - o, s4);
      equilibrium(s4[3], s4[0], s4[1], s4[2], fe);
      return fe;
    };
    for (let n = 0; n < N; n++) {
      if ((L.flags[n] & TYPE_MASK) === SOLID) continue;
      const f = at(n);
      for (let i = 0; i < Q; i++) {
        const a = i < 10 ? lo : hi;
        const row = (i < 10 ? i : i - 10) * NP;
        if (half) a[row + (n >> 1)] = (a[row + (n >> 1)] | (toHalf(f[i]) << (n & 1 ? 16 : 0))) >>> 0;
        else a[row + n] = f[i];
      }
    }
    const q = this.device.queue;
    q.writeBuffer(this.A[0], 0, lo);
    q.writeBuffer(this.A[1], 0, hi);
    if (L.rec.mom) q.writeBuffer(this.recOut, L.rec.count * REC_OUT * 4, startMoments(L.rec, at));
  }

  /** Join to the level above: the hand-over lists and their bind groups. */
  join(up: UpperLevel, kit: LevelKit) {
    const { L, half, device: d } = this;
    const ent = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    const list = (data: ArrayBufferView) => {
      const b = this.upload(data);
      this.lists.push(b);
      return b;
    };
    const uniform = (u32: number[], f32: number[]) => {
      const data = new ArrayBuffer(32);
      new Uint32Array(data, 0, 5).set(u32);
      new Float32Array(data, 20, 3).set(f32);
      const b = this.upload(new Uint8Array(data), GPUBufferUsage.UNIFORM);
      this.uniforms.push(b);
      return b;
    };
    const lat = (lv: { A: GPUBuffer[]; B: GPUBuffer[] }, p: number) => (p ? lv.B : lv.A);
    if (this.ghostUnits) {
      const units = list(handUnits(L.ghosts, half));
      const corners = list(L.corners);
      const cw = list(L.cornerW);
      for (let p = 0; p < 2; p++)
        for (let k = 0; k < 2; k++)
          for (let t = 0; t < 2; t++) {
            // the level above's moments after its steps t − 1 and t: slots t ^ 1 and t
            const uni = uniform([this.ghostUnits, this.NP, t ^ 1, t, up.nRec], [k / 2, L.tau0, L.cs * L.cs]);
            const dst = lat(this, p);
            this.prolongGroups[(p * 2 + k) * 2 + t] = d.createBindGroup({
              layout: kit.prolong.getBindGroupLayout(0),
              entries: [ent(0, uni), ent(1, dst[0]), ent(2, dst[1]), ent(3, up.recOut), ent(4, units), ent(5, corners), ent(6, cw)],
            });
          }
    }
    if (this.fillUnits) {
      const units = list(handUnits(L.fill, half));
      const kids = list(L.children);
      const kw = list(L.childW);
      for (let p = 0; p < 2; p++)
        for (let sl = 0; sl < 2; sl++) {
          const uni = uniform([this.fillUnits, up.NP, sl, sl, L.rec.count], [0, up.tau0, up.cs * up.cs]);
          const dst = lat(up, p);
          this.restrictGroups[p * 2 + sl] = d.createBindGroup({
            layout: kit.restrict.getBindGroupLayout(0),
            entries: [ent(0, uni), ent(1, dst[0]), ent(2, dst[1]), ent(3, this.recOut), ent(4, units), ent(5, kids), ent(6, kw)],
          });
        }
    }
    if (this.deepUnits) {
      const units = list(handUnits(L.deep, half));
      const kids = list(L.deepKids);
      const uni = uniform([this.deepUnits, up.NP, this.NP, 0, 0], [0, 0, 0]);
      for (let p = 0; p < 2; p++)
        for (let c = 0; c < 2; c++) {
          const dst = lat(up, p);
          const src = lat(this, c);
          this.deepGroups[p * 2 + c] = d.createBindGroup({
            layout: kit.deep.getBindGroupLayout(0),
            entries: [ent(0, uni), ent(1, dst[0]), ent(2, dst[1]), ent(3, src[0]), ent(4, src[1]), ent(5, units), ent(6, kids)],
          });
        }
    }
  }

  /** The level as the level above a finer one sees it. */
  upper(): UpperLevel {
    return { A: this.A, B: this.B, NP: this.NP, recOut: this.recOut, nRec: this.L.rec.count, tau0: this.L.tau0, cs: this.L.cs, parity: () => this.parity, steps: () => this.steps };
  }

  /** The uniform block, as the box's (no far field or sponge: the level keeps clear of the tunnel's edges). */
  private writeParams() {
    const L = this.L;
    const u32 = new Uint32Array(this.paramData);
    const f32 = new Float32Array(this.paramData);
    u32.set([L.dims[0], L.dims[1], L.dims[2], this.NP, this.mode, L.parts.length, L.rec.count, 1]);
    f32.set([L.tau0, 18 * L.cs * L.cs, 1e30, L.tau0], 8);
    f32.set([this.u[0], this.u[1], this.u[2], (L.tau0 - 0.5) / 3], 12);
    u32.set([1, 1, 1, 0], 16);
    let o = 20;
    for (const m of L.parts) {
      f32.set([...m.c, 0, ...m.w, 0, ...m.v, 0], o);
      o += 12;
    }
    const ps = 20 + 4 * (3 * MAX_PARTS + 3);
    for (let k = 0; k < L.rec.partStart.length; k++) u32[ps + k] = L.rec.partStart[k];
    this.device.queue.writeBuffer(this.params, 0, this.paramData);
  }

  setInflow(u: [number, number, number]) {
    this.u = [...u];
    this.writeParams();
  }

  setAveraging(on: boolean) {
    this.mode = on ? this.mode | MODE_AVERAGE : this.mode & ~MODE_AVERAGE;
    this.writeParams();
  }

  dispose() {
    for (const b of [...this.A, ...this.B, this.flags, this.recs, this.recOut, this.partF, this.blk, this.params, ...this.lists, ...this.uniforms]) b.destroy();
  }
}

function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
