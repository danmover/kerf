// Where a ducted fan's jet leaves its duct or nozzle, and how much of each vane stands in it, read from the
// design's own shapes. Both set what a vane can push with: the jet's pressure goes with the thrust over the
// opening it leaves by, and only the blade in the stream lifts, not its hub, its horn or its screws.

type V3 = [number, number, number];

/** a placed solid's corners and triangles, mm */
export interface Solid {
  verts: ArrayLike<number>;
  tri: ArrayLike<number>;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** two unit vectors across a unit axis */
function frame(d: V3): [V3, V3] {
  const t: V3 = Math.abs(d[0]) < 0.6 ? [1, 0, 0] : [0, 1, 0];
  const c = cross(d, t);
  const l = Math.hypot(...c);
  const u: V3 = [c[0] / l, c[1] / l, c[2] / l];
  return [u, cross(d, u)];
}

/** every triangle's corners as (across, across, along) about an axis, nine numbers each, those far from it left out */
function about(solids: Solid[], o: V3, d: V3, reach: number): Float64Array {
  const [u, v] = frame(d);
  const out: number[] = [];
  const c = new Float64Array(9);
  for (const s of solids)
    for (let t = 0; t + 2 < s.tri.length; t += 3) {
      let x0 = Infinity,
        x1 = -Infinity,
        y0 = Infinity,
        y1 = -Infinity;
      for (let k = 0; k < 3; k++) {
        const i = s.tri[t + k] * 3;
        const p: V3 = [s.verts[i] - o[0], s.verts[i + 1] - o[1], s.verts[i + 2] - o[2]];
        const x = (c[k * 3] = dot(p, u));
        const y = (c[k * 3 + 1] = dot(p, v));
        c[k * 3 + 2] = dot(p, d);
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
      if (Math.hypot(Math.max(x0, -x1, 0), Math.max(y0, -y1, 0)) <= reach) out.push(...c);
    }
  return Float64Array.from(out);
}

/** the lines a plane across the axis cuts the triangles along: x, y of both ends */
function* cuts(T: Float64Array, s: number): Generator<[number, number, number, number]> {
  const e = [0, 0, 0, 0];
  for (let t = 0; t < T.length; t += 9) {
    let n = 0;
    for (let k = 0; k < 3 && n < 4; k++) {
      const a = t + k * 3;
      const b = t + ((k + 1) % 3) * 3;
      const za = T[a + 2] - s;
      const zb = T[b + 2] - s;
      if (za > 0 === zb > 0) continue;
      const f = za / (za - zb);
      e[n++] = T[a] + f * (T[b] - T[a]);
      e[n++] = T[a + 1] + f * (T[b + 1] - T[a + 1]);
    }
    if (n === 4) yield e as [number, number, number, number];
  }
}

const BINS = 72;

/** What is round a jet's axis at one place along it. */
export interface Bore {
  /** share of the way round that has a wall */
  cover: number;
  /** the passage's area, less a body standing in its middle, mm² */
  area: number;
  /** mean radius of the wall, mm */
  radius: number;
}

/** Looks across a jet's axis (from o along the unit vector d) for the walls round it, for a fan of radius R (mm). */
export function boreOf(solids: Solid[], o: V3, d: V3, R: number): (s: number) => Bore {
  const T = about(solids, o, d, 1.6 * R);
  return (s) => {
    // along each direction: the nearest wall beyond half the fan's radius, and the farthest thing nearer than that wall
    const wall = new Float64Array(BINS).fill(Infinity);
    const mid = new Float64Array(BINS);
    const hits: [number, number][] = [];
    for (const [x0, y0, x1, y1] of cuts(T, s)) {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const a0 = Math.atan2(y0, x0);
      let sweep = Math.atan2(y1, x1) - a0;
      if (sweep > Math.PI) sweep -= 2 * Math.PI;
      else if (sweep < -Math.PI) sweep += 2 * Math.PI;
      const lo = sweep < 0 ? a0 + sweep : a0;
      const step = (2 * Math.PI) / BINS;
      for (let i = Math.ceil(lo / step); i * step <= lo + Math.abs(sweep); i++) {
        const cx = Math.cos(i * step);
        const cy = Math.sin(i * step);
        const den = cx * dy - cy * dx;
        if (Math.abs(den) < 1e-12) continue;
        const r = (x0 * dy - y0 * dx) / den;
        if (!(r > 0) || r > 1.6 * R) continue;
        const b = ((i % BINS) + BINS) % BINS;
        hits.push([b, r]);
        if (r >= 0.5 * R && r < wall[b]) wall[b] = r;
      }
    }
    for (const [b, r] of hits) if (r < Math.min(wall[b], 0.5 * R) && r > mid[b]) mid[b] = r;
    const found = [...wall].filter(Number.isFinite);
    if (!found.length) return { cover: 0, area: 0, radius: 0 };
    const mean = (f: (r: number) => number, l: ArrayLike<number>) => Array.from(l).reduce((a, r) => a + f(r), 0) / l.length;
    const body = [...mid].filter((r) => r > 0).length > BINS / 2 ? mean((r) => r * r, mid) : 0;
    return { cover: found.length / BINS, area: Math.PI * (mean((r) => r * r, found) - body), radius: mean((r) => r, found) };
  };
}

/** a wall all round, but for a slot or two */
const CLOSED = 0.9;

/**
 * The opening a jet leaves by: how far along the axis it is and its area (mm, mm²), looking from `start` (the back of
 * the fan's own housing) on. Null when nothing carries the jet on from there.
 */
export function jetExit(bore: (s: number) => Bore, start: number, R: number): { s: number; area: number } | null {
  // a joint between two parts of the duct can leave a short gap
  let last = start;
  for (let s = start + 0.5; s < start + 8 * R && s - last < 0.3 * R; s += 1) if (bore(s).cover >= CLOSED) last = s;
  if (last < start + 2) return null;
  for (let step = 0.5; step > 0.02; step /= 2) if (bore(last + step).cover >= CLOSED) last += step;
  // measured just inside its lip
  return { s: last, area: bore(last - 0.5).area };
}

/** How the walls stand round a vane at its hinge. */
export function ductAt(bore: (s: number) => Bore, s: number): Bore | null {
  const b = bore(s);
  return b.cover >= CLOSED ? b : null;
}

/** The part of a vane that stands in the jet, mm: along its hinge from the hinge's point, and along the jet from the hinge. */
export interface Blade {
  span: number;
  chord: number;
  area: number;
  /** the middle of its area along the hinge, and its quarter-chord line along the jet */
  mid: number;
  quarter: number;
  /** where it begins and ends along the hinge */
  from: number;
  to: number;
}

/**
 * The blade of a vane turning about the hinge a through p0 in a jet along d (unit vectors, across each other):
 * slices across the hinge where `inJet` says the stream is, those much shorter than the longest (a pin, a hub) left out.
 */
export function bladeOf(solids: Solid[], p0: V3, a: V3, d: V3, inJet: (s: number) => boolean): Blade | null {
  const n = cross(a, d);
  let from = Infinity;
  let to = -Infinity;
  const pts: number[] = [];
  for (const s of solids)
    for (let t = 0; t < s.tri.length; t++) {
      const i = s.tri[t] * 3;
      const p: V3 = [s.verts[i] - p0[0], s.verts[i + 1] - p0[1], s.verts[i + 2] - p0[2]];
      const along = dot(p, a);
      from = Math.min(from, along);
      to = Math.max(to, along);
      // the cut's first number is then along the jet
      pts.push(dot(p, d), dot(p, n), along);
    }
  if (!(to > from)) return null;
  const T = Float64Array.from(pts);
  const N = 200;
  const w = (to - from) / N;
  const slices: { s: number; c0: number; c1: number }[] = [];
  for (let i = 0; i < N; i++) {
    const s = from + (i + 0.5) * w;
    if (!inJet(s)) continue;
    let c0 = Infinity;
    let c1 = -Infinity;
    for (const [x0, , x1] of cuts(T, s)) {
      c0 = Math.min(c0, x0, x1);
      c1 = Math.max(c1, x0, x1);
    }
    if (c1 > c0) slices.push({ s, c0, c1 });
  }
  const longest = Math.max(0, ...slices.map((x) => x.c1 - x.c0));
  const blade = slices.filter((x) => x.c1 - x.c0 > 0.6 * longest);
  if (!blade.length) return null;
  let area = 0;
  let mid = 0;
  let quarter = 0;
  for (const x of blade) {
    const c = x.c1 - x.c0;
    area += c * w;
    mid += c * w * x.s;
    quarter += c * w * (x.c0 + c / 4);
  }
  const span = blade.length * w;
  return { span, chord: area / span, area, mid: mid / area, quarter: quarter / area, from: blade[0].s - w / 2, to: blade[blade.length - 1].s + w / 2 };
}

/**
 * What makes a vane push: Whicker and Fehlner's fit to stubby rudders that turn whole (DTMB report 933, 1958), good to
 * a few per cent for any aspect ratio. `slope` is a wing's lift per radian; `spill` is the air going round its square
 * ends, which grows with the square of the angle and makes half the push of a square blade by 20°. `bend` is how
 * far the jet itself turns, below.
 */
export interface Push {
  slope: number;
  spill: number;
  bend: number;
}
export const liftSlope = (aspect: number): number => (Number.isFinite(aspect) ? (1.8 * Math.PI * aspect) / (1.8 + Math.sqrt(aspect * aspect + 4)) : 1.8 * Math.PI);
export const endSpill = (aspect: number): number => (Number.isFinite(aspect) ? 1.7 / aspect : 0);

/**
 * A jet in the open has only still air round it, so it turns with its vanes and meets them at less than the angle they
 * are set to: less by this much (rad) for each unit of push coefficient. It goes with the share of the jet's opening
 * their blades cover. An open jet's edge gives about 0.13 for a small blade in the middle and more for one that
 * reaches the edge; airflow runs of four vanes under a 57 mm nozzle gave 0.37 at 10° and 0.31 at 20°.
 */
export const jetBend = (blades: number, opening: number): number => (opening > 0 ? (0.34 * blades) / opening : 0);

/** A vane's push across the stream over the stream's pressure on its blade, at an angle to the jet (rad). */
export function pushCoefficient(angle: number, p: Push): number {
  // the angle it meets the air at, x, is the one it is set to less bend × (slope x + spill x²)
  const a = Math.abs(angle);
  const b = 1 + p.bend * p.slope;
  const c = p.bend * p.spill;
  const x = c > 1e-9 ? (Math.sqrt(b * b + 4 * c * a) - b) / (2 * c) : a / b;
  return Math.sign(angle) * (p.slope * x + p.spill * x * x);
}
