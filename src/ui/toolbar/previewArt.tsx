// Little films of what each tool on the bar does, two seconds round, for its hover card: a fillet's edge rounding, a
// pattern's copies fanning out. The solids are a tiny isometric model drawn in SVG (no WebGL, so a card costs
// nothing), lit from the top left, what the tool makes in the accent colour and what it takes away in red; the
// sketch tools draw flat, on a grid, as a sketch does.

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { reduceMotionNow } from "../../app/motion";
import { textOutlines } from "../../sketch/text";

type V = [number, number, number];

interface Colors {
  part: string;
  accent: string;
  cut: string;
  ok: string;
  warn: string;
  line: string;
  faint: string;
  bg: string;
  cyan: string;
}

/** A face of a solid (shaded by its normal and hidden when it faces away), or a flat shape on the model. */
interface Face {
  k: "face";
  pts: V[];
  fill: string;
  alpha?: number;
  /** drawn as it is: not shaded, never hidden (a plane, a mark on a face) */
  flat?: boolean;
  stroke?: string;
  dash?: boolean;
  /** drawn inside this outline only (a hole's wall inside its rim) */
  clip?: V[];
  /** nudges where it sorts: + draws it later */
  bias?: number;
}
/** A line through the model (a cable, a dimension, an arrow's shaft), or a 2D path in the card's own frame. */
interface Line {
  k: "line";
  pts: V[];
  color: string;
  width?: number;
  dash?: string;
  alpha?: number;
  bias?: number;
  /** how much of it is drawn, 0 to 1, from its start */
  part?: number;
}
interface Path2 {
  k: "path";
  d: string;
  stroke?: string;
  fill?: string;
  width?: number;
  dash?: string;
  alpha?: number;
  part?: number;
}
interface Label {
  k: "text";
  at: V;
  text: string;
  color: string;
  alpha?: number;
}
type Prim = Face | Line | Path2 | Label;
type Scene = (t: number, c: Colors) => Prim[];

// ---------- the model: isometric, lit from the top left ----------

const COS = Math.cos(Math.PI / 6);
const VIEW: V = [1, 1, 1];
const LIGHT = norm([0.25, 0.6, 1]);
const W = 168;
const H = 104;

function norm(v: V): V {
  const l = Math.hypot(...v) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** A point of the model on the card (the model's origin a little below the card's middle). */
function proj(p: V, k = 1.25): [number, number] {
  return [W / 2 + (p[0] - p[1]) * COS * k, H / 2 + 8 + ((p[0] + p[1]) * 0.5 - p[2]) * k];
}
const ptsOf = (pts: V[]) => pts.map((p) => proj(p).map((v) => v.toFixed(1)).join(",")).join(" ");

function normalOf(pts: V[]): V {
  // Newell's method: right for any flat polygon, however its first corners lie
  const n: V = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return norm(n);
}

function rgbOf(c: string): [number, number, number] {
  const s = c.trim();
  if (s.startsWith("#")) {
    const h = s.length === 4 ? s.slice(1).replace(/./g, (x) => x + x) : s.slice(1, 7);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const m = /rgba?\(([^)]+)\)/.exec(s);
  if (m) {
    const [r, g, b] = m[1].split(/[\s,/]+/).map(Number);
    return [r, g, b];
  }
  return [140, 150, 170];
}
function shade(c: string, k: number): string {
  const [r, g, b] = rgbOf(c);
  const f = (v: number) => Math.round(Math.max(0, Math.min(255, v * k)));
  return `rgb(${f(r)},${f(g)},${f(b)})`;
}

/** A solid swept from a flat outline along `up`: its outline at each end and a side for each edge. */
function prism(base: V[], up: V, fill: string, alpha = 1): Face[] {
  const top = base.map((p) => [p[0] + up[0], p[1] + up[1], p[2] + up[2]] as V);
  const out: Face[] = [
    { k: "face", pts: [...base].reverse(), fill, alpha },
    { k: "face", pts: top, fill, alpha },
  ];
  // an outline wound the other way round its normal would turn its ends inside out
  if (dot(normalOf(top), up) < 0) {
    out[0].pts = base;
    out[1].pts = [...top].reverse();
  }
  const turn = dot(normalOf(base), up) >= 0;
  for (let i = 0; i < base.length; i++) {
    const a = base[i];
    const b = base[(i + 1) % base.length];
    const quad: V[] = turn ? [a, b, top[(i + 1) % base.length], top[i]] : [b, a, top[i], top[(i + 1) % base.length]];
    out.push({ k: "face", pts: quad, fill, alpha });
  }
  return out;
}
const rect = (x: number, y: number, z: number, w: number, d: number): V[] => [
  [x, y, z],
  [x + w, y, z],
  [x + w, y + d, z],
  [x, y + d, z],
];
function box(x: number, y: number, z: number, w: number, d: number, h: number, fill: string, alpha = 1): Face[] {
  return h <= 0.01 ? [] : prism(rect(x, y, z, w, d), [0, 0, h], fill, alpha);
}
function ring(cx: number, cy: number, z: number, r: number, n = 28, a0 = 0): V[] {
  return Array.from({ length: n }, (_, i) => {
    const a = a0 + (i / n) * Math.PI * 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a), z] as V;
  });
}
function cyl(cx: number, cy: number, z: number, r: number, h: number, fill: string, alpha = 1): Face[] {
  return h <= 0.01 || r <= 0.01 ? [] : prism(ring(cx, cy, z, r), [0, 0, h], fill, alpha);
}
/** A block whose outline across x (y, z pairs) runs from x0 for len: for rounded or cut edges along x. */
function alongX(outline: [number, number][], x0: number, len: number, fill: string, alpha = 1): Face[] {
  return prism(
    outline.map(([y, z]) => [x0, y, z] as V),
    [len, 0, 0],
    fill,
    alpha,
  );
}
/** A block turned about z round its own middle. */
function turned(cx: number, cy: number, z: number, w: number, d: number, h: number, a: number, fill: string, alpha = 1): Face[] {
  const c = Math.cos(a);
  const s = Math.sin(a);
  const base = (
    [
      [-w / 2, -d / 2],
      [w / 2, -d / 2],
      [w / 2, d / 2],
      [-w / 2, d / 2],
    ] as const
  ).map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c, z] as V);
  return prism(base, [0, 0, h], fill, alpha);
}
/** A hole down from a top face: its rim, the far wall inside it and its floor (or nothing, right through). */
function hole(cx: number, cy: number, top: number, r: number, depth: number, c: Colors): Face[] {
  if (r <= 0.05) return [];
  const rim = ring(cx, cy, top + 0.01, r);
  const floor = ring(cx, cy, top - depth, r);
  return [
    { k: "face", pts: rim, fill: shade(c.part, 0.55), flat: true, bias: 0.5 },
    { k: "face", pts: floor, fill: shade(c.part, 0.32), flat: true, clip: rim, bias: 0.6 },
  ];
}
const flat = (pts: V[], fill: string, alpha = 1, more: Partial<Face> = {}): Face => ({ k: "face", pts, fill, alpha, flat: true, ...more });
const line = (pts: V[], color: string, more: Partial<Line> = {}): Line => ({ k: "line", pts, color, ...more });
const label = (at: V, text: string, color: string, alpha = 1): Label => ({ k: "text", at, text, color, alpha });
/** An arrow along a line in the model, its head at the end. */
function arrow(a: V, b: V, color: string, alpha = 1): Prim[] {
  const d = sub(b, a);
  const l = Math.hypot(...d) || 1;
  const u: V = [d[0] / l, d[1] / l, d[2] / l];
  const side = norm(cross(u, Math.abs(u[2]) > 0.9 ? [1, -1, 0] : [0, 0, 1]));
  const hl = Math.min(4, l * 0.4);
  const back: V = [b[0] - u[0] * hl, b[1] - u[1] * hl, b[2] - u[2] * hl];
  const w = hl * 0.55;
  return [
    line([a, back], color, { width: 1.6, alpha, bias: 50 }),
    { k: "face", pts: [b, [back[0] + side[0] * w, back[1] + side[1] * w, back[2] + side[2] * w], [back[0] - side[0] * w, back[1] - side[1] * w, back[2] - side[2] * w]], fill: color, alpha, flat: true, bias: 50 },
  ];
}

// ---------- timing ----------

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => v * v * (3 - 2 * v);
/** 0 to 1 between a and b of the loop, eased. */
const ph = (t: number, a: number, b: number) => ease(clamp01((t - a) / (b - a)));
/** The tool's change: made between 0.12 and 0.55, held, then back before the loop starts again. */
const act = (t: number) => ph(t, 0.12, 0.55) * (1 - ph(t, 0.84, 0.98));
const lerp = (a: number, b: number, v: number) => a + (b - a) * v;

// ---------- the scenes ----------

const plate = (c: Colors, alpha = 1) => box(-30, -20, 0, 60, 40, 6, c.part, alpha);

/** A block with its front-right top edge (along x) rounded (r) or cut (cut true). */
function edgeBlock(r: number, cut: boolean, c: Colors, fill = c.part): Prim[] {
  const d = 30;
  const h = 18;
  const out: [number, number][] = [
    [-15, 0],
    [-15 + d, 0],
  ];
  if (r < 0.2) out.push([-15 + d, h]);
  else if (cut) out.push([-15 + d, h - r], [-15 + d - r, h]);
  else for (let i = 0; i <= 8; i++) out.push([-15 + d - r + r * Math.cos((i / 8) * (Math.PI / 2)), h - r + r * Math.sin((i / 8) * (Math.PI / 2))]);
  out.push([-15, h]);
  return [...alongX(out, -25, 50, fill)];
}

/** A box with an open top hollowed to a wall t (no hollow at depth 0). */
function shellBox(t: number, depth: number, c: Colors): Prim[] {
  const [x, y, w, d, h] = [-22, -16, 44, 32, 20];
  if (depth < 0.2) return box(x, y, 0, w, d, h, c.part);
  const sides = box(x, y, 0, w, d, h, c.part).slice(2);
  const outer = rect(x, y, h, w, d);
  const inner = rect(x + t, y + t, h, w - 2 * t, d - 2 * t);
  const fz = h - depth;
  const opening = rect(x + t, y + t, h + 0.01, w - 2 * t, d - 2 * t);
  return [
    ...sides,
    // the rim: the top with the opening cut through it (drawn as the top, then the opening over it)
    { k: "face", pts: outer, fill: c.part, bias: 0.1 },
    flat(opening, shade(c.accent, 0.45), 1, { bias: 0.2 }),
    // inside: the far walls and the floor, seen through the opening
    { k: "face", pts: [inner[0], inner[3], [x + t, y + d - t, fz], [x + t, y + t, fz]], fill: c.accent, flat: true, clip: opening, bias: 0.3, alpha: 1 },
    { k: "face", pts: [inner[0], [x + t, y + t, fz], [x + w - t, y + t, fz], inner[1]], fill: shade(c.accent, 0.8), flat: true, clip: opening, bias: 0.3 },
    flat(rect(x + t, y + t, fz, w - 2 * t, d - 2 * t), shade(c.accent, 0.62), 1, { clip: opening, bias: 0.35 }),
  ];
}

const SCENES: Record<string, Scene> = {
  box: (t, c) => [...plate(c), ...box(-8, -6, 6, 20, 16, 16 * act(t), c.accent)],
  cylinder: (t, c) => [...plate(c), ...cyl(0, 0, 6, 9, 18 * act(t), c.accent)],
  hole: (t, c) => [...plate(c), ...hole(0, 0, 6, 1 + 7 * act(t), 6, c)],
  fillet: (t, c) => edgeBlock(9 * act(t), false, c),
  chamfer: (t, c) => edgeBlock(8 * act(t), true, c),
  shell: (t, c) => shellBox(3, 17 * act(t), c),
  move: (t, c) => {
    const v = act(t);
    return [...plate(c, 0.35), ...box(-24, -8, 6, 14, 14, 12, c.part, 0.25 * v), ...box(-24 + 34 * v, -8, 6, 14, 14, 12, c.part), ...(v > 0.05 ? arrow([-10, 7, 12], [-10 + 34 * v, 7, 12], c.accent, Math.min(1, v * 3)) : [])];
  },
  rotate: (t, c) => [...plate(c, 0.35), ...turned(0, 0, 6, 34, 12, 12, (Math.PI / 2) * act(t), c.part)],
  copy: (t, c) => {
    const v = act(t);
    return [...plate(c, 0.35), ...box(-24, -8, 6, 14, 14, 12, c.part), ...(v > 0.02 ? box(-24 + 34 * v, -8, 6, 14, 14, 12, c.accent, Math.min(1, v * 2)) : [])];
  },
  pattern: (t, c) => {
    const out: Prim[] = [...box(-34, -10, 0, 68, 20, 3, c.part, 0.35), ...cyl(-24, 0, 3, 5, 12, c.part)];
    for (let i = 1; i <= 3; i++) {
      const v = ph(t, 0.1 + i * 0.1, 0.25 + i * 0.1) * (1 - ph(t, 0.84, 0.98));
      if (v > 0.02) out.push(...cyl(-24 + 16 * i * v, 0, 3, 5, 12, c.accent, Math.min(1, v * 1.5)));
    }
    return out;
  },
  mirror: (t, c) => {
    const v = act(t);
    const L = (sx: number, fill: string, a = 1) =>
      prism(
        (
          [
            [0, 0],
            [22, 0],
            [22, 8],
            [8, 8],
            [8, 20],
            [0, 20],
          ] as const
        ).map(([x, y]) => [sx * (x + 3), y - 10, 0] as V),
        [0, 0, 10],
        fill,
        a,
      );
    return [flat(rect(-0.2, -16, 0, 0.4, 32), c.accent, 0.5), line([[0, -16, 0], [0, 16, 0], [0, 16, 14], [0, -16, 14], [0, -16, 0]], c.accent, { dash: "2 2", alpha: 0.8, bias: 60 }), ...L(1, c.part), ...(v > 0.02 ? L(-1, c.accent, v) : [])];
  },
  subtract: (t, c) => {
    const v = act(t);
    return [...plate(c), ...hole(6, 0, 6, 7, 6, c), ...(v < 0.98 ? cyl(6, 0, -4, 7, 18, c.cut, 1 - v) : [])];
  },
  delete: (t, c) => {
    const v = act(t);
    return [...plate(c, 0.35), ...(v < 0.98 ? box(-9, -7, 6, 18, 14, 14, v > 0.05 ? c.cut : c.part, 1 - v) : [])];
  },
  handles: (t, c) => {
    const v = ph(t, 0.1, 0.35) * (1 - ph(t, 0.86, 0.98));
    const m = ph(t, 0.4, 0.7) * (1 - ph(t, 0.86, 0.98)) * 14;
    return [...plate(c, 0.35), ...box(-8 + m, -7, 6, 16, 14, 12, c.part), ...arrow([8 + m, 0, 12], [24 + m, 0, 12], "#ff5f6d", v), ...arrow([0 + m, 7, 12], [0 + m, 22, 12], "#4fd18b", v), ...arrow([0 + m, 0, 18], [0 + m, 0, 32], "#6d8bff", v)];
  },
  fixup: (t, c) => {
    const v = act(t);
    return [...plate(c), ...box(-14 + 6 * (1 - v), -8 - 5 * (1 - v), 6 + 3 * (1 - v), 16, 16, 12, v > 0.9 ? c.accent : c.part), ...box(4, -8, 6, 12, 16, 8 * v + 4, c.part)];
  },
  buildable: (t, c) => {
    const out: Prim[] = [...plate(c), ...box(-14, -10, 6, 28, 20, 10, c.part)];
    [[-10, -6], [10, -6], [-10, 6], [10, 6]].forEach(([x, y], i) => {
      const v = ph(t, 0.15 + i * 0.1, 0.3 + i * 0.1) * (1 - ph(t, 0.86, 0.98));
      if (v > 0.02) out.push(...cyl(x, y, 16, 2.2, 1.6 * v + 0.2, c.accent, v));
    });
    return out;
  },
  "sketch.new": (t, c) => {
    const v = ph(t, 0.1, 0.35) * (1 - ph(t, 0.86, 0.98));
    const d = ph(t, 0.35, 0.75) * (1 - ph(t, 0.86, 0.98));
    return [...plate(c), flat(rect(-26, -16, 6.02, 52, 32), c.accent, 0.18 * v, { stroke: c.accent, bias: 1 }), line([[-12, -8, 6.1], [12, -8, 6.1], [12, 8, 6.1], [-12, 8, 6.1], [-12, -8, 6.1]], c.line, { width: 1.4, part: d, bias: 2 })];
  },
  "sk.extrude": (t, c) => {
    const v = act(t);
    return [line([[-14, -10, 0], [14, -10, 0], [14, 10, 0], [-14, 10, 0], [-14, -10, 0]], c.line, { width: 1.4 }), ...box(-14, -10, 0, 28, 20, 18 * v, c.accent)];
  },
  "sketch.finish": (t, c) => {
    const v = act(t);
    return [...box(-14, -10, 0, 28, 20, 14, c.part), line([[-8, 0, 20], [-2, 6, 20], [10, -8, 20]], c.ok, { width: 2.4, part: v, bias: 99 })];
  },
  mate: (t, c) => {
    const v = ph(t, 0.12, 0.5);
    const back = ph(t, 0.84, 0.98);
    const z = 6 + 18 * (1 - v) + 18 * back + (v > 0.95 && back < 0.01 ? Math.sin((t - 0.5) * 60) * 0.6 * (1 - ph(t, 0.5, 0.7)) : 0);
    return [...plate(c), ...box(-9, -7, z, 18, 14, 10, c.accent), ...(v > 0.9 && back < 0.5 ? [flat(rect(-9, -7, 6.02, 18, 14), c.accent, 0.4 * (1 - back * 2))] : [])];
  },
  fitting: (t, c) => {
    const v = act(t);
    return [...box(-26, -12, 0, 52, 24, 8, c.part), ...box(-26 + 52 * (1 - v) - 0.01, -6, 8, 14, 12, 8, c.accent), ...(v > 0.9 ? cyl(-19, 0, 16, 2, 2 * ph(t, 0.55, 0.7) + 0.1, c.line) : [])];
  },
  groups: (t, c) => {
    const k = Math.floor(t * 3) % 3;
    const cols = [c.accent, c.cyan, c.warn];
    return [...box(-28, -10, 0, 16, 20, 12, k === 0 ? cols[0] : c.part), ...box(-8, -10, 0, 16, 20, 18, k === 1 ? cols[1] : c.part), ...box(12, -10, 0, 16, 20, 9, k === 2 ? cols[2] : c.part)];
  },
  explode: (t, c) => {
    const v = act(t) * 9;
    return [...box(-15, -12, 0, 30, 24, 6, c.part), ...box(-11, -9, 6 + v, 22, 18, 6, c.accent), ...box(-7, -6, 12 + 2 * v, 14, 12, 6, c.part)];
  },
  assembly: (t, c) => {
    const v = (1 - act(t)) * 9;
    return [...box(-15, -12, 0, 30, 24, 6, c.part), ...box(-11, -9, 6 + v, 22, 18, 6, c.accent), ...box(-7, -6, 12 + 2 * v, 14, 12, 6, c.part)];
  },
  play: (t, c) => [...cyl(0, 0, 0, 16, 6, c.part), ...turned(0, 0, 6, 28, 5, 3, t * Math.PI * 2, c.accent), ...cyl(0, 0, 6, 3, 5, c.line)],
  letgo: (t, c) => {
    const f = ph(t, 0.05, 0.45);
    const bounce = Math.abs(Math.sin(ph(t, 0.45, 0.7) * Math.PI)) * 5 * (1 - ph(t, 0.45, 0.7));
    const z = t < 0.45 ? 26 * (1 - f * f) : bounce;
    return [flat(rect(-30, -22, 0, 60, 44), c.part, 0.25), ...box(-8, -7, z, 16, 14, 12, c.accent)];
  },
  wiring: (t, c) => {
    const v = act(t);
    const pts: V[] = Array.from({ length: 21 }, (_, i) => {
      const s = i / 20;
      return [lerp(-18, 18, s), lerp(-6, 6, s) + Math.sin(s * Math.PI) * 10, 10 + Math.sin(s * Math.PI) * 10] as V;
    });
    return [...plate(c, 0.35), ...box(-26, -12, 6, 12, 12, 8, c.part), ...box(14, 0, 6, 12, 12, 8, c.part), line(pts, c.warn, { width: 2.2, part: v, bias: 40 })];
  },
  electronics: (t, c) => {
    const out: Prim[] = [...box(-26, -16, 0, 52, 32, 2, "#2f8f5b")];
    [[-18, -10, 12, 10], [0, -10, 8, 8], [-16, 4, 18, 8], [6, 4, 14, 8]].forEach(([x, y, w, d], i) => {
      const v = ph(t, 0.1 + i * 0.1, 0.25 + i * 0.1) * (1 - ph(t, 0.86, 0.98));
      if (v > 0.02) out.push(...box(x, y, 2, w, d, 3 * v, i % 2 ? c.part : "#30343c"));
    });
    return out;
  },
  section: (t, c) => {
    const x = lerp(22, -6, act(t));
    return [...box(-22, -14, 0, x + 22, 28, 18, c.part), flat([[x, -14, 0], [x, 14, 0], [x, 14, 18], [x, -14, 18]], c.accent, 0.75, { bias: 2 }), line([[x, -20, -4], [x, 20, -4], [x, 20, 24], [x, -20, 24], [x, -20, -4]], c.accent, { width: 1, alpha: 0.6, bias: 3 })];
  },
  xray: (t, c) => {
    const v = act(t);
    return [...box(-8, -6, 4, 16, 12, 10, c.accent, v), ...box(-20, -14, 0, 40, 28, 18, c.part, 1 - 0.8 * v)];
  },
  isolate: (t, c) => {
    const v = act(t);
    return [...box(-28, -10, 0, 14, 20, 12, c.part, 1 - 0.85 * v), ...box(-7, -10, 0, 14, 20, 16, v > 0.05 ? c.accent : c.part), ...box(14, -10, 0, 14, 20, 10, c.part, 1 - 0.85 * v)];
  },
  measure: (t, c) => {
    const v = act(t);
    return [...box(-20, -12, 0, 40, 24, 14, c.part), ...arrow([-20, 15, 0], [lerp(-20, 20, v), 15, 0], c.accent, Math.min(1, v * 3)), label([0, 20, 0], "40.0", c.accent, ph(t, 0.45, 0.55) * (1 - ph(t, 0.84, 0.98)))];
  },
  pmi: (t, c) => {
    const a = ph(t, 0.1, 0.3) * (1 - ph(t, 0.86, 0.98));
    const b = ph(t, 0.3, 0.5) * (1 - ph(t, 0.86, 0.98));
    return [...box(-20, -12, 0, 40, 24, 14, c.part), line([[-20, 16, 0], [20, 16, 0]], c.accent, { alpha: a, bias: 40 }), label([0, 21, 0], "40 ±0.1", c.accent, a), line([[23, -12, 0], [23, 12, 0]], c.accent, { alpha: b, bias: 40 }), label([28, 0, 0], "24 H7", c.accent, b)];
  },
  filter: (t, c) => {
    const k = Math.floor(t * 4) % 4;
    const faces = box(-18, -12, 0, 36, 24, 16, c.part);
    // top, then the right side, then the left side, lit in turn
    const lit = [faces[1], faces[3], faces[4], null][k];
    return [...faces, ...(lit ? [flat(lit.pts, c.accent, 0.55, { bias: 5 })] : [])];
  },
  boxselect: (t, c) => {
    const v = act(t);
    const x1 = lerp(-30, 30, v);
    return [...box(-26, -8, 0, 14, 14, 10, x1 > -12 ? c.accent : c.part), ...box(-4, -8, 0, 14, 14, 14, x1 > 10 ? c.accent : c.part), line([[-30, -14, 26], [x1, -14, 26], [x1, -14, -2], [-30, -14, -2], [-30, -14, 26]], c.line, { dash: "3 2", width: 1, bias: 90 })];
  },
  markup: (t, c) => [...box(-18, -12, 0, 36, 24, 14, c.part), { k: "path", d: "M44 26 C 60 10, 92 14, 100 30 S 120 58, 132 40", stroke: c.warn, width: 2.2, part: act(t) }],
  sims: (t, c) => [
    { k: "path", d: "M18 86 H 152 M18 86 V 14", stroke: c.faint, width: 1 },
    { k: "path", d: "M18 80 C 40 20, 60 20, 75 50 S 110 90, 130 40 S 145 30, 152 34", stroke: c.accent, width: 2, part: act(t) },
  ],
  analyses: (t, c) => {
    const v = act(t);
    const out: Prim[] = [...box(-30, -6, -6, 6, 12, 12, c.part)];
    for (let i = 0; i < 8; i++) {
      const s = i / 8;
      const sag = v * 6 * s * s;
      const hot = (1 - s) * v;
      const col = `rgb(${Math.round(lerp(70, 255, hot))},${Math.round(lerp(120, 90, hot))},${Math.round(lerp(255, 80, hot))})`;
      out.push(...box(-24 + s * 50, -4, -4 - sag, 6.4, 8, 8, v > 0.05 ? col : c.part));
    }
    return out;
  },
  checks: (t, c) => {
    const out: Prim[] = [];
    for (let i = 0; i < 4; i++) {
      const v = ph(t, 0.1 + i * 0.12, 0.2 + i * 0.12) * (1 - ph(t, 0.86, 0.98));
      const y = 20 + i * 18;
      out.push({ k: "path", d: `M54 ${y + 5} H 140`, stroke: c.faint, width: 3 });
      out.push({ k: "path", d: `M32 ${y + 5} l5 5 l9 -10`, stroke: i === 2 ? c.warn : c.ok, width: 2.4, part: v });
    }
    return out;
  },
  drawings: (t, c) => [
    { k: "path", d: "M24 10 H 144 V 94 H 24 Z", stroke: c.faint, width: 1, fill: "none" },
    { k: "path", d: "M36 24 H 76 V 52 H 36 Z M36 62 H 76 V 82 H 36 Z M90 24 H 112 V 52 H 90 Z", stroke: c.line, width: 1.3, part: act(t) },
    { k: "path", d: "M36 56 H 76 M120 24 V 52", stroke: c.accent, width: 1, dash: "2 2", part: ph(t, 0.45, 0.65) * (1 - ph(t, 0.86, 0.98)) },
  ],
  made: (t, c) => {
    const out: Prim[] = [flat(rect(-28, -20, 0, 56, 40), c.part, 0.3)];
    const n = Math.round(10 * act(t));
    for (let i = 0; i < n; i++) out.push(...box(-10, -8, i * 1.4, 20, 16, 1.4, i === n - 1 ? c.accent : c.part));
    return out;
  },
  cam: (t, c) => {
    const v = act(t);
    const x = lerp(-18, 18, v);
    return [...box(-24, -14, 0, 48, 28, 12, c.part), flat(rect(-18, -2, 12.02, x + 18, 4), shade(c.part, 0.45), 1, { bias: 1 }), ...cyl(x, 0, 12, 2, 16, c.line)];
  },
  plates: (t, c) => {
    const out: Prim[] = [...box(-30, -22, 0, 60, 44, 2, c.part, 0.5)];
    [[-24, -16], [-2, -16], [-24, 4], [-2, 4]].forEach(([x, y], i) => {
      const v = ph(t, 0.1 + i * 0.1, 0.3 + i * 0.1) * (1 - ph(t, 0.86, 0.98));
      if (v > 0.02) out.push(...box(x, y, 2 + 16 * (1 - v), 16, 12, 6 + (i % 2) * 4, c.accent, v));
    });
    return out;
  },
  bom: (t, c) => {
    const out: Prim[] = [];
    for (let i = 0; i < 4; i++) {
      const v = ph(t, 0.1 + i * 0.1, 0.25 + i * 0.1) * (1 - ph(t, 0.86, 0.98));
      const y = 22 + i * 17;
      out.push({ k: "path", d: `M28 ${y} H 110`, stroke: c.line, width: 3, part: v });
      out.push({ k: "path", d: `M124 ${y} H 144`, stroke: c.accent, width: 3, part: v });
    }
    return out;
  },
  film: (t, c) => {
    const off = (t * 36) % 36;
    const out: Prim[] = [{ k: "path", d: "M10 26 H 158 V 78 H 10 Z", stroke: c.faint, width: 1 }];
    for (let i = -1; i < 5; i++) out.push({ k: "path", d: `M${14 + i * 36 + off} 32 h28 v40 h-28 Z`, stroke: c.line, width: 1.2, fill: i % 2 ? "none" : shade(c.accent, 0.35) });
    return out;
  },
  export: (t, c) => {
    const v = act(t);
    return [...box(-12, -10, 8, 24, 20, 12, c.part), ...arrow([0, 0, 0], [0, 0, -16 * v - 1], c.accent, Math.min(1, v * 3)), flat(rect(-18, -16, -20, 36, 32), c.accent, 0.25 * v)];
  },
  // a quarter turn at a time, as the views step round
  camera: (t, c) => turned(0, 0, 0, 30, 20, 16, (Math.PI / 2) * (Math.floor(t * 4) + ph((t * 4) % 1, 0.55, 1)), c.part),
  fit: (t, c) => {
    const v = act(t);
    const k = lerp(1.8, 1, v);
    const s = (x: number) => x * k;
    return [...box(s(-10), s(-8), 0, s(20), s(16), s(12), c.part), { k: "path", d: "M30 22 h10 M30 22 v10 M138 22 h-10 M138 22 v10 M30 88 h10 M30 88 v-10 M138 88 h-10 M138 88 v-10", stroke: c.accent, width: 1.6, alpha: v }];
  },
  look: (t, c) => {
    const b = 0.6 + 0.4 * Math.sin(t * Math.PI * 2);
    return box(-16, -12, 0, 32, 24, 16, shade(c.part, 0.7 + 0.5 * b));
  },
  photoreal: (t, c) => {
    const v = act(t);
    return [...box(-16, -12, 0, 32, 24, 16, c.accent), flat([[-16 + 32 * v, -12, 16.02], [-8 + 32 * v, -12, 16.02], [-14 + 32 * v, 12, 16.02], [-22 + 32 * v, 12, 16.02]], "#ffffff", 0.35 * v, { bias: 1 })];
  },
  turntable: (t, c) => turned(0, 0, 0, 30, 18, 14, t * Math.PI * 2, c.part),
  wires: (t, c) => SCENES.bom(t, c),
  schematic: (t, c) => [
    { k: "path", d: "M20 52 H 52 l4 -8 l8 16 l8 -16 l8 16 l8 -16 l4 8 H 120 M120 40 V 64 M128 44 V 60 M128 52 H 150", stroke: c.line, width: 1.6, part: act(t) },
    { k: "path", d: "M20 52 V 84 H 150 V 52", stroke: c.accent, width: 1.2, dash: "3 2", part: ph(t, 0.45, 0.7) * (1 - ph(t, 0.86, 0.98)) },
  ],
  "analysis.add": (t, c) => SCENES.analyses(t, c),
};

// the sketch tools draw flat, on a grid
const GRID = Array.from({ length: 9 }, (_, i) => `M${12 + i * 18} 8 V 96`).join(" ") + " " + Array.from({ length: 6 }, (_, i) => `M8 ${14 + i * 16} H 160`).join(" ");
function sketch(paths: (t: number, c: Colors) => Path2[]): Scene {
  return (t, c) => [{ k: "path", d: GRID, stroke: c.faint, width: 0.6, alpha: 0.5 }, ...paths(t, c)];
}
const drawn = (d: string, t: number, c: Colors, more: Partial<Path2> = {}): Path2 => ({ k: "path", d, stroke: c.line, width: 1.8, part: act(t), ...more });
const dots = (pts: [number, number][], c: Colors, alpha = 1): Path2 => ({ k: "path", d: pts.map(([x, y]) => `M${x - 1.8} ${y} a1.8 1.8 0 1 0 3.6 0 a1.8 1.8 0 1 0 -3.6 0`).join(" "), fill: c.accent, stroke: c.accent, width: 0.5, alpha });

Object.assign(SCENES, {
  "sk.select": sketch((t, c) => [drawn("M40 70 L 84 30 L 128 70 Z", 1, c, { part: 1 }), { k: "path", d: `M${lerp(30, 70, act(t))} ${lerp(20, 40, act(t))} l12 6 l-5 2 l3 6 l-3 1.5 l-3 -6 l-4 3 Z`, fill: c.line, stroke: c.bg, width: 0.8 }, { ...drawn("M40 70 L 84 30", t, c, { stroke: c.accent, width: 2.6 }), part: ph(t, 0.4, 0.5) * (1 - ph(t, 0.86, 0.98)) }]),
  "sk.line": sketch((t, c) => [drawn("M30 76 L 70 30 L 120 46 L 140 80", t, c), dots([[30, 76], [70, 30], [120, 46], [140, 80]], c, act(t))]),
  "sk.rect": sketch((t, c) => {
    const v = act(t);
    return [drawn(`M40 26 H ${lerp(40, 130, v)} V ${lerp(26, 80, v)} H 40 Z`, t, c, { part: 1, alpha: v > 0.02 ? 1 : 0 }), dots([[40, 26]], c)];
  }),
  "sk.crect": sketch((t, c) => {
    const v = act(t);
    return [drawn(`M${84 - 46 * v} ${52 - 28 * v} H ${84 + 46 * v} V ${52 + 28 * v} H ${84 - 46 * v} Z`, t, c, { part: 1, alpha: v > 0.02 ? 1 : 0 }), dots([[84, 52]], c)];
  }),
  "sk.rect3": sketch((t, c) => [drawn("M40 70 L 100 36 L 122 74 L 62 108 Z", t, c), dots([[40, 70], [100, 36]], c)]),
  "sk.circle": sketch((t, c) => {
    const r = 2 + 30 * act(t);
    return [drawn(`M${84 - r} 52 a${r} ${r} 0 1 0 ${2 * r} 0 a${r} ${r} 0 1 0 ${-2 * r} 0`, t, c, { part: 1 }), dots([[84, 52]], c)];
  }),
  "sk.ellipse": sketch((t, c) => {
    const v = act(t);
    return [drawn(`M${84 - 50 * v - 1} 52 a${50 * v + 1} ${26 * v + 1} 0 1 0 ${100 * v + 2} 0 a${50 * v + 1} ${26 * v + 1} 0 1 0 ${-100 * v - 2} 0`, t, c, { part: 1 }), dots([[84, 52]], c)];
  }),
  "sk.arc": sketch((t, c) => [drawn("M36 76 A 52 52 0 0 1 132 76", t, c), dots([[36, 76], [132, 76], [84, 30]], c)]),
  "sk.spline": sketch((t, c) => [drawn("M24 74 C 50 10, 80 90, 104 40 S 140 30, 148 60", t, c), dots([[24, 74], [64, 50], [104, 40], [148, 60]], c)]),
  "sk.slot": sketch((t, c) => [drawn("M56 38 H 112 A 14 14 0 0 1 112 66 H 56 A 14 14 0 0 1 56 38 Z", t, c), dots([[56, 52], [112, 52]], c)]),
  "sk.polygon": sketch((t, c) => [drawn(Array.from({ length: 7 }, (_, i) => `${i ? "L" : "M"}${(84 + 32 * Math.cos((i * Math.PI) / 3)).toFixed(1)} ${(52 + 32 * Math.sin((i * Math.PI) / 3)).toFixed(1)}`).join(" "), t, c), dots([[84, 52]], c)]),
  "sk.point": sketch((t, c) => [dots([[50, 40], [84, 62], [118, 34]].slice(0, Math.max(1, Math.ceil(act(t) * 3))) as [number, number][], c)]),
  "sk.text": sketch((t, c) => {
    // the letters typed one by one, from where the click was
    const words = "KERF".slice(0, Math.max(1, Math.ceil(act(t) * 4)));
    const loops = textOutlines({ text: words, size: 30, font: "sans", align: "left", angle: 0 }, [34, 0], 4);
    const d = loops.map((l) => l.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${(52 - p[1]).toFixed(1)}`).join(" ") + " Z").join(" ");
    const end = Math.max(...loops.flat().map((p) => p[0])) + 5;
    return [{ k: "path", d, stroke: c.line, width: 1.4 }, { k: "path", d: `M${end.toFixed(1)} 34 V 70`, stroke: c.accent, width: 1.4, alpha: act(t) < 1 ? 1 : 0.4 }, dots([[34, 52]], c)];
  }),
  "sk.dimension": sketch((t, c) => [drawn("M40 60 H 128", 1, c, { part: 1 }), drawn("M40 42 V 56 M128 42 V 56 M44 46 H 124 M44 46 l5 -3 M44 46 l5 3 M124 46 l-5 -3 M124 46 l-5 3", t, c, { stroke: c.accent, width: 1.2 })]),
  "sk.trim": sketch((t, c) => [drawn("M30 52 H 140", 1, c, { part: 1 }), drawn("M84 20 V 52", 1, c, { part: 1 }), { k: "path", d: "M84 52 V 88", stroke: c.cut, width: 1.8, alpha: 1 - act(t) }]),
  "sk.extend": sketch((t, c) => [drawn("M130 20 V 88", 1, c, { part: 1 }), { k: "path", d: `M30 52 H ${lerp(90, 130, act(t))}`, stroke: c.line, width: 1.8 }]),
  "sk.fillet": sketch((t, c) => {
    const r = 22 * act(t);
    return [{ k: "path", d: "M40 80 V 30 H 128", stroke: c.faint, width: 1, dash: "3 2" }, { k: "path", d: `M40 80 V ${30 + r} A ${r} ${r} 0 0 1 ${40 + r} 30 H 128`, stroke: c.line, width: 1.8 }];
  }),
  "sk.chamfer": sketch((t, c) => {
    const d = 22 * act(t);
    return [{ k: "path", d: "M40 80 V 30 H 128", stroke: c.faint, width: 1, dash: "3 2" }, { k: "path", d: `M40 80 V ${30 + d} L ${40 + d} 30 H 128`, stroke: c.line, width: 1.8 }];
  }),
  "sk.offset": sketch((t, c) => {
    const o = 12 * act(t);
    return [drawn("M50 70 V 36 H 118 V 70", 1, c, { part: 1 }), { k: "path", d: `M${50 - o} 70 V ${36 - o} H ${118 + o} V 70`, stroke: c.accent, width: 1.6, alpha: act(t) }];
  }),
  "sk.mirror": sketch((t, c) => [{ k: "path", d: "M84 12 V 92", stroke: c.faint, width: 1, dash: "4 3" }, drawn("M76 30 H 40 V 74 H 60 V 52 H 76", 1, c, { part: 1 }), { k: "path", d: "M92 30 H 128 V 74 H 108 V 52 H 92", stroke: c.accent, width: 1.8, part: act(t) }]),
  "sk.pattern": sketch((t, c) => [0, 1, 2, 3].map((i) => ({ k: "path", d: `M${30 + i * 30} 40 h18 v24 h-18 Z`, stroke: i ? c.accent : c.line, width: 1.6, part: i ? ph(t, 0.1 + i * 0.12, 0.25 + i * 0.12) * (1 - ph(t, 0.86, 0.98)) : 1 }) as Path2)),
  "sk.project": sketch((t, c) => [{ k: "path", d: "M50 30 H 118 V 74 H 50 Z", stroke: c.faint, width: 1, dash: "3 2" }, drawn("M50 30 H 118 V 74 H 50 Z", t, c, { stroke: c.warn })]),
  "sk.insert": sketch((t, c) => [drawn("M30 70 L 60 30 L 90 70 L 120 30 L 150 70 M40 82 H 140", t, c, { stroke: c.cyan })]),
  "sk.construction": sketch((t, c) => [{ k: "path", d: "M20 80 L 148 24 M20 24 L 148 80", stroke: c.warn, width: 1.4, dash: "4 3", part: act(t) }]),
} satisfies Record<string, Scene>);

// ---------- drawing a scene ----------

function render(prims: Prim[], ids: string): React.ReactNode[] {
  type Item = { depth: number; face?: Face & { n?: V }; line?: Line };
  const items: Item[] = [];
  const rest: Prim[] = [];
  const depthOf = (pts: V[], bias = 0) => pts.reduce((s, q) => s + q[0] + q[1] + q[2], 0) / Math.max(1, pts.length) + bias;
  for (const p of prims) {
    if (p.k === "face") {
      if ((p.alpha ?? 1) <= 0.01) continue;
      const n = p.flat ? undefined : normalOf(p.pts);
      // a face turned away is hidden behind the rest of its solid
      if (n && dot(n, VIEW) <= 1e-6) continue;
      items.push({ depth: depthOf(p.pts, p.bias), face: { ...p, n } });
    } else if (p.k === "line") items.push({ depth: depthOf(p.pts, p.bias), line: p });
    else rest.push(p);
  }
  // back to front: the nearer the viewer (larger x + y + z), the later
  items.sort((a, b) => a.depth - b.depth);
  const out: React.ReactNode[] = [];
  let clips = 0;
  for (const it of items) {
    if (it.line) {
      out.push(<LinePath key={out.length} l={it.line} />);
      continue;
    }
    const f = it.face!;
    const fill = f.n ? shade(f.fill, 0.5 + 0.55 * Math.max(0, dot(f.n, LIGHT))) : f.fill;
    let clip: string | undefined;
    if (f.clip) {
      const id = `${ids}-${clips++}`;
      out.push(
        <clipPath key={`c${out.length}`} id={id}>
          <polygon points={ptsOf(f.clip)} />
        </clipPath>,
      );
      clip = `url(#${id})`;
    }
    const edge = f.stroke ?? (f.n ? shade(f.fill, 0.4) : "none");
    out.push(<polygon key={out.length} points={ptsOf(f.pts)} fill={fill} fillOpacity={f.alpha ?? 1} stroke={edge} strokeOpacity={f.stroke ? 0.9 : 0.35} strokeWidth={f.stroke ? 1 : 0.5} strokeDasharray={f.dash ? "3 2" : undefined} strokeLinejoin="round" clipPath={clip} />);
  }
  for (const p of rest) {
    if (p.k === "path") out.push(<FlatPath key={out.length} p={p} />);
    else if (p.k === "text" && (p.alpha ?? 1) > 0.01) {
      const [x, y] = proj(p.at);
      out.push(
        <text key={out.length} x={x} y={y} fill={p.color} fillOpacity={p.alpha ?? 1} fontSize={8.5} fontFamily="var(--mono)" textAnchor="middle">
          {p.text}
        </text>,
      );
    }
  }
  return out;
}

function LinePath({ l }: { l: Line }) {
  const pts = l.pts.map((p) => proj(p));
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  return <FlatPath p={{ k: "path", d, stroke: l.color, width: l.width ?? 1.4, dash: l.dash, alpha: l.alpha, part: l.part }} />;
}

/** A path drawn from its start to `part` of its length (pathLength 1 lets the dash do it without measuring). */
function FlatPath({ p }: { p: Path2 }) {
  if ((p.alpha ?? 1) <= 0.01 || (p.part !== undefined && p.part <= 0.005)) return null;
  const part = p.part === undefined || p.part >= 0.999 ? null : p.part;
  return (
    <path
      d={p.d}
      fill={p.fill ?? "none"}
      stroke={p.stroke ?? "none"}
      strokeWidth={p.width ?? 1.4}
      strokeOpacity={p.alpha ?? 1}
      fillOpacity={p.alpha ?? 1}
      strokeLinecap="round"
      strokeLinejoin="round"
      pathLength={part !== null ? 1 : undefined}
      strokeDasharray={part !== null ? `${part} 1` : p.dash}
    />
  );
}

function themeColors(): Colors {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    part: v("--text-3", "#8f9bb3"),
    accent: v("--accent", "#6d8bff"),
    cut: v("--fail", "#ff6b6b"),
    ok: v("--pass", "#4fd18b"),
    warn: v("--warn", "#f2b84b"),
    line: v("--text", "#dfe5f2"),
    faint: v("--line-3", "#3a4256"),
    bg: v("--bg-1", "#11151d"),
    cyan: v("--cyan", "#4fd1e0"),
  };
}

export const hasPreview = (id: string) => id in SCENES;

/** the least time between two pictures of a film: 13 ms, a picture every frame at 60 Hz, every other at 120 to 144 */
const FILM_FRAME_MS = 13;

/** A tool's little film, playing while it is shown (one still frame when motion is reduced). */
export function ToolPreviewArt({ id }: { id: string }) {
  const scene = SCENES[id];
  const colors = useMemo(themeColors, []);
  const ids = `ka${useId().replace(/[^a-z0-9]/gi, "")}`;
  const [t, setT] = useState(0.5);
  const raf = useRef(0);
  useEffect(() => {
    if (!scene || reduceMotionNow()) return;
    const t0 = performance.now();
    let shown = -Infinity;
    const tick = (now: number) => {
      // at most about 60 pictures a second: a screen of 240 Hz drew the film four times as often, each a render of
      // its picture (7% of the page's time on the robot dog while a card was up)
      if (now - shown >= FILM_FRAME_MS) {
        shown = now;
        setT(((now - t0) % 2000) / 2000);
      }
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, [scene]);
  if (!scene) return null;
  return (
    <svg className="kb-art" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      {render(scene(t, colors), ids)}
    </svg>
  );
}

/** For tests: every scene draws something at a few points of its loop without throwing. */
export function sceneSizes(id: string): number[] {
  const c: Colors = { part: "#8f9bb3", accent: "#6d8bff", cut: "#ff6b6b", ok: "#4fd18b", warn: "#f2b84b", line: "#dfe5f2", faint: "#3a4256", bg: "#11151d", cyan: "#4fd1e0" };
  return [0.05, 0.4, 0.7].map((t) => SCENES[id]?.(t, c).length ?? -1);
}
