// Current through a heat study's conductors in quadratic tetrahedra (step 5.8 of Kerf v2): each current() in heat: as
// the potential between its two ends (kerf_fe::tet::current: Laplace's equation with each element's conductivity, its
// ends held 1 V apart), driven by the amps or the volts given; the heat it makes in each element fed to the heat solve
// as q + qt·T, its heat at the element's temperature and how fast that moves with it, since a conductor's resistance
// rises as it warms. Steady, the heat and the temperatures are solved together by Newton's method (a conductor driven by
// a current makes heat in a straight line with its temperature, so a bar settles in one pass), and a current whose heat
// outruns the cooling runs away; warming up, the heat is worked out again from the temperatures before each step. Parts
// that touch pass current as through one piece, except across a thermal pad or paste, which carries none.

import type { ElectricMaterial } from "../electricMaterials";
import { describeRegion, type CurrentSpec, type RegionSpec } from "../spec";
import { amps, ohms, watts } from "../thermalSummary";
import type { Conductors } from "./core";
import { FeaError, type CurrentResult, type StructuralInput, type ThermalResult } from "./structural";
import { tetVolume, type Sel } from "./tetStructural";
import type { V3 } from "./voxel";

/** each potential's relative residual (of its first solve's first), and its iterations at most */
const CURRENT_TOL = 1e-10;
const CURRENT_ITERATIONS = 2000;
/**
 * steady: the current's heat and the temperatures agree when the heat made at the temperatures found differs from what
 * their solve took it to be by this share of it, over all the elements; and the passes at most
 */
const SETTLE = 1e-6;
const PASSES = 30;
/** a current whose heat climbs past this many times what it makes at 20 °C runs away */
const RUNAWAY = 20;

/** The mesh a heat study's currents run through, numbered as its heat solve numbers it. */
export interface JouleMesh {
  /** the part's model, or the parts' as one (TetModel, TetHeats) */
  c: Conductors;
  /** 10 nodes an element, the nodes' places (3 each), and how many of each */
  E: Uint32Array;
  X: Float64Array;
  ne: number;
  nn: number;
  /** each element's part, and each node's (its place among the study's parts) */
  partOfElement: (e: number) => number;
  partOfNode: (n: number) => number;
  /** a region's faces and nodes, as the heat study picks them */
  select: (r: RegionSpec) => Sel;
  /** a thermal pad or paste lies between some of the parts (no current crosses it) */
  insulated: boolean;
}

/** One current at some temperatures: A through it, V across it, its resistance (Ω) and the heat it makes (W). */
export type Flow = CurrentResult["cold"];

/** The currents at some temperatures. */
export interface JouleAt {
  per: Flow[];
  /**
   * per element: its temperature (°C) and conductivity (S/mm), the heat made in it (W), how fast that moves with its
   * temperature (W/K), and how dense the current runs at its middle (A/mm²)
   */
  te: Float64Array;
  sigma: Float64Array;
  p: Float64Array;
  s: Float64Array;
  density: Float64Array;
  /** the potential of them all together, V a node */
  phi: Float64Array;
  /** all the heat they make, W */
  total: number;
}

/** A steady heat solve's answer. */
interface Steady {
  temps: Float64Array;
  iterations: number;
  residual: number;
  converged: boolean;
}

/** Steady temperatures and the currents at them that agree (TetJoule.settle), or why there are none. */
export type Settled = { T: Float64Array; j: JouleAt; iterations: number; residual: number; converged: boolean; passes: number; settled: boolean; runaway: null } | { runaway: string };

/** An element's mean temperature over its volume (a fifth of it at its edges' middles, less a twentieth at its corners). */
export function meanTemp(T: ArrayLike<number>, E: Uint32Array, e: number): number {
  const o = 10 * e;
  return (T[E[o + 4]] + T[E[o + 5]] + T[E[o + 6]] + T[E[o + 7]] + T[E[o + 8]] + T[E[o + 9]]) / 5 - (T[E[o]] + T[E[o + 1]] + T[E[o + 2]] + T[E[o + 3]]) / 20;
}

/** An error the voxels would not see on their own (a joint that stops current, a current that runs away): it stands. */
export function sureError(message: string): FeaError {
  const e = new FeaError(message);
  e.sure = true;
  return e;
}

/** The currents through a heat study's conductors (th.currents), their ends checked, and their potentials. */
export class TetJoule {
  /** each current: what was asked, its name in messages, its number in the core, its potential with 1 V across */
  private wires: { cs: CurrentSpec; name: string; i: number; phi: Float64Array | null }[];
  /** per element: whether it conducts, its resistivity at 20 °C (Ω·m) and how fast that rises (1/K), and its volume (mm³) */
  private conducts: Uint8Array;
  private rho: Float64Array;
  private alpha: Float64Array;
  readonly vol: Float64Array;
  private ems: ElectricMaterial[];
  /** what the solves found to say (a potential short of its tolerance) */
  private said: string[] = [];

  constructor(
    private mesh: JouleMesh,
    private inp: StructuralInput,
  ) {
    const { c, E, X, ne, nn } = mesh;
    const ems = inp.electricMaterials;
    if (!ems || ems.length !== inp.materials.length) throw new FeaError("Electrical properties are missing for the analysed materials.");
    this.ems = ems;
    this.conducts = new Uint8Array(ne);
    this.rho = new Float64Array(ne);
    this.alpha = new Float64Array(ne);
    this.vol = new Float64Array(ne);
    const cond = new Uint8Array(nn);
    for (let e = 0; e < ne; e++) {
      const o = 10 * e;
      this.vol[e] = tetVolume(X, E[o], E[o + 1], E[o + 2], E[o + 3]);
      const m = ems[inp.parts[mesh.partOfElement(e)].material];
      if (!m.conductor) continue;
      this.conducts[e] = 1;
      this.rho[e] = m.rho;
      this.alpha[e] = m.alpha;
      for (let a = 0; a < 10; a++) cond[E[o + a]] = 1;
    }
    const onWhat = (r: RegionSpec) => {
      if (r.t === "face") {
        const p = inp.parts.find((q) => q.name === r.part);
        if (p) return `${r.part} (${inp.materials[p.material].name})`;
      }
      return "a part";
    };
    c.currentSigma(this.sigmaAt(null, 20).sigma);
    this.wires = inp.thermal!.currents!.map((cs, i) => {
      const name = `Current ${i + 1} (${cs.label})`;
      const ends = [cs.from, cs.to].map((r, k) => {
        const where = k ? "where it comes out" : "where it goes in";
        const nodes = [...mesh.select(r).held.keys()];
        if (!nodes.length) throw new FeaError(`${name}: ${where} (${describeRegion(r)}) does not touch the parts' surface. Move the zone onto the part.`);
        const at = nodes.filter((n) => cond[n]);
        if (!at.length) throw new FeaError(`${name}: ${where} (${describeRegion(r)}) is on ${onWhat(r)}, which does not conduct. Put it on a metal part, or give the part a metal material.`);
        return at;
      });
      const out = new Set(ends[1]);
      if (ends[0].some((n) => out.has(n))) throw new FeaError(`${name}: where it goes in (${describeRegion(cs.from)}) and where it comes out (${describeRegion(cs.to)}) overlap. Pick two separate ends, like face(bar, -X) and face(bar, +X).`);
      const id = c.currentAdd(Uint32Array.from(ends[0]), Uint32Array.from(ends[1]));
      if (id === null) {
        const why = `${name}: no metal joins where it goes in (${describeRegion(cs.from)}) to where it comes out (${describeRegion(cs.to)}), so it has nowhere to flow. The conducting parts must touch along the way`;
        // (the voxels pass current through a pad as through the parts either side, so what is found here stands)
        if (mesh.insulated) throw sureError(`${why}, and a thermal pad or paste between two of them (joint "pad" or "paste") carries none.`);
        throw new FeaError(`${why}.`);
      }
      return { cs, name, i: id, phi: null };
    });
  }

  /** Each element's temperature (its mean in T, or T0 everywhere) and conductivity there, S/mm. */
  private sigmaAt(T: ArrayLike<number> | null, T0: number): { te: Float64Array; sigma: Float64Array } {
    const { E, ne } = this.mesh;
    const te = new Float64Array(ne);
    const sigma = new Float64Array(ne);
    for (let e = 0; e < ne; e++) {
      const t = T ? meanTemp(T, E, e) : T0;
      te[e] = t;
      // Ω·m → Ω·mm, so σ is in S/mm; a resistivity no lower than a tenth of its value at 20 °C (rhoAt)
      if (this.conducts[e]) sigma[e] = 1 / (this.rho[e] * Math.max(0.1, 1 + this.alpha[e] * (t - 20)) * 1000);
    }
    return { te, sigma };
  }

  /** The currents with the conductors at these temperatures (each node's, or T0 everywhere), each solve from the last. */
  at(T: ArrayLike<number> | null, T0: number): JouleAt {
    const { c, ne, nn } = this.mesh;
    const { te, sigma } = this.sigmaAt(T, T0);
    c.currentSigma(sigma);
    const phi = new Float64Array(nn);
    let wa = 0,
      wt = 0;
    const per = this.wires.map((w) => {
      const s = c.currentSolve(w.i, CURRENT_TOL, CURRENT_ITERATIONS);
      if (!(s.conductance > 0)) throw new FeaError(`${w.name}: no metal joins where it goes in (${describeRegion(w.cs.from)}) to where it comes out (${describeRegion(w.cs.to)}), so it has nowhere to flow. The conducting parts must touch along the way.`);
      w.phi = s.phi;
      const short = `${w.name}: the current solve stopped short of full accuracy; its resistance may be off by a percent or so.`;
      if (!s.converged && !this.said.includes(short)) this.said.push(short);
      const r = 1 / s.conductance;
      const volts = w.cs.amps !== undefined ? w.cs.amps * r : (w.cs.volts ?? 0);
      for (let n = 0; n < nn; n++) phi[n] += volts * s.phi[n];
      const watts = (volts * volts) / r;
      wt += watts;
      if (w.cs.amps !== undefined) wa += watts;
      return { amps: volts / r, volts, ohms: r, watts };
    });
    const pw = c.currentPower(phi);
    // how fast each element's heat moves with its temperature: as its resistivity, the current through it held (driven
    // by amps); driven by volts, the other way, as the whole conductor's resistance rises with it and the current falls
    const drive = wt > 0 ? (2 * wa) / wt - 1 : 1;
    const s = new Float64Array(ne);
    let total = 0;
    for (let e = 0; e < ne; e++) {
      total += pw.power[e];
      const f = 1 + this.alpha[e] * (te[e] - 20);
      if (this.conducts[e] && f > 0.1) s[e] = (drive * pw.power[e] * this.alpha[e]) / f;
    }
    return { per, te, sigma, p: Float64Array.from(pw.power), s, density: Float64Array.from(pw.density), phi, total };
  }

  /**
   * Sets the heat made in each element: base (W/mm³) and the currents' j, in a straight line with its temperature (or,
   * not slope, held at j's).
   */
  heat(j: JouleAt, base: Float64Array, slope = true) {
    const ne = this.mesh.ne;
    const q = new Float64Array(ne);
    const qt = new Float64Array(ne);
    for (let e = 0; e < ne; e++) {
      const v = this.vol[e];
      const s = slope ? j.s[e] : 0;
      q[e] = base[e] + (j.p[e] - s * j.te[e]) / v;
      qt[e] = s / v;
    }
    this.mesh.c.heatMade(q, slope ? qt : null);
  }

  /**
   * Steady temperatures and the currents' heat at them that agree, from the temperatures T (the currents j there): each
   * pass the heat made is j's, in a straight line with each element's temperature (Newton's method), and the
   * temperatures are solved again with it (steady, from the last), until the heat at them is what the solve took.
   *
   * Without radiation, where the heat rises faster with the temperature than the cooling takes it away no steady state
   * holds it: the current runs away. That shows before any solve where nothing is held and the heat's rise per degree
   * passes the films' (o.cooling, W/K; null where something is held or radiates), and otherwise as a solve that breaks
   * down (stops short of o.max iterations), or that finds an element colder than its resistance taken in a straight
   * line allows (below nothing: so far below the surroundings that no cooling holds it). Where the faces radiate, the
   * cooling grows faster than the heat as it warms, so such a pass (or one that runs out of iterations) is taken again
   * with the heat held at j's, and the rest go so, until they agree; a current whose heat passes RUNAWAY times what it
   * makes at 20 °C (o.cold, W) runs away all the same.
   */
  settle(steady: (start: Float64Array) => Steady, T: Float64Array, j: JouleAt, base: Float64Array, o: { cold: number; cooling: number | null; radiates: boolean; max: number }, progress: (pass: number) => void): Settled {
    const { E, ne } = this.mesh;
    let iterations = 0;
    let residual = 0;
    let converged = true;
    let newton = true;
    const fix = `Use a thicker conductor or a better conducting metal, less current, or more cooling.`;
    const climbing = (made: number) =>
      `The current runs away: its heat keeps rising as the conductor warms (${watts(o.cold)} cold, over ${watts(made)} and climbing), because its resistance grows faster than the cooling can take the heat away. It would overheat until it fuses. ${fix}`;
    const steeper = (gain: number) =>
      `The current runs away: its heat rises as the conductor warms (${watts(o.cold)} cold, ${watts(gain)} more for each degree) faster than the cooling can take it away${o.cooling !== null ? ` (${watts(o.cooling)} for each degree)` : ""}, so it never settles. It would overheat until it fuses. ${fix}`;
    for (let pass = 0; pass < PASSES; pass++) {
      progress(pass);
      let gain = 0;
      for (let e = 0; e < ne; e++) if (j.s[e] > 0) gain += j.s[e];
      if (newton && o.cooling !== null && gain > o.cooling) return { runaway: steeper(gain) };
      this.heat(j, base, newton);
      const s = steady(T);
      iterations += s.iterations;
      const Tn = s.temps;
      if (newton && gain > 0) {
        // a solve that broke down, or ran out of iterations; an element whose heat in a straight line went below nothing
        let wrong = false;
        for (let e = 0; e < ne && !wrong; e++) {
          if (!(j.s[e] > 0)) continue;
          const t = meanTemp(Tn, E, e);
          wrong = !Number.isFinite(t) || j.p[e] + j.s[e] * (t - j.te[e]) < 0;
        }
        const broke = !s.converged && s.iterations < o.max;
        if (wrong || !s.converged) {
          if (!o.radiates && (wrong || broke)) return { runaway: steeper(gain) };
          newton = false;
          continue;
        }
      }
      residual = s.residual;
      converged = s.converged;
      const next = this.at(Tn, 0);
      if (next.total > RUNAWAY * Math.max(o.cold, 1e-30)) return { runaway: climbing(next.total) };
      let off = 0;
      for (let e = 0; e < ne; e++) off += Math.abs(next.p[e] - (j.p[e] + (newton ? j.s[e] * (next.te[e] - j.te[e]) : 0)));
      T = Tn;
      j = next;
      if (off <= SETTLE * Math.max(next.total, 1e-30)) return { T, j, iterations, residual, converged, passes: pass + 1, settled: true, runaway: null };
    }
    return { T, j, iterations, residual, converged, passes: PASSES, settled: false, runaway: null };
  }

  /**
   * What each current did at the temperatures of fin (the same at 20 °C: cold), each with the parts it heats (sources
   * gets each one's heat, warnings what there is to say); and how dense the current runs at each node (A/mm², from each
   * element's potential at its nodes, averaged over the elements round each by their volume), and where most.
   */
  report(fin: JouleAt, cold: JouleAt, sources: ThermalResult["sources"], warnings: string[]): { currents: CurrentResult[]; peak: ThermalResult["currentPeak"]; J: Float64Array } {
    const { c, E, X, ne, nn } = this.mesh;
    const parts = this.inp.parts;
    const names = new Set(parts.map((p) => p.name));
    const currents = this.wires.map((w, i): CurrentResult => {
      const f = fin.per[i];
      const shares = new Map<string, number>();
      let all = 0;
      if (names.size > 1) {
        const own = c.currentPower(Float64Array.from(w.phi!, (v) => v * f.volts)).power;
        for (let e = 0; e < ne; e++) {
          if (!(own[e] > 0)) continue;
          const nm = parts[this.mesh.partOfElement(e)].name;
          shares.set(nm, (shares.get(nm) ?? 0) + own[e]);
          all += own[e];
        }
      } else {
        shares.set(parts[0].name, 1);
        all = 1;
      }
      const heats = [...shares]
        .map(([name, wv]) => ({ name, share: wv / Math.max(all, 1e-30) }))
        .filter((x) => x.share >= 0.01)
        .sort((a, b) => b.share - a.share);
      sources.push({ label: w.cs.label, watts: f.watts, why: `I²R, ${amps(f.amps)} through ${ohms(f.ohms)}` });
      return { label: w.cs.label, from: describeRegion(w.cs.from), to: describeRegion(w.cs.to), amps: f.amps, volts: f.volts, ohms: f.ohms, watts: f.watts, cold: cold.per[i], driven: w.cs.amps !== undefined ? "amps" : "volts", parts: heats };
    });
    const made = currents.reduce((a, x) => a + x.watts, 0);
    if (Math.abs(made - fin.total) > 0.02 * Math.max(fin.total, 1e-12))
      warnings.push(`The currents share conductors, so their heat together (${fmt(fin.total, 3)} W) is not the sum of each one's I²R (${fmt(made, 3)} W); the temperatures use the heat together.`);
    for (const s of this.said) warnings.push(s);
    if (this.conducts.some((x) => x)) for (const n of new Set(this.ems.flatMap((m) => (m.note && m.conductor ? [m.note] : [])))) warnings.push(n);

    const J = nodeDensity(E, X, ne, nn, fin.sigma, fin.phi, this.vol);
    let best = -1;
    for (let n = 0; n < nn; n++) if (J[n] > 0 && (best < 0 || J[n] > J[best])) best = n;
    let peak: ThermalResult["currentPeak"];
    if (best >= 0) {
      // the density over most of where it runs (the median by volume of the elements carrying over 2% of the most), to
      // say how much it crowds at its peak
      let top = 0;
      for (let e = 0; e < ne; e++) top = Math.max(top, fin.density[e]);
      const run: number[] = [];
      let vol = 0;
      for (let e = 0; e < ne; e++)
        if (fin.density[e] > 0.02 * top) {
          run.push(e);
          vol += this.vol[e];
        }
      run.sort((a, b) => fin.density[a] - fin.density[b]);
      let typical = J[best];
      let acc = 0;
      for (const e of run) {
        acc += this.vol[e];
        if (acc >= vol / 2) {
          typical = fin.density[e];
          break;
        }
      }
      const at: V3 = [X[3 * best], X[3 * best + 1], X[3 * best + 2]];
      peak = { value: J[best], at, part: parts[this.mesh.partOfNode(best)].name, typical };
    }
    return { currents, peak, J };
  }
}

/**
 * How dense the current runs at each node, A/mm²: σ·|∇φ| at each of an element's nodes (the gradient of its quadratic
 * potential, straight within it), averaged over the elements round the node by their volume; none where none conducts.
 */
function nodeDensity(E: Uint32Array, X: Float64Array, ne: number, nn: number, sigma: Float64Array, phi: Float64Array, vol: Float64Array): Float64Array {
  const J = new Float64Array(nn);
  const w = new Float64Array(nn);
  const g = new Float64Array(12);
  const G = new Float64Array(12);
  // the edges' corners, as the core numbers the nodes in the middle of them (4 + edge)
  const EA = [0, 1, 0, 0, 1, 2];
  const EB = [1, 2, 2, 3, 3, 3];
  for (let e = 0; e < ne; e++) {
    if (!(sigma[e] > 0)) continue;
    const o = 10 * e;
    const [a0, a1, a2, a3] = [E[o], E[o + 1], E[o + 2], E[o + 3]];
    const d = (b: number, k: number) => X[3 * b + k] - X[3 * a0 + k];
    const d1 = [d(a1, 0), d(a1, 1), d(a1, 2)];
    const d2 = [d(a2, 0), d(a2, 1), d(a2, 2)];
    const d3 = [d(a3, 0), d(a3, 1), d(a3, 2)];
    const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const c23 = cross(d2, d3);
    const c31 = cross(d3, d1);
    const c12 = cross(d1, d2);
    const det = d1[0] * c23[0] + d1[1] * c23[1] + d1[2] * c23[2];
    if (!(Math.abs(det) > 0)) continue;
    // each corner's barycentric coordinate's gradient
    for (let k = 0; k < 3; k++) {
      g[3 + k] = c23[k] / det;
      g[6 + k] = c31[k] / det;
      g[9 + k] = c12[k] / det;
      g[k] = -(g[3 + k] + g[6 + k] + g[9 + k]);
    }
    // the potential's gradient at each corner: 3φ_a·g_a − Σ φ_b·g_b over the other corners, + 4 φ_m·g_b over the edges
    // (a, b) from it
    G.fill(0);
    for (let a = 0; a < 4; a++) {
      for (let b = 0; b < 4; b++) {
        const f = (a === b ? 3 : -1) * phi[E[o + b]];
        for (let k = 0; k < 3; k++) G[3 * a + k] += f * g[3 * b + k];
      }
      for (let m = 0; m < 6; m++) {
        const b = EA[m] === a ? EB[m] : EB[m] === a ? EA[m] : -1;
        if (b < 0) continue;
        const f = 4 * phi[E[o + 4 + m]];
        for (let k = 0; k < 3; k++) G[3 * a + k] += f * g[3 * b + k];
      }
    }
    const v = vol[e];
    const s = sigma[e];
    for (let a = 0; a < 4; a++) {
      const n = E[o + a];
      J[n] += v * s * Math.hypot(G[3 * a], G[3 * a + 1], G[3 * a + 2]);
      w[n] += v;
    }
    // at an edge's middle, halfway between its corners'
    for (let m = 0; m < 6; m++) {
      const [i, j] = [EA[m], EB[m]];
      const n = E[o + 4 + m];
      J[n] += v * s * Math.hypot((G[3 * i] + G[3 * j]) / 2, (G[3 * i + 1] + G[3 * j + 1]) / 2, (G[3 * i + 2] + G[3 * j + 2]) / 2);
      w[n] += v;
    }
  }
  for (let n = 0; n < nn; n++) if (w[n] > 0) J[n] /= w[n];
  return J;
}

const fmt = (n: number, d = 2) => String(Math.round(n * 10 ** d) / 10 ** d);
