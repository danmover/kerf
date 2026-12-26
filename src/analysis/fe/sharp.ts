// What a part's own shape says about the stress at its inside corners, read off its triangles and its faces' normals at
// their corners (the kernel's, exact), for the finer looks a strength study takes round its peak (tetStructural.ts):
//
// - its sharp inside edges, where two faces meet at an angle on the hollow side, as a step without a fillet. The
//   stress there has no true value (it grows without end as the elements shrink), where on a rounded corner, however
//   small its radius, it does. The two look the same over a study's first few finer meshes, so the shape tells them
//   apart.
// - its rounds, and how small the elements round one may usefully be: small enough to see all its stress, but no
//   smaller than the triangles it is drawn with can tell (the smooth surface laid through them, smooth.rs in the core,
//   still turns a little at their edges, and elements much smaller find a corner there).
// - its hollow rounds too small for the study's own elements, which read the stress there low, by more the smaller the
//   radius: the round that decides may not be where the study finds its peak.

type V3 = [number, number, number];

const DEG = Math.PI / 180;
/** Two faces' normals turn by at least this at one end of the edge between them, and by SHARP_BOTH at both. */
const SHARP = Math.cos(5 * DEG);
const SHARP_BOTH = Math.cos(2 * DEG);
/** where the part brings no normals (a mesh from elsewhere), its triangles' do: rounds are often drawn 10° to 25° a step */
const SHARP_FLAT = Math.cos(30 * DEG);
/** a normal given further than this from its triangle's own (at a cone's tip, a round's vanishing end) is not used */
const STRAY = Math.cos(45 * DEG);
/**
 * A round's triangles are this many steps' turn (rad) short of a corner to elements their own width: on steps of 22.5°
 * elements down to a sixth of a triangle's width see the round, on steps of 10° down to a fourteenth.
 */
const TURN = 135 * DEG;
/** elements this many to a radius see all of a round's stress (within about a per cent): smaller ones add only time */
const PER_RADIUS = 13;
/** a triangle whose face turns less than this across it is on a flat stretch */
const FLAT = 0.5 * DEG;
/** neighbouring triangles whose radii are within this of each other are on one round */
const ALIKE = 1.5;
/**
 * How much higher the stress in a hollow round of radius r is than elements of size h read it: as the stress near a
 * sharp square corner grows towards it (r^-0.4555, Williams), down to where the round takes over. Fitted to stepped
 * shafts in tension (radii of 0.4 to 3 elements, each within 8%); 1 from NOTCH elements up.
 */
const NOTCH = 3.5;
const NOTCH_ORDER = 0.4555;
export const notchFactor = (h: number, r: number) => Math.max(1, ((NOTCH * h) / r) ** NOTCH_ORDER);

/** A hollow round too small for the study's elements: the study's node of the highest stress on it, its radius, the size of the elements that read it, and the stress it may come to. */
export interface Notch {
  n: number;
  r: number;
  h: number;
  may: number;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : a;
};

/** Each point's first index with the same position, for triangles whose faces keep their own copies of shared points. */
function weld(P: ArrayLike<number>): Uint32Array {
  const n = P.length / 3;
  let size = 16;
  while (size < 2 * n) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const bits = new Float32Array(3);
  const word = new Uint32Array(bits.buffer);
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    // (+ 0: −0 is 0)
    for (let d = 0; d < 3; d++) bits[d] = P[3 * i + d] + 0;
    let k = (Math.imul(word[0], 73856093) ^ Math.imul(word[1], 19349663) ^ Math.imul(word[2], 83492791)) >>> 0;
    k = (k ^ (k >>> 15)) & (size - 1);
    for (;;) {
      const j = table[k];
      if (j < 0) {
        table[k] = i;
        out[i] = i;
        break;
      }
      if (P[3 * j] === P[3 * i] && P[3 * j + 1] === P[3 * i + 1] && P[3 * j + 2] === P[3 * i + 2]) {
        out[i] = j;
        break;
      }
      k = (k + 1) & (size - 1);
    }
  }
  return out;
}

/**
 * How a smooth face curves on one of its triangles (corners q, the face's normals n there): the curvature of its
 * tightest turn (1/mm, over 0 where it stands out, as a shaft's; under 0 where it is hollow, as a fillet's) and how
 * wide the triangle is across that turn; null where it is flat. From the three edges' own turns: along each, the
 * curvature is (n_b − n_a)·(p_b − p_a)/|p_b − p_a|², and the three fix the face's curvatures every way.
 */
function curving(q: [V3, V3, V3], n: [V3, V3, V3], up: V3): { k: number; wide: number } | null {
  const x = unit(sub(q[1], q[0]));
  const y = cross(up, x);
  const flat = [0, 1, 2].map((i) => {
    const e = sub(q[(i + 1) % 3], q[i]);
    return [dot(e, x), dot(e, y), dot(sub(n[(i + 1) % 3], n[i]), e)];
  });
  // a² A + 2ab B + b² C = the edge's turn, for each edge (a, b)
  const m = flat.map(([a, b]) => [a * a, 2 * a * b, b * b]);
  const det3 = (r: number[][]) => r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0]) + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
  const det = det3(m);
  const size = Math.max(...flat.map(([a, b]) => a * a + b * b));
  if (!(Math.abs(det) > 1e-9 * size ** 3)) return null;
  const [A, B, C] = [0, 1, 2].map((c) => det3(m.map((row, i) => row.map((v, j) => (j === c ? flat[i][2] : v)))) / det);
  const [mid, dev] = [(A + C) / 2, Math.hypot((A - C) / 2, B)];
  // (a fillet round a shaft turns both ways: the hollow turn is the one that gathers the stress, where it is the tighter)
  const k = Math.abs(mid - dev) >= Math.abs(mid + dev) ? mid - dev : mid + dev;
  if (k === 0) return null;
  const th = 0.5 * Math.atan2(2 * B, A - C) + (k < mid ? Math.PI / 2 : 0);
  const along = [0, 1, 2].map((i) => Math.abs(flat[i][0] * Math.cos(th) + flat[i][1] * Math.sin(th)));
  const wide = Math.max(...along);
  return Math.abs(k) * wide < FLAT ? null : { k, wide };
}

/** numbers to a round's triangle: its middle, the smallest elements worth using there, its radius (under 0: it stands out) and its longest side */
const ROUND = 6;

export class SharpEdges {
  private constructor(
    /** the sharp inside edges' ends, 6 numbers each */
    readonly segments: Float64Array,
    /** the triangles on rounds, ROUND numbers each */
    private rounds: Float64Array,
    /** which round each of those is on: the triangles of about its radius reached from it over the surface, as a fillet all the way round a pocket or a hole's wall */
    private on: Int32Array,
  ) {}

  static of(part: { mesh: { positions: ArrayLike<number>; indices: ArrayLike<number> }; normals?: ArrayLike<number> | null }): SharpEdges {
    const P = part.mesh.positions;
    const I = part.mesh.indices;
    const N = part.normals && part.normals.length === P.length ? part.normals : null;
    const id = weld(P);
    const nt = I.length / 3;
    const point = (v: number): V3 => [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
    const own: V3[] = [];
    for (let t = 0; t < nt; t++) own.push(unit(cross(sub(point(I[3 * t + 1]), point(I[3 * t])), sub(point(I[3 * t + 2]), point(I[3 * t])))));

    // without normals given, those of the triangles round each point that turn little from one another
    const round: number[][] = [];
    if (!N) for (let k = 0; k < 3 * nt; k++) (round[id[I[k]]] ??= []).push(Math.floor(k / 3));
    /** the face's normal at corner c (0..2) of triangle t: the one given there, where it can be the triangle's */
    const normal = (t: number, c: number): V3 => {
      const f = own[t];
      const v = I[3 * t + c];
      if (N) {
        const g = unit([N[3 * v], N[3 * v + 1], N[3 * v + 2]]);
        return dot(g, f) > STRAY ? g : f;
      }
      const g: V3 = [0, 0, 0];
      for (const o of round[id[v]]) if (dot(own[o], f) > SHARP_FLAT) for (let d = 0; d < 3; d++) g[d] += own[o][d];
      return unit(g);
    };

    // ---------- rounds ----------
    const rounds: number[] = [];
    /** each triangle's place among the rounds' */
    const at = new Int32Array(nt).fill(-1);
    for (let t = 0; t < nt; t++) {
      const n: [V3, V3, V3] = [normal(t, 0), normal(t, 1), normal(t, 2)];
      if (Math.min(dot(n[0], n[1]), dot(n[1], n[2]), dot(n[2], n[0])) > Math.cos(FLAT)) continue;
      const q: [V3, V3, V3] = [point(I[3 * t]), point(I[3 * t + 1]), point(I[3 * t + 2])];
      const c = curving(q, n, own[t]);
      if (!c) continue;
      const r = 1 / Math.abs(c.k);
      at[t] = rounds.length / ROUND;
      for (let d = 0; d < 3; d++) rounds.push((q[0][d] + q[1][d] + q[2][d]) / 3);
      rounds.push(Math.max(c.wide ** 2 / r / TURN, r / PER_RADIUS), c.k < 0 ? r : -r, Math.max(...[0, 1, 2].map((i) => Math.hypot(...sub(q[i], q[(i + 1) % 3])))));
    }
    const up = Int32Array.from({ length: rounds.length / ROUND }, (_, k) => k);
    const root = (k: number) => {
      while (up[k] !== k) k = up[k] = up[up[k]];
      return k;
    };

    // ---------- edges ----------
    const segments: number[] = [];
    // each edge's first triangle side (3t + the side's first corner), until its second comes
    const open = new Map<number, number>();
    const n = P.length / 3;
    for (let t = 0; t < nt; t++)
      for (let c = 0; c < 3; c++) {
        const [i, j] = [id[I[3 * t + c]], id[I[3 * t + ((c + 1) % 3)]]];
        if (i === j) continue;
        const key = Math.min(i, j) * n + Math.max(i, j);
        const was = open.get(key);
        if (was === undefined) {
          open.set(key, 3 * t + c);
          continue;
        }
        open.delete(key);
        const [t2, c2] = [Math.floor(was / 3), was % 3];
        let turned: boolean;
        if (N) {
          // the same two ends on the other triangle, whichever way it runs along them
          const flip = id[I[3 * t2 + c2]] !== i;
          const a = dot(normal(t, c), normal(t2, flip ? (c2 + 1) % 3 : c2));
          const b = dot(normal(t, (c + 1) % 3), normal(t2, flip ? c2 : (c2 + 1) % 3));
          turned = Math.min(a, b) < SHARP && Math.max(a, b) < SHARP_BOTH;
        } else turned = dot(own[t], own[t2]) < SHARP_FLAT;
        if (turned) {
          // hollow: the other triangle's far corner stands out of this one's plane
          if (dot(own[t], sub(point(I[3 * t2 + ((c2 + 2) % 3)]), point(I[3 * t + c]))) > 0) segments.push(...point(i), ...point(j));
          continue;
        }
        const [a, b] = [at[t], at[t2]];
        if (a < 0 || b < 0) continue;
        const [ra, rb] = [rounds[ROUND * a + 4], rounds[ROUND * b + 4]];
        if (ra * rb > 0 && ra / rb < ALIKE && rb / ra < ALIKE) up[root(a)] = root(b);
      }
    // (a round has two triangles at least: one unlike all its neighbours is a sliver whose radius cannot be told)
    const size = new Int32Array(up.length);
    for (let k = 0; k < up.length; k++) size[root(k)]++;
    const keep = [...up.keys()].filter((k) => size[root(k)] > 1);
    return new SharpEdges(Float64Array.from(segments), Float64Array.from(keep.flatMap((k) => rounds.slice(ROUND * k, ROUND * k + ROUND))), Int32Array.from(keep, root));
  }

  /**
   * The tightest round at p, or within half its radius of it (a fillet's peak is by its edge, next to the wide face it
   * runs into): the smallest elements worth using there (those that see the round whole, no smaller than the triangles
   * it is drawn with can tell) and its radius where it is hollow; zeros where p is on none.
   */
  tightest(p: ArrayLike<number>): { finest: number; hollow: number } {
    const S = this.rounds;
    let [tight, finest, hollow] = [Infinity, 0, 0];
    for (let k = 0; k < S.length; k += ROUND) {
      const r = Math.abs(S[k + 4]);
      if (r >= tight || Math.hypot(p[0] - S[k], p[1] - S[k + 1], p[2] - S[k + 2]) > 0.5 * r + 0.6 * S[k + 5]) continue;
      [tight, finest, hollow] = [r, S[k + 3], Math.max(0, S[k + 4])];
    }
    return { finest, hollow };
  }

  /**
   * The hollow rounds whose stress may come to `least` or more once looked at closely, the highest first: of each
   * round, where the study reads the most, but not of the one `seen` is on (looked at already). X: the study's nodes,
   * `on` those on the part's surface, `stress` each one's stress as the study's elements of size h read it, `skip` the
   * ones not to judge by (at a support or load).
   */
  notches(X: Float64Array, on: Uint32Array, stress: (n: number) => number, skip: (n: number) => boolean, h: number, least: number, seen: V3): Notch[] {
    const S = this.rounds;
    const reach = 1.2 * h;
    let small = false;
    for (let k = 4; k < S.length && !small; k += ROUND) small = S[k] > 0 && S[k] < NOTCH * h;
    if (!small) return [];
    const cell = (v: number) => Math.floor(v / reach);
    const cells = new Map<string, number[]>();
    for (const n of on) {
      if (skip(n)) continue;
      const key = `${cell(X[3 * n])},${cell(X[3 * n + 1])},${cell(X[3 * n + 2])}`;
      const list = cells.get(key);
      if (list) list.push(n);
      else cells.set(key, [n]);
    }
    const found = new Map<number, Notch>();
    let [near, looked] = [reach, -1];
    for (let k = 0; k < S.length; k += ROUND) {
      const r = S[k + 4];
      if (!(r > 0)) continue;
      const i = this.on[k / ROUND];
      const d = Math.hypot(S[k] - seen[0], S[k + 1] - seen[1], S[k + 2] - seen[2]);
      if (d < near) [near, looked] = [d, i];
      if (r >= NOTCH * h) continue;
      let best = -1;
      const [cx, cy, cz] = [cell(S[k]), cell(S[k + 1]), cell(S[k + 2])];
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++)
            for (const n of cells.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
              if (best >= 0 && stress(n) <= stress(best)) continue;
              if (Math.hypot(X[3 * n] - S[k], X[3 * n + 1] - S[k + 1], X[3 * n + 2] - S[k + 2]) <= reach) best = n;
            }
      if (best < 0) continue;
      const may = stress(best) * notchFactor(h, r);
      const was = found.get(i);
      if (may >= least && (!was || may > was.may)) found.set(i, { n: best, r, h, may });
    }
    found.delete(looked);
    return [...found.values()].sort((a, b) => b.may - a.may || a.n - b.n);
  }

  /** Whether a sharp inside edge passes within r of p. */
  near(p: ArrayLike<number>, r: number): boolean {
    const S = this.segments;
    for (let k = 0; k < S.length; k += 6) {
      let [w, l] = [0, 0];
      for (let d = 0; d < 3; d++) {
        const e = S[k + 3 + d] - S[k + d];
        w += (p[d] - S[k + d]) * e;
        l += e * e;
      }
      const s = l > 0 ? Math.min(1, Math.max(0, w / l)) : 0;
      let q = 0;
      for (let d = 0; d < 3; d++) q += (p[d] - S[k + d] - s * (S[k + 3 + d] - S[k + d])) ** 2;
      if (q <= r * r) return true;
    }
    return false;
  }
}
