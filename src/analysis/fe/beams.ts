// Frames as beams. Each member is a line of 3D beam elements (bending both ways with shear, stretching and twisting)
// through the joints where the members meet, joined rigidly as welds and well-made bracket joints are. That is quick
// and exact for slender members, where small cubes would have to be tiny to follow a 2 mm wall. The results are drawn
// on the members' real shapes: each point moves with the beam's bending shape and turn, and its stress comes from the
// section forces (stretch, bending both ways, twist and shear) at that point of the section.
//
// Joints: a member whose end lies on another member's line (at its end: a corner; part way along: a tee) is joined
// to it there; ends that land on another member's face are carried to its centre line.
//
// With solid parts (mixed.ts, beamSteps): the members are joined to the solids where they rest on them, each node
// there following the solid as a rigid body fitted to its section's outline (crates/kerf-fe tet::walls). A member
// pushed into a socket or through a bore gets nodes where it goes in and along the stretch it is in, so the part holds
// it over that length; members pushed into one part (a connector) are joined through it, not to each other.

import type { BeamSection } from "../../lang/frames";
import { allowableStress, type MechMaterial } from "../materials";
import { describeRegion, type RegionSpec } from "../spec";
import type { ShellCore, WallSpot } from "./core";
import { ShellFallback, type MemberTie, type WallAnswer, type WallAsk } from "./shells";
import { feCoreNow } from "./solver";
import { TriBVH } from "./shellMesh";
import { FeaError, type BucklingResult, type PartField, type Progress, type SafetyAt, type StructuralInput, type StructuralResult } from "./structural";
import type { V3 } from "./voxel";

const G0 = 9.80665;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** A frame member as a beam: the line it was drawn on, its section's own axes across it, and its section. */
export interface BeamMember {
  a: V3;
  b: V3;
  u: V3;
  v: V3;
  section: BeamSection;
  /** where its material runs along the line, mm from a (it may stop short of a joint, against another member's face) */
  span?: [number, number];
}

export interface BeamMemberResult {
  part: string;
  /** between its end joints, mm */
  length: number;
  /** axial force of the larger size along it, N: positive pulls (tension), negative pushes (compression) */
  axial: number;
  /** largest shear force, N */
  shear: number;
  /** largest twisting moment, N·mm */
  torque: number;
  /** largest bending moment, N·mm */
  moment: number;
  /** peak von Mises stress in the member, MPa, and where */
  stress: number;
  at: V3;
  safety: number;
}

export interface BeamResult {
  members: BeamMemberResult[];
  elements: number;
  nodes: number;
  /** points where two or more members are joined */
  joints: number;
  /** the lowest buckling factor of the loads as given, and the member that moves most in that shape */
  buckling?: { factor: number; member: string };
  /** how the frame was modelled, in words */
  notes: string[];
}

// ---------------------------------------------------------------- small vectors

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const AXIS = ["X", "Y", "Z"];

// ---------------------------------------------------------------- the model

interface Mem {
  part: number;
  name: string;
  group?: string;
  a: V3;
  b: V3;
  L: number;
  /** where its material runs along its line from a (0 to L unless it stops short of a joint or runs past one) */
  s0: number;
  s1: number;
  d: V3;
  u: V3;
  v: V3;
  sec: BeamSection;
  mat: number;
  E: number;
  G: number;
  /** kg/mm³ */
  rho: number;
  /** principal axes across the member: y' = ca·u + sa·v, z' = −sa·u + ca·v; Iy = ∫z'² dA, Iz = ∫y'² dA */
  ca: number;
  sa: number;
  Iy: number;
  Iz: number;
  /** the centroid in principal coordinates */
  cy: number;
  cz: number;
  /** half the section's extent along y' and z' from the centroid, for the shear spread */
  hy: number;
  hz: number;
  /** the section's outline points (y', z') from the centroid, where bending stress peaks */
  corners: [number, number][];
  size: number;
  els: number[];
}

interface Elem {
  m: number;
  n0: number;
  n1: number;
  /** its ends, and from its nodes to them (a rigid link where a member stops short of the joint it is joined at) */
  p0: V3;
  p1: V3;
  o0: V3 | null;
  o1: V3 | null;
  L: number;
  /** local axes: x along it, y and z the section's principal axes */
  ex: V3;
  ey: V3;
  ez: V3;
}

/** The section's outline across the member in its own (u, v), for where stresses peak. */
function outline(sec: BeamSection): [number, number][] {
  const { w, h } = sec;
  if (sec.round) {
    const out: [number, number][] = [];
    for (let i = 0; i < 16; i++) out.push([(w / 2) * Math.cos((i * Math.PI) / 8), (w / 2) * Math.sin((i * Math.PI) / 8)]);
    return out;
  }
  if (sec.kind === "angle") {
    const t = sec.t ?? 0;
    const x0 = -w / 2,
      y0 = -h / 2;
    return [
      [x0, y0],
      [w / 2, y0],
      [w / 2, y0 + t],
      [x0 + t, y0 + t],
      [x0 + t, h / 2],
      [x0, h / 2],
    ];
  }
  return [
    [-w / 2, -h / 2],
    [w / 2, -h / 2],
    [w / 2, h / 2],
    [-w / 2, h / 2],
  ];
}

/** How far a member reaches from its centre line in direction dir (across it). */
function reachOf(m: Mem, dir: V3): number {
  if (m.sec.round) return (m.sec.w / 2) * len(sub(dir, scale(m.d, dot(dir, m.d))));
  return (Math.abs(dot(dir, m.u)) * m.sec.w) / 2 + (Math.abs(dot(dir, m.v)) * m.sec.h) / 2;
}

// ---------------------------------------------------------------- element matrices

/** The 12 × 12 stiffness of a beam element in its own axes (DOFs per end: ux uy uz rx ry rz), shear included. */
function localK(m: Mem, L: number): Float64Array {
  const k = new Float64Array(144);
  const s = m.sec;
  const set = (i: number, j: number, v: number) => {
    k[12 * i + j] = v;
    k[12 * j + i] = v;
  };
  const EA = (m.E * s.A) / L,
    GJ = (m.G * s.J) / L;
  set(0, 0, EA);
  set(0, 6, -EA);
  set(6, 6, EA);
  set(3, 3, GJ);
  set(3, 9, -GJ);
  set(9, 9, GJ);
  const As = Math.max(1e-9, s.kappa * s.A);
  // bending that moves it along y (turning about z): Iz
  {
    const ph = (12 * m.E * m.Iz) / (m.G * As * L * L);
    const c = (m.E * m.Iz) / (1 + ph);
    const a = (12 * c) / L ** 3,
      b = (6 * c) / L ** 2,
      cc = ((4 + ph) * c) / L,
      d = ((2 - ph) * c) / L;
    set(1, 1, a);
    set(1, 5, b);
    set(1, 7, -a);
    set(1, 11, b);
    set(5, 5, cc);
    set(5, 7, -b);
    set(5, 11, d);
    set(7, 7, a);
    set(7, 11, -b);
    set(11, 11, cc);
  }
  // bending that moves it along z (turning about y): Iy
  {
    const ph = (12 * m.E * m.Iy) / (m.G * As * L * L);
    const c = (m.E * m.Iy) / (1 + ph);
    const a = (12 * c) / L ** 3,
      b = (6 * c) / L ** 2,
      cc = ((4 + ph) * c) / L,
      d = ((2 - ph) * c) / L;
    set(2, 2, a);
    set(2, 4, -b);
    set(2, 8, -a);
    set(2, 10, -b);
    set(4, 4, cc);
    set(4, 8, b);
    set(4, 10, d);
    set(8, 8, a);
    set(8, 10, b);
    set(10, 10, cc);
  }
  return k;
}

/** The geometric (stress) stiffness of an element carrying axial force N (positive in tension), in its own axes. */
function localKg(m: Mem, L: number, N: number): Float64Array {
  const k = new Float64Array(144);
  const set = (i: number, j: number, v: number) => {
    k[12 * i + j] = v;
    k[12 * j + i] = v;
  };
  const g = N / (30 * L);
  set(1, 1, 36 * g);
  set(1, 5, 3 * L * g);
  set(1, 7, -36 * g);
  set(1, 11, 3 * L * g);
  set(5, 5, 4 * L * L * g);
  set(5, 7, -3 * L * g);
  set(5, 11, -L * L * g);
  set(7, 7, 36 * g);
  set(7, 11, -3 * L * g);
  set(11, 11, 4 * L * L * g);
  set(2, 2, 36 * g);
  set(2, 4, -3 * L * g);
  set(2, 8, -36 * g);
  set(2, 10, -3 * L * g);
  set(4, 4, 4 * L * L * g);
  set(4, 8, 3 * L * g);
  set(4, 10, -L * L * g);
  set(8, 8, 36 * g);
  set(8, 10, 3 * L * g);
  set(10, 10, 4 * L * L * g);
  const t = (N * (m.Iy + m.Iz)) / (m.sec.A * L);
  set(3, 3, t);
  set(3, 9, -t);
  set(9, 9, t);
  return k;
}

/** T k Tᵀ … the element matrix in world axes: each 3 × 3 block Λᵀ k Λ, with Λ's rows the element's own axes. */
function toWorld(kl: Float64Array, e: Elem): Float64Array {
  const R = [e.ex, e.ey, e.ez];
  const out = new Float64Array(144);
  for (let bi = 0; bi < 4; bi++)
    for (let bj = 0; bj < 4; bj++) {
      // block (bi, bj): Σ_pq R[p][i] k[p][q] R[q][j]
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) {
          let s = 0;
          for (let p = 0; p < 3; p++) {
            const rpi = R[p][i];
            if (rpi === 0) continue;
            for (let q = 0; q < 3; q++) s += rpi * kl[12 * (3 * bi + p) + 3 * bj + q] * R[q][j];
          }
          out[12 * (3 * bi + i) + 3 * bj + j] = s;
        }
    }
  return e.o0 || e.o1 ? linked(out, e) : out;
}

/** −[o]×, so that θ × o = M θ: an end's move from its node's move and turn across the link o */
const crossM = (o: V3) => [0, o[2], -o[1], -o[2], 0, o[0], o[1], -o[0], 0];

/** Tᵀ K T, with T the rigid links from the element's nodes to its ends: u_end = u + θ × o, θ_end = θ. */
function linked(k: Float64Array, e: Elem): Float64Array {
  const kt = Float64Array.from(k);
  const ends: [number, number[]][] = [];
  if (e.o0) ends.push([0, crossM(e.o0)]);
  if (e.o1) ends.push([6, crossM(e.o1)]);
  // K T: the columns of each end's turns take its moves' columns through M
  for (const [b, M] of ends)
    for (let i = 0; i < 12; i++)
      for (let j = 0; j < 3; j++) kt[12 * i + b + 3 + j] += k[12 * i + b] * M[j] + k[12 * i + b + 1] * M[3 + j] + k[12 * i + b + 2] * M[6 + j];
  // Tᵀ (K T): and the rows the same
  const out = Float64Array.from(kt);
  for (const [b, M] of ends)
    for (let j = 0; j < 12; j++)
      for (let i = 0; i < 3; i++) out[12 * (b + 3 + i) + j] += M[i] * kt[12 * b + j] + M[3 + i] * kt[12 * (b + 1) + j] + M[6 + i] * kt[12 * (b + 2) + j];
  return out;
}

/** World displacements of an element's ends (12) into its own axes. */
function toLocal(e: Elem, dw: ArrayLike<number>, out: Float64Array) {
  const R = [e.ex, e.ey, e.ez];
  const w = e.o0 || e.o1 ? Float64Array.from(dw) : dw;
  for (const [b, o] of [
    [0, e.o0],
    [6, e.o1],
  ] as [number, V3 | null][])
    if (o) {
      // the end moves with its node and the node's turn across the link
      const t: V3 = [dw[b + 3], dw[b + 4], dw[b + 5]];
      const c = cross(t, o);
      for (let k = 0; k < 3; k++) (w as Float64Array)[b + k] += c[k];
    }
  for (let b = 0; b < 4; b++)
    for (let p = 0; p < 3; p++) out[3 * b + p] = R[p][0] * w[3 * b] + R[p][1] * w[3 * b + 1] + R[p][2] * w[3 * b + 2];
}

// ---------------------------------------------------------------- the skyline solver

/** A symmetric matrix stored by columns down to the diagonal, from each column's first non-zero row (a profile). */
class Skyline {
  readonly diag: Int32Array;
  readonly top: Int32Array;
  readonly a: Float64Array;
  constructor(readonly n: number, top: Int32Array) {
    this.top = top;
    this.diag = new Int32Array(n);
    let at = -1;
    for (let j = 0; j < n; j++) {
      at += j - top[j] + 1;
      this.diag[j] = at;
    }
    this.a = new Float64Array(at + 1);
  }
  /** add v at (i, j), i ≤ j */
  add(i: number, j: number, v: number) {
    if (i > j) [i, j] = [j, i];
    this.a[this.diag[j] - (j - i)] += v;
  }
  get(i: number, j: number): number {
    if (i > j) [i, j] = [j, i];
    if (i < this.top[j]) return 0;
    return this.a[this.diag[j] - (j - i)];
  }
  /** y = A x */
  mul(x: Float64Array, y: Float64Array) {
    y.fill(0);
    const { a, diag, top } = this;
    for (let j = 0; j < this.n; j++) {
      const dj = diag[j];
      let s = a[dj] * x[j];
      for (let i = top[j]; i < j; i++) {
        const v = a[dj - (j - i)];
        s += v * x[i];
        y[i] += v * x[j];
      }
      y[j] += s;
    }
  }
  /** LDLᵀ in place; the first equation whose pivot vanishes (the structure can move there freely), or -1 */
  factor(): number {
    const { a, diag, top } = this;
    let big = 0;
    for (let j = 0; j < this.n; j++) big = Math.max(big, Math.abs(a[diag[j]]));
    for (let j = 0; j < this.n; j++) {
      const tj = top[j],
        dj = diag[j];
      const orig = a[dj];
      for (let i = tj + 1; i < j; i++) {
        const ti = top[i],
          di = diag[i];
        const k0 = Math.max(ti, tj);
        let s = 0;
        for (let k = k0; k < i; k++) s += a[di - (i - k)] * a[dj - (j - k)];
        a[dj - (j - i)] -= s;
      }
      let s = 0;
      for (let i = tj; i < j; i++) {
        const g = a[dj - (j - i)];
        const l = g / a[diag[i]];
        s += l * g;
        a[dj - (j - i)] = l;
      }
      a[dj] -= s;
      if (!(a[dj] > 1e-9 * Math.max(orig, 1e-30)) || a[dj] < 1e-14 * big) return j;
    }
    return -1;
  }
  /** solve with the factors, in place */
  solve(b: Float64Array) {
    const { a, diag, top, n } = this;
    for (let j = 0; j < n; j++) {
      const dj = diag[j];
      let s = 0;
      for (let k = top[j]; k < j; k++) s += a[dj - (j - k)] * b[k];
      b[j] -= s;
    }
    for (let j = 0; j < n; j++) b[j] /= a[diag[j]];
    for (let j = n - 1; j >= 0; j--) {
      const dj = diag[j],
        bj = b[j];
      for (let k = top[j]; k < j; k++) b[k] -= a[dj - (j - k)] * bj;
    }
  }
}

/** Nodes in reverse Cuthill–McKee order, so the profile stays narrow. */
function rcm(nn: number, adj: number[][]): number[] {
  const order: number[] = [];
  const seen = new Uint8Array(nn);
  const deg = adj.map((a) => a.length);
  const byDeg = [...Array(nn).keys()].sort((a, b) => deg[a] - deg[b]);
  for (const start of byDeg) {
    if (seen[start]) continue;
    // a far node of this piece to start from
    let s = start;
    for (let pass = 0; pass < 2; pass++) {
      const lvl = new Int32Array(nn).fill(-1);
      lvl[s] = 0;
      const q = [s];
      for (let h = 0; h < q.length; h++) for (const t of adj[q[h]]) if (lvl[t] < 0) (lvl[t] = lvl[q[h]] + 1), q.push(t);
      const far = q[q.length - 1];
      if (far === s) break;
      s = far;
    }
    const q = [s];
    seen[s] = 1;
    for (let h = 0; h < q.length; h++) {
      const next = adj[q[h]].filter((t) => !seen[t]).sort((x, y) => deg[x] - deg[y]);
      for (const t of next) {
        seen[t] = 1;
        q.push(t);
      }
    }
    order.push(...q);
  }
  return order.reverse();
}

/** Eigenvalues and vectors of a small symmetric matrix (Jacobi rotations); vectors as columns of V (row-major). */
function jacobi(A: Float64Array, n: number): { val: number[]; V: Float64Array } {
  const a = Float64Array.from(A);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] ** 2;
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const th = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1),
          s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p],
            akq = a[k * n + q];
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k],
            aqk = a[q * n + k];
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k * n + p],
            vkq = V[k * n + q];
          V[k * n + p] = c * vkp - s * vkq;
          V[k * n + q] = s * vkp + c * vkq;
        }
      }
  }
  return { val: [...Array(n).keys()].map((i) => a[i * n + i]), V };
}

// ---------------------------------------------------------------- with solid parts

/**
 * Points (u, v) across a member's section where it may rest on a solid part: its outline with the middles of its
 * sides (16 round it where it is round), its bore's for a tube or box (a spigot pushed into it), and its middle where
 * it is solid there (a member standing on a face).
 */
function footprintOf(s: BeamSection): [number, number][] {
  const out: [number, number][] = [];
  const ring = (r: number) => {
    for (let i = 0; i < 16; i++) out.push([r * Math.cos((i * Math.PI) / 8), r * Math.sin((i * Math.PI) / 8)]);
  };
  const poly = (P: [number, number][]) =>
    P.forEach((p, i) => {
      const q = P[(i + 1) % P.length];
      out.push(p, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
    });
  const t = s.t ?? 0;
  if (s.round) {
    ring(s.w / 2);
    if (s.kind === "tube" && t > 0 && 2 * t < s.w) ring(s.w / 2 - t);
    else out.push([s.c[0], s.c[1]]);
    return out;
  }
  poly(outline(s));
  if (s.kind === "box" && t > 0 && 2 * t < Math.min(s.w, s.h)) {
    const a = s.w / 2 - t,
      b = s.h / 2 - t;
    poly([
      [-a, -b],
      [a, -b],
      [a, b],
      [-a, b],
    ]);
  } else if (s.kind !== "angle") out.push([s.c[0], s.c[1]]);
  return out;
}

/** The length round a section's outline, mm. */
function perimeterOf(s: BeamSection): number {
  if (s.round) return Math.PI * s.w;
  const P = outline(s);
  return P.reduce((t, p, i) => t + Math.hypot(P[(i + 1) % P.length][0] - p[0], P[(i + 1) % P.length][1] - p[1]), 0);
}

/** How many of a footprint's points (from footprintOf) are on its outline, the rest on its bore or in its middle. */
const outerOf = (s: BeamSection) => (s.round ? 16 : 2 * outline(s).length);

/**
 * Stations from a to b: d0 apart at both ends, each step half as long again as the one before toward the middle, to
 * dmax at most (64 stations at most, the middle then evenly).
 */
function graded(a: number, b: number, d0: number, dmax: number): number[] {
  const lo = [a],
    hi = [b];
  let d = Math.max(1e-6, Math.min(d0, dmax));
  while (hi[hi.length - 1] - lo[lo.length - 1] > 2 * d && lo.length + hi.length < 64) {
    lo.push(lo[lo.length - 1] + d);
    hi.push(hi[hi.length - 1] - d);
    d = Math.min(dmax, 1.5 * d);
  }
  const x = lo[lo.length - 1],
    y = hi[hi.length - 1];
  const n = Math.max(1, Math.round((y - x) / d));
  for (let i = 1; i < n; i++) lo.push(x + ((y - x) * i) / n);
  return [...lo, ...hi.reverse()];
}

/** A section's material as rectangles (u0, v0, u1, v1) across the member: a box's four sides, an angle's two legs. */
function rectsOf(s: BeamSection): [number, number, number, number][] {
  const a = s.w / 2,
    b = s.h / 2,
    t = s.t ?? 0;
  if (s.kind === "box" && t > 0 && 2 * t < Math.min(s.w, s.h))
    return [
      [-a, -b, a, -b + t],
      [-a, b - t, a, b],
      [-a, -b + t, -a + t, b - t],
      [a - t, -b + t, a, b - t],
    ];
  if (s.kind === "angle" && t > 0 && t < Math.min(s.w, s.h))
    return [
      [-a, -b, a, -b + t],
      [-a, -b + t, -a + t, b],
    ];
  return [[-a, -b, a, b]];
}

/**
 * A member's section filled with points (u, v) about `step` apart (further where that would make more than `most`),
 * and each one's weight: where the member's end stands on a solid's face, the force it brings spreads over them as
 * the weights go. The points are closer than the solid's elements, so that they spread it as a pressure would, where a
 * few points far apart would each press a dimple into the solid (a tube on a block: 32 points round its outline 2.3%
 * softer than all solid, these 0.2%). Each weighs the area it stands for, more toward the section's edges as a bonded
 * end carries its load (a stiff punch's pressure, 1/√(δ(2b − δ)) at δ from the nearest edge, b at most): spread as the
 * member's stress is along it, a solid bar's end on a block came out 2.0% softer than all solid, this way 0.8%, most
 * of that the beam's own (alone, held at its end, 0.6%).
 */
function sectionPoints(s: BeamSection, step: number, most: number): { pts: [number, number][]; w: number[] } {
  const t = s.t ?? 0;
  const ro = s.w / 2,
    ri = s.round && s.kind === "tube" && t > 0 && 2 * t < s.w ? ro - t : 0;
  const pts: [number, number][] = [],
    w: number[] = [];
  for (let tries = 0; tries < 4; tries++) {
    pts.length = 0;
    w.length = 0;
    if (s.round) {
      const nr = Math.max(1, Math.ceil((ro - ri) / step));
      for (let i = 0; i < nr; i++) {
        const r = ri + ((i + 0.5) * (ro - ri)) / nr;
        const nt = Math.max(8, Math.ceil((2 * Math.PI * r) / step));
        for (let k = 0; k < nt; k++) {
          const a = (2 * Math.PI * (k + 0.5 * (i % 2))) / nt;
          pts.push([r * Math.cos(a), r * Math.sin(a)]);
          w.push((2 * Math.PI * r * (ro - ri)) / nr / nt);
        }
      }
    } else
      for (const [u0, v0, u1, v1] of rectsOf(s)) {
        const nu = Math.max(1, Math.ceil((u1 - u0) / step)),
          nv = Math.max(1, Math.ceil((v1 - v0) / step));
        for (let i = 0; i < nu; i++)
          for (let k = 0; k < nv; k++) {
            pts.push([u0 + ((i + 0.5) * (u1 - u0)) / nu, v0 + ((k + 0.5) * (v1 - v0)) / nv]);
            w.push(((u1 - u0) * (v1 - v0)) / (nu * nv));
          }
      }
    if (pts.length <= most) break;
    step *= 1.05 * Math.sqrt(pts.length / most);
  }
  // each point's distance from the section's nearest edge: its outline's or its bore's
  const loops: [number, number][][] = s.round ? [] : [outline(s)];
  if (!s.round && s.kind === "box" && t > 0 && 2 * t < Math.min(s.w, s.h)) {
    const a = s.w / 2 - t,
      b = s.h / 2 - t;
    loops.push([
      [-a, -b],
      [a, -b],
      [a, b],
      [-a, b],
    ]);
  }
  const edge = pts.map(([u, v]) => {
    if (s.round) {
      const r = Math.hypot(u, v);
      return ri > 0 ? Math.min(ro - r, r - ri) : ro - r;
    }
    let d = Infinity;
    for (const P of loops)
      P.forEach((a, i) => {
        const b = P[(i + 1) % P.length];
        const dx = b[0] - a[0],
          dy = b[1] - a[1];
        const q = Math.max(0, Math.min(1, ((u - a[0]) * dx + (v - a[1]) * dy) / (dx * dx + dy * dy)));
        d = Math.min(d, Math.hypot(u - a[0] - q * dx, v - a[1] - q * dy));
      });
    return d;
  });
  const b = edge.reduce((x, d) => Math.max(x, d), 0);
  if (b > 0) edge.forEach((d, i) => (w[i] /= Math.sqrt(Math.max(1e-9, (d * (2 * b - d)) / (b * b)))));
  return { pts, w };
}

/**
 * Points over a member's sides for `len` mm along it (u, v, and how far along), its outline's and its bore's (a
 * tube's or a box's), about `step` apart (further where that would make more than `most`), and the area each stands
 * for (mm²): where the member is pushed into a socket, through a bore or onto a spigot, or lies along a face, the
 * part holds it over its side as a pressure would (those of the points that rest on the part).
 */
function sidePoints(s: BeamSection, len: number, step: number, most: number): { pts: [number, number, number][]; w: number[] } {
  const t = s.t ?? 0;
  const rings: number[] = [];
  const loops: [number, number][][] = [];
  if (s.round) {
    rings.push(s.w / 2);
    if (s.kind === "tube" && t > 0 && 2 * t < s.w) rings.push(s.w / 2 - t);
  } else {
    loops.push(outline(s));
    if (s.kind === "box" && t > 0 && 2 * t < Math.min(s.w, s.h)) {
      const a = s.w / 2 - t,
        b = s.h / 2 - t;
      loops.push([
        [-a, -b],
        [a, -b],
        [a, b],
        [-a, b],
      ]);
    }
  }
  const pts: [number, number, number][] = [],
    w: number[] = [];
  for (let tries = 0; tries < 4; tries++) {
    pts.length = 0;
    w.length = 0;
    const nx = Math.max(1, Math.ceil(len / step));
    const put = (u: number, v: number, dl: number) => {
      for (let j = 0; j < nx; j++) {
        pts.push([u, v, ((j + 0.5) * len) / nx]);
        w.push((dl * len) / nx);
      }
    };
    for (const r of rings) {
      const nt = Math.max(8, Math.ceil((2 * Math.PI * r) / step));
      for (let k = 0; k < nt; k++) put(r * Math.cos((2 * Math.PI * k) / nt), r * Math.sin((2 * Math.PI * k) / nt), (2 * Math.PI * r) / nt);
    }
    for (const P of loops)
      P.forEach((p, i) => {
        const q = P[(i + 1) % P.length];
        const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const n = Math.max(1, Math.ceil(L / step));
        for (let k = 0; k < n; k++) put(p[0] + ((k + 0.5) * (q[0] - p[0])) / n, p[1] + ((k + 0.5) * (q[1] - p[1])) / n, L / n);
      });
    if (pts.length <= most) break;
    step *= 1.05 * Math.sqrt(pts.length / most);
  }
  return { pts, w };
}

/**
 * Where each member runs into the solid parts: the stretches along it (mm from a, within its material) where its
 * section rests on a solid's side, pushed into a socket or through a bore, onto a spigot, lying along a face or
 * inside a part; which of its ends are in one (2 a member: its outline or its bore held all round there); and how far
 * each lies along a solid's side without being held all round there (mm). Each point is asked where it rests
 * (WallAsk probe) with its way along the member, so a member that only stops against a face rests there at its end
 * alone. `near` says which stations are worth asking about (near a solid at all).
 */
function* runsInSolids(
  mems: Mem[],
  near: (m: Mem, s: number) => boolean,
): Generator<WallAsk, { runs: [number, number][][]; inserted: Uint8Array; hOf: number[]; along: number[] }, WallAnswer> {
  const nm = mems.length;
  const runs: [number, number][][] = mems.map(() => []);
  const inserted = new Uint8Array(2 * nm);
  const hOf = mems.map(() => Infinity);
  const along = mems.map(() => 0);
  const foot = mems.map((m) => footprintOf(m.sec));
  /** each (member, s) asked about: 1 where it rests on a solid's side, 2 where held all round there as well */
  function* rests(list: [number, number][]): Generator<WallAsk, Uint8Array | null, WallAnswer> {
    const P: number[] = [],
      W: number[] = [];
    for (const [mi, s] of list) {
      const m = mems[mi];
      const c = add(m.a, scale(m.d, s));
      for (const [pu, pv] of foot[mi]) {
        for (let k = 0; k < 3; k++) P.push(c[k] + pu * m.u[k] + pv * m.v[k]);
        W.push(m.d[0], m.d[1], m.d[2]);
      }
    }
    if (!P.length) return new Uint8Array(0);
    const got = yield { t: "probe", pts: Float64Array.from(P), ways: Float64Array.from(W) };
    if (!("seats" in got)) throw new Error("the mixed study answered where the members rest with something else");
    const r = got.seats;
    if (!r) return null;
    const hs = got.h ?? [];
    const out = new Uint8Array(list.length);
    let o = 0;
    list.forEach(([mi], i) => {
      const d = mems[mi].d;
      const outer = outerOf(mems[mi].sec);
      let onOuter = 0,
        onInner = 0;
      for (let k = 0; k < foot[mi].length; k++, o++) {
        if (r[5 * o] < 0) continue;
        hOf[mi] = Math.min(hOf[mi], hs[r[5 * o]] ?? Infinity);
        const n: V3 = [r[5 * o + 2], r[5 * o + 3], r[5 * o + 4]];
        // on a face along the member (a bore's, a spigot's, a face it lies on), or inside a part
        if (Math.abs(dot(n, d)) >= 0.5 && len(n) > 0) continue;
        if (k < outer) onOuter++;
        else onInner++;
      }
      const inner = foot[mi].length - outer;
      out[i] = onOuter + onInner === 0 ? 0 : 2 * onOuter >= outer || (inner > 1 && 2 * onInner >= inner) ? 2 : 1;
    });
    return out;
  }
  // each member sampled along its material, then the edges of the stretches it rests over found finer (twice, an
  // eighth at a time)
  const samples = mems.map((m) => {
    const step = Math.min(5, Math.max(0.5, m.size / 4));
    const n = Math.max(2, Math.ceil((m.s1 - m.s0) / step) + 1);
    return Array.from({ length: n }, (_, i) => m.s0 + ((m.s1 - m.s0) * i) / (n - 1));
  });
  const asked: [number, number][] = [];
  const at = samples.map((ss, mi) => ss.map((s) => (near(mems[mi], s) ? asked.push([mi, s]) - 1 : -1)));
  if (!asked.length) return { runs, inserted, hOf, along };
  const got = yield* rests(asked);
  if (!got) return { runs, inserted, hOf, along };
  const state = at.map((list) => list.map((i) => (i >= 0 ? got[i] : 0)));
  interface Edge {
    mi: number;
    /** the sample it follows, and where it rests and where not, closer each time */
    i: number;
    lo: number;
    hi: number;
  }
  const edges: Edge[] = [];
  state.forEach((st, mi) => {
    for (let i = 0; i + 1 < st.length; i++)
      if (!st[i] !== !st[i + 1]) edges.push({ mi, i, lo: st[i] ? samples[mi][i] : samples[mi][i + 1], hi: st[i] ? samples[mi][i + 1] : samples[mi][i] });
  });
  for (let pass = 0; pass < 2 && edges.length; pass++) {
    const list: [number, number][] = [];
    for (const e of edges) for (let k = 1; k < 8; k++) list.push([e.mi, e.lo + ((e.hi - e.lo) * k) / 8]);
    const r = yield* rests(list);
    if (!r) break;
    edges.forEach((e, j) => {
      let k = 1;
      while (k < 8 && r[7 * j + k - 1]) k++;
      const lo = e.lo + ((e.hi - e.lo) * (k - 1)) / 8,
        hi = e.lo + ((e.hi - e.lo) * k) / 8;
      e.lo = lo;
      e.hi = hi;
    });
  }
  state.forEach((st, mi) => {
    const ss = samples[mi];
    const last = st.length - 1;
    const edgeAt = new Map(edges.filter((e) => e.mi === mi).map((e) => [e.i, e.lo] as const));
    let start = -1;
    for (let i = 0; i <= last; i++) {
      if (st[i] && start < 0) start = i;
      if (start >= 0 && (i === last || !st[i + 1])) {
        runs[mi].push([start === 0 ? ss[0] : (edgeAt.get(start - 1) ?? ss[start]), i === last ? ss[last] : (edgeAt.get(i) ?? ss[i])]);
        start = -1;
      }
    }
    // an end held all round (its outline or its bore) at it or a step in: pushed into a part
    if (st[0] === 2 || (st.length > 2 && st[0] && st[1] === 2)) inserted[2 * mi] = 1;
    if (st[last] === 2 || (st.length > 2 && st[last] && st[last - 1] === 2)) inserted[2 * mi + 1] = 1;
    along[mi] = st.filter((x) => x === 1).length * (last > 0 ? ss[1] - ss[0] : 0);
  });
  return { runs, inserted, hOf, along };
}

// ---------------------------------------------------------------- with walls

/**
 * Where a wall lies along each member: the stretches (mm from a, within its material) where its section's outline comes
 * within a twentieth of its size of a wall part's surface.
 */
function wallRuns(mems: Mem[], walls: { positions: ArrayLike<number>; indices: ArrayLike<number> }[]): [number, number][][] {
  const trees = walls.map((w) => {
    const lo: V3 = [Infinity, Infinity, Infinity],
      hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < w.positions.length; i += 3)
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], w.positions[i + a]);
        hi[a] = Math.max(hi[a], w.positions[i + a]);
      }
    return { bvh: new TriBVH(w.positions, w.indices), lo, hi };
  });
  return mems.map((m) => {
    const foot = footprintOf(m.sec);
    const reach = 0.05 * m.size + 0.05;
    const step = Math.min(5, Math.max(0.5, m.size / 4));
    const n = Math.max(2, Math.ceil((m.s1 - m.s0) / step) + 1);
    const out: [number, number][] = [];
    let start = -1,
      prev = m.s0;
    for (let i = 0; i < n; i++) {
      const s = m.s0 + ((m.s1 - m.s0) * i) / (n - 1);
      const c = add(m.a, scale(m.d, s));
      const touch = trees.some(
        (t) =>
          [0, 1, 2].every((a) => c[a] >= t.lo[a] - m.size - reach && c[a] <= t.hi[a] + m.size + reach) &&
          foot.some(([pu, pv]) => t.bvh.nearest(add(c, add(scale(m.u, pu), scale(m.v, pv))), undefined, reach) !== null),
      );
      if (touch && start < 0) start = s;
      if (!touch && start >= 0) {
        out.push([start, prev]);
        start = -1;
      }
      prev = s;
    }
    if (start >= 0) out.push([start, prev]);
    return out;
  });
}

/** How far (u, v) across a member lies outside its section's outline (0 inside it, a tube's or box's bore counted in). */
function sectionGap(s: BeamSection, pu: number, pv: number): number {
  if (s.round) return Math.max(0, Math.hypot(pu, pv) - s.w / 2);
  const P = outline(s);
  let inside = false,
    best = Infinity;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, yi] = P[i],
      [xj, yj] = P[j];
    if (yi > pv !== yj > pv && pu < ((xj - xi) * (pv - yi)) / (yj - yi) + xi) inside = !inside;
    const ex = xi - xj,
      ey = yi - yj;
    const l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((pu - xj) * ex + (pv - yj) * ey) / l2)) : 0;
    best = Math.min(best, Math.hypot(pu - xj - t * ex, pv - yj - t * ey));
  }
  return inside ? 0 : best;
}

/** How far (u, v) across a member lies from its material: outside its outline, or in a tube's or box's bore. */
function materialGap(s: BeamSection, pu: number, pv: number): number {
  const t = s.t ?? 0;
  if (s.kind === "tube" && t > 0 && t < s.w / 2) return Math.max(0, Math.hypot(pu, pv) - s.w / 2, s.w / 2 - t - Math.hypot(pu, pv));
  if (s.kind === "box" && t > 0 && 2 * t < Math.min(s.w, s.h)) {
    const iu = s.w / 2 - t - Math.abs(pu),
      iv = s.h / 2 - t - Math.abs(pv);
    if (iu > 0 && iv > 0) return Math.min(iu, iv);
  }
  return sectionGap(s, pu, pv);
}

type M3 = number[];
const m3 = (f: (i: number, j: number) => number): M3 => Array.from({ length: 9 }, (_, k) => f(Math.floor(k / 3), k % 3));
const mmul = (A: M3, B: M3): M3 => m3((i, j) => A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]);
const mlin = (...terms: [number, M3][]): M3 => m3((i, j) => terms.reduce((s, [c, A]) => s + c * A[3 * i + j], 0));
const skew = (v: V3): M3 => [0, -v[2], v[1], v[2], 0, -v[0], -v[1], v[0], 0];
const outerM = (a: V3, b: V3): M3 => m3((i, j) => a[i] * b[j]);

/**
 * How a point x held as one with member m's section at ξ along element e moves, by the element's 12 freedoms (its
 * first node's six, then its second's): 3 rows of 12. Along the element: stretch and twist straight, the bending shape
 * the element's own stiffness has (cubic, with its shear: a short stocky element bends by shear as much as by
 * bending), the section turning with it (by its own turn, not its axis's slope, so the member still shears under what
 * is fixed to it); the rigid links at its ends. A rigid movement of the element moves the point as one with it,
 * exactly.
 */
function tieRows(m: Mem, e: Elem, xi: number, x: V3): Float64Array {
  const L = e.L,
    d = e.ex;
  const As = Math.max(1e-9, m.sec.kappa * m.sec.A);
  const Pd = outerM(d, d),
    D = skew(d);
  const x2 = xi * xi,
    x3 = x2 * xi;
  // each bending plane: its way across, and how far shear bends it against bending (as localK has it)
  let Tu0 = mlin([1 - xi, Pd]),
    Tu1 = mlin([xi, Pd]),
    Tt0: M3 = m3(() => 0),
    Tt1: M3 = m3(() => 0),
    Su0: M3 = m3(() => 0),
    Su1: M3 = m3(() => 0),
    St0: M3 = m3(() => 0),
    St1: M3 = m3(() => 0);
  for (const [w, I] of [
    [e.ey, m.Iz],
    [e.ez, m.Iy],
  ] as [V3, number][]) {
    const ph = (12 * m.E * I) / (m.G * As * L * L);
    const mu = 1 / (1 + ph);
    const P = outerM(w, w),
      PD = mmul(P, D);
    // across: the move along w; slope: how the section turns there (θ × d along w)
    const N1 = mu * (1 - 3 * x2 + 2 * x3 + ph * (1 - xi)),
      N2 = mu * (xi - 2 * x2 + x3 + (ph / 2) * (xi - x2)),
      N3 = mu * (3 * x2 - 2 * x3 + ph * xi),
      N4 = mu * (-x2 + x3 - (ph / 2) * (xi - x2));
    const M1 = 6 * mu * (x2 - xi),
      M2 = mu * (1 - 4 * xi + 3 * x2 + ph * (1 - xi)),
      M3_ = 6 * mu * (xi - x2),
      M4 = mu * (3 * x2 - 2 * xi + ph * xi);
    Tu0 = mlin([1, Tu0], [N1, P]);
    Tu1 = mlin([1, Tu1], [N3, P]);
    Tt0 = mlin([1, Tt0], [-L * N2, PD]);
    Tt1 = mlin([1, Tt1], [-L * N4, PD]);
    Su0 = mlin([1, Su0], [M1 / L, P]);
    Su1 = mlin([1, Su1], [M3_ / L, P]);
    St0 = mlin([1, St0], [-M2, PD]);
    St1 = mlin([1, St1], [-M4, PD]);
  }
  // the section's turn: its slope's (θ = d × slope across it) and its twist along it
  const Ru0 = mmul(D, Su0),
    Ru1 = mmul(D, Su1);
  const Rt0 = mlin([1, mmul(D, St0)], [1 - xi, Pd]),
    Rt1 = mlin([1, mmul(D, St1)], [xi, Pd]);
  // the point's move: the axis's there, and the section's turn about it
  const Rx = skew(sub(x, add(e.p0, scale(sub(e.p1, e.p0), xi))));
  const Xu0 = mlin([1, Tu0], [-1, mmul(Rx, Ru0)]),
    Xu1 = mlin([1, Tu1], [-1, mmul(Rx, Ru1)]);
  let Xt0 = mlin([1, Tt0], [-1, mmul(Rx, Rt0)]),
    Xt1 = mlin([1, Tt1], [-1, mmul(Rx, Rt1)]);
  // the element's ends from its nodes, along their rigid links: an end o from its node moves by u + θ × o
  if (e.o0) Xt0 = mlin([1, Xt0], [-1, mmul(Xu0, skew(e.o0))]);
  if (e.o1) Xt1 = mlin([1, Xt1], [-1, mmul(Xu1, skew(e.o1))]);
  const C = new Float64Array(36);
  const put = (col0: number, A: M3) => {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[12 * i + col0 + j] = A[3 * i + j];
  };
  put(0, Xu0);
  put(3, Xt0);
  put(6, Xu1);
  put(9, Xt1);
  return C;
}

// ---------------------------------------------------------------- the solve

/** A study's frame members solved with its solid parts (mixed.ts): which of the parts are members (the rest are solids). */
export interface MemberMix {
  mine: boolean[];
  /** which are solid parts (the rest are walls, solved with the members: mixed.ts thinSteps); unset, all but the members */
  solid?: boolean[];
  /** with walls: their triangles' size (mm), for the stations along where a wall lies on a member */
  wallH?: number;
}

/** Analyse a frame whose parts are all beams (FeaPart.beam). */
export function runBeams(inp: StructuralInput, progress: Progress = () => undefined): StructuralResult {
  const r = beamSteps(inp, progress, { core: null }, null).next();
  if (!r.done) throw new Error("the frame's study asked for the solids it is joined to, and it has none");
  return r.value;
}

/**
 * The study of the frame (runBeams). With `mix`, only the members it marks, as one side of a study with solid parts
 * (as shellSteps is for walls): it asks where its members run into the solids, each load's share, and to be solved
 * with the solids (WallAsk); regions that reach no member hold and load nothing here, and the rest is as alone.
 */
export function* beamSteps(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }, mix: MemberMix | null): Generator<WallAsk, StructuralResult, WallAnswer> {
  const t0 = now();
  const warnings: string[] = [];
  const notes: string[] = [];
  progress("Beams: joining the members", 0.05);
  // ---- members ----
  const mems: Mem[] = [];
  for (let pi = 0; pi < inp.parts.length; pi++) {
    if (mix && !mix.mine[pi]) continue;
    const p = inp.parts[pi];
    const bm = p.beam;
    if (!bm) throw new FeaError(`${p.name} is not a frame member, so it cannot be analysed as a beam. Analyse the frame on its own, or use elements: "solid".`);
    const mat = inp.materials[p.material];
    const L = len(sub(bm.b, bm.a));
    if (L < 1e-6) continue;
    const d = norm(sub(bm.b, bm.a));
    const s = bm.section;
    const al = 0.5 * Math.atan2(-2 * s.Iuv, s.Iu - s.Iv);
    const ca = Math.cos(al),
      sa = Math.sin(al);
    const Iy = sa * sa * s.Iv - 2 * ca * sa * s.Iuv + ca * ca * s.Iu;
    const Iz = ca * ca * s.Iv + 2 * ca * sa * s.Iuv + sa * sa * s.Iu;
    const cy = ca * s.c[0] + sa * s.c[1],
      cz = -sa * s.c[0] + ca * s.c[1];
    const corners = outline(s).map(([pu, pv]): [number, number] => [ca * pu + sa * pv - cy, -sa * pu + ca * pv - cz]);
    const hy = Math.max(...corners.map((c) => Math.abs(c[0]))),
      hz = Math.max(...corners.map((c) => Math.abs(c[1])));
    mems.push({
      part: pi,
      name: p.name,
      ...(p.group ? { group: p.group } : {}),
      a: bm.a,
      b: bm.b,
      L,
      s0: bm.span ? Math.min(Math.max(bm.span[0], -L), L) : 0,
      s1: bm.span ? Math.max(Math.min(bm.span[1], 2 * L), 0) : L,
      d,
      u: bm.u,
      v: bm.v,
      sec: s,
      mat: p.material,
      E: mat.E,
      G: mat.E / (2 * (1 + mat.nu)),
      rho: mat.density * 1e-6,
      ca,
      sa,
      Iy: Math.max(Iy, 1e-9),
      Iz: Math.max(Iz, 1e-9),
      cy,
      cz,
      hy,
      hz,
      corners,
      size: Math.max(s.w, s.h),
      els: [],
    });
  }
  if (!mems.length) throw new FeaError("Nothing to analyse: the frame has no members with a length.");
  const nm = mems.length;

  // ---- mixed: where the members run into the solid parts ----
  let runs: [number, number][][] = mems.map(() => []);
  let inserted: Uint8Array = new Uint8Array(2 * nm);
  // (the solids' element size where each member rests on them, the smallest)
  let hOf: number[] = mems.map(() => Infinity);
  // (only stations within a member's size of a solid part's box are asked about)
  let near = (m: Mem, s: number) => false;
  if (mix) {
    const boxes: [V3, V3][] = [];
    inp.parts.forEach((p, k) => {
      if (!(mix.solid ? mix.solid[k] : !mix.mine[k])) return;
      const P = p.mesh.positions;
      const lo: V3 = [Infinity, Infinity, Infinity],
        hi: V3 = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < P.length; i += 3)
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], P[i + a]);
          hi[a] = Math.max(hi[a], P[i + a]);
        }
      boxes.push([lo, hi]);
    });
    near = (m: Mem, s: number) => {
      const c = add(m.a, scale(m.d, s));
      const r = m.size + 1;
      return boxes.some(([lo, hi]) => [0, 1, 2].every((a) => c[a] >= lo[a] - r && c[a] <= hi[a] + r));
    };
    let along: number[];
    ({ runs, inserted, hOf, along } = yield* runsInSolids(mems, near));
    // A member lying along a solid's side, held there by one face (a bar lying on a block or under a plate), is solved
    // as a solid instead. Its stations follow the face over stretches only a few mm long, so their turns are fitted
    // over those few mm, and the member holds them as it holds its own: 1.4% stiffer than all solid over 60 mm of a
    // block, 3% over 20 mm, and slower than all solid (19 s against 11). Held all round (in a socket, through a bore)
    // its turns are fitted across its section, and it stays a beam.
    const lying = mems.findIndex((m, mi) => along[mi] >= 0.5 * m.size);
    if (lying >= 0) {
      const name = inp.parts[mems[lying].part].name;
      throw new ShellFallback(`${name} lies along a solid part for ${Math.round(along[lying])} mm`, name);
    }
  }
  // with walls: where one lies along a member (stations along it as along a solid's side, the walls' triangles apart
  // at its ends)
  const wRuns = mix?.solid && mix.wallH ? wallRuns(mems, inp.parts.filter((_, k) => !mix.solid![k] && !mix.mine[k]).map((p) => p.mesh)) : mems.map(() => []);

  // ---- joints: ends that lie on another member's line, at its end or part way along ----
  interface Pt {
    m: number;
    s: number;
    p: V3;
    tee: boolean;
  }
  const pts: Pt[] = [];
  for (let i = 0; i < nm; i++) pts.push({ m: i, s: 0, p: mems[i].a, tee: false }, { m: i, s: mems[i].L, p: mems[i].b, tee: false });
  const parent: number[] = pts.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let q = 0; q < nm; q++)
    for (let e = 0; e < 2; e++) {
      // (mixed: an end pushed into a solid part is held by the part, not joined to the members that meet it there)
      if (inserted[2 * q + e]) continue;
      const P = e ? mems[q].b : mems[q].a;
      for (let mi = 0; mi < nm; mi++) {
        if (mi === q) continue;
        const m = mems[mi];
        const tol = 0.55 * Math.max(m.size, mems[q].size) + 0.5;
        const s = dot(sub(P, m.a), m.d);
        if (s < -tol || s > m.L + tol) continue;
        const sc = Math.max(0, Math.min(m.L, s));
        if (len(sub(P, add(m.a, scale(m.d, sc)))) > tol) continue;
        if (sc < tol) {
          if (!inserted[2 * mi]) union(2 * q + e, 2 * mi);
        } else if (sc > m.L - tol) {
          if (!inserted[2 * mi + 1]) union(2 * q + e, 2 * mi + 1);
        } else {
          pts.push({ m: mi, s: sc, p: add(m.a, scale(m.d, sc)), tee: true });
          parent.push(pts.length - 1);
          union(2 * q + e, pts.length - 1);
        }
      }
    }
  // mixed: a station where each member goes into a solid part, where it comes out, and along the stretch between, so
  // the part holds it over that length: a solid's element apart at the stretch's ends, where the member hands most of
  // its load to the part over a short way (a socket's mouth), each step half as long again toward the middle, to half
  // the member's size (a tube 15 mm into a socket: one element there 2.8% stiffer than all solid, these 0.35%; half
  // an element apart, 0.2%, but a stiff member's short elements then slow the solve: a 20 mm square bar, 63
  // iterations at draft against 20)
  runs.forEach((list, mi) => {
    const m = mems[mi];
    const eps = Math.max(0.01, 1e-4 * m.L);
    for (const [ra, rb, h] of [...list.map(([a, b]) => [a, b, hOf[mi]]), ...wRuns[mi].map(([a, b]) => [a, b, mix?.wallH ?? Infinity])]) {
      for (const sj of graded(ra, rb, Math.min(h, m.size / 2), m.size / 2)) {
        if (sj <= Math.max(0, m.s0) + eps || sj >= Math.min(m.L, m.s1) - eps) continue;
        pts.push({ m: mi, s: sj, p: add(m.a, scale(m.d, sj)), tee: false });
        parent.push(pts.length - 1);
      }
    }
  });
  // stations along each member, close ones merged
  const stations: { s: number; pt: number }[][] = mems.map(() => []);
  pts.forEach((p, i) => stations[p.m].push({ s: p.s, pt: i }));
  for (let mi = 0; mi < nm; mi++) {
    const st = stations[mi].sort((x, y) => x.s - y.s);
    const merged: { s: number; pt: number }[] = [];
    for (const x of st) {
      const last = merged[merged.length - 1];
      if (last && x.s - last.s < Math.max(0.01, 1e-4 * mems[mi].L)) union(last.pt, x.pt);
      else merged.push(x);
    }
    stations[mi] = merged;
  }
  // one node per joined group: on the through member's centre line for a tee, else where the ends meet
  const nodePos: V3[] = [];
  const nodeOf = new Map<number, number>();
  const groupPts = new Map<number, number[]>();
  pts.forEach((_, i) => {
    const r = find(i);
    groupPts.set(r, [...(groupPts.get(r) ?? []), i]);
  });
  const groupMembers = new Map<number, Set<number>>();
  for (const [r, list] of groupPts) {
    const tee = list.find((i) => pts[i].tee);
    let p: V3;
    if (tee !== undefined) p = pts[tee].p;
    else {
      p = [0, 0, 0];
      for (const i of list) p = add(p, pts[i].p);
      p = scale(p, 1 / list.length);
      // where the members' lines cross (the point nearest all of them), unless they run the same way
      const ms = [...new Set(list.map((i) => pts[i].m))];
      if (ms.length > 1) {
        const M = new Float64Array(9);
        let b: V3 = [0, 0, 0];
        for (const mi of ms) {
          const { d, a } = mems[mi];
          const Pa: V3 = [0, 0, 0];
          for (let i = 0; i < 3; i++)
            for (let j = 0; j < 3; j++) {
              const v = (i === j ? 1 : 0) - d[i] * d[j];
              M[3 * i + j] += v;
              Pa[i] += v * a[j];
            }
          b = add(b, Pa);
        }
        const det = M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]);
        const tr = M[0] + M[4] + M[8];
        if (Math.abs(det) > 1e-6 * tr ** 3) {
          const inv = [
            M[4] * M[8] - M[5] * M[7],
            M[2] * M[7] - M[1] * M[8],
            M[1] * M[5] - M[2] * M[4],
            M[5] * M[6] - M[3] * M[8],
            M[0] * M[8] - M[2] * M[6],
            M[2] * M[3] - M[0] * M[5],
            M[3] * M[7] - M[4] * M[6],
            M[1] * M[6] - M[0] * M[7],
            M[0] * M[4] - M[1] * M[3],
          ].map((x) => x / det);
          const q: V3 = [inv[0] * b[0] + inv[1] * b[1] + inv[2] * b[2], inv[3] * b[0] + inv[4] * b[1] + inv[5] * b[2], inv[6] * b[0] + inv[7] * b[1] + inv[8] * b[2]];
          const reachMax = Math.max(...ms.map((mi) => mems[mi].size));
          if (len(sub(q, p)) <= 2 * reachMax + 1) p = q;
        }
      }
    }
    nodeOf.set(r, nodePos.length);
    nodePos.push(p);
    groupMembers.set(r, new Set(list.map((i) => pts[i].m)));
  }
  const joints = [...groupMembers.values()].filter((s) => s.size > 1).length;

  // ---- elements along each member ----
  const perMember = nm <= 30 ? 10 : nm <= 80 ? 6 : 4;
  const els: Elem[] = [];
  const memOfNode: number[][] = nodePos.map(() => []);
  for (let mi = 0; mi < nm; mi++) {
    const m = mems[mi];
    const st = stations[mi];
    // the principal y across the member
    const yP: V3 = add(scale(m.u, m.ca), scale(m.v, m.sa));
    for (let k = 0; k + 1 < st.length; k++) {
      const na = nodeOf.get(find(st[k].pt))!,
        nb = nodeOf.get(find(st[k + 1].pt))!;
      if (na === nb) continue;
      // the member bends between where its material is, along its own line: where it stops short of a joint
      // (against another member's face) or its line misses the joint, a rigid link joins it to the joint
      const along = (sk: number): V3 => add(m.a, scale(m.d, Math.max(m.s0, Math.min(m.s1, sk))));
      const pa = along(st[k].s),
        pb = along(st[k + 1].s);
      const span = len(sub(pb, pa));
      if (span < 1e-6) continue;
      const link = (o: V3): V3 | null => (len(o) > 1e-6 * (m.L + m.size) ? o : null);
      let n = Math.max(1, Math.round((perMember * (st[k + 1].s - st[k].s)) / m.L));
      if (span > 4 * m.size) n = Math.max(n, 2);
      let prev = na;
      let p0 = pa;
      for (let j = 1; j <= n; j++) {
        let nx: number;
        const p1 = j === n ? pb : add(pa, scale(sub(pb, pa), j / n));
        if (j === n) nx = nb;
        else {
          nx = nodePos.length;
          nodePos.push(p1);
          memOfNode.push([]);
        }
        const ex = norm(sub(p1, p0));
        const ey = norm(sub(yP, scale(ex, dot(yP, ex))));
        const ez = cross(ex, ey);
        m.els.push(els.length);
        els.push({ m: mi, n0: prev, n1: nx, p0, p1, o0: j === 1 ? link(sub(pa, nodePos[na])) : null, o1: j === n ? link(sub(pb, nodePos[nb])) : null, L: len(sub(p1, p0)), ex, ey, ez });
        prev = nx;
        p0 = p1;
      }
    }
    if (!m.els.length) warnings.push(`${m.name} is shorter than the joints at its ends, so it was left out of the beams.`);
  }
  for (const e of els) {
    if (!memOfNode[e.n0].includes(e.m)) memOfNode[e.n0].push(e.m);
    if (!memOfNode[e.n1].includes(e.m)) memOfNode[e.n1].push(e.m);
  }
  const nn = nodePos.length;
  const ne = els.length;
  if (!ne) throw new FeaError("Nothing to analyse: no frame member is longer than its joints.");
  let scaleLen = 0;
  for (const p of nodePos) scaleLen = Math.max(scaleLen, len(p));
  const tMesh = now();

  // ---- regions → nodes ----
  const byName = new Map<string, number[]>();
  mems.forEach((m, i) => {
    byName.set(m.name, [...(byName.get(m.name) ?? []), i]);
    if (m.group && m.group !== m.name) byName.set(m.group, [...(byName.get(m.group) ?? []), i]);
  });
  const allMems = mems.map((_, i) => i);
  interface Sel {
    nodes: number[];
    w: number[];
    area: number;
    face: boolean;
    /** a face's outward direction */
    dir?: V3;
  }
  const inZone = (z: Extract<RegionSpec, { t: "sphere" | "box" | "cyl" }>, p: V3, pad: number): boolean => {
    switch (z.t) {
      case "sphere":
        return len(sub(p, z.at)) <= z.r + pad;
      case "box":
        return Math.abs(p[0] - z.at[0]) <= z.size[0] / 2 + pad && Math.abs(p[1] - z.at[1]) <= z.size[1] / 2 + pad && Math.abs(p[2] - z.at[2]) <= z.size[2] / 2 + pad;
      case "cyl": {
        const ax = norm(z.axis);
        const v = sub(p, z.at);
        const s = dot(v, ax);
        if (s < -pad || s > z.length + pad) return false;
        return len(sub(v, scale(ax, s))) <= z.d / 2 + pad;
      }
    }
  };
  // (mixed: a region that reaches no member holds and loads nothing here; it may reach the solids instead)
  const none = (r: RegionSpec, dir?: V3): Sel => ({ nodes: [], w: [], area: 0, face: r.t === "face" || r.t === "extreme", ...(dir ? { dir } : {}) });
  const select = (r: RegionSpec): Sel => {
    let ms: number[];
    let picked: number[] = [];
    let dir: V3 | undefined;
    if (r.t === "face" || r.t === "extreme") {
      if (r.t === "face") {
        const idx = byName.get(r.part);
        if (!idx) {
          if (mix) return none(r, norm(r.dir));
          throw new FeaError(`face(${r.part}, …): "${r.part}" is not one of the analysed members (${[...new Set(mems.map((m) => m.group ?? m.name))].join(", ")}).`);
        }
        ms = idx;
      } else ms = allMems;
      dir = norm(r.dir);
      const reach = new Map<number, number>();
      for (const mi of ms)
        for (const ei of mems[mi].els) {
          const rr = reachOf(mems[mi], dir);
          for (const n of [els[ei].n0, els[ei].n1]) reach.set(n, Math.max(reach.get(n) ?? -Infinity, rr));
        }
      let best = -Infinity;
      for (const [n, rr] of reach) best = Math.max(best, dot(nodePos[n], dir) + rr);
      // (mixed: the extreme of all the parts, the solids too)
      if (mix && r.t === "extreme")
        inp.parts.forEach((p, k) => {
          if (mix.mine[k]) return;
          const P = p.mesh.positions;
          for (let i = 0; i < P.length; i += 3) best = Math.max(best, P[i] * dir![0] + P[i + 1] * dir![1] + P[i + 2] * dir![2]);
        });
      const tol = 1e-4 * scaleLen + 0.01;
      for (const [n, rr] of reach) if (dot(nodePos[n], dir) + rr >= best - tol) picked.push(n);
    } else if (r.t === "tris") {
      if (mix) return none(r);
      throw new FeaError(`${describeRegion(r)}: faces named by their triangles are for solids, not beams.`);
    } else {
      ms = allMems;
      for (let n = 0; n < nn; n++) {
        const pad = Math.max(0, ...memOfNode[n].map((mi) => mems[mi].size / 2));
        if (inZone(r, nodePos[n], pad) && (!r.within || inZone(r.within, nodePos[n], pad))) picked.push(n);
      }
    }
    if (!picked.length) {
      if (mix) return none(r, dir);
      throw new FeaError(`${describeRegion(r)} reaches no member's centre line, so it holds or loads nothing in the beams. Use face(member, dir) or a zone around a joint.`);
    }
    // weights: the length of member each node stands for, along the elements the region covers
    const set = new Set(picked);
    const w = new Map<number, number>(picked.map((n) => [n, 0]));
    let area = 0;
    let lengthCovered = 0;
    const msSet = new Set(ms);
    for (let ei = 0; ei < ne; ei++) {
      const e = els[ei];
      if (!msSet.has(e.m) || !set.has(e.n0) || !set.has(e.n1)) continue;
      w.set(e.n0, w.get(e.n0)! + e.L / 2);
      w.set(e.n1, w.get(e.n1)! + e.L / 2);
      lengthCovered += e.L;
      const m = mems[e.m];
      // the face's width across the member: the section's extent at right angles to both the member and dir
      const across = dir ? cross(e.ex, dir) : null;
      const width = across && len(across) > 1e-6 ? 2 * reachOf(m, norm(across)) : m.size;
      area += e.L * width;
    }
    let ws = picked.map((n) => w.get(n)!);
    if (!(lengthCovered > 0)) {
      // only ends: share alike; the area is the ends' sections
      ws = picked.map(() => 1);
      area = picked.reduce((t, n) => t + Math.max(0, ...memOfNode[n].filter((mi) => msSet.has(mi)).map((mi) => mems[mi].sec.A)), 0);
    }
    return { nodes: picked, w: ws, area, face: r.t === "face" || r.t === "extreme", ...(dir ? { dir } : {}) };
  };

  // ---- loads ----
  const F = new Float64Array(6 * nn);
  const loadsOut: StructuralResult["loads"] = [];
  const centroid = (sel: Sel): V3 => {
    let c: V3 = [0, 0, 0];
    const tw = sel.w.reduce((a, b) => a + b, 0);
    sel.nodes.forEach((n, i) => (c = add(c, scale(nodePos[n], sel.w[i] / tw))));
    return c;
  };
  const spread = (sel: Sel, f: V3, off: number) => {
    const tw = sel.w.reduce((a, b) => a + b, 0);
    sel.nodes.forEach((n, i) => {
      for (let k = 0; k < 3; k++) F[6 * n + off + k] += (f[k] * sel.w[i]) / tw;
    });
  };
  // mixed: each load's region on the members first, for the share of the load that lands on them (by area)
  const loadSel = mix ? inp.loads.map((ld) => (ld.t === "air" ? null : select(ld.region))) : null;
  let shares: number[] | null = null;
  if (loadSel) {
    const got = yield { t: "areas", loads: loadSel.map((sl) => sl?.area ?? 0) };
    if (!("shares" in got)) throw new Error("the mixed study answered the members' areas with something else");
    shares = got.shares;
  }
  for (let li = 0; li < inp.loads.length; li++) {
    const ld = inp.loads[li];
    if (ld.t === "air") {
      if (mix) continue;
      throw new FeaError(`air("${ld.analysis}") loads solid parts; it does not go on a frame analysed as beams yet. Analyse the parts as solids for the air's loads.`);
    }
    const sel = loadSel ? loadSel[li]! : select(ld.region);
    // (mixed: a load that reaches no member is listed with nothing, so the list keeps to the solids', one to one)
    if (mix && !sel.nodes.length) {
      loadsOut.push({ kind: ld.t, region: describeRegion(ld.region), at: [0, 0, 0], vector: [0, 0, 0], magnitude: 0, area: 0, nodes: 0 });
      continue;
    }
    /** this side's share of the load (all of it alone; a pressure's is its area here) */
    const k = shares ? shares[li] : 1;
    const c = centroid(sel);
    if (ld.t === "force" || ld.t === "bearing") {
      const fv = k === 1 ? ld.f : scale(ld.f, k);
      spread(sel, fv, 0);
      if (ld.t === "force" && ld.from) spread(sel, cross(sub(ld.from, c), fv), 3);
      loadsOut.push({ kind: ld.t, region: describeRegion(ld.region), at: ld.t === "force" && ld.from ? ld.from : c, vector: fv, magnitude: len(fv), area: sel.area, nodes: sel.nodes.length });
    } else if (ld.t === "pressure") {
      if (!sel.dir) throw new FeaError(`pressure() on a frame analysed as beams needs face(member, dir), so it knows which way it presses; ${describeRegion(ld.region)} has no side.`);
      const f = scale(sel.dir, -ld.p * sel.area);
      spread(sel, f, 0);
      loadsOut.push({ kind: "pressure", region: describeRegion(ld.region), at: c, vector: f, magnitude: len(f), area: sel.area, nodes: sel.nodes.length });
    } else if (ld.t === "torque") {
      const ax = norm(ld.axis);
      const tq = k === 1 ? ld.torque : ld.torque * k;
      spread(sel, scale(ax, tq), 3);
      loadsOut.push({ kind: "torque", region: describeRegion(ld.region), at: ld.at ?? c, vector: [0, 0, 0], magnitude: tq, area: sel.area, nodes: sel.nodes.length, axis: ax });
    }
  }
  // the members' own weight (and what they carry) under gravity or an acceleration
  let gravity: StructuralResult["gravity"] = null;
  let massKg = 0;
  let volume = 0;
  let com: V3 = [0, 0, 0];
  for (const e of els) {
    const m = mems[e.m];
    const me = m.rho * m.sec.A * e.L;
    massKg += me;
    volume += m.sec.A * e.L;
    com = add(com, scale(add(e.p0, e.p1), me / 2));
  }
  if (inp.accel) {
    const a = inp.accel;
    let mt = 0;
    let c: V3 = [0, 0, 0];
    for (const e of els) {
      const m = mems[e.m];
      const me = m.rho * m.sec.A * e.L;
      // half its weight at each end, carried to the node there (with the turn it makes across a link)
      const f = scale(a, (me / 2) * G0);
      for (const [n, o] of [
        [e.n0, e.o0],
        [e.n1, e.o1],
      ] as [number, V3 | null][]) {
        for (let k = 0; k < 3; k++) F[6 * n + k] += f[k];
        if (o) {
          const t = cross(o, f);
          for (let k = 0; k < 3; k++) F[6 * n + 3 + k] += t[k];
        }
      }
      mt += me;
      c = add(c, scale(add(e.p0, e.p1), me / 2));
    }
    for (const ms of inp.masses ?? []) {
      const sel = select(ms.region);
      if (!sel.nodes.length) continue;
      const kg = ms.grams / 1000;
      spread(sel, scale(a, kg * G0), 0);
      mt += kg;
      c = add(c, scale(centroid(sel), kg));
    }
    if (mt > 0) gravity = { vector: scale(a, mt * G0), at: scale(c, 1 / mt) };
  }

  // ---- supports: held directions per node ----
  // per node and kind (0 translations, 1 turns): held directions with their set values
  interface Hold {
    n: V3;
    val: number;
    sup: number;
  }
  const holds: Hold[][][] = nodePos.map(() => [[], []]);
  const springs: { n: number; k: number; dir?: V3; sup: number }[] = [];
  const supportSel: Sel[] = [];
  const supWarn = new Set<string>();
  const perp = (d: V3): [V3, V3] => {
    const a: V3 = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const p = norm(cross(d, a));
    return [p, cross(d, p)];
  };
  inp.supports.forEach((s, si) => {
    const sel = select(s.region);
    supportSel.push(sel);
    const dir = s.dir ? norm(s.dir) : undefined;
    if (s.spring) {
      const rate = s.spring.rate ?? (s.spring.perArea ?? 0) * sel.area;
      const tw = sel.w.reduce((a, b) => a + b, 0);
      sel.nodes.forEach((n, i) => springs.push({ n, k: (rate * sel.w[i]) / tw, ...(dir ? { dir } : {}), sup: si }));
      return;
    }
    if (s.contact) supWarn.add("Seats that are only pressed on (contact:) are taken as held both ways in beams.");
    if (s.pin && !s.pin.tight) supWarn.add("Pins are taken as tight in beams (held all round, free to turn).");
    for (const n of sel.nodes) {
      const T = holds[n][0],
        Rt = holds[n][1];
      if (s.pin) {
        // through a bore: held across it (and along it unless it slides), free to turn about it
        const ax = norm(s.region.t === "cyl" ? s.region.axis : (dir ?? [0, 0, 1]));
        const [p1, p2] = perp(ax);
        T.push({ n: p1, val: 0, sup: si }, { n: p2, val: 0, sup: si });
        if (!s.pin.slide) T.push({ n: ax, val: 0, sup: si });
        Rt.push({ n: p1, val: 0, sup: si }, { n: p2, val: 0, sup: si });
        continue;
      }
      const mv = s.move ?? [0, 0, 0];
      if (dir) {
        T.push({ n: dir, val: dot(mv, dir), sup: si });
        // a face held along dir stays flat: it cannot tilt; a zone is a point that can
        if (sel.face) {
          const [p1, p2] = perp(dir);
          Rt.push({ n: p1, val: 0, sup: si }, { n: p2, val: 0, sup: si });
        }
      } else {
        T.push({ n: [1, 0, 0], val: mv[0], sup: si }, { n: [0, 1, 0], val: mv[1], sup: si }, { n: [0, 0, 1], val: mv[2], sup: si });
        Rt.push({ n: [1, 0, 0], val: 0, sup: si }, { n: [0, 1, 0], val: 0, sup: si }, { n: [0, 0, 1], val: 0, sup: si });
      }
    }
  });
  warnings.push(...supWarn);
  // axis-aligned holds remove the DOF; others are stiff springs
  const fixedVal = new Float64Array(6 * nn);
  const isFixed = new Uint8Array(6 * nn);
  const penalties: { dof0: number; n: V3; val: number }[] = [];
  const supOfNode = new Int32Array(nn).fill(-1);
  for (let n = 0; n < nn; n++)
    for (let kind = 0; kind < 2; kind++)
      for (const h of holds[n][kind]) {
        if (supOfNode[n] < 0) supOfNode[n] = h.sup;
        const k = h.n.findIndex((x) => Math.abs(x) > 1 - 1e-9);
        if (k >= 0) {
          const dof = 6 * n + 3 * kind + k;
          isFixed[dof] = 1;
          fixedVal[dof] = h.val * Math.sign(h.n[k]);
        } else penalties.push({ dof0: 6 * n + 3 * kind, n: h.n, val: h.val });
      }
  for (const s of springs) if (supOfNode[s.n] < 0) supOfNode[s.n] = s.sup;

  // every member must reach a support through the joints (mixed: or rest on a solid part that does, which the mixed
  // study checks)
  if (!mix) {
    const adj: number[][] = nodePos.map(() => []);
    for (const e of els) adj[e.n0].push(e.n1), adj[e.n1].push(e.n0);
    const seen = new Uint8Array(nn);
    const q: number[] = [];
    for (let n = 0; n < nn; n++) if (supOfNode[n] >= 0) (seen[n] = 1), q.push(n);
    for (let h = 0; h < q.length; h++) for (const t of adj[q[h]]) if (!seen[t]) (seen[t] = 1), q.push(t);
    const loose = mems.filter((m) => m.els.length && !seen[els[m.els[0]].n0]).map((m) => m.name);
    if (loose.length) throw new FeaError(`${loose.slice(0, 4).join(", ")}${loose.length > 4 ? ` and ${loose.length - 4} more` : ""} ${loose.length > 1 ? "are" : "is"} not joined to anything held: ${loose.length > 1 ? "their" : "its"} ends do not meet the rest of the frame. Join ${loose.length > 1 ? "them" : "it"} to another member, or fix it too.`);
  }

  // ---- the equations ----
  const dofsOf = (e: Elem) => {
    const d = new Int32Array(12);
    for (let k = 0; k < 6; k++) {
      d[k] = 6 * e.n0 + k;
      d[6 + k] = 6 * e.n1 + k;
    }
    return d;
  };
  const kWorld: Float64Array[] = [];
  let U = new Float64Array(0);
  let neq = 0;
  /** alone: each freedom's equation (−1: held), the profile's tops, and the factored matrix, which buckling takes too */
  let eqA = new Int32Array(0);
  let topA = new Int32Array(0);
  let KA: Skyline | null = null;
  let tSetup = 0,
    tSolve = 0;
  /** mixed: the solid part each node rests on (its place in the input; −1: none), and the forces the ties to walls carry at the nodes */
  let on: Int32Array | null = null;
  let tieForces: Float64Array | null = null;
  const notHeld = (g: number) => {
    const n = Math.floor(g / 6),
      k = g % 6;
    const names = [...new Set(memOfNode[n].map((mi) => mems[mi].name))].join(" and ");
    return `The frame is not held enough: it can ${k < 3 ? `move along ${AXIS[k]}` : `turn about ${AXIS[k - 3]}`} at ${names || "a joint"} without bending anything. Hold it more firmly (fix: rather than a roller), or brace it.`;
  };
  if (!mix) {
    // in RCM node order
    const adj: number[][] = nodePos.map(() => []);
    for (const e of els) {
      adj[e.n0].push(e.n1);
      adj[e.n1].push(e.n0);
    }
    const order = rcm(nn, adj);
    const eq = new Int32Array(6 * nn).fill(-1);
    for (const n of order) for (let k = 0; k < 6; k++) if (!isFixed[6 * n + k]) eq[6 * n + k] = neq++;
    if (!neq) throw new FeaError("Every joint of the frame is held, so nothing can bend.");
    const top = new Int32Array(neq);
    for (let j = 0; j < neq; j++) top[j] = j;
    for (const e of els) {
      const d = dofsOf(e);
      let lo = Infinity;
      for (const g of d) if (eq[g] >= 0) lo = Math.min(lo, eq[g]);
      for (const g of d) if (eq[g] >= 0) top[eq[g]] = Math.min(top[eq[g]], lo);
    }
    // a node's own 6 DOFs couple through springs and oblique holds
    for (let n = 0; n < nn; n++) {
      let lo = Infinity;
      for (let k = 0; k < 6; k++) if (eq[6 * n + k] >= 0) lo = Math.min(lo, eq[6 * n + k]);
      for (let k = 0; k < 6; k++) if (eq[6 * n + k] >= 0) top[eq[6 * n + k]] = Math.min(top[eq[6 * n + k]], lo);
    }
    const K = new Skyline(neq, top);
    const rhs = new Float64Array(neq);
    for (let g = 0; g < 6 * nn; g++) if (eq[g] >= 0) rhs[eq[g]] += F[g];
    for (const e of els) {
      const kw = toWorld(localK(mems[e.m], e.L), e);
      kWorld.push(kw);
      const d = dofsOf(e);
      for (let i = 0; i < 12; i++) {
        const gi = eq[d[i]];
        if (gi < 0) continue;
        for (let j = 0; j < 12; j++) {
          const v = kw[12 * i + j];
          if (v === 0) continue;
          const gj = eq[d[j]];
          if (gj < 0) rhs[gi] -= v * fixedVal[d[j]];
          else if (gj >= gi) K.add(gi, gj, v);
        }
      }
    }
    let maxDiag = 0;
    for (let j = 0; j < neq; j++) maxDiag = Math.max(maxDiag, K.a[K.diag[j]]);
    const addBlock = (dof0: number, M: number[], val: V3 | null) => {
      for (let i = 0; i < 3; i++) {
        const gi = eq[dof0 + i];
        if (gi < 0) continue;
        if (val) rhs[gi] += val[i];
        for (let j = 0; j < 3; j++) {
          const gj = eq[dof0 + j];
          if (gj >= gi && M[3 * i + j] !== 0) K.add(gi, gj, M[3 * i + j]);
        }
      }
    };
    const outer = (n: V3, k: number) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => k * n[i] * n[j]));
    const kPen = 1e6 * maxDiag;
    for (const p of penalties) addBlock(p.dof0, outer(p.n, kPen), scale(p.n, kPen * p.val));
    for (const s of springs) addBlock(6 * s.n, s.dir ? outer(s.dir, s.k) : [s.k, 0, 0, 0, s.k, 0, 0, 0, s.k], null);
    tSetup = now();
    progress("Beams: solving", 0.3);
    const factored = K.factor();
    if (factored >= 0) {
      let g = 0;
      while (g < 6 * nn && eq[g] !== factored) g++;
      throw new FeaError(notHeld(g));
    }
    const x = Float64Array.from(rhs);
    K.solve(x);
    U = new Float64Array(6 * nn);
    for (let g = 0; g < 6 * nn; g++) U[g] = eq[g] >= 0 ? x[eq[g]] : fixedVal[g];
    tSolve = now();
    eqA = eq;
    topA = top;
    KA = K;
  } else {
    // with the solid parts: the members (bars, their end links in) in the finite element core, their oblique holds
    // and springs as entries, and where each node may rest on the solids: its sections' footprints there
    const fe = feCoreNow();
    if (!fe) throw new Error("the frame members of a study with solid parts are solved in the finite element core");
    const diag = new Float64Array(6 * nn);
    for (const e of els) {
      const kw = toWorld(localK(mems[e.m], e.L), e);
      kWorld.push(kw);
      const d = dofsOf(e);
      for (let i = 0; i < 12; i++) diag[d[i]] += kw[13 * i];
    }
    let maxDiag = 0;
    for (let g = 0; g < 6 * nn; g++)
      if (!isFixed[g]) {
        maxDiag = Math.max(maxDiag, diag[g]);
        neq++;
      }
    const rhs = Float64Array.from(F);
    const entIdx: number[] = [],
      entVal: number[] = [];
    // (the core adds an entry off the diagonal of a node's block on both sides of it)
    const addBlock3 = (n: number, kind: number, M: number[], val: V3 | null) => {
      for (let i = 0; i < 3; i++) {
        const gi = 6 * n + 3 * kind + i;
        if (isFixed[gi]) continue;
        if (val) rhs[gi] += val[i];
        for (let j = 0; j < 3; j++) {
          const gj = 6 * n + 3 * kind + j;
          if (isFixed[gj] || M[3 * i + j] === 0) continue;
          entIdx.push(n, 3 * kind + i, n, 3 * kind + j);
          entVal.push(i === j ? M[3 * i + j] : M[3 * i + j] / 2);
        }
      }
    };
    const outer = (n: V3, k: number) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => k * n[i] * n[j]));
    const kPen = 1e6 * maxDiag;
    for (const p of penalties) addBlock3(Math.floor(p.dof0 / 6), (p.dof0 % 6) / 3, outer(p.n, kPen), scale(p.n, kPen * p.val));
    for (const s of springs) addBlock3(s.n, 0, s.dir ? outer(s.dir, s.k) : [s.k, 0, 0, 0, s.k, 0, 0, 0, s.k], null);
    const kb = new Float64Array(144 * ne);
    kWorld.forEach((kw, ei) => kb.set(kw, 144 * ei));
    const pos = new Float64Array(3 * nn);
    nodePos.forEach((p, n) => pos.set(p, 3 * n));
    const bars = { nodes: Uint32Array.from(els.flatMap((e) => [e.n0, e.n1])), k: kb };
    kept.core = fe.shells(pos, new Uint32Array(0), null, new Float64Array(0), new Uint32Array(0), bars);
    const sc = kept.core;
    if (!sc) throw new Error("the finite element core cannot model frame members");
    // where each node may rest on the solids: its members' sides from it to their elements' middles where they run in
    // a solid (pushed into a socket, through a bore, onto a spigot, along a face), and a member's section at its end
    // (standing on a face), filled with points closer than the solid's elements, each weighed by the area it stands for
    const spots: WallSpot[] = [];
    const elsOf: number[][] = nodePos.map(() => []);
    els.forEach((e, ei) => {
      elsOf[e.n0].push(ei);
      elsOf[e.n1].push(ei);
    });
    const MOST = 2000;
    for (let n = 0; n < nn; n++) {
      const P: V3[] = [],
        W: number[] = [];
      for (const ei of elsOf[n]) {
        const e = els[ei],
          m = mems[e.m];
        if (!(hOf[e.m] < Infinity)) continue;
        const step = 0.25 * hOf[e.m];
        const eps = Math.max(0.01, 1e-4 * m.L);
        const c = e.n0 === n ? e.p0 : e.p1;
        const sc = dot(sub(c, m.a), m.d),
          sm = (sc + dot(sub(e.n0 === n ? e.p1 : e.p0, m.a), m.d)) / 2;
        if ((Math.abs(sc - m.s0) <= eps || Math.abs(sc - m.s1) <= eps) && near(m, sc)) {
          const { pts, w } = sectionPoints(m.sec, step, MOST);
          pts.forEach(([pu, pv], i) => {
            P.push(add(c, add(scale(m.u, pu), scale(m.v, pv))));
            W.push(w[i]);
          });
        }
        for (const [ra, rb] of runs[e.m]) {
          const a = Math.max(Math.min(sc, sm), ra),
            b = Math.min(Math.max(sc, sm), rb);
          if (b - a <= eps) continue;
          const { pts, w } = sidePoints(m.sec, b - a, step, MOST);
          const o = add(m.a, scale(m.d, a));
          pts.forEach(([pu, pv, x], i) => {
            P.push(add(o, add(scale(m.d, x), add(scale(m.u, pu), scale(m.v, pv)))));
            W.push(w[i]);
          });
        }
      }
      if (P.length) spots.push({ node: n, pts: P, w: W });
    }
    const partOf = Int32Array.from(memOfNode.map((ms) => mems[ms[0] ?? 0].part));
    const links: number[] = [];
    for (const ms of memOfNode) for (let i = 1; i < ms.length; i++) if (mems[ms[i]].part !== mems[ms[0]].part) links.push(mems[ms[0]].part, mems[ms[i]].part);
    const heldParts = new Set<number>();
    for (let n = 0; n < nn; n++) if (supOfNode[n] >= 0) for (const mi of memOfNode[n]) heldParts.add(mems[mi].part);
    const f = new Float64Array(6 * nn);
    for (let g = 0; g < 6 * nn; g++) if (!isFixed[g]) f[g] = rhs[g];
    // (with walls) where a wall's fibre through it (a to b) comes within reach of a member's material (its section's
    // outline along it), and how the wall's node there moves and turns with the member's section
    const sAlong = els.map((e) => [dot(sub(e.p0, mems[e.m].a), mems[e.m].d), dot(sub(e.p1, mems[e.m].a), mems[e.m].d)]);
    const boxOf = mems.map((m) => {
      if (!m.els.length) return null;
      const lo: V3 = [Infinity, Infinity, Infinity],
        hi: V3 = [-Infinity, -Infinity, -Infinity];
      for (const ei of m.els)
        for (const p of [els[ei].p0, els[ei].p1])
          for (let k = 0; k < 3; k++) {
            lo[k] = Math.min(lo[k], p[k] - m.size);
            hi[k] = Math.max(hi[k], p[k] + m.size);
          }
      return [lo, hi] as [V3, V3];
    });
    // a wall's fibre is fixed to a member where it touches it: the face lying on it (one end of the fibre), or the
    // whole fibre where the wall's edge or a hole's side meets it (both ends, so the wall turns with it there too)
    const follow = (a: V3, b: V3, reach: number): MemberTie[] => {
      const out: MemberTie[] = [];
      for (let mi = 0; mi < nm; mi++) {
        const m = mems[mi],
          box = boxOf[mi];
        if (!box || [0, 1, 2].some((k) => Math.max(a[k], b[k]) + reach < box[0][k] || Math.min(a[k], b[k]) - reach > box[1][k])) continue;
        const along = (q: V3) => dot(sub(q, m.a), m.d);
        const gap = (q: V3) => {
          const r = sub(q, m.a),
            s = dot(r, m.d);
          return Math.hypot(materialGap(m.sec, dot(r, m.u), dot(r, m.v)), s < m.s0 ? m.s0 - s : s > m.s1 ? s - m.s1 : 0);
        };
        let on = [a, b].filter((q) => gap(q) <= reach);
        if (!on.length) on = [scale(add(a, b), 0.5)].filter((q) => gap(q) <= reach);
        for (const q of on) {
          // the element there, its elements in turn along it
          const at = along(q);
          let k = 0;
          while (k < m.els.length - 1 && sAlong[m.els[k]][1] < at) k++;
          const e = els[m.els[k]];
          const [s0, s1] = sAlong[m.els[k]];
          const xi = s1 > s0 ? Math.max(0, Math.min(1, (at - s0) / (s1 - s0))) : 0;
          out.push({ n0: e.n0, n1: e.n1, part: m.part, at: q, C: tieRows(m, e, xi, q) });
        }
      }
      return out;
    };
    tSetup = now();
    progress("Beams: solving with the solid parts", 0.3);
    const got = yield {
      t: "solve",
      sc,
      pos,
      isFixed,
      fixedVal,
      f,
      idx: Uint32Array.from(entIdx),
      val: Float64Array.from(entVal),
      spots,
      notHeld,
      partOf,
      links,
      held: [...heldParts],
      supports: supportSel.map((sel) => sel.nodes.length),
      bars,
      follow,
    };
    if (!("U" in got)) throw new Error("the mixed study answered the members' solve with something else");
    U = Float64Array.from(got.U);
    on = got.on;
    tieForces = got.forces ?? null;
    for (let g = 0; g < 6 * nn; g++) if (isFixed[g]) U[g] = fixedVal[g];
    tSolve = now();
  }
  progress("Beams: stresses", 0.6);

  // ---- element forces, internal forces at the nodes, reactions ----
  const Fint = new Float64Array(6 * nn);
  const res0: Float64Array[] = [];
  const res1: Float64Array[] = [];
  const dl = new Float64Array(12);
  const dw = new Float64Array(12);
  const kLoc: Float64Array[] = [];
  for (let ei = 0; ei < ne; ei++) {
    const e = els[ei];
    const d = dofsOf(e);
    for (let i = 0; i < 12; i++) dw[i] = U[d[i]];
    const kw = kWorld[ei];
    for (let i = 0; i < 12; i++) {
      let s = 0;
      for (let j = 0; j < 12; j++) s += kw[12 * i + j] * dw[j];
      Fint[d[i]] += s;
    }
    toLocal(e, dw, dl);
    const kl = localK(mems[e.m], e.L);
    kLoc.push(kl);
    const f = new Float64Array(12);
    for (let i = 0; i < 12; i++) {
      let s = 0;
      for (let j = 0; j < 12; j++) s += kl[12 * i + j] * dl[j];
      f[i] = s;
    }
    const r0 = new Float64Array(6),
      r1 = new Float64Array(6);
    for (let k = 0; k < 6; k++) {
      r0[k] = -f[k];
      r1[k] = f[6 + k];
    }
    res0.push(r0);
    res1.push(r1);
  }
  // (the ties to walls carry their share at the nodes)
  if (tieForces) for (let g = 0; g < 6 * nn; g++) Fint[g] += tieForces[g];
  // springs push back on the frame too
  const Fspring = new Float64Array(6 * nn);
  for (const s of springs)
    for (let i = 0; i < 3; i++) {
      let v = 0;
      for (let j = 0; j < 3; j++) v += (s.dir ? s.k * s.dir[i] * s.dir[j] : i === j ? s.k : 0) * U[6 * s.n + j];
      Fspring[6 * s.n + i] += v;
    }
  // equilibrium where nothing holds: the solve's residual
  let resid = 0,
    fmax = 0;
  const held = new Uint8Array(nn);
  for (let n = 0; n < nn; n++) if (holds[n][0].length || holds[n][1].length || (on && on[n] >= 0)) held[n] = 1;
  for (let g = 0; g < 6 * nn; g++) {
    fmax = Math.max(fmax, Math.abs(F[g]));
    if (!held[Math.floor(g / 6)]) resid = Math.max(resid, Math.abs(Fint[g] + Fspring[g] - F[g]));
  }
  const residual = fmax > 0 ? resid / fmax : 0;

  // reactions: what each support pushes on the frame with (what holds the nodes balances the elements)
  const supportsOut: StructuralResult["supports"] = inp.supports.map((s, si) => {
    const sel = supportSel[si];
    const R: V3 = [0, 0, 0];
    for (const n of sel.nodes) {
      if (supOfNode[n] !== si) continue;
      for (let k = 0; k < 3; k++) R[k] += s.spring ? -Fspring[6 * n + k] : Fint[6 * n + k] + Fspring[6 * n + k] - F[6 * n + k];
    }
    const at = centroid(sel);
    // each held node and the way out of the face it is held on (6 numbers each, as the results' view reads them)
    const markers = new Float32Array(6 * sel.nodes.length);
    sel.nodes.forEach((n, i) => {
      markers.set(nodePos[n], 6 * i);
      markers.set(sel.dir ?? [0, 0, 1], 6 * i + 3);
    });
    let give = 0;
    if (s.spring) {
      for (const n of sel.nodes) give += s.dir ? Math.abs(dot([U[6 * n], U[6 * n + 1], U[6 * n + 2]], norm(s.dir))) : Math.hypot(U[6 * n], U[6 * n + 1], U[6 * n + 2]);
      give /= sel.nodes.length;
    }
    return {
      region: describeRegion(s.region),
      ...(s.dir ? { dir: norm(s.dir) } : {}),
      at,
      nodes: sel.nodes.length,
      reaction: R,
      markers,
      ...(s.spring ? { kind: "spring" as const, spring: { ...(s.spring.rate !== undefined ? { rate: s.spring.rate } : {}), ...(s.spring.perArea !== undefined ? { perArea: s.spring.perArea } : {}), give } } : {}),
      ...(s.move ? { kind: "move" as const, moved: s.move } : {}),
      ...(s.pin
        ? {
            kind: "pin" as const,
            pin: { tight: true, slide: s.pin.slide, share: 1, pressure: s.region.t === "cyl" && s.region.d * s.region.length > 0 ? len(R) / (s.region.d * s.region.length) : 0, d: s.region.t === "cyl" ? s.region.d : 0, length: s.region.t === "cyl" ? s.region.length : 0, axis: norm(s.region.t === "cyl" ? s.region.axis : (s.dir ?? [0, 0, 1])), rounds: 0 },
          }
        : {}),
    };
  });
  const applied: V3 = [0, 0, 0];
  for (let n = 0; n < nn; n++) for (let k = 0; k < 3; k++) applied[k] += F[6 * n + k];
  const reaction: V3 = [0, 0, 0];
  for (const s of supportsOut) for (let k = 0; k < 3; k++) reaction[k] += s.reaction[k];
  const equilibrium = len(applied) > 1e-9 ? len(add(applied, reaction)) / len(applied) : 0;

  // ---- stresses: section forces at each point of the real members ----
  const cycles = inp.cycles;
  const allow = inp.materials.map((m) => allowableStress(m, cycles));
  /** von Mises at a point (y', z') of a section, from the section forces there */
  const vmAt = (m: Mem, r: ArrayLike<number>, y: number, z: number): { vm: number; sx: number } => {
    const [N, Vy, Vz, T, My, Mz] = [r[0], r[1], r[2], r[3], r[4], r[5]];
    const sx = N / m.sec.A + (My * z) / m.Iy - (Mz * y) / m.Iz;
    const As = m.sec.kappa * m.sec.A;
    const tv = (Math.abs(Vy) / As) * Math.max(0, 1 - (y / Math.max(m.hy, 1e-9)) ** 2) + (Math.abs(Vz) / As) * Math.max(0, 1 - (z / Math.max(m.hz, 1e-9)) ** 2);
    const tau = Math.abs(T) * m.sec.tau + tv;
    return { vm: Math.sqrt(sx * sx + 3 * tau * tau), sx };
  };
  const rAt = (ei: number, xi: number, out: Float64Array) => {
    const r0 = res0[ei],
      r1 = res1[ei];
    for (let k = 0; k < 6; k++) out[k] = k < 4 ? 0.5 * (r0[k] + r1[k]) : (1 - xi) * r0[k] + xi * r1[k];
  };
  // per member: the section forces and the peak stress at the section's corners
  const rr = new Float64Array(6);
  const memberOut: BeamMemberResult[] = mems
    .map((m) => {
      let axial = 0,
        shear = 0,
        torque = 0,
        moment = 0,
        stress = 0;
      let at: V3 = m.a;
      for (const ei of m.els) {
        const e = els[ei];
        for (const xi of [0, 1]) {
          rAt(ei, xi, rr);
          if (Math.abs(rr[0]) > Math.abs(axial)) axial = rr[0];
          shear = Math.max(shear, Math.hypot(rr[1], rr[2]));
          torque = Math.max(torque, Math.abs(rr[3]));
          moment = Math.max(moment, Math.hypot(rr[4], rr[5]));
          // the corners, and the neutral axis where shear peaks
          for (const [y, z] of [...m.corners, [0, 0] as [number, number]]) {
            const v = vmAt(m, rr, y, z).vm;
            if (v > stress) {
              stress = v;
              at = add(xi ? e.p1 : e.p0, add(scale(e.ey, y + m.cy), scale(e.ez, z + m.cz)));
            }
          }
        }
      }
      return { part: m.name, length: m.L, axial, shear, torque, moment, stress, at, safety: stress > 0 ? Math.min(allow[m.mat].value / stress, 1e6) : 1e6 };
    })
    .filter((_, i) => mems[i].els.length > 0);

  // ---- fields on the members' meshes ----
  const ranges: StructuralResult["ranges"] = { stress: [Infinity, -Infinity], disp: [0, 0], strain: [Infinity, -Infinity], safety: [Infinity, -Infinity] };
  let maxDisp = { value: 0, at: [0, 0, 0] as V3 };
  let maxStress = { value: 0, at: [0, 0, 0] as V3 };
  let maxStrain = { value: 0, at: [0, 0, 0] as V3 };
  let minSafety: SafetyAt = { value: Infinity, at: [0, 0, 0], mode: allow[0].basis, allowable: allow[0].value, material: inp.materials[0].name };
  const memOfPart = new Map<number, number>();
  mems.forEach((m, i) => memOfPart.set(m.part, i));
  /** where a point sits on a member: the nearest of its elements and how far along it */
  const locate = (m: Mem, p: V3): { ei: number; xi: number } => {
    let best = { ei: m.els[0], xi: 0, d: Infinity };
    for (const ei of m.els) {
      const e = els[ei];
      const p0 = e.p0;
      const t = Math.max(0, Math.min(1, dot(sub(p, p0), e.ex) / e.L));
      const q = add(p0, scale(e.ex, t * e.L));
      const dd = len(sub(p, q));
      if (dd < best.d - 1e-9) best = { ei, xi: t, d: dd };
    }
    return best;
  };
  /** the displacement of a point of a member at (ei, xi) offset r across it, from a field of node DOFs, in world axes */
  const dispAt = (ei: number, xi: number, ry: number, rz: number, field: Float64Array, out: Float64Array) => {
    const e = els[ei];
    const d = dofsOf(e);
    for (let i = 0; i < 12; i++) dw[i] = field[d[i]];
    toLocal(e, dw, dl);
    const L = e.L;
    const N1 = 1 - 3 * xi * xi + 2 * xi ** 3,
      N2 = xi - 2 * xi * xi + xi ** 3,
      N3 = 3 * xi * xi - 2 * xi ** 3,
      N4 = -xi * xi + xi ** 3;
    const D1 = -6 * xi + 6 * xi * xi,
      D2 = 1 - 4 * xi + 3 * xi * xi,
      D3 = 6 * xi - 6 * xi * xi,
      D4 = -2 * xi + 3 * xi * xi;
    const ux = (1 - xi) * dl[0] + xi * dl[6];
    const uy = N1 * dl[1] + N2 * L * dl[5] + N3 * dl[7] + N4 * L * dl[11];
    const uz = N1 * dl[2] - N2 * L * dl[4] + N3 * dl[8] - N4 * L * dl[10];
    const tx = (1 - xi) * dl[3] + xi * dl[9];
    const tz = (D1 * dl[1] + D2 * L * dl[5] + D3 * dl[7] + D4 * L * dl[11]) / L;
    const ty = -(D1 * dl[2] - D2 * L * dl[4] + D3 * dl[8] - D4 * L * dl[10]) / L;
    // the point turns with the section: θ × (0, ry, rz)
    const lx = ux + ty * rz - tz * ry,
      ly = uy - tx * rz,
      lz = uz + tx * ry;
    for (let k = 0; k < 3; k++) out[k] = e.ex[k] * lx + e.ey[k] * ly + e.ez[k] * lz;
  };
  const tmp = new Float64Array(3);
  const partsOut: PartField[] = inp.parts.map((p, pi) => {
    // (mixed: a solid part's field is the solids' study's)
    if (mix && !mix.mine[pi]) {
      const none = new Float32Array(0);
      return { id: p.id, name: p.name, positions: none, normals: null, indices: new Uint32Array(0), disp: none, stress: none, strain: none, safety: none };
    }
    const mi = memOfPart.get(pi);
    const P = p.mesh.positions;
    const nv = P.length / 3;
    const disp = new Float32Array(3 * nv),
      stress = new Float32Array(nv),
      strain = new Float32Array(nv),
      safety = new Float32Array(nv).fill(1e6);
    if (mi !== undefined && mems[mi].els.length) {
      const m = mems[mi];
      const al = allow[m.mat].value;
      for (let v = 0; v < nv; v++) {
        const q: V3 = [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
        const { ei, xi } = locate(m, q);
        const e = els[ei];
        const c = add(e.p0, scale(e.ex, xi * e.L));
        const off = sub(q, c);
        const ry = dot(off, e.ey),
          rz = dot(off, e.ez);
        dispAt(ei, xi, ry, rz, U, tmp);
        disp[3 * v] = tmp[0];
        disp[3 * v + 1] = tmp[1];
        disp[3 * v + 2] = tmp[2];
        rAt(ei, xi, rr);
        const { vm, sx } = vmAt(m, rr, ry - m.cy, rz - m.cz);
        stress[v] = vm;
        strain[v] = sx / m.E;
        safety[v] = vm > 0 ? Math.min(al / vm, 1e6) : 1e6;
        const dm = Math.hypot(tmp[0], tmp[1], tmp[2]);
        if (dm > maxDisp.value) maxDisp = { value: dm, at: q };
        if (vm > maxStress.value) maxStress = { value: vm, at: q };
        if (Math.abs(strain[v]) > Math.abs(maxStrain.value)) maxStrain = { value: strain[v], at: q };
        if (safety[v] < minSafety.value) minSafety = { value: safety[v], at: q, mode: allow[m.mat].basis, allowable: al, material: inp.materials[m.mat].name };
      }
    }
    for (let v = 0; v < nv; v++) {
      ranges.disp[1] = Math.max(ranges.disp[1], Math.hypot(disp[3 * v], disp[3 * v + 1], disp[3 * v + 2]));
      ranges.stress[0] = Math.min(ranges.stress[0], stress[v]);
      ranges.stress[1] = Math.max(ranges.stress[1], stress[v]);
      ranges.strain[0] = Math.min(ranges.strain[0], strain[v]);
      ranges.strain[1] = Math.max(ranges.strain[1], strain[v]);
      ranges.safety[0] = Math.min(ranges.safety[0], safety[v]);
      ranges.safety[1] = Math.max(ranges.safety[1], safety[v]);
    }
    return { id: p.id, name: p.name, positions: Float32Array.from(P), normals: p.normals ?? null, indices: p.mesh.indices, disp, stress, strain, safety };
  });
  // the section corners can peak between mesh vertices: the members' own peaks count too
  for (const mo of memberOut) {
    if (mo.stress > maxStress.value) maxStress = { value: mo.stress, at: mo.at };
    const m = mems.find((x) => x.name === mo.part)!;
    if (mo.safety < minSafety.value) minSafety = { value: mo.safety, at: mo.at, mode: allow[m.mat].basis, allowable: allow[m.mat].value, material: inp.materials[m.mat].name };
  }
  // the beam nodes' own movement (a mesh may be coarser than the bending shape)
  for (let n = 0; n < nn; n++) {
    const dm = Math.hypot(U[6 * n], U[6 * n + 1], U[6 * n + 2]);
    if (dm > maxDisp.value) maxDisp = { value: dm, at: nodePos[n] };
  }
  ranges.disp[1] = Math.max(ranges.disp[1], maxDisp.value);
  const hotSpots = [...memberOut]
    .sort((a, b) => b.stress - a.stress)
    .slice(0, 5)
    .filter((h) => h.stress > 0)
    .map((h) => ({ at: h.at, stress: h.stress, safety: h.safety }));
  const tPost = now();

  // ---- buckling: K + λ·Kg singular, Kg from the members' axial forces ----
  let buckling: BucklingResult | undefined;
  let beamBuckling: BeamResult["buckling"];
  const pushed = memberOut.some((m) => m.axial < -1e-6 * Math.max(1, ...memberOut.map((x) => Math.abs(x.axial))));
  const loaded = inp.loads.length > 0 || !!inp.accel;
  // (mixed: buckling with the solids is not solved here; a study with buckling solves them all as solids)
  if (pushed && loaded && !mix) {
    const eq = eqA,
      top = topA,
      K = KA!;
    progress("Beams: buckling", 0.75);
    const tb = now();
    const want = Math.max(1, inp.buckling?.modes ?? 1);
    const Kg = new Skyline(neq, top);
    for (let ei = 0; ei < ne; ei++) {
      const e = els[ei];
      const N = 0.5 * (res0[ei][0] + res1[ei][0]);
      const kg = toWorld(localKg(mems[e.m], e.L, N), e);
      const d = dofsOf(e);
      for (let i = 0; i < 12; i++) {
        const gi = eq[d[i]];
        if (gi < 0) continue;
        for (let j = 0; j < 12; j++) {
          const gj = eq[d[j]];
          if (gj >= gi && kg[12 * i + j] !== 0) Kg.add(gi, gj, kg[12 * i + j]);
        }
      }
    }
    // subspace iteration on K⁻¹(−Kg): its largest μ is 1/λ of the lowest buckling factor
    const q = Math.min(neq, 2 * want + 6);
    const dotv = (a: Float64Array, b: Float64Array) => {
      let t = 0;
      for (let j = 0; j < neq; j++) t += a[j] * b[j];
      return t;
    };
    const seed = (i: number) => {
      const v = new Float64Array(neq);
      for (let j = 0; j < neq; j++) v[j] = Math.sin(1.3 * (j + 1) * (i + 1) + 0.4 * i) + 0.3 * Math.cos(0.7 * j * (i + 1) + i);
      return v;
    };
    let X: Float64Array[] = [...Array(q).keys()].map(seed);
    let seeds = q;
    const tmpV = new Float64Array(neq);
    let mus: number[] = [];
    let prev: number[] = [];
    let iterations = 0;
    let converged = false;
    for (; iterations < 100; iterations++) {
      // Y = K⁻¹(−Kg X), keeping K Y = −Kg X
      const Q: Float64Array[] = [],
        KQ: Float64Array[] = [];
      for (const xv of X) {
        Kg.mul(xv, tmpV);
        const ky = new Float64Array(neq);
        for (let j = 0; j < neq; j++) ky[j] = -tmpV[j];
        const y = Float64Array.from(ky);
        K.solve(y);
        // made K-orthonormal to the ones before (twice, for round-off); a vector that adds nothing is dropped
        const n0 = dotv(y, ky);
        for (let pass = 0; pass < 2; pass++)
          for (let j = 0; j < Q.length; j++) {
            const c = dotv(KQ[j], y);
            for (let t = 0; t < neq; t++) {
              y[t] -= c * Q[j][t];
              ky[t] -= c * KQ[j][t];
            }
          }
        const nn2 = dotv(y, ky);
        if (!(nn2 > 1e-12 * Math.abs(n0)) || !(nn2 > 0)) continue;
        const sc = 1 / Math.sqrt(nn2);
        for (let t = 0; t < neq; t++) {
          y[t] *= sc;
          ky[t] *= sc;
        }
        Q.push(y);
        KQ.push(ky);
      }
      const qq = Q.length;
      if (!qq) break;
      // Rayleigh–Ritz in the K-orthonormal basis: Qᵀ(−Kg)Q z = μ z
      const Ar = new Float64Array(qq * qq);
      for (let j = 0; j < qq; j++) {
        Kg.mul(Q[j], tmpV);
        for (let i = 0; i <= j; i++) Ar[i * qq + j] = Ar[j * qq + i] = -dotv(Q[i], tmpV);
      }
      const { val, V } = jacobi(Ar, qq);
      const idx = [...val.keys()].sort((a, b) => val[b] - val[a]);
      mus = idx.map((i) => val[i]);
      X = idx.map((ci) => {
        const v = new Float64Array(neq);
        for (let a = 0; a < qq; a++) {
          const za = V[a * qq + ci];
          if (za === 0) continue;
          const y = Q[a];
          for (let t = 0; t < neq; t++) v[t] += za * y[t];
        }
        let mx = 0;
        for (let t = 0; t < neq; t++) mx = Math.max(mx, Math.abs(v[t]));
        if (mx > 0) for (let t = 0; t < neq; t++) v[t] /= mx;
        return v;
      });
      // vectors dropped as dependent come back as fresh ones
      while (X.length < q) X.push(seed(seeds++));
      const pos = mus.filter((m) => m > 0).slice(0, want);
      if (prev.length === pos.length && pos.every((m, i) => Math.abs(m - prev[i]) <= 1e-9 * Math.abs(m)) && (pos.length || iterations > 8)) {
        converged = true;
        iterations++;
        break;
      }
      prev = pos;
    }
    const factors = mus.filter((m) => m > 0).slice(0, want).map((m) => 1 / m);
    const neg = mus.filter((m) => m < 0);
    const reversed = neg.length ? 1 / -Math.min(...neg) : null;
    // the shapes on the members, and where each moves most
    const shapes = X.slice(0, factors.length).map((v) => {
      const full = new Float64Array(6 * nn);
      for (let g = 0; g < 6 * nn; g++) full[g] = eq[g] >= 0 ? v[eq[g]] : 0;
      return full;
    });
    const peaks: V3[] = [];
    for (const sh of shapes) {
      let best = 0,
        at: V3 = [0, 0, 0],
        bm = "";
      for (let n = 0; n < nn; n++) {
        const dm = Math.hypot(sh[6 * n], sh[6 * n + 1], sh[6 * n + 2]);
        if (dm > best) {
          best = dm;
          at = nodePos[n];
          bm = memOfNode[n].map((mi) => mems[mi].name)[0] ?? "";
        }
      }
      peaks.push(at);
      if (!beamBuckling && factors.length) beamBuckling = { factor: factors[0], member: bm };
    }
    if (inp.buckling) {
      buckling = { factors, peaks, reversed, iterations, converged, ms: now() - tb };
      // the buckled shapes on the meshes, scaled so the largest movement is 1
      partsOut.forEach((pf, pi) => {
        const mi = memOfPart.get(pi);
        if (mi === undefined || !mems[mi].els.length) return;
        const m = mems[mi];
        const P = pf.positions;
        const nv = P.length / 3;
        pf.modes = shapes.map((sh) => {
          let mx = 0;
          for (let n = 0; n < nn; n++) mx = Math.max(mx, Math.hypot(sh[6 * n], sh[6 * n + 1], sh[6 * n + 2]));
          const out = new Float32Array(3 * nv);
          for (let v = 0; v < nv; v++) {
            const q: V3 = [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
            const { ei, xi } = locate(m, q);
            const e = els[ei];
            const off = sub(q, add(e.p0, scale(e.ex, xi * e.L)));
            dispAt(ei, xi, dot(off, e.ey), dot(off, e.ez), sh, tmp);
            for (let k = 0; k < 3; k++) out[3 * v + k] = mx > 0 ? tmp[k] / mx : 0;
          }
          return out;
        });
      });
    } else if (beamBuckling && beamBuckling.factor < 3)
      warnings.push(
        `The frame would buckle at ${beamBuckling.factor.toFixed(2)}× these loads (${beamBuckling.member} moves most): pushed members that slender bow out sideways long before they crush. Add buckling to the analysis to see the shape, and brace or thicken ${beamBuckling.member}.`,
      );
  }

  // ---- notes ----
  const secs = [...new Set(mems.map((m) => m.sec.estimated).filter((s): s is string => !!s))];
  notes.push(`${nm} member${nm === 1 ? "" : "s"} as beams through their centre lines (${ne} elements), joined rigidly at ${joints} joint${joints === 1 ? "" : "s"} as welds are`);
  const linkedEnds = els.reduce((n, e) => n + (e.o0 ? 1 : 0) + (e.o1 ? 1 : 0), 0);
  if (linkedEnds) {
    const one = linkedEnds === 1;
    notes.push(`${linkedEnds} member end${one ? " stops" : "s stop"} short of the joint${one ? " it meets" : "s they meet"} (against another member's face): ${one ? "it bends" : "each bends"} from where its material ends, held to the joint by the stiff member it butts against`);
  }
  if (mems.some((m) => m.sec.kind === "extrusion")) notes.push("bolted extrusion corners with brackets give a little at the joints, so the real frame bends somewhat more than this");
  if (mems.some((m) => m.sec.kind === "angle")) notes.push("angles are taken at their centroid and principal axes, so loads off their centroid twist them less than in reality");
  notes.push(...secs);
  if (residual > 1e-6) warnings.push(`The beam solve left a residual of ${residual.toExponential(1)}; the frame may be close to moving freely somewhere.`);
  // mixed: where the members rest on the solid parts, each pair with the area joined: a member along a part (pushed
  // into it, through it, or lying along it) over its outline's length where an element rests on the part at both
  // ends, one that stands on a part over its section
  const glued: { parts: [string, string]; area: number }[] = [];
  if (on) {
    const got = new Map<string, { parts: [string, string]; area: number }>();
    const put = (solid: number, part: number, area: number) => {
      const key = `${solid} ${part}`;
      const g = got.get(key) ?? { parts: [inp.parts[solid].name, inp.parts[part].name] as [string, string], area: 0 };
      g.area += area;
      got.set(key, g);
    };
    const along = new Uint8Array(nn);
    for (const e of els) {
      if (on[e.n0] < 0 || on[e.n0] !== on[e.n1]) continue;
      const m = mems[e.m];
      put(on[e.n0], m.part, perimeterOf(m.sec) * e.L);
      along[e.n0] = along[e.n1] = 1;
    }
    for (let n = 0; n < nn; n++) if (on[n] >= 0 && !along[n]) for (const mi of new Set(memOfNode[n])) put(on[n], mems[mi].part, mems[mi].sec.A);
    glued.push(...got.values());
  }

  const hAvg = els.reduce((t, e) => t + e.L, 0) / ne;
  const materials = inp.materials.map((m: MechMaterial, i) => ({ name: m.name, E: m.E, yield: m.yield, allowable: allow[i].value, basis: allow[i].basis, layerFactor: m.layerFactor, assumed: !!m.assumed }));
  const tEnd = now();
  progress("Beams: done", 1);
  return {
    label: inp.label,
    mesh: { h: hAvg, cell: [hAvg, hAvg, hAvg], grid: [ne, 0, 0], elements: ne, nodes: nn, dofs: neq, levels: 0, partial: 0 },
    solve: { iterations: 1, residual, converged: residual < 1e-6, history: [residual], ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tPost - tSolve, total: tEnd - t0 } },
    maxDisp,
    maxStress: { ...maxStress, nearBoundary: false, away: null },
    maxStrain,
    minSafety: { ...minSafety, value: Number.isFinite(minSafety.value) ? minSafety.value : 1e6, nearBoundary: false, away: null },
    layer: null,
    hotSpots,
    applied,
    reaction,
    equilibrium,
    mass: massKg * 1000,
    volume,
    loads: loadsOut,
    supports: supportsOut,
    gravity,
    parts: partsOut,
    ranges,
    warnings,
    materials,
    ...(buckling ? { buckling } : {}),
    ...(glued.length ? { glued } : {}),
    beams: { members: memberOut, elements: ne, nodes: nn, joints, ...(beamBuckling ? { buckling: beamBuckling } : {}), notes },
  };
}
