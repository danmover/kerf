// The cooling flow on the core in Rust (crates/kerf-fe/src/flow, through crates/kerf-wasm/src/flow.rs): the grid copied
// in once and kept under a handle with its fans, set flows and the walls' true areas, the flow run an iteration at a
// time (so the run can report progress and stop between them), the heat solved on it, and the fields copied back out
// for the results. k-ω SST turbulence with a wall treatment that holds at any distance from a wall; momentum and heat
// carried second order (upwind with a TVD correction); the pressure by multigrid.

import type { FeCore, Numbers } from "../fe/core";
import { placeHeat, viewShares, type HeatBalance } from "./energy";
import type { FlowFields, FlowOptions, Push } from "./flow";
import { AMBIENT, SOLID, type Grid } from "./grid";
import type { SolveStats } from "./linear";
import type { FlowFluid, V3 } from "./types";

/** outside a part that touches the edge of the grid: still air and radiation (as energy.ts) */
const OUTSIDE_FILM = 10;

/** the fields the core hands out (kerf-wasm flow.rs): the face velocities by axis, then these */
const PRESSURE = 3;
const EDDY = 4;
const TEMPERATURE = 5;
/** the turbulence's k (m²/s²) and ω (1/s), one a cell */
export const TURB_K = 6;
export const OMEGA = 7;

/** the core's own kinds of cell beyond grid.ts's: a frictionless wall (a symmetry plane), and air set coming in */
export const SLIP = 3;
export const INLET = 4;

/** Whether the core has the cooling flow (a module built before it does not). */
export function hasCoreFlow(core: FeCore | null): core is FeCore {
  return !!core?.x.flow_new;
}

/** The turbulence a run starts from: the air's, and the surroundings' (what air drawn in from them brings). */
export interface StartTurbulence {
  /** a speed the intensities are shares of, m/s */
  speed: number;
  intensity: number;
  /** the eddy viscosity over the air's own */
  ratio: number;
  ambientIntensity: number;
  ambientRatio: number;
}

export class CoreFlow implements FlowFields {
  readonly g: Grid;
  readonly U: [Float64Array, Float64Array, Float64Array];
  readonly p: Float64Array;
  readonly nuEff: Float64Array;
  readonly T: Float64Array;
  readonly pushes: Push[] = [];
  iterations = 0;
  /** the last iteration's mass imbalance, kg/s, and the pressure solves' iterations in all */
  imbalance = 0;
  pressureIterations = 0;
  private speed = 0;
  private readonly nu: number;
  private readonly FD: [V3, V3, V3];
  private handle: number;
  /** where the core writes each iteration's state (flow_iterate), and its size in numbers */
  private out = 0;
  private outLen = 0;

  constructor(
    readonly core: FeCore,
    g: Grid,
    opt: FlowOptions,
    turbulent = true,
  ) {
    this.g = g;
    this.nu = opt.nu;
    const { nx, ny, nz } = g;
    const grav = opt.gravity ?? [0, 0, 0];
    const head = Float64Array.of(nx, ny, nz, g.h, opt.rho, opt.nu, turbulent ? 1 : 0, opt.gravity ? 1 : 0, grav[0], grav[1], grav[2], opt.beta, opt.ambient);
    this.handle = this.call([head, g.kind], ([hp, kp]) => core.x.flow_new!(hp, kp));
    if (this.handle < 0) throw new Error("the flow's grid has air on its edge");
    const w = g.walls;
    if (w.faces.length) this.call([w.axes, w.faces, w.shares], ([a, f, s]) => core.x.flow_wall_areas!(this.handle, w.faces.length, a, f, s));
    this.FD = [
      [nx + 1, ny, nz],
      [nx, ny + 1, nz],
      [nx, ny, nz + 1],
    ];
    const count = (a: number) => this.FD[a][0] * this.FD[a][1] * this.FD[a][2];
    this.U = [new Float64Array(count(0)), new Float64Array(count(1)), new Float64Array(count(2))];
    const N = nx * ny * nz;
    this.p = new Float64Array(N);
    this.nuEff = new Float64Array(N).fill(opt.nu);
    this.T = new Float64Array(N).fill(opt.ambient);
  }

  /** Copies the arrays in, calls f with where they went, and gives them back after. */
  private call<T>(arrays: (Numbers | null)[], f: (at: number[]) => T): T {
    const at = arrays.map((a) => this.core.put(a));
    try {
      return f(at);
    } finally {
      arrays.forEach((a, i) => this.core.free(at[i], a));
    }
  }

  /** face index on axis a of the face below cell c (the face above is one face stride further) */
  faceBelow(a: number, c: number): number {
    const { nx, ny } = this.g;
    return a === 0 ? c + Math.floor(c / nx) : a === 1 ? c + nx * Math.floor(c / (nx * ny)) : c;
  }

  faceStride(a: number, along: number): number {
    const F = this.FD[a];
    return along === 0 ? 1 : along === 1 ? F[0] : F[0] * F[1];
  }

  cellVelocity(c: number): V3 {
    const U = this.U;
    const f0 = this.faceBelow(0, c);
    const f1 = this.faceBelow(1, c);
    const sz = this.g.nx * this.g.ny;
    return [0.5 * (U[0][f0] + U[0][f0 + 1]), 0.5 * (U[1][f1] + U[1][f1 + this.g.nx]), 0.5 * (U[2][c] + U[2][c + sz])];
  }

  cellSpeed(c: number): number {
    const v = this.cellVelocity(c);
    return Math.hypot(v[0], v[1], v[2]);
  }

  /** A fan or set flow over the air cells given, pushing along dir (as FlowSolver.addPush), given to the core too. */
  addPush(kind: Push["kind"], index: number, label: string, cells: number[], dir: V3, depth: number, area: number, init: { rise: number; curve?: [number, number][]; target?: number }) {
    const { g } = this;
    const cs = [1, g.nx, g.nx * g.ny];
    const w = new Map<number, number>();
    // a face neither solid beside it nor between two of the surroundings' cells (FlowSolver's fixed faces)
    const free = (lo: number, up: number) => g.kind[lo] !== SOLID && g.kind[up] !== SOLID && !(g.kind[lo] === AMBIENT && g.kind[up] === AMBIENT);
    for (const c of cells)
      for (let a = 0; a < 3; a++) {
        if (Math.abs(dir[a]) < 1e-9) continue;
        const f0 = this.faceBelow(a, c);
        if (free(c - cs[a], c)) w.set(a * 1e9 + f0, (w.get(a * 1e9 + f0) ?? 0) + 0.5 * dir[a]);
        const f1 = f0 + this.faceStride(a, a);
        if (free(c, c + cs[a])) w.set(a * 1e9 + f1, (w.get(a * 1e9 + f1) ?? 0) + 0.5 * dir[a]);
      }
    const keys = [...w.keys()];
    const axes = Uint8Array.from(keys, (key) => Math.floor(key / 1e9));
    const faces = Int32Array.from(keys, (key) => key % 1e9);
    const weights = Float64Array.from(keys, (key) => w.get(key)!);
    const curve = init.curve?.length ? Float64Array.from(init.curve.flat()) : null;
    const head = Float64Array.of(keys.length, depth, area, init.rise, init.target ?? NaN, init.curve?.length ?? 0);
    const at = this.call([head, axes, Uint32Array.from(faces), weights, curve], ([hp, ap, fp, wp, cp]) => this.core.x.flow_push!(this.handle, hp, ap, fp, wp, cp));
    if (at !== this.pushes.length) throw new Error("the core did not take a fan or set flow");
    this.pushes.push({ kind, index, label, axes, faces, weights, depth, area, rise: init.rise, flow: 0, curve: init.curve, target: init.target, cells: Int32Array.from(cells) });
  }

  /** the flow through a push as the fields were last copied out (sync), m³/s */
  pushFlow(ps: Push): number {
    const h3 = this.g.h ** 3;
    let s = 0;
    for (let i = 0; i < ps.faces.length; i++) s += this.U[ps.axes[i]][ps.faces[i]] * ps.weights[i];
    return (s * h3) / ps.depth;
  }

  /** The turbulence to start from. */
  start(t: StartTurbulence) {
    this.core.x.flow_start!(this.handle, t.speed, t.intensity, t.ratio, t.ambientIntensity, t.ambientRatio);
  }

  /** How many iterations go between updates of the turbulence (the core's own choice is every second). */
  turbulenceEvery(n: number) {
    this.core.x.flow_turbulence_every!(this.handle, n);
  }

  /**
   * A fully developed inflow for a straight duct whose air comes in along axis a: each inflow face's speed and cell's
   * turbulence copied from `by` cells downstream (the flow in kept as it was); with `bulk`, the inflow's temperatures
   * instead, so the air comes in at that bulk temperature (°C). Between iterations, the duct settles to the flow far
   * down a long one.
   */
  recycle(a: number, by: number, bulk?: number) {
    if (bulk === undefined) this.core.x.flow_recycle!(this.handle, a, by);
    else this.core.x.flow_recycle_heat!(this.handle, a, by, bulk);
  }

  /**
   * One more pressure correction, solved to `tol` of the imbalance left: the iterations solve each only roughly, and
   * air that does not add up in a cell makes or loses heat there, so the temperatures are solved on the flow after
   * this. Returns the imbalance taken out, kg/s.
   */
  project(tol: number): number {
    return this.core.x.flow_project!(this.handle, tol);
  }

  /**
   * A field of the core's, copied out: 0–2 the face velocities by axis, 3 pressure, 4 eddy viscosity, 5 temperature,
   * 6 k, 7 ω.
   */
  get(what: number): Float64Array {
    const v = new Float64Array(this.core.x.flow_len!(this.handle, what));
    this.read(what, v);
    return v;
  }

  /**
   * A field copied into the core (numbered as get): an inflow's speeds, turbulence and temperatures. Setting k or ω
   * sets the eddy viscosity from them.
   */
  put(what: number, v: Float64Array) {
    if (this.core.x.flow_len!(this.handle, what) !== v.length) throw new Error(`the core's field ${what} has another size`);
    this.call([v], ([at]) => this.core.x.flow_put!(this.handle, what, at));
  }

  /**
   * One outer iteration in the core; the mass imbalance before its correction, kg/s. The pushes' flows and rises
   * follow.
   */
  iterate(): number {
    const x = this.core.x;
    const len = 4 + 2 * this.pushes.length;
    if (len !== this.outLen) {
      if (this.out) x.kerf_free(this.out, 8 * this.outLen);
      this.out = x.kerf_alloc(8 * len);
      this.outLen = len;
    }
    x.flow_iterate!(this.handle, 1, this.out);
    const o = new Float64Array(x.memory.buffer, this.out, len);
    this.imbalance = o[0];
    this.iterations = o[1];
    this.pressureIterations = o[2];
    this.speed = o[3];
    this.pushes.forEach((ps, i) => {
      ps.flow = o[4 + 2 * i];
      ps.rise = o[5 + 2 * i];
    });
    return this.imbalance;
  }

  /** The largest speed at the last iteration, m/s. */
  maxSpeed(): number {
    return this.speed;
  }

  /** A field of the core's copied into `into`. */
  private read(what: number, into: Float64Array) {
    const x = this.core.x;
    const n = x.flow_len!(this.handle, what);
    if (n !== into.length) throw new Error(`the core's field ${what} has ${n} numbers, not ${into.length}`);
    const at = x.kerf_alloc(8 * n);
    try {
      x.flow_get!(this.handle, what, at);
      into.set(new Float64Array(x.memory.buffer, at, n));
    } finally {
      x.kerf_free(at, 8 * n);
    }
  }

  /** Copies the flow out (velocities, pressure, the turbulence's viscosity, temperatures) for the results. */
  sync() {
    for (let a = 0; a < 3; a++) this.read(a, this.U[a]);
    this.read(PRESSURE, this.p);
    this.read(EDDY, this.nuEff);
    for (let c = 0; c < this.nuEff.length; c++) this.nuEff[c] += this.nu;
    this.read(TEMPERATURE, this.T);
  }

  /** Copies the temperatures out alone (after a heat solve). */
  syncTemps() {
    this.read(TEMPERATURE, this.T);
  }

  /** The handle, for the heat on this flow. */
  get id(): number {
    return this.handle;
  }

  /** Gives the core's memory for this flow back. */
  /**
   * Where the core's time goes: from now on, timing its stages from nothing (on true), no longer (false), or as it is
   * (undefined); then the seconds so far in the momentum, the pressure correction, the turbulence and the heat, and
   * its threads' counts (jobs, times they stopped waiting awake for jobs, sleeps). Null where the core has no clock.
   */
  stageTimes(on?: boolean): number[] | null {
    const x = this.core.x;
    if (!x.flow_stage_times || this.handle < 0) return null;
    const out = x.kerf_alloc(8 * 7);
    try {
      if (!x.flow_stage_times(this.handle, on === undefined ? 2 : on ? 1 : 0, out)) return null;
      return Array.from(new Float64Array(x.memory.buffer, out, 7));
    } finally {
      x.kerf_free(out, 8 * 7);
    }
  }

  drop() {
    if (this.handle < 0) return;
    this.core.x.flow_drop!(this.handle);
    if (this.out) this.core.x.kerf_free(this.out, 8 * this.outLen);
    this.out = 0;
    this.outLen = 0;
    this.handle = -1;
  }
}

/** The temperatures on a CoreFlow, as HeatSolver gives them on FlowSolver's: the parts' heat, radiation and balance. */
export class CoreHeat {
  readonly T: Float64Array;
  readonly q: Float64Array;
  readonly kCell: Float64Array;
  readonly emis: Float64Array;
  /** per solid cell, the area it radiates to the surroundings by, m² (computeViews) */
  private rad: Float64Array | null = null;
  /** what the core was last given: whether with radiation (null for not yet) */
  private sent: boolean | null = null;

  constructor(
    readonly flow: CoreFlow,
    readonly fluid: FlowFluid,
    readonly ambient: number,
  ) {
    const g = flow.g;
    const N = g.nx * g.ny * g.nz;
    this.T = flow.T;
    this.q = new Float64Array(N);
    this.kCell = new Float64Array(N);
    this.emis = new Float64Array(N);
    for (let c = 0; c < N; c++) {
      const b = g.body[c];
      if (b >= 0) {
        this.kCell[c] = g.bodies[b].k;
        this.emis[c] = g.bodies[b].emissivity;
      }
    }
  }

  /** Spread each body's heat through its cells (placeHeat). */
  placeHeat(centres: (number | null)[]): string[] {
    this.q.fill(0);
    this.sent = null;
    return placeHeat(this.flow.g, this.q, centres);
  }

  /** How much of the surroundings each exposed solid face sees (viewShares), as each cell's radiating area. */
  computeViews(rays = 12) {
    const g = this.flow.g;
    const area = g.h * g.h;
    const rad = new Float64Array(g.nx * g.ny * g.nz);
    viewShares(g, this.emis, rays, (c, _side, share) => {
      rad[c] += this.emis[c] * share * area;
    });
    this.rad = rad;
    this.sent = null;
  }

  /**
   * Solves the temperatures for the flow as it is: `rounds` solves in turn (radiation linearised about the last), the
   * temperatures then moved `relax` of the way from where they were. `moved`: the most any cell's temperature moved (K;
   * 0 with relax 1).
   */
  solve(_flow: FlowFields | null, opts: { tol: number; maxIter: number; radiation: boolean; rounds?: number; relax?: number }): SolveStats & { moved: number } {
    const flow = this.flow;
    const x = flow.core.x;
    const radiation = opts.radiation && !!this.rad;
    if (this.sent !== radiation) {
      const head = Float64Array.of(this.fluid.cp, this.fluid.k, OUTSIDE_FILM);
      const rad = radiation ? this.rad : null;
      const at = [head, this.kCell, this.q, rad].map((a) => flow.core.put(a));
      try {
        x.flow_heat!(flow.id, at[0], at[1], at[2], at[3]);
      } finally {
        [head, this.kCell, this.q, rad].forEach((a, i) => flow.core.free(at[i], a));
      }
      this.sent = radiation;
    }
    const out = x.kerf_alloc(24);
    try {
      x.flow_heat_solve!(flow.id, opts.rounds ?? 1, opts.tol, opts.maxIter, opts.relax ?? 1, out);
      const o = new Float64Array(x.memory.buffer, out, 3);
      const stats = { iterations: o[0], reduction: o[1], moved: o[2] };
      flow.syncTemps();
      return stats;
    } finally {
      x.kerf_free(out, 24);
    }
  }

  /** Where the heat goes: carried off through the surroundings' layer and radiated. */
  balance(_flow: FlowFields | null): HeatBalance {
    const x = this.flow.core.x;
    const out = x.kerf_alloc(24);
    try {
      if (!x.flow_heat_balance!(this.flow.id, out)) return { made: 0, air: 0, radiated: 0 };
      const o = new Float64Array(x.memory.buffer, out, 3);
      return { made: o[0], air: o[1], radiated: o[2] };
    } finally {
      x.kerf_free(out, 24);
    }
  }
}
