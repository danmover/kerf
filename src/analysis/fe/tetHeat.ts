// Heat through a part in quadratic tetrahedra on its own shape (step 5.8 of Kerf v2): the part meshed as for a strength
// study (tetStructural.ts), but far coarser, since a temperature field is smooth and quadratic elements follow it
// closely with a twentieth of them; the films, radiation, heat let in and held temperatures on the mesh's boundary
// faces, which lie on the part's faces; and conduction, radiation and a warm-up over time solved in the core in Rust
// (kerf_fe::tet::heat): the steady temperatures by Newton's method on the radiation, a warm-up by backward differences
// of varying order and step, each step's error kept to a thousandth of how far the temperatures have moved. An
// assembly's parts are each meshed so and solved as one mesh (kerf_fe::tet::heat_parts), heat passing where they touch
// as through one piece, or through the contact conductance a joint() gives (paste, a pad, bare metal pressed together).
// Current through the parts' conductors makes its heat where it runs, more as they warm (tetCurrent.ts). A study that
// holds the parts solves this first and reads its temperatures on its own meshes for the stresses they cause
// (tetTemps; tetStructural.ts Warmth). The voxels (structural.ts runHeat) still take printed parts and walls;
// tetHeatCannot says which.

import { allowableStress, type MechMaterial } from "../materials";
import { describeRegion, type JointSpec, type RegionSpec } from "../spec";
import { tempLimit } from "../thermalMaterials";
import type { FeCore, TetHeats, TetModel } from "./core";
import { FeaError, type FeaPart, type PartField, type Progress, type StructuralInput, type StructuralResult, type ThermalResult } from "./structural";
import { sureError, TetJoule, type JouleAt } from "./tetCurrent";
import {
  FACE_ANGLE,
  LATTICE_PER_SIZE,
  MAX_TETS,
  THIN_SHARE,
  THIN_STEP,
  THIN_TRIES,
  TETS_PER_TARGET,
  faceGeometry,
  gridPoints,
  interiorGrid,
  meshArea,
  overMesh,
  selectOver,
  selectRegion,
  surfaceVolume,
  tetVolume,
  type Over,
  type RegionCtx,
  type Sel,
} from "./tetStructural";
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
/** a part's heat mesh is tried at lattice spacings this much finer each time (heatMesh) */
const HEAT_STEP = Math.SQRT2;
/**
 * a heat study's grid through the parts (the section views) is no finer than half a lattice spacing, where a strength
 * study's is a third: temperatures are smooth, and the grid costs as much to fill as the rest of the post-processing
 */
const HEAT_GRID = 1.5;
/** a mesh is taken for the part when its volume is within this share of the surface's, and the area of its outside too */
const VOLUME_OFF = 0.02;
const AREA_OFF = 0.03;
/**
 * radiation between faces that see one another: about this many patches (pieces of surface sharing one radiosity),
 * and rays traced from them in all for their view factors (kerf_fe::tet::radiation)
 */
const RAD_PATCHES = 800;
const RAD_RAYS = 200_000;
let radBudget = { patches: RAD_PATCHES, rays: RAD_RAYS };

/** Sets radiation between faces' patches and rays (0 rays: each face radiates to the surroundings alone); for tests. */
export function radiationBudget(patches = RAD_PATCHES, rays = RAD_RAYS) {
  radBudget = { patches, rays };
}

/** Why the tetrahedra cannot take this heat study (null: they can). */
export function tetHeatCannot(inp: StructuralInput): string | null {
  if (inp.elements) return `${inp.elements} elements`;
  if (!inp.parts.length) return "no parts";
  if (inp.printed || inp.parts.some((p) => p.print)) return "a printed part";
  if (inp.parts.some((p) => p.beam || p.shell)) return "a frame member or wall";
  return null;
}

/**
 * The heat study (inp.thermal, nothing holding the part) in quadratic tetrahedra, or null where they do not do for it
 * (the part has no inside at that element size, its surface is open, or the core is too old): the voxels solve it then.
 */
export function runTetHeat(inp: StructuralInput, core: FeCore, progress: Progress, keep?: Kept): StructuralResult | null {
  if (inp.parts.length > 1) return runTetHeatParts(inp, core, progress, keep);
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
  // a strength study's lattice, and a heat study's coarser one as far as the part's walls allow (heatMesh)
  const hS = inp.h !== undefined ? inp.h * LATTICE_PER_SIZE : Math.cbrt((12 * vol) / Math.min(inp.target * TETS_PER_TARGET, MAX_TETS));
  progress("Meshing the part in tetrahedra", 0.02);
  const got = heatMesh(core, part, mat, hS, vol, hS, MAX_TETS, 0);
  if (!got) return null;
  let kept = false;
  try {
    const r = heatOn(got.m, inp, t0, got.h, lo, hi, diag, progress, keep);
    if (r && keep?.T) {
      keep.models = [got.m];
      keep.first = [0, got.m.info.nodes];
      kept = true;
    }
    return r;
  } finally {
    if (!kept) got.m.drop();
  }
}

/** What a heat study hands on (keep): its meshes, each part's own, and their temperatures, °C (every node's, the parts' in turn from first). */
interface Kept {
  models?: TetModel[];
  first?: number[];
  T?: Float64Array;
}

/** The temperatures a study holding its parts puts on them (thermal stress), from a heat study solved first (tetTemps). */
export interface TetTemps {
  /** the heat study's own result */
  result: StructuralResult;
  /** part k's temperature at the points (3 numbers each), °C: through its own heat mesh's elements (NaN far off it) */
  at(k: number, points: Float64Array): Float64Array;
  /** gives the heat meshes back */
  drop(): void;
}

/**
 * The heat study for a study that holds its parts (heat: with fix:, the temperatures loading them), solved first on
 * its own meshes as runTetHeat solves it (coarser than the strength study's: a temperature field is smooth, and
 * quadratic elements follow it with far fewer), and each part's temperatures read at any points through them (part
 * by part, so a joint's step in temperature stays where it is); null where the tetrahedra do not do for it.
 */
export function tetTemps(inp: StructuralInput, core: FeCore, progress: Progress): TetTemps | null {
  const keep: Kept = {};
  const result = runTetHeat(inp, core, progress, keep);
  const { models, first, T } = keep;
  if (!result || !models || !first || !T) {
    models?.forEach((m) => m.drop());
    return null;
  }
  return {
    result,
    at: (k, points) => models[k].scalarAt(T.subarray(first[k], first[k + 1]), points),
    drop: () => models.forEach((m) => m.drop()),
  };
}

/**
 * A part's mesh for heat, and its lattice spacing: from the heat lattice (HEAT_COARSER times the strength study's, hS),
 * but no coarser than about the part's thickness (twice its volume over its area, as for a wall), finer by HEAT_STEP at
 * a time while the mesh misses the part's volume by VOLUME_OFF or the area of its outside by AREA_OFF (a lattice too
 * coarse passes over thin fins and walls, or narrows them), down to `floor` (taken on its volume alone). Spacings under
 * hS are tried only while the mesh would have no more than `thin` tetrahedra, and none past `room`. Null where none
 * does, or the surface is open (it fills wrongly at any spacing).
 */
function heatMesh(core: FeCore, part: FeaPart, mat: MechMaterial, hS: number, vol: number, floor: number, room: number, thin: number): { m: TetModel; h: number } | null {
  const P = part.mesh.positions,
    I = part.mesh.indices;
  const area = meshArea(P, I);
  const top = Math.max(hS, Math.min(hS * HEAT_COARSER, area > 0 ? (2 * vol) / area : Infinity));
  const [PF, IF, N] = [Float64Array.from(P), Uint32Array.from(I), part.normals ? Float64Array.from(part.normals) : null];
  for (let h = top; ; h /= HEAT_STEP) {
    const last = h <= floor * (1 + 1e-9);
    if (last) h = floor;
    const est = (12 * vol) / h ** 3;
    if (est > room || (h < hS * (1 - 1e-9) && est > thin)) return null;
    const m = core.tet(PF, IF, null, FACE_ANGLE, h, mat.E, mat.nu, N);
    if (m) {
      if (m.info.openEdges > 0) {
        m.drop();
        return null;
      }
      if (Math.abs(m.info.volume - m.info.surfaceVolume) <= VOLUME_OFF * m.info.surfaceVolume && (last || !(area > 0) || Math.abs(outsideArea(m) - area) <= AREA_OFF * area)) return { m, h };
      m.drop();
    }
    if (last) return null;
  }
}

/** The area of a mesh's outside, its boundary faces taken as the curved six-node triangles they are (four flat ones). */
function outsideArea(m: TetModel): number {
  const X = m.nodes();
  const F = m.faces();
  const tri = (a: number, b: number, c: number) => {
    const u = [X[3 * b] - X[3 * a], X[3 * b + 1] - X[3 * a + 1], X[3 * b + 2] - X[3 * a + 2]];
    const v = [X[3 * c] - X[3 * a], X[3 * c + 1] - X[3 * a + 1], X[3 * c + 2] - X[3 * a + 2]];
    return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  };
  let s = 0;
  for (let k = 0; k < m.info.faces; k++) {
    const [a, b, c, ab, bc, ca] = [F[8 * k], F[8 * k + 1], F[8 * k + 2], F[8 * k + 3], F[8 * k + 4], F[8 * k + 5]];
    s += tri(a, ab, ca) + tri(ab, b, bc) + tri(ca, bc, c) + tri(ab, bc, ca);
  }
  return s;
}

/** The heat study on the part's mesh m (lattice spacing h). */
function heatOn(m: TetModel, inp: StructuralInput, t0: number, h: number, lo: V3, hi: V3, diag: number, progress: Progress, keep?: Kept): StructuralResult | null {
  const info = m.info;
  // an open surface fills wrongly; a mesh far off the surface's volume is not the part
  if (info.openEdges > 0 || Math.abs(info.volume - info.surfaceVolume) > 0.02 * info.surfaceVolume) return null;
  if (!m.canHeat) return null;
  const part = inp.parts[0];
  const th = inp.thermal!;
  if (th.currents?.length && !m.canCurrent) return null;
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
  const warm = th.time !== undefined && th.time > 0;
  const start = warm ? (th.start ?? th.ambient) : th.ambient;
  // current through the part (current() in heat:): what it does at 20 °C, and at the temperature the part starts at
  const joule = th.currents?.length ? new TetJoule({ c: m, E, X, ne, nn, partOfElement: () => 0, partOfNode: () => 0, select, insulated: false }, inp) : null;
  const cold = joule ? joule.at(null, 20) : null;
  let jl: JouleAt | null = joule ? (start === 20 ? cold : joule.at(null, start)) : null;
  // in a steady state, heat made in a piece of the part with no way out has no answer
  const trapped = trappedHeat(E, ne, nn, X, F, nf, q, fluxF, fArea, hF, epsF, fixed, jl?.p);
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
  // the current's heat in each element on top, at the temperatures the part starts at; and the films' cooling over
  // all, W/K, where nothing is held and nothing radiates (a current whose heat rises faster as it warms runs away)
  const base = new Float64Array(joule ? ne : 0).fill(q);
  if (joule) joule.heat(jl!, base);
  const films = filmsAlone(hF, fArea, fixed, eps);
  // radiation between faces that see one another (none where every face looks away from the rest of the part)
  const tRad = now();
  const seen = eps > 0 && radBudget.rays > 0 ? m.heatRadiate(radBudget.patches, radBudget.rays) : null;
  const radiation = seen ? { ...seen, ms: now() - tRad } : undefined;
  const tSetup = now();
  let cur: ReturnType<TetJoule["report"]> | null = null;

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
      // the current's heat for the next step, at the temperatures this one reached
      if (joule) {
        jl = joule.at(st.temps!, 0);
        joule.heat(jl, base);
      }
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
    // what the currents did at the end, before working out where it settles moves them on
    if (joule) cur = joule.report(jl!, cold!, sources, warnings);
    let settles: number | null = null;
    let runsAway = false;
    if (trapped <= 1e-9) {
      progress("Heat: where it settles", 0.87);
      if (joule) {
        const ss = joule.settle((x) => m.heatSteady(x, HEAT_TOL, HEAT_ITERATIONS), T, jl!, base, { cold: cold!.total, cooling: films, radiates: eps > 0, max: HEAT_ITERATIONS }, () => undefined);
        if (ss.runaway === null) {
          iterations += ss.iterations;
          settles = largest(ss.T);
        } else {
          runsAway = true;
          warnings.push(ss.runaway);
        }
      } else {
        const ss = m.heatSteady(T, HEAT_TOL, HEAT_ITERATIONS);
        iterations += ss.iterations;
        settles = largest(ss.temps);
      }
    }
    // the moment it first passes its limit, between the steps either side
    let overLimit: { part: string; time: number } | null = null;
    const i = maxs.findIndex((v) => v > limit.limit);
    if (i >= 0) overLimit = { part: part.name, time: i === 0 ? 0 : times[i - 1] + ((limit.limit - maxs[i - 1]) / Math.max(maxs[i] - maxs[i - 1], 1e-12)) * (times[i] - times[i - 1]) };
    transient = { time, start, times, max: maxs, parts: [{ name: part.name, max: maxs }], settles, ...(runsAway ? { runsAway } : {}), overLimit };
  } else {
    progress("Heat: solving", 0.3);
    const T0 = new Float64Array(nn).fill(th.ambient);
    if (joule) {
      // the current's heat and the temperatures it brings, together
      const st = joule.settle((x) => m.heatSteady(x, HEAT_TOL, HEAT_ITERATIONS), T0, jl!, base, { cold: cold!.total, cooling: films, radiates: eps > 0, max: HEAT_ITERATIONS }, (k) => progress("Heat: current and temperature", Math.min(0.85, 0.3 + 0.05 * k)));
      if (st.runaway !== null) throw sureError(st.runaway);
      T = Float64Array.from(st.T);
      jl = st.j;
      iterations = st.iterations;
      residual = st.residual;
      converged = st.converged;
      if (!st.settled) warnings.push(`The current's heat and the temperatures it makes had not quite settled after ${st.passes} passes; the temperatures may be off by a degree or two.`);
      cur = joule.report(jl, cold!, sources, warnings);
    } else {
      const s = m.heatSteady(T0, HEAT_TOL, HEAT_ITERATIONS);
      T = Float64Array.from(s.temps);
      iterations = s.iterations;
      residual = s.residual;
      converged = s.converged;
    }
    balance = m.heatBalance(T);
  }
  const tSolve = now();
  if (!converged && residual > HEAT_TOL * 10) warnings.push(`The heat solver stopped at a relative residual of ${residual.toExponential(1)}; temperatures may be off by a few percent.`);
  if (tm.note) warnings.push(tm.note);
  progress("Heat: done", 0.95);

  // the temperatures on the part's surface and on a grid through it, through the elements they are in
  const PF = part.mesh.positions;
  const nv = PF.length / 3;
  const grid = interiorGrid(lo, hi, HEAT_GRID * h);
  const nGrid = grid.n[0] * grid.n[1] * grid.n[2];
  const gp = new Float64Array(3 * nGrid);
  gridPoints(gp, 0, grid);
  const at = m.scalarAt(T, Float64Array.from(PF));
  const atGrid = m.scalarOutside(T, gp, 1).values;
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
  for (let g = 0; g < nGrid; g++) if (Number.isFinite(atGrid[g])) inside[g] = atGrid[g];
  // how dense the current runs, on the surface and through the grid (none outside the conductors)
  let current: Float32Array | undefined;
  let currentIn: Float32Array | undefined;
  const ranges: StructuralResult["ranges"] = { stress: [0, 0], disp: [0, 0], strain: [0, 0], safety: [1e6, 1e6], temp: range };
  if (cur) {
    current = densityOn(m.scalarAt(cur.J, Float64Array.from(PF)));
    currentIn = densityOn(m.scalarOutside(cur.J, gp, 1).values);
    ranges.current = [0, Math.max(largest(current), cur.peak?.value ?? 0)];
  }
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
    ...(radiation ? { radiation } : {}),
    ...(cur ? { currents: cur.currents, ...(cur.peak ? { currentPeak: cur.peak } : {}) } : {}),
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
    ...(current ? { current } : {}),
  };
  let free = 0;
  for (let n = 0; n < nn; n++) if (!Number.isFinite(fixed[n])) free++;
  const mat = inp.materials[part.material];
  const tEnd = now();
  progress("Done", 1);
  if (keep) keep.T = T;
  return {
    label: inp.label,
    interior: { origin: grid.origin, step: grid.step, n: grid.n, temp: inside, ...(currentIn ? { current: currentIn } : {}) },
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
    ranges,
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
 * An assembly's heat study: each part meshed on its own at the heat study's spacing (as runJoined meshes them, a part too
 * thin for it finer), the meshes solved as one with heat passing where the parts touch, as through one piece or through
 * the joints: asked for; or null where they do not do for it (as runTetHeat).
 */
function runTetHeatParts(inp: StructuralInput, core: FeCore, progress: Progress, keep?: Kept): StructuralResult | null {
  const t0 = now();
  if (!core.heatsParts) return null;
  const parts = inp.parts;
  const np = parts.length;
  const lo: V3 = [Infinity, Infinity, Infinity],
    hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    const P = p.mesh.positions;
    for (let i = 0; i < P.length; i += 3)
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], P[i + a]);
        hi[a] = Math.max(hi[a], P[i + a]);
      }
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const vols = parts.map((p) => Math.abs(surfaceVolume(p.mesh.positions, p.mesh.indices)));
  const vol = vols.reduce((s, v) => s + v, 0);
  if (!vols.every((v) => v > 0) || !(diag > 0)) return null;
  // the assembly's strength lattice, and each part's heat lattice from it as for one part
  const hS = inp.h !== undefined ? inp.h * LATTICE_PER_SIZE : Math.cbrt((12 * vol) / Math.min(inp.target * TETS_PER_TARGET, MAX_TETS));
  const models: TetModel[] = [];
  const hs: number[] = [];
  let kept = false;
  try {
    let tets = 0;
    for (let k = 0; k < np; k++) {
      progress(`Meshing the parts in tetrahedra (${k + 1} of ${np})`, 0.02 + (0.12 * k) / np);
      const part = parts[k];
      // (a part too thin or small for the lattice, a screw or a pin, finer while it stays a modest share of the whole)
      const got = heatMesh(core, part, inp.materials[part.material], hS, vols[k], hS / THIN_STEP ** (THIN_TRIES - 1), MAX_TETS - tets, (THIN_SHARE * 12 * vol) / hS ** 3);
      if (!got) return null;
      models.push(got.m);
      hs.push(got.h);
      tets += got.m.info.elements;
    }
    if (!models[0].canHeat) return null;
    // (with currents, the pairs a pad or paste lies between, which carry none)
    const currents = !!inp.thermal!.currents?.length;
    const jp = jointPairs(inp.thermal!.joints, parts);
    const hp = core.heats(models, jp.pairs, currents ? jp.open : undefined);
    if (!hp) return null;
    try {
      if (currents && !hp.canCurrent) return null;
      const r = heatParts(hp, models, hs, inp, t0, lo, hi, diag, progress, jp.open.length > 0, keep);
      if (r && keep?.T) {
        keep.models = models;
        keep.first = Array.from(hp.first);
        kept = true;
      }
      return r;
    } finally {
      hp.drop();
    }
  } finally {
    if (!kept) for (const m of models) m.drop();
  }
}

/**
 * The pairs of parts (by their places) that pass heat through a contact conductance, W/(mm²·K): each pair a joint()
 * names (every copy of each), else joint("all", …)'s; bonded pairs (as one piece) are left out. And the pairs whose
 * joint insulates (a thermal pad or paste), which pass no current.
 */
function jointPairs(joints: JointSpec[] | undefined, parts: StructuralInput["parts"]): { pairs: { a: number; b: number; hc: number }[]; open: { a: number; b: number }[] } {
  const out: { pairs: { a: number; b: number; hc: number }[]; open: { a: number; b: number }[] } = { pairs: [], open: [] };
  if (!joints?.length) return out;
  const all = joints.find((j) => j.a === "all");
  const named = (n: string) => parts.flatMap((p, i) => (p.name === n || (p.group && p.group !== p.name && p.group === n) ? [i] : []));
  const given = new Map<string, JointSpec>();
  for (const j of joints) {
    if (j.a === "all") continue;
    for (const a of named(j.a)) for (const b of named(j.b)) if (a !== b) given.set(`${Math.min(a, b)} ${Math.max(a, b)}`, j);
  }
  for (let a = 0; a < parts.length; a++)
    for (let b = a + 1; b < parts.length; b++) {
      const j = given.get(`${a} ${b}`) ?? all;
      const h = j?.h ?? Infinity;
      if (Number.isFinite(h) && h > 0) out.pairs.push({ a, b, hc: h / 1e6 });
      if (j?.insulates) out.open.push({ a, b });
    }
  return out;
}

/**
 * The heat study on an assembly's meshes (models, lattice spacings hs), solved as one (hp); insulated: a pad or paste
 * lies between some of them, which carries no current.
 */
function heatParts(hp: TetHeats, models: TetModel[], hs: number[], inp: StructuralInput, t0: number, lo: V3, hi: V3, diag: number, progress: Progress, insulated: boolean, keep?: Kept): StructuralResult | null {
  const parts = inp.parts;
  const np = parts.length;
  const th = inp.thermal!;
  const tms = inp.thermalMaterials!;
  const nn = hp.nodes;
  const nf = hp.faces;
  const tMesh = now();
  progress("Heat: setting up", 0.2);
  // the parts' meshes over all of them in turn, their faces as regions pick them (none lying on another part)
  const over: Over = {
    parts: models.map((m, k) => {
      const X = m.nodes();
      const F = m.faces();
      const nfk = m.info.faces;
      return { part: parts[k], h: hs[k], node0: hp.first[k], face0: hp.ffirst[k], X, F, nf: nfk, g: faceGeometry(X, F, nfk), skip: hp.buried.subarray(hp.ffirst[k], hp.ffirst[k + 1]) };
    }),
    all: parts,
    diag,
  };
  const { X, F } = overMesh(over, nn, nf);
  const pos = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
  const fArea = new Float64Array(nf);
  for (const q of over.parts) fArea.set(q.g.fArea, q.face0);
  const els = models.map((m) => m.elements());
  const ne = hp.elements;
  const E = new Uint32Array(10 * ne);
  {
    let o = 0;
    els.forEach((Ek, k) => {
      for (let i = 0; i < Ek.length; i++) E[o + i] = Ek[i] + hp.first[k];
      o += Ek.length;
    });
  }
  const partOf = (n: number) => {
    let a = 0,
      b = np - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (hp.first[m] <= n) a = m;
      else b = m - 1;
    }
    return a;
  };
  const select = (r: RegionSpec): Sel => selectOver(over, r);
  const warnings: string[] = [];
  const buried = hp.buried;

  // cooling: each film on the faces it reaches that earlier ones left, the overall cooling on the rest of the outside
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
    if (buried[k]) continue;
    if (!covered[k]) hF[k] = th.cooling / 1e6;
    epsF[k] = eps;
  }

  // heat made: through each copy of a part (each makes the watts given), or let in evenly over a region of the surface
  const sources: ThermalResult["sources"] = [];
  const made = new Float64Array(np);
  th.heat.forEach((hl, i) => {
    if (!(Number.isFinite(hl.watts) && hl.watts >= 0)) throw new FeaError(`Heat ${i + 1} (${hl.label}): the power should be a number of watts, 0 or more.`);
    const why = hl.why ? { why: hl.why } : {};
    if (hl.id !== undefined || hl.part !== undefined) {
      const idx = parts.flatMap((p, k) => ((hl.id !== undefined ? p.id === hl.id : p.name === hl.part) ? [k] : []));
      if (!idx.length) throw new FeaError(`Heat ${i + 1} (${hl.label}): "${hl.part ?? hl.id}" is not one of the analysed parts (${[...new Set(parts.map((p) => p.name))].join(", ")}). Add it to parts:.`);
      for (const k of idx) made[k] += hl.watts;
      sources.push({ label: hl.label, watts: hl.watts * idx.length, ...why });
    } else if (hl.region) {
      const sel = select(hl.region);
      if (!sel.faces.length || !(sel.area > 0)) throw new FeaError(`Heat ${i + 1} (${hl.label} on ${describeRegion(hl.region)}) does not touch the parts' surface. Move the zone onto the part.`);
      for (const k of sel.faces) fluxF[k] += hl.watts / sel.area;
      sources.push({ label: hl.label, watts: hl.watts, ...why });
    }
  });

  // surfaces held at a temperature; a face held all over is pressed against what holds it (no air, no radiation)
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
  const warm = th.time !== undefined && th.time > 0;
  const start = warm ? (th.start ?? th.ambient) : th.ambient;
  // each part's first element over all of them
  const eFirst = [0];
  for (const m of models) eFirst.push(eFirst[eFirst.length - 1] + m.info.elements);
  const partOfElement = (e: number) => {
    let a = 0,
      b = np - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (eFirst[m] <= e) a = m;
      else b = m - 1;
    }
    return a;
  };
  // current through the parts (current() in heat:): what it does at 20 °C, and at the temperature they start at
  const joule = th.currents?.length ? new TetJoule({ c: hp, E, X, ne, nn, partOfElement, partOfNode: partOf, select, insulated }, inp) : null;
  const cold = joule ? joule.at(null, 20) : null;
  let jl: JouleAt | null = joule ? (start === 20 ? cold : joule.at(null, start)) : null;
  // in a steady state, heat made in a piece of the assembly with no way out has no answer (parts that touch conduct)
  const qOf = (n: number) => made[partOf(n)] / models[partOf(n)].info.volume;
  const trapped = trappedParts(E, ne, nn, X, F, nf, qOf, fluxF, fArea, hF, epsF, fixed, hp.pairs.map((p) => [hp.first[p.to], hp.first[p.from]]), partOf, jl?.p);
  if (trapped.watts > 1e-9 && !warm) {
    const names = [...new Set(trapped.parts.map((k) => parts[k].name))];
    throw new FeaError(
      `The ${fmt(trapped.watts, 2)} W made in ${names.join(", ")} has nowhere to go: no cooling, film or held temperature reaches ${names.length > 1 ? "them" : "it"}, so it would heat up without limit. ` +
        `Give it cooling: (for example cooling: "still air"), a film(...) or a held temperature, or run a warm-up with time: to see how hot it gets.`,
    );
  }
  const faces = new Float64Array(4 * nf);
  for (let k = 0; k < nf; k++) {
    faces[4 * k] = hF[k];
    faces[4 * k + 1] = taF[k];
    faces[4 * k + 2] = epsF[k];
    faces[4 * k + 3] = fluxF[k];
  }
  // W/(m·K) to W/(mm·K); g/cm³ to g/mm³, times J/(g·K)
  const mats = new Float64Array(3 * np);
  parts.forEach((p, k) => {
    const tm = tms[p.material];
    mats[3 * k] = tm.k / 1000;
    mats[3 * k + 1] = (tm.density / 1000) * tm.cp;
    mats[3 * k + 2] = made[k] / models[k].info.volume;
  });
  hp.set(th.ambient, mats, faces, fixed);
  // the currents' heat in each element on top, at the temperatures the parts start at; and the films' cooling over
  // all, W/K, where nothing is held and nothing radiates (a current whose heat rises faster as it warms runs away)
  const base = new Float64Array(joule ? ne : 0);
  if (joule) {
    for (let e = 0; e < ne; e++) base[e] = mats[3 * partOfElement(e) + 2];
    joule.heat(jl!, base);
  }
  const films = filmsAlone(hF, fArea, fixed, eps);
  // radiation between faces that see one another, of one part or of different ones
  const tRad = now();
  const seen = eps > 0 && radBudget.rays > 0 ? hp.radiate(radBudget.patches, radBudget.rays) : null;
  const radiation = seen ? { ...seen, ms: now() - tRad } : undefined;
  const tSetup = now();
  let cur: ReturnType<TetJoule["report"]> | null = null;

  // the parts by name (copies of a component together), each with its limit
  const names = [...new Set(parts.map((p) => p.name))];
  const nameOf = parts.map((p) => names.indexOf(p.name));
  const limits = names.map((nm) => tempLimit(tms[parts[nameOf.indexOf(names.indexOf(nm))].material], th.maxTemp));
  const maxByName = (T: Float64Array) => {
    const m = names.map(() => -Infinity);
    for (let k = 0; k < np; k++) {
      const g = nameOf[k];
      for (let n = hp.first[k]; n < hp.first[k + 1]; n++) if (T[n] > m[g]) m[g] = T[n];
    }
    return m;
  };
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
    const per: number[][] = names.map(() => [top]);
    progress("Heat: warming up", 0.25);
    hp.warmBegin(time, start, WARM_RTOL);
    let more = true;
    for (let s = 0; more && s < WARM_STEPS; s++) {
      more = hp.warmStep(1, HEAT_TOL, HEAT_ITERATIONS);
      const st = hp.warmState(true);
      times.push(st.t);
      const m = maxByName(st.temps!);
      m.forEach((v, g) => per[g].push(v));
      maxs.push(Math.max(...m));
      // the currents' heat for the next step, at the temperatures this one reached
      if (joule) {
        jl = joule.at(st.temps!, 0);
        joule.heat(jl, base);
      }
      progress("Heat: warming up", 0.25 + 0.6 * Math.min(1, st.t / time));
    }
    const st = hp.warmState(true);
    T = Float64Array.from(st.temps!);
    iterations = st.iterations;
    residual = st.residual;
    if (!st.done) {
      converged = false;
      warnings.push(`The warm-up stopped after ${WARM_STEPS} steps at ${fmt(st.t, 1)} s of the ${fmt(time, 1)} s asked for.`);
    }
    // what the currents did at the end, before working out where it settles moves them on
    if (joule) cur = joule.report(jl!, cold!, sources, warnings);
    let settles: number | null = null;
    let runsAway = false;
    if (trapped.watts <= 1e-9) {
      progress("Heat: where it settles", 0.87);
      if (joule) {
        const ss = joule.settle((x) => hp.steady(x, HEAT_TOL, HEAT_ITERATIONS), T, jl!, base, { cold: cold!.total, cooling: films, radiates: eps > 0, max: HEAT_ITERATIONS }, () => undefined);
        if (ss.runaway === null) {
          iterations += ss.iterations;
          settles = largest(ss.T);
        } else {
          runsAway = true;
          warnings.push(ss.runaway);
        }
      } else {
        const ss = hp.steady(T, HEAT_TOL, HEAT_ITERATIONS);
        iterations += ss.iterations;
        settles = largest(ss.temps);
      }
    }
    // the first part to pass its limit, between the steps either side
    let overLimit: { part: string; time: number } | null = null;
    names.forEach((nm, g) => {
      const mx = per[g];
      const i = mx.findIndex((v) => v > limits[g].limit);
      if (i < 0) return;
      const at = i === 0 ? 0 : times[i - 1] + ((limits[g].limit - mx[i - 1]) / Math.max(mx[i] - mx[i - 1], 1e-12)) * (times[i] - times[i - 1]);
      if (!overLimit || at < overLimit.time) overLimit = { part: nm, time: at };
    });
    transient = { time, start, times, max: maxs, parts: names.map((nm, g) => ({ name: nm, max: per[g] })), settles, ...(runsAway ? { runsAway } : {}), overLimit };
  } else {
    progress("Heat: solving", 0.3);
    const T0 = new Float64Array(nn).fill(th.ambient);
    if (joule) {
      // the currents' heat and the temperatures it brings, together
      const st = joule.settle((x) => hp.steady(x, HEAT_TOL, HEAT_ITERATIONS), T0, jl!, base, { cold: cold!.total, cooling: films, radiates: eps > 0, max: HEAT_ITERATIONS }, (k) => progress("Heat: current and temperature", Math.min(0.85, 0.3 + 0.05 * k)));
      if (st.runaway !== null) throw sureError(st.runaway);
      T = Float64Array.from(st.T);
      jl = st.j;
      iterations = st.iterations;
      residual = st.residual;
      converged = st.converged;
      if (!st.settled) warnings.push(`The current's heat and the temperatures it makes had not quite settled after ${st.passes} passes; the temperatures may be off by a degree or two.`);
      cur = joule.report(jl, cold!, sources, warnings);
    } else {
      const s = hp.steady(T0, HEAT_TOL, HEAT_ITERATIONS);
      T = Float64Array.from(s.temps);
      iterations = s.iterations;
      residual = s.residual;
      converged = s.converged;
    }
    balance = hp.balance(T);
  }
  const tSolve = now();
  if (!converged && residual > HEAT_TOL * 10) warnings.push(`The heat solver stopped at a relative residual of ${residual.toExponential(1)}; temperatures may be off by a few percent.`);
  for (const nm of new Set(parts.map((p) => tms[p.material].note).filter((x): x is string => !!x))) warnings.push(nm);
  progress("Heat: done", 0.95);

  // each part's surface through its own mesh; a grid through them all, each point from the part it is inside (or least
  // outside of)
  const hMin = Math.min(...hs);
  const grid = interiorGrid(lo, hi, HEAT_GRID * hMin);
  const nGrid = grid.n[0] * grid.n[1] * grid.n[2];
  const gp = new Float64Array(3 * nGrid);
  gridPoints(gp, 0, grid);
  const inside = new Float32Array(nGrid);
  const best = new Float64Array(nGrid).fill(Infinity);
  // (each point's part, for the current through the grid)
  const owner = new Int32Array(nGrid).fill(-1);
  const temps: Float32Array[] = [];
  const currents: Float32Array[] = [];
  const range: [number, number] = [Infinity, -Infinity];
  for (let n = 0; n < nn; n++) {
    range[0] = Math.min(range[0], T[n]);
    range[1] = Math.max(range[1], T[n]);
  }
  models.forEach((m, k) => {
    const Tk = T.subarray(hp.first[k], hp.first[k + 1]);
    const PF = parts[k].mesh.positions;
    const nv = PF.length / 3;
    let hot = hp.first[k];
    for (let n = hp.first[k]; n < hp.first[k + 1]; n++) if (T[n] > T[hot]) hot = n;
    const at = m.scalarAt(Tk, Float64Array.from(PF));
    const temp = new Float32Array(nv);
    for (let v = 0; v < nv; v++) {
      const x = Number.isFinite(at[v]) ? at[v] : T[hot];
      temp[v] = x;
      range[0] = Math.min(range[0], x);
      range[1] = Math.max(range[1], x);
    }
    temps.push(temp);
    if (cur) currents.push(densityOn(m.scalarAt(cur.J.subarray(hp.first[k], hp.first[k + 1]), Float64Array.from(PF))));
    const g = m.scalarOutside(Tk, gp, 1);
    for (let i = 0; i < nGrid; i++) {
      const o = g.outside[i];
      if (Number.isFinite(g.values[i]) && o < best[i]) {
        best[i] = o;
        inside[i] = g.values[i];
        owner[i] = k;
      }
    }
  });
  // how dense the current runs through the grid, each point from the part its temperature came from
  let currentIn: Float32Array | undefined;
  const ranges: StructuralResult["ranges"] = { stress: [0, 0], disp: [0, 0], strain: [0, 0], safety: [1e6, 1e6], temp: range };
  if (cur) {
    currentIn = new Float32Array(nGrid);
    models.forEach((m, k) => {
      const at: number[] = [];
      for (let i = 0; i < nGrid; i++) if (owner[i] === k) at.push(i);
      if (!at.length) return;
      const pts = new Float64Array(3 * at.length);
      at.forEach((i, j) => pts.set(gp.subarray(3 * i, 3 * i + 3), 3 * j));
      const v = densityOn(m.scalarOutside(cur!.J.subarray(hp.first[k], hp.first[k + 1]), pts, 1).values);
      at.forEach((i, j) => (currentIn![i] = v[j]));
    });
    ranges.current = [0, Math.max(...currents.map((c) => largest(c)), cur.peak?.value ?? 0)];
  }
  const stats = partStats(T, X, E, ne, F, nf, buried, nameOf, names.length, hMin, diag, th.ambient, partOf, pos);
  const result: ThermalResult = {
    ambient: th.ambient,
    ...(th.ambientWhy ? { ambientWhy: th.ambientWhy } : {}),
    cooling: th.coolingText,
    maxTemp: { value: T[stats.hi], at: pos(stats.hi), part: parts[partOf(stats.hi)].name },
    minTemp: { value: T[stats.lo], at: pos(stats.lo) },
    parts: names.map((nm, g) => {
      const tm = tms[parts[nameOf.indexOf(g)].material];
      return { name: nm, max: T[stats.hot[g]], mean: stats.mean[g], at: pos(stats.hot[g]), limit: limits[g].limit, limitWhy: limits[g].why, material: tm.name, assumed: !!tm.assumed };
    }),
    sources,
    balance,
    ...(transient ? { transient } : {}),
    hotSpots: stats.spots.map((n) => ({ at: pos(n), temp: T[n], part: parts[partOf(n)].name })),
    ...(radiation ? { radiation } : {}),
    ...(cur ? { currents: cur.currents, ...(cur.peak ? { currentPeak: cur.peak } : {}) } : {}),
    solve: { iterations, residual, converged, ms: tSolve - tSetup },
  };
  const fields: PartField[] = parts.map((part, k) => {
    const nv = part.mesh.positions.length / 3;
    return {
      id: part.id,
      name: part.name,
      positions: Float32Array.from(part.mesh.positions),
      normals: part.normals ?? null,
      indices: part.mesh.indices,
      disp: new Float32Array(3 * nv),
      stress: new Float32Array(nv),
      strain: new Float32Array(nv),
      safety: new Float32Array(nv).fill(1e6),
      temp: temps[k],
      ...(cur ? { current: currents[k] } : {}),
    };
  });
  let free = 0;
  for (let n = 0; n < nn; n++) if (!Number.isFinite(fixed[n])) free++;
  const volume = models.reduce((s, m) => s + m.info.volume, 0);
  const mass = models.reduce((s, m, k) => s + (m.info.volume / 1000) * inp.materials[parts[k].material].density, 0);
  const tEnd = now();
  progress("Done", 1);
  if (keep) keep.T = T;
  const info0 = models.map((m) => m.info);
  const hMax = Math.max(...hs);
  return {
    label: inp.label,
    interior: { origin: grid.origin, step: grid.step, n: grid.n, temp: inside, ...(currentIn ? { current: currentIn } : {}) },
    mesh: {
      h: hMax / (LATTICE_PER_SIZE * HEAT_COARSER),
      cell: [hMax, hMax, hMax],
      grid: [0, 0, 0],
      elements: ne,
      nodes: nn,
      dofs: free,
      levels: Math.max(...info0.map((i) => i.levels || 1)),
      partial: 0,
      tets: {
        order: 2,
        size: hMax,
        smallest: Math.min(...info0.map((i) => i.smallest)),
        sharpCorners: info0.reduce((s, i) => s + i.sharpCorners, 0),
        missedCorners: info0.reduce((s, i) => s + i.missedCorners, 0),
        edgeNodes: info0.reduce((s, i) => s + i.edgeNodes, 0),
      },
    },
    solve: { iterations, residual, converged, history: [], ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tEnd - tSolve, total: tEnd - t0 }, core: true, ...(models[0].threads > 1 ? { threads: models[0].threads } : {}) },
    maxDisp: { value: 0, at: [0, 0, 0] },
    maxStress: { value: 0, at: [0, 0, 0], nearBoundary: false, away: null },
    maxStrain: { value: 0, at: [0, 0, 0] },
    minSafety: { value: 1e6, at: [0, 0, 0], mode: "yield", allowable: 0, material: inp.materials[parts[0].material].name, nearBoundary: false, away: null },
    layer: null,
    hotSpots: [],
    applied: [0, 0, 0],
    reaction: [0, 0, 0],
    equilibrium: 0,
    mass,
    volume,
    loads: [],
    supports: [],
    gravity: null,
    parts: fields,
    ranges,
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
 * trappedHeat over an assembly: the parts' elements (E, over all their nodes), heat made at qOf(node) W/mm³ in the
 * elements a node heads (and extra W in each element), and the pairs of parts that touch (a node of each), which
 * conduct as one: the heat made in pieces nothing takes heat from, W, and the parts (partOf a node) those pieces hold.
 */
function trappedParts(E: Uint32Array, ne: number, nn: number, X: Float64Array, F: Uint32Array, nf: number, qOf: (n: number) => number, flux: Float64Array, fArea: Float64Array, hF: Float64Array, epsF: Float64Array, fixed: Float64Array, touch: number[][], partOf: (n: number) => number, extra?: Float64Array): { watts: number; parts: number[] } {
  const up = new Int32Array(nn);
  for (let n = 0; n < nn; n++) up[n] = n;
  const find = (a: number) => {
    while (up[a] !== a) a = up[a] = up[up[a]];
    return a;
  };
  const join = (a: number, b: number) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) up[rb] = ra;
  };
  for (let e = 0; e < ne; e++) for (let c = 1; c < 10; c++) join(E[10 * e], E[10 * e + c]);
  for (const [a, b] of touch) join(a, b);
  const watts = new Float64Array(nn);
  const out = new Uint8Array(nn);
  for (let e = 0; e < ne; e++) {
    const q = qOf(E[10 * e]);
    if (q > 0) watts[find(E[10 * e])] += q * tetVolume(X, E[10 * e], E[10 * e + 1], E[10 * e + 2], E[10 * e + 3]);
    if (extra) watts[find(E[10 * e])] += extra[e];
  }
  for (let k = 0; k < nf; k++) {
    const r = find(F[8 * k]);
    watts[r] += flux[k] * fArea[k];
    if (hF[k] > 0 || epsF[k] > 0) out[r] = 1;
  }
  for (let n = 0; n < nn; n++) if (Number.isFinite(fixed[n])) out[find(n)] = 1;
  let trapped = 0;
  const roots = new Set<number>();
  for (let n = 0; n < nn; n++)
    if (up[n] === n && !out[n] && watts[n] > 1e-12) {
      trapped += watts[n];
      roots.add(n);
    }
  const held = new Set<number>();
  if (roots.size) for (let n = 0; n < nn; n++) if (roots.has(find(n))) held.add(partOf(n));
  return { watts: trapped, parts: [...held].sort((a, b) => a - b) };
}

/**
 * An assembly's temperatures part by part: the hottest node of each name's parts (nameOf: each part's name, by its
 * place), their mean over their volume (as tempStats), the hottest and coolest nodes over all, and the hottest spots on
 * the outside (no face lying on another part), spread apart.
 */
function partStats(T: Float64Array, X: Float64Array, E: Uint32Array, ne: number, F: Uint32Array, nf: number, buried: Uint8Array, nameOf: number[], nNames: number, h: number, diag: number, ambient: number, partOf: (n: number) => number, pos: (n: number) => V3) {
  let hi = 0,
    lo = 0;
  for (let n = 1; n < T.length; n++) {
    if (T[n] > T[hi]) hi = n;
    if (T[n] < T[lo]) lo = n;
  }
  const hot = new Array<number>(nNames).fill(-1);
  for (let n = 0; n < T.length; n++) {
    const g = nameOf[partOf(n)];
    if (hot[g] < 0 || T[n] > T[hot[g]]) hot[g] = n;
  }
  const sum = new Float64Array(nNames);
  const vol = new Float64Array(nNames);
  for (let e = 0; e < ne; e++) {
    const o = 10 * e;
    const g = nameOf[partOf(E[o])];
    const v = tetVolume(X, E[o], E[o + 1], E[o + 2], E[o + 3]);
    sum[g] += v * ((T[E[o + 4]] + T[E[o + 5]] + T[E[o + 6]] + T[E[o + 7]] + T[E[o + 8]] + T[E[o + 9]]) / 5 - (T[E[o]] + T[E[o + 1]] + T[E[o + 2]] + T[E[o + 3]]) / 20);
    vol[g] += v;
  }
  const surface = new Uint8Array(T.length);
  for (let k = 0; k < nf; k++) if (!buried[k]) for (let q = 0; q < 6; q++) surface[F[8 * k + q]] = 1;
  const cand: number[] = [];
  for (let n = 0; n < T.length; n++) if (surface[n]) cand.push(n);
  cand.sort((a, b) => T[b] - T[a] || a - b);
  const maxT = T[hi];
  const spots: number[] = [];
  for (const n of cand) {
    if (spots.length >= 3 || T[n] - ambient < 0.5 * (maxT - ambient) || maxT - ambient < 0.5) break;
    const p = pos(n);
    if (spots.every((s) => dist(pos(s), p) > Math.max(6 * h, 0.12 * diag))) spots.push(n);
  }
  return { hi, lo, hot, mean: Array.from(sum, (s, g) => (vol[g] > 0 ? s / vol[g] : T[hot[g]])), spots };
}

/**
 * The heat made in the pieces of the mesh heat cannot cross between (elements sharing a node conduct) that nothing
 * takes heat from (no film, radiation or held node), W; extra: more made in each element, W (a current's).
 */
function trappedHeat(E: Uint32Array, ne: number, nn: number, X: Float64Array, F: Uint32Array, nf: number, q: number, flux: Float64Array, fArea: Float64Array, hF: Float64Array, epsF: Float64Array, fixed: Float64Array, extra?: Float64Array): number {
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
  if (extra) for (let e = 0; e < ne; e++) watts[find(E[10 * e])] += extra[e];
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

/** The films' cooling over all the faces, W/K; null where a node is held or the faces radiate. */
function filmsAlone(hF: Float64Array, fArea: Float64Array, fixed: Float64Array, eps: number): number | null {
  if (eps > 0 || fixed.some((x) => Number.isFinite(x))) return null;
  let g = 0;
  for (let k = 0; k < hF.length; k++) g += hF[k] * fArea[k];
  return g;
}

/** A density read at points (NaN where none was found), 0 there and where it is below nothing. */
const densityOn = (a: Float64Array) => Float32Array.from(a, (x) => (x > 0 ? x : 0));

function largest(v: ArrayLike<number>): number {
  let m = -Infinity;
  for (let i = 0; i < v.length; i++) if (v[i] > m) m = v[i];
  return m;
}

const fmt = (n: number, d = 2) => String(Math.round(n * 10 ** d) / 10 ** d);
const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
