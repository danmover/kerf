// The sketch fillet and chamfer tools (ui/sketch/SketchOverlay.tsx does the pointer and keys): the corners where two
// lines of the sketch meet, the round or cut a radius or distance gives one, and the statement that makes it.
// Nothing here draws, so it is tested without a screen.

import type { V2 } from "../../kernel/recipe";
import type { EvalSketch } from "../../sketch/types";

export type CornerKind = "fillet" | "chamfer";

export interface Corner {
  /** the point the lines meet at, as the sketch names it */
  pt: string;
  at: V2;
  lines: [string, string];
  /** unit directions from the corner along each line, and each line's length */
  u: [V2, V2];
  len: [number, number];
  /** the angle between the lines, in radians (between 0 and π) */
  theta: number;
  /** the fillet or chamfer statement already on it */
  by?: number;
}

const near = (a: V2, b: V2, tol = 1e-6) => Math.hypot(a[0] - b[0], a[1] - b[1]) < tol;
const unit = (v: V2): V2 => {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
};

/** The corners two of the sketch's own lines make: each point where exactly two of them end, not in line. */
export function cornersOf(sk: EvalSketch, P: Record<string, V2>): Corner[] {
  const lines = sk.curves.filter((c) => c.kind === "line" && !c.construction && !c.external);
  const out: Corner[] = [];
  for (const p of sk.points) {
    const at = P[p.id];
    if (!at || p.external || p.id === "origin" || out.some((k) => near(k.at, at))) continue;
    const meet = lines.filter((l) => l.pts.some((q) => P[q] && near(P[q], at)));
    if (meet.length !== 2) continue;
    // each line from the corner to its other end
    const far = meet.map((l) => {
      const [a, b] = [P[l.pts[0]], P[l.pts[1]]];
      return near(a, at) ? b : a;
    });
    const d = far.map((f): V2 => [f[0] - at[0], f[1] - at[1]]);
    const len = d.map((v) => Math.hypot(v[0], v[1])) as [number, number];
    if (len[0] < 1e-9 || len[1] < 1e-9) continue;
    const u = d.map(unit) as [V2, V2];
    const theta = Math.acos(Math.max(-1, Math.min(1, u[0][0] * u[1][0] + u[0][1] * u[1][1])));
    if (theta < 1e-3 || theta > Math.PI - 1e-3) continue;
    const ids: [string, string] = [meet[0].id, meet[1].id];
    // a statement naming the two lines, or a point at this corner
    const by = sk.constraints.find(
      (c) =>
        (c.kind === "fillet" || c.kind === "chamfer") &&
        ((c.ids.length === 2 && c.ids.includes(ids[0]) && c.ids.includes(ids[1])) || c.ids.some((id) => P[id] && near(P[id], at))),
    )?.index;
    out.push({ pt: p.id, at, lines: ids, u, len, theta, ...(by !== undefined ? { by } : {}) });
  }
  return out;
}

/**
 * A first radius (or distance) for a corner: a fifth of its shorter line (a seventh for a chamfer), on a round
 * number.
 */
export function cornerDefault(c: Corner, kind: CornerKind): number {
  const L = Math.min(...c.len) * (kind === "fillet" ? 0.2 : 0.15);
  const steps = [0.5, 1, 2, 3, 5, 8, 10, 15, 20, 25, 50];
  return steps.reduce((best, s) => (Math.abs(s - L) < Math.abs(best - L) ? s : best), steps[0]);
}

/**
 * The corner rounded to radius `v` (or cut `v` back along each line): where it leaves each line, the curve between
 * (an arc's points, or the straight cut), and whether the lines are long enough for it.
 */
export function cornerShape(c: Corner, kind: CornerKind, v: number): { t1: V2; t2: V2; pts: V2[]; fits: boolean; back: number } {
  const half = c.theta / 2;
  const back = kind === "fillet" ? v / Math.tan(half) : v;
  const t1: V2 = [c.at[0] + c.u[0][0] * back, c.at[1] + c.u[0][1] * back];
  const t2: V2 = [c.at[0] + c.u[1][0] * back, c.at[1] + c.u[1][1] * back];
  const fits = v > 0 && back < Math.min(...c.len) - 1e-6;
  if (kind === "chamfer") return { t1, t2, pts: [t1, t2], fits, back };
  const bis = unit([c.u[0][0] + c.u[1][0], c.u[0][1] + c.u[1][1]]);
  const dc = v / Math.sin(half);
  const ctr: V2 = [c.at[0] + bis[0] * dc, c.at[1] + bis[1] * dc];
  const a0 = Math.atan2(t1[1] - ctr[1], t1[0] - ctr[0]);
  let sweep = Math.atan2(t2[1] - ctr[1], t2[0] - ctr[0]) - a0;
  // the short way round: a fillet turns through π − θ
  while (sweep > Math.PI) sweep -= 2 * Math.PI;
  while (sweep < -Math.PI) sweep += 2 * Math.PI;
  const n = Math.max(4, Math.ceil((Math.abs(sweep) * 180) / Math.PI / 6));
  const pts: V2[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + (sweep * i) / n;
    pts.push([ctr[0] + v * Math.cos(a), ctr[1] + v * Math.sin(a)]);
  }
  return { t1, t2, pts, fits, back };
}

/** The radius (or distance) a corner gets with the pointer at `p`: the round starts as far back along the lines. */
export function cornerFromPointer(c: Corner, kind: CornerKind, p: V2): number {
  const back = Math.hypot(p[0] - c.at[0], p[1] - c.at[1]);
  return kind === "fillet" ? back * Math.tan(c.theta / 2) : back;
}

/** The statement that rounds (or cuts) these corners, all with the one value. */
export const cornerStatement = (kind: CornerKind, pts: string[], value: string) => `${kind} ${pts.join(", ")} = ${value}`;
