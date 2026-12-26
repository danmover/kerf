// What a hand-drawn line means: a ring round something, a scribble over it, or a line across it; and rough outlines
// made neat, for the sketch pad. Plain [x, y] points, in pixels or mm: nothing is drawn or looked up here.

export type P2 = [number, number];
export type StrokeKind = "dot" | "ring" | "scribble" | "line";

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  /** corner to corner */
  diag: number;
  cx: number;
  cy: number;
}

export const dist = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mix = (a: P2, b: P2, k: number): P2 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
/** the turn from one heading to another, -PI to PI */
const turnBetween = (a: P2, b: P2, c: P2) => {
  const t = Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0]);
  return Math.atan2(Math.sin(t), Math.cos(t));
};

export function lengthOf(p: readonly P2[]): number {
  let s = 0;
  for (let i = 1; i < p.length; i++) s += dist(p[i - 1], p[i]);
  return s;
}

export function boundsOf(p: readonly P2[]): Bounds {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of p) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, diag: Math.hypot(x1 - x0, y1 - y0), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

/** The area inside a loop, positive when it runs anticlockwise (y up). */
export function areaOf(p: readonly P2[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i];
    const b = p[(i + 1) % p.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

export function insideOf(loop: readonly P2[], [x, y]: P2): boolean {
  let c = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i];
    const b = loop[j];
    if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}

/** n points spaced evenly along a line; `closed` goes round to the start again without repeating it. */
export function resample(p: readonly P2[], n: number, closed = false): P2[] {
  const q = closed ? [...p, p[0]] : p;
  if (q.length < 2) return Array.from({ length: n }, () => [...q[0]] as P2);
  const step = (lengthOf(q) || 1e-9) / (closed ? n : n - 1);
  const out: P2[] = [];
  let i = 1;
  let at = 0;
  for (let k = 0; k < n; k++) {
    const want = k * step;
    while (i < q.length - 1 && at + dist(q[i - 1], q[i]) < want) at += dist(q[i - 1], q[i++]);
    out.push(mix(q[i - 1], q[i], Math.min(1, (want - at) / (dist(q[i - 1], q[i]) || 1e-9))));
  }
  return out;
}

export function smooth(p: readonly P2[], times = 2, closed = false): P2[] {
  const n = p.length;
  let q = [...p];
  for (let t = 0; t < times; t++) {
    q = q.map((c, i) => {
      if (!closed && (i === 0 || i === n - 1)) return c;
      const a = q[(i + n - 1) % n];
      const b = q[(i + 1) % n];
      return [(a[0] + 2 * c[0] + b[0]) / 4, (a[1] + 2 * c[1] + b[1]) / 4];
    });
  }
  return q;
}

/** How often a line turns back on itself along x (0) or y (1), not counting a wobble. */
function turnsBack(p: readonly P2[], axis: 0 | 1, b: Bounds): number {
  const slack = Math.max(axis ? b.h : b.w, b.diag * 0.35) * 0.22;
  let n = 0;
  let dir = 0;
  let at = p[0][axis];
  for (const q of p) {
    const d = q[axis] - at;
    if (dir === 0 ? Math.abs(d) > slack : d * dir > 0) {
      if (dir === 0) dir = Math.sign(d);
      at = q[axis];
    } else if (dir !== 0 && Math.abs(d) > slack) {
      n++;
      dir = -dir;
      at = q[axis];
    }
  }
  return n;
}

/** What a stroke on the screen is, in pixels. */
export function classify(raw: readonly P2[]): StrokeKind {
  const b = boundsOf(raw);
  if (raw.length < 3 || b.diag < 8) return "dot";
  const L = lengthOf(raw);
  const p = smooth(resample(raw, 64), 2);
  let turn = 0;
  for (let i = 1; i < p.length - 1; i++) turn += turnBetween(p[i - 1], p[i], p[i + 1]);
  if (Math.abs(turn) > 5) return "ring";
  if (Math.max(turnsBack(p, 0, b), turnsBack(p, 1, b)) >= 3 && L > 2 * b.diag) return "scribble";
  return dist(raw[0], raw[raw.length - 1]) < 0.26 * b.diag && L > 1.9 * b.diag ? "ring" : "line";
}

/** A neat ring round what was circled, n + 1 points; it keeps the lean of the hand-drawn one and starts where it did. */
export function neatRing(raw: readonly P2[], n = 72): P2[] {
  const p = resample(raw, 80);
  const m: P2 = [p.reduce((s, q) => s + q[0], 0) / 80, p.reduce((s, q) => s + q[1], 0) / 80];
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const [x, y] of p) {
    xx += (x - m[0]) ** 2;
    yy += (y - m[1]) ** 2;
    xy += (x - m[0]) * (y - m[1]);
  }
  const lean = 0.5 * Math.atan2(2 * xy, xx - yy);
  const c = Math.cos(lean);
  const s = Math.sin(lean);
  const flat = ([x, y]: P2): P2 => [(x - m[0]) * c + (y - m[1]) * s, -(x - m[0]) * s + (y - m[1]) * c];
  const b = boundsOf(p.map(flat));
  const rx = b.w / 2;
  const ry = b.h / 2;
  const from = flat(raw[0]);
  const a0 = Math.atan2((from[1] - b.cy) / (ry || 1), (from[0] - b.cx) / (rx || 1));
  const way = areaOf(raw) < 0 ? -1 : 1;
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = a0 + (way * 2 * Math.PI * i) / n;
    const u = b.cx + rx * Math.cos(t);
    const v = b.cy + ry * Math.sin(t);
    return [m[0] + u * c - v * s, m[1] + u * s + v * c];
  });
}

/** The point of a line farthest from the straight one between its ends: how far, and which. */
function farthest(p: readonly P2[]): [number, number] {
  const a = p[0];
  const b = p[p.length - 1];
  const L = dist(a, b);
  let most = 0;
  let at = 0;
  p.forEach((q, i) => {
    const d = L < 1e-6 ? dist(q, a) : Math.abs((b[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (b[1] - a[1])) / L;
    if (d > most) {
      most = d;
      at = i;
    }
  });
  return [most, at];
}

/** How straight a line is: its farthest wander from the straight one, as a share of its length. */
export const wander = (p: readonly P2[]) => farthest(p)[0] / (dist(p[0], p[p.length - 1]) || 1e-9);

/** Which points of a line to keep so it is never more than `tol` off (Douglas and Peucker's thinning). */
function thinned(p: readonly P2[], tol: number): number[] {
  if (p.length < 3) return p.map((_, i) => i);
  const [d, at] = farthest(p);
  if (d < tol) return [0, p.length - 1];
  const left = thinned(p.slice(0, at + 1), tol);
  return [...left, ...thinned(p.slice(at), tol).slice(1).map((i) => i + at)];
}

/** A line as few points, never more than `tol` off it. */
export const thin = (p: readonly P2[], tol: number): P2[] => thinned(p, tol).map((i) => p[i]);

/** The circle that fits these points best, and how far the worst of them is off it. */
export function circleOf(p: readonly P2[]): { c: P2; r: number; off: number } | null {
  const n = p.length;
  const mx = p.reduce((s, q) => s + q[0], 0) / n;
  const my = p.reduce((s, q) => s + q[1], 0) / n;
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let e = 0;
  for (const q of p) {
    const u = q[0] - mx;
    const v = q[1] - my;
    const z = u * u + v * v;
    a += u * u;
    b += u * v;
    c += v * v;
    d += u * z;
    e += v * z;
  }
  const k = 2 * (a * c - b * b);
  if (Math.abs(k) < 1e-6) return null;
  const u = (d * c - e * b) / k;
  const v = (e * a - d * b) / k;
  const r = Math.sqrt(u * u + v * v + (a + c) / n);
  return { c: [mx + u, my + v], r, off: Math.max(...p.map((q) => Math.abs(Math.hypot(q[0] - mx - u, q[1] - my - v) - r))) };
}

/** Where two pieces of line cross, or null. */
function crossing(p: P2, q: P2, r: P2, s: P2): P2 | null {
  const d = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0]);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((r[0] - p[0]) * (s[1] - r[1]) - (r[1] - p[1]) * (s[0] - r[0])) / d;
  const u = ((r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? mix(p, q, t) : null;
}

export function tangled(p: readonly P2[]): boolean {
  const n = p.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (crossing(p[i], p[i + 1], p[j], p[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** A loop whose ends overshoot each other, cut back to where they cross. */
function withoutTails(p: P2[]): P2[] {
  const n = p.length;
  const m = Math.floor(n * 0.3);
  for (let i = 0; i < m; i++) {
    for (let j = n - 2; j > n - m && j > i + 2; j--) {
      const x = crossing(p[i], p[i + 1], p[j], p[j + 1]);
      if (x) return [x, ...p.slice(i + 1, j + 1)];
    }
  }
  return p;
}

/** Loose strokes joined where their ends nearly meet, so an outline can be drawn in several goes. */
export function joined(strokes: readonly (readonly P2[])[], gap: number): P2[][] {
  const s = strokes.map((x) => [...x]);
  const next = (): [number, number, P2[]] | null => {
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j < s.length; j++) {
        for (const a of [s[i], [...s[i]].reverse()]) {
          for (const b of [s[j], [...s[j]].reverse()]) if (dist(a[a.length - 1], b[0]) < gap) return [i, j, [...a, ...b]];
        }
      }
    }
    return null;
  };
  for (let hit = next(); hit; hit = next()) {
    s[hit[0]] = hit[2];
    s.splice(hit[1], 1);
  }
  return s;
}

// ---------------------------------------------------------------------------
// A rough outline made neat (mm)

/** One side of a neat outline: straight to the next corner, or an arc there through a point. */
export interface Side {
  from: P2;
  /** a point half way along an arc; absent on a straight side */
  via?: P2;
}
export type Neat = { round: { c: P2; r: number } } | { sides: Side[] };

/** Hand-drawn sizes land on a multiple of 5 mm when they are near one, and on a whole mm otherwise. */
const nice = (v: number) => {
  const five = Math.round(v / 5) * 5;
  return Math.abs(five - v) < 1.7 ? five : Math.round(v);
};
const half = (v: number) => Math.round(v * 2) / 2;

/** Whether a loop bends evenly all the way round, with no corners in it. */
function noCorners(p: readonly P2[]): boolean {
  const q = resample(p, 24, true);
  return q.every((c, i) => Math.abs(turnBetween(q[(i + 23) % 24], c, q[(i + 1) % 24])) < 0.95);
}

interface Piece {
  pts: P2[];
  straight: boolean;
  /** a point on it and its direction, when it is straight */
  p: P2;
  d: P2;
  level?: boolean;
  upright?: boolean;
}

/**
 * A curved run between two corners as straight leads and an arc between them: an arch's legs run into its top with no
 * corner to find them by. A run no arc fits is halved until arcs do.
 */
function runsOf(pts: P2[], diag: number, depth = 0): P2[][] {
  const straight = (q: P2[]) => (q.length < 3 ? 0 : farthest(q)[0]);
  const arc = (q: P2[]) => (q.length < 4 ? 0 : (circleOf(q)?.off ?? straight(q)));
  const n = pts.length;
  const step = Math.max(1, Math.round(n / 24));
  // (a lead has to earn its place: a plain arc is one until legs fit clearly better)
  let best = { off: arc(pts), i: 0, j: n - 1 };
  let cost = best.off;
  for (let i = 0; i < n * 0.7; i += step) {
    for (let j = n - 1; j > Math.max(i + 4, n * 0.3); j -= step) {
      const leads = (i ? 1 : 0) + (j < n - 1 ? 1 : 0);
      if (!leads || (i && dist(pts[0], pts[i]) < 0.1 * diag) || (j < n - 1 && dist(pts[j], pts[n - 1]) < 0.1 * diag)) continue;
      const off = Math.max(straight(pts.slice(0, i + 1)), arc(pts.slice(i, j + 1)), straight(pts.slice(j)));
      if (off + leads * 0.012 * diag < cost) {
        cost = off + leads * 0.012 * diag;
        best = { off, i, j };
      }
    }
  }
  if (best.off > 0.05 * diag && depth < 3 && n > 16) {
    const mid = n >> 1;
    return [...runsOf(pts.slice(0, mid + 1), diag, depth + 1), ...runsOf(pts.slice(mid), diag, depth + 1)];
  }
  return [pts.slice(0, best.i + 1), pts.slice(best.i, best.j + 1), pts.slice(best.j)].filter((q) => q.length > 1);
}

/**
 * A rough loop as what was meant: a circle, or straight sides and arcs between corners, with near-level and
 * near-upright sides made exactly so. Null when nothing sensible comes of it.
 */
export function neaten(raw: readonly P2[]): Neat | null {
  let p = withoutTails(resample(raw, 160));
  const b = boundsOf(p);
  if (b.diag < 1) return null;
  const circle = circleOf(p);
  p = smooth(resample(p, 140, true), 1, true);
  if (areaOf(p) < 0) p.reverse();
  if (circle && circle.off < 0.24 * circle.r && Math.min(b.w, b.h) / Math.max(b.w, b.h) > 0.74 && noCorners(p)) return { round: { c: [nice(circle.c[0]), nice(circle.c[1])], r: Math.max(1, Math.round(circle.r * 4) / 4) } };

  // the loop opened at its sharpest place, thinned, and only the real corners kept
  const n = p.length;
  const reach = 6;
  const sharp = p.map((q, i) => Math.abs(turnBetween(p[(i + n - reach) % n], q, p[(i + reach) % n])));
  const start = sharp.indexOf(Math.max(...sharp));
  const loop = [...p.slice(start), ...p.slice(0, start), p[start]];
  const bend = [...sharp.slice(start), ...sharp.slice(0, start)];
  const sharpNear = (i: number) => Math.max(...[-4, -3, -2, -1, 0, 1, 2, 3, 4].map((k) => bend[(i + k + n) % n]));
  const kept = thinned(loop, 0.036 * b.diag);
  const m = kept.length - 1;
  const corners = kept.slice(0, -1).filter((i, k) => k === 0 || (Math.abs(turnBetween(loop[kept[(k + m - 1) % m]], loop[i], loop[kept[k + 1]])) > 0.5 && sharpNear(i) > 0.62));

  const isStraight = (q: P2[]) => farthest(q)[0] < Math.max(0.034 * b.diag, 0.075 * dist(q[0], q[q.length - 1]));
  const pieces: Piece[] = corners.flatMap((a, k) => {
    const run = loop.slice(a, (corners[k + 1] ?? n) + 1);
    return (isStraight(run) ? [run] : runsOf(run, b.diag)).map((pts): Piece => ({ pts, straight: isStraight(pts), p: pts[0], d: [1, 0] }));
  });
  // a short slanted piece between two long ones is a corner that was drawn round
  const long = (s: Piece) => dist(s.pts[0], s.pts[s.pts.length - 1]);
  for (let i = 0; pieces.length > 3 && i < pieces.length; i++) {
    const s = long(pieces[i]);
    const beside = Math.min(long(pieces[(i + pieces.length - 1) % pieces.length]), long(pieces[(i + 1) % pieces.length]));
    if (s >= 0.13 * b.diag || s >= 0.6 * beside) continue;
    pieces.splice(i--, 1);
  }
  if (pieces.length < 2) return null;

  for (const s of pieces) {
    if (!s.straight) continue;
    const t = Math.atan2(s.pts[s.pts.length - 1][1] - s.pts[0][1], s.pts[s.pts.length - 1][0] - s.pts[0][0]);
    // (its middle, away from the ends the hand rounded off)
    const core = s.pts.slice(Math.floor(s.pts.length * 0.15), Math.ceil(s.pts.length * 0.85));
    const c: P2 = [core.reduce((a, q) => a + q[0], 0) / core.length, core.reduce((a, q) => a + q[1], 0) / core.length];
    if (Math.abs(Math.sin(t)) < 0.27) Object.assign(s, { p: [c[0], nice(c[1])], d: [1, 0], level: true });
    else if (Math.abs(Math.cos(t)) < 0.27) Object.assign(s, { p: [nice(c[0]), c[1]], d: [0, 1], upright: true });
    else Object.assign(s, { p: c, d: [Math.cos(t), Math.sin(t)] });
  }

  // each corner is where its two sides meet, or on the straight one of them
  const at = pieces.map((s, i): P2 => {
    const o = pieces[(i + pieces.length - 1) % pieces.length];
    const q = s.pts[0];
    if (s.straight && o.straight) {
      const d = o.d[0] * s.d[1] - o.d[1] * s.d[0];
      if (Math.abs(d) > 0.2) {
        const t = ((s.p[0] - o.p[0]) * s.d[1] - (s.p[1] - o.p[1]) * s.d[0]) / d;
        const x: P2 = [o.p[0] + o.d[0] * t, o.p[1] + o.d[1] * t];
        if (dist(x, q) < 0.3 * b.diag) return [s.upright || o.upright ? x[0] : half(x[0]), s.level || o.level ? x[1] : half(x[1])];
      }
    }
    const on = s.straight ? s : o.straight ? o : null;
    if (!on) return [half(q[0]), half(q[1])];
    const t = (q[0] - on.p[0]) * on.d[0] + (q[1] - on.p[1]) * on.d[1];
    return [half(on.p[0] + on.d[0] * t), half(on.p[1] + on.d[1] * t)];
  });
  const sides = pieces.map((s, i): Side => {
    if (s.straight) return { from: at[i] };
    const mid = s.pts[s.pts.length >> 1];
    return { from: at[i], via: [half(mid[0]), half(mid[1])] };
  });
  const drawn = outlineOf({ sides });
  return drawn.length > 2 && Math.abs(areaOf(drawn)) > 0.4 * Math.abs(areaOf(p)) && !tangled(drawn) ? { sides: evenSides(sides) } : null;
}

/** What is nearly the same on both sides of an outline becomes exactly so. */
function evenSides(sides: Side[]): Side[] {
  const b = boundsOf(outlineOf({ sides }));
  const all = sides.flatMap((s) => (s.via ? [s.from, s.via] : [s.from]));
  const partner = all.map(([x, y]) => all.findIndex((q) => dist(q, [2 * b.cx - x, y]) < 0.055 * b.diag));
  if (!partner.every((j, i) => j >= 0 && partner[j] === i)) return sides;
  const even = all.map(([x, y], i): P2 => [half(b.cx + (x - all[partner[i]][0]) / 2), half((y + all[partner[i]][1]) / 2)]);
  let k = 0;
  return sides.map((s) => (s.via ? { from: even[k++], via: even[k++] } : { from: even[k++] }));
}

/** An arc from a to c through m, n + 1 points. */
export function arcThrough(a: P2, m: P2, c: P2, n: number): P2[] {
  const D = 2 * (a[0] * (m[1] - c[1]) + m[0] * (c[1] - a[1]) + c[0] * (a[1] - m[1]));
  if (Math.abs(D) < 1e-6) return resample([a, c], n + 1);
  const [A, B, C] = [a, m, c].map((q) => q[0] ** 2 + q[1] ** 2);
  const x = (A * (m[1] - c[1]) + B * (c[1] - a[1]) + C * (a[1] - m[1])) / D;
  const y = (A * (c[0] - m[0]) + B * (a[0] - c[0]) + C * (m[0] - a[0])) / D;
  const r = Math.hypot(a[0] - x, a[1] - y);
  const T = 2 * Math.PI;
  const [a0, a1, a2] = [a, m, c].map((q) => Math.atan2(q[1] - y, q[0] - x));
  const on = (v: number) => (v + 2 * T) % T;
  const sweep = on(a1 - a0) < on(a2 - a0) ? on(a2 - a0) : -on(a0 - a2);
  return Array.from({ length: n + 1 }, (_, i) => [x + r * Math.cos(a0 + (sweep * i) / n), y + r * Math.sin(a0 + (sweep * i) / n)]);
}

/** A neat shape as a loop of points, for drawing it and measuring it. */
export function outlineOf(shape: Neat): P2[] {
  if ("round" in shape) {
    const { c, r } = shape.round;
    return Array.from({ length: 96 }, (_, i) => [c[0] + r * Math.cos((i / 48) * Math.PI), c[1] + r * Math.sin((i / 48) * Math.PI)]);
  }
  const { sides } = shape;
  return sides.flatMap((s, i) => (s.via ? arcThrough(s.from, s.via, sides[(i + 1) % sides.length].from, 24).slice(0, -1) : [s.from]));
}
