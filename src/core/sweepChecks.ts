// Checks that moving parts clear everything through their whole motion, not
// only where they are drawn. Each moving part is swept through a full cycle
// of the drive against every part that does not move with it: points spread
// over each part's surface are tested against the other's closed surface
// mesh at every position. A part that cuts into another on the way round
// fails, saying at what angle, how deep, where, and how far to move what; one
// that only comes to touch a part it is well clear of at rest warns that it
// rubs. Contact that is meant is neither: a wheel on its track, a roller on a
// tower or a tyre on the disc it drives (rolls_on:, or any two surfaces that
// meet without sliding as the parts turn against each other) is held to what
// rolling needs instead: the two meet, and the soft one is pressed in no
// further than rubber gives. Parts are posed with motionPose, as the preview
// and simulation are.

import { turns, type EvalPart, type Model, type Motion } from "./model";
import type { CheckItem, FixIdea } from "./checks";
import { moveOffAxisIdea } from "./fixIdeas";
import type { ChecksResult } from "../kernel/protocol";
import type { MeshData } from "../kernel/build";
import { closedSurface } from "../kernel/apart";
import { TriBVH } from "../mfg/bvh";
import { applyMat, identity, motionPose, mul, rollRate, type Mat4 } from "./kinematics";
import { NO_SLIP_GAP, isSoft, ownAxis, radial, rollsOnEachOther, slipAt, squeezeAllowed, type Slip } from "./rolling";
import { xformMatrix, type V3 } from "../kernel/recipe";
import { fmtNum } from "../lang/values";
import { motionOfPart, type Holds, type MeshLookup } from "./holds";
import { overlapLimits } from "./overlapLimits";

/** Deeper than this into another part is a collision: two preview meshes together can be off by about 0.5 mm. */
export const HIT_DEPTH = 0.75;
/** Parts this far apart at rest that come within RUB_GAP while moving touch on the way round. */
const RUB_REST = 0.6;
const RUB_GAP = 0.1;
/** Two parts that roll on each other are in contact when their preview meshes are this close: a round rim's facets leave about this. */
const ROLL_GAP = 0.3;
/** Most points spread over one part's surface. */
const MAX_POINTS = 2000;
/**
 * Between the sampled positions, a step a part could have touched or gone into the other part in is halved until what
 * is left moves its points no further than this (mm): two parts 2 mm thick crossing (4 mm of travel) are looked at
 * about eight times on the way through.
 */
const NEAR_STEP = 0.5;
/** Moves are measured as chords between positions, a little shorter than the arcs points follow, and a drive need not run evenly within a step: this much more is allowed for. */
const SLACK = 1.05;
/** Points are measured from the other part's surface out to this far (mm); beyond it they are only known to be at least this far off. */
const FAR = 60;
/** How far down the other part's tree of boxes a point is first measured against: a quick lower bound on its distance. */
const BOUND_DEPTH = 8;
/**
 * A point this deep into the other part, but not a collision, gets a closer look: the moment it goes deepest, and the
 * two surfaces there sampled CLOSE_SPACING apart within CLOSE_R of it, since the points spread over a part are too far
 * apart to find how deep two thin parts crossing really go. At most MAX_CLOSER such looks for a pair.
 */
const LOOK_CLOSER = 0.3;
const CLOSE_SPACING = 0.25;
const CLOSE_R = 2;
const MAX_CLOSER = 3;
/** Depths this close are as deep: a part as deep as it gets for a while is said to be that deep from when it first is. */
const DEPTH_TIE = 0.05;

const pt = (p: V3) => `(${p.map((x) => fmtNum(Math.abs(x) < 0.005 ? 0 : x, 1)).join(", ")})`;
const listOf = (names: string[]) => {
  const a = [...new Set(names)];
  return a.length <= 3 ? a.join(", ").replace(/, ([^,]*)$/, " and $1") : `${a.slice(0, 3).join(", ")} and ${a.length - 3} more`;
};
const instanceOf = (p: EvalPart) => p.id.split(".")[0];

/** The inverse of a placement or pose: they turn, mirror and move, so the inverse turn is the transpose. */
export function rigidInverse(m: Mat4): Mat4 {
  const t: V3 = [m[12], m[13], m[14]];
  return [
    m[0], m[4], m[8], 0,
    m[1], m[5], m[9], 0,
    m[2], m[6], m[10], 0,
    -(m[0] * t[0] + m[1] * t[1] + m[2] * t[2]),
    -(m[4] * t[0] + m[5] * t[1] + m[6] * t[2]),
    -(m[8] * t[0] + m[9] * t[1] + m[10] * t[2]),
    1,
  ]; // prettier-ignore
}

// ---------- each part's surface, indexed, with points spread over it ----------

export interface SweepSurface {
  bvh: TriBVH;
  /** points on the surface, in the part's own frame, cluster by cluster */
  pts: Float64Array;
  /** clusters of nearby points: centre (3 each), radius, first point and point count */
  cc: Float64Array;
  cr: Float64Array;
  cs: Uint32Array;
  cn: Uint32Array;
  lo: V3;
  hi: V3;
  /** +1 when the triangles wind with their normals out */
  out: number;
  /** the welded mesh the tree was built from: corner positions (3 each) and triangles (3 corner indices each) */
  P: number[];
  T: number[];
  /** made the first time a point is nearest an edge or corner of it (see `sideOfNearest`) */
  feat?: Features;
}

/** What the inside test needs at the edges and corners of a surface. */
interface Features {
  /** each triangle's unit normal (3 each) and which of its neighbours shares each of its edges (ab, bc, ca; -1 none or more than one) */
  fn: Float64Array;
  adj: Int32Array;
  /** each corner's normal, its triangles' normals weighted by the angle they meet it at (3 each) */
  vn: Float64Array;
  /** +1 for a triangle of a piece wound with its normals out, -1 for one wound the other way */
  sgn: Int8Array;
}

function features(s: SweepSurface): Features {
  const { P, T } = s;
  const nT = T.length / 3;
  const nV = P.length / 3;
  const fn = new Float64Array(nT * 3);
  const vn = new Float64Array(nV * 3);
  const adj = new Int32Array(nT * 3).fill(-1);
  // pieces: triangles sharing a corner are in one; each piece's volume says which way it is wound
  const root = new Int32Array(nV);
  for (let i = 0; i < nV; i++) root[i] = i;
  const find = (i: number) => {
    while (root[i] !== i) i = root[i] = root[root[i]];
    return i;
  };
  const vol = new Float64Array(nV);
  // each edge's first and second triangle (as triangle * 3 + which edge of it); -1 once a third meets it
  const first = new Map<number, number>();
  const second = new Map<number, number>();
  for (let t = 0; t < nT; t++) {
    const a = T[t * 3],
      b = T[t * 3 + 1],
      c = T[t * 3 + 2];
    const ax = P[a * 3],
      ay = P[a * 3 + 1],
      az = P[a * 3 + 2];
    const ux = P[b * 3] - ax,
      uy = P[b * 3 + 1] - ay,
      uz = P[b * 3 + 2] - az;
    const wx = P[c * 3] - ax,
      wy = P[c * 3 + 1] - ay,
      wz = P[c * 3 + 2] - az;
    let nx = uy * wz - uz * wy,
      ny = uz * wx - ux * wz,
      nz = ux * wy - uy * wx;
    const nl = Math.hypot(nx, ny, nz);
    if (nl > 1e-12) {
      nx /= nl;
      ny /= nl;
      nz /= nl;
      fn[t * 3] = nx;
      fn[t * 3 + 1] = ny;
      fn[t * 3 + 2] = nz;
      // the angle the triangle meets each corner at
      const corner = [a, b, c];
      for (let k = 0; k < 3; k++) {
        const o = corner[k] * 3;
        const p = corner[(k + 1) % 3] * 3;
        const q = corner[(k + 2) % 3] * 3;
        const e1x = P[p] - P[o],
          e1y = P[p + 1] - P[o + 1],
          e1z = P[p + 2] - P[o + 2];
        const e2x = P[q] - P[o],
          e2y = P[q + 1] - P[o + 1],
          e2z = P[q + 2] - P[o + 2];
        const l = Math.hypot(e1x, e1y, e1z) * Math.hypot(e2x, e2y, e2z);
        if (l < 1e-18) continue;
        const ang = Math.acos(Math.max(-1, Math.min(1, (e1x * e2x + e1y * e2y + e1z * e2z) / l)));
        vn[o] += ang * nx;
        vn[o + 1] += ang * ny;
        vn[o + 2] += ang * nz;
      }
    }
    root[find(b)] = find(a);
    root[find(c)] = find(a);
    for (let k = 0; k < 3; k++) {
      const i = T[t * 3 + k];
      const j = T[t * 3 + ((k + 1) % 3)];
      const key = i < j ? i * nV + j : j * nV + i;
      const slot = t * 3 + k;
      const was = first.get(key);
      if (was === undefined) first.set(key, slot);
      else if (was >= 0) {
        const sec = second.get(key);
        if (sec === undefined) {
          // the second triangle on this edge: the two are neighbours there
          second.set(key, slot);
          adj[was] = t;
          adj[slot] = (was / 3) | 0;
        } else {
          // a third (two solids meeting along an edge): none of them can say
          adj[was] = -1;
          adj[sec] = -1;
          first.set(key, -1);
        }
      }
    }
  }
  for (let t = 0; t < nT; t++) {
    const a = T[t * 3] * 3,
      b = T[t * 3 + 1] * 3,
      c = T[t * 3 + 2] * 3;
    vol[find(T[t * 3])] += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  const sgn = new Int8Array(nT);
  for (let t = 0; t < nT; t++) sgn[t] = vol[find(T[t * 3])] >= 0 ? 1 : -1;
  return { fn, adj, vn, sgn };
}

const surfaceCache = new WeakMap<MeshData, SweepSurface | null>();

/** The part's closed surface and points spread over it about evenly (corners, edges and faces), or null when the mesh is open. */
export function sweepSurface(m: MeshData): SweepSurface | null {
  if (surfaceCache.has(m)) return surfaceCache.get(m)!;
  const s = closedSurface(m);
  let out: SweepSurface | null = null;
  if (s) {
    const P = s.positions;
    const T = s.triangles;
    const lo: V3 = [Infinity, Infinity, Infinity];
    const hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < P.length; i += 3)
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], P[i + k]);
        hi[k] = Math.max(hi[k], P[i + k]);
      }
    let area = 0;
    for (let t = 0; t < T.length; t += 3) area += triArea(P, T[t], T[t + 1], T[t + 2]);
    let spacing = Math.max(0.8, Math.sqrt(area / MAX_POINTS));
    let pts = spread(P, T, spacing);
    while (pts.length / 3 > MAX_POINTS * 1.5 && spacing < 1e4) {
      spacing *= 1.4;
      pts = spread(P, T, spacing);
    }
    const bvh = new TriBVH(P, T);
    out = { bvh, ...clusters(pts, lo, hi), lo, hi, out: bvh.signedVolume() >= 0 ? 1 : -1, P, T };
  }
  surfaceCache.set(m, out);
  return out;
}

/** Points grouped by grid cell, so a cluster far from the other part's surface is settled with one test. */
function clusters(pts: Float64Array, lo: V3, hi: V3): Pick<SweepSurface, "pts" | "cc" | "cr" | "cs" | "cn"> {
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const h = Math.min(10, Math.max(2, diag / 20));
  const cells = new Map<string, number[]>();
  for (let i = 0; i < pts.length; i += 3) {
    const k = `${Math.floor((pts[i] - lo[0]) / h)},${Math.floor((pts[i + 1] - lo[1]) / h)},${Math.floor((pts[i + 2] - lo[2]) / h)}`;
    const c = cells.get(k);
    if (c) c.push(i);
    else cells.set(k, [i]);
  }
  const n = cells.size;
  const out = { pts: new Float64Array(pts.length), cc: new Float64Array(n * 3), cr: new Float64Array(n), cs: new Uint32Array(n), cn: new Uint32Array(n) };
  let at = 0;
  let c = 0;
  for (const idx of cells.values()) {
    const m: V3 = [0, 0, 0];
    for (const i of idx) for (let k = 0; k < 3; k++) m[k] += pts[i + k] / idx.length;
    let r = 0;
    out.cs[c] = at / 3;
    out.cn[c] = idx.length;
    for (const i of idx) {
      for (let k = 0; k < 3; k++) out.pts[at + k] = pts[i + k];
      r = Math.max(r, Math.hypot(pts[i] - m[0], pts[i + 1] - m[1], pts[i + 2] - m[2]));
      at += 3;
    }
    out.cc.set(m, c * 3);
    out.cr[c] = r;
    c++;
  }
  return out;
}

function triArea(P: number[], a: number, b: number, c: number): number {
  const ux = P[b * 3] - P[a * 3],
    uy = P[b * 3 + 1] - P[a * 3 + 1],
    uz = P[b * 3 + 2] - P[a * 3 + 2];
  const vx = P[c * 3] - P[a * 3],
    vy = P[c * 3 + 1] - P[a * 3 + 1],
    vz = P[c * 3 + 2] - P[a * 3 + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

/**
 * The corners, then points along each edge and over each triangle no further apart than `spacing`, about as close
 * in every direction: rows parallel to a triangle's longest side, so a long thin one (the side of a pin, a long
 * edge) gets a row or two of points rather than a dense grid across its width and few along its length.
 */
function spread(P: number[], T: number[], spacing: number): Float64Array {
  const out: number[] = [...P];
  const nv = P.length / 3;
  const edges = new Set<number>();
  // points along an edge, once for the two triangles that share it
  const along = (a: number, b: number) => {
    const key = a < b ? a * nv + b : b * nv + a;
    if (edges.has(key)) return;
    edges.add(key);
    const k = Math.ceil(Math.hypot(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]) / spacing);
    for (let i = 1; i < k; i++) {
      const t = i / k;
      out.push(P[a * 3] + (P[b * 3] - P[a * 3]) * t, P[a * 3 + 1] + (P[b * 3 + 1] - P[a * 3 + 1]) * t, P[a * 3 + 2] + (P[b * 3 + 2] - P[a * 3 + 2]) * t);
    }
  };
  for (let t = 0; t < T.length; t += 3) {
    const v = [T[t], T[t + 1], T[t + 2]];
    along(v[0], v[1]);
    along(v[1], v[2]);
    along(v[2], v[0]);
    // the longest side is the base, the third corner the apex
    const len = (i: number, j: number) => Math.hypot(P[v[j] * 3] - P[v[i] * 3], P[v[j] * 3 + 1] - P[v[i] * 3 + 1], P[v[j] * 3 + 2] - P[v[i] * 3 + 2]);
    const sides = [len(0, 1), len(1, 2), len(2, 0)];
    const l = sides.indexOf(Math.max(...sides));
    const a = v[l] * 3,
      b = v[(l + 1) % 3] * 3,
      c = v[(l + 2) % 3] * 3;
    const L = sides[l];
    if (L < 1e-12) continue;
    const ux = P[b] - P[a],
      uy = P[b + 1] - P[a + 1],
      uz = P[b + 2] - P[a + 2];
    const wx = P[c] - P[a],
      wy = P[c + 1] - P[a + 1],
      wz = P[c + 2] - P[a + 2];
    const h = Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) / L;
    const rows = Math.ceil(h / spacing);
    for (let j = 1; j < rows; j++) {
      const f = j / rows;
      // the row from a towards c to b towards c, spacing apart along it (its ends are on the edges)
      const sx = P[a] + wx * f,
        sy = P[a + 1] + wy * f,
        sz = P[a + 2] + wz * f;
      const ex = P[b] + (P[c] - P[b]) * f,
        ey = P[b + 1] + (P[c + 1] - P[b + 1]) * f,
        ez = P[b + 2] + (P[c + 2] - P[b + 2]) * f;
      const k = Math.ceil((L * (1 - f)) / spacing);
      for (let i = 1; i < k; i++) {
        const g = i / k;
        out.push(sx + (ex - sx) * g, sy + (ey - sy) * g, sz + (ez - sz) * g);
      }
    }
  }
  return Float64Array.from(out);
}

// a point counts as inside a part only when two rays agree, so one grazing an edge cannot invent a collision
const RAYS = [
  [0.5773, 0.5774, 0.5772],
  [-0.6, 0.48, 0.64],
  [0.36, -0.8, 0.48],
] as const;

function insideDepth(s: SweepSurface, q: V3, need: number): number {
  if (!s.bvh.contains(q[0], q[1], q[2], RAYS[0])) return 0;
  const d = s.bvh.nearest(q[0], q[1], q[2], 1e4);
  if (d < need) return d;
  if (s.bvh.contains(q[0], q[1], q[2], RAYS[1])) return d;
  return s.bvh.contains(q[0], q[1], q[2], RAYS[2]) ? d : 0;
}

const near = new Float64Array(6);
const nrm = new Float64Array(3);
const qv: V3 = [0, 0, 0];
/** Whether the last point sideAt measured is inside the part. */
let sideInside = false;

/**
 * Which side of the surface (x, y, z) is, from its nearest point on it (in `near`): -1 inside, +1 outside, 0 when
 * that cannot tell (on the surface, or nearest an edge more than two triangles meet at). By the triangle's normal
 * when the nearest point is inside it, else by the normal of the edge (its two triangles') or corner (its triangles'
 * weighted by angle) it is on, which is right for any closed surface (Bærentzen and Aanæs 2005); rays through a mesh
 * of many touching pieces (a chain's links on their pins) can miscount where faces lie on each other.
 */
function sideOfNearest(s: SweepSurface, x: number, y: number, z: number): number {
  const tri = near[3];
  const u = near[4];
  const v = near[5];
  let nx: number, ny: number, nz: number;
  if (u > 0 && v > 0 && u + v < 1 - 1e-12) {
    s.bvh.normal(tri, nrm);
    nx = nrm[0];
    ny = nrm[1];
    nz = nrm[2];
  } else {
    const f = (s.feat ??= features(s));
    const t3 = tri * 3;
    let corner = -1;
    let edge = -1;
    if (v === 0) {
      if (u === 0) corner = s.T[t3];
      else if (u >= 1) corner = s.T[t3 + 1];
      else edge = 0;
    } else if (u === 0) {
      if (v >= 1) corner = s.T[t3 + 2];
      else edge = 2;
    } else edge = 1;
    if (corner >= 0) {
      nx = f.vn[corner * 3];
      ny = f.vn[corner * 3 + 1];
      nz = f.vn[corner * 3 + 2];
    } else {
      const o = f.adj[t3 + edge];
      if (o < 0) return 0;
      nx = f.fn[t3] + f.fn[o * 3];
      ny = f.fn[t3 + 1] + f.fn[o * 3 + 1];
      nz = f.fn[t3 + 2] + f.fn[o * 3 + 2];
    }
    if (f.sgn[tri] < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const dot = (x - near[0]) * nx + (y - near[1]) * ny + (z - near[2]) * nz;
    return dot > 1e-12 ? 1 : dot < -1e-12 ? -1 : 0;
  }
  const dot = ((x - near[0]) * nx + (y - near[1]) * ny + (z - near[2]) * nz) * (s.feat ? s.feat.sgn[tri] : s.out);
  return dot > 1e-12 ? 1 : dot < -1e-12 ? -1 : 0;
}

/**
 * How far a point is from the surface (up to maxD), with whether it is inside in `sideInside`: decided by the nearest
 * face's normal when the nearest point is inside that face, else by rays.
 */
function sideAt(s: SweepSurface, x: number, y: number, z: number, maxD: number): number {
  const d = s.bvh.closest(x, y, z, maxD, near);
  // farther than asked: which side from its nearest point anywhere
  const side = Number.isFinite(d) || Number.isFinite(s.bvh.closest(x, y, z, Infinity, near)) ? sideOfNearest(s, x, y, z) : 0;
  if (side) sideInside = side < 0;
  else {
    qv[0] = x;
    qv[1] = y;
    qv[2] = z;
    sideInside = insideDepth(s, qv, 0) > 0;
  }
  return Number.isFinite(d) ? d : maxD;
}

function sideOf(s: SweepSurface, q: V3, maxD: number): { d: number; inside: boolean } {
  const d = sideAt(s, q[0], q[1], q[2], maxD);
  return { d, inside: sideInside };
}

/** How far a point is from a part's box (0 inside it). */
function boxGap(s: SweepSurface, x: number, y: number, z: number): number {
  const dx = s.lo[0] - x > 0 ? s.lo[0] - x : x - s.hi[0] > 0 ? x - s.hi[0] : 0;
  const dy = s.lo[1] - y > 0 ? s.lo[1] - y : y - s.hi[1] > 0 ? y - s.hi[1] : 0;
  const dz = s.lo[2] - z > 0 ? s.lo[2] - z : z - s.hi[2] > 0 ? z - s.hi[2] : 0;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// ---------- the sweep ----------

interface Body {
  p: EvalPart;
  /** placement: the part's own frame to the assembly as drawn */
  X: Mat4;
  Xi: Mat4;
  s: SweepSurface;
  motion?: Motion;
}

interface PairResult {
  /** deepest point of either part inside the other, mm, at driver angle `deg`, at world point `at` */
  depth: number;
  deg: number;
  at: V3;
  /** closest the two come while moving (0 when they touch), and how far apart they are as drawn */
  gap: number;
  rest: number;
  gapDeg: number;
  /** where they come closest while moving, in the assembly as posed at `gapDeg` (when the gap was measured) */
  gapAt?: V3;
  /** how deep they are into each other as drawn, and where (measured only for parts meant to run on each other) */
  restDepth?: number;
  restAt?: V3;
  /** of the positions looked at, how many have the two within ROLL_GAP of each other (parts meant to run on each other) */
  touching?: number;
  positions?: number;
  /** the driver angle where they first come into each other (followed between the sampled positions) */
  first?: number;
}

/**
 * Driver angles (degrees) to sample: one cycle of the slowest motion, no step coarser than 7.5° of the fastest (up to
 * 360 steps). A design whose travel ends is sampled from the start of its run to the end (the way back passes through
 * the same positions), no step moving a slide more than 2 mm.
 */
export function sweepAngles(motions: (Motion | undefined)[]): number[] {
  const rates: number[] = [];
  let run: number | undefined;
  let slide = 0;
  const seen = new Set<Motion>();
  const add = (m?: Motion) => {
    for (let x = m; x && !seen.has(x); x = x.parent) {
      seen.add(x);
      run ??= x.range;
      if (x.link) add(x.link.driver);
      else if (x.kind === "slide") slide = Math.max(slide, Math.abs(x.rate ?? 0));
      else if (x.roll) {
        const r = (Math.abs(rollRate(x, 0.5 * (x.range ?? 360))) * 180) / Math.PI;
        if (r > 1e-9) rates.push(r);
        add(x.roll.on);
      } else if (Math.abs(x.ratio) > 1e-12) rates.push(Math.abs(x.ratio));
    }
  };
  for (const m of motions) add(m);
  if (run) {
    const steps = Math.max(48, Math.min(360, Math.ceil(Math.max((run * Math.max(0, ...rates)) / 7.5, (run * slide) / 2))));
    return Array.from({ length: steps + 1 }, (_, i) => (run! * i) / steps);
  }
  if (!rates.length) return [0];
  const cycle = 360 / Math.min(...rates);
  const steps = Math.max(48, Math.min(360, Math.ceil((cycle * Math.max(...rates)) / 7.5)));
  return Array.from({ length: steps }, (_, i) => (cycle * i) / steps);
}

const motionKeys = new WeakMap<Motion, string>();
const motionKey = (m?: Motion) => {
  if (!m) return "-";
  let k = motionKeys.get(m);
  if (!k) motionKeys.set(m, (k = JSON.stringify(m)));
  return k;
};
const matKey = (m: Mat4) => m.map((x) => x.toFixed(5)).join(",");

const pairCache = new Map<string, PairResult | null>();

/** Forget swept pairs (tests time a cold sweep). */
export function clearSweepCache() {
  pairCache.clear();
  pending.clear();
}

/** A pair being swept between its positions: called with a time to stop by, its result once done, else null. */
type Sweeping = (deadline: number) => PairResult | null;
/** What sweepPair gives for a pair it ran out of time for: asked again, it carries on where it stopped. */
const UNFINISHED = Symbol("unfinished");
const pending = new Map<string, Sweeping>();
/** How many times sweepPair has swept (not read from its cache), so a sweep with a budget can tell it got some done. */
let coldRuns = 0;

function pose(m: Motion | undefined, deg: number): Mat4 {
  return m && turns(m) ? motionPose(m, deg) : identity();
}

const same = (a: Mat4, b: Mat4) => a.every((x, i) => Math.abs(x - b[i]) < 1e-7);
const corners = (s: SweepSurface): V3[] => Array.from({ length: 8 }, (_, c) => [c & 1 ? s.hi[0] : s.lo[0], c & 2 ? s.hi[1] : s.lo[1], c & 4 ? s.hi[2] : s.lo[2]] as V3);

const roundCache = new Map<string, boolean>();

/**
 * Whether a part is round about a line (world, as drawn): its surface turned about the line lands on itself,
 * like a shaft, a bearing or a plain hub. Turning about that line then changes nothing.
 */
function roundAbout(b: Body, origin: V3, axis: V3): boolean {
  const key = `${b.p.hash}|${matKey(b.X)}|${origin.map((x) => x.toFixed(3))}|${axis.map((x) => x.toFixed(4))}`;
  const known = roundCache.get(key);
  if (known !== undefined) return known;
  const P = b.s.pts;
  const step = Math.max(1, Math.floor(P.length / 3 / 400));
  let round = true;
  for (const deg of [37, 113, 211]) {
    // into the world, turn about the line, back into the part's own frame
    const M = mul(b.Xi, mul(rotationAbout(origin, axis, deg), b.X));
    for (let i = 0; i < P.length && round; i += 3 * step) {
      const q = applyMat(M, [P[i], P[i + 1], P[i + 2]]);
      if (b.s.bvh.nearest(q[0], q[1], q[2], 0.4) >= 0.4) round = false;
    }
    if (!round) break;
  }
  roundCache.set(key, round);
  if (roundCache.size > 4000) roundCache.delete(roundCache.keys().next().value!);
  return round;
}

const rotationAbout = (o: V3, a: V3, deg: number): Mat4 => motionPose({ origin: o, axis: a, ratio: 1 }, deg);

/**
 * Sweep one pair through the angles: the deepest either part gets into the other, and the closest they come. A pair
 * that takes longer than there is time for (until `deadline`) stops between positions and gives UNFINISHED, so a slow
 * pair never holds the page up: asked again, it carries on.
 */
function sweepPair(A: Body, B: Body, angles: number[], wantGap: boolean, meant = false, deadline = Infinity): PairResult | null | typeof UNFINISHED {
  const key = `${A.p.hash}|${B.p.hash}|${matKey(A.X)}|${matKey(B.X)}|${motionKey(A.motion)}|${motionKey(B.motion)}|${angles.length}|${wantGap}|${meant}`;
  if (pairCache.has(key)) {
    const r = pairCache.get(key)!;
    pairCache.delete(key);
    pairCache.set(key, r);
    return r;
  }
  coldRuns++;
  let run = pending.get(key);
  let out: PairResult | null = null;
  if (run) pending.delete(key);
  else {
    const cold = sweepPairCold(A, B, angles, wantGap, meant);
    if (typeof cold === "function") run = cold;
    else out = cold;
  }
  if (run) {
    const r = run(deadline);
    if (!r) {
      pending.set(key, run);
      // the oldest go first when many are left part way (the design changed meanwhile)
      for (const k of pending.keys()) {
        if (pending.size <= 64) break;
        pending.delete(k);
      }
      return UNFINISHED;
    }
    out = r;
  }
  pairCache.set(key, out);
  for (const k of pairCache.keys()) {
    if (pairCache.size <= 4000) break;
    pairCache.delete(k);
  }
  return out;
}

/**
 * The line every one of these rigid moves turns about, when they all turn about one line and slide along
 * none (a part turning on its axle, a cup turning on its carrier): null otherwise.
 */
function fixedLine(rels: Mat4[]): { o: V3; u: V3 } | null {
  let line: { o: V3; u: V3 } | null = null;
  for (const R of rels) {
    const c = (R[0] + R[5] + R[10] - 1) / 2;
    if (c > 1 - 1e-9) {
      if (Math.hypot(R[12], R[13], R[14]) > 1e-6) return null;
      continue;
    }
    if (!line) {
      // axis from the skew part, then the point on it nearest the origin from the move
      let u: V3 = [R[6] - R[9], R[8] - R[2], R[1] - R[4]];
      const ul = Math.hypot(u[0], u[1], u[2]);
      if (ul < 1e-9) return null;
      u = [u[0] / ul, u[1] / ul, u[2] / ul];
      const t: V3 = [R[12], R[13], R[14]];
      const tu = t[0] * u[0] + t[1] * u[1] + t[2] * u[2];
      if (Math.abs(tu) > 1e-4) return null;
      const th = Math.acos(Math.max(-1, Math.min(1, c)));
      const tp: V3 = [t[0] - tu * u[0], t[1] - tu * u[1], t[2] - tu * u[2]];
      const x: V3 = [u[1] * tp[2] - u[2] * tp[1], u[2] * tp[0] - u[0] * tp[2], u[0] * tp[1] - u[1] * tp[0]];
      const k = 1 / Math.tan(th / 2);
      line = { o: [0.5 * (tp[0] + k * x[0]), 0.5 * (tp[1] + k * x[1]), 0.5 * (tp[2] + k * x[2])], u };
    }
    // the line stays where it is
    for (const q of [line.o, [line.o[0] + 50 * line.u[0], line.o[1] + 50 * line.u[1], line.o[2] + 50 * line.u[2]] as V3]) {
      const r = applyMat(R, q);
      if (Math.hypot(r[0] - q[0], r[1] - q[1], r[2] - q[2]) > 1e-4) return null;
    }
  }
  return line;
}

function sweepPairCold(A: Body, B: Body, angles: number[], wantGap: boolean, meant: boolean): PairResult | null | Sweeping {
  // how A moves relative to B (in the assembly as drawn), at each angle
  const rels = angles.map((deg) => mul(rigidInverse(pose(B.motion, deg)), pose(A.motion, deg)));
  const rel0 = rels[0];
  const reach = wantGap ? RUB_REST : 0;
  // turning about one line: if either part is round about it, turning changes nothing (a shaft in its bearing)
  const line = fixedLine(rels.map((r) => mul(r, rigidInverse(rel0))));
  if (line && (roundAbout(A, line.o, line.u) || roundAbout(B, line.o, line.u))) {
    if (!meant) return { depth: 0, deg: 0, at: [0, 0, 0], gap: Infinity, rest: Infinity, gapDeg: 0 };
    // a wheel meant to run on this part: how they sit as drawn is how they sit all the way round
    const L = mul(B.Xi, mul(rel0, A.X));
    const r1 = probe(A.s, B.s, L, reach);
    const r2 = probe(B.s, A.s, rigidInverse(L), reach);
    const depth = Math.max(r1.depth, r2.depth);
    const g = depth > 0 ? 0 : Math.min(r1.gap, r2.gap);
    const inv = rigidInverse(L);
    const at = applyMat(A.X, r1.depth >= r2.depth ? r1.at : applyMat(inv, r2.at));
    const gapAt = applyMat(A.X, r1.gap <= r2.gap ? r1.gapAt : applyMat(inv, r2.gapAt));
    return { depth, deg: 0, at, gap: g, rest: g, gapDeg: 0, gapAt: depth > 0 ? at : gapAt, restDepth: depth, restAt: at, touching: g < ROLL_GAP ? angles.length : 0, positions: angles.length };
  }
  // A's own frame to B's at each angle
  const Ls: (Mat4 | null)[] = rels.map((rel, i) => (i > 0 && same(rel, rel0) ? null : mul(B.Xi, mul(rel, A.X))));
  if (!Ls.slice(1).some(Boolean)) return null;
  // a run that ends does not wrap round
  const open = !!(A.motion?.range ?? B.motion?.range);
  if (!meant) return sweepBetween(A, B, angles, Ls, reach, open, line, rel0);
  // parts meant to run on each other touch all the way: they are judged at the sampled positions. The furthest any
  // point of A moves (in B's frame) from one angle to the next is a corner of its box, as the move of a point under
  // a rigid motion grows linearly with where it is.
  const cs = corners(A.s);
  let step = 0;
  for (let i = 0; i < Ls.length - (open ? 1 : 0); i++) {
    const L0 = Ls[i] ?? Ls[0]!;
    const L1 = Ls[(i + 1) % Ls.length] ?? Ls[0]!;
    for (const c of cs) {
      const a = applyMat(L0, c);
      const b = applyMat(L1, c);
      step = Math.max(step, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
  }
  let best: Pick<PairResult, "depth" | "deg" | "at"> | null = null;
  let gap = Infinity;
  let gapDeg = 0;
  let gapAt: V3 | undefined;
  let rest = Infinity;
  let restDepth = 0;
  let restAt: V3 | undefined;
  let touching = 0;
  for (let i = 0; i < Ls.length; ) {
    const L = Ls[i];
    if (!L) {
      // back where it is drawn
      if (meant && rest < ROLL_GAP) touching++;
      i++;
      continue;
    }
    const deg = angles[i];
    const r1 = probe(A.s, B.s, L, reach);
    const r2 = probe(B.s, A.s, rigidInverse(L), reach);
    const depth = Math.max(r1.depth, r2.depth);
    const g = depth > 0 ? 0 : Math.min(r1.gap, r2.gap);
    // in the assembly as posed: a point of A's own frame, or of B's brought into it
    const world = (inA: V3) => applyMat(pose(A.motion, deg), applyMat(A.X, inA));
    const deepAt = () => world(r1.depth >= r2.depth ? r1.at : applyMat(rigidInverse(L), r2.at));
    if (g < ROLL_GAP) touching++;
    if (i === 0) {
      rest = g;
      if (meant && depth > 0) {
        restDepth = depth;
        restAt = deepAt();
      }
    } else if (g < gap) {
      gap = g;
      gapDeg = deg;
      if (reach > 0) gapAt = depth > 0 ? deepAt() : world(r1.gap <= r2.gap ? r1.gapAt : applyMat(rigidInverse(L), r2.gapAt));
    }
    if (i > 0 && depth > (best?.depth ?? 0)) {
      // where it happens, in the assembly as posed: the deep point of whichever part went in
      best = { depth, deg, at: deepAt() };
    }
    // while they are this far apart they cannot meet: skip the angles A cannot cross the gap in
    const clear = Math.max(r1.clear, r2.clear) - reach;
    i += clear > 0 && step > 0 ? Math.max(1, Math.floor(clear / step)) : 1;
  }
  return { ...(best ?? { depth: 0, deg: 0, at: [0, 0, 0] as V3 }), gap, rest, gapDeg, ...(gapAt ? { gapAt } : {}), ...(meant ? { restDepth, ...(restAt ? { restAt } : {}), touching, positions: Ls.length } : {}) };
}

/**
 * The closest two parts come at the angles (the first as drawn), and between the two either side of the closest:
 * every point of each against the other's surface, skipping the positions, clusters and points that cannot come
 * closer than `upper` or the closest found so far. Points, not the whole surfaces, so a little over the true gap.
 */
function closestApproach(A: Body, B: Body, angles: number[], upper = Infinity): number {
  let best = upper;
  const L = (deg: number) => mul(B.Xi, mul(mul(rigidInverse(pose(B.motion, deg)), pose(A.motion, deg)), A.X));
  const at = (deg: number) => {
    const l = L(deg);
    best = nearestPoints(A.s, B.s, l, best);
    best = nearestPoints(B.s, A.s, rigidInverse(l), best);
    return best;
  };
  // the positions where the boxes come closest first, so most of the rest are seen to be no closer from the boxes
  const order = angles.map((deg, i) => {
    const l = L(deg);
    return { i, g: Math.max(boxApart(A.s, B.s, l), boxApart(B.s, A.s, rigidInverse(l))) };
  });
  order.sort((x, y) => x.g - y.g);
  let bestI = -1;
  for (const { i, g } of order) {
    if (g >= best) break;
    const was = best;
    if (at(angles[i]) < was) bestI = i;
  }
  if (bestI < 0 || angles.length < 2) return best;
  // between the positions either side, sixteen steps, then sixteen around the closest of those
  let lo = angles[Math.max(0, bestI - 1)];
  let hi = angles[Math.min(angles.length - 1, bestI + 1)];
  let mid = angles[bestI];
  for (let round = 0; round < 2; round++) {
    const w = (hi - lo) / 16;
    for (let t = 1; t < 16; t++) {
      const x = lo + w * t;
      const was = best;
      if (at(x) < was) mid = x;
    }
    lo = Math.max(lo, mid - w);
    hi = Math.min(hi, mid + w);
  }
  return best;
}

/** How far apart the box of `from`, placed by L, and the box of `to` are. */
function boxApart(from: SweepSurface, to: SweepSurface, L: Mat4): number {
  let gx = 0;
  let gy = 0;
  let gz = 0;
  let lx = Infinity,
    ly = Infinity,
    lz = Infinity,
    hx = -Infinity,
    hy = -Infinity,
    hz = -Infinity;
  for (const c of corners(from)) {
    const q = applyMat(L, c);
    lx = Math.min(lx, q[0]);
    ly = Math.min(ly, q[1]);
    lz = Math.min(lz, q[2]);
    hx = Math.max(hx, q[0]);
    hy = Math.max(hy, q[1]);
    hz = Math.max(hz, q[2]);
  }
  gx = Math.max(0, lx - to.hi[0], to.lo[0] - hx);
  gy = Math.max(0, ly - to.hi[1], to.lo[1] - hy);
  gz = Math.max(0, lz - to.hi[2], to.lo[2] - hz);
  return Math.hypot(gx, gy, gz);
}

/** The nearest any point of `from`, placed by L, is to the surface of `to`, when nearer than `best` (else best). */
function nearestPoints(from: SweepSurface, to: SweepSurface, L: Mat4, best: number): number {
  if (boxApart(from, to, L) >= best) return best;
  const P = from.pts;
  for (let c = 0; c < from.cr.length; c++) {
    const r = from.cr[c];
    const cx = from.cc[c * 3],
      cy = from.cc[c * 3 + 1],
      cz = from.cc[c * 3 + 2];
    const qx = L[0] * cx + L[4] * cy + L[8] * cz + L[12];
    const qy = L[1] * cx + L[5] * cy + L[9] * cz + L[13];
    const qz = L[2] * cx + L[6] * cy + L[10] * cz + L[14];
    if (to.bvh.boxBound(qx, qy, qz, BOUND_DEPTH) - r >= best) continue;
    if (to.bvh.nearest(qx, qy, qz, best + r) - r >= best) continue;
    const s0 = from.cs[c] * 3;
    const s1 = s0 + from.cn[c] * 3;
    for (let i = s0; i < s1; i += 3) {
      const x = L[0] * P[i] + L[4] * P[i + 1] + L[8] * P[i + 2] + L[12];
      const y = L[1] * P[i] + L[5] * P[i + 1] + L[9] * P[i + 2] + L[13];
      const z = L[2] * P[i] + L[6] * P[i + 1] + L[10] * P[i + 2] + L[14];
      const d = to.bvh.nearest(x, y, z, best);
      if (d < best) best = d;
    }
  }
  return best;
}

// ---------- between the sampled positions ----------

/**
 * What one look at a cluster of points found: the deepest point inside the other part and the nearest outside it
 * (both in the points' own frame), and `clear`, the least its points' distance from the other part's surface can be
 * (negative inside it).
 */
const seen = { depth: 0, ax: 0, ay: 0, az: 0, gap: Infinity, gx: 0, gy: 0, gz: 0, clear: 0 };

/** One cluster of `from`'s points placed by `L` into `to`'s frame, into `seen` (probe does this for every cluster). */
function lookAt(from: SweepSurface, to: SweepSurface, L: Mat4, c: number, reach: number): void {
  const o = seen;
  o.depth = 0;
  o.gap = Infinity;
  const m = Math.max(reach, 0.01);
  const cx = from.cc[c * 3],
    cy = from.cc[c * 3 + 1],
    cz = from.cc[c * 3 + 2];
  const r = from.cr[c];
  const qx = L[0] * cx + L[4] * cy + L[8] * cz + L[12];
  const qy = L[1] * cx + L[5] * cy + L[9] * cz + L[13];
  const qz = L[2] * cx + L[6] * cy + L[10] * cz + L[14];
  // the boxes of the other part's tree first: most clusters are well clear of everything in it. They say how far the
  // cluster is from its surface, not on which side: only outside its box is a point surely outside it
  if (boxGap(to, qx, qy, qz) > 0) {
    const bd = to.bvh.boxBound(qx, qy, qz, BOUND_DEPTH) - r;
    if (bd > m) {
      o.clear = bd;
      return;
    }
  }
  // distance to a surface changes no faster than the point moves, so the cluster's centre bounds all its points
  const far = sideAt(to, qx, qy, qz, r + m + HIT_DEPTH + FAR);
  const inside = sideInside;
  if (!inside && far >= r + m) {
    o.clear = far - r;
    return;
  }
  if (inside && far - r > HIT_DEPTH) {
    o.depth = far;
    o.ax = cx;
    o.ay = cy;
    o.az = cz;
    o.gap = 0;
    o.clear = -(far + r);
    return;
  }
  // none of its points can be a collision deep, and the gap is not wanted
  if (!reach && !inside && far >= r - HIT_DEPTH) {
    o.clear = far - r;
    return;
  }
  let clear = Infinity;
  // the centre outside and further from the surface than the cluster is wide: every point of it is outside too
  const allOut = !inside && far > r;
  const P = from.pts;
  const s0 = from.cs[c] * 3;
  const s1 = s0 + from.cn[c] * 3;
  for (let i = s0; i < s1; i += 3) {
    const px = P[i],
      py = P[i + 1],
      pz = P[i + 2];
    const x = L[0] * px + L[4] * py + L[8] * pz + L[12];
    const y = L[1] * px + L[5] * py + L[9] * pz + L[13];
    const z = L[2] * px + L[6] * py + L[10] * pz + L[14];
    // which side it is on, where that is sure without measuring: outside the other part's box, or nearer the centre
    // than any of the other part's surface can be (nothing lies between them, so the centre's side)
    const bp = to.bvh.boxBound(x, y, z, BOUND_DEPTH);
    const ex = x - qx,
      ey = y - qy,
      ez = z - qz;
    const withCentre = bp * bp > ex * ex + ey * ey + ez * ez;
    const out = allOut || (withCentre ? !inside : boxGap(to, x, y, z) > 0);
    if (out && (bp > m || !reach)) {
      // outside and well clear, or outside when only collisions matter
      if (bp < clear) clear = bp;
      continue;
    }
    let d: number;
    let isIn: boolean;
    if (out) {
      // outside, near enough for its gap to count
      d = to.bvh.nearest(x, y, z, m);
      if (d >= m) {
        if (m < clear) clear = m;
        continue;
      }
      isIn = false;
    } else {
      // a point closer to the surface than a collision is deep only matters for the gap
      if (!reach && bp < HIT_DEPTH) {
        const dn = to.bvh.nearest(x, y, z, HIT_DEPTH);
        if (dn < HIT_DEPTH) {
          if (-dn < clear) clear = -dn;
          continue;
        }
      }
      d = sideAt(to, x, y, z, 2 * r + HIT_DEPTH + FAR);
      isIn = sideInside;
    }
    if (isIn) {
      if (-d < clear) clear = -d;
      if (d > o.depth) {
        o.depth = d;
        o.ax = px;
        o.ay = py;
        o.az = pz;
      }
      o.gap = 0;
    } else {
      if (d < clear) clear = d;
      if (reach > 0 && o.gap > 0 && d < o.gap) {
        o.gap = d;
        o.gx = px;
        o.gy = py;
        o.gz = pz;
      }
    }
  }
  o.clear = clear;
}

/**
 * Points sampled CLOSE_SPACING apart over the part of triangle `tri` within `R` of (px, py, pz), each passed to `fn`:
 * a square grid in the triangle's plane, kept where it falls inside the triangle and near enough.
 */
function sampleNear(T: Float64Array, tri: number, px: number, py: number, pz: number, R: number, fn: (x: number, y: number, z: number) => void) {
  const o = tri * 9;
  const ax = T[o],
    ay = T[o + 1],
    az = T[o + 2];
  const ux = T[o + 3] - ax,
    uy = T[o + 4] - ay,
    uz = T[o + 5] - az;
  const vx = T[o + 6] - ax,
    vy = T[o + 7] - ay,
    vz = T[o + 8] - az;
  let nx = uy * vz - uz * vy,
    ny = uz * vx - ux * vz,
    nz = ux * vy - uy * vx;
  const nl = Math.hypot(nx, ny, nz);
  const ul = Math.hypot(ux, uy, uz);
  if (nl < 1e-12 || ul < 1e-9) return;
  nx /= nl;
  ny /= nl;
  nz /= nl;
  // in-plane axes: e along u, f = n × e
  const ex = ux / ul,
    ey = uy / ul,
    ez = uz / ul;
  const fx = ny * ez - nz * ey,
    fy = nz * ex - nx * ez,
    fz = nx * ey - ny * ex;
  const wx = px - ax,
    wy = py - ay,
    wz = pz - az;
  const h = wx * nx + wy * ny + wz * nz;
  if (Math.abs(h) > R) return;
  const pe = wx * ex + wy * ey + wz * ez;
  const pf = wx * fx + wy * fy + wz * fz;
  // the triangle in the plane: a at (0, 0), b at (ul, 0), c at (ce, cf)
  const ce = vx * ex + vy * ey + vz * ez;
  const cf = vx * fx + vy * fy + vz * fz;
  if (Math.abs(cf) < 1e-12) return;
  const r2 = R * R - h * h;
  const lo0 = Math.max(Math.min(0, ce), pe - R),
    hi0 = Math.min(Math.max(ul, ce), pe + R);
  const lo1 = Math.max(Math.min(0, cf), pf - R),
    hi1 = Math.min(Math.max(0, cf), pf + R);
  if (lo0 > hi0 || lo1 > hi1) return;
  const s = CLOSE_SPACING;
  for (let a = Math.ceil(lo0 / s) * s; a <= hi0; a += s) {
    for (let b = Math.ceil(lo1 / s) * s; b <= hi1; b += s) {
      if ((a - pe) * (a - pe) + (b - pf) * (b - pf) > r2) continue;
      // barycentric: (a, b) = u·(ul, 0) + v·(ce, cf)
      const v = b / cf;
      const u = (a - v * ce) / ul;
      if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue;
      fn(ax + a * ex + b * fx, ay + a * ey + b * fy, az + a * ez + b * fz);
    }
  }
}

/**
 * How deep two parts really go into each other near a point of `from` (its own frame), with both surfaces there
 * sampled finely: from's points placed into `to` by L, and to's brought back by Li. The deepest and where, in from's frame.
 */
function closeDepth(from: SweepSurface, to: SweepSurface, L: Mat4, Li: Mat4, p: V3): { depth: number; at: V3 } {
  let depth = 0;
  let at: V3 = p;
  const R = CLOSE_R;
  const tf = applyMat(L, p);
  for (const [s, other, M, c, back] of [
    [from, to, L, p, false],
    [to, from, Li, tf, true],
  ] as [SweepSurface, SweepSurface, Mat4, V3, boolean][]) {
    s.bvh.trianglesNear([c[0] - R, c[1] - R, c[2] - R], [c[0] + R, c[1] + R, c[2] + R], (tri) => {
      sampleNear(s.bvh.tris, tri, c[0], c[1], c[2], R, (x, y, z) => {
        const qx = M[0] * x + M[4] * y + M[8] * z + M[12];
        const qy = M[1] * x + M[5] * y + M[9] * z + M[13];
        const qz = M[2] * x + M[6] * y + M[10] * z + M[14];
        if (boxGap(other, qx, qy, qz) > 0) return;
        const d = sideAt(other, qx, qy, qz, R + HIT_DEPTH + 1);
        if (sideInside && d > depth) {
          depth = d;
          // a point of to's surface inside from: where it is, in from's frame
          at = back ? [qx, qy, qz] : [x, y, z];
        }
      });
    });
  }
  return { depth, at };
}

/** At most this many looks between the sampled positions for one pair, beyond the ones at them. */
const MAX_EXTRA = 20_000;

/**
 * A pair not meant to touch, followed through the motion between the sampled positions as well as at them.
 *
 * At each sampled position the two parts' boxes are tested first: while they are well apart no cluster of points is
 * looked at, until they could have come close. Near, each cluster of either part's points is looked at, then left
 * until it could have moved far enough to come within reach of the other part: its distance from it, against the most
 * it can move (its distance from the point of its part that moves least, times how far the motion turns, plus how far
 * that point moves). Between two positions where a cluster is close enough at both to need a look at each, its
 * distances there settle the step between when they add up to more than it can move in it (a thin arm on one side of
 * a pin, then the other, does not); else it is looked at half way, and so on, down to NEAR_STEP of its travel.
 */
function sweepBetween(A: Body, B: Body, angles: number[], Ls: (Mat4 | null)[], reach: number, open: boolean, line: { o: V3; u: V3 } | null, rel0: Mat4): Sweeping {
  const N = angles.length;
  const L0 = Ls[0]!;
  const period = N > 1 ? angles[1] * N : 360;
  // steps between sampled positions: a cycle's last one comes back to the first
  const M = open ? N - 1 : N;
  const base = (i: number) => Ls[i % N] ?? L0;
  const invs: (Mat4 | undefined)[] = new Array(N);
  const baseInv = (i: number) => (invs[i % N] ??= rigidInverse(base(i)));
  const degAt = (i: number) => (i < N ? angles[i] : period);
  const nA = A.s.cr.length;
  const nB = B.s.cr.length;
  const n = nA + nB;
  const m = Math.max(reach, 0.01);

  // how far each cluster's points can be from the point of its part that moves least: on the line the motion turns
  // about, when it turns about one (that point does not move at all), else the middle of the part's box
  const reachOf = (s: SweepSurface, toOwn: Mat4): { c: V3; rho: Float64Array; most: number } => {
    const rho = new Float64Array(s.cr.length);
    const c: V3 = [(s.lo[0] + s.hi[0]) / 2, (s.lo[1] + s.hi[1]) / 2, (s.lo[2] + s.hi[2]) / 2];
    let o: V3 | null = null;
    let u: V3 = [0, 0, 1];
    if (line) {
      o = applyMat(toOwn, line.o);
      const e = applyMat(toOwn, [line.o[0] + line.u[0], line.o[1] + line.u[1], line.o[2] + line.u[2]]);
      u = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
    }
    const dist = (x: number, y: number, z: number) => {
      if (!o) return Math.hypot(x - c[0], y - c[1], z - c[2]);
      const wx = x - o[0],
        wy = y - o[1],
        wz = z - o[2];
      const t = wx * u[0] + wy * u[1] + wz * u[2];
      return Math.sqrt(Math.max(0, wx * wx + wy * wy + wz * wz - t * t));
    };
    for (let k = 0; k < rho.length; k++) rho[k] = dist(s.cc[k * 3], s.cc[k * 3 + 1], s.cc[k * 3 + 2]) + s.cr[k];
    // the most any point can be off: a corner of the box
    let most = 0;
    for (const q of corners(s)) most = Math.max(most, dist(q[0], q[1], q[2]));
    return { c, rho, most };
  };
  const ra = reachOf(A.s, mul(A.Xi, rigidInverse(rel0)));
  const rb = reachOf(B.s, B.Xi);

  // each step between sampled positions: how far the least-moving point of each part moves, and how far the motion
  // turns (‖Rb − Ra‖ = 2 sin(θ/2) for the turn θ between them, and 3 − tr(Rb Raᵀ) = 4 sin²(θ/2)), added up
  const cA = new Float64Array(M + 1);
  const cB = new Float64Array(M + 1);
  const cR = new Float64Array(M + 1);
  for (let i = 0; i < M; i++) {
    const La = base(i);
    const Lb = base(i + 1);
    let aA = 0,
      aB = 0;
    if (!line) {
      const p = applyMat(La, ra.c);
      const q = applyMat(Lb, ra.c);
      aA = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
      const p2 = applyMat(baseInv(i), rb.c);
      const q2 = applyMat(baseInv(i + 1), rb.c);
      aB = Math.hypot(q2[0] - p2[0], q2[1] - p2[1], q2[2] - p2[2]);
    }
    let tr = 0;
    for (const j of [0, 1, 2, 4, 5, 6, 8, 9, 10]) tr += La[j] * Lb[j];
    cA[i + 1] = cA[i] + SLACK * aA;
    cB[i + 1] = cB[i] + SLACK * aB;
    cR[i + 1] = cR[i] + SLACK * Math.sqrt(Math.max(0, 3 - tr));
  }
  // the most a cluster (k: A's first, then B's) or a whole part (rho: its farthest corner) moves from position i to j
  const moves = (k: number, i: number, j: number) => (k < nA ? cA[j] - cA[i] + ra.rho[k] * (cR[j] - cR[i]) : cB[j] - cB[i] + rb.rho[k - nA] * (cR[j] - cR[i]));
  const partMoves = (ofA: boolean, i: number, j: number) => (ofA ? cA[j] - cA[i] + ra.most * (cR[j] - cR[i]) : cB[j] - cB[i] + rb.most * (cR[j] - cR[i]));
  // the most a cluster moves in one step, from its centre's move there (exact) and the turn: tighter than moves(),
  // which goes by the point of its part that moves least, for a cluster far from it
  const stepMoves = (k: number, i: number): number => {
    const ofA = k < nA;
    const s = ofA ? A.s : B.s;
    const c = ofA ? k : k - nA;
    const La = ofA ? base(i) : baseInv(i);
    const Lb = ofA ? base(i + 1) : baseInv(i + 1);
    const x = s.cc[c * 3],
      y = s.cc[c * 3 + 1],
      z = s.cc[c * 3 + 2];
    const dx = La[0] * x + La[4] * y + La[8] * z + La[12] - (Lb[0] * x + Lb[4] * y + Lb[8] * z + Lb[12]);
    const dy = La[1] * x + La[5] * y + La[9] * z + La[13] - (Lb[1] * x + Lb[5] * y + Lb[9] * z + Lb[13]);
    const dz = La[2] * x + La[6] * y + La[10] * z + La[14] - (Lb[2] * x + Lb[6] * y + Lb[10] * z + Lb[14]);
    return Math.min(moves(k, i, i + 1), SLACK * Math.sqrt(dx * dx + dy * dy + dz * dz) + s.cr[c] * (cR[i + 1] - cR[i]));
  };
  // the last position from p that something moving `mv` can reach having `s` to move: p when not even the next
  const until = (p: number, s: number, mv: (j: number) => number) => {
    if (mv(p + 1) > s) return p;
    let lo = p + 1,
      hi = M;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (mv(mid) <= s) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // how far apart the two parts' boxes are at position p: A's placed in B's frame, and B's in A's
  const boxesApart = (p: number): [number, number] => {
    const one = (s: SweepSurface, other: SweepSurface, L: Mat4) => {
      const lo: V3 = [Infinity, Infinity, Infinity];
      const hi: V3 = [-Infinity, -Infinity, -Infinity];
      for (const c of corners(s)) {
        const q = applyMat(L, c);
        for (let k = 0; k < 3; k++) {
          if (q[k] < lo[k]) lo[k] = q[k];
          if (q[k] > hi[k]) hi[k] = q[k];
        }
      }
      return Math.hypot(...[0, 1, 2].map((k) => Math.max(0, lo[k] - other.hi[k], other.lo[k] - hi[k])));
    };
    return [one(A.s, B.s, base(p)), one(B.s, A.s, baseInv(p))];
  };
  const poses = new Map<number, [Mat4, Mat4]>();
  const poseDeg = (deg: number): [Mat4, Mat4] => {
    let p = poses.get(deg);
    if (!p) {
      const L = mul(B.Xi, mul(mul(rigidInverse(pose(B.motion, deg)), pose(A.motion, deg)), A.X));
      poses.set(deg, (p = [L, rigidInverse(L)]));
    }
    return p;
  };

  let depth = 0;
  let deg = 0;
  let at: V3 = [0, 0, 0];
  let gap = Infinity;
  let gapDeg = 0;
  let gapAt: V3 | undefined;
  let rest = Infinity;
  let first = NaN;
  let deepest = 0;
  // the look kept for where and when it is deepest: of the looks about as deep as the deepest (DEPTH_TIE), the
  // first; how deep it found, and its cluster
  let deepFound = 0;
  let deepK = -1;
  const keepDeep = (found: number, d: number, k: number, where: () => V3) => {
    const most = Math.max(depth, found);
    if (deepK < 0 || deepFound < most - DEPTH_TIE || (found >= most - DEPTH_TIE && d < deg)) {
      deg = d;
      at = where();
      deepK = k;
      deepFound = found;
    }
    depth = most;
  };
  let closer = 0;
  let extra = 0;
  // below this a cluster could rub (until the pair is found to), and well into the other part it is a collision
  const watch = () => (reach > 0 && gap >= RUB_GAP ? RUB_GAP : -HIT_DEPTH);
  // in the assembly as posed: a point of A's own frame, or of B's brought into it
  const world = (d: number, x: number, y: number, z: number, Li: Mat4 | null): V3 => applyMat(pose(A.motion, d), applyMat(A.X, Li ? applyMat(Li, [x, y, z]) : [x, y, z]));

  // one cluster looked at, at driver angle d (L: A's frame to B's there); what it found kept; how clear it is
  const look = (k: number, d: number, L: Mat4, Li: Mat4, atRest: boolean): number => {
    const ofA = k < nA;
    const c = ofA ? k : k - nA;
    const from = ofA ? A.s : B.s;
    const to = ofA ? B.s : A.s;
    lookAt(from, to, ofA ? L : Li, c, reach);
    const found = seen.depth;
    const clear = seen.clear;
    const gv = found > 0 ? 0 : seen.gap;
    const inPart = ofA ? null : Li;
    if (atRest) {
      rest = Math.min(rest, gv);
      return clear;
    }
    if (gv < gap) {
      gap = gv;
      gapDeg = d;
      if (reach > 0) gapAt = found > 0 ? world(d, seen.ax, seen.ay, seen.az, inPart) : world(d, seen.gx, seen.gy, seen.gz, inPart);
    }
    if (found > 0 && !(first <= d)) first = d;
    if (found > 0) keepDeep(found, d, k, () => world(d, seen.ax, seen.ay, seen.az, inPart));
    if (reach > 0 && found > LOOK_CLOSER && found <= HIT_DEPTH && found > deepest && closer < MAX_CLOSER) {
      closer++;
      const r = lookCloser(from, to, ofA, c, d, [seen.ax, seen.ay, seen.az], found);
      if (r.depth > 0) keepDeep(r.depth, r.deg, k, () => r.at);
    }
    deepest = Math.max(deepest, found);
    return clear;
  };
  // the most a cluster moves from driver angle da to db, from its centre's move and the turn between them, as for a
  // step: half the time is not half the move where the motion is not even (a piston slow at the top of its stroke)
  const subMoves = (k: number, da: number, db: number): number => {
    const ofA = k < nA;
    const s = ofA ? A.s : B.s;
    const c = ofA ? k : k - nA;
    const [Pa, Pai] = poseDeg(da);
    const [Pb, Pbi] = poseDeg(db);
    const La = ofA ? Pa : Pai;
    const Lb = ofA ? Pb : Pbi;
    const x = s.cc[c * 3],
      y = s.cc[c * 3 + 1],
      z = s.cc[c * 3 + 2];
    const dx = La[0] * x + La[4] * y + La[8] * z + La[12] - (Lb[0] * x + Lb[4] * y + Lb[8] * z + Lb[12]);
    const dy = La[1] * x + La[5] * y + La[9] * z + La[13] - (Lb[1] * x + Lb[5] * y + Lb[9] * z + Lb[13]);
    const dz = La[2] * x + La[6] * y + La[10] * z + La[14] - (Lb[2] * x + Lb[6] * y + Lb[10] * z + Lb[14]);
    let tr = 0;
    for (const j of [0, 1, 2, 4, 5, 6, 8, 9, 10]) tr += La[j] * Lb[j];
    return SLACK * (Math.sqrt(dx * dx + dy * dy + dz * dz) + s.cr[c] * Math.sqrt(Math.max(0, 3 - tr)));
  };
  // a cluster's step from d0 to d1 (as clear as c0 and c1 at its ends, moving at most mv in it): looked at half way,
  // and so on, while the two ends do not settle it
  const between = (k: number, d0: number, d1: number, c0: number, c1: number, mv: number) => {
    const w = watch();
    if (c0 - w + (c1 - w) >= mv || mv <= NEAR_STEP || extra >= MAX_EXTRA) return;
    const dm = 0.5 * (d0 + d1);
    const [L, Li] = poseDeg(dm);
    extra++;
    const cm = look(k, dm, L, Li, false);
    between(k, d0, dm, c0, cm, subMoves(k, d0, dm));
    between(k, dm, d1, cm, c1, subMoves(k, dm, d1));
  };

  // clusters wait in buckets by the position they are next looked at; `settled`: the step before it needs no look
  let heads = new Int32Array(N + 1).fill(-1);
  const next = new Int32Array(n);
  const lastAt = new Int32Array(n);
  const lastClear = new Float64Array(n);
  const settled = new Uint8Array(n);
  const atStart = new Float64Array(n);
  const put = (k: number, j: number) => {
    next[k] = heads[j];
    heads[j] = k;
  };
  const leave = (k: number, p: number, c: number) => {
    const j = until(p, c - watch(), (x) => moves(k, p, x));
    lastAt[k] = p;
    lastClear[k] = c;
    settled[k] = j > p ? 1 : 0;
    const due = j > p ? j : p + 1;
    // a run ends at its last position; a cycle's position N is its first, already looked at
    if (due < N || (due === N && !open && !settled[k])) put(k, due);
  };
  let near = false;
  let partFrom = 0;
  let restBoxes = Infinity;
  let p = 0;
  // position by position, as far as time allows: null to come back for the rest
  return (deadline: number): PairResult | null => {
    // at least one position each time, so it always gets on
    const from = p;
    for (; p < N; p++) {
      if (p > from && performance.now() > deadline) return null;
      if (!near && p < partFrom) continue;
      const [gAB, gBA] = boxesApart(p);
      if (p === 0) restBoxes = Math.max(gAB, gBA);
      if (Math.max(gAB, gBA) > m) {
        // the parts are well apart here: until they could have come close, no cluster needs a look
        const w = watch();
        const j = Math.max(until(p, gAB - w, (x) => partMoves(true, p, x)), until(p, gBA - w, (x) => partMoves(false, p, x)));
        if (j > p) {
          if (near) {
            // steps still to settle into this position are settled here; the rest are covered from here on
            for (let k = heads[p]; k >= 0; k = next[k]) {
              if (settled[k]) continue;
              const c = look(k, degAt(p), base(p), baseInv(p), false);
              between(k, degAt(lastAt[k]), degAt(p), lastClear[k], c, stepMoves(k, lastAt[k]));
            }
            heads.fill(-1);
            near = false;
          }
          partFrom = j;
          continue;
        }
      }
      if (!near) {
        // close from here: every cluster gets a look, with nothing before it to settle
        near = true;
        heads.fill(-1);
        for (let k = n - 1; k >= 0; k--) {
          settled[k] = 1;
          put(k, p);
        }
      }
      const L = base(p);
      const Li = baseInv(p);
      const d = degAt(p);
      let k = heads[p];
      heads[p] = -1;
      while (k >= 0) {
        const after = next[k];
        const c = look(k, d, L, Li, p === 0);
        if (p === 0) atStart[k] = c;
        if (!settled[k]) between(k, degAt(lastAt[k]), d, lastClear[k], c, stepMoves(k, lastAt[k]));
        leave(k, p, c);
        k = after;
      }
    }
    // a cycle's last step, back to where it started: what each cluster still to settle was there (or, when the parts were
    // well apart there, how far apart their boxes were)
    if (!open && near)
      for (let k = heads[N]; k >= 0; k = next[k]) between(k, degAt(lastAt[k]), period, lastClear[k], restBoxes > m ? restBoxes : atStart[k], stepMoves(k, lastAt[k]));
    // a part can be as deep as it gets for a while (a piston in a stop from well before the bottom of its stroke): say
    // when it got there, the first moment the cluster that went deepest is about that deep (halving the time between)
    if (deepK >= 0 && first < deg) {
      const ofA = deepK < nA;
      const c = ofA ? deepK : deepK - nA;
      let lo = first;
      let hi = deg;
      for (let t = 0; t < 8; t++) {
        const mid = 0.5 * (lo + hi);
        const [L, Li] = poseDeg(mid);
        lookAt(ofA ? A.s : B.s, ofA ? B.s : A.s, ofA ? L : Li, c, reach);
        if (seen.depth >= depth - DEPTH_TIE) {
          hi = mid;
          at = world(mid, seen.ax, seen.ay, seen.az, ofA ? null : Li);
        } else lo = mid;
      }
      deg = hi;
    }
    return { depth, deg, at, gap, rest, gapDeg, ...(gapAt ? { gapAt } : {}), ...(Number.isNaN(first) ? {} : { first }) };
  };

  // where near `d0` one cluster goes deepest (a few looks either side, NEAR_STEP of its travel), then both surfaces
  // there sampled finely
  function lookCloser(from: SweepSurface, to: SweepSurface, ofA: boolean, c: number, d0: number, p0: V3, depth0: number): { depth: number; deg: number; at: V3 } {
    const i = Math.min(M - 1, stepOfDeg(d0));
    const span = degAt(i + 1) - degAt(i);
    const k = ofA ? c : c + nA;
    const rate = moves(k, i, i + 1) / (span || 1);
    let bestD = d0;
    let bestDepth = depth0;
    let bestP = p0;
    const lookDeg = (x: number) => {
      const [L, Li] = poseDeg(x);
      lookAt(from, to, ofA ? L : Li, c, reach);
      if (seen.depth > bestDepth) {
        bestDepth = seen.depth;
        bestD = x;
        bestP = [seen.ax, seen.ay, seen.az];
      }
      return seen.depth;
    };
    if (rate > 1e-12) {
      // golden section over NEAR_STEP of travel either side, kept within a run that ends
      const w = NEAR_STEP / rate;
      let lo = d0 - w,
        hi = d0 + w;
      if (open) {
        lo = Math.max(lo, angles[0]);
        hi = Math.min(hi, angles[N - 1]);
      }
      const g = (Math.sqrt(5) - 1) / 2;
      let x1 = hi - g * (hi - lo),
        x2 = lo + g * (hi - lo);
      let f1 = lookDeg(x1),
        f2 = lookDeg(x2);
      for (let t = 0; t < 6; t++) {
        if (f1 >= f2) {
          hi = x2;
          x2 = x1;
          f2 = f1;
          x1 = hi - g * (hi - lo);
          f1 = lookDeg(x1);
        } else {
          lo = x1;
          x1 = x2;
          f1 = f2;
          x2 = lo + g * (hi - lo);
          f2 = lookDeg(x2);
        }
      }
    }
    const [L, Li] = poseDeg(bestD);
    const fine = ofA ? closeDepth(from, to, L, Li, bestP) : closeDepth(from, to, Li, L, bestP);
    const best = fine.depth > bestDepth ? fine : { depth: bestDepth, at: bestP };
    return { depth: best.depth, deg: bestD, at: world(bestD, best.at[0], best.at[1], best.at[2], ofA ? null : Li) };
  }
  function stepOfDeg(x: number) {
    let lo = 0,
      hi = M - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (degAt(mid) <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/**
 * Points of `from` placed by `L` into `to`'s frame: the deepest inside it (and where, in from's frame), the
 * nearest outside within `reach`, and a distance the two surfaces are certainly apart by (0 when unsure).
 */
function probe(from: SweepSurface, to: SweepSurface, L: Mat4, reach: number): { depth: number; at: V3; gap: number; gapAt: V3; clear: number } {
  // the box of `from` in `to`'s frame first: most positions keep well clear
  let lo: V3 = [Infinity, Infinity, Infinity];
  let hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const c of corners(from)) {
    const q = applyMat(L, c);
    lo = lo.map((x, k) => Math.min(x, q[k])) as V3;
    hi = hi.map((x, k) => Math.max(x, q[k])) as V3;
  }
  const out = { depth: 0, at: [0, 0, 0] as V3, gap: Infinity, gapAt: [0, 0, 0] as V3, clear: Infinity };
  const boxGap = Math.hypot(...[0, 1, 2].map((k) => Math.max(0, lo[k] - to.hi[k], to.lo[k] - hi[k])));
  const m = Math.max(reach, 0.01);
  if (boxGap > m) {
    out.clear = boxGap;
    return out;
  }
  const P = from.pts;
  const toBox = (q: V3) => Math.hypot(...[0, 1, 2].map((k) => Math.max(0, to.lo[k] - q[k], q[k] - to.hi[k])));
  for (let c = 0; c < from.cr.length; c++) {
    const r = from.cr[c];
    const q = applyMat(L, [from.cc[c * 3], from.cc[c * 3 + 1], from.cc[c * 3 + 2]]);
    const bd = toBox(q) - r;
    if (bd > m) {
      out.clear = Math.min(out.clear, bd);
      continue;
    }

    // distance to a surface changes no faster than the point moves, so the cluster's centre bounds all its points
    const { d: far, inside } = sideOf(to, q, r + m + HIT_DEPTH + 20);
    if (!inside && far >= r + m) {
      out.clear = Math.min(out.clear, far - r);
      continue;
    }
    if (inside && far - r > HIT_DEPTH) {
      if (far > out.depth) {
        out.depth = far;
        out.at = [from.cc[c * 3], from.cc[c * 3 + 1], from.cc[c * 3 + 2]];
      }
      out.gap = 0;
      out.clear = 0;
      continue;
    }
    out.clear = 0;
    // none of its points can be a collision deep, and the gap is not wanted
    if (!reach && !inside && far >= r - HIT_DEPTH) continue;
    const s0 = from.cs[c] * 3;
    const s1 = s0 + from.cn[c] * 3;
    for (let i = s0; i < s1; i += 3) {
      const p = applyMat(L, [P[i], P[i + 1], P[i + 2]]);
      if (toBox(p) > m) continue;
      // a point closer to the surface than a collision is deep only matters for the gap
      if (!reach && to.bvh.nearest(p[0], p[1], p[2], HIT_DEPTH) < HIT_DEPTH) continue;
      const { d, inside } = sideOf(to, p, 2 * r + HIT_DEPTH + 20);
      if (inside) {
        if (d > out.depth) {
          out.depth = d;
          out.at = [P[i], P[i + 1], P[i + 2]];
        }
        out.gap = 0;
      } else if (reach > 0 && out.gap > 0 && d < out.gap) {
        out.gap = d;
        out.gapAt = [P[i], P[i + 1], P[i + 2]];
      }
    }
  }
  return out;
}

/**
 * When two parts run into each other and how far: where they first meet, when that is well before they are deepest
 * in ("At 24° into arm's turn, arm runs into post, and by 28° it is 4 mm in,"), else where they are deepest.
 */
function hitWhen(A: Body, B: Body, r: PairResult, both: boolean, when: (A: Body, deg: number) => string): string {
  const depth = fmtNum(r.depth, 1);
  const deepest = when(A, r.deg);
  const start = r.first !== undefined ? when(A, r.first) : deepest;
  if (start === deepest) return `At ${deepest}, ${both ? `${A.p.name} and ${B.p.name} run ${depth} mm into each other` : `${A.p.name} runs ${depth} mm into ${B.p.name}`}`;
  // the angle alone the second time: "by 28°" (or "by 12 mm" into a travel)
  const by = deepest.replace(/ into .*$/, "");
  return `At ${start}, ${both ? `${A.p.name} and ${B.p.name} run into each other, and by ${by} they are ${depth} mm in,` : `${A.p.name} runs into ${B.p.name}, and by ${by} it is ${depth} mm in,`}`;
}

/** What drives a motion, for saying when along the turn something happens. */
function drivenBy(model: Model, m: Motion | undefined): { part?: EvalPart; rate: number; slide?: number } {
  let root = m;
  while (root?.parent) root = root.parent;
  if (root?.link) root = root.link.driver;
  if (root?.roll?.on) return drivenBy(model, root.roll.on);
  const part = root && model.parts.find((p) => p.motion === root);
  // a part with travel of its own: where it is along it says when
  if (root?.kind === "slide" && root.rate) return { part, rate: 1, slide: Math.abs(root.rate) };
  return { part, rate: Math.abs(root?.ratio ?? 1) || 1 };
}

/**
 * For a part turning about a fixed axis and a still part in its way: how far out the turning part reaches
 * from the axis there, and how close in the still one comes, over the axial band where they meet.
 */
function radialFix(A: Body, B: Body, at: V3): { reach: number; inner: number; along: number } | null {
  const m = A.motion;
  if (!m || m.parent || m.link || B.motion) return null;
  const a = m.axis;
  const al = Math.hypot(a[0], a[1], a[2]) || 1;
  const u: V3 = [a[0] / al, a[1] / al, a[2] / al];
  const o = m.origin;
  const coords = (w: V3) => {
    const d: V3 = [w[0] - o[0], w[1] - o[1], w[2] - o[2]];
    const z = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
    return { z, r: Math.hypot(d[0] - z * u[0], d[1] - z * u[1], d[2] - z * u[2]) };
  };
  const z0 = coords(at).z;
  const band = 1.5;
  let reach = 0;
  for (let i = 0; i < A.s.pts.length; i += 3) {
    const c = coords(applyMat(A.X, [A.s.pts[i], A.s.pts[i + 1], A.s.pts[i + 2]]));
    if (Math.abs(c.z - z0) <= band) reach = Math.max(reach, c.r);
  }
  let inner = Infinity;
  for (let i = 0; i < B.s.pts.length; i += 3) {
    const c = coords(applyMat(B.X, [B.s.pts[i], B.s.pts[i + 1], B.s.pts[i + 2]]));
    if (Math.abs(c.z - z0) <= band && c.r < reach) inner = Math.min(inner, c.r);
  }
  return reach > 0 && Number.isFinite(inner) ? { reach, inner, along: z0 } : null;
}

/**
 * How the two surfaces pass each other where they meet (a point in the assembly as posed at that angle). They roll
 * when the line the parts turn about each other on runs through the meeting point in both surfaces, give or take what
 * the preview meshes and a pressed-in tyre (`depth`) allow, and they do not slide along it.
 */
function contactSlip(A: Body, B: Body, deg: number, at: V3, depth: number): Slip & { rolling: boolean } {
  const s = slipAt(A.motion, B.motion, deg, at);
  if (!s.axis) return { ...s, rolling: false };
  const p = s.axis.at;
  const off = Math.hypot(p[0] - at[0], p[1] - at[1], p[2] - at[2]);
  // the meeting point is one of the points spread over a part, so it can sit a little off the true line of contact
  const ax = ownAxis(A.p.motion) ?? ownAxis(B.p.motion);
  const slack = 1 + (ax ? 0.25 * radial(ax, at).r : 2);
  const tol = NO_SLIP_GAP + depth;
  const from = (b: Body) => {
    const q = applyMat(b.Xi, applyMat(rigidInverse(pose(b.motion, deg)), p));
    return b.s.bvh.nearest(q[0], q[1], q[2], tol + 1);
  };
  const rolling = off <= slack && Math.abs(s.axis.along) <= 0.02 * s.spin * Math.max(1, off + 5) && from(A) <= tol && from(B) <= tol;
  return { ...s, rolling };
}

/** A wheel or roller: it turns on its own axle and is round about it. */
function wheelLike(b: Body): boolean {
  const ax = ownAxis(b.p.motion);
  return !!ax && roundAbout(b, ax.o, ax.u);
}

const softWheel = (b: Body) => isSoft(b.p) && wheelLike(b);

/** A wheel's rolling radius where it meets the other part: from its axle to the deep point, or to where they come closest. */
function tyreRadius(wheel: Body): number | undefined {
  const ax = ownAxis(wheel.p.motion);
  // how far its surface reaches from its own axle, as drawn: the deepest point found can be either part's (the
  // track's, a tyre's depth short of the tread), and the axle moves with what carries it
  return wheel.p.motion?.roll?.r ?? (ax ? reachAbout(ax, wheel) : undefined);
}

/** Why two parts' contact is taken as meant: the design says so (rolls_on:), their surfaces roll without sliding, or one is a rubber wheel. */
type Meant = "said" | "rolling" | "tyre";

/** How far a part's surface reaches from a line through the assembly as drawn: a wheel's outer radius about its axle. */
function reachAbout(axis: { o: V3; u: V3 }, b: Body): number {
  const P = b.s.pts;
  const X = b.X;
  const [ux, uy, uz] = axis.u;
  let most = 0;
  for (let i = 0; i < P.length; i += 3) {
    const x = X[0] * P[i] + X[4] * P[i + 1] + X[8] * P[i + 2] + X[12] - axis.o[0];
    const y = X[1] * P[i] + X[5] * P[i + 1] + X[9] * P[i + 2] + X[13] - axis.o[1];
    const z = X[2] * P[i] + X[6] * P[i + 1] + X[10] * P[i + 2] + X[14] - axis.o[2];
    const k = x * ux + y * uy + z * uz;
    const r2 = x * x + y * y + z * z - k * k;
    if (r2 > most) most = r2;
  }
  return Math.sqrt(most);
}

/** For a collision or a rub that could be a wheel doing its job: how to say the contact is meant. */
function meantHint(A: Body, B: Body, depth: number): string {
  const wheel = wheelLike(A) ? A : wheelLike(B) ? B : isSoft(A.p) ? A : isSoft(B.p) ? B : null;
  if (!wheel || depth > 6) return "";
  const other = wheel === A ? B : A;
  const press = isSoft(wheel.p) || isSoft(other.p) ? "" : " (two hard parts must then only touch: only rubber can be drawn pressed in)";
  return ` If ${wheel.p.name} is meant to run on ${other.p.name} there (a wheel or roller on its track, a tyre that drives by friction), say so instead: give ${wheel.p.name} rolls_on: ${other.p.name}${press}.`;
}

/**
 * The finding for two parts that run on each other: they must meet somewhere in the motion, and where they do the
 * soft one may be pressed in only as far as rubber of its size gives (hard on hard: not at all, beyond what the
 * preview meshes can tell). Null when the overlap is all in how they are drawn: the interference check reports that.
 */
function rollItem(A: Body, B: Body, r: PairResult, why: Meant, overlapped: boolean, when: (A: Body, deg: number) => string): CheckItem | null {
  // the wheel is the one that turns on its own axle; when both do, the one whose rolls_on: it is, else the soft one
  const wa = !!ownAxis(A.p.motion);
  const wb = !!ownAxis(B.p.motion);
  const says = (x: Body, y: Body) => !!x.p.rollsOn?.names.includes(y.p.name);
  const wheel = wa && wb ? (says(B, A) && !says(A, B) ? B : !says(A, B) && isSoft(B.p) && !isSoft(A.p) ? B : A) : wb ? B : wa ? A : says(B, A) ? B : A;
  const track = wheel === A ? B : A;
  const w = wheel.p.name;
  const t = track.p.name;
  const base = { category: "motion" as const, parts: [A.p.id, B.p.id], span: wheel.p.span, basis: "geometry" as const };
  const restDepth = r.restDepth ?? 0;
  const moving = r.depth >= restDepth;
  const depth = Math.max(r.depth, restDepth);
  const deepAt = moving ? r.at : (r.restAt ?? r.at);
  const allowed = squeezeAllowed(A.p, B.p, tyreRadius(wheel));
  const soft = isSoft(A.p) || isSoft(B.p);
  const where = moving ? `at ${when(A, r.deg)}` : "where they are drawn";
  if (depth > allowed + HIT_DEPTH) {
    // drawn into each other no deeper than they then move: the overlap as drawn is the interference check's to report
    if (overlapped && r.depth <= restDepth + 0.2) return null;
    return {
      ...base,
      id: `roll:digs:${w}|${t}`,
      status: "fail",
      title: `${w} runs ${fmtNum(depth, 1)} mm into ${t}`,
      detail: soft
        ? `${w} runs on ${t}, but ${where} it is ${fmtNum(depth, 1)} mm into it near ${pt(deepAt)}: rubber of this size gives about ${fmtNum(allowed, 1)} mm, so the rest jams the motion or tears the tyre.`
        : `${w} runs on ${t}, but ${where} it is ${fmtNum(depth, 1)} mm into it near ${pt(deepAt)}. Neither part is rubber, so nothing gives: the motion jams there.`,
      fix: soft
        ? `Move ${w} at least ${fmtNum(depth - allowed, 1)} mm away from ${t} there (a tyre pressed in 0.5 to ${fmtNum(Math.max(0.5, allowed), 1)} mm grips well), or make its rolling surface that much smaller.`
        : `Move ${w} ${fmtNum(depth, 1)} mm away from ${t} there so they only touch, or give ${w} a rubber tyre (material: "TPU" or "Natural rubber") to be pressed in.`,
      margin: allowed - depth,
      at: deepAt,
      ...(moving ? { deg: r.deg } : {}),
      figure: `${fmtNum(depth, 1)} mm in, ${fmtNum(allowed, 1)} gives`,
    };
  }
  let closest = Math.min(r.gap, r.rest);
  // the sweep measures gaps only within RUB_REST: how far apart two that never touch stay is worked out exactly
  if (depth <= 0 && closest >= ROLL_GAP) closest = closestApproach(A, B, sweepAngles([A.motion, B.motion]), closest);
  if (depth <= 0 && closest >= ROLL_GAP) {
    const gap = Number.isFinite(closest) ? `${fmtNum(closest, 1)} mm` : `${fmtNum(RUB_REST, 1)} mm or more`;
    return {
      ...base,
      id: `roll:apart:${w}|${t}`,
      status: "warn",
      title: `${w} never touches ${t}`,
      detail: `${w} has rolls_on: ${t}, but the closest the two come, drawn or moving, is ${gap}: nothing presses them together, so it would not grip or turn.`,
      fix: `Move ${w} toward ${t} until they touch${soft ? " (a rubber tyre pressed in 0.5 to 1 mm grips)" : ""}, name the part it really runs on, or take rolls_on: off if they are not meant to touch.`,
    };
  }
  const n = r.positions ?? 0;
  const share = n ? (r.touching ?? 0) / n : 1;
  // a wheel whose turning Kerf works out from the contact is turned as if it never left: say when it does
  if (wheel.p.motion?.kind === "roll" && wheel.p.motion.roll?.onName === t && share < 0.9) {
    return {
      ...base,
      id: `roll:leaves:${w}|${t}`,
      status: "warn",
      title: `${w} runs off ${t}`,
      detail: `${w} rolls on ${t}, but it is on it for only ${fmtNum(share * 100, 0)}% of the motion: for the rest there is nothing under it, so it guides and carries nothing there (the preview still turns it as if it stayed on).`,
      fix: `Make ${t} reach the whole way ${w} travels, shorten the travel so ${w} stays on it, or move ${w} to where ${t} always is.`,
    };
  }
  // a pair Kerf worked out to be rolling was swept as a possible collision, with no count of where it touches
  const reach = !n ? `at about ${when(A, r.gapDeg)}` : share > 0.97 ? "through the whole motion" : share < 0.03 ? `as it passes, about ${when(A, r.gapDeg)}` : `for ${fmtNum(share * 100, 0)}% of the motion`;
  const pressed = depth > 0.05 ? `, pressed in ${fmtNum(depth, 1)} mm at most${soft ? ` (rubber of this size gives about ${fmtNum(allowed, 1)} mm)` : ""}` : "";
  // how the two surfaces pass each other where they meet
  const at = depth > 0 && moving ? { deg: r.deg, p: r.at } : r.gapAt ? { deg: r.gapDeg, p: r.gapAt } : r.restAt ? { deg: 0, p: r.restAt } : null;
  const s = at ? contactSlip(A, B, at.deg, at.p, depth) : null;
  const perTurn = (x: number) => `${fmtNum(x * 360, x * 360 < 10 ? 1 : 0)} mm`;
  const slip = !s
    ? ""
    : s.rolling || s.slip <= 1e-7
      ? " Their surfaces move together there: it rolls without slipping."
      : ` Its surface passes ${t}'s at about ${perTurn(s.slip)} for each turn of the drive there, so it drives by friction and slips until what it drives is up to speed (the simulation gives that speed).${why === "said" ? " For a part turned by the contact alone, give it rolls_on: with touch: and no spin:." : ""}`;
  if (why === "tyre") {
    return {
      ...base,
      id: `roll:tyre:${w}|${t}`,
      status: "info",
      title: `${w} touches ${t} as a tyre would`,
      detail: `${w} is a rubber wheel and meets ${t} ${reach}${pressed}, so Kerf takes it as a tyre doing its job, not a collision.${slip}`,
      fix: `If they are meant to touch, give ${w} rolls_on: ${t} to say so. If not, move them at least 0.5 mm apart.`,
    };
  }
  return {
    ...base,
    id: `roll:ok:${w}|${t}`,
    status: "pass",
    title: `${w} runs on ${t}`,
    detail: `${why === "rolling" ? "Not said with rolls_on:, but the two meet without sliding. " : ""}${w} is on ${t} ${reach}${pressed}.${slip}`,
  };
}

/**
 * How long a moving group stays on something. At each of `angles` (the first is where it is drawn): is any part
 * that moves with it within touching distance of a part that does not (of the parts `only` picks, when given).
 * "never" when it touches none even as drawn, "always" when it stays on one all the way; else the drive angle
 * at which it is first on nothing, and the last part it was on.
 */
export function contactRun(model: Model, holds: Holds, kernel: ChecksResult, mesh: MeshLookup, member: (p: EvalPart) => boolean, angles: number[], only?: (p: EvalPart) => boolean): "never" | "always" | { deg: number; last: EvalPart } {
  const built = kernel.boxes;
  if (!built || !angles.length) return "never";
  // a part with its box as drawn; its surface is made only once something comes near it
  interface Near {
    p: EvalPart;
    box: [V3, V3];
    motion?: Motion;
    body?: Body | null;
  }
  const mine: Near[] = [];
  const others: Near[] = [];
  for (const p of model.parts) {
    if (p.hidden || (p.imported && p.imported.kind !== "solid") || !built[p.id] || p.band || p.libKind === "belt" || p.libKind === "rope" || p.libKind === "round_belt" || p.oring || p.spring) continue;
    const own = member(p);
    if (!own && only && !only(p)) continue;
    (own ? mine : others).push({ p, box: built[p.id] as [V3, V3], motion: motionOfPart(p, holds) });
  }
  if (!mine.length || !others.length) return "never";
  const bodyOf = (n: Near): Body | null => {
    if (n.body !== undefined) return n.body;
    const md = mesh(n.p.hash);
    const s = md && sweepSurface(md);
    const X = xformMatrix(n.p.xf) as Mat4;
    return (n.body = s ? { p: n.p, X, Xi: rigidInverse(X), s, motion: n.motion } : null);
  };
  // a part's box in the assembly at a drive angle
  const boxAt = (n: Near, deg: number): [V3, V3] => {
    if (!turns(n.motion)) return n.box;
    const T = pose(n.motion, deg);
    const lo: V3 = [Infinity, Infinity, Infinity];
    const hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (let c = 0; c < 8; c++) {
      const w = applyMat(T, [n.box[c & 1][0], n.box[(c >> 1) & 1][1], n.box[(c >> 2) & 1][2]]);
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], w[k]);
        hi[k] = Math.max(hi[k], w[k]);
      }
    }
    return [lo, hi];
  };
  const on = (deg: number, first?: Near): Near | null => {
    const list = first ? [first, ...others.filter((o) => o !== first)] : others;
    for (const a of mine) {
      const ab = boxAt(a, deg);
      for (const o of list) {
        const ob = boxAt(o, deg);
        if ([0, 1, 2].some((k) => ab[0][k] > ob[1][k] + ROLL_GAP || ob[0][k] > ab[1][k] + ROLL_GAP)) continue;
        const A = bodyOf(a);
        const B = bodyOf(o);
        if (!A || !B) continue;
        const L = mul(B.Xi, mul(mul(rigidInverse(pose(B.motion, deg)), pose(A.motion, deg)), A.X));
        const r1 = probe(A.s, B.s, L, RUB_REST);
        if (r1.depth > 0 || r1.gap < ROLL_GAP) return o;
        const r2 = probe(B.s, A.s, rigidInverse(L), RUB_REST);
        if (r2.depth > 0 || r2.gap < ROLL_GAP) return o;
      }
    }
    return null;
  };
  let last = on(angles[0]);
  if (!last) return "never";
  for (let i = 1; i < angles.length; i++) {
    const now = on(angles[i], last);
    if (now) {
      last = now;
      continue;
    }
    // between the last angle it was on something and this one: close in on where it leaves
    let a = angles[i - 1];
    let b = angles[i];
    for (let k = 0; k < 7; k++) {
      const mid = (a + b) / 2;
      const m = on(mid, last);
      if (m) {
        a = mid;
        last = m;
      } else b = mid;
    }
    return { deg: b, last: last.p };
  }
  return "always";
}

export interface SweepInputs {
  model: Model;
  holds: Holds;
  kernel: ChecksResult;
  mesh: MeshLookup;
  ignore: [string, string][];
}

let stashed: SweepInputs | null = null;

/** Keep the live design's inputs for the sweep to work through a slice at a time (sweepRuntime). */
export function stashSweep(s: SweepInputs) {
  stashed = s;
}
export const sweepInputs = () => stashed;

/**
 * The sweep's findings. With a budget, pairs it has no time for are left for a later call (their results are
 * kept as they are found) and an info item says how many are left. With `only`, just the pairs with one of those
 * parts in them are swept (a design tried with a change, the rest as it was) and nothing is said of the others.
 */
export function sweepChecks(model: Model, holds: Holds, kernel: ChecksResult, mesh: MeshLookup, ignore: [string, string][] = [], budgetMs = Infinity, only?: Set<string>): CheckItem[] {
  const t0 = performance.now();
  const built = kernel.boxes;
  if (!built) return [];
  const solids: { p: EvalPart; motion: Motion | undefined }[] = [];
  for (const p of model.parts) {
    if (p.hidden || (p.imported && p.imported.kind !== "solid") || !built[p.id] || p.band || p.libKind === "belt" || p.libKind === "rope" || p.libKind === "round_belt" || p.oring) continue;
    solids.push({ p, motion: motionOfPart(p, holds) });
  }
  // nothing turns: nothing to sweep, and no surface to get ready
  if (!solids.some((b) => turns(b.motion))) return [];
  const bodies: Body[] = [];
  // getting a part's surface ready (once per mesh) takes a moment: with a budget, the ones there is no time for
  // wait for a later call, as pairs do
  let unready = 0;
  for (const { p, motion } of solids) {
    const md = mesh(p.hash);
    if (md && !surfaceCache.has(md) && performance.now() - t0 > budgetMs) {
      unready++;
      continue;
    }
    const s = md && sweepSurface(md);
    if (!s) continue;
    const X = xformMatrix(p.xf) as Mat4;
    bodies.push({ p, X, Xi: rigidInverse(X), s, motion });
  }
  if (unready) return [{ id: "sweep:partial", category: "motion", status: "pending", title: "Sweeping the moving parts", detail: `${unready} part${unready === 1 ? "" : "s"} still to get ready for the sweep through the motion: the report updates when they are done.`, basis: "geometry" }];
  const movers = bodies.filter((b) => turns(b.motion));
  if (!movers.length) return [];
  const skip = new Set(ignore.map(([a, b]) => (a < b ? `${a}|${b}` : `${b}|${a}`)));
  const touching = new Set((kernel.contacts ?? []).map((c) => (c.a < c.b ? `${c.a}|${c.b}` : `${c.b}|${c.a}`)));
  // parts that already overlap where they are drawn are the interference check's (it knows a tyre pressed on its track):
  // the overlaps it speaks of, not those too shallow to count for parts made this way
  const made = new Map(bodies.map((b) => [b.p.id, b.p]));
  const overlapping = new Set(kernel.interferences.filter((i) => i.depth > overlapLimits(made.get(i.a), made.get(i.b), model.options).touch).map((i) => (i.a < i.b ? `${i.a}|${i.b}` : `${i.b}|${i.a}`)));
  const pairKey = (a: EvalPart, b: EvalPart) => (a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);
  const meshes = (a: EvalPart, b: EvalPart) => !!a.gear && !!b.gear && (a.gear.meshWith === b.name || b.gear.meshWith === a.name);

  const worked = coldRuns;
  const hits = new Map<string, { A: Body; B: Body; r: PairResult; names: string[] }>();
  const rubs = new Map<string, { A: Body; B: Body; r: PairResult; names: string[] }>();
  const rolls: { A: Body; B: Body; r: PairResult; why: Meant; overlapped: boolean }[] = [];
  const swept = new Set<string>();
  let left = 0;
  let angles = 0;
  for (const A of movers) {
    for (const B of bodies) {
      if (A === B || B.motion === A.motion || instanceOf(A.p) === instanceOf(B.p)) continue;
      if (only && !only.has(A.p.id) && !only.has(B.p.id)) continue;
      // each pair of moving parts once
      if (turns(B.motion) && movers.indexOf(B) < movers.indexOf(A)) continue;
      if (skip.has(pairKey(A.p, B.p)) || meshes(A.p, B.p)) continue;
      // a wheel on its track, a tyre on the disc it turns: the design says they touch
      const said = rollsOnEachOther(A.p, B.p);
      const overlapped = overlapping.has(pairKey(A.p, B.p));
      if (overlapped && !said) continue;
      // gears are the gear checks': teeth through the mesh, and the swept tip circle against still parts
      if (A.p.gear || B.p.gear) continue;
      // out of time once some sweeping is done (each call gets some done, however long getting here took)
      if (worked !== coldRuns && performance.now() - t0 > budgetMs) {
        left++;
        continue;
      }
      const at = sweepAngles([A.motion, B.motion]);
      angles = Math.max(angles, at.length);
      // a rubber wheel is there to touch things: its contact is measured as a tyre's, said or not
      const tyre = !said && (softWheel(A) || softWheel(B));
      const r = sweepPair(A, B, at, said || tyre || !touching.has(pairKey(A.p, B.p)), said || tyre, t0 + budgetMs);
      if (r === UNFINISHED) {
        left++;
        continue;
      }
      if (!r) continue;
      swept.add(B.p.id);
      if (said) {
        rolls.push({ A, B, r, why: "said", overlapped });
        continue;
      }
      // surfaces that meet without sliding while the parts turn against each other roll on each other, said or not
      if (r.depth <= HIT_DEPTH && r.rest >= RUB_REST && r.gap < RUB_GAP && r.gapAt && contactSlip(A, B, r.gapDeg, r.gapAt, 0).rolling) {
        rolls.push({ A, B, r, why: "rolling", overlapped });
        continue;
      }
      // a rubber wheel that meets a part passing it, pressed in no further than rubber gives: taken as a tyre doing its job
      if (tyre && r.rest >= RUB_REST && (r.depth > 0 || r.gap < RUB_GAP) && r.depth <= squeezeAllowed(A.p, B.p, tyreRadius(softWheel(A) ? A : B)) + HIT_DEPTH) {
        rolls.push({ A, B, r, why: "tyre", overlapped });
        continue;
      }
      const group = `${motionKey(A.motion)}|${B.p.name}|${motionKey(B.motion)}`;
      if (r.depth > HIT_DEPTH) {
        const g = hits.get(group);
        if (!g) hits.set(group, { A, B, r, names: [A.p.name] });
        else {
          g.names.push(A.p.name);
          if (r.depth > g.r.depth) Object.assign(g, { A, B, r });
        }
      } else if (r.rest >= RUB_REST && r.gap < RUB_GAP) {
        const g = rubs.get(group);
        if (!g) rubs.set(group, { A, B, r, names: [A.p.name] });
        else g.names.push(A.p.name);
      }
    }
  }

  const out: CheckItem[] = [];
  const when = (A: Body, deg: number) => {
    const d = drivenBy(model, A.motion);
    if (d.slide) return d.part ? `${fmtNum(deg * d.slide, 0)} mm into ${d.part.name}'s travel` : `${fmtNum(deg * d.slide, 0)} mm into the travel`;
    const own = ((deg * d.rate) % 360 + 360) % 360;
    return d.part ? `${fmtNum(own, 0)}° into ${d.part.name}'s turn` : `${fmtNum(own, 0)}° into the drive's turn`;
  };
  for (const { A, B, r, names } of hits.values()) {
    const moving = listOf(names);
    const rest = touching.has(pairKey(A.p, B.p)) || r.rest === 0 ? "They only touch where they are drawn" : "They are clear where they are drawn";
    const both = turns(B.motion);
    const radial = radialFix(A, B, r.at);
    let fix: string;
    let tryFix: FixIdea[] = [];
    if (radial) {
      const out = fmtNum(radial.reach - radial.inner + 1, 1);
      // the part hit moved out from the axis there by as much (a move that brings its other side into the path, or
      // leaves it unfastened, fails the trial and is not offered)
      if (A.motion) tryFix = moveOffAxisIdea(B.p, r.at, A.motion.origin, A.motion.axis, Math.round((radial.reach - radial.inner + 1) * 10) / 10);
      fix = `${A.p.name} sweeps out to ${fmtNum(radial.reach, 1)} mm from its axis where it meets ${B.p.name}, and ${B.p.name} comes in to ${fmtNum(radial.inner, 1)} mm. Keep ${B.p.name} at least ${fmtNum(radial.reach + 1, 1)} mm from the axis there (move it out ${out} mm or cut a pocket in it), trim ${A.p.name} to under ${fmtNum(Math.max(0, radial.inner - 1), 1)} mm from the axis there, or move one of them along the axis so they no longer share that band.`;
    } else if (both) {
      fix = `${A.p.name} and ${B.p.name} move differently and meet at ${when(A, r.deg)}. Space them apart along the direction they close (at least ${fmtNum(r.depth + 1, 1)} mm more), shorten the one that reaches into the other's path, or change the travel (crank throw, rod length, swing) so they pass clear. The motion preview at that angle shows where.`;
    } else {
      fix = `Move ${B.p.name} at least ${fmtNum(r.depth + 1, 1)} mm clear of ${A.p.name}'s path near ${pt(r.at)}, cut a recess in it there, or change the travel (crank throw, rod length, swing) so ${A.p.name} stops short of it. The motion preview at that angle shows where.`;
    }
    fix += meantHint(A, B, r.depth);
    out.push({
      id: `sweep:hit:${A.p.name}|${B.p.name}`,
      category: "motion",
      status: "fail",
      title: `${moving} ${names.length === 1 ? "hits" : "hit"} ${B.p.name} as ${names.length === 1 ? "it moves" : "they move"}`,
      detail: `${hitWhen(A, B, r, both, when)} near ${pt(r.at)}. ${rest}, so only the motion shows it: the drive jams there or breaks a part.`,
      fix,
      parts: [...new Set([...names.flatMap((n) => model.parts.filter((p) => p.name === n).map((p) => p.id)), B.p.id])],
      span: A.p.span,
      margin: -r.depth,
      at: r.at,
      deg: r.deg,
      figure: `${fmtNum(r.depth, 1)} mm in`,
      ...(tryFix.length ? { tryFix } : {}),
      basis: "geometry",
    });
  }
  for (const { A, B, r, names } of rubs.values()) {
    out.push({
      id: `sweep:rub:${A.p.name}|${B.p.name}`,
      category: "motion",
      status: "warn",
      title: `${listOf(names)} ${names.length === 1 ? "rubs" : "rub"} ${B.p.name} on the way round`,
      detail: `${A.p.name} is ${Number.isFinite(r.rest) ? `${fmtNum(r.rest, 1)} mm from` : "well clear of"} ${B.p.name} as drawn but comes into contact with it at ${when(A, r.gapDeg)}, so it scrapes, knocks or wears there.`,
      fix: `Open the gap where they pass to at least 0.5 mm for printed parts (0.2 mm machined): move ${B.p.name} out of ${A.p.name}'s path or trim ${A.p.name}. The motion preview at that angle shows where.${meantHint(A, B, 0)}`,
      parts: [A.p.id, B.p.id],
      span: A.p.span,
      ...(r.gapAt ? { at: r.gapAt, deg: r.gapDeg } : {}),
      figure: "touching, 0.5 mm wanted",
      basis: "geometry",
    });
  }
  const rolling = rolls.flatMap((x) => rollItem(x.A, x.B, x.r, x.why, x.overlapped, when) ?? []);
  out.push(...rolling);
  if (left) {
    out.push({ id: "sweep:partial", category: "motion", status: "pending", title: "Sweeping the moving parts", detail: `${left} pair${left === 1 ? "" : "s"} of parts still to sweep through the motion: the report updates when they are done.`, basis: "geometry" });
  }
  if (!only && !hits.size && !rubs.size && swept.size && !rolling.some((i) => i.status === "fail")) {
    out.push({ id: "sweep:ok", category: "motion", status: "pass", title: "Moving parts clear through their motion", detail: `${movers.length} moving part${movers.length === 1 ? "" : "s"} swept through ${model.driveRange ? "their whole travel" : "a full cycle"} (${angles} positions, and every ${NEAR_STEP} mm of travel between them wherever parts pass close) against the ${swept.size} part${swept.size === 1 ? "" : "s"} that do not move with ${movers.length === 1 ? "it" : "them"}: nothing collides or rubs.`, basis: "geometry" });
  }
  return out;
}
