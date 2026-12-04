// A linear static strength study of one part in quadratic tetrahedra on the part's own shape (step 5.3 of Kerf v2):
// the core in Rust meshes the part's surface (crates/kerf-fe tet: a lattice stuffed to the surface, the part's edges
// and corners kept sharp), the supports and loads go on the mesh's boundary faces (which lie on the part's faces, so
// a load on a face covers all of it), the core solves, and the results are sampled back onto the part's surface. The
// voxel solve (structural.ts) still takes what this does not cover yet: several parts, printed parts, heat, natural
// frequencies, buckling, contacts, bolts, pins, springs, fatigue, large deflection; tetCannot says which.

import { principalPeak, vonMises } from "./element";
import { allowableStress } from "../materials";
import { describeRegion, UNRELIABLE_RESIDUAL, type RegionSpec } from "../spec";
import type { FeCore, TetModel } from "./core";
import { FeaError, shareTorque, type PartField, type Progress, type StructuralInput, type StructuralResult } from "./structural";
import type { ResultVolume } from "./volume";
import type { V3 } from "./voxel";

/** A resolution's element target, in tetrahedra: each of them is about a fifth of a voxel's unknowns (and far closer to the shape). */
export const TETS_PER_TARGET = 5;
/**
 * The lattice's spacing over the element size asked for (resolution: 0.8mm, as the voxels take it): the same count of
 * tetrahedra as TETS_PER_TARGET to a voxel (about twelve to a cube of the spacing), so an element size costs about what
 * it did with voxels and an accuracy check's smaller size refines the lattice by as much.
 */
const LATTICE_PER_SIZE = Math.cbrt(12 / TETS_PER_TARGET);
/** samples of the fields inside, for a section through the result (as many as structural.ts gives at most) */
const INTERIOR_SAMPLES = 200_000;
/** the solid's faces where none are given: neighbouring triangles meeting at more than this, degrees, are on two faces */
const FACE_ANGLE = 30;
/** a part this many tetrahedra or more is not meshed this way (memory) */
const MAX_TETS = 2_500_000;
/** past this turn (1°) the small-deflection answer may not do: the voxel solve checks it with a large-deflection step */
const TURN_LOOK = Math.PI / 180;
const G0 = 9.80665;

/** Why the tetrahedral solve cannot take this study (null: it can). */
export function tetCannot(inp: StructuralInput): string | null {
  if (inp.elements) return `${inp.elements} elements`;
  if (inp.parts.length !== 1) return "more than one part";
  const p = inp.parts[0];
  if (p.print || inp.printed) return "a printed part";
  if (p.beam || p.shell) return "a frame member or wall";
  if (inp.thermal || inp.uniformTemp !== undefined) return "temperatures";
  if (inp.modes || inp.buckling || inp.shake || inp.random) return "natural frequencies or buckling";
  if (inp.drop) return "a drop";
  if (inp.fatigue) return "fatigue";
  if (inp.topology) return "topology optimisation";
  if (inp.touching || inp.preload?.length) return "touching parts or bolts";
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
interface Sel {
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
export function runTet(inp: StructuralInput, core: FeCore, progress: Progress): StructuralResult | null {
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
  const m = core.tet(Float64Array.from(P), Uint32Array.from(I), null, FACE_ANGLE, h, mat.E, mat.nu);
  if (!m) return null;
  try {
    return solveOn(m, inp, t0, h, lo, hi, diag, progress);
  } finally {
    m.drop();
  }
}

function solveOn(m: TetModel, inp: StructuralInput, t0: number, h: number, lo: V3, hi: V3, diag: number, progress: Progress): StructuralResult | null {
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
  // each boundary face's area and outward normal (from its corners)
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
  const P = part.mesh.positions;
  const pad = 0.25 * h + 1e-6 * diag;

  // ---------- regions ----------
  const select = (r: RegionSpec): Sel => {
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
  };

  // ---------- supports ----------
  const held = new Uint8Array(3 * nn);
  const uSet = new Float64Array(3 * nn);
  let moved = false;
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
      loadInfo.push({ kind: "bearing", region: describeRegion(ld.region), at: c, vector: [...ld.f] as V3, magnitude: Math.hypot(...ld.f), area: b.area || sel.area, nodes: sel.nodes.length, axis: b.axis, pressure: b.pressure });
      return;
    } else {
      const ax = norm(ld.axis);
      const pushes = shareTorque(sel.nodes.map(pos), sel.w, [ld.torque * ax[0], ld.torque * ax[1], ld.torque * ax[2]]);
      if (!pushes) throw new FeaError(`Load ${i + 1}: the torque zone sits on its own axis, so it has no lever arm. Put the zone on a surface away from the axis (for example a bore or a flange).`);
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
  const E = inp.accel && Math.hypot(...inp.accel) > 0 ? m.elements() : null;
  if (inp.accel && E) {
    const a = inp.accel;
    const rho = mat.density * 1e-6; // kg/mm³
    const g: V3 = [rho * a[0] * G0, rho * a[1] * G0, rho * a[2] * G0];
    let cm: V3 = [0, 0, 0];
    let mt = 0;
    for (let e = 0; e < info.elements; e++) {
      const q = E.subarray(10 * e, 10 * e + 10);
      const v = tetVolume(X, q[0], q[1], q[2], q[3]);
      for (let k = 0; k < 10; k++) {
        const share = k < 4 ? -v / 20 : v / 5;
        for (let d = 0; d < 3; d++) f[3 * q[k] + d] += g[d] * share;
      }
      for (let k = 0; k < 4; k++) for (let d = 0; d < 3; d++) cm[d] += (rho * v * X[3 * q[k] + d]) / 4;
      mt += rho * v;
    }
    cm = [cm[0] / mt, cm[1] / mt, cm[2] / mt];
    gravity = { vector: [mt * a[0] * G0, mt * a[1] * G0, mt * a[2] * G0], at: cm };
  }
  const applied = sum3(f, null);
  // ---------- solve ----------
  progress("Setting up the solve", 0.1);
  m.hold(held);
  const tSetup = now();
  const b = new Float64Array(3 * nn);
  for (let i = 0; i < 3 * nn; i++) b[i] = held[i] ? 0 : f[i];
  const tol = inp.tol ?? 1e-6;
  const { u, stats } = m.solve(b, moved ? uSet : null, {
    tol,
    maxIter: 1000,
    onIter: (it, rel) => progress("Solving", 0.15 + 0.75 * Math.min(1, Math.log(rel) / Math.log(tol)), { iter: it, residual: rel }),
  });
  const tSolve = now();
  if (!(stats.residual <= UNRELIABLE_RESIDUAL)) return null;
  // a part that turns more than a degree may want large deflection: the voxel solve checks and solves it so
  if (inp.large !== false && m.turn(u) > TURN_LOOK) return null;
  // ---------- reactions ----------
  const Ku = m.apply(u);
  const reaction = sum3(Ku, held, f);
  inp.supports.forEach((_, si) => {
    const R: V3 = [0, 0, 0];
    const sel = supportSel[si];
    for (const n of sel.held.keys()) for (let d = 0; d < 3; d++) if (held[3 * n + d]) R[d] += Ku[3 * n + d] - f[3 * n + d];
    supportInfo[si].reaction = R;
  });
  const appliedMag = Math.hypot(...applied) || 1;
  const equilibrium = Math.hypot(applied[0] + reaction[0], applied[1] + reaction[1], applied[2] + reaction[2]) / appliedMag;
  // ---------- stresses, and onto the part's surface, the probes and the inside ----------
  progress("Stresses", 0.92);
  const allow = allowableStress(mat, inp.cycles);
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
  const after = m.after(u, from, 2 * h, nearCell(X, from, 2 * h), allow.value, hooke, pts);
  const { vm, sf: sfN, near: nearBC, samples } = after;
  const { iE, strainPeak } = largestStrain(after.size, after.big, (nodes) => m.stressRows(nodes), hooke);
  const { iD, dMax } = largestMove(u, after.moved, after.movedFirst, nn);
  const [iS, iF, iA, iFA] = [after.top, after.least, after.topAway, after.leastAway];
  // hot spots: the highest-stress surface nodes, spread apart
  const cand = hotCandidates(F, nf, vm, 0.3 * vm[iS], nn);
  const spots: number[] = [];
  for (const n of cand) {
    if (spots.length >= 3) break;
    const p = pos(n);
    if (spots.every((s) => dist(pos(s), p) > Math.max(6 * h, 0.12 * diag))) spots.push(n);
  }
  const safetyAt = (n: number) => ({ value: sfN[n], at: pos(n), mode: "yield" as const, allowable: allow.value, material: mat.name });
  const { disp, stress, strain, safety, ranges } = surfaceFields(samples, nv, allow.value, hooke);
  // the node maxima are the reported values; keep the colour scale consistent with them (as structural.ts does)
  ranges.stress[1] = Math.max(ranges.stress[1], vm[iS]);
  ranges.disp[1] = Math.max(ranges.disp[1], dMax);
  const parts: PartField[] = [{ id: part.id, name: part.name, positions: Float32Array.from(PF), normals: part.normals ?? null, indices: part.mesh.indices, disp, stress, strain, safety }];
  const probes = inp.probes?.map((_, k) => {
    const o = 10 * (nv + k);
    return samples[o] ? { stress: Array.from(samples.subarray(o + 4, o + 10)), disp: [samples[o + 1], samples[o + 2], samples[o + 3]] as V3 } : null;
  });
  // the fields inside, for a section through the result: each sample from the element it is in, or from the nearest
  // within a couple of elements, which carries them a little way past the surface so the cut face blends cleanly up to it
  const interior: ResultVolume = { origin: grid.origin, step: grid.step, n: grid.n, ...insideFields(samples, 10 * (nv + probeAt.length), nGrid, allow.value, hooke) };
  const warnings: string[] = [];
  if (stats.residual > tol * 10) warnings.push(`The solve stopped at a residual of ${stats.residual.toExponential(1)}, short of the ${tol.toExponential(0)} asked for: the answers are rough.`);
  if (info.missedCorners > 0) warnings.push(`${info.missedCorners} of the part's corners could not be kept sharp in the mesh without flattening an element; stresses right at them are rough.`);
  const freeDofs = countFree(held);
  const tEnd = now();
  progress("Done", 1);
  const safetyNearBC = !!nearBC[iF];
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
      ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tEnd - tSolve, total: tEnd - t0 },
      core: true,
      ...(m.threads > 1 ? { threads: m.threads } : {}),
    },
    maxDisp: { value: dMax, at: pos(iD) },
    maxStress: { value: vm[iS], at: pos(iS), nearBoundary: !!nearBC[iS], away: iA >= 0 ? { value: vm[iA], at: pos(iA) } : null },
    maxStrain: { value: strainPeak, at: pos(iE) },
    minSafety: { ...safetyAt(iF), nearBoundary: safetyNearBC, away: safetyNearBC && iFA >= 0 ? safetyAt(iFA) : null },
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
    materials: inp.materials.map((mm) => {
      const a = allowableStress(mm, inp.cycles);
      return { name: mm.name, E: mm.E, yield: mm.yield, allowable: a.value, basis: a.basis, layerFactor: mm.layerFactor, assumed: !!mm.assumed };
    }),
  };
}

// The loops over every node, every surface vertex and every sample after the solve, each in a function of its own: a
// browser moves a long loop to its fast code while it runs only within a small function (in one as long as solveOn
// that takes much of the loop), and the numbers come out the same either way.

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
function largestStrain(size: Float64Array, big: number, rows: (nodes: number[]) => Float64Array, k: Hooke) {
  const floor = Math.abs(Math.fround(strainOf(rows([big]), 0, k)));
  const cand = [0];
  for (let n = 1; n < size.length; n++) if (size[n] * 1.0001 >= floor) cand.push(n);
  const S = rows(cand);
  let iE = 0;
  let peak = Math.fround(strainOf(S, 0, k));
  for (let i = 1; i < cand.length; i++) {
    const e = Math.fround(strainOf(S, 6 * i, k));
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
function gridPoints(pts: Float64Array, o: number, grid: { origin: V3; step: V3; n: [number, number, number] }) {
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

/** A regular grid over the part's box for the fields inside: about INTERIOR_SAMPLES samples, none closer than a third of the lattice's spacing. */
function interiorGrid(lo: V3, hi: V3, h: number): { origin: V3; step: V3; n: [number, number, number] } {
  const ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const s = Math.max(Math.cbrt((ext[0] * ext[1] * ext[2]) / INTERIOR_SAMPLES), h / 3);
  const n = ext.map((e) => Math.max(2, Math.round(e / s) + 1)) as [number, number, number];
  return { origin: [...lo] as V3, step: [ext[0] / (n[0] - 1), ext[1] / (n[1] - 1), ext[2] / (n[2] - 1)], n };
}

/** A bearing load on a bore or shaft (a cylinder zone): the radial share spread with a cosine over the half it presses on, the axial share evenly (as structural.ts spreads it). */
function bearing(ld: Extract<StructuralInput["loads"][number], { t: "bearing" }>, i: number, sel: Sel, pos: (n: number) => V3, f: Float64Array): { area: number; axis: V3; pressure: number } {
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
  if (frL > 1e-12) {
    const fd: V3 = [fr[0] / frL, fr[1] / frL, fr[2] / frL];
    const cosOf = rows.map((r) => Math.max(0, -side * dot(r.rho, fd)));
    let sum = 0;
    rows.forEach((r, j) => (sum += sel.w[r.q] * cosOf[j] * cosOf[j]));
    if (!(sum > 0)) throw new FeaError(`Load ${i + 1}: the bearing zone has no surface facing the load. Check the zone's axis and the load's direction.`);
    peak = frL / sum;
    const got: V3 = [0, 0, 0];
    let wsum = 0;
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
    const miss: V3 = [fr[0] - got[0], fr[1] - got[1], fr[2] - got[2]];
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
  return { area: loadedArea, axis: ax, pressure: peak > 0 ? (4 * frL) / (Math.PI * z.d * len) : 0 };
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
function surfaceVolume(P: ArrayLike<number>, I: ArrayLike<number>): number {
  let v = 0;
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = 3 * I[t],
      b = 3 * I[t + 1],
      c = 3 * I[t + 2];
    v += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return v / 6;
}

function tetVolume(X: Float64Array, a: number, b: number, c: number, d: number): number {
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
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
