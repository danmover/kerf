// A linear static strength study of one part in quadratic tetrahedra on the part's own shape (step 5.3 of Kerf v2):
// the core in Rust meshes the part's surface (crates/kerf-fe tet: a lattice stuffed to the surface, the part's edges
// and corners kept sharp), the supports and loads go on the mesh's boundary faces (which lie on the part's faces, so
// a load on a face covers all of it), the core solves, and the results are sampled back onto the part's surface. An
// assembly's parts are each meshed so and solved as one, glued where they touch (runJoined, step 5.5). Their
// temperatures load them too (thermal stress, step 5.8: a heat study solved first on its own meshes, tetHeat.ts, or a
// temperature set for the whole model; Warmth below). The voxel solve (structural.ts) still takes what this does not
// cover yet: printed parts, temperatures with natural frequencies, buckling, contacts or bolts, touching parts'
// natural frequencies or buckling, pins, springs, fatigue, large deflection; tetCannot says which. Parts that touch
// as contacts (touching:) are solved here too, exactly on the meshes where they touch (settleTouch), and so are
// tightened bolts (preload:), each one's free length made shorter than its grip (shrinkBolts) before the loads.

import { notchFactor, SharpEdges, type Notch } from "./sharp";
import { principalPeak, vonMises } from "./element";
import { allowableStress } from "../materials";
import { strengthAt as warmStrength, tempLimit, type ThermalMaterial } from "../thermalMaterials";
import { describeRegion, UNRELIABLE_RESIDUAL, type BoltResult, type RegionSpec, type TouchingSpec, type TouchResult, type TouchSpec } from "../spec";
import { tetBoltLayout, type TetBolt } from "./bolts";
import type { ContactNodes, EigenOpts, EigenSolve, FeCore, JoinedEigenSolve, JoinedTets, LargePath, TetModel } from "./core";
import { cyclesAt, snCurve, strengthAt as snStrengthAt, type SnCurve } from "./fatigue";
import { FeaError, LARGE_TURN, shareTorque, turnOf, vibrationOf, type Band, type BucklingResult, type LargeBucklingResult, type Located, type ModalResult, type ModeResult, type PartField, type Progress, type StructuralInput, type StructuralResult, type ThermalResult } from "./structural";
import { JOINT_DAMPING, dampModes, shakeResponse, type ShakeAnswer } from "./vibration";
import type { ResultVolume } from "./volume";
import type { V3 } from "./voxel";

/** A resolution's element target, in tetrahedra: each of them is about a fifth of a voxel's unknowns (and far closer to the shape). */
export const TETS_PER_TARGET = 5;
/**
 * The lattice's spacing over the element size asked for (resolution: 0.8mm, as the voxels take it): the same count of
 * tetrahedra as TETS_PER_TARGET to a voxel (about twelve to a cube of the spacing), so an element size costs about what
 * it did with voxels and an accuracy check's smaller size refines the lattice by as much.
 */
export const LATTICE_PER_SIZE = Math.cbrt(12 / TETS_PER_TARGET);
/** samples of the fields inside, for a section through the result (as many as structural.ts gives at most) */
const INTERIOR_SAMPLES = 200_000;
/** the solid's faces where none are given: neighbouring triangles meeting at more than this, degrees, are on two faces */
export const FACE_ANGLE = 30;
/** a part this many tetrahedra or more is not meshed this way (memory) */
export const MAX_TETS = 2_500_000;
/** past this turn (1°) the small-deflection answer may not do: the voxel solve checks it with a large-deflection step */
export const TURN_LOOK = Math.PI / 180;
/** steps of a mixed study's solve before it may be let go as on course to need more than its 1,000 */
const GIVE_UP = 150;
const G0 = 9.80665;

/** Why the tetrahedral solve cannot take this study (null: it can). */
export function tetCannot(inp: StructuralInput): string | null {
  if (inp.elements) return `${inp.elements} elements`;
  if (!inp.parts.length) return "no parts";
  if (inp.printed || inp.parts.some((p) => p.print)) return "a printed part";
  if (inp.parts.some((p) => p.beam || p.shell)) return "a frame member or wall";
  // (temperatures: thermal stress, but not yet with the eigen searches' own meshes, contacts or tightened bolts)
  if ((inp.thermal || inp.uniformTemp !== undefined) && (inp.modes || inp.buckling || shakes(inp) || inp.touching || inp.preload?.length)) return "temperatures with natural frequencies, buckling, shaking, touching parts or tightened bolts";
  if ((inp.modes || inp.buckling) && (inp.touching || inp.preload?.length)) return "natural frequencies or buckling of touching parts or tightened bolts";
  if (inp.drop) return "a drop";
  if (inp.fatigue) return "fatigue";
  if (inp.topology) return "topology optimisation";
  if (inp.preload?.length && inp.parts.length < 2) return "tightened bolts";
  // (parts that touch, as contacts: in an assembly, joined)
  if (inp.touching && inp.parts.length < 2) return "touching parts";
  if (inp.large) return "large deflection";
  if (inp.masses?.length) return "carried masses";
  for (const s of inp.supports) if (s.spring || s.pin || s.contact) return "springs, pins or seats";
  for (const l of inp.loads) if (l.t === "air") return "air loads";
  return null;
}

/**
 * A region on the boundary. faces: the boundary faces in it (their middles in its zones), whose middle nodes carry a
 * load on it, each with its share of their area (w) and of their area-weighted normals (av); held: the nodes a support
 * on it holds, those of the faces facing its way whose positions are in its zones (as the voxels take a zone, node by
 * node, so a thin zone holds a thin band), with each one's normal for the markers.
 */
export interface Sel {
  faces: number[];
  held: Map<number, V3>;
  nodes: number[];
  w: number[];
  av: number[];
  area: number;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * The study solved in quadratic tetrahedra, or null where the tetrahedra do not do for it (the part has no inside at
 * that element size, its surface is open, the solve did not converge, or it turns far enough that the voxel solve's
 * large-deflection check should look at it): the caller solves it with voxels then.
 */
export function runTet(inp: StructuralInput, core: FeCore, progress: Progress, warmth: Warmth | null = null): StructuralResult | null {
  const t0 = now();
  const part = inp.parts[0];
  const mat = inp.materials[part.material];
  const P = part.mesh.positions;
  const I = part.mesh.indices;
  // ---------- mesh ----------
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
  // the lattice: about twelve tetrahedra to a cube of its spacing
  const h = inp.h !== undefined ? inp.h * LATTICE_PER_SIZE : Math.cbrt((12 * vol) / Math.min(inp.target * TETS_PER_TARGET, MAX_TETS));
  if ((12 * vol) / h ** 3 > MAX_TETS) return null;
  progress("Meshing the part in tetrahedra", 0.02);
  // natural frequencies and buckling on a coarser mesh of their own (eigenSpacing); a study of the frequencies alone
  // (nothing loads it) needs no other, so it is meshed at that spacing (or, where that fails, at the study's)
  // (shaking's stresses come from the modes: they are found on the study's mesh)
  const hE = (inp.modes || inp.buckling) && !shakes(inp) ? eigenSpacing(h, vol, meshArea(P, I)) : h;
  const alone = eigenAlone(inp);
  for (const hm of alone && hE > h ? [hE, h] : [h]) {
    // the smooth surface's normals at the triangles' corners, where the part brings them (the kernel's, from its faces)
    const m = core.tet(Float64Array.from(P), Uint32Array.from(I), null, FACE_ANGLE, hm, mat.E, mat.nu, part.normals ? Float64Array.from(part.normals) : null);
    if (!m) continue;
    const also: TetModel[] = [];
    try {
      if (warmth && !m.canWarm) return null;
      const r = solveOn(m, inp, t0, hm, lo, hi, diag, progress, hm === h ? hE : hm, also, warmth);
      if (r) return r;
    } finally {
      m.drop();
      also.forEach((a) => a.drop());
    }
  }
  return null;
}

/** The study on the part's mesh m; hE: the eigen searches' lattice spacing; `also`: models made on the way, for the caller to give back. */
function solveOn(m: TetModel, inp: StructuralInput, t0: number, h: number, lo: V3, hi: V3, diag: number, progress: Progress, hE: number, also: TetModel[], warmth: Warmth | null): StructuralResult | null {
  const info = m.info;
  const part = inp.parts[0];
  const mat = inp.materials[part.material];
  // an open surface fills wrongly; a mesh far off the surface's volume is not the part
  if (info.openEdges > 0 || Math.abs(info.volume - info.surfaceVolume) > 0.02 * info.surfaceVolume) return null;
  const X = m.nodes();
  const F = m.faces();
  const nn = info.nodes;
  const nf = info.faces;
  const pos = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
  const tMesh = now();
  const { fArea, fNorm, fMid } = faceGeometry(X, F, nf);
  const P = part.mesh.positions;
  const pad = 0.25 * h + 1e-6 * diag;

  // ---------- regions ----------
  const region: RegionCtx = { part, P, h, pad, X, F, nf, fArea, fNorm, fMid };
  const select = (r: RegionSpec): Sel => selectRegion(region, r);

  // ---------- supports ----------
  const held = new Uint8Array(3 * nn);
  const uSet = new Float64Array(3 * nn);
  let moved = false;
  // what a finer look round a peak needs of the supports and loads (settle): each's region and how it holds or pushes
  const subSupports: SubSupport[] = [];
  const subLoads: SubLoad[] = [];
  const supportSel = inp.supports.map((s, i) => {
    const sel = select(s.region);
    if (!sel.held.size) throw new FeaError(`Support ${i + 1} (${describeRegion(s.region)}) does not touch the part's surface. Move the zone onto the part.`);
    return sel;
  });
  const supportInfo: StructuralResult["supports"] = inp.supports.map((s, i) => {
    const sel = supportSel[i];
    let comps = [0, 1, 2];
    let dir: V3 | undefined;
    if (s.dir) {
      const a = norm(s.dir);
      const k = [0, 1, 2].reduce((b, c) => (Math.abs(a[c]) > Math.abs(a[b]) ? c : b), 0);
      comps = [k];
      dir = a;
    }
    const extra: Partial<StructuralResult["supports"][number]> = {};
    if (s.move) {
      const mv: V3 = s.dir ? [0, 0, 0] : [...s.move];
      if (s.dir) mv[comps[0]] = Math.hypot(...s.move) * (Math.sign(s.move[comps[0]]) || 1);
      for (const n of sel.held.keys()) for (const k of comps) uSet[3 * n + k] = mv[k];
      extra.kind = "move";
      extra.moved = mv;
      moved = true;
    }
    subSupports.push({ region: s.region, comps, value: extra.moved ?? [0, 0, 0] });
    let c: V3 = [0, 0, 0];
    for (const n of sel.held.keys()) {
      for (const k of comps) held[3 * n + k] = 1;
      const p = pos(n);
      c = [c[0] + p[0], c[1] + p[1], c[2] + p[2]];
    }
    const count = sel.held.size;
    // markers: a few of the nodes it holds, each with its normal
    const list = [...sel.held];
    const step = Math.max(1, Math.floor(list.length / 260));
    const markers: number[] = [];
    for (let q = 0; q < list.length; q += step) {
      const [n, a] = list[q];
      const l = Math.hypot(...a) || 1;
      markers.push(...pos(n), a[0] / l, a[1] / l, a[2] / l);
    }
    return { region: describeRegion(s.region), dir, at: [c[0] / count, c[1] / count, c[2] / count] as V3, nodes: count, reaction: [0, 0, 0] as V3, markers: Float32Array.from(markers), ...extra };
  });

  // ---------- loads ----------
  const f = new Float64Array(3 * nn);
  const loadNodes: number[] = [];
  const loadInfo: StructuralResult["loads"] = [];
  inp.loads.forEach((ld, i) => {
    if (ld.t === "air") return;
    const sel = select(ld.region);
    if (!sel.nodes.length) throw new FeaError(`Load ${i + 1} (${ld.t} on ${describeRegion(ld.region)}) does not touch the part's surface. Move the zone onto the part.`);
    const tot = sel.w.reduce((s, v) => s + v, 0);
    let R: V3 = [0, 0, 0];
    let c: V3 = [0, 0, 0];
    sel.nodes.forEach((n, s) => {
      const p = pos(n);
      c = [c[0] + p[0] * sel.w[s], c[1] + p[1] * sel.w[s], c[2] + p[2] * sel.w[s]];
    });
    for (const k of sel.faces) for (let q = 0; q < 6; q++) loadNodes.push(F[8 * k + q]);
    c = [c[0] / tot, c[1] / tot, c[2] / tot];
    if (ld.t === "force") subLoads.push({ region: ld.region, traction: [ld.f[0] / tot, ld.f[1] / tot, ld.f[2] / tot] });
    else if (ld.t === "pressure") subLoads.push({ region: ld.region, p: ld.p });
    if (ld.t === "force") {
      sel.nodes.forEach((n, s) => {
        const k = sel.w[s] / tot;
        for (let d = 0; d < 3; d++) f[3 * n + d] += ld.f[d] * k;
      });
      R = [...ld.f] as V3;
    } else if (ld.t === "pressure") {
      sel.nodes.forEach((n, s) => {
        for (let d = 0; d < 3; d++) {
          const v = -ld.p * sel.av[3 * s + d];
          f[3 * n + d] += v;
          R[d] += v;
        }
      });
    } else if (ld.t === "bearing") {
      const b = bearing(ld, i, sel, pos, f);
      subLoads.push({ region: ld.region, field: b.field });
      loadInfo.push({ kind: "bearing", region: describeRegion(ld.region), at: c, vector: [...ld.f] as V3, magnitude: Math.hypot(...ld.f), area: b.area || sel.area, nodes: sel.nodes.length, axis: b.axis, pressure: b.pressure });
      return;
    } else {
      const ax = norm(ld.axis);
      const T: V3 = [ld.torque * ax[0], ld.torque * ax[1], ld.torque * ax[2]];
      const pushes = shareTorque(sel.nodes.map(pos), sel.w, T);
      if (!pushes) throw new FeaError(`Load ${i + 1}: the torque zone sits on its own axis, so it has no lever arm. Put the zone on a surface away from the axis (for example a bore or a flange).`);
      // a look takes it as the force on each unit of area that the same turn gives: om × (p − c)
      const { c: tc, om } = turnOf(sel.nodes.map(pos), sel.w, T)!;
      subLoads.push({ region: ld.region, field: (p) => [om[1] * (p[2] - tc[2]) - om[2] * (p[1] - tc[1]), om[2] * (p[0] - tc[0]) - om[0] * (p[2] - tc[2]), om[0] * (p[1] - tc[1]) - om[1] * (p[0] - tc[0])] });
      sel.nodes.forEach((n, s) => {
        for (let d = 0; d < 3; d++) {
          f[3 * n + d] += pushes[s][d];
          R[d] += pushes[s][d];
        }
      });
    }
    if (ld.t === "torque") loadInfo.push({ kind: ld.t, region: describeRegion(ld.region), at: ld.at ?? c, vector: R, magnitude: Math.abs(ld.torque), area: sel.area, nodes: sel.nodes.length, axis: norm(ld.torque < 0 ? [-ld.axis[0], -ld.axis[1], -ld.axis[2]] : ld.axis) });
    else loadInfo.push({ kind: ld.t, region: describeRegion(ld.region), at: c, vector: R, magnitude: Math.hypot(...R), area: sel.area, nodes: sel.nodes.length });
  });
  // gravity: the body force over each element, ∫N dV of a quadratic tetrahedron (−V/20 at each corner, V/5 at each middle)
  // grams (as structural.ts gives it): mm³ to cm³, times g/cm³
  const mass = (info.volume / 1000) * mat.density;
  let gravity: StructuralResult["gravity"] = null;
  let body: V3 | null = null;
  const E = inp.accel && Math.hypot(...inp.accel) > 0 ? m.elements() : null;
  if (inp.accel && E) {
    const a = inp.accel;
    const rho = mat.density * 1e-6; // kg/mm³
    const g: V3 = [rho * a[0] * G0, rho * a[1] * G0, rho * a[2] * G0];
    body = g;
    const { cm, mt } = bodyForce(X, E, info.elements, g, rho, f);
    gravity = { vector: [mt * a[0] * G0, mt * a[1] * G0, mt * a[2] * G0], at: cm };
  }
  // the temperatures: each element's free expansion (a plastic softened where it is warm), and what that puts on the
  // nodes (each element's adds up to nothing, so what is applied stays the outside loads)
  const wm = warmth ? warmPart(m, inp, 0, warmth) : null;
  if (wm) for (let i = 0; i < f.length; i++) f[i] += wm.load[i];
  const applied = sum3(f, null);
  // ---------- solve ----------
  progress("Setting up the solve", 0.1);
  m.hold(held);
  const tSetup = now();
  // ---------- natural frequencies, as the part is (under the loads: after the solve) ----------
  const eigen = !!(inp.modes || inp.buckling);
  if (eigen && !m.canEigen) return null;
  const eigWarnings: string[] = [];
  // their own mesh, coarser, held and loaded as the study is (eigenMesh), or where it cannot be, the study's
  const em = eigen && hE > h * 1.05 ? eigenMesh(m, region, lo, hi, hE, mat, subSupports, subLoads, body, diag) : null;
  if (em) also.push(em.m);
  const ME = em?.m ?? m;
  const XE = em?.X ?? X;
  const posE = (n: number): V3 => [XE[3 * n], XE[3 * n + 1], XE[3 * n + 2]];
  /** the elements' densities, t/mm³ (a g/cm³ is 1e-9 t/mm³), and the part's surface's vertices, for the shapes there */
  const rho = eigen ? new Float64Array(ME.info.elements).fill(mat.density * 1e-9) : null;
  const target = eigen ? tetTarget(ME, Float64Array.from(part.mesh.positions)) : null;
  const massOf = inp.modes ? ME.massAlong(rho!) : null;
  let modal: ModalResult | undefined;
  let unloaded: TetModes | null = null;
  /** the shapes shown on the part: the modes', or the buckled shapes where the study buckles (as the voxels show them) */
  let shown: Float32Array[] = [];
  if (inp.modes) {
    unloaded = tetModes(target!, rho!, massOf!, inp.modes, posE, progress, 0.12, inp.prestress ? 0.2 : 0.28, eigWarnings);
    modal = unloaded.modal;
    dampTetModes(modal, unloaded.shapes, inp.damping, null, [{ part, m }], inp.materials);
    shown = unloaded.surface[0];
  }
  const b = new Float64Array(3 * nn);
  for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i];
  const tol = inp.tol ?? 1e-6;
  // (with an eigen search, the solve has less of the bar)
  const [s0, s1] = eigen ? [0.42, 0.3] : [0.15, 0.75];
  const { u, stats } = m.solve(b, moved ? uSet : null, {
    tol,
    maxIter: 1000,
    onIter: (it, rel) => progress("Solving", s0 + s1 * Math.min(1, Math.log(rel) / Math.log(tol)), { iter: it, residual: rel }),
  });
  const tSolve = now();
  /** nothing loads the part (a study of its natural frequencies alone): its stresses are nothing, and have no band */
  const still = !moved && !b.some((v) => v !== 0);
  if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return null;
  // ---------- shaking: a sine sweep or random vibration, answered from the modes ----------
  // (as the voxels answer it, vibration.ts: each node's stress the modes' nodal stresses combined at every frequency)
  let vib: ShakeAnswer | undefined;
  let vibCurve: SnCurve | null = null;
  if (shakes(inp) && unloaded?.shapes.length) {
    progress("Shaking it", 0.74);
    vibCurve = snCurve(mat, inp.shakeLife?.finishes[part.material] ?? "machined", inp.shakeLife?.reliability ?? 0.5);
    const c = vibCurve;
    vib = shakeResponse(
      {
        nn,
        shapes: unloaded.shapes,
        w: unloaded.modal.modes.map((md) => 2 * Math.PI * md.freq),
        gamma: unloaded.modal.modes.map((md) => md.gamma),
        massAlong: massOf!.along,
        stressOf: (v, out) => out.set(m.stress(v)),
        nodePos: pos,
        fatigueAt: () => c.se,
        cyclesAt: (_, sv) => cyclesAt(c, sv),
        materialAt: () => mat.name,
        ...(inp.shake && inp.shake.accel === undefined ? { force: b } : {}),
        progress: (fr) => progress("Shaking it", 0.74 + 0.1 * fr),
      },
      { shake: inp.shake, random: inp.random, damping: unloaded.modal.modes.map((md) => md.damping ?? inp.damping ?? JOINT_DAMPING), duration: inp.duration },
      eigWarnings,
    );
  }
  /** the movement and the stresses shown: the loads', or shaking's (its amplitude, each node's stress its own peak) */
  const uShow = vib ? vib.u : u;
  /** shaking: the cycles its stresses are judged for (a count given in cycles:, the duration's, or for good) */
  const vibCycles = vib ? (inp.cycles ?? vib.cycles) : 0;
  // a part that turns more than a degree may want large deflection: the voxel solve checks and solves it so (warmed,
  // it cannot solve that with temperatures either: the answer here, which says so past 10°)
  const turned = warmth ? m.turn(u) : 0;
  if (inp.large !== false && !warmth && m.turn(u) > TURN_LOOK) return null;
  // ---------- reactions ----------
  // (shaking: what the supports push with at the moment shown, as the voxels give it)
  const Ku = m.apply(uShow);
  const reaction = sum3(Ku, held, f);
  inp.supports.forEach((_, si) => {
    const R: V3 = [0, 0, 0];
    const sel = supportSel[si];
    for (const n of sel.held.keys()) for (let d = 0; d < 3; d++) if (held[3 * n + d]) R[d] += Ku[3 * n + d] - f[3 * n + d];
    supportInfo[si].reaction = R;
  });
  // what each support itself takes, along the directions it holds (a node two supports hold is counted in both)
  const own = supportSel.map((sel, si) => {
    const R: V3 = [0, 0, 0];
    for (const n of sel.held.keys()) for (const d of subSupports[si].comps) R[d] += Ku[3 * n + d] - f[3 * n + d];
    return Math.hypot(...R);
  });
  markNarrow(supportSel, own, supportInfo, X, F, nf, fArea, h);
  const appliedMag = Math.hypot(...applied) || 1;
  const equilibrium = Math.hypot(applied[0] + reaction[0], applied[1] + reaction[1], applied[2] + reaction[2]) / appliedMag;
  // ---------- stresses, and onto the part's surface, the probes and the inside ----------
  progress("Stresses", vib ? 0.86 : eigen ? 0.74 : 0.92);
  const allow = vib && vibCurve ? vibAllowable(vibCurve, mat, vibCycles) : allowableStress(mat, inp.cycles);
  const hooke: Hooke = { E: mat.E, nu: mat.nu, G: mat.E / (2 * (1 + mat.nu)) };
  // the core's sampling at all of them in one pass: the part's surface's vertices, the probes, then a grid through it
  const PF = part.mesh.positions;
  const nv = PF.length / 3;
  const probeAt = inp.probes ?? [];
  const grid = interiorGrid(lo, hi, h);
  const nGrid = grid.n[0] * grid.n[1] * grid.n[2];
  const pts = new Float64Array(3 * (nv + probeAt.length + nGrid));
  pts.set(PF);
  probeAt.forEach((p, k) => pts.set(p, 3 * (nv + k)));
  gridPoints(pts, 3 * (nv + probeAt.length), grid);
  // with the stresses at the nodes and, per node, its stress, safety and strain's size, and whether it is within two
  // elements of a support or load, where the idealised fixing distorts the stress
  const bc: number[] = [];
  for (const s of supportSel) for (const n of s.held.keys()) bc.push(n);
  for (const n of loadNodes) bc.push(n);
  const from = Uint32Array.from(bc);
  const after = m.after(uShow, from, 2 * h, nearCell(X, from, 2 * h), allow.value, hooke, pts, vib?.S);
  const { vm, sf: sfN, near: nearBC, samples } = after;
  // warm: each node's allowable at its temperature (the least found again), and its strain at its stiffness there
  const warmLeast = wm?.strength ? warmSafety(sfN, wm.strength, nearBC) : null;
  const { iE, strainPeak } = largestStrain(after.size, after.big, (nodes) => m.stressRows(nodes), hooke, wm?.soft ?? null);
  const { iD, dMax } = largestMove(uShow, after.moved, after.movedFirst, nn);
  let [iS, iF, iA, iFA] = [after.top, warmLeast ? warmLeast.least : after.least, after.topAway, warmLeast ? warmLeast.leastAway : after.leastAway];
  // hot spots: the highest-stress surface nodes, spread apart
  const cand = hotCandidates(F, nf, vm, 0.3 * vm[iS], nn);
  const spots: number[] = [];
  for (const n of cand) {
    if (spots.length >= 3) break;
    const p = pos(n);
    if (spots.every((s) => dist(pos(s), p) > Math.max(6 * h, 0.12 * diag))) spots.push(n);
  }
  /** each node's share of its strength at its temperature */
  const strengthOf = (n: number) => wm?.strength?.[n] ?? 1;
  const safetyAt = (n: number) => ({ value: sfN[n], at: pos(n), mode: vib ? allow.basis : ("yield" as const), allowable: allow.value * strengthOf(n), material: mat.name, ...(wm ? { tempC: wm.T[n] } : {}) });
  const onSurface = surfaceFields(samples, nv, allow.value, hooke);
  /** the temperatures on the part's surface */
  const tSurf = wm ? readAll(wm.at(Float64Array.from(PF))) : null;
  if (wm && tSurf) warmSurface(onSurface, wm.tm, tSurf);
  const { disp, stress, strain, safety, ranges } = onSurface;
  // the node maxima are the reported values; keep the colour scale consistent with them (as structural.ts does)
  ranges.stress[1] = Math.max(ranges.stress[1], vm[iS]);
  ranges.disp[1] = Math.max(ranges.disp[1], dMax);
  const heatPart = warmth?.heat?.parts[0];
  const parts: PartField[] = [
    {
      id: part.id,
      name: part.name,
      positions: Float32Array.from(PF),
      normals: part.normals ?? null,
      indices: part.mesh.indices,
      disp,
      stress,
      strain,
      safety,
      ...(tSurf ? { temp: Float32Array.from(tSurf) } : {}),
      ...(heatPart?.current ? { current: heatPart.current } : {}),
    },
  ];
  const probes: StructuralResult["probes"] = inp.probes?.map((_, k) => {
    const o = 10 * (nv + k);
    return samples[o] ? { stress: Array.from(samples.subarray(o + 4, o + 10)), disp: [samples[o + 1], samples[o + 2], samples[o + 3]] as V3 } : null;
  });
  // ---------- buckling, and the natural frequencies under the loads ----------
  let buckling: BucklingResult | undefined;
  /** the movements of the loads on the eigen searches' mesh: the study's, or its own solve's */
  let uE: Float64Array | null = em ? null : u;
  const loadedE = () => {
    if (uE || !em) return uE!;
    const bE = em.f.map((v, i) => (em.held[i] ? 0 : v));
    const r = em.m.solve(bE, em.x0.some((v) => v !== 0) ? em.x0 : null, { tol: Math.min(tol, 1e-8), maxIter: 1000 });
    uE = r.u;
    return uE;
  };
  if (inp.buckling && !still) {
    // factors past a hundred times the load that first yields the part are not looked for (it yields long before)
    const most = Math.max(10, BUCKLE_PAST_YIELD * (vm[iS] > 0 ? allow.value / vm[iS] : 1e6));
    const imp = inp.buckling.imperfection;
    const mayLarge = imp !== 0 && ME.canLarge;
    const span = (inp.prestress ? 0.12 : 0.17) * (mayLarge ? 0.5 : 1);
    const bk = tetBuckling(target!, loadedE(), inp.buckling.modes, most, posE, progress, 0.76, span, eigWarnings);
    buckling = bk.buckling;
    if (bk.buckling.factors.length) shown = bk.surface[0];
    // nonlinear buckling: the part drawn a little off true in its first buckled shape, loaded on past its buckling load,
    // on a mesh of its own as coarse as it can be (largeMesh), or the eigen searches'
    const lcr = bk.buckling.factors[0];
    if (mayLarge && lcr !== undefined && (imp !== undefined || lcr < LARGE_BELOW)) {
      if (em ? em.x0.some((v) => v !== 0) : moved) eigWarnings.push("Nonlinear buckling is not followed where a support moves the part a set distance (displace): these are the perfect part's buckling loads.");
      else {
        const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
        const hP = Math.max(ME.info.h, Math.min((2 * info.volume) / meshArea(P, part.mesh.indices), Math.cbrt((12 * info.volume) / LARGE_ELEMENTS)));
        const lm = hP > 1.2 * ME.info.h ? largeMesh(m, region, lo, hi, hP, mat, subSupports, subLoads, body, diag, lcr, most, also) : null;
        const on = lm ?? { m: ME, f: em ? em.f : f, held: em ? em.held : held, u: loadedE(), phi: bk.shapes[0], lcr, pos: posE };
        const lg = tetLarge(on.m, on.f, on.held, on.u, on.phi, on.lcr, size, imp, on.pos, bk.buckling.peaks[0], progress, 0.76 + span, span, eigWarnings);
        // its load factors as the eigen searches' finer mesh finds the buckling load (the path's own is a little off it)
        if (lg && on.lcr !== lcr) {
          const k = lcr / on.lcr;
          lg.top *= k;
          if (lg.southwell !== null) lg.southwell *= k;
          for (const p of lg.path) p.lam *= k;
          lg.growth = lg.linearPeak > 0 && lg.top >= 1 ? peakAt(lg.path, 1) / lg.linearPeak - 1 : null;
        }
        if (lg) buckling.large = lg;
      }
    }
  } else if (inp.buckling) {
    buckling = { factors: [], peaks: [], reversed: null, iterations: 0, converged: true, ms: 0 };
    eigWarnings.push("Nothing buckles: the part has no loads.");
  }
  if (inp.prestress && unloaded && !still) {
    const loaded = tetModes(target!, rho!, massOf!, inp.modes!, posE, progress, 0.88, 0.05, eigWarnings, { u: loadedE(), start: unloaded.shapes, was: unloaded.modal });
    modal = loaded.modal;
    dampTetModes(modal, loaded.shapes, inp.damping, null, [{ part, m }], inp.materials);
    shown = loaded.surface[0];
  }
  if (em) {
    if (modal) modal.elements = em.m.info.elements;
    if (buckling) buckling.elements = em.m.info.elements;
  }
  // ---------- the bands: the deciding peak and the probes looked at again with finer elements round them ----------
  progress("Checking the peak's accuracy", 0.95);
  const tBands = now();
  const bcAt = new Float64Array(3 * from.length);
  from.forEach((n, i) => bcAt.set(pos(n), 3 * i));
  const look: Look = { m, u, h, diag, bcAt, part, P, E: mat.E, nu: mat.nu, allow: allow.value, hooke, tol, supports: subSupports, loads: subLoads, body, warm: wm, sharp: SharpEdges.of(part) };
  // the peak that decides: the lowest safety factor, or where that sits at a support or load, the lowest a short way off
  const spot = nearBC[iF] ? iFA : iF;
  // (shaking's stresses are each node's own peak, not a field of the loads a finer look could solve again)
  const peak =
    spot >= 0 && inp.band !== false && !still && !vib
      ? deciding(
          spot,
          vm,
          (n) => allow.value * strengthOf(n),
          (least) => look.sharp.notches(X, surfaceNodes(F, nf, nn), (n) => vm[n] / strengthOf(n), (n) => !!nearBC[n], h, least * allow.value, pos(spot)),
          (n, enough) => settle(look, pos(n), [vm[n]], false, enough),
        )
      : null;
  if (peak && peak.n !== spot) [iS, iF, iA, iFA] = moveTo(peak.n, spot, [iS, iF, iA, iFA], peak.last[0], vm, (n) => allow.value * strengthOf(n));
  probes?.forEach((pr, k) => {
    if (!pr || inp.band === false || still || vib) return;
    const s = settle(look, probeAt[k], pr.stress, true);
    if (s) probes[k] = { stress: s.last, disp: pr.disp, band: s.band };
  });
  // the refined peak and its band where it is the one reported (one material: the highest stress is the lowest safety);
  // at a sharp inside corner, where it has no true value, the study's own value stays, at the corner the looks found
  const refined = (n: number) => (!peak || n !== peak.n ? null : { value: peak.band.singular ? vm[n] : peak.last[0], at: peak.at, band: peak.band });
  const stressAt = (n: number): Located => refined(n) ?? { value: vm[n], at: pos(n) };
  const safetyOf = (n: number) => {
    const r = refined(n);
    return r ? { ...safetyAt(n), value: Math.min((allow.value * strengthOf(n)) / r.value, 1e6), at: r.at, band: r.band } : safetyAt(n);
  };
  if (peak && !peak.band.singular) ranges.stress[1] = Math.max(ranges.stress[1], peak.last[0]);
  // the movements' band: the share by which the solve's strain energy is off (Zienkiewicz and Zhu's estimate over the
  // whole mesh), which is about the share by which its movements are
  const energy = inp.band !== false && !still && !vib ? m.energyError(u) : null;
  const dispBand: Band | undefined = energy && energy.energy > 0 ? { rel: Math.max(DISP_FLOOR, DISP_SAFETY * (energy.error / energy.energy)), rounds: [dMax] } : undefined;
  const msBands = now() - tBands;
  // the fields inside, for a section through the result: each sample from the element it is in, or from the nearest
  // within a couple of elements, which carries them a little way past the surface so the cut face blends cleanly up to it
  const inside = insideFields(samples, 10 * (nv + probeAt.length), nGrid, allow.value, hooke);
  const interior: ResultVolume = { origin: grid.origin, step: grid.step, n: grid.n, ...inside, ...(wm ? { temp: warmInside(m, wm, grid, inside) } : {}) };
  const warnings: string[] = [...(warmth?.heat?.warnings ?? []), ...eigWarnings];
  if (stats.residual > tol * 10) warnings.push(`The solve stopped at a residual of ${stats.residual.toExponential(1)}, short of the ${tol.toExponential(0)} asked for: the answers are rough.`);
  if (turned > LARGE_TURN) warnings.push(turnWarning(turned, "temperatures"));
  if (shown.length) parts[0].modes = shown;
  if (info.missedCorners > 0) warnings.push(`${info.missedCorners} of the part's corners could not be kept sharp in the mesh without flattening an element; stresses right at them are rough.`);
  const freeDofs = countFree(held);
  const tEnd = now();
  progress("Done", 1);
  const safetyNearBC = !!nearBC[iF];
  const minSafety = { ...safetyOf(iF), nearBoundary: safetyNearBC, away: safetyNearBC && iFA >= 0 ? safetyOf(iFA) : null };
  if (buckling?.large) buckling.large.firstYield = firstYieldOf(buckling.large, (minSafety.nearBoundary && minSafety.away ? minSafety.away : minSafety).value);
  if (warmth) warmRanges(ranges, warmth, [tSurf]);
  return {
    label: inp.label,
    ...(probes ? { probes } : {}),
    interior,
    // h: the element size this stands for (an accuracy check asks for a third smaller, and the lattice shrinks as much)
    mesh: {
      h: h / LATTICE_PER_SIZE,
      cell: [h, h, h],
      grid: [0, 0, 0],
      elements: info.elements,
      nodes: nn,
      dofs: freeDofs,
      levels: info.levels || 1,
      partial: 0,
      tets: { order: 2, size: h, smallest: info.smallest, sharpCorners: info.sharpCorners, missedCorners: info.missedCorners, edgeNodes: info.edgeNodes },
    },
    solve: {
      iterations: stats.iterations,
      residual: stats.residual,
      converged: stats.converged,
      history: stats.history,
      ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tEnd - tSolve, total: tEnd - t0, ...(inp.band !== false ? { bands: msBands } : {}) },
      core: true,
      ...(m.threads > 1 ? { threads: m.threads } : {}),
    },
    maxDisp: { value: dMax, at: pos(iD), ...(dispBand ? { band: dispBand } : {}) },
    maxStress: { ...stressAt(iS), nearBoundary: !!nearBC[iS], away: iA >= 0 ? stressAt(iA) : null },
    maxStrain: { value: strainPeak, at: pos(iE) },
    minSafety,
    layer: null,
    hotSpots: spots.map((n) => ({ at: pos(n), stress: vm[n], safety: sfN[n] })),
    applied,
    reaction,
    equilibrium,
    mass,
    volume: info.volume,
    loads: loadInfo,
    supports: supportInfo,
    gravity,
    parts,
    ranges,
    warnings,
    materials: inp.materials.map((mm, i) => {
      const a = vib && i === part.material ? allow : allowableStress(mm, inp.cycles);
      return { name: mm.name, E: mm.E, yield: mm.yield, allowable: a.value, basis: a.basis, layerFactor: mm.layerFactor, assumed: !!mm.assumed };
    }),
    ...(modal ? { modal } : {}),
    ...(vib ? { vibration: vibrationOf(vib, vibCycles) } : {}),
    ...(buckling ? { buckling } : {}),
    ...(warmth ? warmResult(warmth, inp, pos(0)) : {}),
  };
}

// ---------- natural frequencies and buckling (step 5.7) ----------
// Both are eigen searches in the core (eigen.rs: a block conjugate-gradient search preconditioned by the static
// solve's multigrid): the frequencies K·φ = ω²·M·φ with the consistent mass of the quadratic elements (and under the
// loads, K + K_G of their stresses), the buckling loads K_G·φ = θ·K·φ for its most negative θ, a load factor −1/θ.

/**
 * The eigen searches' lattice is this much coarser than the study's (a quarter of the elements): quadratic elements'
 * frequencies and buckling loads converge as the fourth power of their size, far faster than stresses (the NAFEMS FV32
 * membrane's within 0.05% at either), so the study's own mesh would cost four times as much for nothing seen.
 */
const EIG_COARSER = Math.cbrt(4);

/**
 * The eigen searches' lattice spacing for a study meshed at h: EIG_COARSER times it, but no more than half the part's
 * thickness (twice its volume over its area: a plate's thickness, half a square bar's side), so a thin wall keeps the
 * two quadratic elements across it that its bending needs (and never finer than the study's own).
 */
function eigenSpacing(h: number, vol: number, area: number): number {
  const thick = area > 0 ? (2 * vol) / area : Infinity;
  return Math.max(h, Math.min(h * EIG_COARSER, thick / 2));
}

/** A study of the natural frequencies alone (nothing loads or moves the parts): it is meshed at the eigen spacing. */
function eigenAlone(inp: StructuralInput): boolean {
  return !!inp.modes && !shakes(inp) && !inp.buckling && !inp.prestress && !inp.loads.length && !(inp.accel && Math.hypot(...inp.accel) > 0) && !inp.supports.some((s) => s.move) && !inp.preload?.length;
}

/** A study of shaking: a sine sweep or random vibration, answered from the modes (vibration.ts). */
const shakes = (inp: StructuralInput) => !!(inp.shake || inp.random);

/** What shaking's stresses are judged against (as the voxels judge them): the yield stress for a thousand cycles or
 * fewer, past that the fatigue strength for the cycles (its S-N curve's), never above the yield stress. */
function vibAllowable(c: SnCurve, mat: { yield: number }, cycles: number): { value: number; basis: "yield" | "fatigue" } {
  return cycles <= 1e3 ? { value: mat.yield, basis: "yield" } : { value: Math.min(snStrengthAt(c, cycles), mat.yield), basis: "fatigue" };
}

/** A closed surface's area. */
export function meshArea(P: ArrayLike<number>, I: ArrayLike<number>): number {
  let a = 0;
  for (let t = 0; t < I.length; t += 3) {
    const [i, j, k] = [3 * I[t], 3 * I[t + 1], 3 * I[t + 2]];
    const u = [P[j] - P[i], P[j + 1] - P[i + 1], P[j + 2] - P[i + 2]];
    const v = [P[k] - P[i], P[k + 1] - P[i + 1], P[k + 2] - P[i + 2]];
    a += 0.5 * Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
  }
  return a;
}

/** The eigen searches' own mesh, held and loaded as the study is: its nodes, the unknowns held and their values, and the loads. */
interface EigenMesh {
  m: TetModel;
  X: Float64Array;
  held: Uint8Array;
  x0: Float64Array;
  f: Float64Array;
}

/**
 * The part meshed again whole at the spacing hE for the eigen searches (TetModel.sub of a box round all of it), its
 * supports and loads put on it as a look puts them, and held; null where that mesh comes out wrong (open, or off the
 * part's volume) or a support or load reaches none of it: the study's own mesh does then.
 */
function eigenMesh(m: TetModel, region: RegionCtx, lo: V3, hi: V3, hE: number, mat: { E: number; nu: number }, supports: SubSupport[], loads: SubLoad[], body: V3 | null, diag: number): EigenMesh | null {
  const pad = hE + 0.01 * diag;
  const em = m.sub([lo[0] - pad, lo[1] - pad, lo[2] - pad], [hi[0] + pad, hi[1] + pad, hi[2] + pad], hE, mat.E, mat.nu);
  if (!em) return null;
  let kept = false;
  try {
    const info = em.info;
    if (info.openEdges > 0 || Math.abs(info.volume - m.info.volume) > 0.02 * m.info.volume) return null;
    const X = em.nodes();
    const F = em.faces();
    const nn = info.nodes;
    const nf = info.faces;
    const { fArea, fNorm, fMid } = faceGeometry(X, F, nf);
    const ctx: RegionCtx = { part: region.part, P: region.P, h: hE, pad: 0.25 * hE + 1e-6 * diag, X, F, nf, fArea, fNorm, fMid };
    const held = new Uint8Array(3 * nn);
    const x0 = new Float64Array(3 * nn);
    const { f, reached } = boundaryOn(ctx, em, supports, loads, body, held, x0);
    if (!reached) return null;
    em.hold(held);
    kept = true;
    return { m: em, X, held, x0, f };
  } finally {
    if (!kept) em.drop();
  }
}

/** Glued parts meshed again for the eigen searches (eigenJoined): their join, models, nodes, held unknowns and values, and loads. */
interface EigenJoin {
  j: JoinedTets;
  models: TetModel[];
  X: Float64Array;
  held: Uint8Array;
  x0: Float64Array;
  f: Float64Array;
}

/**
 * The glued parts each meshed again whole at its spacing hE[k] for the eigen searches (TetModel.sub of a box round all
 * of them), glued, the study's supports, loads and acceleration put on them as a look puts them, and held; the join
 * and its models are put in `also` (for the study to give back). Null where a mesh comes out wrong (open, or off its
 * part's volume), the parts glue otherwise than the study's (not the same pairs), or a support or load reaches none of
 * them: the study's own meshes do then.
 */
function eigenJoined(core: FeCore, pieces: Piece[], lo: V3, hi: V3, diag: number, hE: number[], supports: SubSupport[], loads: SubLoad[], accel: V3 | null, all: StructuralInput["parts"], glued: number, also: { drop(): void }[]): EigenJoin | null {
  const pad = Math.max(...hE) + 0.01 * diag;
  const [blo, bhi]: [V3, V3] = [
    [lo[0] - pad, lo[1] - pad, lo[2] - pad],
    [hi[0] + pad, hi[1] + pad, hi[2] + pad],
  ];
  const models: TetModel[] = [];
  let j: JoinedTets | null = null;
  let kept = false;
  try {
    for (let q = 0; q < pieces.length; q++) {
      const p = pieces[q];
      const sm = p.m.sub(blo, bhi, hE[q], p.mat.E, p.mat.nu);
      if (!sm) return null;
      models.push(sm);
      if (sm.info.openEdges > 0 || Math.abs(sm.info.volume - p.m.info.volume) > 0.02 * p.m.info.volume) return null;
    }
    j = core.join(models);
    if (!j || j.pairs.length !== glued || !j.canEigen) return null;
    const skip = j.buried();
    const over: Over = { parts: [], all, diag };
    let nn = 0,
      nf = 0;
    models.forEach((m, q) => {
      const X = m.nodes();
      const F = m.faces();
      const k = m.info.faces;
      over.parts.push({ part: pieces[q].part, h: hE[q], node0: nn, face0: nf, X, F, nf: k, g: faceGeometry(X, F, k), skip: skip.subarray(nf, nf + k) });
      nn += m.info.nodes;
      nf += k;
    });
    const { X } = overMesh(over, nn, nf);
    const held = new Uint8Array(3 * nn);
    const x0 = new Float64Array(3 * nn);
    const f = new Float64Array(3 * nn);
    for (const s of supports) {
      const sel = selectOver(over, s.region);
      if (!sel.held.size) return null;
      for (const n of sel.held.keys())
        for (const k of s.comps) {
          held[3 * n + k] = 1;
          x0[3 * n + k] = s.value[k];
        }
    }
    for (const ld of loads) {
      const sel = selectOver(over, ld.region);
      if (!sel.nodes.length) return null;
      sel.nodes.forEach((n, s) => {
        const t = ld.field?.([X[3 * n], X[3 * n + 1], X[3 * n + 2]], [sel.av[3 * s], sel.av[3 * s + 1], sel.av[3 * s + 2]]);
        for (let d = 0; d < 3; d++) f[3 * n + d] += t ? t[d] * sel.w[s] : ld.traction ? ld.traction[d] * sel.w[s] : -ld.p! * sel.av[3 * s + d];
      });
    }
    if (accel)
      models.forEach((m, q) => {
        const rho = pieces[q].mat.density * 1e-6;
        const o = over.parts[q];
        const g: V3 = [rho * accel[0] * G0, rho * accel[1] * G0, rho * accel[2] * G0];
        bodyForce(o.X, m.elements(), m.info.elements, g, 1, f.subarray(3 * o.node0, 3 * (o.node0 + m.info.nodes)));
      });
    j.hold(held);
    kept = true;
    // (the join before its models: it holds them)
    also.push(j, ...models);
    return { j, models, X, held, x0, f };
  } finally {
    if (!kept) {
      j?.drop();
      for (const m of models) m.drop();
    }
  }
}

/** the eigen searches' residual: a tenth of a percent of a shape's (its value θ is about as close as its square) */
const EIG_TOL = 1e-3;
const EIG_STEPS = 200;
/**
 * buckling factors up to this many times the load at which the part first yields are looked for: past that it yields
 * long before it could buckle (and a search that finds none below it ends after a dozen steps)
 */
const BUCKLE_PAST_YIELD = 100;

const fmt = (n: number, d = 2) => String(Math.round(n * 10 ** d) / 10 ** d);

/**
 * Each part's shapes at its surface's vertices (xyz; part by part, a shape at a time), each shape scaled alike on every
 * part so its largest movement over all of them is 1 (nothing where one is not found).
 */
function unitShapes(at: Float64Array[][]): Float32Array[][] {
  const k = Math.max(0, ...at.map((a) => a.length));
  const scale = Array.from({ length: k }, (_, j) => {
    let mx = 0;
    for (const a of at) {
      const v = a[j];
      if (!v) continue;
      for (let i = 0; i < v.length; i += 3) {
        const m = Math.hypot(v[i], v[i + 1], v[i + 2]);
        if (m > mx) mx = m;
      }
    }
    return mx > 0 ? 1 / mx : 0;
  });
  return at.map((a) =>
    a.map((v, j) => {
      const out = new Float32Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = Number.isFinite(v[i]) ? v[i] * scale[j] : 0;
      return out;
    }),
  );
}

/** The node that moves most in a shape (3 a node), and how far. */
function peakOf(v: Float64Array): { n: number; value: number } {
  let n = 0,
    value = 0;
  for (let i = 0; i < v.length; i += 3) {
    const a = Math.hypot(v[i], v[i + 1], v[i + 2]);
    if (a > value) {
      value = a;
      n = i / 3;
    }
  }
  return { n, value };
}

/**
 * The node moving most in v; or, of the nodes moving within 2% of the most, the one nearest near: so where a part has
 * peaks moving alike (a column's top corners), the one named is the one the buckling search named.
 */
function peakNear(v: Float64Array, near: V3 | undefined, pos: (n: number) => V3): { n: number; value: number } {
  const pk = peakOf(v);
  if (!near) return pk;
  let n = pk.n,
    best = Infinity;
  for (let i = 0; i < v.length; i += 3) {
    if (Math.hypot(v[i], v[i + 1], v[i + 2]) < 0.98 * pk.value) continue;
    const p = pos(i / 3);
    const d = Math.hypot(p[0] - near[0], p[1] - near[1], p[2] - near[2]);
    if (d < best) {
      best = d;
      n = i / 3;
    }
  }
  return { n, value: Math.hypot(v[3 * n], v[3 * n + 1], v[3 * n + 2]) };
}

function dotN(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Each mode's damping (dampModes): as given, or the joints' and supports' plus what each glued part's material loses by
 * the share of the mode's strain energy that part holds (TetModel.energy, part by part on the model searched); where the
 * parts' materials lose alike, no energies are needed. A core without the energies shares them by the parts' volumes.
 */
function dampTetModes(modal: ModalResult, shapes: Float64Array[], given: number | undefined, J: JoinedTets | null, pieces: { part: { material: number }; m: TetModel }[], materials: { loss?: number }[]) {
  const losses = materials.map((mm) => mm.loss ?? 0);
  const matOf = (q: number) => pieces[q].part.material;
  if (given !== undefined || !J || pieces.every((_, q) => losses[matOf(q)] === losses[matOf(0)])) {
    const only = new Array<number>(materials.length).fill(0);
    only[pieces.length ? matOf(0) : 0] = 1;
    dampModes(modal, given, shapes.map(() => only), losses);
    return;
  }
  const bulk = (q: number) => J.parts[q].info.volume;
  const energy = shapes.map((phi) => {
    const out = new Array<number>(materials.length).fill(0);
    for (let q = 0; q < J.parts.length; q++) {
      let e: number;
      try {
        e = J.parts[q].energy(phi.subarray(3 * J.first[q], 3 * J.first[q + 1]));
      } catch {
        e = bulk(q);
      }
      out[matOf(q)] += e;
    }
    return out;
  });
  dampModes(modal, given, energy, losses);
}

/** A frequency search's answer: the result, the shapes (mass-normal, 3 a node), and each part's on its surface. */
interface TetModes {
  modal: ModalResult;
  shapes: Float64Array[];
  surface: Float32Array[][];
}

/** An eigen search's answer, with each part's shapes at its surface's vertices (one array a shape; none where not read). */
type EigenOn = Omit<EigenSolve, "at"> & { surface: Float64Array[][] };

/**
 * What an eigen search runs on: one part's model or glued parts' (TetModel's or JoinedTets' modes, buckling and
 * massApply), the shapes read at each part's surface (but where `bare`).
 */
interface EigenTarget {
  modes(rho: Float64Array, k: number, opts: Omit<EigenOpts, "at"> & { under?: Float64Array | null }): EigenOn;
  buckling(u: Float64Array, k: number, most: number, opts: Omit<EigenOpts, "at"> & { reversed?: boolean; bare?: boolean }): EigenOn;
  massApply(rho: Float64Array, v: Float64Array): Float64Array;
}

/** One part's model as an eigen search's target, its shapes read at the points `surface` (3 numbers each). */
function tetTarget(m: TetModel, surface: Float64Array): EigenTarget {
  const on = (s: EigenSolve): EigenOn => ({ ...s, surface: [s.at ?? []] });
  return {
    modes: (rho, k, o) => on(m.modes(rho, k, { ...o, at: surface })),
    buckling: (u, k, most, o) => on(m.buckling(u, k, most, { ...o, ...(o.bare ? {} : { at: surface }) })),
    massApply: (rho, v) => m.massApply(rho, v),
  };
}

/** Each element's density over all the parts' elements in turn, t/mm³ (a g/cm³ is 1e-9 t/mm³). */
function densitiesOf(pieces: { m: TetModel; mat: { density: number } }[]): Float64Array {
  const rho = new Float64Array(pieces.reduce((s, p) => s + p.m.info.elements, 0));
  let o = 0;
  for (const p of pieces) {
    const ne = p.m.info.elements;
    rho.fill(p.mat.density * 1e-9, o, o + ne);
    o += ne;
  }
  return rho;
}

/** Glued parts as an eigen search's target, each part's shapes read at its points surfaces[k] (3 numbers each). */
function joinedTarget(j: JoinedTets, surfaces: Float64Array[]): EigenTarget {
  const on = (s: JoinedEigenSolve): EigenOn => ({ ...s, surface: s.atParts ?? surfaces.map(() => []) });
  return {
    modes: (rho, k, o) => on(j.modes(rho, k, { ...o, at: surfaces })),
    buckling: (u, k, most, o) => on(j.buckling(u, k, most, { ...o, ...(o.bare ? {} : { at: surfaces }) })),
    massApply: (rho, v) => j.massApply(rho, v),
  };
}

/**
 * The k lowest natural frequencies of the part as held: unloaded, or under the loads whose solve left the movements
 * under.u (from the unloaded shapes, each loaded mode with the unloaded one it grew from, the likest by mass), each
 * mode's participation along x, y and z (φᵀ·M·r) and share of the moving mass, its peak, and its shape on the surface.
 */
function tetModes(
  m: EigenTarget,
  rho: Float64Array,
  mass: { mr: Float64Array[]; along: V3 },
  wanted: number,
  pos: (n: number) => V3,
  progress: Progress,
  at: number,
  span: number,
  warnings: string[],
  under?: { u: Float64Array; start: Float64Array[]; was: ModalResult },
): TetModes {
  const what = under ? "Finding natural frequencies under the loads" : "Finding natural frequencies";
  progress(what, at);
  const t0 = now();
  const k = Math.max(1, Math.min(12, Math.round(wanted)));
  const sol = m.modes(rho, k, {
    under: under?.u,
    start: under?.start,
    tol: EIG_TOL,
    maxIter: EIG_STEPS,
    onIter: (it, res) => progress(what, at + span * Math.min(1, Math.max(0, Math.log(res) / Math.log(EIG_TOL))), { iter: it, residual: res }),
  });
  const modes: ModeResult[] = sol.theta.map((th, j) => {
    const phi = sol.shapes[j];
    const gamma = [0, 1, 2].map((d) => dotN(phi, mass.mr[d])) as V3;
    const pk = peakOf(phi);
    return {
      freq: Math.sqrt(Math.max(th, 0)) / (2 * Math.PI),
      share: gamma.map((g, d) => (mass.along[d] > 0 ? (g * g) / mass.along[d] : 0)) as V3,
      gamma,
      peak: { value: pk.value, at: pos(pk.n) },
    };
  });
  if (!sol.converged) warnings.push(`The frequency solver stopped at a residual of ${sol.residual.toExponential(1)}; frequencies may be off by a few percent.`);
  // (the moving mass in grams, as the voxels give it)
  const modal: ModalResult = { modes, mass: ((mass.along[0] + mass.along[1] + mass.along[2]) * 1e6) / 3, iterations: sol.iterations, residual: sol.residual, converged: sol.converged, ms: now() - t0 };
  if (under) {
    // each loaded mode with the unloaded one it grew from: the likest by mass, |φᵀ·M·ψ| (both mass-normal)
    modal.unloaded = sol.shapes.map((phi) => {
      const mp = m.massApply(rho, phi);
      let best = 0,
        bestDot = -1;
      under.start.forEach((psi, j) => {
        const d = Math.abs(dotN(mp, psi));
        if (d > bestDot) {
          bestDot = d;
          best = j;
        }
      });
      return under.was.modes[best]?.freq ?? 0;
    });
    modal.ms += under.was.ms;
    modal.buckles = sol.theta.some((th) => th < 0);
    if (modal.buckles) warnings.push("Under these loads a mode has no stiffness left: the loads would buckle the parts. Check buckling (buckling: in an analysis of its own) and lighten the loads or stiffen the parts.");
  }
  return { modal, shapes: sol.shapes, surface: unitShapes(sol.surface) };
}

/**
 * The lowest buckling load factors of the loads whose solve left the movements u, up to `most` (none past it is looked
 * for), each one's peak and shape on the part's surface; where none buckles, the lowest with the loads reversed.
 */
function tetBuckling(m: EigenTarget, u: Float64Array, wanted: number, most: number, pos: (n: number) => V3, progress: Progress, at: number, span: number, warnings: string[]): { buckling: BucklingResult; surface: Float32Array[][]; shapes: Float64Array[] } {
  const what = "Finding buckling loads";
  progress(what, at);
  const t0 = now();
  const k = Math.max(1, Math.min(6, Math.round(wanted)));
  const report = (from: number, to: number) => (it: number, res: number) => progress(what, at + span * (from + (to - from) * Math.min(1, Math.max(0, Math.log(res) / Math.log(EIG_TOL)))), { iter: it, residual: res });
  const sol = m.buckling(u, k, most, { tol: EIG_TOL, maxIter: EIG_STEPS, onIter: report(0, 0.8) });
  // θ = −1/factor, lowest first: the factors from the lowest up
  const keep = sol.theta.map((th, j) => ({ th, j })).filter((q) => q.th < -1 / most);
  const factors = keep.map((q) => -1 / q.th);
  let reversed: number | null = null;
  let iterations = sol.iterations;
  if (!factors.length) {
    const rev = m.buckling(u, 1, most, { reversed: true, bare: true, tol: EIG_TOL, maxIter: EIG_STEPS, onIter: report(0.8, 1) });
    iterations += rev.iterations;
    if (rev.theta[0] < -1 / most) reversed = -1 / rev.theta[0];
  }
  const buckling: BucklingResult = { factors, peaks: keep.map((q) => pos(peakOf(sol.shapes[q.j]).n)), reversed, iterations, converged: sol.converged, ms: now() - t0 };
  if (!sol.converged) warnings.push(`The buckling solver stopped after ${sol.iterations} rounds before the factors settled; treat them as rough.`);
  if (!factors.length)
    warnings.push(
      reversed !== null
        ? `Nothing buckles under these loads (up to ${fmt(most, 0)}× them); with the loads reversed it would buckle at ${fmt(reversed, 2)}× them.`
        : `Nothing buckles under these loads, up to ${fmt(most, 0)}× them (${BUCKLE_PAST_YIELD}× the load that first yields the part), nor with them reversed: they stretch the parts rather than press them.`,
    );
  return { buckling, surface: unitShapes(sol.surface.map((at) => keep.map((q) => at[q.j]))), shapes: keep.map((q) => sol.shapes[q.j]) };
}

/** nonlinear buckling runs unasked where the lowest buckling factor is under this (where an imperfect part's answer matters) */
export const LARGE_BELOW = 10;
/**
 * the elements nonlinear buckling's own mesh aims at (largeMesh): its answers are shares of the buckling load, which a
 * coarse mesh finds as well as a fine one (the bending both get a little stiff alike), so it need be no finer than this
 * or than the part's thickness (twice its volume over its area: a plate's, half a square bar's side)
 */
const LARGE_ELEMENTS = 6000;
/** the imperfection when none is given: this share of the part's longest side, a straightness tolerance */
export const IMPERFECTION_SHARE = 1e-3;
/**
 * the path: by the load to LARGE_FIRST of the buckling load, then by how far the buckled shape's peak bows, up to
 * LARGE_UPTO times the buckling load or until it has bowed LARGE_FAR of the part's longest side (far past what a part is
 * any use at: a column bowed a tenth of its length carries about its buckling load and no more)
 */
export const LARGE_FIRST = 0.25;
export const LARGE_UPTO = 2;
export const LARGE_FAR = 0.1;
/** each step settles to this residual of the loads; the path takes at most this many Newton iterations in all */
export const LARGE_TOL = 1e-6;
export const LARGE_NEWTONS = 150;

/**
 * Nonlinear buckling (stage 5.7): the part (its eigen searches' mesh M, held as its study's loads b are) drawn `given`
 * mm off true in its first buckled shape phi (at the shape's peak; unset, a thousandth of its longest side, `size`), and
 * its large-deflection path followed under the loads from nothing (TetModel.largePath: by the load to a quarter of its
 * buckling load lcr, then by how far that peak bows, so past the buckling load and any collapse alike), the part drawn
 * true again after. uLin: the perfect part's movements under the loads, for its peak stress measured as the path's.
 * The load that first yields it is filled in once the study's safety factor is known (firstYieldOf). Null where the
 * path found nothing.
 */
function tetLarge(M: TetModel, b: Float64Array, held: Uint8Array, uLin: Float64Array, phi: Float64Array, lcr: number, size: number, given: number | undefined, pos: (n: number) => V3, near: V3 | undefined, progress: Progress, at: number, span: number, warnings: string[]): LargeBucklingResult | null {
  const what = "Following the imperfect part past its buckling load";
  progress(what, at);
  const t0 = now();
  // the shape a unit at its peak, and where (as the buckling search named it: near) and which way that peak moves
  const top0 = peakOf(phi).value;
  if (!(top0 > 0) || !(size > 0)) return null;
  const shape = phi.map((v) => v / top0);
  const pk = peakNear(phi, near, pos);
  const dir: V3 = [phi[3 * pk.n] / pk.value, phi[3 * pk.n + 1] / pk.value, phi[3 * pk.n + 2] / pk.value];
  const amp = given ?? IMPERFECTION_SHARE * size;
  const linearPeak = M.largePeak(uLin).value;
  const bm = b.map((v, i) => (held[i] ? 0 : v));
  const far = LARGE_FAR * size;
  const upto = LARGE_UPTO * lcr;
  M.imperfect(shape, amp);
  let path: LargePath;
  try {
    path = M.largePath(bm, {
      ctrl: pk.n,
      dir,
      first: LARGE_FIRST * lcr,
      upto,
      far,
      tol: LARGE_TOL,
      maxNewton: LARGE_NEWTONS,
      onStep: (p) => progress(what, at + span * Math.min(1, Math.max(p.lam / upto, Math.abs(p.along) / far))),
    });
  } finally {
    M.imperfect(shape, 0);
  }
  // its bow: how far the peak has moved along its buckled direction past what the loads move it there anyway, straight
  // (a column's squash, seen at a top corner whose buckled way leans up or down, is not bow), as Southwell measured
  const lin = uLin[3 * pk.n] * dir[0] + uLin[3 * pk.n + 1] * dir[1] + uLin[3 * pk.n + 2] * dir[2];
  const pts = path.points.map((p) => ({ lam: p.lam, along: p.along - p.lam * lin, peak: p.peak }));
  if (pts.length < 2) {
    warnings.push("Nonlinear buckling could not take its first step: these are the perfect part's buckling loads.");
    return null;
  }
  const top = pts.reduce((a, p) => Math.max(a, p.lam), 0);
  if (path.end === "stuck" || path.end === "cut")
    warnings.push(`Nonlinear buckling stopped at ${fmt(pts[pts.length - 1].lam, 2)}× the loads, short of a collapse or of bowing far (${path.end === "cut" ? "out of the iterations it is given" : "its steps would not settle"}): its answers hold up to there.`);
  return {
    imperfection: amp,
    given: given !== undefined,
    end: path.end,
    top,
    firstYield: null,
    southwell: southwellOf(pts, lcr),
    growth: linearPeak > 0 && top >= 1 ? peakAt(pts, 1) / linearPeak - 1 : null,
    at: pos(pk.n),
    dir,
    path: pts,
    linearPeak,
    elements: M.info.elements,
    steps: path.steps,
    newtons: path.newtons,
    cgs: path.cgs,
    ms: now() - t0,
  };
}

/**
 * Nonlinear buckling's own mesh: the part meshed again at the spacing hP (eigenMesh), solved under the loads and its
 * lowest buckling load found there (lcr, from the eigen searches' mesh, says which: within a tenth of it), for tetLarge;
 * its model put in `also` (for the study to give back). Null where it comes out wrong or finds another buckling load.
 */
function largeMesh(m: TetModel, region: RegionCtx, lo: V3, hi: V3, hP: number, mat: { E: number; nu: number }, supports: SubSupport[], loads: SubLoad[], body: V3 | null, diag: number, lcr: number, most: number, also: TetModel[]) {
  const pm = eigenMesh(m, region, lo, hi, hP, mat, supports, loads, body, diag);
  if (!pm) return null;
  also.push(pm.m);
  const b = pm.f.map((v, i) => (pm.held[i] ? 0 : v));
  const { u, stats } = pm.m.solve(b, pm.x0.some((v) => v !== 0) ? pm.x0 : null, { tol: 1e-8, maxIter: 1000 });
  if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return null;
  const sol = pm.m.buckling(u, 1, most, { tol: EIG_TOL, maxIter: EIG_STEPS });
  const th = sol.theta[0];
  if (!(th < 0) || !sol.shapes[0] || Math.abs(-1 / th / lcr - 1) > 0.1) return null;
  const X = pm.X;
  return { m: pm.m, f: pm.f, held: pm.held, u, phi: sol.shapes[0], lcr: -1 / th, pos: (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]] };
}

/** The path's largest stress at the load factor lam, straight between its points (its last past them). */
export function peakAt(pts: { lam: number; peak: number }[], lam: number): number {
  for (let k = 1; k < pts.length; k++) {
    const [a, b] = [pts[k - 1], pts[k]];
    if (b.lam >= lam) return b.lam > a.lam ? a.peak + ((lam - a.lam) / (b.lam - a.lam)) * (b.peak - a.peak) : b.peak;
  }
  return pts[pts.length - 1].peak;
}

/**
 * Southwell's estimate of the buckling load factor from the path's points between 0.3 and 0.95 of it: the bow δ
 * against δ/λ lies on a line of slope 1/λcr where the buckled shape's growth decides the bow. Null with fewer than
 * three points there, or no line of a rising slope.
 */
function southwellOf(pts: { lam: number; along: number }[], lcr: number): number | null {
  const q = pts.filter((p) => p.lam > 0.3 * lcr && p.lam < 0.95 * lcr && p.along !== 0).map((p) => [p.along, p.along / p.lam]);
  if (q.length < 3) return null;
  const [mx, my] = [q.reduce((a, p) => a + p[0], 0) / q.length, q.reduce((a, p) => a + p[1], 0) / q.length];
  const sxx = q.reduce((a, p) => a + (p[0] - mx) ** 2, 0);
  const slope = sxx > 0 ? q.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / sxx : 0;
  return slope > 0 ? 1 / slope : null;
}

/**
 * The load factor at which the imperfect part's stress first reaches the allowable, judged as its study judges it:
 * the study's safety factor `safety` (the perfect part's, under the loads as given) is the factor that brings its peak
 * to the allowable, so the imperfect part gets there where the path's peak stress first comes to `safety` times the
 * perfect part's (measured alike); straight between the path's points. Null where the path never gets there.
 */
export function firstYieldOf(lg: LargeBucklingResult, safety: number): number | null {
  if (!(safety > 0) || !Number.isFinite(safety) || !(lg.linearPeak > 0)) return null;
  const want = safety * lg.linearPeak;
  const pts = lg.path;
  for (let k = 1; k < pts.length; k++) {
    const [a, b] = [pts[k - 1], pts[k]];
    if (b.peak >= want) return b.peak > a.peak ? a.lam + ((want - a.peak) / (b.peak - a.peak)) * (b.lam - a.lam) : b.lam;
  }
  return null;
}

// ---------- several parts, glued where they touch ----------
// An assembly's parts are each meshed on their own shape (at the assembly's lattice spacing; a part too thin for it,
// finer) and solved as one in the core (JoinedTets): where a part's boundary lies on another's, its nodes follow the
// other's face (glued, as the voxels glue parts that touch), and where parts are drawn overlapping (a screw's thread in
// its tapped hole, an insert in its boss) through the overlap. The supports and loads go on the assembly's outside, as
// with voxels: face() on the parts it names, extreme() on all of them, zones on any part's surface, never on faces where
// two parts lie on each other. The peak's band comes from looks that take in every part round it, glued as in the study.

/** Why the last runJoined left its study to the voxels ("" where it did not), for the tests and the panel. */
export let joinedWhy = "";
const none = (why: string): null => {
  joinedWhy = why;
  return null;
};

/**
 * a part too thin or small for the assembly's lattice spacing (a screw, a pin) is meshed this much finer each time, up
 * to THIN_TRIES spacings in all, while it comes to no more than THIN_SHARE of the assembly's elements at its spacing
 */
export const THIN_STEP = 1.5;
export const THIN_TRIES = 5;
export const THIN_SHARE = 0.5;

/** One part of an assembly as solved: its place in the input, its model and lattice spacing, where its nodes and boundary faces start over all the parts', its nodes and faces, and its material. */
interface Piece {
  k: number;
  part: StructuralInput["parts"][number];
  mat: StructuralInput["materials"][number];
  allow: number;
  hooke: Hooke;
  m: TetModel;
  h: number;
  node0: number;
  face0: number;
  X: Float64Array;
  F: Uint32Array;
}

/**
 * An assembly's parts' meshes as regions are picked from them: each part's input part, lattice spacing, where its nodes
 * and faces start over all of them, its nodes, faces and their geometry, and the faces to pass over (on another part);
 * the study's parts (for the names, and how far out face() and extreme() go), and its size.
 */
export interface Over {
  parts: { part: StructuralInput["parts"][number]; h: number; node0: number; face0: number; X: Float64Array; F: Uint32Array; nf: number; g: ReturnType<typeof faceGeometry>; skip: Uint8Array | null }[];
  all: StructuralInput["parts"];
  diag: number;
}

/**
 * The study of an assembly in quadratic tetrahedra, glued where its parts touch, or null where they do not do for it
 * (as runTet), or where a part is held by no support, itself or through the parts it is glued to (the voxels say so).
 */
export function runJoined(inp: StructuralInput, core: FeCore, progress: Progress, warmth: Warmth | null = null): StructuralResult | null {
  const r = joinedSteps(inp, core, progress, null, warmth).next();
  if (!r.done) throw new Error("the solids' study asked for the walls joined to them, and it has none");
  return r.value;
}

/** A study's solid parts solved with its walls (mixed.ts): which of the parts are solids (the rest are walls). */
export interface SolidMix {
  mine: boolean[];
}

/**
 * What the solids' side of a mixed study asks (joinedSteps): each load's region's area on the solids, for its share of
 * the load (with the model, meshed and joined, which frame members ask where they rest on); to join the walls to the
 * model before it is held (the model, its parts' places in the input, those a support holds, and how many nodes each
 * support holds); and, solved, for the walls' movement while the model is still there.
 */
export type SolidAsk =
  | { t: "areas"; loads: number[]; j: JoinedTets }
  | { t: "hold"; j: JoinedTets; parts: number[]; held: number[]; supports: number[] }
  | { t: "solved"; j: JoinedTets; u: Float64Array; turn: number };
/**
 * The answers: each load's share on the solids; the points where the walls or frame members rest on them (3 numbers a
 * point; for members, their sections' outlines where they rest); nothing.
 */
export type SolidAnswer = { shares: number[] } | { rests: Float64Array; by?: "walls" | "members" | "both" } | null;

/**
 * The study of the solid parts (runJoined). With `mix`, only the parts it marks, as one side of a study with walls: it
 * asks for each load's share, to join the walls before holding, and to give the walls their movement (SolidAsk);
 * supports and loads that reach none of its parts hold and load nothing here, and whether every part is held is the
 * mixed study's to say.
 */
export function* joinedSteps(inp: StructuralInput, core: FeCore, progress: Progress, mix: SolidMix | null, warmth: Warmth | null = null): Generator<SolidAsk, StructuralResult | null, SolidAnswer> {
  joinedWhy = "";
  if (!core.joins) return none("the core cannot join parts");
  const t0 = now();
  // the parts solved here, by their places in the input
  const ks = inp.parts.flatMap((_, k) => (!mix || mix.mine[k] ? [k] : []));
  const lo: V3 = [Infinity, Infinity, Infinity],
    hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const k of ks) {
    const P = inp.parts[k].mesh.positions;
    for (let i = 0; i < P.length; i += 3)
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], P[i + a]);
        hi[a] = Math.max(hi[a], P[i + a]);
      }
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const vols = ks.map((k) => Math.abs(surfaceVolume(inp.parts[k].mesh.positions, inp.parts[k].mesh.indices)));
  const vol = vols.reduce((s, v) => s + v, 0);
  if (!vols.every((v) => v > 0) || !(diag > 0)) return none("a part has no volume");
  // one lattice spacing for the whole assembly, from its volume (as for one part)
  const h = inp.h !== undefined ? inp.h * LATTICE_PER_SIZE : Math.cbrt((12 * vol) / Math.min(inp.target * TETS_PER_TARGET, MAX_TETS));
  if ((12 * vol) / h ** 3 > MAX_TETS) return none("too many elements");
  const models: TetModel[] = [];
  const hs: number[] = [];
  // (a study of the natural frequencies alone: each part at its eigen spacing, as runTet meshes one part)
  const alone = !mix && eigenAlone(inp);
  /** models made on the way (the eigen searches' own: solveJoined), given back first */
  const also: { drop(): void }[] = [];
  try {
    let tets = 0;
    for (let k = 0; k < ks.length; k++) {
      progress(`Meshing the parts in tetrahedra (${k + 1} of ${ks.length})`, 0.02 + (0.06 * k) / ks.length);
      const part = inp.parts[ks[k]];
      const mat = inp.materials[part.material];
      let got: TetModel | null = null;
      let hk = alone ? eigenSpacing(h, vols[k], meshArea(part.mesh.positions, part.mesh.indices)) : h;
      for (let tries = 0; tries < THIN_TRIES; tries++, hk /= THIN_STEP) {
        const est = (12 * vols[k]) / hk ** 3;
        if (tets + est > MAX_TETS || (tries > 0 && est > (THIN_SHARE * 12 * vol) / h ** 3)) break;
        const m = core.tet(Float64Array.from(part.mesh.positions), Uint32Array.from(part.mesh.indices), null, FACE_ANGLE, hk, mat.E, mat.nu, part.normals ? Float64Array.from(part.normals) : null);
        if (!m) continue;
        // an open surface fills wrongly at any spacing; a mesh far off the surface's volume has missed a thin part
        if (m.info.openEdges > 0) {
          m.drop();
          return none(`${part.name}'s surface is open`);
        }
        if (Math.abs(m.info.volume - m.info.surfaceVolume) > 0.02 * m.info.surfaceVolume) {
          m.drop();
          continue;
        }
        got = m;
        break;
      }
      if (!got) return none(`${part.name} could not be meshed (down to ${(hk * THIN_STEP).toFixed(3)} mm)`);
      models.push(got);
      hs.push(hk);
      tets += got.info.elements;
    }
    // warmed (thermal stress): each part's free expansion from its temperatures, a plastic softened where it is warm,
    // before they are joined and held
    if (warmth && !models.every((m) => m.canWarm)) return none("the core cannot warm the parts");
    const warmed = warmth ? models.map((m, i) => warmPart(m, inp, ks[i], warmth)) : null;
    const j = core.join(models);
    if (!j) return none("the core could not join the parts");
    try {
      return yield* solveJoined(core, j, models, ks, hs, inp, t0, h, lo, hi, diag, progress, mix, also, warmth, warmed);
    } finally {
      for (const a of also) a.drop();
      j.drop();
    }
  } finally {
    for (const m of models) m.drop();
  }
}

function* solveJoined(
  core: FeCore,
  j: JoinedTets,
  models: TetModel[],
  ks: number[],
  hs: number[],
  inp: StructuralInput,
  t0: number,
  h: number,
  lo: V3,
  hi: V3,
  diag: number,
  progress: Progress,
  mix: SolidMix | null,
  also: { drop(): void }[],
  warmth: Warmth | null = null,
  warmed: Warmed[] | null = null,
): Generator<SolidAsk, StructuralResult | null, SolidAnswer> {
  const pieces: Piece[] = [];
  let nn = 0;
  let nf = 0;
  models.forEach((m, k) => {
    const part = inp.parts[ks[k]];
    const mat = inp.materials[part.material];
    const hooke = { E: mat.E, nu: mat.nu, G: mat.E / (2 * (1 + mat.nu)) };
    pieces.push({ k, part, mat, allow: allowableStress(mat, inp.cycles).value, hooke, m, h: hs[k], node0: nn, face0: nf, X: m.nodes(), F: m.faces() });
    nn += m.info.nodes;
    nf += m.info.faces;
  });
  const buried = j.buried();
  const over: Over = {
    parts: pieces.map((p) => {
      const nfp = p.m.info.faces;
      return { part: p.part, h: p.h, node0: p.node0, face0: p.face0, X: p.X, F: p.F, nf: nfp, g: faceGeometry(p.X, p.F, nfp), skip: buried.subarray(p.face0, p.face0 + nfp) };
    }),
    all: inp.parts,
    diag,
  };
  const { X, F } = overMesh(over, nn, nf);
  const pos = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
  const pieceOf = (n: number) => pieces[pieceAt(pieces, n)];
  const tMesh = now();
  const { fArea } = faceGeometry(X, F, nf);
  const select = (r: RegionSpec): Sel => selectOver(over, r);

  // ---------- bolts tightened before the loads (bolts.ts tetBoltLayout) ----------
  let bolts: TetBolt[] = [];
  const boltWarnings: string[] = [];
  if (inp.preload?.length) {
    if (mix) return none("tightened bolts with walls or frame members");
    const ties = j.ties();
    if (!ties || !models[0].canShrink || !j.canTouch || !j.canScale) return none("the core cannot tighten bolts");
    const lay = tetBoltLayout(
      pieces.map((p) => ({
        info: { name: p.part.name, ...(p.part.bolt ? { bolt: p.part.bolt } : {}), ...(p.part.threads ? { threads: p.part.threads } : {}), metal: p.mat.E >= 40000, ...(p.part.joining ? { joining: true } : {}) },
        X: p.X,
        node0: p.node0,
        h: p.h,
        positions: p.part.mesh.positions,
        indices: p.part.mesh.indices,
        E: p.mat.E,
      })),
      ties,
      inp.preload,
    );
    if (lay.cannot) return none(lay.cannot);
    bolts = lay.bolts;
    boltWarnings.push(...lay.warnings);
  }

  // ---------- supports ----------
  const held = new Uint8Array(3 * nn);
  const uSet = new Float64Array(3 * nn);
  let moved = false;
  const subSupports: SubSupport[] = [];
  const subLoads: SubLoad[] = [];
  const supportSel = inp.supports.map((s, i) => {
    const sel = select(s.region);
    // (mixed: it may hold walls only)
    if (!sel.held.size && !mix) throw new FeaError(`Support ${i + 1} (${describeRegion(s.region)}) does not touch the parts' outside. Move the zone onto a part.`);
    return sel;
  });
  const supportInfo: StructuralResult["supports"] = inp.supports.map((s, i) => {
    const sel = supportSel[i];
    let comps = [0, 1, 2];
    let dir: V3 | undefined;
    if (s.dir) {
      const a = norm(s.dir);
      const k = [0, 1, 2].reduce((b, c) => (Math.abs(a[c]) > Math.abs(a[b]) ? c : b), 0);
      comps = [k];
      dir = a;
    }
    const extra: Partial<StructuralResult["supports"][number]> = {};
    if (s.move) {
      const mv: V3 = s.dir ? [0, 0, 0] : [...s.move];
      if (s.dir) mv[comps[0]] = Math.hypot(...s.move) * (Math.sign(s.move[comps[0]]) || 1);
      for (const n of sel.held.keys()) for (const k of comps) uSet[3 * n + k] = mv[k];
      extra.kind = "move";
      extra.moved = mv;
      moved = true;
    }
    subSupports.push({ region: s.region, comps, value: extra.moved ?? [0, 0, 0] });
    let c: V3 = [0, 0, 0];
    for (const n of sel.held.keys()) {
      for (const k of comps) held[3 * n + k] = 1;
      const p = pos(n);
      c = [c[0] + p[0], c[1] + p[1], c[2] + p[2]];
    }
    const count = sel.held.size;
    const list = [...sel.held];
    const step = Math.max(1, Math.floor(list.length / 260));
    const markers: number[] = [];
    for (let q = 0; q < list.length; q += step) {
      const [n, a] = list[q];
      const l = Math.hypot(...a) || 1;
      markers.push(...pos(n), a[0] / l, a[1] / l, a[2] / l);
    }
    return { region: describeRegion(s.region), dir, at: (count ? [c[0] / count, c[1] / count, c[2] / count] : [0, 0, 0]) as V3, nodes: count, reaction: [0, 0, 0] as V3, markers: Float32Array.from(markers), ...extra };
  });
  // a part that no support holds, itself or through the parts it is glued to, would fly away: the voxels say so
  // (mixed: or through the walls, which the mixed study checks)
  if (!mix) {
    const root = pieces.map((_, i) => i);
    const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
    for (const pr of j.pairs) root[find(pr.from)] = find(pr.to);
    const heldSets = new Set<number>();
    for (const sel of supportSel) for (const n of sel.held.keys()) heldSets.add(find(pieceOf(n).k));
    const loose = pieces.find((p) => !heldSets.has(find(p.k)));
    if (loose) return none(`${loose.part.name} is held by no support, itself or through the parts it is glued to`);
  }

  // ---------- loads ----------
  const f = new Float64Array(3 * nn);
  const loadNodes: number[] = [];
  const loadInfo: StructuralResult["loads"] = [];
  // mixed: each load's region on the solids first, for the share of the load that lands on them (by area; a pressure
  // presses on each side's own area)
  const loadSel = inp.loads.map((ld) => (ld.t === "air" ? null : select(ld.region)));
  let shares: number[] | null = null;
  if (mix) {
    const got = yield { t: "areas", loads: loadSel.map((sl) => sl?.area ?? 0), j };
    if (!got || !("shares" in got)) throw new Error("the mixed study answered the solids' areas with something else");
    shares = got.shares;
  }
  inp.loads.forEach((ld0, i) => {
    if (ld0.t === "air") return;
    const sel = loadSel[i]!;
    if (!sel.nodes.length) {
      // (mixed: it may load walls only; listed with nothing, so the list keeps to the walls', one to one)
      if (mix) {
        loadInfo.push({ kind: ld0.t, region: describeRegion(ld0.region), at: [0, 0, 0], vector: [0, 0, 0], magnitude: 0, area: 0, nodes: 0 });
        return;
      }
      throw new FeaError(`Load ${i + 1} (${ld0.t} on ${describeRegion(ld0.region)}) does not touch the parts' outside. Move the zone onto a part.`);
    }
    const k0 = shares ? shares[i] : 1;
    const ld = k0 === 1 ? ld0 : ld0.t === "torque" ? { ...ld0, torque: ld0.torque * k0 } : ld0.t === "force" || ld0.t === "bearing" ? { ...ld0, f: [ld0.f[0] * k0, ld0.f[1] * k0, ld0.f[2] * k0] as V3 } : ld0;
    const tot = sel.w.reduce((s, v) => s + v, 0);
    let R: V3 = [0, 0, 0];
    let c: V3 = [0, 0, 0];
    sel.nodes.forEach((n, s) => {
      const p = pos(n);
      c = [c[0] + p[0] * sel.w[s], c[1] + p[1] * sel.w[s], c[2] + p[2] * sel.w[s]];
    });
    for (const k of sel.faces) for (let q = 0; q < 6; q++) loadNodes.push(F[8 * k + q]);
    c = [c[0] / tot, c[1] / tot, c[2] / tot];
    if (ld.t === "force") subLoads.push({ region: ld.region, traction: [ld.f[0] / tot, ld.f[1] / tot, ld.f[2] / tot] });
    else if (ld.t === "pressure") subLoads.push({ region: ld.region, p: ld.p });
    if (ld.t === "force") {
      sel.nodes.forEach((n, s) => {
        const k = sel.w[s] / tot;
        for (let d = 0; d < 3; d++) f[3 * n + d] += ld.f[d] * k;
      });
      R = [...ld.f] as V3;
    } else if (ld.t === "pressure") {
      sel.nodes.forEach((n, s) => {
        for (let d = 0; d < 3; d++) {
          const v = -ld.p * sel.av[3 * s + d];
          f[3 * n + d] += v;
          R[d] += v;
        }
      });
    } else if (ld.t === "bearing") {
      const b = bearing(ld, i, sel, pos, f);
      subLoads.push({ region: ld.region, field: b.field });
      loadInfo.push({ kind: "bearing", region: describeRegion(ld.region), at: c, vector: [...ld.f] as V3, magnitude: Math.hypot(...ld.f), area: b.area || sel.area, nodes: sel.nodes.length, axis: b.axis, pressure: b.pressure });
      return;
    } else {
      const ax = norm(ld.axis);
      const T: V3 = [ld.torque * ax[0], ld.torque * ax[1], ld.torque * ax[2]];
      const pushes = shareTorque(sel.nodes.map(pos), sel.w, T);
      if (!pushes) throw new FeaError(`Load ${i + 1}: the torque zone sits on its own axis, so it has no lever arm. Put the zone on a surface away from the axis (for example a bore or a flange).`);
      const { c: tc, om } = turnOf(sel.nodes.map(pos), sel.w, T)!;
      subLoads.push({ region: ld.region, field: (p) => [om[1] * (p[2] - tc[2]) - om[2] * (p[1] - tc[1]), om[2] * (p[0] - tc[0]) - om[0] * (p[2] - tc[2]), om[0] * (p[1] - tc[1]) - om[1] * (p[0] - tc[0])] });
      sel.nodes.forEach((n, s) => {
        for (let d = 0; d < 3; d++) {
          f[3 * n + d] += pushes[s][d];
          R[d] += pushes[s][d];
        }
      });
    }
    if (ld.t === "torque") loadInfo.push({ kind: ld.t, region: describeRegion(ld.region), at: ld.at ?? c, vector: R, magnitude: Math.abs(ld.torque), area: sel.area, nodes: sel.nodes.length, axis: norm(ld.torque < 0 ? [-ld.axis[0], -ld.axis[1], -ld.axis[2]] : ld.axis) });
    else loadInfo.push({ kind: ld.t, region: describeRegion(ld.region), at: c, vector: R, magnitude: Math.hypot(...R), area: sel.area, nodes: sel.nodes.length });
  });
  // gravity: each part's body force from its own density (grams for the mass, as structural.ts gives it)
  let mass = 0;
  for (const p of pieces) mass += (p.m.info.volume / 1000) * p.mat.density;
  let gravity: StructuralResult["gravity"] = null;
  const accel = inp.accel && Math.hypot(...inp.accel) > 0 ? inp.accel : null;
  if (accel) {
    const cm: V3 = [0, 0, 0];
    let mt = 0;
    for (const p of pieces) {
      const rho = p.mat.density * 1e-6;
      const g: V3 = [rho * accel[0] * G0, rho * accel[1] * G0, rho * accel[2] * G0];
      const b = bodyForce(p.X, p.m.elements(), p.m.info.elements, g, rho, f.subarray(3 * p.node0, 3 * (p.node0 + p.m.info.nodes)));
      for (let d = 0; d < 3; d++) cm[d] += b.cm[d] * b.mt;
      mt += b.mt;
    }
    gravity = { vector: [mt * accel[0] * G0, mt * accel[1] * G0, mt * accel[2] * G0], at: [cm[0] / mt, cm[1] / mt, cm[2] / mt] };
  }
  // the temperatures: what each part's free expansion puts on its nodes (each element's adds up to nothing)
  if (warmed)
    pieces.forEach((p, i) => {
      const g = warmed[i].load;
      for (let q = 0; q < g.length; q++) f[3 * p.node0 + q] += g[q];
    });
  const applied = sum3(f, null);
  // ---------- solve ----------
  progress("Setting up the solve", 0.1);
  // mixed: the walls joined to the solids before they are held
  let rests: Float64Array | null = null;
  let restBy: "walls" | "members" | "both" = "walls";
  if (mix) {
    const heldParts = new Set<number>();
    for (const sel of supportSel) for (const n of sel.held.keys()) heldParts.add(ks[pieceOf(n).k]);
    const got = yield { t: "hold", j, parts: ks, held: [...heldParts], supports: supportSel.map((sel) => sel.held.size) };
    if (!got || !("rests" in got)) throw new Error("the mixed study answered the solids' hold with something else");
    rests = got.rests;
    restBy = got.by ?? "walls";
  }
  // touching parts: contacts that press, part and slide where they touch, instead of glued (settleTouch); parts that
  // nothing holds but contacts that would let them go are held where they touch, as the voxels hold them
  // (the parts tightened bolts clamp touch as contacts too, and so does a bolt with what its shank is glued to along its
  // free length: boltTouching)
  const touchSpec = boltTouching(inp, pieces, bolts);
  const touch = touchSpec && !mix ? touchSet(touchSpec, pieces, j, TOUCH_DRAWN * diag) : null;
  const touchOn = touch !== null && touch.nodes.n > 0;
  if (touchOn) touch.loose.push(...j.contactLoose(held));
  j.hold(held);
  let glue = j.held();
  const tSetup = now();
  // ---------- natural frequencies, as the parts are (under the loads: after the solve) ----------
  const eigen = !!(inp.modes || inp.buckling);
  // (glued parts: with walls, contacts or tightened bolts the voxels find them)
  if (eigen && (mix || touchOn || bolts.length || !j.canEigen)) return none("natural frequencies or buckling with walls, touching parts or tightened bolts");
  const eigWarnings: string[] = [];
  // their own meshes, coarser (eigenSpacing, part by part), glued, held and loaded as the study's (eigenJoined), or
  // where they cannot be, the study's (a study of the frequencies alone is meshed at that spacing already)
  // (shaking's stresses come from the modes: they are found on the study's meshes)
  const hE = eigen && !eigenAlone(inp) && !shakes(inp) ? pieces.map((p) => eigenSpacing(p.h, p.m.info.volume, meshArea(p.part.mesh.positions, p.part.mesh.indices))) : [];
  const ej = hE.some((v, q) => v > pieces[q].h * 1.05) ? eigenJoined(core, pieces, lo, hi, diag, hE, subSupports, subLoads, accel, inp.parts, j.pairs.length, also) : null;
  const JE = ej?.j ?? j;
  const XE = ej?.X ?? X;
  const posE = (n: number): V3 => [XE[3 * n], XE[3 * n + 1], XE[3 * n + 2]];
  const rho = eigen ? densitiesOf(ej ? ej.models.map((m, q) => ({ m, mat: pieces[q].mat })) : pieces) : null;
  const target = eigen ? joinedTarget(JE, pieces.map((p) => Float64Array.from(p.part.mesh.positions))) : null;
  const massOf = inp.modes ? JE.massAlong(rho!) : null;
  let modal: ModalResult | undefined;
  let unloaded: TetModes | null = null;
  /** each part's shapes shown on it: the modes', or the buckled shapes where the study buckles (as the voxels show them) */
  let shown: Float32Array[][] = [];
  if (inp.modes) {
    unloaded = tetModes(target!, rho!, massOf!, inp.modes, posE, progress, 0.12, inp.prestress ? 0.2 : 0.28, eigWarnings);
    modal = unloaded.modal;
    dampTetModes(modal, unloaded.shapes, inp.damping, JE, pieces, inp.materials);
    shown = unloaded.surface;
  }
  const b = new Float64Array(3 * nn);
  for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i];
  const tol = inp.tol ?? 1e-6;
  const solveFrom: TouchSolve = (x0, t, label, at, span) =>
    j.solve(b, x0, {
      tol: t,
      maxIter: 1000,
      onIter: (it, rel) => progress(label, at + span * Math.min(1, Math.log(rel) / Math.log(t)), { iter: it, residual: rel }),
      // (with walls or members: a solve still short of a reliable answer and on course to need more than its 1,000
      // steps is let go after 150, and the study solved all as solids, rather than minutes later)
      giveUp: mix ? (it, rel) => it >= GIVE_UP && rel > UNRELIABLE_RESIDUAL && (rel >= 1 || (it * Math.log(t)) / Math.log(rel) > 1000) : undefined,
    });
  // ---------- tightening the bolts, before the loads ----------
  // The bolts alone load the parts, each one's free length made shorter than its grip by its delta (TetModel.shrink):
  // solve, let the faces it clamps settle, and scale each delta to the tension wanted (the answer scales with it while
  // the faces press, part and slide as they do), till each carries it to 0.2 %. The loads then go on with the shrinks
  // kept, as a tightened bolt keeps its stretch, so its tension changes with what the joint does.
  const bPre = new Float64Array(3 * nn);
  let uPre: Float64Array | null = null;
  let boltIterations = 0;
  // (only the bolts load the parts: the answer is the bolts tightened, solved on to the accuracy asked; what touches
  // as they settled, with no rounds again, and how many rounds that took)
  const onlyBolts = bolts.length > 0 && !mix && !moved && f.every((v) => v === 0);
  let boltRounds = 1,
    boltSettled = true;
  const stiffnessOf = new Map<TetBolt, NonNullable<BoltResult["stiffness"]>>();
  if (bolts.length) {
    let settledB = false;
    const tighten = (stage: string, frac: number, info?: Parameters<Progress>[2]) => progress(`Tightening the bolts: ${stage.charAt(0).toLowerCase()}${stage.slice(1)}`, 0.1 + 0.05 * frac, info);
    for (let round = 0; round < BOLT_ROUNDS; round++) {
      shrinkBolts(pieces, bolts, bPre);
      for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : bPre[i];
      let r = solveFrom(uPre, touchOn ? Math.max(tol, TOUCH_ROUGH) : Math.max(tol, BOLT_TOL), `Tightening the bolts${round ? ` (round ${round + 1})` : ""}`, 0.1, 0.05);
      if (touchOn && r.stats.residual <= UNRELIABLE_RESIDUAL) {
        const t = settleTouch(j, touch, held, b, r.u, r.stats, Math.max(tol, onlyBolts ? BOLT_TOL : TOUCH_ROUGH), solveFrom, tighten, magnitude(b));
        [r, boltRounds, boltSettled] = [t, t.rounds, t.settled];
      }
      boltIterations += r.stats.iterations;
      if (!(r.stats.residual <= UNRELIABLE_RESIDUAL)) return none(`tightening the bolts did not converge (${r.stats.residual.toExponential(1)})`);
      uPre = r.u;
      let wrong = 0,
        sum = 0,
        count = 0;
      for (const bt of bolts) {
        if (bt.delta === 0) continue;
        const N = boltTension(pieces, bt, uPre);
        if (!(N > 1e-6 * bt.target)) {
          boltWarnings.push(`preload: ${bt.label} pulls on nothing that resists it, so it is left untightened; check its head bears on a part and its thread goes into one.`);
          bt.delta = 0;
          wrong++;
          continue;
        }
        const ratio = bt.target / N;
        if (Math.abs(ratio - 1) > BOLT_MATCH) {
          bt.delta *= ratio;
          wrong++;
        }
        sum += ratio;
        count++;
      }
      if (!wrong) {
        settledB = true;
        break;
      }
      // every shrink scaled alike (one bolt, or bolts alike): the answer is this one scaled so, exactly, while every
      // contact node stays as it is (its friction with the force pressing it) and no gap a scaled movement closes
      const k = sum / count;
      const alike = count > 0 && bolts.every((bt) => bt.delta === 0 || Math.abs(bt.target / boltTension(pieces, bt, uPre!) - k) <= 1e-9 * k);
      for (let i = 0; i < uPre.length; i++) uPre[i] *= k;
      if (alike && touchOn) {
        shrinkBolts(pieces, bolts, bPre);
        for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : bPre[i];
        const n = touch.nodes.n;
        const read = j.contactRead(uPre, b, n);
        const states = j.contactStates(n);
        // (by more than settleTouch lets a node apart into the other: a thousandth of the widest gap)
        let gmax = 0;
        for (let i = 0; i < n; i++) if (states[i] === 2) gmax = Math.max(gmax, read[8 * i + 4]);
        let closes = false;
        for (let i = 0; i < n && !closes; i++) if (states[i] === 2 && read[8 * i + 4] < -(1e-3 * gmax + 1e-12)) closes = true;
        if (!closes) {
          j.contactScale(k);
          settledB = true;
          break;
        }
      } else if (alike) {
        shrinkBolts(pieces, bolts, bPre);
        settledB = true;
        break;
      }
    }
    glue = j.held();
    if (!settledB) {
      // (each bolt's tension as tightened, where it is further off what was asked than the tightening aims for)
      const off = bolts.filter((bt) => bt.delta !== 0).map((bt) => ({ bt, N: boltTension(pieces, bt, uPre!) })).filter(({ bt, N }) => !(Math.abs(N / bt.target - 1) <= 0.02));
      const kN = (v: number) => `${+(v / 1000).toPrecision(3)} kN`;
      boltWarnings.push(
        off.length
          ? `Tightening the bolts had not settled after ${BOLT_ROUNDS} rounds: ${off.map(({ bt, N }) => `${bt.label} carries ${kN(N)} of the ${kN(bt.target)} asked`).join(", ")}.`
          : `Tightening the bolts had not quite settled after ${BOLT_ROUNDS} rounds; their tensions may be a little off what was asked.`,
      );
    }
    // how stiff each bolt and its joint are along it, as VDI 2230's resiliences are: the parts it clamps give way by fP
    // as it is tightened to F, between where its head bears on them and where its nut does (or, its thread in a part,
    // where they bear on that part), each side's movement along it weighted by what presses there, so δP = fP/F; the
    // bolt with its nut or insert takes the rest of its shrink, δS = δ/F − δP (F·(δS + δP) = δ). Each where it is the
    // only bolt tightened on the parts it clamps, and both its ends press as contacts.
    if (touchOn) {
      const n = touch.nodes.n;
      const read = j.contactRead(uPre!, b, n);
      const states = j.contactStates(n);
      for (const bt of bolts) {
        if (bt.delta === 0 || bolts.some((o) => o !== bt && o.delta !== 0 && o.clamps.some((c) => bt.clamps.includes(c)))) continue;
        const F = boltTension(pieces, bt, uPre!);
        const free = bt.eng - bt.seat;
        const name = pieces[bt.piece].part.name;
        const far = pieces[bt.into].part.name;
        // (the nodes pressed across the axis, near the end's plane and within a head's width of the axis)
        const face = (end: number, has: (x: string, y: string) => boolean) => {
          let w = 0,
            m = 0;
          for (let i = 0; i < n; i++) {
            const k = touch.pair[i];
            if (k < 0) continue;
            const pr = touch.pairs[k];
            if (!has(pr.a, pr.b) && !has(pr.b, pr.a)) continue;
            const nm = touch.nodes.normal;
            if (Math.abs(nm[3 * i] * bt.axis[0] + nm[3 * i + 1] * bt.axis[1] + nm[3 * i + 2] * bt.axis[2]) < 0.7) continue;
            const v = touch.nodes.node[i];
            const q = pos(v);
            const r: V3 = [q[0] - bt.c[0], q[1] - bt.c[1], q[2] - bt.c[2]];
            const t = dot(r, bt.axis);
            if (Math.abs(t - end) > 0.25 * free || Math.hypot(r[0] - t * bt.axis[0], r[1] - t * bt.axis[1], r[2] - t * bt.axis[2]) > bt.headD) continue;
            if (states[i] === 2 || !(read[8 * i] > 0)) continue;
            w += read[8 * i];
            m += read[8 * i] * (uPre![3 * v] * bt.axis[0] + uPre![3 * v + 1] * bt.axis[1] + uPre![3 * v + 2] * bt.axis[2]);
          }
          return w > 0 ? m / w : null;
        };
        const nut = pieces[bt.into].part.joining;
        const head = face(bt.seat, (x) => x === name);
        const foot = face(bt.eng, (x, y) => x === far && y !== name && (nut || bt.clamps.some((c) => c !== bt.into && pieces[c].part.name === y)));
        if (head === null || foot === null || !(F > 0)) continue;
        const fP = head - foot;
        const dP = fP / F,
          dS = bt.delta / F - dP;
        if (dS > 0 && dP > 0) stiffnessOf.set(bt, { bolt: 1 / dS, joint: 1 / dP, factor: dP / (dS + dP) });
      }
    }
  }
  for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i] + bPre[i];
  // (from the bolts tightened, the supports moved where they are to be)
  let x0 = uPre ?? (moved ? uSet : null);
  if (uPre && moved) {
    x0 = uPre.slice();
    for (let i = 0; i < x0.length; i++) if (held[i]) x0[i] = uSet[i];
  }
  // (with an eigen search, the solve has less of the bar)
  let { u, stats } = touchOn && !onlyBolts ? solveFrom(x0, Math.max(tol, TOUCH_ROUGH), "Solving where the parts touch (round 1)", 0.15, 0.75 / TOUCH_ROUNDS) : solveFrom(x0, tol, "Solving", eigen ? 0.42 : 0.15, eigen ? 0.3 : 0.75);
  let touchRounds = onlyBolts ? boltRounds : 1;
  let touchSettled = onlyBolts ? boltSettled : true;
  if (touchOn && !onlyBolts && stats.residual <= UNRELIABLE_RESIDUAL) {
    const r = settleTouch(j, touch, held, b, u, stats, tol, solveFrom, progress, magnitude(b));
    ({ u, stats } = r);
    touchRounds = r.rounds;
    touchSettled = r.settled;
    glue = j.held();
  }
  const tSolve = now();
  if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return none(`the solve did not converge (${stats.residual.toExponential(1)})`);
  /** nothing loads the parts (a study of their natural frequencies alone): their stresses are nothing, and have no band */
  const still = !moved && !bolts.length && !b.some((v) => v !== 0);
  // mixed: the walls' movement from the solids', while the walls are joined
  const us = pieces.map((p) => u.subarray(3 * p.node0, 3 * (p.node0 + p.m.info.nodes)));
  // (with walls, how far the parts turn is the mixed study's to weigh, with the walls' turns)
  // (touching or warmed: the voxels cannot solve large deflection with touching faces or temperatures either; past 10°
  // the answer says so)
  const unturned = touchOn ? "touching faces" : warmth ? "temperatures" : null;
  const turned = unturned ? Math.max(0, ...pieces.map((p, i) => p.m.turn(us[i]))) : 0;
  if (mix) yield { t: "solved", j, u, turn: Math.max(0, ...pieces.map((p, i) => p.m.turn(us[i]))) };
  else if (!unturned && inp.large !== false && pieces.some((p, i) => p.m.turn(us[i]) > TURN_LOOK)) return none("a part turns more than a degree (the voxels check large deflection)");
  // ---------- shaking: a sine sweep or random vibration, answered from the modes (as solveOn does, every part's) ----------
  let vib: ShakeAnswer | undefined;
  let vibCurves: SnCurve[] | null = null;
  if (shakes(inp) && unloaded?.shapes.length) {
    progress("Shaking it", 0.74);
    vibCurves = inp.materials.map((mm, i) => snCurve(mm, inp.shakeLife?.finishes[i] ?? "machined", inp.shakeLife?.reliability ?? 0.5));
    const cv = vibCurves;
    const curveOf = (n: number) => cv[pieceOf(n).part.material];
    vib = shakeResponse(
      {
        nn,
        shapes: unloaded.shapes,
        w: unloaded.modal.modes.map((md) => 2 * Math.PI * md.freq),
        gamma: unloaded.modal.modes.map((md) => md.gamma),
        massAlong: massOf!.along,
        // each part's nodal stresses from its own share of the shape
        stressOf: (v, out) => {
          for (const p of pieces) out.set(p.m.stress(v.subarray(3 * p.node0, 3 * (p.node0 + p.m.info.nodes))), 6 * p.node0);
        },
        nodePos: pos,
        fatigueAt: (n) => curveOf(n).se,
        cyclesAt: (n, sv) => cyclesAt(curveOf(n), sv),
        materialAt: (n) => pieceOf(n).mat.name,
        ...(inp.shake && inp.shake.accel === undefined ? { force: b } : {}),
        progress: (fr) => progress("Shaking it", 0.74 + 0.1 * fr),
      },
      { shake: inp.shake, random: inp.random, damping: unloaded.modal.modes.map((md) => md.damping ?? inp.damping ?? JOINT_DAMPING), duration: inp.duration },
      eigWarnings,
    );
  }
  /** the movement shown: the loads', or shaking's (its amplitude, or 3σ), each part's share of it */
  const uShow = vib ? vib.u : u;
  const usShow = vib ? pieces.map((p) => uShow.subarray(3 * p.node0, 3 * (p.node0 + p.m.info.nodes))) : us;
  /** shaking: the cycles its stresses are judged for, and each material's allowable for them (as solveOn's) */
  const vibCycles = vib ? (inp.cycles ?? vib.cycles) : 0;
  const shakeAllow = vibCurves ? vibCurves.map((c, i) => vibAllowable(c, inp.materials[i], vibCycles)) : null;
  if (shakeAllow) for (const p of pieces) p.allow = shakeAllow[p.part.material].value;
  // ---------- reactions ----------
  // what holds each held unknown, less the loads on it, those on the nodes that follow it handed to it
  // (shaking: what the supports push with at the moment shown, as the voxels give it)
  const Ku = j.apply(uShow);
  // (with the bolts' shrinks: what holds each part where it is drawn with its shrink, K·misfit, is no load on it)
  const fb = j.fold(bolts.length ? f.map((v, i) => v + bPre[i]) : f);
  const reaction = sum3(Ku, held, fb);
  inp.supports.forEach((_, si) => {
    const R: V3 = [0, 0, 0];
    for (const n of supportSel[si].held.keys()) for (let d = 0; d < 3; d++) if (held[3 * n + d]) R[d] += Ku[3 * n + d] - fb[3 * n + d];
    supportInfo[si].reaction = R;
  });
  const own = supportSel.map((sel, si) => {
    const R: V3 = [0, 0, 0];
    for (const n of sel.held.keys()) for (const d of subSupports[si].comps) R[d] += Ku[3 * n + d] - fb[3 * n + d];
    return Math.hypot(...R);
  });
  markNarrow(supportSel, own, supportInfo, X, F, nf, fArea, h);
  const appliedMag = Math.hypot(...applied) || 1;
  const equilibrium = Math.hypot(applied[0] + reaction[0], applied[1] + reaction[1], applied[2] + reaction[2]) / appliedMag;
  // ---------- stresses, onto each part's surface, the probes and the inside ----------
  progress("Stresses", vib ? 0.86 : eigen ? 0.74 : 0.92);
  const probeAt = inp.probes ?? [];
  const grid = interiorGrid(lo, hi, h);
  const nGrid = grid.n[0] * grid.n[1] * grid.n[2];
  const gpts = new Float64Array(3 * nGrid);
  gridPoints(gpts, 0, grid);
  const bcOf: number[][] = pieces.map(() => []);
  for (const s of supportSel)
    for (const n of s.held.keys()) {
      const p = pieceOf(n);
      bcOf[p.k].push(n - p.node0);
    }
  for (const n of loadNodes) {
    const p = pieceOf(n);
    bcOf[p.k].push(n - p.node0);
  }
  const post = pieces.map((p, i) => {
    const PF = p.part.mesh.positions;
    const nv = PF.length / 3;
    // the grid's points near the part (the core takes those within a couple of elements outside it too)
    const gi = pointsNear(gpts, p.X, 2 * p.h);
    const pts = new Float64Array(3 * (nv + probeAt.length + gi.length));
    pts.set(PF);
    probeAt.forEach((q, k) => pts.set(q, 3 * (nv + k)));
    let o = 3 * (nv + probeAt.length);
    for (const g of gi) {
      pts[o++] = gpts[3 * g];
      pts[o++] = gpts[3 * g + 1];
      pts[o++] = gpts[3 * g + 2];
    }
    const from = Uint32Array.from(bcOf[i]);
    const r = 2 * p.h;
    const ns = vib ? vib.S.subarray(6 * p.node0, 6 * (p.node0 + p.m.info.nodes)) : undefined;
    return { nv, gi, after: p.m.after(usShow[i], from, r, from.length ? nearCell(p.X, from, r) : r, p.allow, p.hooke, pts, ns) };
  });
  const vm = new Float32Array(nn);
  const sfN = new Float32Array(nn);
  const nearBC = new Uint8Array(nn);
  let iS = -1,
    iF = -1,
    iA = -1,
    iFA = -1;
  post.forEach(({ after: a }, i) => {
    const o = pieces[i].node0;
    vm.set(a.vm, o);
    sfN.set(a.sf, o);
    nearBC.set(a.near, o);
    if (iS < 0 || vm[o + a.top] > vm[iS]) iS = o + a.top;
    if (iF < 0 || sfN[o + a.least] < sfN[iF]) iF = o + a.least;
    if (a.topAway >= 0 && (iA < 0 || vm[o + a.topAway] > vm[iA])) iA = o + a.topAway;
    if (a.leastAway >= 0 && (iFA < 0 || sfN[o + a.leastAway] < sfN[iFA])) iFA = o + a.leastAway;
  });
  // warm: each node's allowable at its temperature, the least found again over all the parts
  if (warmed?.some((w) => w.strength)) {
    const str = new Float64Array(nn).fill(1);
    warmed.forEach((w, i) => {
      if (w.strength) str.set(w.strength, pieces[i].node0);
    });
    ({ least: iF, leastAway: iFA } = warmSafety(sfN, str, nearBC));
  }
  let iE = 0,
    strainPeak = 0,
    iD = 0,
    dMax = -1;
  post.forEach(({ after: a }, i) => {
    const p = pieces[i];
    const s = largestStrain(a.size, a.big, (nodes) => p.m.stressRows(nodes), p.hooke, warmed?.[i].soft ?? null);
    if (i === 0 || Math.abs(s.strainPeak) > Math.abs(strainPeak)) {
      strainPeak = s.strainPeak;
      iE = p.node0 + s.iE;
    }
    const d = largestMove(usShow[i], a.moved, a.movedFirst, p.m.info.nodes);
    if (d.dMax > dMax) {
      dMax = d.dMax;
      iD = p.node0 + d.iD;
    }
  });
  // the hot spots on the assembly's outside, not where its parts lie on each other
  const outside: number[] = [];
  for (let k = 0; k < nf; k++) if (!buried[k]) for (let q = 0; q < 8; q++) outside.push(F[8 * k + q]);
  const cand = hotCandidates(Uint32Array.from(outside), outside.length / 8, vm, 0.3 * vm[iS], nn);
  const spots: number[] = [];
  for (const n of cand) {
    if (spots.length >= 3) break;
    const p = pos(n);
    if (spots.every((s) => dist(pos(s), p) > Math.max(6 * h, 0.12 * diag))) spots.push(n);
  }
  /** each node's share of its strength at its temperature */
  const strengthOf = (n: number) => {
    const p = pieceOf(n);
    return warmed?.[p.k].strength?.[n - p.node0] ?? 1;
  };
  const safetyAt = (n: number) => {
    const p = pieceOf(n);
    const w = warmed?.[p.k];
    return { value: sfN[n], at: pos(n), mode: shakeAllow ? shakeAllow[p.part.material].basis : ("yield" as const), allowable: p.allow * strengthOf(n), material: p.mat.name, ...(w ? { tempC: w.T[n - p.node0] } : {}) };
  };
  const ranges: StructuralResult["ranges"] = { stress: [Infinity, -Infinity], disp: [0, 0], strain: [Infinity, -Infinity], safety: [Infinity, -Infinity] };
  /** the temperatures on each part's surface */
  const tSurf = pieces.map((p, i) => (warmed ? readAll(warmed[i].at(Float64Array.from(p.part.mesh.positions))) : null));
  const parts: PartField[] = post.map(({ nv, after: a }, i) => {
    const p = pieces[i];
    const s = surfaceFields(a.samples, nv, p.allow, p.hooke);
    const ts = tSurf[i];
    if (warmed && ts) warmSurface(s, warmed[i].tm, ts);
    for (const key of ["stress", "strain", "safety"] as const) ranges[key] = [Math.min(ranges[key][0], s.ranges[key][0]), Math.max(ranges[key][1], s.ranges[key][1])];
    ranges.disp[1] = Math.max(ranges.disp[1], s.ranges.disp[1]);
    const { id, name, normals, mesh } = p.part;
    const current = warmth?.heat?.parts[ks[i]]?.current;
    return { id, name, positions: Float32Array.from(mesh.positions), normals: normals ?? null, indices: mesh.indices, disp: s.disp, stress: s.stress, strain: s.strain, safety: s.safety, ...(ts ? { temp: Float32Array.from(ts) } : {}), ...(current ? { current } : {}) };
  });
  ranges.stress[1] = Math.max(ranges.stress[1], vm[iS]);
  ranges.disp[1] = Math.max(ranges.disp[1], dMax);
  // each probe from the part it is in (or least outside of)
  const probeOwner = probeAt.map((_, k) => {
    let best = -1;
    let flag = Infinity;
    post.forEach(({ nv, after: a }, i) => {
      const fl = a.samples[10 * (nv + k)];
      if (fl > 0 && fl < flag) [best, flag] = [i, fl];
    });
    return best;
  });
  const probes: StructuralResult["probes"] = inp.probes?.map((_, k) => {
    const i = probeOwner[k];
    if (i < 0) return null;
    const s = post[i].after.samples;
    const o = 10 * (post[i].nv + k);
    return { stress: Array.from(s.subarray(o + 4, o + 10)), disp: [s[o + 1], s[o + 2], s[o + 3]] as V3 };
  });
  // ---------- buckling, and the natural frequencies under the loads ----------
  let buckling: BucklingResult | undefined;
  /** the movements of the loads on the eigen searches' meshes: the study's, or their own solve's */
  let uE: Float64Array | null = ej ? null : u;
  const loadedE = (): Float64Array => {
    if (uE) return uE;
    const e = ej!;
    const bE = e.f.map((v, i) => (e.held[i] ? 0 : v));
    uE = e.j.solve(bE, e.x0.some((v) => v !== 0) ? e.x0 : null, { tol: Math.min(tol, 1e-8), maxIter: 1000 }).u;
    return uE;
  };
  if (inp.buckling && !still) {
    // factors past a hundred times the load that first yields a part are not looked for (it yields long before)
    const most = Math.max(10, BUCKLE_PAST_YIELD * (sfN[iF] > 0 && Number.isFinite(sfN[iF]) ? sfN[iF] : 1e6));
    const bk = tetBuckling(target!, loadedE(), inp.buckling.modes, most, posE, progress, 0.76, inp.prestress ? 0.12 : 0.17, eigWarnings);
    buckling = bk.buckling;
    if (bk.buckling.factors.length) shown = bk.surface;
  } else if (inp.buckling) {
    buckling = { factors: [], peaks: [], reversed: null, iterations: 0, converged: true, ms: 0 };
    eigWarnings.push("Nothing buckles: the parts have no loads.");
  }
  if (inp.prestress && unloaded && !still) {
    const loaded = tetModes(target!, rho!, massOf!, inp.modes!, posE, progress, 0.88, 0.05, eigWarnings, { u: loadedE(), start: unloaded.shapes, was: unloaded.modal });
    modal = loaded.modal;
    dampTetModes(modal, loaded.shapes, inp.damping, JE, pieces, inp.materials);
    shown = loaded.surface;
  }
  if (ej) {
    const ne = ej.models.reduce((t, m) => t + m.info.elements, 0);
    if (modal) modal.elements = ne;
    if (buckling) buckling.elements = ne;
  }
  // ---------- the bands: looks round the deciding peak and the probes, every part there in them ----------
  progress("Checking the peak's accuracy", 0.95);
  const tBands = now();
  const bc: number[] = [];
  for (const s of supportSel) for (const n of s.held.keys()) bc.push(n);
  for (const n of loadNodes) bc.push(n);
  const bcAt = new Float64Array(3 * bc.length);
  bc.forEach((n, i) => bcAt.set(pos(n), 3 * i));
  // (touching: each look touches where the study does, the pairs it held stuck all over glued, and the pairs glued
  // in the study glued, so "all" does not take them)
  const lookTouching: JLook["touching"] = touchOn
    ? {
        spec: {
          pairs: [...touchSpec!.pairs.filter((p) => p.mu === "glued"), ...touch.pairs.map((p, k) => ({ a: p.a, b: p.b, mu: touch.held.has(k) ? ("glued" as const) : p.mu, lift: p.lift }))],
          ...(touchSpec!.all ? { all: touchSpec!.all } : {}),
        },
        adjust: TOUCH_DRAWN * diag,
      }
    : null;
  // (each look's bolts shrunk as the study's: where along them is by their places, the same on any mesh of them)
  const lookBolts: JLook["bolts"] = bolts.filter((bt) => bt.delta !== 0).map((bt) => ({ i: bt.piece, c: bt.c, axis: bt.axis, span: shrinkSpan(bt), delta: bt.delta }));
  const look: JLook = { core, pieces, us, diag, bcAt, tol, supports: subSupports, loads: subLoads, accel, all: inp.parts, touching: lookTouching, bolts: lookBolts, warm: warmed, sharp: pieces.map((p) => SharpEdges.of(p.part)) };
  const spot = nearBC[iF] ? iFA : iF;
  // (mixed: a look round where the walls rest on the solids would miss what they put on them there)
  const nearRest = (p: V3, hp: number) => {
    if (!rests) return false;
    for (let i = 0; i < rests.length; i += 3) if (Math.hypot(rests[i] - p[0], rests[i + 1] - p[1], rests[i + 2] - p[2]) <= (LOOK_REACH + 2) * hp) return true;
    return false;
  };
  const atRest = spot >= 0 && nearRest(pos(spot), pieceOf(spot).h);
  // (shaking's stresses are each node's own peak, not a field of the loads a finer look could solve again)
  const allowOf = (n: number) => pieceOf(n).allow * strengthOf(n);
  const peak =
    spot >= 0 && inp.band !== false && !atRest && !still && !vib
      ? deciding(
          spot,
          vm,
          allowOf,
          (least) =>
            pieces
              .flatMap((p, i) => {
                const on = surfaceNodes(p.F, p.m.info.faces, p.m.info.nodes);
                return look.sharp[i]
                  .notches(p.X, on, (n) => vm[p.node0 + n] / strengthOf(p.node0 + n), (n) => !!nearBC[p.node0 + n] || nearRest(pos(p.node0 + n), p.h), p.h, least * p.allow, pos(spot))
                  .map((c) => ({ ...c, n: p.node0 + c.n }));
              })
              .sort((a, b) => b.may / pieceOf(b.n).allow - a.may / pieceOf(a.n).allow),
          (n, enough) => settleJoined(look, pos(n), [vm[n]], false, pieceOf(n).h, null, enough),
        )
      : null;
  if (peak && peak.n !== spot) [iS, iF, iA, iFA] = moveTo(peak.n, spot, [iS, iF, iA, iFA], peak.last[0], vm, allowOf);
  probes?.forEach((pr, k) => {
    if (!pr || inp.band === false || still || vib || nearRest(probeAt[k], pieces[probeOwner[k]].h)) return;
    const s = settleJoined(look, probeAt[k], pr.stress, true, pieces[probeOwner[k]].h);
    if (s) probes[k] = { stress: s.last, disp: pr.disp, band: s.band };
  });
  const refined = (n: number) => (!peak || n !== peak.n ? null : { value: peak.band.singular ? vm[n] : peak.last[0], at: peak.at, band: peak.band });
  const stressAt = (n: number): Located => refined(n) ?? { value: vm[n], at: pos(n) };
  const safetyOf = (n: number) => {
    const r = refined(n);
    return r ? { ...safetyAt(n), value: Math.min((pieceOf(n).allow * strengthOf(n)) / r.value, 1e6), at: r.at, band: r.band } : safetyAt(n);
  };
  if (peak && !peak.band.singular) ranges.stress[1] = Math.max(ranges.stress[1], peak.last[0]);
  // the movements' band: the energy error's share over all the parts
  let dispBand: Band | undefined;
  if (inp.band !== false && !still && !vib) {
    let error = 0,
      energy = 0;
    for (let i = 0; i < pieces.length && energy >= 0; i++) {
      const e = pieces[i].m.energyError(us[i]);
      if (!e) energy = -1;
      else [error, energy] = [error + e.error, energy + e.energy];
    }
    if (energy > 0) dispBand = { rel: Math.max(DISP_FLOOR, DISP_SAFETY * (error / energy)), rounds: [dMax] };
  }
  const msBands = now() - tBands;
  // the fields inside, each sample from the part it is in, or the one it is least outside of
  const { owner, ...inside } = insideOver(post, pieces, probeAt.length, nGrid);
  const interior: ResultVolume = { origin: grid.origin, step: grid.step, n: grid.n, ...inside, ...(warmed ? { temp: warmInsideOver(pieces, warmed, owner, grid, inside) } : {}) };
  const warnings: string[] = [...(warmth?.heat?.warnings ?? []), ...eigWarnings];
  shown.forEach((sh, k) => {
    if (sh.length) parts[k].modes = sh;
  });
  if (stats.residual > tol * 10) warnings.push(`The solve stopped at a residual of ${stats.residual.toExponential(1)}, short of the ${tol.toExponential(0)} asked for: the answers are rough.`);
  if (atRest)
    warnings.push(
      restBy === "members"
        ? `The lowest safety factor in ${pieceOf(spot).part.name} is next to where a frame member rests on it: the member's section is joined to it as a piece that moves as one, so the stresses right there are rough.`
        : restBy === "both"
          ? `The lowest safety factor in ${pieceOf(spot).part.name} is next to where a wall or a frame member rests on it: each is joined to it as a piece that moves as one, so the stresses right there are rough.`
          : `The lowest safety factor in ${pieceOf(spot).part.name} is next to where a wall rests on it: the wall's edge is joined to it as a strip that moves as one, so the stresses right there are rough.`,
    );
  const missed = pieces.reduce((s, p) => s + p.m.info.missedCorners, 0);
  if (missed > 0) warnings.push(`${missed} of the parts' corners could not be kept sharp in the mesh without flattening an element; stresses right at them are rough.`);
  warnings.push(...boltWarnings);
  if (touch) warnings.push(...touch.warnings);
  if (touchOn && !touchSettled) warnings.push(`Where the parts touch (what presses, parts and slides) had not quite settled after ${TOUCH_ROUNDS} rounds; the stress next to the contacts may be a little off.`);
  if (turned > LARGE_TURN) warnings.push(turnWarning(turned, unturned!));
  // what each contact carries (as the voxels' contact layer says it), the highest pressures of those pressed only
  // round their peaks (a ball on a flat, a pin's end) from finer looks round them (the highest few)
  const touching = touch ? touchResults(j, touch, u, b, held, pos, F, nf, touchRounds, touchSettled) : undefined;
  let msPress = 0;
  if (touch && touching && inp.band !== false) {
    const tPress = now();
    const order = touching.filter((t) => t.peak.value > 0 && !t.held).sort((x, y) => y.peak.value - x.peak.value);
    const read = j.contactRead(u, b, touch.nodes.n);
    const states = j.contactStates(touch.nodes.n);
    for (const t of order.slice(0, PRESS_LOOKS)) {
      const at = t.peak.at;
      const hp = Math.min(...pieces.filter((p) => p.part.name === t.a || p.part.name === t.b).map((p) => p.h));
      // (a pair pressed only round its peak: one pressed wider, as a flat face on another, its peak at an edge the
      // faces press flat on, has no pressure there the looks could settle on, and its peak stays the study's)
      const { zone } = pairPress(touch, read, states, held, pairIndex(touch, t.a, t.b), pos);
      if (!zoneWithin(zone, at, 0.8 * LOOK_REACH * hp)) continue;
      const s = settleJoined(look, at, [t.peak.value], false, hp, { a: t.a, b: t.b, force: t.force, zone });
      if (!s) continue;
      t.peak = { value: s.band.singular ? t.peak.value : s.last[0], at: s.band.singular ? at : s.at, band: s.band };
      // and the patch it presses over, from the same looks
      const areas = s.vals.map((v) => v[1]);
      if (!s.band.singular && areas.every((a) => a > 0)) t.patch = { area: areas[areas.length - 1], band: { rel: bandOf(areas), rounds: areas } };
    }
    msPress = now() - tPress;
  }
  // what each tightened bolt was tightened to and carries under the loads
  const boltResults: BoltResult[] | undefined = bolts.length
    ? bolts.map((bt) => {
        const force = bt.delta === 0 ? 0 : boltTension(pieces, bt, u);
        return {
          part: bt.label,
          size: bt.size,
          ...(bt.grade ? { grade: bt.grade } : {}),
          preload: bt.delta === 0 ? 0 : bt.target,
          why: bt.why,
          force,
          area: bt.area,
          stress: force / bt.area,
          proof: bt.proof,
          grip: bt.eng - bt.seat,
          into: pieces[bt.into].part.name,
          soft: bt.soft,
          clamps: [...new Set(bt.clamps.filter((c) => c !== bt.into).map((c) => pieces[c].part.name))],
          ...(stiffnessOf.has(bt) ? { stiffness: stiffnessOf.get(bt)! } : {}),
        };
      })
    : undefined;
  const tEnd = now();
  progress("Done", 1);
  const safetyNearBC = !!nearBC[iF];
  const sum = (f: (p: Piece) => number) => pieces.reduce((s, p) => s + f(p), 0);
  if (warmth) warmRanges(ranges, warmth, tSurf);
  return {
    label: inp.label,
    ...(probes ? { probes } : {}),
    interior,
    mesh: {
      h: h / LATTICE_PER_SIZE,
      cell: [h, h, h],
      grid: [0, 0, 0],
      elements: sum((p) => p.m.info.elements),
      nodes: nn,
      dofs: countFree(held) - glue.tied,
      levels: glue.levels || 1,
      partial: 0,
      tets: {
        order: 2,
        size: h,
        smallest: Math.min(...pieces.map((p) => p.m.info.smallest)),
        sharpCorners: sum((p) => p.m.info.sharpCorners),
        missedCorners: missed,
        edgeNodes: sum((p) => p.m.info.edgeNodes),
      },
    },
    solve: {
      iterations: stats.iterations + boltIterations,
      residual: stats.residual,
      converged: stats.converged,
      history: stats.history,
      ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tEnd - tSolve, total: tEnd - t0, ...(inp.band !== false ? { bands: msBands + msPress } : {}) },
      core: true,
      ...(j.threads > 1 ? { threads: j.threads } : {}),
    },
    maxDisp: { value: dMax, at: pos(iD), ...(dispBand ? { band: dispBand } : {}) },
    maxStress: { ...stressAt(iS), nearBoundary: !!nearBC[iS], away: iA >= 0 ? stressAt(iA) : null },
    maxStrain: { value: strainPeak, at: pos(iE) },
    minSafety: { ...safetyOf(iF), nearBoundary: safetyNearBC, away: safetyNearBC && iFA >= 0 ? safetyOf(iFA) : null },
    layer: null,
    hotSpots: spots.map((n) => ({ at: pos(n), stress: vm[n], safety: sfN[n] })),
    applied,
    reaction,
    equilibrium,
    mass,
    volume: sum((p) => p.m.info.volume),
    loads: loadInfo,
    supports: supportInfo,
    gravity,
    parts,
    ranges,
    warnings,
    // (the pairs that touch as contacts are not glued)
    glued: j.pairs.filter((pr) => !touch?.touches(pr.to, pr.from)).map((pr) => ({ parts: [pieces[pr.to].part.name, pieces[pr.from].part.name] as [string, string], area: pr.area })),
    ...(touching ? { touching } : {}),
    ...(boltResults ? { bolts: boltResults } : {}),
    ...(modal ? { modal } : {}),
    ...(vib ? { vibration: vibrationOf(vib, vibCycles) } : {}),
    ...(buckling ? { buckling } : {}),
    ...(warmth ? warmResult(warmth, inp, pos(0)) : {}),
    materials: inp.materials.map((mm, i) => {
      const a = shakeAllow?.[i] ?? allowableStress(mm, inp.cycles);
      return { name: mm.name, E: mm.E, yield: mm.yield, allowable: a.value, basis: a.basis, layerFactor: mm.layerFactor, assumed: !!mm.assumed };
    }),
  };
}

// ---------- tightened bolts ----------

/** rounds for tightening the bolts before the loads (each scales the shrinks to the tensions wanted) */
const BOLT_ROUNDS = 12;
/** a bolt carries the tension it is tightened to within this share */
const BOLT_MATCH = 2e-3;
/**
 * the accuracy of the solves tightening them where only they load the parts (their tensions are read off them, and the
 * answer is theirs solved on); with loads after, a contact round's (TOUCH_ROUGH), which reads a tension within a few
 * hundred-thousandths of this one's (VDI 2230's M10 joint) in a dozen fewer steps
 */
const BOLT_TOL = 1e-5;

/** The sum of the loads' sizes, node by node (3 numbers a node). */
function magnitude(v: Float64Array): number {
  let m = 0;
  for (let i = 0; i < v.length; i += 3) m += Math.hypot(v[i], v[i + 1], v[i + 2]);
  return m;
}

/** Where along a bolt its free length is shrunk (the middle half of it: where along it makes no difference to what it carries). */
const shrinkSpan = (bt: TetBolt): [number, number] => {
  const free = bt.eng - bt.seat;
  return [bt.seat + free / 4, bt.eng - free / 4];
};

/** Each bolt's free length shrunk by its delta, and what that puts on its nodes (TetModel.shrinkLoad) into bPre. */
function shrinkBolts(pieces: Piece[], bolts: TetBolt[], bPre: Float64Array) {
  bPre.fill(0);
  for (const bt of bolts) {
    const p = pieces[bt.piece];
    const [t0, t1] = shrinkSpan(bt);
    p.m.shrink(bt.c, bt.axis, t0, t1, bt.delta);
    if (bt.delta === 0) continue;
    const g = p.m.shrinkLoad();
    for (let i = 0; i < g.length; i++) bPre[3 * p.node0 + i] += g[i];
  }
}

/** A bolt's tension, N: the force along it across its shank half way along its free length, from the movements u. */
function boltTension(pieces: Piece[], bt: TetBolt, u: Float64Array): number {
  const p = pieces[bt.piece];
  const t = (bt.seat + bt.eng) / 2;
  const at: V3 = [bt.c[0] + t * bt.axis[0], bt.c[1] + t * bt.axis[1], bt.c[2] + t * bt.axis[2]];
  return dot(p.m.section(u.subarray(3 * p.node0, 3 * (p.node0 + p.m.info.nodes)), at, bt.axis).force, bt.axis);
}

/**
 * The study's touching with its tightened bolts': the parts each bolt clamps touch each other as contacts (with the
 * friction touching: "all" gives, μ 0.3 otherwise; a pair touching: names keeps what it says), so the loads can part
 * and slide them, as the voxels take them; and a bolt touches what its shank is glued to along its free length (a hole
 * drawn as wide as it) as a contact, free to part from it as it stretches.
 */
function boltTouching(inp: StructuralInput, pieces: Piece[], bolts: TetBolt[]): TouchingSpec | undefined {
  if (!bolts.length) return inp.touching;
  const have = new Set<string>();
  const named = (a: string, c: string) => inp.touching?.pairs.some((t) => (t.a === a && t.b === c) || (t.a === c && t.b === a));
  const pairs: TouchSpec[] = [];
  const add = (a: string, c: string) => {
    const key = a < c ? `${a}|${c}` : `${c}|${a}`;
    if (a === c || have.has(key) || named(a, c)) return;
    have.add(key);
    pairs.push({ a, b: c, mu: inp.touching?.all?.mu ?? 0.3, lift: inp.touching?.all?.lift ?? true, auto: true });
  };
  for (const bt of bolts) {
    for (const p of bt.clamps) for (const q of bt.clamps) add(pieces[p].part.name, pieces[q].part.name);
    for (const o of [...bt.rub, ...bt.under]) add(pieces[bt.piece].part.name, pieces[o].part.name);
  }
  return { ...(inp.touching ?? {}), pairs: [...(inp.touching?.pairs ?? []), ...pairs] };
}

// ---------- touching parts ----------
// The pairs touching: names (and with "all" every other pair that touches, but fasteners and nuts) touch as contacts
// on the parts' own meshes (crates/kerf-fe tet::joined, contacts): each node of the part that follows the other where
// they touch is tied to the other's face only while they press (stuck: every way; sliding: across the faces, its
// friction a load along them; apart: not at all), with the gap they are drawn with. The solve is repeated, each node
// switched by what the last one gave (Coulomb's friction as semi-smooth Newton methods take it), until that settles,
// as the voxels' contact layer is (touching.ts), then once more to the accuracy asked; what each pair carries is read
// from the nodes' forces, exactly what passes between the parts.

/** most solves to settle where touching parts press, part and slide (as the voxels take) */
const TOUCH_ROUNDS = 16;
/**
 * the accuracy of each round's solve (the last one's: the study's): the nodes switch the same at a thousandth as at
 * a ten-millionth, in a fifth fewer steps
 */
const TOUCH_ROUGH = 1e-3;
/** friction that moved less than this share of the most on any node in a round has settled */
const TOUCH_MOVED = 0.01;
/**
 * a gap within this share of the assembly's size is drawn touching (the rounding of faces drawn on each other): no
 * more, as it flattens what touches at a point (a millionth flattened a 10 mm ball pressed on a flat 0.02 mm across,
 * and the flat's rim pressed 10% too hard)
 */
const TOUCH_DRAWN = 1e-9;
/** the pairs (those pressed hardest) whose highest pressure finer looks check */
const PRESS_LOOKS = 3;
/** most looks more than LOOKS round a pair pressed only there (settleJoined) */
const PRESS_MORE = 2;

/** One solve of the study from x0 (null: from nothing), to accuracy tol, reporting under label from at over span. */
type TouchSolve = (x0: Float64Array | null, tol: number, label: string, at: number, span: number) => ReturnType<JoinedTets["solve"]>;

/** A contact as touching: asks for it: its parts by name, friction, whether they may part, and how it was found. */
interface TouchPairT {
  a: string;
  b: string;
  mu: number | "rough";
  lift: boolean;
  auto: boolean;
}

/**
 * A study's contacts: the pairs, the core's contact nodes and each one's pair, the stiffness that weighs a node's
 * slip against its force (the softest material's), the groups held where they touch (three contact nodes each, as
 * contactLoose gives them), what to say, and whether two parts (by their places) touch as a contact.
 */
interface TouchSet {
  pairs: TouchPairT[];
  nodes: ContactNodes;
  pair: Int32Array;
  stiff: number;
  loose: number[][];
  /** the pairs held stuck all over, and why (TouchResult.held) */
  held: Map<number, "apart" | "slides">;
  warnings: string[];
  touches: (p: number, q: number) => boolean;
}

/** The study's contacts made in the joined model (contacts, before it is held): touchLayer's pairs, over the parts' meshes. */
function touchSet(spec: TouchingSpec, pieces: Pick<Piece, "part" | "mat" | "node0">[], j: JoinedTets, adjust: number): TouchSet {
  const warnings: string[] = [];
  const np = pieces.length;
  const byName = new Map<string, number[]>();
  pieces.forEach((p, i) => {
    const l = byName.get(p.part.name);
    if (l) l.push(i);
    else byName.set(p.part.name, [i]);
  });
  const key = (p: number, q: number) => (p < q ? p * np + q : q * np + p);
  /** pair of parts → contact, or −1 for a pair kept glued */
  const pairOf = new Map<number, number>();
  const pairs: TouchPairT[] = [];
  for (const t of spec.pairs) {
    const ia = byName.get(t.a) ?? [];
    const ib = byName.get(t.b) ?? [];
    if (!ia.length || !ib.length) {
      warnings.push(`touching: ${ia.length ? t.b : t.a} has no geometry in this analysis, so touch(${t.a}, ${t.b}) does nothing.`);
      continue;
    }
    let k = -1;
    if (t.mu !== "glued") {
      k = pairs.length;
      pairs.push({ a: t.a, b: t.b, mu: t.mu, lift: t.lift, auto: !!t.auto });
    }
    for (const p of ia) for (const q of ib) if (p !== q && !pairOf.has(key(p, q))) pairOf.set(key(p, q), k);
  }
  // touching: "all" takes every other pair that touches, but leaves fasteners and nuts glued
  if (spec.all)
    for (const pr of j.pairs) {
      const [p, q] = pr.to < pr.from ? [pr.to, pr.from] : [pr.from, pr.to];
      if (p === q || pairOf.has(key(p, q))) continue;
      if (pieces[p].part.joining || pieces[q].part.joining) {
        pairOf.set(key(p, q), -1);
        continue;
      }
      pairOf.set(key(p, q), pairs.length);
      pairs.push({ a: pieces[p].part.name, b: pieces[q].part.name, mu: spec.all.mu, lift: spec.all.lift, auto: true });
    }
  const list: { a: number; b: number; mu: number; lift: boolean }[] = [];
  for (const [kk, k] of pairOf) {
    if (k < 0) continue;
    const pr = pairs[k];
    list.push({ a: Math.floor(kk / np), b: kk % np, mu: pr.mu === "rough" ? Infinity : pr.mu, lift: pr.lift });
  }
  const nodes: ContactNodes = list.length ? j.contacts(list, adjust) : { n: 0, node: new Int32Array(0), part: new Int32Array(0), normal: new Float64Array(0), d: new Float64Array(0), g0: new Float64Array(0) };
  const pair = new Int32Array(nodes.n);
  const has = new Uint8Array(pairs.length);
  const contactKeys = new Set<number>();
  let stiff = Infinity;
  for (let i = 0; i < nodes.n; i++) {
    const p = pieceAt(pieces, nodes.node[i]);
    const q = nodes.part[i];
    const kk = key(p, q);
    pair[i] = pairOf.get(kk) ?? -1;
    if (pair[i] >= 0) has[pair[i]] = 1;
    contactKeys.add(kk);
    stiff = Math.min(stiff, pieces[p].mat.E, pieces[q].mat.E);
  }
  pairs.forEach((pr, k) => {
    if (!has[k] && !pr.auto) warnings.push(`touching: ${pr.a} and ${pr.b} do not touch at this element size, so there is no contact between them to press, part or slide.`);
  });
  return { pairs, nodes, pair, stiff: Number.isFinite(stiff) ? stiff : 1, loose: [], held: new Map(), warnings, touches: (p, q) => contactKeys.has(key(p, q)) };
}

/** Whether a support holds contact node i (of T) across the faces (what it reads there is mostly the support's). */
const heldAcross = (held: Uint8Array, T: TouchSet, i: number) => {
  const v = T.nodes.node[i];
  for (let d = 0; d < 3; d++) if (held[3 * v + d] === 1 && Math.abs(T.nodes.normal[3 * i + d]) > 0.5) return true;
  return false;
};

/** The largest movement of any node (3 numbers a node). */
function largestMove3(u: Float64Array): number {
  let m = 0;
  for (let i = 0; i < u.length; i += 3) m = Math.max(m, Math.hypot(u[i], u[i + 1], u[i + 2]));
  return m;
}

/**
 * Where the parts touch, settled (the first solve made, roughly, with the contacts as drawn): each round reads what
 * every contact node does, switches it (contactUpdate: a gap closed past a thousandth of the widest (or a ten-thousandth of
 * the most movement, about what the rounds' solves are good to) presses it, a pull
 * past a hundredth of the most any node carries parts it), holds again whatever group the contacts now let go,
 * and solves again from where the last solve left off, till nothing switches and the friction has settled (or only a
 * few nodes at a contact's edge still creep, with the movement settled), then once more to the accuracy asked.
 */
function settleTouch(j: JoinedTets, T: TouchSet, held: Uint8Array, b: Float64Array, u0: Float64Array, stats0: ReturnType<JoinedTets["solve"]>["stats"], tol: number, solve: TouchSolve, progress: Progress, loadMag: number) {
  let u = u0;
  let stats = stats0;
  let iterations = stats.iterations;
  const rough = Math.max(tol, TOUCH_ROUGH);
  const n = T.nodes.n;
  let settled = false;
  let rounds = 1;
  let uLast = largestMove3(u);
  for (; rounds < TOUCH_ROUNDS; rounds++) {
    const read = j.contactRead(u, b, n);
    const um = largestMove3(u);
    // the pressure the contacts carry on the whole (their force over the area pressed, a node a support holds aside),
    // and the widest gap
    let force = 0,
      area = 0,
      gmax = 0;
    const states = j.contactStates(n);
    for (let i = 0; i < n; i++) {
      if (!(T.nodes.d[i] > 0) || heldAcross(held, T, i)) continue;
      const o = 8 * i;
      if (states[i] === 2) gmax = Math.max(gmax, read[o + 4]);
      else if (read[o] > 0) {
        force += read[o];
        area += T.nodes.d[i];
      }
    }
    // faces part only under a pull worth the name, a hundredth of that pressure (the solves are good to a thousandth),
    // and close past a thousandth of the widest gap: where two parts bend alike the faces carry next to nothing either
    // way, and flicking those nodes open and shut changes nothing but the count of rounds. (Not a hundredth of the
    // most any node carries: where a bolt clamps two plates the faces press hardest right at its hole, and the plates'
    // edges, lifting off under a pull a few hundredths of that, would be held shut.)
    const step = j.contactUpdate(read, 1e-3 * gmax + 1e-12, area > 0 ? (1e-2 * force) / area : 0, T.stiff);
    const loose = j.contactLoose(held);
    // a group held where it touches whose holding nodes carry more than contacts would (it comes right off, or slides
    // away): its pairs held stuck all over from now on, as the voxels hold such a pair (the answer says it is not what
    // would happen); one they do not (a part free to slide, but nothing pushes it along) stays pinned
    const fixed = holdPairs(j, T, read, n, loadMag);
    T.loose.push(...loose);
    // a few nodes still switching at a contact's edge while the most movement holds to a thousandth is settled
    // enough (as the voxels take it): where two parts bend alike (plates stacked) the faces press and part by next to
    // nothing, and how far they part creeps on by a row of nodes a round
    const creeping = rounds > 2 && step.changed <= Math.max(2, 0.05 * n) && Math.abs(um - uLast) <= 1e-3 * um && step.moved < TOUCH_MOVED && !loose.length && !fixed;
    uLast = um;
    if (!step.changed && step.moved < TOUCH_MOVED && !loose.length && !fixed) {
      settled = true;
      break;
    }
    if (step.changed || loose.length || fixed) j.hold(held);
    // the last few switches go into the final solve
    if (creeping) {
      settled = true;
      break;
    }
    progress(`Solving where the parts touch (round ${rounds + 1})`, 0.15 + (0.75 * rounds) / TOUCH_ROUNDS);
    ({ u, stats } = solve(u, rough, `Solving where the parts touch (round ${rounds + 1})`, 0.15 + (0.75 * rounds) / TOUCH_ROUNDS, 0.75 / TOUCH_ROUNDS));
    iterations += stats.iterations;
    if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return { u, stats: { ...stats, iterations }, rounds: rounds + 1, settled: false };
  }
  ({ u, stats } = solve(u, tol, "Solving", 0.9, 0.05));
  return { u, stats: { ...stats, iterations: iterations + stats.iterations }, rounds, settled };
}

/**
 * Of the groups held where they touch (contactLoose), those whose pinned nodes carry more than contacts would
 * (past a thousandth of the loads: pulled off, or pushed along past their friction): their pairs held stuck all over
 * (contactFix), each said to be apart (most of it, or more apart than slid) or to slide. How many pairs so held.
 */
function holdPairs(j: JoinedTets, T: TouchSet, read: Float64Array, n: number, loadMag: number): number {
  const fix = new Set<number>();
  for (const g of T.loose) {
    let extra = 0;
    for (const i of g) {
      const k = T.pair[i];
      if (k < 0 || T.held.has(k)) continue;
      const pr = T.pairs[k];
      const o = 8 * i;
      const ln = read[o];
      const lt = Math.hypot(read[o + 1], read[o + 2], read[o + 3]);
      const mu = pr.mu === "rough" ? Infinity : pr.mu;
      extra += Math.max(0, lt - mu * Math.max(0, ln)) + (pr.lift ? Math.max(0, -ln) : 0);
    }
    if (extra > 1e-3 * loadMag) for (const i of g) if (T.pair[i] >= 0 && !T.held.has(T.pair[i])) fix.add(T.pair[i]);
  }
  if (!fix.size) return 0;
  const states = j.contactStates(n);
  const list: number[] = [];
  const open = new Map<number, number>(),
    all = new Map<number, number>(),
    gap = new Map<number, number>(),
    slip = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const k = T.pair[i];
    if (!fix.has(k)) continue;
    list.push(i);
    const d = T.nodes.d[i];
    all.set(k, (all.get(k) ?? 0) + d);
    if (states[i] === 2) {
      open.set(k, (open.get(k) ?? 0) + d);
      gap.set(k, Math.max(gap.get(k) ?? 0, read[8 * i + 4]));
    } else if (states[i] === 1) slip.set(k, Math.max(slip.get(k) ?? 0, Math.hypot(read[8 * i + 5], read[8 * i + 6], read[8 * i + 7])));
  }
  for (const k of fix) T.held.set(k, (open.get(k) ?? 0) > 0.5 * (all.get(k) ?? 0) || (gap.get(k) ?? 0) >= (slip.get(k) ?? 0) ? "apart" : "slides");
  j.contactFix(list);
  return fix.size;
}

/**
 * What each contact carries, from the final solve (as touchResults gives it for the voxels): the area of the faces
 * the contact nodes stand for and the shares of it pressed, apart and sliding, the force pressing the faces together
 * and passing along them, the highest pressure (over a face: facePeaks; a node's where no face is all contact nodes)
 * and where, the widest gap and the longest slide. A group held where it
 * touches (it comes right apart, or slides away) is said to be held only where the nodes holding it carry more than
 * contacts would (a frictionless part pressed straight down is held from sliding, but nothing pushes it along).
 */
function touchResults(j: JoinedTets, T: TouchSet, u: Float64Array, b: Float64Array, held: Uint8Array, pos: (n: number) => V3, F: Uint32Array, nf: number, rounds: number, settled: boolean): TouchResult[] | undefined {
  if (!T.pairs.length) return undefined;
  const n = T.nodes.n;
  const read = n ? j.contactRead(u, b, n) : new Float64Array(0);
  const states = n ? j.contactStates(n) : new Uint8Array(0);
  const res = T.pairs.map((pr) => ({ pr, area: 0, pressed: 0, open: 0, sliding: 0, force: 0, tang: [0, 0, 0] as V3, peak: 0, peakAt: [0, 0, 0] as V3, gap: 0, slip: 0, cells: 0 }));
  for (let i = 0; i < n; i++) {
    const k = T.pair[i];
    if (k < 0) continue;
    const r = res[k];
    const d = T.nodes.d[i];
    const o = 8 * i;
    r.cells++;
    r.area += d;
    // (a node a support holds across the faces: what it reads is mostly the support's)
    if (heldAcross(held, T, i)) {
      if (states[i] === 2) r.open += d;
      else r.pressed += d;
      if (states[i] === 1) r.sliding += d;
      continue;
    }
    r.force += read[o];
    for (let c = 0; c < 3; c++) r.tang[c] += read[o + 1 + c];
    if (states[i] === 2) {
      r.open += d;
      r.gap = Math.max(r.gap, read[o + 4]);
      continue;
    }
    const p = d > 0 ? read[o] / d : 0;
    if (p > 0) {
      r.pressed += d;
      if (p > r.peak) {
        r.peak = p;
        r.peakAt = pos(T.nodes.node[i]);
      }
    }
    if (states[i] === 1) {
      r.sliding += d;
      r.slip = Math.max(r.slip, Math.hypot(read[o + 5], read[o + 6], read[o + 7]));
    }
  }
  // (the highest pressure a face's average, where a face is all contact nodes: facePeaks)
  const faces = n ? facePeaks(T, read, states, held, F, nf, pos, -1, null) : [];
  const all = res.map((r, k): TouchResult => {
    const kept = T.held.get(k);
    const share = (v: number) => (r.area > 0 ? v / r.area : 0);
    return {
      a: r.pr.a,
      b: r.pr.b,
      mu: r.pr.mu,
      lift: r.pr.lift,
      auto: r.pr.auto,
      area: r.area,
      pressed: share(r.pressed),
      open: share(r.open),
      sliding: share(r.sliding),
      force: Math.max(0, r.force),
      shear: Math.hypot(...r.tang),
      peak: faces[k] ?? { value: r.peak, at: r.peakAt },
      gap: Math.max(0, r.gap),
      slip: r.slip,
      cells: r.cells,
      rounds,
      settled,
      ...(kept ? { held: kept } : {}),
    };
  });
  // a pair found for "all" that has no contact nodes (drawn overlapping only) is not a contact
  const said = all.filter((t) => t.cells > 0 || !t.auto);
  return said.length ? said : undefined;
}

/** A face's share of the area each of its nodes stands for in the mortar basis (corners, then middles: crates/kerf-fe tet::joined). */
const FACE_SHARE = [2 / 15, 2 / 15, 2 / 15, 1 / 5, 1 / 5, 1 / 5];

/**
 * The pressure where pairs touch, a face at a time: per face of the finer part whose six nodes are all contact nodes
 * of one pair, what its nodes press with (their force over their share of the area: the mortar basis's pressure)
 * weighed by the share of the face each stands for, the pressure's average over the face. (Node by node it swings,
 * high on one, low on the next, between a face's corners and its middles: ±8% in a ball pressed on a flat; a face's
 * average does not.) Each pair's highest (pair `only` alone, −1: every pair; within r of c only, near null:
 * everywhere) and where (the face's middle), null where no face is all contact nodes pressed.
 */
function facePeaks(T: TouchSet, read: Float64Array, states: Uint8Array, held: Uint8Array, F: Uint32Array, nf: number, pos: (n: number) => V3, only: number, near: { c: V3; r: number } | null): ({ value: number; at: V3 } | null)[] {
  const n = T.nodes.n;
  const of = new Map<number, number>();
  for (let i = 0; i < n; i++) of.set(T.nodes.node[i], i);
  const best: ({ value: number; at: V3 } | null)[] = T.pairs.map(() => null);
  for (let f = 0; f < nf; f++) {
    if (!of.has(F[8 * f])) continue;
    let p = 0,
      k = -1;
    for (let e = 0; e < 6; e++) {
      const i = of.get(F[8 * f + e]);
      if (i === undefined || T.pair[i] < 0 || (k >= 0 && T.pair[i] !== k) || !(T.nodes.d[i] > 0) || heldAcross(held, T, i)) {
        k = -2;
        break;
      }
      k = T.pair[i];
      if (states[i] !== 2) p += (FACE_SHARE[e] * read[8 * i]) / T.nodes.d[i];
    }
    if (k < 0 || (only >= 0 && k !== only) || !(p > 0)) continue;
    const [a, b, c] = [pos(F[8 * f]), pos(F[8 * f + 1]), pos(F[8 * f + 2])];
    const at: V3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    if (near && dist(at, near.c) > near.r) continue;
    const bk = best[k];
    if (!bk || p > bk.value) best[k] = { value: p, at };
  }
  return best;
}

/** Which of T's pairs is the pair of parts named a and b (either way round), −1 for none. */
const pairIndex = (T: TouchSet, a: string, b: string) => T.pairs.findIndex((pr) => (pr.a === a && pr.b === b) || (pr.a === b && pr.b === a));

/**
 * What pair k carries across its faces (N, as touchResults sums it), where it presses (its pressed nodes' places, 3 a
 * node) and the way it presses (its nodes' normals out of the finer part, weighed by their forces; null: nothing
 * presses).
 */
function pairPress(T: TouchSet, read: Float64Array, states: Uint8Array, held: Uint8Array, k: number, pos: (n: number) => V3): { force: number; zone: number[]; way: V3 | null } {
  let force = 0;
  const zone: number[] = [];
  const w: V3 = [0, 0, 0];
  for (let i = 0; i < T.nodes.n; i++) {
    if (T.pair[i] !== k || heldAcross(held, T, i)) continue;
    const ln = read[8 * i];
    force += ln;
    if (states[i] === 2 || !(ln > 0)) continue;
    zone.push(...pos(T.nodes.node[i]));
    for (let d = 0; d < 3; d++) w[d] += ln * T.nodes.normal[3 * i + d];
  }
  const l = Math.hypot(...w);
  return { force: Math.max(0, force), zone, way: l > 0 ? [w[0] / l, w[1] / l, w[2] / l] : null };
}

/** the pressures, as shares of the peak, whose pressed areas patchArea extrapolates from */
const PATCH_LEVELS = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4];

/**
 * The area pair k's faces press over, mm², with its edge where the pressure rises from nothing: where smooth faces
 * press, the pressure rises as the square root of the distance in from the patch's edge, so the area pressed harder
 * than t falls short of the whole by a part that grows as t² (exactly so for a ball's round patch, very nearly for a
 * roller's strip); fitted over the areas pressed harder than a tenth to two fifths of peak and taken to t = 0. (Counted
 * node by node, the nodes just past the edge still press a little, as the faces there press as a whole: the area they
 * stand for reads the patch about a node's spacing too wide.) Never more than every pressed node's area.
 */
function patchArea(T: TouchSet, read: Float64Array, states: Uint8Array, held: Uint8Array, k: number, peak: number): number {
  const p: number[] = [];
  const d: number[] = [];
  let all = 0;
  for (let i = 0; i < T.nodes.n; i++) {
    if (T.pair[i] !== k || heldAcross(held, T, i) || states[i] === 2 || !(T.nodes.d[i] > 0) || !(read[8 * i] > 0)) continue;
    p.push(read[8 * i] / T.nodes.d[i]);
    d.push(T.nodes.d[i]);
    all += T.nodes.d[i];
  }
  // least squares of the area pressed harder than t against t²
  const xs = PATCH_LEVELS.map((s) => (s * peak) ** 2);
  const ys = PATCH_LEVELS.map((s) => {
    let a = 0;
    for (let i = 0; i < p.length; i++) if (p[i] > s * peak) a += d[i];
    return a;
  });
  const n = xs.length;
  const mx = xs.reduce((a, x) => a + x, 0) / n,
    my = ys.reduce((a, y) => a + y, 0) / n;
  let sxy = 0,
    sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  const a0 = sxx > 0 ? my - (sxy / sxx) * mx : all;
  return Math.min(all, Math.max(ys[0], a0));
}

/** Whether every place in zone (3 numbers a place; some) is within r of c. */
function zoneWithin(zone: number[], c: V3, r: number): boolean {
  if (!zone.length) return false;
  for (let i = 0; i < zone.length; i += 3) if (Math.hypot(zone[i] - c[0], zone[i + 1] - c[1], zone[i + 2] - c[2]) > r) return false;
  return true;
}

/** How near the force a look presses with comes to the study's (a share of it) */
const PRESS_MATCH = 0.01;
/** most secant steps to it */
const PRESS_STEPS = 4;

/**
 * A look round where pair k presses, all of it within the look, pressed with the force Ft the study's pair carries.
 * The look's cut faces are held where its parents' movements put them, and where the parents' contact is coarser than
 * the contact itself those movements take the parts closer than they come (a ball on a flat: 1.5 times the force, as
 * a coarse tie gives way where the faces meet); so the cut faces of one of the pair's parts are moved together along
 * the way it presses (shift: per unknown, how far a unit move takes it; null: no part may move so) till the pair carries
 * Ft: the movement a shift makes with the contacts as they are (linear: one solve), then secant steps, each settled
 * again (settleTouch), to a hundredth. The settled solve so pressed (r0's as it was where it already carries Ft),
 * or null.
 */
function pressedWith(
  j: JoinedTets,
  T: TouchSet,
  k: number,
  held: Uint8Array,
  b: Float64Array,
  r0: ReturnType<JoinedTets["solve"]>,
  Ft: number,
  tol: number,
  solve: TouchSolve,
  loadMag: number,
  pos: (n: number) => V3,
  shiftFor: (way: V3) => Float64Array | null,
): ReturnType<JoinedTets["solve"]> | null {
  const n = T.nodes.n;
  const force = (u: Float64Array) => pairPress(T, j.contactRead(u, b, n), j.contactStates(n), held, k, pos);
  const p0 = force(r0.u);
  if (!p0.way || !(Ft > 0)) return null;
  if (Math.abs(p0.force - Ft) <= PRESS_MATCH * Ft) return r0;
  const shift = shiftFor(p0.way);
  if (!shift) return null;
  const rough = Math.max(tol, TOUCH_ROUGH);
  const ok = (r: { stats: { residual: number } }) => r.stats.residual <= UNRELIABLE_RESIDUAL;
  // what a shift does with the contacts as they are (each tie's gap cancels in the difference)
  const eps = 0.1 * largestMove3(r0.u) || 1e-6;
  const re = solve(
    r0.u.map((v, i) => v + eps * shift[i]),
    rough,
    "",
    0,
    0,
  );
  if (!ok(re)) return null;
  const du = re.u.map((v, i) => (v - r0.u[i]) / eps);
  const lin = (force(re.u).force - p0.force) / eps;
  if (!(Math.abs(lin) > 0)) return null;
  let [s0, f0] = [0, p0.force];
  let s = (Ft - f0) / lin;
  let r = r0;
  let at = 0;
  let f = p0.force;
  for (let step = 0; step < PRESS_STEPS && Number.isFinite(s); step++) {
    const x = r.u.map((v, i) => v + (s - at) * du[i]);
    const r1 = solve(x, rough, "", 0, 0);
    if (!ok(r1)) return null;
    const settled = settleTouch(j, T, held, b, r1.u, r1.stats, tol, solve, () => {}, loadMag);
    if (!ok(settled)) return null;
    r = settled;
    at = s;
    f = force(r.u).force;
    if (Math.abs(f - Ft) <= PRESS_MATCH * Ft) break;
    // (a secant the other way from the linear one: the contacts switched past what a step can follow)
    const slope = (f - f0) / (s - s0);
    if (!(slope * lin > 0)) break;
    [s0, f0] = [s, f];
    s += (Ft - f) / slope;
  }
  // (still off by more than a few hundredths: not pressed as the study is)
  return Math.abs(f - Ft) <= 5 * PRESS_MATCH * Ft ? r : null;
}

/** Which of the parts (by where their nodes start) node n is in. */
function pieceAt(pieces: { node0: number }[], n: number): number {
  let a = 0,
    b = pieces.length - 1;
  while (a < b) {
    const m = (a + b + 1) >> 1;
    if (pieces[m].node0 <= n) a = m;
    else b = m - 1;
  }
  return a;
}

/** All the parts' nodes in turn, and their boundary faces (8 numbers a face: its six nodes over all the parts', then its part's face and input triangle as they were). */
export function overMesh(o: Over, nn: number, nf: number): { X: Float64Array; F: Uint32Array } {
  const X = new Float64Array(3 * nn);
  const F = new Uint32Array(8 * nf);
  for (const q of o.parts) {
    X.set(q.X, 3 * q.node0);
    for (let k = 0; k < q.nf; k++) {
      const a = 8 * (q.face0 + k);
      for (let i = 0; i < 6; i++) F[a + i] = q.F[8 * k + i] + q.node0;
      F[a + 6] = q.F[8 * k + 6];
      F[a + 7] = q.F[8 * k + 7];
    }
  }
  return { X, F };
}

/**
 * A region over an assembly's parts, as the voxels take it: face() over the parts it names (or the frame's members),
 * reaching as far out as all of them; extreme() over all the parts; faces named by their triangles on the first part
 * named; zones on any part. Each part's outside picked as one part's is (selectRegion), in the numbering over all.
 */
export function selectOver(o: Over, r: RegionSpec): Sel {
  let on = o.parts;
  let P: ArrayLike<number> = [];
  if (r.t === "face" || r.t === "tris") {
    const byName = o.all.filter((p) => p.name === r.part);
    const named = byName.length ? byName : o.all.filter((p) => p.group && p.group !== p.name && p.group === r.part);
    if (!named.length) throw new FeaError(`${r.t === "face" ? `face(${r.part}, …)` : describeRegion(r)}: "${r.part}" is not one of the analysed parts (${o.all.map((p) => p.name).join(", ")}).`);
    const set = new Set(r.t === "tris" ? named.slice(0, 1) : named);
    on = on.filter((q) => set.has(q.part));
    if (r.t === "face") P = positionsOf(named);
  } else if (r.t === "extreme") P = positionsOf(o.all);
  const sel: Sel = { faces: [], held: new Map(), nodes: [], w: [], av: [], area: 0 };
  for (const q of on) {
    const s = selectRegion({ part: q.part, P, h: q.h, pad: 0.25 * q.h + 1e-6 * o.diag, X: q.X, F: q.F, nf: q.nf, ...q.g, skip: q.skip ?? undefined }, r);
    for (const k of s.faces) sel.faces.push(q.face0 + k);
    for (const [n, a] of s.held) sel.held.set(q.node0 + n, a);
    s.nodes.forEach((n, i) => {
      sel.nodes.push(q.node0 + n);
      sel.w.push(s.w[i]);
      sel.av.push(s.av[3 * i], s.av[3 * i + 1], s.av[3 * i + 2]);
    });
    sel.area += s.area;
  }
  return sel;
}

/** The surface points of the parts, in one array. */
function positionsOf(parts: StructuralInput["parts"]): Float64Array {
  const out = new Float64Array(parts.reduce((s, p) => s + p.mesh.positions.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p.mesh.positions, o);
    o += p.mesh.positions.length;
  }
  return out;
}

/** The points (3 numbers each) within the box of the nodes X widened by r each way, by their numbers. */
function pointsNear(pts: Float64Array, X: Float64Array, r: number): Uint32Array {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < X.length; i += 3)
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], X[i + a] - r);
      hi[a] = Math.max(hi[a], X[i + a] + r);
    }
  const out: number[] = [];
  for (let q = 0; q < pts.length / 3; q++) {
    const x = pts[3 * q],
      y = pts[3 * q + 1],
      z = pts[3 * q + 2];
    if (x >= lo[0] && x <= hi[0] && y >= lo[1] && y <= hi[1] && z >= lo[2] && z <= hi[2]) out.push(q);
  }
  return Uint32Array.from(out);
}

/** The fields inside an assembly at the grid's nGrid points: each from the part the point is in, or of those near it, the one it is least outside of (insideFields per part). */
function insideOver(post: { nv: number; gi: Uint32Array; after: { samples: Float64Array } }[], pieces: Piece[], nProbes: number, nGrid: number) {
  const disp = new Float32Array(3 * nGrid);
  const stress = new Float32Array(nGrid);
  const strain = new Float32Array(nGrid);
  const util = new Float32Array(nGrid);
  const flag = new Float64Array(nGrid).fill(Infinity);
  const owner = new Int32Array(nGrid).fill(-1);
  post.forEach(({ nv, gi, after }, i) => {
    const p = pieces[i];
    const s = after.samples;
    const at = 10 * (nv + nProbes);
    for (let k = 0; k < gi.length; k++) {
      const o = at + 10 * k;
      const g = gi[k];
      if (!(s[o] > 0) || s[o] >= flag[g]) continue;
      flag[g] = s[o];
      owner[g] = i;
      for (let c = 0; c < 3; c++) disp[3 * g + c] = s[o + 1 + c];
      const v = vonMises(s, o + 4);
      stress[g] = v;
      strain[g] = strainOf(s, o + 4, p.hooke);
      util[g] = p.allow > 0 ? v / p.allow : 0;
    }
  });
  return { disp, stress, strain, util, owner };
}

/** What the looks round a peak of an assembly need of the study (as Look, part by part). */
interface JLook {
  core: FeCore;
  pieces: Piece[];
  us: Float64Array[];
  diag: number;
  bcAt: Float64Array;
  tol: number;
  supports: SubSupport[];
  loads: SubLoad[];
  /** the acceleration the parts are under, in g, or none */
  accel: V3 | null;
  all: StructuralInput["parts"];
  /** the study's touching pairs (those it held stuck all over, glued), each look's contacts as the study's; none: glued */
  touching: { spec: TouchingSpec; adjust: number } | null;
  /** the tightened bolts: each one's part (its place among the pieces) and its shrink (TetModel.shrink), as the study's */
  bolts: { i: number; c: V3; axis: V3; span: [number, number]; delta: number }[];
  /** each part as warmed (thermal stress), or none */
  warm?: Warmed[] | null;
  /** each part's sharp inside edges and rounds */
  sharp: SharpEdges[];
}

/** A part's region in a look (or the whole part in the study): which of the study's parts it is of, its model and its movements. */
interface LookPart {
  i: number;
  m: TetModel;
  u: Float64Array;
}

/**
 * settle, in an assembly: each look takes in every part round the peak (h: the lattice spacing of the part the peak or
 * probe is in), touching ones in contact as in the study. press: the peak is the contact pressure of a pair that
 * presses only round here (all of where it presses within four fifths of the first look's reach: a ball on a flat, a
 * pin's end), each look pressed with the study's force (lookJoined) and reaching over all of where the last one
 * pressed, up to PRESS_MORE looks more; its rounds from the first look on (the study's elements are coarser than where
 * the faces press: what they read says nothing of the pressure there).
 */
function settleJoined(L: JLook, at: V3, first: number[], probe: boolean, h: number, press: Press | null = null, enough?: Enough): (Settled & { vals: number[][] }) | null {
  const vals = press ? [] : [first];
  const of = (v: number[]) => (probe ? vonMises(v, 0) : v[0]);
  let c = at;
  let parents: LookPart[] = L.pieces.map((p, i) => ({ i, m: p.m, u: L.us[i] }));
  const own: TetModel[] = [];
  /** a stress peak that grows at every look, on a sharp inside corner of the part it is in */
  let corner = false;
  const stress = !probe && !press;
  /** the part the peak was last in */
  let inPart = L.pieces.findIndex((p) => p.h === h);
  const near = probe ? null : new NearSet(L.bcAt, c, (LOOK_REACH + 2) * h, 2 * h);
  try {
    for (let k = 1; k <= (stress ? LOOKS_MOST : LOOKS + (press ? PRESS_MORE : 0)); k++) {
      if (stress && k > 2 && inPart >= 0 && L.pieces[inPart].h / 2 ** k < L.sharp[inPart].tightest(c).finest) break;
      let R = (LOOK_REACH * h) / 2 ** (k - 1);
      if (press) for (let i = 0; i < press.zone.length; i += 3) R = Math.max(R, (1.25 * Math.hypot(press.zone[i] - c[0], press.zone[i + 1] - c[1], press.zone[i + 2] - c[2])) / 0.99);
      const r = lookJoined(L, parents, c, R, 2 ** k, h, probe ? at : null, near, press);
      if (!r) break;
      for (const q of r.parts) own.push(q.m);
      vals.push(r.value);
      if (!probe) c = r.at;
      if (r.i !== undefined) inPart = r.i;
      parents = r.parts;
      const n = vals.length;
      const rounds = vals.map(of);
      if (stress && inPart >= 0) {
        const hs = L.pieces[inPart].h / 2 ** k;
        corner = onCorner(rounds, L.sharp[inPart], c, hs) || (singular(rounds) && atSeam(r.parts, c, hs));
        if (enough?.(r.value[0], hs)) return null;
      } else corner = !probe && singular(rounds);
      if (n >= 3 && (Math.abs(rounds[n - 1] - rounds[n - 2]) < SETTLED * Math.abs(rounds[n - 1]) || corner)) break;
    }
  } finally {
    for (const mm of own) mm.drop();
  }
  if (vals.length < 2) return null;
  const last = vals[vals.length - 1];
  const rounds = vals.map(of);
  const stresses = probe ? { stresses: vals } : {};
  if (corner) return { last, at: c, band: { rel: Infinity, rounds, singular: true }, vals };
  const more = stress && inPart >= 0 ? unseen(L.sharp[inPart], c, L.pieces[inPart].h) : 0;
  return { last, at: c, band: { rel: bandOf(rounds) + more, rounds, ...stresses }, vals };
}

/**
 * Whether two parts meet within a couple of elements (hs) of p in a look: where they are glued, the edge of one on the
 * other is as sharp an inside corner as one in a single part.
 */
function atSeam(parts: LookPart[], p: V3, hs: number): boolean {
  let n = 0;
  for (const q of parts) {
    const X = q.m.nodes();
    for (let i = 0; i < X.length; i += 3)
      if (Math.hypot(X[i] - p[0], X[i + 1] - p[1], X[i + 2] - p[2]) <= SHARP_NEAR * hs) {
        n++;
        break;
      }
  }
  return n > 1;
}

/**
 * A pair of touching parts whose contact pressure a look reads (by the parts' names, either way round), the force the
 * pair carries in the study, and where it presses (its pressed nodes' places, 3 numbers a node: the study's, and
 * each look's for the next).
 */
interface Press {
  a: string;
  b: string;
  force: number;
  zone: number[];
}

/**
 * One look in an assembly (lookAt, part by part): each part's region within reach R of c meshed alone with its own
 * lattice spacing over `scale`, those regions glued where they touch (in contact where the study's are, settled as the
 * study's are: settleTouch), their cut faces held where the parents' movements put them, and solved as one; the value
 * at the probe from the part it is in, the peak over all of them, or (press) the highest pressure where that pair
 * touches, within half the reach (a face's average: facePeaks), the pair pressed with the study's force (pressedWith;
 * none where it pressed in the parents is not all within four fifths of the reach, or other parts are in the look).
 */
function lookJoined(L: JLook, parents: LookPart[], c: V3, R: number, scale: number, h: number, probe: V3 | null, near: NearSet | null, press: Press | null = null): { parts: LookPart[]; value: number[]; at: V3; i?: number } | null {
  const lo: V3 = [c[0] - R, c[1] - R, c[2] - R];
  const hi: V3 = [c[0] + R, c[1] + R, c[2] + R];
  const subs: { par: LookPart; m: TetModel }[] = [];
  let kept = false;
  let j: JoinedTets | null = null;
  try {
    let elements = 0;
    for (const par of parents) {
      const p = L.pieces[par.i];
      const sm = par.m.sub(lo, hi, p.h / scale, p.mat.E, p.mat.nu);
      if (!sm) continue;
      subs.push({ par, m: sm });
      elements += sm.info.elements;
    }
    if (!subs.length || elements > LOOK_MAX) return null;
    if (subs.length > 1) {
      j = L.core.join(subs.map((s) => s.m));
      if (!j) return null;
    }
    const skip = j ? j.buried() : null;
    const over: Over = { parts: [], all: L.all, diag: L.diag };
    let nn = 0,
      nf = 0;
    for (const s of subs) {
      const X = s.m.nodes();
      const F = s.m.faces();
      const k = s.m.info.faces;
      over.parts.push({ part: L.pieces[s.par.i].part, h: L.pieces[s.par.i].h / scale, node0: nn, face0: nf, X, F, nf: k, g: faceGeometry(X, F, k), skip: skip ? skip.subarray(nf, nf + k) : null });
      nn += s.m.info.nodes;
      nf += k;
    }
    const { X, F } = overMesh(over, nn, nf);
    // the movements to start from: the parents' everywhere, and held at them on the cut faces
    const x0 = new Float64Array(3 * nn);
    const held = new Uint8Array(3 * nn);
    // (the nodes on cut faces, and the unknowns supports hold)
    const cut = new Uint8Array(nn);
    const bySupport = new Uint8Array(3 * nn);
    for (let q = 0; q < subs.length; q++) {
      const o = over.parts[q];
      const xs = subs[q].par.m.dispAt(subs[q].par.u, o.X);
      for (let k = 0; k < o.nf; k++) {
        if (o.F[8 * k + 7] !== CUT) continue;
        for (let e = 0; e < 6; e++) {
          const n = o.F[8 * k + e];
          if (!Number.isFinite(xs[3 * n]) || !Number.isFinite(xs[3 * n + 1]) || !Number.isFinite(xs[3 * n + 2])) return null;
          held[3 * (o.node0 + n)] = held[3 * (o.node0 + n) + 1] = held[3 * (o.node0 + n) + 2] = 1;
          cut[o.node0 + n] = 1;
        }
      }
      for (let i = 0; i < xs.length; i++) x0[3 * o.node0 + i] = Number.isFinite(xs[i]) ? xs[i] : 0;
    }
    const bc: number[] = [];
    for (const s of L.supports) {
      const sel = selectOver(over, s.region);
      for (const n of sel.held.keys()) {
        bc.push(n);
        for (const k of s.comps) {
          held[3 * n + k] = 1;
          bySupport[3 * n + k] = 1;
          x0[3 * n + k] = s.value[k];
        }
      }
    }
    const f = new Float64Array(3 * nn);
    for (const ld of L.loads) {
      const sel = selectOver(over, ld.region);
      if (!sel.nodes.length) continue;
      for (const k of sel.faces) for (let q = 0; q < 6; q++) bc.push(F[8 * k + q]);
      sel.nodes.forEach((n, s) => {
        const t = ld.field?.([X[3 * n], X[3 * n + 1], X[3 * n + 2]], [sel.av[3 * s], sel.av[3 * s + 1], sel.av[3 * s + 2]]);
        for (let d = 0; d < 3; d++) f[3 * n + d] += t ? t[d] * sel.w[s] : ld.traction ? ld.traction[d] * sel.w[s] : -ld.p! * sel.av[3 * s + d];
      });
    }
    if (L.accel)
      subs.forEach((s, q) => {
        const rho = L.pieces[s.par.i].mat.density * 1e-6;
        const o = over.parts[q];
        const g: V3 = [rho * L.accel![0] * G0, rho * L.accel![1] * G0, rho * L.accel![2] * G0];
        bodyForce(o.X, s.m.elements(), s.m.info.elements, g, 1, f.subarray(3 * o.node0, 3 * (o.node0 + s.m.info.nodes)));
      });
    // each part's region warmed as the study's part is
    if (L.warm)
      subs.forEach((s, q) => {
        const o = over.parts[q].node0;
        warmLook(s.m, L.warm![s.par.i], f.subarray(3 * o, 3 * (o + s.m.info.nodes)));
      });
    // a tightened bolt's region shrunk as the study's bolt is
    subs.forEach((s, q) => {
      const bt = L.bolts.find((x) => x.i === s.par.i);
      if (!bt) return;
      s.m.shrink(bt.c, bt.axis, bt.span[0], bt.span[1], bt.delta);
      const g = s.m.shrinkLoad();
      const o = 3 * over.parts[q].node0;
      for (let i = 0; i < g.length; i++) f[o + i] += g[i];
    });
    const b = new Float64Array(3 * nn);
    for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i];
    // the parts touching in the study touch in the look too, their contacts settled afresh on the finer meshes
    const T = j && L.touching ? touchSet(L.touching.spec, subs.map((s, q) => ({ part: L.pieces[s.par.i].part, mat: L.pieces[s.par.i].mat, node0: over.parts[q].node0 })), j, L.touching.adjust) : null;
    const touchOn = T !== null && T.nodes.n > 0;
    const pk = press && touchOn ? pairIndex(T, press.a, press.b) : -1;
    if (press && pk < 0) return null;
    const at = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
    let u: Float64Array;
    if (j) {
      if (touchOn) T.loose.push(...j.contactLoose(held));
      j.hold(held);
      const jj = j;
      const solveL: TouchSolve = (x, t) => jj.solve(b, x ?? x0, { tol: t, maxIter: 1000 });
      let r = solveL(x0, touchOn ? Math.max(L.tol, TOUCH_ROUGH) : L.tol, "", 0, 0);
      if (touchOn && r.stats.residual <= UNRELIABLE_RESIDUAL) {
        let loadMag = 0;
        for (let n = 0; n < nn; n++) loadMag += Math.hypot(f[3 * n], f[3 * n + 1], f[3 * n + 2]);
        r = settleTouch(j, T, held, b, r.u, r.stats, L.tol, solveL, () => {}, loadMag);
        // the pair pressed with the study's force, the cut faces of one of its parts (one no support holds along the way
        // it presses) moved together
        if (press && r.stats.residual <= UNRELIABLE_RESIDUAL) {
          if (!zoneWithin(press.zone, c, 0.8 * R) || !subs.every((s) => [press.a, press.b].includes(L.pieces[s.par.i].part.name))) return null;
          const shiftFor = (way: V3): Float64Array | null => {
            for (const name of [press.a, press.b]) {
              const qs = subs.flatMap((s, q) => (L.pieces[s.par.i].part.name === name ? [q] : []));
              const free = qs.every((q) => {
                for (let n = over.parts[q].node0; n < over.parts[q].node0 + subs[q].m.info.nodes; n++) for (let d = 0; d < 3; d++) if (bySupport[3 * n + d] && Math.abs(way[d]) > 0.1) return false;
                return true;
              });
              if (!free) continue;
              const shift = new Float64Array(3 * nn);
              let any = false;
              for (const q of qs)
                for (let n = over.parts[q].node0; n < over.parts[q].node0 + subs[q].m.info.nodes; n++) {
                  if (!cut[n]) continue;
                  any = true;
                  for (let d = 0; d < 3; d++) if (!bySupport[3 * n + d]) shift[3 * n + d] = way[d];
                }
              if (any) return shift;
            }
            return null;
          };
          const m = pressedWith(j, T, pk, held, b, r, press.force, L.tol, solveL, loadMag, at, shiftFor);
          if (!m) return null;
          r = m;
        }
      }
      if (!(r.stats.residual <= UNRELIABLE_RESIDUAL)) return null;
      u = r.u;
    } else {
      subs[0].m.hold(held);
      const r = subs[0].m.solve(b, x0, { tol: L.tol, maxIter: 1000 });
      if (!(r.stats.residual <= UNRELIABLE_RESIDUAL)) return null;
      u = r.u;
    }
    const looked: LookPart[] = subs.map((s, q) => ({ i: s.par.i, m: s.m, u: u.subarray(3 * over.parts[q].node0, 3 * (over.parts[q].node0 + s.m.info.nodes)) }));
    const bcOf: number[][] = subs.map(() => []);
    for (const n of bc) {
      const q = pieceAt(over.parts, n);
      bcOf[q].push(n - over.parts[q].node0);
    }
    const rr = 2 * h;
    let value: number[] | null = null;
    let where: V3 = c;
    /** the part it is in */
    let inPart: number | undefined;
    let flag = Infinity;
    if (press && j && T && pk >= 0) {
      const n = T.nodes.n;
      const read = j.contactRead(u, b, n);
      const states = j.contactStates(n);
      const pp = pairPress(T, read, states, held, pk, at);
      const peak = facePeaks(T, read, states, held, F, nf, at, pk, { c, r: R / 2 })[pk];
      if (!peak) return null;
      press.zone = pp.zone;
      kept = true;
      return { parts: looked, value: [peak.value, patchArea(T, read, states, held, pk, peak.value)], at: peak.at };
    }
    for (let q = 0; q < subs.length; q++) {
      const s = subs[q];
      const p = L.pieces[s.par.i];
      const o = over.parts[q];
      const from = Uint32Array.from(bcOf[q]);
      const after = s.m.after(looked[q].u, from, rr, from.length ? nearCell(o.X, from, rr) : rr, p.allow, p.hooke, probe ? Float64Array.from(probe) : new Float64Array(0));
      if (probe) {
        if (after.samples[0] > 0 && after.samples[0] < flag) {
          flag = after.samples[0];
          value = Array.from(after.samples.subarray(4, 10));
          where = probe;
        }
      } else {
        const n = innerPeak(o.X, after.vm, after.near, near, c, R / 2);
        if (n >= 0 && (!value || after.vm[n] > value[0])) {
          value = [after.vm[n]];
          where = [o.X[3 * n], o.X[3 * n + 1], o.X[3 * n + 2]];
          inPart = s.par.i;
        }
      }
    }
    if (!value) return null;
    kept = true;
    return { parts: looked, value, at: where, ...(inPart !== undefined ? { i: inPart } : {}) };
  } finally {
    j?.drop();
    if (!kept) for (const s of subs) s.m.drop();
  }
}

// The loops over every node, every surface vertex and every sample after the solve, each in a function of its own: a
// browser moves a long loop to its fast code while it runs only within a small function (in one as long as solveOn
// that takes much of the loop), and the numbers come out the same either way.

/** Each boundary face's area, outward normal and middle (from its corners; faces() gives 8 numbers a face). */
export function faceGeometry(X: Float64Array, F: Uint32Array, nf: number) {
  const fArea = new Float64Array(nf);
  const fNorm = new Float64Array(3 * nf);
  const fMid = new Float64Array(3 * nf);
  for (let k = 0; k < nf; k++) {
    const [a, b, c] = [F[8 * k], F[8 * k + 1], F[8 * k + 2]];
    const ux = X[3 * b] - X[3 * a],
      uy = X[3 * b + 1] - X[3 * a + 1],
      uz = X[3 * b + 2] - X[3 * a + 2];
    const vx = X[3 * c] - X[3 * a],
      vy = X[3 * c + 1] - X[3 * a + 1],
      vz = X[3 * c + 2] - X[3 * a + 2];
    const cx = uy * vz - uz * vy,
      cy = uz * vx - ux * vz,
      cz = ux * vy - uy * vx;
    const l = Math.hypot(cx, cy, cz);
    fArea[k] = l / 2;
    fNorm[3 * k] = l > 0 ? cx / l : 0;
    fNorm[3 * k + 1] = l > 0 ? cy / l : 0;
    fNorm[3 * k + 2] = l > 0 ? cz / l : 0;
    for (let d = 0; d < 3; d++) fMid[3 * k + d] = (X[3 * a + d] + X[3 * b + d] + X[3 * c + d]) / 3;
  }
  return { fArea, fNorm, fMid };
}

/**
 * What a region is picked from: the part, the surface's points face() and extreme() go as far out as (the part's, or in
 * an assembly all the parts' they are over), the lattice's spacing, a pad for zones, a mesh's nodes and boundary faces,
 * and in an assembly the faces to pass over (those lying on another part, inside it).
 */
export interface RegionCtx {
  part: StructuralInput["parts"][number];
  P: ArrayLike<number>;
  h: number;
  pad: number;
  X: Float64Array;
  F: Uint32Array;
  nf: number;
  fArea: Float64Array;
  fNorm: Float64Array;
  fMid: Float64Array;
  skip?: Uint8Array;
}

/** A boundary face where a submodel's box cuts the part (TetModel.sub): it has no input triangle. */
const CUT = 4294967295;

/** The boundary faces and nodes a region picks out, with each node's share of the area (for a uniform traction). */
export function selectRegion(ctx: RegionCtx, r: RegionSpec): Sel {
  const { part, P, h, pad, X, F, nf, fArea, fNorm, fMid, skip } = ctx;
  const pos = (n: number): V3 => [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
  let dir: V3 = [0, 0, 1];
  let maxProj = 0;
  let faceTol = 0;
  let minDot = -2;
  if (r.t === "face" || r.t === "extreme") {
    if (r.t === "face" && r.part !== part.name && r.part !== part.group) throw new FeaError(`face(${r.part}, …): "${r.part}" is not one of the analysed parts (${part.name}).`);
    dir = norm(r.dir);
    maxProj = -Infinity;
    for (let v = 0; v < P.length; v += 3) maxProj = Math.max(maxProj, P[v] * dir[0] + P[v + 1] * dir[1] + P[v + 2] * dir[2]);
    const flat = Math.max(Math.abs(dir[0]), Math.abs(dir[1]), Math.abs(dir[2])) > 0.999;
    faceTol = r.t === "face" || flat ? 0.5 * h : 1.5 * h;
    minDot = r.t === "face" ? 0.5 : 0.2;
  }
  let tris: Set<number> | null = null;
  if (r.t === "tris") {
    if (r.part !== part.name && r.part !== part.group) throw new FeaError(`${describeRegion(r)}: "${r.part}" is not one of the analysed parts (${part.name}).`);
    tris = new Set(r.tris);
  }
  const within = r.t === "sphere" || r.t === "box" || r.t === "cyl" || r.t === "tris" ? r.within : undefined;
  const zone = r.t === "sphere" || r.t === "box" || r.t === "cyl" ? r : undefined;
  const inZones = (p: V3) => (!within || inZone(within, p, pad)) && (!zone || inZone(zone, p, pad));
  const sel: Sel = { faces: [], held: new Map(), nodes: [], w: [], av: [], area: 0 };
  const at = new Map<number, number>();
  for (let k = 0; k < nf; k++) {
    if (F[8 * k + 7] === CUT || skip?.[k]) continue;
    const p: V3 = [fMid[3 * k], fMid[3 * k + 1], fMid[3 * k + 2]];
    const n: V3 = [fNorm[3 * k], fNorm[3 * k + 1], fNorm[3 * k + 2]];
    // facing its way: a face or side by its normal and how far out it is, named faces by their triangles
    if ((r.t === "face" || r.t === "extreme") && !(dot(n, dir) > minDot && dot(p, dir) >= maxProj - faceTol)) continue;
    if (r.t === "tris" && !tris!.has(F[8 * k + 7])) continue;
    for (let q = 0; q < 6; q++) {
      const node = F[8 * k + q];
      if (!inZones(pos(node))) continue;
      const was = sel.held.get(node);
      if (was) for (let d = 0; d < 3; d++) was[d] += fArea[k] * n[d];
      else sel.held.set(node, [fArea[k] * n[0], fArea[k] * n[1], fArea[k] * n[2]]);
    }
    if (!inZones(p)) continue;
    sel.faces.push(k);
    // a uniform traction on a six-node triangle: nothing at its corners, a third at each middle
    const share = fArea[k] / 3;
    for (let q = 3; q < 6; q++) {
      const node = F[8 * k + q];
      let s = at.get(node);
      if (s === undefined) {
        s = sel.nodes.length;
        at.set(node, s);
        sel.nodes.push(node);
        sel.w.push(0);
        sel.av.push(0, 0, 0);
      }
      sel.w[s] += share;
      for (let d = 0; d < 3; d++) sel.av[3 * s + d] += share * n[d];
    }
    sel.area += fArea[k];
  }
  return sel;
}

// ---------- the bands ----------
// How far the deciding peak (and each probe) may be from the converged answer: the region round it is meshed alone
// with elements half the size (TetModel.sub), its cut faces held where the study's solve moves them, its supports and
// loads as in the study, and solved; then again round the new peak with elements a quarter the size, held where the
// first look moves them, and (where the peak still changes by 2% or more) an eighth. The value from the finest look is
// the one reported, and its band is Roache's grid convergence index from the last three values. A peak that grows at
// every look on a sharp inside corner or edge of the part (sharpInside, by the angle between its faces) is a singularity
// of the idealised shape and has no true value; one that grows on a rounded corner is only not fine enough yet, so the
// looks go on, up to LOOKS_MOST, until it settles.

/** a look's box reaches this many of the study's lattice spacings each way (halved at each look) */
const LOOK_REACH = 3;
/** looks at most, and how much the peak may still change between the last two (a share of it) to stop there */
const LOOKS = 3;
const LOOKS_MOST = 6;
const SETTLED = 0.02;
/**
 * the least band given: what the looks cannot see, chiefly the coarser solve's movements on their cut faces (round a
 * hole in a plate three elements thick, about 0.6% at the draft size and nil at the standard)
 */
const BAND_FLOOR = 0.01;
/**
 * the movements' band: the energy error's share times this, and at least DISP_FLOOR. The share is a few in 10⁵ where
 * the supports and loads are on faces and nothing is sharp (the largest movement then lands within 0.03% of where finer
 * meshes take it); about 1% at a sharp inside corner (within 0.3%); and a few per cent where a support is a line, as
 * NAFEMS LE10's, where the movements grow about 0.5% at each finer mesh without end. The floor covers what the share
 * cannot see: where the largest movement falls, and a bearing load's spreading over a mesh's nodes (0.1% between sizes).
 */
const DISP_SAFETY = 2;
const DISP_FLOOR = 0.002;
/**
 * what the looks at a round smaller than the study's own elements miss of its stress, as they start from movements that
 * do not know of it: this share for each time the elements' size goes into the radius (shafts with a radius of 0.8 and
 * 0.4 elements read 2.3% and 6% low)
 */
const UNSEEN = 0.025;
/** elements a look may have (a box of 12 lattice spacings each way is about 21,000 when all of it is in the part) */
const LOOK_MAX = 120_000;

/** a peak within this many of a look's lattice spacings of a sharp inside edge is on it */
const SHARP_NEAR = 1.5;
/** Whether a peak at c, in looks down to elements hs, sits on a sharp inside edge and has grown there by 3% or more. */
const onCorner = (rounds: number[], sharp: SharpEdges, c: V3, hs: number) =>
  rounds.length >= 3 && rounds[rounds.length - 1] - rounds[0] >= 0.03 * rounds[rounds.length - 1] && sharp.near(c, SHARP_NEAR * hs);

/** A peak (or a probe) once its looks settle: the finest look's value, where, and its band. */
interface Settled {
  last: number[];
  at: V3;
  band: Band;
}
/** Whether a look's stress with elements hs already says the place does not decide. */
type Enough = (stress: number, hs: number) => boolean;
/** the small rounds looked at past the study's own peak, at most */
const NOTCHES_MOST = 5;
/** how far a round's stress may come out over notchFactor's estimate of it */
const NOTCH_OVER = 1.15;

/**
 * The place that decides a study, with its band: the study's own peak (node `spot`) looked at closely, or a round too
 * small for the study's elements that turns out to be worked harder. allow: what a node may take; vm: its stress;
 * notches: the rounds that may come to a share `least` of what they may take, or more; settleAt: the looks at a node.
 */
function deciding(spot: number, vm: ArrayLike<number>, allow: (n: number) => number, notches: (least: number) => Notch[], settleAt: (n: number, enough?: Enough) => Settled | null): (Settled & { n: number }) | null {
  const first = settleAt(spot);
  const share = (n: number, s: Settled | null) => (s && !s.band.singular ? s.last[0] : vm[n]) / allow(n);
  let best = first && { ...first, n: spot };
  let most = share(spot, first);
  for (const c of notches(most / NOTCH_OVER).slice(0, NOTCHES_MOST)) {
    if (vm[c.n] * notchFactor(c.h, c.r) * NOTCH_OVER < most * allow(c.n)) continue;
    const s = settleAt(c.n, (v, hs) => v * notchFactor(hs, c.r) * NOTCH_OVER < most * allow(c.n));
    // (a sharp corner's own value is the study's, which its peak already tops)
    if (!s || s.band.singular || share(c.n, s) <= most) continue;
    [best, most] = [{ ...s, n: c.n }, share(c.n, s)];
  }
  return best;
}

/** A support as a look takes it: its region, the movements it holds (0..2) and what it holds them at. */
interface SubSupport {
  region: RegionSpec;
  comps: number[];
  value: V3;
}
/**
 * A load as a look takes it: its region and the force on each unit of area, the same everywhere (traction) or at each
 * point p of the surface whose area there faces a (field: a bearing's or a torque's, spread as the study spread it), or
 * the pressure (p).
 */
interface SubLoad {
  region: RegionSpec;
  traction?: V3;
  field?: (p: V3, a: V3) => V3;
  p?: number;
}
/** What the looks need of the study. */
interface Look {
  m: TetModel;
  u: Float64Array;
  h: number;
  /** the part's size (corner to corner), for the zones' margin */
  diag: number;
  /** the positions of the study's nodes on its supports and loads (3 numbers each) */
  bcAt: Float64Array;
  part: StructuralInput["parts"][number];
  P: ArrayLike<number>;
  E: number;
  nu: number;
  allow: number;
  hooke: Hooke;
  tol: number;
  supports: SubSupport[];
  loads: SubLoad[];
  /** the body force on each unit of volume (gravity or an acceleration), or none */
  body: V3 | null;
  /** the part as warmed (thermal stress), or none */
  warm?: Warmed | null;
  /** the part's sharp inside edges */
  sharp: SharpEdges;
}

/** The body force g on each unit of volume of the elements into f (−V/20 at each corner, V/5 at each middle), with the mass's middle and the mass (density rho). */
function bodyForce(X: Float64Array, E: Uint32Array, ne: number, g: V3, rho: number, f: Float64Array) {
  const cm: V3 = [0, 0, 0];
  let mt = 0;
  for (let e = 0; e < ne; e++) {
    const q = E.subarray(10 * e, 10 * e + 10);
    const v = tetVolume(X, q[0], q[1], q[2], q[3]);
    for (let k = 0; k < 10; k++) {
      const share = k < 4 ? -v / 20 : v / 5;
      for (let d = 0; d < 3; d++) f[3 * q[k] + d] += g[d] * share;
    }
    for (let k = 0; k < 4; k++) for (let d = 0; d < 3; d++) cm[d] += (rho * v * X[3 * q[k] + d]) / 4;
    mt += rho * v;
  }
  return { cm: [cm[0] / mt, cm[1] / mt, cm[2] / mt] as V3, mt };
}

/**
 * The finest look's value at `at` (a peak: its von Mises stress, the highest round it; a probe: its six stresses),
 * where it is, and its band (on the von Mises stress); null where no look could be made (the region's mesh or solve
 * failed). first: the value from the study's own mesh.
 */
function settle(L: Look, at: V3, first: number[], probe: boolean, enough?: Enough): Settled | null {
  const vals = [first];
  const of = (v: number[]) => (probe ? vonMises(v, 0) : v[0]);
  let c = at;
  let parent = L.m,
    pu = L.u;
  const own: TetModel[] = [];
  /** the peak grows at every look, on a sharp inside corner of the part */
  let corner = false;
  // the study's supports and loads near enough to matter: a peak is not looked for within 2h of them, as in the study
  const near = probe ? null : new NearSet(L.bcAt, c, (LOOK_REACH + 2) * L.h, 2 * L.h);
  try {
    for (let k = 1; k <= (probe ? LOOKS : LOOKS_MOST); k++) {
      // (no finer than the part's rounds are drawn)
      if (k > 2 && L.h / 2 ** k < L.sharp.tightest(c).finest) break;
      const r = lookAt(L, parent, pu, c, (LOOK_REACH * L.h) / 2 ** (k - 1), L.h / 2 ** k, probe ? at : null, near);
      if (!r) break;
      own.push(r.model);
      vals.push(r.value);
      if (!probe) c = r.at;
      [parent, pu] = [r.model, r.u];
      const n = vals.length;
      const rounds = vals.map(of);
      corner = !probe && onCorner(rounds, L.sharp, c, L.h / 2 ** k);
      if (enough?.(r.value[0], L.h / 2 ** k)) return null;
      if (n >= 3 && (Math.abs(rounds[n - 1] - rounds[n - 2]) < SETTLED * Math.abs(rounds[n - 1]) || corner)) break;
    }
  } finally {
    for (const mm of own) mm.drop();
  }
  if (vals.length < 2) return null;
  const last = vals[vals.length - 1];
  const rounds = vals.map(of);
  const stresses = probe ? { stresses: vals } : {};
  if (corner) return { last, at: c, band: { rel: Infinity, rounds, singular: true } };
  return { last, at: c, band: { rel: bandOf(rounds) + (probe ? 0 : unseen(L.sharp, c, L.h)), rounds, ...stresses } };
}

/** UNSEEN's share for a peak at c, on a hollow round or not, in a study of elements of size h. */
function unseen(sharp: SharpEdges, c: V3, h: number): number {
  const r = sharp.tightest(c).hollow;
  return r > 0 && r < h ? (UNSEEN * h) / r : 0;
}

/** A peak that grows at each of the last two looks, by no less than over √2 of the one before, and by 3% or more of it over them all: a singularity. */
export function singular(v: number[]): boolean {
  const n = v.length;
  if (n < 3) return false;
  const [a, b, c] = [v[n - 3], v[n - 2], v[n - 1]];
  return b > a && c > b && c - b >= Math.SQRT1_2 * (b - a) && c - v[0] >= 0.03 * c;
}

/**
 * The band of the last of a value's rounds, each from elements half the size of the one before, as a share of it:
 * Roache's grid convergence index from the last three, 1.25 × the last change over 2^p − 1 with the order p they show
 * (at most 3, and at most 2 where they swing, the sizes of the changes giving the order as Celik and others take it);
 * where the last change is no less than the one before over √2 (an order of a half or less), 3 × the last change;
 * from two, the change (a factor of safety of 3 for an order of 2). At least BAND_FLOOR.
 */
export function bandOf(v: number[]): number {
  const n = v.length;
  if (n < 2) return Infinity;
  const s = Math.abs(v[n - 1]) || 1e-300;
  if (n < 3) return Math.max(BAND_FLOOR, Math.abs(v[1] - v[0]) / s);
  const [d10, d21] = [v[n - 2] - v[n - 3], v[n - 1] - v[n - 2]];
  const [a10, a21] = [Math.abs(d10), Math.abs(d21)];
  let rel: number;
  if (a21 >= Math.SQRT1_2 * a10) rel = 3 * a21;
  else rel = (1.25 * a21) / (2 ** Math.min(d10 * d21 < 0 ? 2 : 3, Math.log2(a10 / a21)) - 1);
  return Math.max(BAND_FLOOR, rel / s);
}

/** The nodes on a mesh's boundary faces, corners and middles. */
function surfaceNodes(F: Uint32Array, nf: number, nn: number): Uint32Array {
  const seen = new Uint8Array(nn);
  for (let k = 0; k < nf; k++) for (let q = 0; q < 6; q++) seen[F[8 * k + q]] = 1;
  const out: number[] = [];
  for (let n = 0; n < nn; n++) if (seen[n]) out.push(n);
  return Uint32Array.from(out);
}

/**
 * The nodes a study reports (the highest stress, the lowest safety, and the same a short way off the supports and
 * loads) once the place that decides turns out to be node n, at a stress of `value`, and not node `spot`: n in place of
 * spot, and of any it passes.
 */
function moveTo(n: number, spot: number, [iS, iF, iA]: number[], value: number, vm: ArrayLike<number>, allow: (n: number) => number): [number, number, number, number] {
  const stress = (i: number) => (i < 0 || i === spot || value > vm[i] ? n : i);
  return [stress(iS), iF === spot || value / allow(n) > vm[iF] / allow(iF) ? n : iF, stress(iA), n];
}

/** Points (3 numbers each) within reach of c along every axis, by cells r across, to ask whether a point is within r of any. */
export class NearSet {
  private cells = new Map<string, number[]>();
  constructor(
    pts: Float64Array,
    c: V3,
    reach: number,
    private r: number,
  ) {
    for (let i = 0; i < pts.length; i += 3) {
      if (Math.abs(pts[i] - c[0]) > reach || Math.abs(pts[i + 1] - c[1]) > reach || Math.abs(pts[i + 2] - c[2]) > reach) continue;
      const k = this.key(pts[i], pts[i + 1], pts[i + 2]);
      const list = this.cells.get(k);
      if (list) list.push(pts[i], pts[i + 1], pts[i + 2]);
      else this.cells.set(k, [pts[i], pts[i + 1], pts[i + 2]]);
    }
  }
  private key(x: number, y: number, z: number, dx = 0, dy = 0, dz = 0): string {
    return `${Math.floor(x / this.r) + dx},${Math.floor(y / this.r) + dy},${Math.floor(z / this.r) + dz}`;
  }
  has(x: number, y: number, z: number): boolean {
    if (!this.cells.size) return false;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const list = this.cells.get(this.key(x, y, z, dx, dy, dz));
          if (!list) continue;
          for (let i = 0; i < list.length; i += 3) if (Math.hypot(list[i] - x, list[i + 1] - y, list[i + 2] - z) <= this.r) return true;
        }
    return false;
  }
}

/**
 * One look: the part within reach R of c meshed alone with lattice spacing hs and solved, its cut faces held where
 * the parent's movements pu put them; its value at the probe (its six stresses) or, with none, its peak (the highest
 * von Mises stress no further from c than R/2 along any axis and not near a support or load, as the study judges near).
 */
function lookAt(L: Look, parent: TetModel, pu: Float64Array, c: V3, R: number, hs: number, probe: V3 | null, near: NearSet | null): { model: TetModel; u: Float64Array; value: number[]; at: V3 } | null {
  const sm = parent.sub([c[0] - R, c[1] - R, c[2] - R], [c[0] + R, c[1] + R, c[2] + R], hs, L.E, L.nu);
  if (!sm) return null;
  let kept = false;
  try {
    const info = sm.info;
    if (info.elements > LOOK_MAX) return null;
    const X = sm.nodes();
    const F = sm.faces();
    const nn = info.nodes;
    const nf = info.faces;
    const { fArea, fNorm, fMid } = faceGeometry(X, F, nf);
    // the regions as a mesh of this spacing everywhere would take them (a zone's margin shrinks with the elements)
    const ctx: RegionCtx = { part: L.part, P: L.P, h: hs, pad: 0.25 * hs + 1e-6 * L.diag, X, F, nf, fArea, fNorm, fMid };
    // the movements to start from: the parent's everywhere, and held at them on the cut faces
    const x0 = parent.dispAt(pu, X);
    const held = new Uint8Array(3 * nn);
    for (let k = 0; k < nf; k++) {
      if (F[8 * k + 7] !== CUT) continue;
      for (let q = 0; q < 6; q++) {
        const n = F[8 * k + q];
        if (!Number.isFinite(x0[3 * n]) || !Number.isFinite(x0[3 * n + 1]) || !Number.isFinite(x0[3 * n + 2])) return null;
        held[3 * n] = held[3 * n + 1] = held[3 * n + 2] = 1;
      }
    }
    for (let i = 0; i < x0.length; i++) if (!Number.isFinite(x0[i])) x0[i] = 0;
    const { f, bc } = boundaryOn(ctx, sm, L.supports, L.loads, L.body, held, x0);
    if (L.warm) warmLook(sm, L.warm, f);
    sm.hold(held);
    const b = new Float64Array(3 * nn);
    for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i];
    const { u, stats } = sm.solve(b, x0, { tol: L.tol, maxIter: 1000 });
    if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return null;
    const from = Uint32Array.from(bc);
    const r = 2 * L.h;
    const after = sm.after(u, from, r, from.length ? nearCell(X, from, r) : r, L.allow, L.hooke, probe ? Float64Array.from(probe) : new Float64Array(0));
    let value: number[];
    let where: V3;
    if (probe) {
      if (!after.samples[0]) return null;
      value = Array.from(after.samples.subarray(4, 10));
      where = probe;
    } else {
      const n = innerPeak(X, after.vm, after.near, near, c, R / 2);
      if (n < 0) return null;
      value = [after.vm[n]];
      where = [X[3 * n], X[3 * n + 1], X[3 * n + 2]];
    }
    kept = true;
    return { model: sm, u, value, at: where };
  } finally {
    if (!kept) sm.drop();
  }
}

/**
 * The study's supports and loads on a mesh of the part made afresh (a look's, or the eigen searches'): the unknowns the
 * supports hold marked in `held` and their values put in x0, and the loads on the nodes and the nodes on supports and
 * loads given back.
 */
function boundaryOn(ctx: RegionCtx, sm: TetModel, supports: SubSupport[], loads: SubLoad[], body: V3 | null, held: Uint8Array, x0: Float64Array): { f: Float64Array; bc: number[]; reached: boolean } {
  const { X, F } = ctx;
  const bc: number[] = [];
  let reached = true;
  for (const s of supports) {
    const sel = selectRegion(ctx, s.region);
    if (!sel.held.size) reached = false;
    for (const n of sel.held.keys()) {
      bc.push(n);
      for (const k of s.comps) {
        held[3 * n + k] = 1;
        x0[3 * n + k] = s.value[k];
      }
    }
  }
  const f = new Float64Array(3 * sm.info.nodes);
  for (const ld of loads) {
    const sel = selectRegion(ctx, ld.region);
    if (!sel.nodes.length) {
      reached = false;
      continue;
    }
    for (const k of sel.faces) for (let q = 0; q < 6; q++) bc.push(F[8 * k + q]);
    sel.nodes.forEach((n, s) => {
      const t = ld.field?.([X[3 * n], X[3 * n + 1], X[3 * n + 2]], [sel.av[3 * s], sel.av[3 * s + 1], sel.av[3 * s + 2]]);
      for (let d = 0; d < 3; d++) f[3 * n + d] += t ? t[d] * sel.w[s] : ld.traction ? ld.traction[d] * sel.w[s] : -ld.p! * sel.av[3 * s + d];
    });
  }
  if (body) bodyForce(X, sm.elements(), sm.info.elements, body, 1, f);
  return { f, bc, reached };
}

/** The node of the highest stress within r of c along every axis and not near a support or load (its own, or the study's), the first of the highest; or -1. */
function innerPeak(X: Float64Array, vm: Float32Array, near: Uint8Array, bc: NearSet | null, c: V3, r: number): number {
  let best = -1;
  for (let n = 0; n < vm.length; n++) {
    if (near[n] || Math.abs(X[3 * n] - c[0]) > r || Math.abs(X[3 * n + 1] - c[1]) > r || Math.abs(X[3 * n + 2] - c[2]) > r) continue;
    if (best >= 0 && vm[n] <= vm[best]) continue;
    if (bc?.has(X[3 * n], X[3 * n + 1], X[3 * n + 2])) continue;
    best = n;
  }
  return best;
}

/** A material's stiffness for the strains from the stresses: Young's modulus, Poisson's ratio and the shear modulus. */
type Hooke = { E: number; nu: number; G: number };

/** The principal value of largest size of the strain tensor (its shears half the engineering ones), from the stresses at s[o..o + 6] by Hooke's law. */
function strainOf(s: ArrayLike<number>, o: number, k: Hooke): number {
  const sx = s[o],
    sy = s[o + 1],
    sz = s[o + 2];
  return principalPeak((sx - k.nu * (sy + sz)) / k.E, (sy - k.nu * (sz + sx)) / k.E, (sz - k.nu * (sx + sy)) / k.E, s[o + 3] / (2 * k.G), s[o + 4] / (2 * k.G), s[o + 5] / (2 * k.G));
}

/**
 * The largest principal strain (by size, a 32-bit number as kept) and its node, worked out only where the strain's
 * size could reach the largest size's node's (a principal value is never larger than the size, and a node short of it
 * by a ten-thousandth never holds the largest), the first of the largest as a pass over every node finds it. rows:
 * the nodes' stresses, 6 numbers each.
 */
function largestStrain(size: Float64Array, big: number, rows: (nodes: number[]) => Float64Array, k: Hooke, soft: Float64Array | null = null) {
  // (a plastic softened where it is warm: each node's strain at its own stiffness, soft its share of the cold one's)
  if (soft) {
    size = size.map((v, n) => v / soft[n]);
    big = 0;
    for (let n = 1; n < size.length; n++) if (size[n] > size[big]) big = n;
  }
  const at = (n: number) => (soft ? soft[n] : 1);
  const floor = Math.abs(Math.fround(strainOf(rows([big]), 0, k) / at(big)));
  const cand = [0];
  for (let n = 1; n < size.length; n++) if (size[n] * 1.0001 >= floor) cand.push(n);
  const S = rows(cand);
  let iE = 0;
  let peak = Math.fround(strainOf(S, 0, k) / at(0));
  for (let i = 1; i < cand.length; i++) {
    const e = Math.fround(strainOf(S, 6 * i, k) / at(cand[i]));
    if (Math.abs(e) > Math.abs(peak)) {
      peak = e;
      iE = cand[i];
    }
  }
  return { iE, strainPeak: peak };
}

/**
 * The node of the largest movement and its size (the hypot, as reported): of the nodes whose squares are within a few
 * parts in 10⁹ of the largest (`first`, the core's, where it named all `moved` of them, else found here), the first
 * of the largest hypot, as a hypot of each in turn finds it (a square is within a few parts in 10¹⁶ of its hypot's).
 */
function largestMove(u: Float64Array, moved: number, first: number[], nn: number) {
  let iD = 0,
    dMax = 0;
  const look = (n: number) => {
    const d = Math.hypot(u[3 * n], u[3 * n + 1], u[3 * n + 2]);
    if (d > dMax) {
      dMax = d;
      iD = n;
    }
  };
  if (moved <= first.length) for (const n of first) look(n);
  else {
    let dMax2 = 0;
    for (let n = 0; n < nn; n++) dMax2 = Math.max(dMax2, u[3 * n] * u[3 * n] + u[3 * n + 1] * u[3 * n + 1] + u[3 * n + 2] * u[3 * n + 2]);
    const dCut = dMax2 * (1 - 1e-9);
    for (let n = 0; n < nn; n++) if (u[3 * n] * u[3 * n] + u[3 * n + 1] * u[3 * n + 1] + u[3 * n + 2] * u[3 * n + 2] >= dCut) look(n);
  }
  return { iD, dMax };
}

/**
 * The cells the core looks for nodes near those of `from` in (TetModel.after): at least r across, and no more than
 * about 2M of them over the box of `from` and r more each way.
 */
function nearCell(X: Float64Array, from: Uint32Array, r: number): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const n of from)
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], X[3 * n + a]);
      hi[a] = Math.max(hi[a], X[3 * n + a]);
    }
  return Math.max(r, Math.cbrt(((hi[0] - lo[0] + 2 * r) * (hi[1] - lo[1] + 2 * r) * (hi[2] - lo[2] + 2 * r)) / 2e6));
}

/** The nodes on the boundary faces (8 numbers a face, its six nodes first) at `least` stress or more, the highest first (then by number). */
function hotCandidates(F: Uint32Array, nf: number, vm: Float32Array, least: number, nn: number): number[] {
  const surface = new Uint8Array(nn);
  for (let k = 0; k < nf; k++) for (let q = 0; q < 6; q++) surface[F[8 * k + q]] = 1;
  const cand: number[] = [];
  for (let n = 0; n < nn; n++) if (surface[n] && vm[n] >= least) cand.push(n);
  return cand.sort((a, b) => vm[b] - vm[a] || a - b);
}

/** The grid's points into pts from o on, x fastest. */
export function gridPoints(pts: Float64Array, o: number, grid: { origin: V3; step: V3; n: [number, number, number] }) {
  const [ox, oy, oz] = grid.origin;
  const [sx, sy, sz] = grid.step;
  for (let k = 0; k < grid.n[2]; k++)
    for (let j = 0; j < grid.n[1]; j++)
      for (let i = 0; i < grid.n[0]; i++) {
        pts[o++] = ox + i * sx;
        pts[o++] = oy + j * sy;
        pts[o++] = oz + k * sz;
      }
}

/** The part's surface fields from the samples at its nv vertices (10 numbers each: found, movement, stress), and their ranges. */
function surfaceFields(samples: Float64Array, nv: number, allowable: number, k: Hooke) {
  const disp = new Float32Array(3 * nv);
  const stress = new Float32Array(nv);
  const strain = new Float32Array(nv);
  const safety = new Float32Array(nv);
  let d1 = 0,
    s0 = Infinity,
    s1 = -Infinity,
    e0 = Infinity,
    e1 = -Infinity,
    f0 = Infinity,
    f1 = -Infinity;
  for (let v = 0; v < nv; v++) {
    const o = 10 * v;
    for (let d = 0; d < 3; d++) disp[3 * v + d] = samples[o + 1 + d];
    stress[v] = vonMises(samples, o + 4);
    strain[v] = strainOf(samples, o + 4, k);
    safety[v] = stress[v] > 0 ? Math.min(allowable / stress[v], 1e6) : 1e6;
    d1 = Math.max(d1, Math.hypot(disp[3 * v], disp[3 * v + 1], disp[3 * v + 2]));
    s0 = Math.min(s0, stress[v]);
    s1 = Math.max(s1, stress[v]);
    e0 = Math.min(e0, strain[v]);
    e1 = Math.max(e1, strain[v]);
    f0 = Math.min(f0, safety[v]);
    f1 = Math.max(f1, safety[v]);
  }
  const ranges: StructuralResult["ranges"] = { stress: [s0, s1], disp: [0, d1], strain: [e0, e1], safety: [f0, f1] };
  return { disp, stress, strain, safety, ranges };
}

/**
 * The fields inside from nGrid samples from at on (10 numbers each, as surfaceFields): each from the element it is
 * in, or from the nearest within a couple of elements, which carries them a little way past the surface so a cut face
 * blends cleanly up to it; none where none was found.
 */
function insideFields(samples: Float64Array, at: number, nGrid: number, allowable: number, k: Hooke) {
  const disp = new Float32Array(3 * nGrid);
  const stress = new Float32Array(nGrid);
  const strain = new Float32Array(nGrid);
  const util = new Float32Array(nGrid);
  for (let q = 0; q < nGrid; q++) {
    const o = at + 10 * q;
    if (!samples[o]) continue;
    for (let c = 0; c < 3; c++) disp[3 * q + c] = samples[o + 1 + c];
    const v = vonMises(samples, o + 4);
    stress[q] = v;
    strain[q] = strainOf(samples, o + 4, k);
    util[q] = allowable > 0 ? v / allowable : 0;
  }
  return { disp, stress, strain, util };
}

/** The sums over the nodes of a vector's x, y and z (3 numbers a node), only where `only` is 1 (null: everywhere), less `less`'s there. */
function sum3(v: Float64Array, only: Uint8Array | null, less?: Float64Array): V3 {
  const s: V3 = [0, 0, 0];
  for (let i = 0; i < v.length; i++) if (!only || only[i]) s[i % 3] += less ? v[i] - less[i] : v[i];
  return s;
}

/** How many of the unknowns are not held. */
function countFree(held: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < held.length; i++) if (!held[i]) n++;
  return n;
}

/** A grid of points through the parts: its first point, its spacing and its points along x, y and z (x fastest). */
export interface Grid {
  origin: V3;
  step: V3;
  n: [number, number, number];
}

/**
 * A field of one number a node through mesh m on a grid through the parts (the section views): each point read up to
 * a spacing of the grid past the mesh, which sampling between the grid's points just inside the surface needs
 * (TetModel.scalarGrid), or point by point where the core is too old for that.
 */
export function onGrid(m: TetModel, v: Float64Array, grid: Grid): { values: Float64Array; outside: Float64Array } {
  const g = m.scalarGrid(v, grid, Math.max(...grid.step));
  if (g) return g;
  const gp = new Float64Array(3 * grid.n[0] * grid.n[1] * grid.n[2]);
  gridPoints(gp, 0, grid);
  return m.scalarOutside(v, gp, 1);
}

/** A regular grid over the part's box for the fields inside: about INTERIOR_SAMPLES samples, none closer than a third of the lattice's spacing. */
export function interiorGrid(lo: V3, hi: V3, h: number): Grid {
  const ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const s = Math.max(Math.cbrt((ext[0] * ext[1] * ext[2]) / INTERIOR_SAMPLES), h / 3);
  const n = ext.map((e) => Math.max(2, Math.round(e / s) + 1)) as [number, number, number];
  return { origin: [...lo] as V3, step: [ext[0] / (n[0] - 1), ext[1] / (n[1] - 1), ext[2] / (n[2] - 1)], n };
}

/** A bearing load on a bore or shaft (a cylinder zone): the radial share spread with a cosine over the half it presses on, the axial share evenly (as structural.ts spreads it). */
function bearing(
  ld: Extract<StructuralInput["loads"][number], { t: "bearing" }>,
  i: number,
  sel: Sel,
  pos: (n: number) => V3,
  f: Float64Array,
): { area: number; axis: V3; pressure: number; field: (p: V3, a: V3) => V3 } {
  if (ld.region.t !== "cyl") throw new FeaError(`Load ${i + 1}: a bearing load needs a cylinder zone round the bore or shaft, like bearing(zone(at: c, d: 22, axis: Y, length: 7), 300N, dir: -Z).`);
  const z = ld.region;
  const ax = norm(z.axis);
  const fa = dot(ld.f, ax);
  const fr: V3 = [ld.f[0] - fa * ax[0], ld.f[1] - fa * ax[1], ld.f[2] - fa * ax[2]];
  const frL = Math.hypot(...fr);
  const tot = sel.w.reduce((s, v) => s + v, 0);
  const rows: { n: number; q: number; rho: V3 }[] = [];
  let lean = 0;
  let sMin = Infinity,
    sMax = -Infinity;
  sel.nodes.forEach((n, q) => {
    const p = pos(n);
    const v: V3 = [p[0] - z.at[0], p[1] - z.at[1], p[2] - z.at[2]];
    const sa = dot(v, ax);
    const rv: V3 = [v[0] - sa * ax[0], v[1] - sa * ax[1], v[2] - sa * ax[2]];
    const rl = Math.hypot(...rv);
    const a: V3 = [sel.av[3 * q], sel.av[3 * q + 1], sel.av[3 * q + 2]];
    const al = Math.hypot(...a) || 1;
    if (rl < 1e-9 || Math.abs(dot(a, ax)) / al > 0.9) return;
    const rho: V3 = [rv[0] / rl, rv[1] / rl, rv[2] / rl];
    lean += dot(a, rho);
    rows.push({ n, q, rho });
    sMin = Math.min(sMin, sa);
    sMax = Math.max(sMax, sa);
  });
  if (!rows.length) throw new FeaError(`Load ${i + 1}: the bearing zone (${describeRegion(ld.region)}) finds no bore or shaft surface round its axis. Give the zone the bore's diameter and put it on the bore's axis.`);
  const side = lean > 0 ? 1 : -1;
  let peak = 0;
  let loadedArea = 0;
  let fd: V3 = [0, 0, 0];
  let miss: V3 = [0, 0, 0];
  let wsum = 0;
  if (frL > 1e-12) {
    fd = [fr[0] / frL, fr[1] / frL, fr[2] / frL];
    const cosOf = rows.map((r) => Math.max(0, -side * dot(r.rho, fd)));
    let sum = 0;
    rows.forEach((r, j) => (sum += sel.w[r.q] * cosOf[j] * cosOf[j]));
    if (!(sum > 0)) throw new FeaError(`Load ${i + 1}: the bearing zone has no surface facing the load. Check the zone's axis and the load's direction.`);
    peak = frL / sum;
    const got: V3 = [0, 0, 0];
    rows.forEach((r, j) => {
      const c = cosOf[j];
      if (!c) return;
      const k = peak * sel.w[r.q] * c;
      for (let d = 0; d < 3; d++) {
        const v = -side * r.rho[d] * k;
        f[3 * r.n + d] += v;
        got[d] += v;
      }
      wsum += sel.w[r.q] * c;
      loadedArea += sel.w[r.q];
    });
    miss = [fr[0] - got[0], fr[1] - got[1], fr[2] - got[2]];
    rows.forEach((r, j) => {
      const c = cosOf[j];
      if (!c) return;
      for (let d = 0; d < 3; d++) f[3 * r.n + d] += (miss[d] * sel.w[r.q] * c) / wsum;
    });
  }
  if (Math.abs(fa) > 1e-12)
    sel.nodes.forEach((n, q) => {
      for (let d = 0; d < 3; d++) f[3 * n + d] += (fa * ax[d] * sel.w[q]) / tot;
    });
  const len = Math.max(sMax - sMin, 1e-9);
  // the force on a unit of area at p, its area facing a, as spread above: the cosine's share on the half it presses on
  // (none on faces across the axis), and the axial share evenly
  const field = (p: V3, a: V3): V3 => {
    const t: V3 = Math.abs(fa) > 1e-12 ? [(fa * ax[0]) / tot, (fa * ax[1]) / tot, (fa * ax[2]) / tot] : [0, 0, 0];
    const v: V3 = [p[0] - z.at[0], p[1] - z.at[1], p[2] - z.at[2]];
    const sa = dot(v, ax);
    const rv: V3 = [v[0] - sa * ax[0], v[1] - sa * ax[1], v[2] - sa * ax[2]];
    const rl = Math.hypot(...rv);
    if (!(peak > 0) || rl < 1e-9 || Math.abs(dot(a, ax)) / (Math.hypot(...a) || 1) > 0.9) return t;
    const rho: V3 = [rv[0] / rl, rv[1] / rl, rv[2] / rl];
    const c = Math.max(0, -side * dot(rho, fd));
    for (let d = 0; d < 3; d++) t[d] += c * (-side * rho[d] * peak + (wsum > 0 ? miss[d] / wsum : 0));
    return t;
  };
  return { area: loadedArea, axis: ax, pressure: peak > 0 ? (4 * frL) / (Math.PI * z.d * len) : 0, field };
}

/**
 * Marks the supports that hold along a line or at a point and take a share of the load (own: the size of what each
 * takes along the directions it holds): no face of the mesh is held
 * whole in them (a band under an element wide), as where a zone of no thickness holds a plate along its middle. The
 * movement next to one has no true value: it grows at each finer mesh without end.
 */
function markNarrow(sels: Sel[], own: number[], info: StructuralResult["supports"], X: Float64Array, F: Uint32Array, nf: number, fArea: Float64Array, h: number) {
  const total = own.reduce((t, v) => t + v, 0);
  sels.forEach((sel, si) => {
    if (!(own[si] > 0.01 * total)) return;
    let whole = 0;
    for (let k = 0; k < nf && whole < h * h; k++) {
      let all = true;
      for (let q = 0; q < 6 && all; q++) all = sel.held.has(F[8 * k + q]);
      if (all) whole += fArea[k];
    }
    if (whole >= h * h) return;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const n of sel.held.keys())
      for (let d = 0; d < 3; d++) {
        lo[d] = Math.min(lo[d], X[3 * n + d]);
        hi[d] = Math.max(hi[d], X[3 * n + d]);
      }
    info[si].narrow = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) <= 2 * h ? "point" : "line";
  });
}

/** Whether a point is in a zone, with a margin. */
function inZone(z: Extract<RegionSpec, { t: "sphere" | "box" | "cyl" }>, p: V3, pad: number): boolean {
  switch (z.t) {
    case "sphere":
      return Math.hypot(p[0] - z.at[0], p[1] - z.at[1], p[2] - z.at[2]) <= z.r + pad;
    case "box":
      return Math.abs(p[0] - z.at[0]) <= z.size[0] / 2 + pad && Math.abs(p[1] - z.at[1]) <= z.size[1] / 2 + pad && Math.abs(p[2] - z.at[2]) <= z.size[2] / 2 + pad;
    case "cyl": {
      const ax = norm(z.axis);
      const v: V3 = [p[0] - z.at[0], p[1] - z.at[1], p[2] - z.at[2]];
      const s = dot(v, ax);
      if (s < -pad || s > z.length + pad) return false;
      return Math.hypot(v[0] - s * ax[0], v[1] - s * ax[1], v[2] - s * ax[2]) <= z.d / 2 + pad;
    }
  }
}

/** The signed volume a closed triangle surface holds. */
export function surfaceVolume(P: ArrayLike<number>, I: ArrayLike<number>): number {
  let v = 0;
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = 3 * I[t],
      b = 3 * I[t + 1],
      c = 3 * I[t + 2];
    v += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return v / 6;
}

export function tetVolume(X: Float64Array, a: number, b: number, c: number, d: number): number {
  const ux = X[3 * b] - X[3 * a],
    uy = X[3 * b + 1] - X[3 * a + 1],
    uz = X[3 * b + 2] - X[3 * a + 2];
  const vx = X[3 * c] - X[3 * a],
    vy = X[3 * c + 1] - X[3 * a + 1],
    vz = X[3 * c + 2] - X[3 * a + 2];
  const wx = X[3 * d] - X[3 * a],
    wy = X[3 * d + 1] - X[3 * a + 1],
    wz = X[3 * d + 2] - X[3 * a + 2];
  return Math.abs(ux * (vy * wz - vz * wy) - uy * (vx * wz - vz * wx) + uz * (vx * wy - vy * wx)) / 6;
}

const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** What a study that turns its parts past 10° says, where it cannot be solved for large deflection with what (as the voxels say it). */
const turnWarning = (turned: number, what: string) => `Parts turn up to ${Math.round((turned * 180) / Math.PI)}° under the loads, where a small-deflection answer is only rough; with ${what} Kerf cannot solve it for large deflection yet.`;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// ---------- temperatures: thermal stress (step 5.8) ----------
// A study whose parts are warmed (heat: with fix:, or temperature: for the whole model) solves its heat first, on the
// heat study's own coarser meshes (tetHeat.ts tetTemps), and reads each part's temperatures at its strength mesh's
// nodes (part by part, so a joint's step stays where it is). Each element then expands α·(T − T₀) from its
// temperature's linear part (TetModel.warm: exactly the load the whole quadratic field makes, and none at all from a
// temperature linear through the part), a plastic is softer where it is warm (its elements' moduli at their mean
// temperatures) and every material weaker past its limit (each node's allowable at its temperature), as the voxels
// take them.

/**
 * How a study's temperatures load its parts: each part's temperature at any points (3 numbers each), °C, the
 * temperature at which they carry no thermal stress, and the heat study they came from (none: a temperature set for
 * the whole model, `set`).
 */
export interface Warmth {
  at: (k: number, points: Float64Array) => Float64Array;
  t0: number;
  heat: StructuralResult | null;
  set?: number;
}

/**
 * A part's mesh as warmed (warmPart): its nodes' temperatures, °C; per node, the share of its strength it keeps where
 * it is past its limit (null: all of it everywhere) and of its stiffness (a plastic softening; null: all of it); what
 * the warmth puts on its nodes; and what a finer look's mesh of it needs (where its temperatures are read, its
 * material, its modulus when cold and the temperature with no thermal stress).
 */
export interface Warmed {
  T: Float64Array;
  strength: Float64Array | null;
  soft: Float64Array | null;
  load: Float64Array;
  at: (points: Float64Array) => Float64Array;
  tm: ThermalMaterial;
  E: number;
  t0: number;
}

/** Part k's mesh m warmed as w says (warmOn), with each node's strength and stiffness at its temperature. */
function warmPart(m: TetModel, inp: StructuralInput, k: number, w: Warmth): Warmed {
  const part = inp.parts[k];
  const tm = inp.thermalMaterials![part.material];
  const E = inp.materials[part.material].E;
  const at = (points: Float64Array) => w.at(k, points);
  const T = warmOn(m, at, tm, E, w.t0);
  const nn = m.info.nodes;
  let strength: Float64Array | null = null;
  let soft: Float64Array | null = null;
  for (let n = 0; n < nn; n++) {
    const d = warmStrength(tm, T[n]);
    if (d >= 1) continue;
    strength ??= new Float64Array(nn).fill(1);
    strength[n] = d;
    if (!tm.softens) continue;
    soft ??= new Float64Array(nn).fill(1);
    soft[n] = d;
  }
  return { T, strength, soft, load: m.warmLoad(), at, tm, E, t0: w.t0 };
}

/**
 * Warms mesh m to the temperatures `at` reads at its nodes (a node read nowhere, far off the heat mesh, takes the mean
 * of those it shares elements with): each element's free expansion α·(T − t0), and where its material softens as it
 * warms (a plastic), each element's modulus at its mean temperature; before m is held. Its nodes' temperatures.
 */
function warmOn(m: TetModel, at: (points: Float64Array) => Float64Array, tm: ThermalMaterial, E0: number, t0: number): Float64Array {
  const T = Float64Array.from(at(m.nodes()));
  const E = m.elements();
  const ne = m.info.elements;
  fillUnread(T, E, ne);
  m.warm(T, tm.alpha, t0);
  if (tm.softens) {
    const Ee = new Float64Array(ne);
    let any = false;
    for (let e = 0; e < ne; e++) {
      const s = warmStrength(tm, elementMean(T, E, e));
      Ee[e] = E0 * s;
      if (s < 1) any = true;
    }
    if (any) m.moduli(Ee);
  }
  return T;
}

/** A quadratic element's mean of the nodal values v: a fifth of its middles' less a twentieth of its corners'. */
function elementMean(v: Float64Array, E: Uint32Array, e: number): number {
  const o = 10 * e;
  let c = 0,
    m = 0;
  for (let i = 0; i < 4; i++) c += v[E[o + i]];
  for (let i = 4; i < 10; i++) m += v[E[o + i]];
  return m / 5 - c / 20;
}

/** Fills each NaN in v (per node) with the mean of the read values of the elements it is in, pass by pass; any left after that, with the mean of all read. */
function fillUnread(v: Float64Array, E: Uint32Array, ne: number) {
  let left = 0;
  for (let n = 0; n < v.length; n++) if (!Number.isFinite(v[n])) left++;
  for (let pass = 0; left > 0 && pass < 20; pass++) {
    const sum = new Float64Array(v.length);
    const cnt = new Uint32Array(v.length);
    for (let e = 0; e < ne; e++) {
      let s = 0,
        c = 0;
      for (let i = 0; i < 10; i++) {
        const x = v[E[10 * e + i]];
        if (Number.isFinite(x)) {
          s += x;
          c++;
        }
      }
      if (c === 0 || c === 10) continue;
      for (let i = 0; i < 10; i++) {
        const n = E[10 * e + i];
        if (Number.isFinite(v[n])) continue;
        sum[n] += s / c;
        cnt[n]++;
      }
    }
    for (let n = 0; n < v.length; n++)
      if (!Number.isFinite(v[n]) && cnt[n]) {
        v[n] = sum[n] / cnt[n];
        left--;
      }
  }
  if (left > 0) {
    let s = 0,
      c = 0;
    for (const x of v)
      if (Number.isFinite(x)) {
        s += x;
        c++;
      }
    for (let n = 0; n < v.length; n++) if (!Number.isFinite(v[n])) v[n] = c ? s / c : 20;
  }
}

/**
 * Each node's safety factor with its allowable at its temperature (strength: each node's share of it; the factors
 * kept as 32-bit numbers, capped at 1e6), and the nodes of the least, overall and away from the supports and loads
 * (near), the first of the least as the core picks them.
 */
function warmSafety(sf: Float32Array, strength: Float64Array, near: Uint8Array): { least: number; leastAway: number } {
  let least = -1,
    leastAway = -1;
  for (let n = 0; n < sf.length; n++) {
    if (strength[n] < 1) sf[n] = Math.min(sf[n] * strength[n], 1e6);
    if (Number.isNaN(sf[n])) continue;
    if (least < 0 || sf[n] < sf[least]) least = n;
    if (!near[n] && (leastAway < 0 || sf[n] < sf[leastAway])) leastAway = n;
  }
  return { least: Math.max(least, 0), leastAway };
}

/** A part's surface fields (surfaceFields) at its temperatures there (T, per vertex): its safety with its allowable at each, and its strain with its stiffness (a plastic softening). */
function warmSurface(s: ReturnType<typeof surfaceFields>, tm: ThermalMaterial, T: Float64Array) {
  const [f, e] = [s.ranges.safety, s.ranges.strain];
  f[0] = e[0] = Infinity;
  f[1] = e[1] = -Infinity;
  for (let v = 0; v < s.safety.length; v++) {
    const d = warmStrength(tm, T[v]);
    if (d < 1) {
      s.safety[v] = Math.min(s.safety[v] * d, 1e6);
      if (tm.softens) s.strain[v] /= d;
    }
    f[0] = Math.min(f[0], s.safety[v]);
    f[1] = Math.max(f[1], s.safety[v]);
    e[0] = Math.min(e[0], s.strain[v]);
    e[1] = Math.max(e[1], s.strain[v]);
  }
}

/** The temperature read at each point (a part's surface's vertices), any read nowhere the hottest read. */
function readAll(v: Float64Array): Float64Array {
  let top = -Infinity;
  for (const x of v) if (x > top) top = x;
  return v.map((x) => (Number.isFinite(x) ? x : Number.isFinite(top) ? top : 20));
}

/** The thermal result of a temperature set for the whole model (temperature:), as the voxels give it: each part at it, against its limit. */
function setThermal(t: number, t0: number, inp: StructuralInput, at: V3): ThermalResult {
  const names = [...new Set(inp.parts.map((p) => p.name))];
  const tmOf = (nm: string) => inp.thermalMaterials![inp.parts.find((p) => p.name === nm)!.material];
  return {
    ambient: t,
    ambientWhy: "the temperature: set for the whole model",
    cooling: "",
    maxTemp: { value: t, at, part: names[0] },
    minTemp: { value: t, at },
    parts: names.map((name) => {
      const tm = tmOf(name);
      const lim = tempLimit(tm, undefined);
      return { name, max: t, mean: t, at, limit: lim.limit, limitWhy: lim.why, material: tm.name, assumed: !!tm.assumed };
    }),
    hotSpots: [],
    sources: [],
    balance: null,
    solve: { iterations: 0, residual: 0, converged: true, ms: 0 },
    refTemp: t0,
  };
}

/** A finer look's mesh sm warmed as the part is (warmOn: its temperatures read at its own nodes), and what that puts on its nodes added into f. */
function warmLook(sm: TetModel, w: Warmed, f: Float64Array) {
  warmOn(sm, w.at, w.tm, w.E, w.t0);
  const g = sm.warmLoad();
  for (let i = 0; i < f.length; i++) f[i] += g[i];
}

/**
 * The temperatures through the inside (on the grid), from the part's mesh m as warmed (w; 0 where none is read), with
 * its utilisation and strain there (inside, as insideFields gives them) at its allowable and stiffness at each.
 */
function warmInside(m: TetModel, w: Warmed, grid: Grid, inside: ReturnType<typeof insideFields>): Float32Array {
  const T = onGrid(m, w.T, grid).values;
  const out = new Float32Array(T.length);
  for (let g = 0; g < T.length; g++) {
    if (!Number.isFinite(T[g])) continue;
    out[g] = T[g];
    const d = warmStrength(w.tm, T[g]);
    if (d >= 1) continue;
    inside.util[g] /= d;
    if (w.tm.softens) inside.strain[g] /= d;
  }
  return out;
}

/** What a warmed study's result says of its temperatures: their range on the surface and the thermal result (the heat study's, or the set temperature's), with the temperature at which there is no thermal stress. */
function warmResult(w: Warmth, inp: StructuralInput, at: V3): Pick<StructuralResult, "thermal"> {
  return { thermal: w.heat?.thermal ? { ...w.heat.thermal, refTemp: w.t0 } : setThermal(w.set ?? w.t0, w.t0, inp, at) };
}

/** A warmed study's ranges of temperature (the heat study's, or the temperatures read on the parts' surfaces: tSurf) and of the current's density (the heat study's). */
function warmRanges(ranges: StructuralResult["ranges"], w: Warmth, tSurf: (Float64Array | null)[]) {
  const t = w.heat?.ranges.temp;
  if (t) ranges.temp = [t[0], t[1]];
  else {
    const r: [number, number] = [Infinity, -Infinity];
    for (const ts of tSurf) if (ts) for (const x of ts) [r[0], r[1]] = [Math.min(r[0], x), Math.max(r[1], x)];
    ranges.temp = Number.isFinite(r[0]) ? r : [w.set ?? w.t0, w.set ?? w.t0];
  }
  const c = w.heat?.ranges.current;
  if (c) ranges.current = [c[0], c[1]];
}

/**
 * An assembly's temperatures through the inside (on the grid, each point's from the part its other fields are: owner;
 * 0 where none is), with its utilisation and strain there at each part's allowable and stiffness at each.
 */
function warmInsideOver(pieces: Piece[], warmed: Warmed[], owner: Int32Array, grid: Grid, inside: { util: Float32Array; strain: Float32Array }): Float32Array {
  const out = new Float32Array(owner.length);
  pieces.forEach((p, i) => {
    if (!owner.includes(i)) return;
    const T = onGrid(p.m, warmed[i].T, grid).values;
    const tm = warmed[i].tm;
    for (let g = 0; g < owner.length; g++) {
      if (owner[g] !== i || !Number.isFinite(T[g])) continue;
      out[g] = T[g];
      const d = warmStrength(tm, T[g]);
      if (d >= 1) continue;
      inside.util[g] /= d;
      if (tm.softens) inside.strain[g] /= d;
    }
  });
  return out;
}
