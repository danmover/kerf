// How far a body can move in a straight line before something stops it.
//
// The tests in this folder ask it of every design: can this part drop out, can that shaft slide along, is there a way to
// put the ball in its cage. Points on the faces that lead the way are followed until they run into another body, and
// points on the faces that body turns towards them are followed back, so a small thing in a wide path is met as well as
// a wide one in a narrow path.
//
// A part slides along the walls that guide it, and those are drawn touching it, or a hair inside it where a round face
// is a ring of flats. So a thing is only in the way when it is more than GRAZE across.

import type { MeshData } from "../kernel/build";
import type { V3 } from "../kernel/recipe";
import { TriBVH } from "../mfg/bvh";

/** What reaches less than this into a body's path is brushed past, mm: the flats of a round face, a drawn press fit. */
const GRAZE = 0.12;
/** Points followed for one body and direction, at most, each way. */
const POINTS = 900;

/** A solid where it stands in the design. */
export interface Solid {
  id: string;
  bvh: TriBVH;
  /** its placement: a 4x4 matrix by column, a turn (perhaps a mirror) and a move */
  m: ArrayLike<number>;
  box: [V3, V3];
}

const bvhs = new WeakMap<MeshData, TriBVH>();

export function solidOf(
  id: string,
  mesh: MeshData,
  m: ArrayLike<number>,
): Solid {
  let bvh = bvhs.get(mesh);
  if (!bvh) bvhs.set(mesh, (bvh = new TriBVH(mesh.positions, mesh.indices)));
  const box: [V3, V3] = [
    [Infinity, Infinity, Infinity],
    [-Infinity, -Infinity, -Infinity],
  ];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const x =
        m[k] * p[i] + m[k + 4] * p[i + 1] + m[k + 8] * p[i + 2] + m[k + 12];
      if (x < box[0][k]) box[0][k] = x;
      if (x > box[1][k]) box[1][k] = x;
    }
  return { id, bvh, m, box };
}

/** The size of a solid's box, mm³: enough to tell a pin from a frame. */
export const volumeOf = (s: Solid) =>
  (s.box[1][0] - s.box[0][0]) *
  (s.box[1][1] - s.box[0][1]) *
  (s.box[1][2] - s.box[0][2]);

const toLocal = (m: ArrayLike<number>, p: V3): V3 => {
  const x = p[0] - m[12];
  const y = p[1] - m[13];
  const z = p[2] - m[14];
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[4] * x + m[5] * y + m[6] * z,
    m[8] * x + m[9] * y + m[10] * z,
  ];
};
const turnIn = (m: ArrayLike<number>, d: V3): V3 => [
  m[0] * d[0] + m[1] * d[1] + m[2] * d[2],
  m[4] * d[0] + m[5] * d[1] + m[6] * d[2],
  m[8] * d[0] + m[9] * d[1] + m[10] * d[2],
];
const toWorld = (m: ArrayLike<number>, x: number, y: number, z: number): V3 => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Two directions square to one, and to each other. */
export function across(d: V3): [V3, V3] {
  const h: V3 = Math.abs(d[0]) < 0.6 ? [1, 0, 0] : [0, 1, 0];
  const u: V3 = [
    d[1] * h[2] - d[2] * h[1],
    d[2] * h[0] - d[0] * h[2],
    d[0] * h[1] - d[1] * h[0],
  ];
  const l = Math.hypot(...u);
  u[0] /= l;
  u[1] /= l;
  u[2] /= l;
  return [
    u,
    [
      d[1] * u[2] - d[2] * u[1],
      d[2] * u[0] - d[0] * u[2],
      d[0] * u[1] - d[1] * u[0],
    ],
  ];
}

/** The extent of a box along a direction. */
export function span(box: [V3, V3], d: V3): [number, number] {
  let lo = 0;
  let hi = 0;
  for (let k = 0; k < 3; k++) {
    const a = box[0][k] * d[k];
    const b = box[1][k] * d[k];
    lo += Math.min(a, b);
    hi += Math.max(a, b);
  }
  return [lo, hi];
}

/** Points spread over the triangles of a solid that face along `d` (world), inside `within` where it is given. */
export function facing(s: Solid, d: V3, within: (p: V3) => boolean): V3[] {
  const l = turnIn(s.m, d);
  const P = s.bvh.tris;
  const out: V3[] = [];
  const tris: [number, number][] = [];
  let area = 0;
  for (let t = 0; t < s.bvh.count; t++) {
    const a = 9 * t;
    const b = a + 3;
    const c = a + 6;
    const ux = P[b] - P[a];
    const uy = P[b + 1] - P[a + 1];
    const uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a];
    const vy = P[c + 1] - P[a + 1];
    const vz = P[c + 2] - P[a + 2];
    // twice the area that the triangle shows along d
    const show =
      (uy * vz - uz * vy) * l[0] +
      (uz * vx - ux * vz) * l[1] +
      (ux * vy - uy * vx) * l[2];
    const whole = Math.hypot(
      uy * vz - uz * vy,
      uz * vx - ux * vz,
      ux * vy - uy * vx,
    );
    if (show <= 0.05 * whole || !whole) continue;
    tris.push([t, show / 2]);
    area += show / 2;
  }
  if (!tris.length) return out;
  // every triangle's middle, and more of them the more it shows
  const each = area / POINTS;
  for (const [t, a] of tris) {
    const i = 9 * t;
    const j = i + 3;
    const k = i + 6;
    const n = Math.max(1, Math.min(8, Math.ceil(Math.sqrt(a / each))));
    // the middles of the n² triangles it divides into
    for (let r = 0; r < n; r++)
      for (let c = 0; c < 2 * (n - r) - 1; c++) {
        const up = c % 2 === 0;
        const q = c >> 1;
        const v = (r + (up ? 1 / 3 : 2 / 3)) / n;
        const u = (q + (up ? 1 / 3 : 2 / 3)) / n;
        const w = 1 - u - v;
        const p = toWorld(
          s.m,
          P[i] * w + P[j] * u + P[k] * v,
          P[i + 1] * w + P[j + 1] * u + P[k + 1] * v,
          P[i + 2] * w + P[j + 2] * u + P[k + 2] * v,
        );
        if (within(p)) out.push(p);
      }
  }
  if (out.length <= 2 * POINTS) return out;
  const step = out.length / (2 * POINTS);
  return Array.from(
    { length: 2 * POINTS },
    (_, i) => out[Math.floor(i * step)],
  );
}

/** Whether a point is inside a solid by more than `deep` mm. */
export function inside(s: Solid, p: V3, deep: number): boolean {
  if ([0, 1, 2].some((k) => p[k] < s.box[0][k] + deep || p[k] > s.box[1][k] - deep)) return false;
  const q = toLocal(s.m, p);
  if (!s.bvh.contains(q[0], q[1], q[2])) return false;
  return s.bvh.nearest(q[0], q[1], q[2], deep) < 0;
}

/** How far a line from p along d goes before it enters the solid; Infinity when it never does. */
function enters(s: Solid, p: V3, d: V3, tmax: number): number {
  const o = toLocal(s.m, p);
  const l = turnIn(s.m, d);
  const n = new Float64Array(3);
  let t = -1e-4;
  let skip = -1;
  for (let i = 0; i < 24; i++) {
    const h = s.bvh.raycast(o[0], o[1], o[2], l[0], l[1], l[2], t, tmax, skip);
    if (!h) return Infinity;
    s.bvh.normal(h.tri, n);
    // into a face that looks back along the line; one that looks along it is the way out of a solid it began in
    if (n[0] * l[0] + n[1] * l[1] + n[2] * l[2] < -1e-6)
      return Math.max(0, h.t);
    t = h.t + 1e-6;
    skip = h.tri;
  }
  return Infinity;
}

/** The same, for something more than GRAZE across: the lines beside it must enter too. The nearest of the entries. */
function meets(s: Solid, p: V3, d: V3, side: [V3, V3], tmax: number): number {
  let t = enters(s, p, d, tmax);
  if (t >= tmax) return Infinity;
  for (const v of side)
    for (const by of [-GRAZE, GRAZE]) {
      const u = enters(
        s,
        [p[0] + v[0] * by, p[1] + v[1] * by, p[2] + v[2] * by],
        d,
        tmax,
      );
      if (u === Infinity) return Infinity;
      t = Math.min(t, u);
    }
  return t;
}

/** Points on the faces of a body that turn towards `d` and have another solid within `reach` of them that way. */
export function touching(
  body: Solid[],
  others: Solid[],
  d: V3,
  reach: number,
): { p: V3; by: Solid }[] {
  const out: { p: V3; by: Solid }[] = [];
  for (const a of body) {
    const near = others.filter((b) =>
      [0, 1, 2].every(
        (k) =>
          b.box[0][k] < a.box[1][k] + reach &&
          b.box[1][k] > a.box[0][k] - reach,
      ),
    );
    if (!near.length) continue;
    for (const p of facing(a, d, () => true)) {
      const by = near.find((b) => behind(b, p, d, reach));
      if (by) out.push({ p, by });
    }
  }
  return out;
}

/** Whether a solid's face is within `reach` of p along d (or p is that little inside it). */
export function behind(s: Solid, p: V3, d: V3, reach: number): boolean {
  const back = Math.min(reach, 0.3);
  return (
    enters(
      s,
      [p[0] - d[0] * back, p[1] - d[1] * back, p[2] - d[2] * back],
      d,
      reach + back,
    ) < Infinity
  );
}

export interface Run {
  /** mm it can go; Infinity when nothing is ever in the way */
  free: number;
  /** what stops it, and where on that */
  by?: Solid;
  at?: V3;
}

/**
 * How far the solids of `body` can go together along the unit `d` before they run into one of `others`, up to `tmax`.
 * What they already touch in that direction stops them at 0.
 */
export function travel(
  body: Solid[],
  others: Solid[],
  d: V3,
  tmax = Infinity,
): Run {
  const side = across(d);
  const best: Run = { free: tmax };
  for (const a of body) {
    const [a0] = span(a.box, d);
    const [u0, u1] = span(a.box, side[0]);
    const [v0, v1] = span(a.box, side[1]);
    // only what stands in the path
    const near = others.filter((b) => {
      const [u2, u3] = span(b.box, side[0]);
      const [v2, v3] = span(b.box, side[1]);
      return (
        span(b.box, d)[1] > a0 &&
        u2 < u1 - GRAZE &&
        u3 > u0 + GRAZE &&
        v2 < v1 - GRAZE &&
        v3 > v0 + GRAZE
      );
    });
    if (!near.length) continue;
    const lead = facing(a, d, () => true);
    for (const b of near) {
      const consider = (t: number, p: V3) => {
        if (t < best.free) Object.assign(best, { free: t, by: b, at: p });
      };
      for (const p of lead) {
        const t = meets(b, p, d, side, best.free);
        consider(t, [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t]);
        if (best.free <= 1e-3) return best;
      }
      const back: V3 = [-d[0], -d[1], -d[2]];
      const inPath = (p: V3) => {
        const u = dot(p, side[0]);
        const v = dot(p, side[1]);
        return u > u0 && u < u1 && v > v0 && v < v1 && dot(p, d) > a0;
      };
      for (const p of facing(b, back, inPath)) {
        consider(meets(a, p, back, side, best.free), p);
        if (best.free <= 1e-3) return best;
      }
    }
  }
  return best;
}
