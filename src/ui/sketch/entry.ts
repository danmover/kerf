// The box beside the pointer while drawing: a line's length and angle, a rectangle's width and height, a circle's
// diameter, a corner's radius or chamfer. Digits go into the field that has the keys and Tab moves on to the next. A
// field with a value holds it while the pointer gives the rest, and Enter (or a click) puts the shape down. A line
// drawn close to the direction of another line, or square to it, lines up with it exactly. Nothing here draws, so it
// is tested without a screen.

import type { V2 } from "../../kernel/recipe";

export type EntryField = "len" | "ang" | "w" | "h" | "d" | "r" | "dist";
export type EntryKind = "line" | "rect" | "crect" | "circle" | "ellipse" | "fillet" | "chamfer";

export interface Entry {
  kind: EntryKind;
  /** what is typed in each field, as typed */
  values: Partial<Record<EntryField, string>>;
  /** the field that takes the keys, as an index into the kind's fields */
  at: number;
}

export const ENTRY_FIELDS: Record<EntryKind, readonly EntryField[]> = {
  line: ["len", "ang"],
  rect: ["w", "h"],
  crect: ["w", "h"],
  circle: ["d"],
  ellipse: ["w", "h"],
  fillet: ["r"],
  chamfer: ["dist"],
};
export const FIELD_LABEL: Record<EntryField, string> = { len: "Length", ang: "Angle", w: "Width", h: "Height", d: "Diameter", r: "Radius", dist: "Distance" };
export const FIELD_UNIT: Record<EntryField, string> = { len: "mm", ang: "°", w: "mm", h: "mm", d: "mm", r: "mm", dist: "mm" };

export const isEntryKind = (t: string | undefined): t is EntryKind => !!t && t in ENTRY_FIELDS;
export const newEntry = (kind: EntryKind): Entry => ({ kind, values: {}, at: 0 });

/** The box after a key, or null when the key is not one it takes (the key then does what it does elsewhere). */
export function entryKey(e: Entry, key: string, shift = false): Entry | null {
  const fields = ENTRY_FIELDS[e.kind];
  const f = fields[e.at];
  const cur = e.values[f] ?? "";
  const put = (v: string) => {
    const values = { ...e.values };
    if (v) values[f] = v;
    else delete values[f];
    return { ...e, values };
  };
  if (key === "Tab") return fields.length > 1 ? { ...e, at: (e.at + (shift ? fields.length - 1 : 1)) % fields.length } : null;
  // the older way to give both sizes at once: 40,25 or 40x25
  if ((key === "," || key === "x") && cur && e.at < fields.length - 1) return { ...e, at: e.at + 1 };
  if (key === "Backspace") {
    if (cur) return put(cur.slice(0, -1));
    return e.at > 0 ? { ...e, at: e.at - 1 } : null;
  }
  if (/^[0-9]$/.test(key)) return put(cur + key);
  if (key === "." && !cur.includes(".")) return put(cur + key);
  // only an angle goes below zero (clockwise from the x axis)
  if (key === "-" && f === "ang" && !cur) return put("-");
  return null;
}

/** A field's number, or undefined while nothing usable is in it (sizes must be above zero). */
export function entryNum(e: Entry | null | undefined, f: EntryField): number | undefined {
  const t = e?.values[f];
  if (!t || t === "-" || t === "." || t === "-.") return undefined;
  const v = Number(t);
  if (!Number.isFinite(v)) return undefined;
  return f === "ang" || v > 0 ? v : undefined;
}

export const entryTyped = (e: Entry | null | undefined) => !!e && ENTRY_FIELDS[e.kind].some((f) => entryNum(e, f) !== undefined);

/** Degrees in (-180, 180], as the sketch's angle constraint reads them. */
export function normAngle(deg: number): number {
  let a = deg % 360;
  if (a <= -180) a += 360;
  if (a > 180) a -= 360;
  return Math.abs(a) < 1e-9 ? 0 : a;
}

/**
 * Where a line drawn from `a` towards the pointer ends: a typed length and angle hold, the pointer gives the rest.
 */
export function lineTarget(a: V2, toward: V2, e: Entry | null | undefined): { end: V2; len: number; ang: number } {
  const L = entryNum(e, "len");
  const A = entryNum(e, "ang");
  const d: V2 = [toward[0] - a[0], toward[1] - a[1]];
  let dir: V2;
  let l: number;
  if (A !== undefined) {
    const t = (A * Math.PI) / 180;
    dir = [Math.cos(t), Math.sin(t)];
    // along the typed angle as far as the pointer reaches along it
    l = L ?? Math.max(0, d[0] * dir[0] + d[1] * dir[1]);
  } else {
    const n = Math.hypot(d[0], d[1]);
    dir = n > 1e-12 ? [d[0] / n, d[1] / n] : [1, 0];
    l = L ?? n;
  }
  return { end: [a[0] + dir[0] * l, a[1] + dir[1] * l], len: l, ang: normAngle((Math.atan2(dir[1], dir[0]) * 180) / Math.PI) };
}

/** The statement a typed angle gives a new line: level or upright when it is, else its angle from the x axis. */
export function angleStatement(name: string, deg: number, fmt: (n: number) => string = String): string {
  const a = normAngle(deg);
  if (a === 0 || Math.abs(Math.abs(a) - 180) < 1e-9) return `horizontal ${name}`;
  if (Math.abs(Math.abs(a) - 90) < 1e-9) return `vertical ${name}`;
  return `angle x_axis, ${name} = ${fmt(a)}`;
}

/**
 * A rectangle's far corner from its first corner `a` (or its centre, `centred`): typed sizes hold, the pointer the
 * rest.
 */
export function rectTarget(a: V2, toward: V2, e: Entry | null | undefined, centred = false): { corner: V2; w: number; h: number } {
  const W = entryNum(e, "w");
  const H = entryNum(e, "h");
  const k = centred ? 2 : 1;
  const sx = Math.sign(toward[0] - a[0]) || 1;
  const sy = Math.sign(toward[1] - a[1]) || 1;
  const x = W !== undefined ? a[0] + (sx * W) / k : toward[0];
  const y = H !== undefined ? a[1] + (sy * H) / k : toward[1];
  return { corner: [x, y], w: Math.abs(x - a[0]) * k, h: Math.abs(y - a[1]) * k };
}

export interface LineRef {
  id: string;
  a: V2;
  b: V2;
}

/**
 * A line from `a` towards `end` that nearly runs with another line, or square to it (within `tolDeg`): the line it
 * lines up with, how, and the exact way it then runs. Level and upright lines are left to horizontal and vertical.
 */
export function lineUp(a: V2, end: V2, lines: readonly LineRef[], tolDeg = 2.5): { id: string; rel: "parallel" | "perpendicular"; dir: V2 } | null {
  const d: V2 = [end[0] - a[0], end[1] - a[1]];
  const n = Math.hypot(d[0], d[1]);
  if (n < 1e-9) return null;
  const u: V2 = [d[0] / n, d[1] / n];
  let best: { off: number; id: string; rel: "parallel" | "perpendicular"; dir: V2 } | null = null;
  for (const l of lines) {
    const v: V2 = [l.b[0] - l.a[0], l.b[1] - l.a[1]];
    const m = Math.hypot(v[0], v[1]);
    if (m < 1e-9) continue;
    const w: V2 = [v[0] / m, v[1] / m];
    // a level or upright line: horizontal and vertical say the same, more simply
    if (Math.abs(w[0]) < 1e-6 || Math.abs(w[1]) < 1e-6) continue;
    const ang = (Math.atan2(u[0] * w[1] - u[1] * w[0], u[0] * w[0] + u[1] * w[1]) * 180) / Math.PI;
    const par = Math.min(Math.abs(ang), 180 - Math.abs(ang));
    const per = Math.abs(90 - Math.abs(ang));
    if (par < tolDeg && (!best || par < best.off)) {
      const s = u[0] * w[0] + u[1] * w[1] >= 0 ? 1 : -1;
      best = { off: par, id: l.id, rel: "parallel", dir: [w[0] * s, w[1] * s] };
    }
    if (per < tolDeg && (!best || per < best.off)) {
      const q: V2 = [-w[1], w[0]];
      const s = u[0] * q[0] + u[1] * q[1] >= 0 ? 1 : -1;
      best = { off: per, id: l.id, rel: "perpendicular", dir: [q[0] * s, q[1] * s] };
    }
  }
  return best && { id: best.id, rel: best.rel, dir: best.dir };
}

/** A line from `a`, the end of an arc, that nearly runs on along the arc (either way): the arc and the exact way. */
export function tangentUp(a: V2, end: V2, arcs: readonly { id: string; c: V2 }[], tolDeg = 2.5): { id: string; dir: V2 } | null {
  const d: V2 = [end[0] - a[0], end[1] - a[1]];
  const n = Math.hypot(d[0], d[1]);
  if (n < 1e-9) return null;
  const u: V2 = [d[0] / n, d[1] / n];
  let best: { off: number; id: string; dir: V2 } | null = null;
  for (const arc of arcs) {
    const r: V2 = [a[0] - arc.c[0], a[1] - arc.c[1]];
    const m = Math.hypot(r[0], r[1]);
    if (m < 1e-9) continue;
    const t: V2 = [-r[1] / m, r[0] / m];
    const dot = u[0] * t[0] + u[1] * t[1];
    const off = (Math.acos(Math.min(1, Math.abs(dot))) * 180) / Math.PI;
    if (off < tolDeg && (!best || off < best.off)) best = { off, id: arc.id, dir: dot >= 0 ? t : [-t[0], -t[1]] };
  }
  return best && { id: best.id, dir: best.dir };
}

/** The point along the way `dir` from `a` that is level with `toward` (never behind `a`). */
export function alongRay(a: V2, dir: V2, toward: V2): V2 {
  const t = Math.max(0, (toward[0] - a[0]) * dir[0] + (toward[1] - a[1]) * dir[1]);
  return [a[0] + dir[0] * t, a[1] + dir[1] * t];
}
