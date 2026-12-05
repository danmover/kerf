// Heat through a part in quadratic tetrahedra on its own shape (step 5.8 of Kerf v2): the part meshed as for a strength
// study (tetStructural.ts), but far coarser, since a temperature field is smooth and quadratic elements follow it
// closely with a twentieth of them; the films, radiation, heat let in and held temperatures on the mesh's boundary
// faces, which lie on the part's faces; and conduction, radiation and a warm-up over time solved in the core in Rust
// (kerf_fe::tet::heat): the steady temperatures by Newton's method on the radiation, a warm-up by backward differences
// of varying order and step, each step's error kept to a thousandth of how far the temperatures have moved. The voxels
// (structural.ts runHeat) still take assemblies, current and the stresses temperatures cause; tetHeatCannot says which.

import { allowableStress } from "../materials";
import { describeRegion, type RegionSpec } from "../spec";
import { tempLimit } from "../thermalMaterials";
import type { FeCore, TetModel } from "./core";
import { FeaError, type PartField, type Progress, type StructuralInput, type StructuralResult, type ThermalResult } from "./structural";
import { FACE_ANGLE, LATTICE_PER_SIZE, MAX_TETS, TETS_PER_TARGET, faceGeometry, gridPoints, interiorGrid, meshArea, selectRegion, surfaceVolume, tetVolume, type RegionCtx, type Sel } from "./tetStructural";
import type { V3 } from "./voxel";

/**
 * A heat study's lattice over a strength study's: a twentieth of its tetrahedra, about one to four voxels at the same
 * resolution (the heat verification cases come out the same with four times as many).
 */
const HEAT_COARSER = Math.cbrt(4 * TETS_PER_TARGET);
/** each linear solve's relative residual, and its iterations at most */
const HEAT_TOL = 1e-9;
const HEAT_ITERATIONS = 2000;
/** a warm-up's steps: each one's error kept to this share of how far the temperatures have moved since the start */
const WARM_RTOL = 1e-3;
/** a warm-up stops short after this many steps */
const WARM_STEPS = 3000;

/** Why the tetrahedra cannot take this heat study (null: they can). */
export function tetHeatCannot(inp: StructuralInput): string | null {
  if (inp.elements) return `${inp.elements} elements`;
  if (inp.parts.length !== 1) return "an assembly";
  if (inp.printed || inp.parts.some((p) => p.print)) return "a printed part";
  if (inp.parts.some((p) => p.beam || p.shell)) return "a frame member or wall";
  if (inp.thermal?.currents?.length) return "current through the parts";
  return null;
}

/**
 * The heat study (inp.thermal, nothing holding the part) in quadratic tetrahedra, or null where they do not do for it
 * (the part has no inside at that element size, its surface is open, or the core is too old): the voxels solve it then.
 */
export function runTetHeat(inp: StructuralInput, core: FeCore, progress: Progress): StructuralResult | null {
  const t0 = now();
  const part = inp.parts[0];
  const mat = inp.materials[part.material];
  const P = part.mesh.positions;
  const I = part.mesh.indices;
  const lo: V3 = [Infinity, Infinity, Infinity],
    hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3)
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], P[i + a]);
      hi[a] = Math.max(hi[a], P[i + a]);
    }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const vol = Math.abs(surfaceVolume(P, I));
  if (!(vol > 0) || !(diag > 0)) return null;
  // a strength study's lattice, and a heat study's coarser one, kept to half the part's typical thickness (twice its
  // volume over its area) so that a thin wall still meshes; where that fails, the strength study's
  const hS = inp.h !== undefined ? inp.h * LATTICE_PER_SIZE : Math.cbrt((12 * vol) / Math.min(inp.target * TETS_PER_TARGET, MAX_TETS));
  const area = meshArea(P, I);
  const hH = Math.max(hS, Math.min(hS * HEAT_COARSER, area > 0 ? vol / area : Infinity));
  progress("Meshing the part in tetrahedra", 0.02);
  for (const h of hH > hS ? [hH, hS] : [hS]) {
    if ((12 * vol) / h ** 3 > MAX_TETS) continue;
    const m = core.tet(Float64Array.from(P), Uint32Array.from(I), null, FACE_ANGLE, h, mat.E, mat.nu, part.normals ? Float64Array.from(part.normals) : null);
    if (!m) continue;
    try {
      const r = heatOn(m, inp, t0, h, lo, hi, diag, progress);
      if (r) return r;
    } finally {
      m.drop();
    }
  }
  return null;
}

/** The heat study on the part's mesh m (lattice spacing h). */
function heatOn(m: TetModel, inp: StructuralInput, t0: number, h: number, lo: V3, hi: V3, diag: number, progress: Progress): StructuralResult | null {
  const info = m.info;
  // an open surface fills wrongly; a mesh far off the surface's volume is not the part
  if (info.openEdges > 0 || Math.abs(info.volume - info.surfaceVolume) > 0.02 * info.surfaceVolume) return null;
  if (!m.canHeat) return null;
  const part = inp.parts[0];
  const th = inp.thermal!;
  const tm = inp.thermalMaterials![part.material];
  const X = m.nodes();
  const F = m.faces();
  const E = m.elements();
  const nn = info.nodes;
  const nf = info.faces;
  const ne = info.elements;
  const pos = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
  const tMesh = now();
  progress("Heat: setting up", 0.2);
  const { fArea, fNorm, fMid } = faceGeometry(X, F, nf);
  const region: RegionCtx = { part, P: part.mesh.positions, h, pad: 0.25 * h + 1e-6 * diag, X, F, nf, fArea, fNorm, fMid };
  const select = (r: RegionSpec): Sel => selectRegion(region, r);
  const warnings: string[] = [];

  // cooling: each film on the faces it reaches that earlier ones left, the overall cooling on the rest; radiation from all
  const hF = new Float64Array(nf);
  const taF = new Float64Array(nf).fill(th.ambient);
  const epsF = new Float64Array(nf);
  const fluxF = new Float64Array(nf);
  const covered = new Uint8Array(nf);
  th.films.forEach((fl, i) => {
    const sel = select(fl.region);
    if (!sel.faces.length) throw new FeaError(`Cooling ${i + 1} (film on ${describeRegion(fl.region)}) does not touch the parts' surface. Move the zone onto the part.`);
    for (const k of sel.faces) {
      if (covered[k]) continue;
      covered[k] = 1;
      hF[k] = fl.h / 1e6;
      taF[k] = fl.ambient ?? th.ambient;
    }
  });
  const eps = th.emissivity !== undefined && th.emissivity > 0 ? Math.min(1, th.emissivity) : 0;
  for (let k = 0; k < nf; k++) {
    if (!covered[k]) hF[k] = th.cooling / 1e6;
    epsF[k] = eps;
  }

  // heat made: through the part's volume, or let in evenly over a region of its surface
  const sources: ThermalResult["sources"] = [];
  let made = 0;
  th.heat.forEach((hl, i) => {
    if (!(Number.isFinite(hl.watts) && hl.watts >= 0)) throw new FeaError(`Heat ${i + 1} (${hl.label}): the power should be a number of watts, 0 or more.`);
    const why = hl.why ? { why: hl.why } : {};
    if (hl.id !== undefined || hl.part !== undefined) {
      if (hl.id !== undefined ? hl.id !== part.id : hl.part !== part.name) throw new FeaError(`Heat ${i + 1} (${hl.label}): "${hl.part ?? hl.id}" is not one of the analysed parts (${part.name}). Add it to parts:.`);
      made += hl.watts;
      sources.push({ label: hl.label, watts: hl.watts, ...why });
    } else if (hl.region) {
      const sel = select(hl.region);
      if (!sel.faces.length || !(sel.area > 0)) throw new FeaError(`Heat ${i + 1} (${hl.label} on ${describeRegion(hl.region)}) does not touch the parts' surface. Move the zone onto the part.`);
      for (const k of sel.faces) fluxF[k] += hl.watts / sel.area;
      sources.push({ label: hl.label, watts: hl.watts, ...why });
    }
  });

  // surfaces held at a temperature; a face held all over is pressed against what holds it, so the air neither cools
  // it nor takes its radiation
  const fixed = new Float64Array(nn).fill(NaN);
  th.fixed.forEach((ft, i) => {
    const sel = select(ft.region);
    if (!sel.held.size) throw new FeaError(`Held temperature ${i + 1} (${fmt(ft.temp, 0)} °C on ${describeRegion(ft.region)}) does not touch the parts' surface. Move the zone onto the part.`);
    for (const n of sel.held.keys()) fixed[n] = ft.temp;
  });
  for (let k = 0; k < nf; k++) {
    let all = true;
    for (let q = 0; q < 6 && all; q++) all = Number.isFinite(fixed[F[8 * k + q]]);
    if (all) hF[k] = epsF[k] = 0;
  }
  const q = made / info.volume;
  // in a steady state, heat made in a piece of the part with no way out has no answer
  const trapped = trappedHeat(E, ne, nn, X, F, nf, q, fluxF, fArea, hF, epsF, fixed);
  const warm = th.time !== undefined && th.time > 0;
  if (trapped > 1e-9 && !warm)
    throw new FeaError(
      `The ${fmt(trapped, 2)} W made in ${part.name} has nowhere to go: no cooling, film or held temperature reaches it, so it would heat up without limit. ` +
        `Give it cooling: (for example cooling: "still air"), a film(...) or a held temperature, or run a warm-up with time: to see how hot it gets.`,
    );
  const faces = new Float64Array(4 * nf);
  for (let k = 0; k < nf; k++) {
    faces[4 * k] = hF[k];
    faces[4 * k + 1] = taF[k];
    faces[4 * k + 2] = epsF[k];
    faces[4 * k + 3] = fluxF[k];
  }
  // W/(m·K) to W/(mm·K); g/cm³ to g/mm³, times J/(g·K)
  m.heatSet(tm.k / 1000, (tm.density / 1000) * tm.cp, q, th.ambient, faces, fixed);
  const tSetup = now();

  const limit = tempLimit(tm, th.maxTemp);
  let T: Float64Array;
  let iterations = 0,
    residual = 0,
    converged = true;
  let balance: ThermalResult["balance"] = null;
  let transient: ThermalResult["transient"];
  if (warm) {
    const time = th.time!;
    const start = th.start ?? th.ambient;
    let top = start;
    for (let n = 0; n < nn; n++) if (fixed[n] > top) top = fixed[n];
    const times = [0];
    const maxs = [top];
    progress("Heat: warming up", 0.25);
    m.warmBegin(time, start, WARM_RTOL);
    let more = true;
    for (let s = 0; more && s < WARM_STEPS; s++) {
      more = m.warmStep(1, HEAT_TOL, HEAT_ITERATIONS);
      const st = m.warmState(true);
      times.push(st.t);
      maxs.push(largest(st.temps!));
      progress("Heat: warming up", 0.25 + 0.6 * Math.min(1, st.t / time));
    }
    const st = m.warmState(true);
    T = Float64Array.from(st.temps!);
    iterations = st.iterations;
    residual = st.residual;
    if (!st.done) {
      converged = false;
      warnings.push(`The warm-up stopped after ${WARM_STEPS} steps at ${fmt(st.t, 1)} s of the ${fmt(time, 1)} s asked for.`);
    }
    let settles: number | null = null;
    if (trapped <= 1e-9) {
      progress("Heat: where it settles", 0.87);
      const ss = m.heatSteady(T, HEAT_TOL, HEAT_ITERATIONS);
      iterations += ss.iterations;
      settles = largest(ss.temps);
    }
    // the moment it first passes its limit, between the steps either side
    let overLimit: { part: string; time: number } | null = null;
    const i = maxs.findIndex((v) => v > limit.limit);
    if (i >= 0) overLimit = { part: part.name, time: i === 0 ? 0 : times[i - 1] + ((limit.limit - maxs[i - 1]) / Math.max(maxs[i] - maxs[i - 1], 1e-12)) * (times[i] - times[i - 1]) };
    transient = { time, start, times, max: maxs, parts: [{ name: part.name, max: maxs }], settles, overLimit };
  } else {
    progress("Heat: solving", 0.3);
    const s = m.heatSteady(new Float64Array(nn).fill(th.ambient), HEAT_TOL, HEAT_ITERATIONS);
    T = Float64Array.from(s.temps);
    iterations = s.iterations;
    residual = s.residual;
    converged = s.converged;
    balance = m.heatBalance(T);
  }
  const tSolve = now();
  if (!converged && residual > HEAT_TOL * 10) warnings.push(`The heat solver stopped at a relative residual of ${residual.toExponential(1)}; temperatures may be off by a few percent.`);
  if (tm.note) warnings.push(tm.note);
  progress("Heat: done", 0.95);

  // the temperatures on the part's surface and on a grid through it, through the elements they are in
  const PF = part.mesh.positions;
  const nv = PF.length / 3;
  const grid = interiorGrid(lo, hi, h);
  const nGrid = grid.n[0] * grid.n[1] * grid.n[2];
  const pts = new Float64Array(3 * (nv + nGrid));
  pts.set(PF);
  gridPoints(pts, 3 * nv, grid);
  const at = m.scalarAt(T, pts);
  const stats = tempStats(T, X, E, ne, F, nf, h, diag, th.ambient, pos);
  const temp = new Float32Array(nv);
  const range: [number, number] = [stats.lo.value, stats.hi.value];
  for (let v = 0; v < nv; v++) {
    const x = Number.isFinite(at[v]) ? at[v] : T[stats.hi.n];
    temp[v] = x;
    range[0] = Math.min(range[0], x);
    range[1] = Math.max(range[1], x);
  }
  const inside = new Float32Array(nGrid);
  for (let g = 0; g < nGrid; g++) if (Number.isFinite(at[nv + g])) inside[g] = at[nv + g];
  const result: ThermalResult = {
    ambient: th.ambient,
    ...(th.ambientWhy ? { ambientWhy: th.ambientWhy } : {}),
    cooling: th.coolingText,
    maxTemp: { value: stats.hi.value, at: pos(stats.hi.n), part: part.name },
    minTemp: { value: stats.lo.value, at: pos(stats.lo.n) },
    parts: [{ name: part.name, max: stats.hi.value, mean: stats.mean, at: pos(stats.hi.n), limit: limit.limit, limitWhy: limit.why, material: tm.name, assumed: !!tm.assumed }],
    sources,
    balance,
    ...(transient ? { transient } : {}),
    hotSpots: stats.spots.map((n) => ({ at: pos(n), temp: T[n], part: part.name })),
    solve: { iterations, residual, converged, ms: tSolve - tSetup },
  };
  const fields: PartField = {
    id: part.id,
    name: part.name,
    positions: Float32Array.from(PF),
    normals: part.normals ?? null,
    indices: part.mesh.indices,
    disp: new Float32Array(3 * nv),
    stress: new Float32Array(nv),
    strain: new Float32Array(nv),
    safety: new Float32Array(nv).fill(1e6),
    temp,
  };
  let free = 0;
  for (let n = 0; n < nn; n++) if (!Number.isFinite(fixed[n])) free++;
  const mat = inp.materials[part.material];
  const tEnd = now();
  progress("Done", 1);
  return {
    label: inp.label,
    interior: { origin: grid.origin, step: grid.step, n: grid.n, temp: inside },
    // h: the element size this stands for, as a heat study's resolution takes it
    mesh: {
      h: h / (LATTICE_PER_SIZE * HEAT_COARSER),
      cell: [h, h, h],
      grid: [0, 0, 0],
      elements: ne,
      nodes: nn,
      dofs: free,
      levels: info.levels || 1,
      partial: 0,
      tets: { order: 2, size: h, smallest: info.smallest, sharpCorners: info.sharpCorners, missedCorners: info.missedCorners, edgeNodes: info.edgeNodes },
    },
    solve: { iterations, residual, converged, history: [], ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tEnd - tSolve, total: tEnd - t0 }, core: true, ...(m.threads > 1 ? { threads: m.threads } : {}) },
    maxDisp: { value: 0, at: [0, 0, 0] },
    maxStress: { value: 0, at: [0, 0, 0], nearBoundary: false, away: null },
    maxStrain: { value: 0, at: [0, 0, 0] },
    minSafety: { value: 1e6, at: [0, 0, 0], mode: "yield", allowable: 0, material: mat.name, nearBoundary: false, away: null },
    layer: null,
    hotSpots: [],
    applied: [0, 0, 0],
    reaction: [0, 0, 0],
    equilibrium: 0,
    mass: (info.volume / 1000) * mat.density,
    volume: info.volume,
    loads: [],
    supports: [],
    gravity: null,
    parts: [fields],
    ranges: { stress: [0, 0], disp: [0, 0], strain: [0, 0], safety: [1e6, 1e6], temp: range },
    warnings,
    materials: inp.materials.map((mm) => {
      const a = allowableStress(mm, inp.cycles);
      return { name: mm.name, E: mm.E, yield: mm.yield, allowable: a.value, basis: a.basis, layerFactor: mm.layerFactor, assumed: !!mm.assumed };
    }),
    thermal: result,
    heatOnly: true,
  };
}

/**
 * The heat made in the pieces of the mesh heat cannot cross between (elements sharing a node conduct) that nothing
 * takes heat from (no film, radiation or held node), W.
 */
function trappedHeat(E: Uint32Array, ne: number, nn: number, X: Float64Array, F: Uint32Array, nf: number, q: number, flux: Float64Array, fArea: Float64Array, hF: Float64Array, epsF: Float64Array, fixed: Float64Array): number {
  const up = new Int32Array(nn);
  for (let n = 0; n < nn; n++) up[n] = n;
  const find = (a: number) => {
    while (up[a] !== a) a = up[a] = up[up[a]];
    return a;
  };
  for (let e = 0; e < ne; e++) {
    const a = find(E[10 * e]);
    for (let c = 1; c < 10; c++) {
      const b = find(E[10 * e + c]);
      if (b !== a) up[b] = a;
    }
  }
  const watts = new Float64Array(nn);
  const out = new Uint8Array(nn);
  if (q > 0) for (let e = 0; e < ne; e++) watts[find(E[10 * e])] += q * tetVolume(X, E[10 * e], E[10 * e + 1], E[10 * e + 2], E[10 * e + 3]);
  for (let k = 0; k < nf; k++) {
    const r = find(F[8 * k]);
    watts[r] += flux[k] * fArea[k];
    if (hF[k] > 0 || epsF[k] > 0) out[r] = 1;
  }
  for (let n = 0; n < nn; n++) if (Number.isFinite(fixed[n])) out[find(n)] = 1;
  let trapped = 0;
  for (let n = 0; n < nn; n++) if (up[n] === n && !out[n]) trapped += watts[n];
  return trapped;
}

/**
 * The hottest and coolest nodes, the mean over the part's volume (of the quadratic field: a fifth of each element's
 * volume at its edges' middles, less a twentieth at its corners), and the hottest surface spots, spread apart.
 */
function tempStats(T: Float64Array, X: Float64Array, E: Uint32Array, ne: number, F: Uint32Array, nf: number, h: number, diag: number, ambient: number, pos: (n: number) => V3) {
  let hiN = 0,
    loN = 0;
  for (let n = 1; n < T.length; n++) {
    if (T[n] > T[hiN]) hiN = n;
    if (T[n] < T[loN]) loN = n;
  }
  let sum = 0,
    vol = 0;
  for (let e = 0; e < ne; e++) {
    const o = 10 * e;
    const v = tetVolume(X, E[o], E[o + 1], E[o + 2], E[o + 3]);
    sum += v * ((T[E[o + 4]] + T[E[o + 5]] + T[E[o + 6]] + T[E[o + 7]] + T[E[o + 8]] + T[E[o + 9]]) / 5 - (T[E[o]] + T[E[o + 1]] + T[E[o + 2]] + T[E[o + 3]]) / 20);
    vol += v;
  }
  const surface = new Uint8Array(T.length);
  for (let k = 0; k < nf; k++) for (let q = 0; q < 6; q++) surface[F[8 * k + q]] = 1;
  const cand: number[] = [];
  for (let n = 0; n < T.length; n++) if (surface[n]) cand.push(n);
  cand.sort((a, b) => T[b] - T[a] || a - b);
  const maxT = T[hiN];
  const spots: number[] = [];
  for (const n of cand) {
    if (spots.length >= 3 || T[n] - ambient < 0.5 * (maxT - ambient) || maxT - ambient < 0.5) break;
    const p = pos(n);
    if (spots.every((s) => dist(pos(s), p) > Math.max(6 * h, 0.12 * diag))) spots.push(n);
  }
  return { hi: { n: hiN, value: maxT }, lo: { n: loN, value: T[loN] }, mean: vol > 0 ? sum / vol : maxT, spots };
}

function largest(v: ArrayLike<number>): number {
  let m = -Infinity;
  for (let i = 0; i < v.length; i++) if (v[i] > m) m = v[i];
  return m;
}

const fmt = (n: number, d = 2) => String(Math.round(n * 10 ** d) / 10 ** d);
const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
