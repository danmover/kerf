// Text in sketches: a line of letters as closed outlines, placed by one point (text t1 = (0, 0), "KERF", size: 5).
// The letters' outlines join the sketch's profile like any closed curve, so they extrude, cut and pick as regions;
// their holes (the inside of an O) are holes. The outlines come built in (fontData.gen.ts) because the sketch
// evaluator runs synchronously everywhere; letters of one text never touch (the generator spaces pairs that would).

import type { Seg2, V2 } from "../kernel/recipe";
import { MONO, SANS } from "./fontData.gen";

/** A font's letters, in font units (1000 to the em), y up. */
export interface FontData {
  /** the height of capital letters */
  cap: number;
  ascent: number;
  descent: number;
  /**
   * outlines by glyph name: M x y, then pieces relative to the last point (l dx dy, q dcx dcy dx dy), Z per contour
   */
  shapes: Record<string, string>;
  /** each character: its advance, then the shapes it is made of, each followed by its offset when it has one */
  chars: Record<string, (string | number)[]>;
  /** extra space between two characters whose outlines would come too close */
  pairs: Record<string, number>;
}

export const TEXT_FONTS = ["sans", "mono"] as const;
export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextFont = (typeof TEXT_FONTS)[number];
export type TextAlign = (typeof TEXT_ALIGNS)[number];

export interface TextSpec {
  text: string;
  /** the height of capital letters, mm */
  size: number;
  font: TextFont;
  align: TextAlign;
  /** degrees counter-clockwise, about the point */
  angle: number;
}

/** Most characters one text statement draws. */
export const MAX_TEXT = 200;
/** Smallest letter height (mm): the letters' narrowest gaps stay wider than the profile can tell apart. */
export const MIN_TEXT_SIZE = 0.5;

const FONTS: Record<TextFont, FontData> = { sans: SANS, mono: MONO };

type Piece = { k: "l"; a: V2; b: V2 } | { k: "q"; a: V2; c: V2; b: V2 };

const shapeCache = new Map<string, Piece[][]>();
/** A shape's contours, read once. */
function shape(font: TextFont, name: string): Piece[][] {
  const key = `${font}:${name}`;
  const hit = shapeCache.get(key);
  if (hit) return hit;
  const out: Piece[][] = [];
  const toks = FONTS[font].shapes[name]?.match(/[MlqZ]|-?\d+(?:\.\d+)?/g) ?? [];
  let i = 0;
  const n = () => Number(toks[i++]);
  let at: V2 = [0, 0];
  let cur: Piece[] = [];
  while (i < toks.length) {
    const t = toks[i++];
    if (t === "M") {
      at = [n(), n()];
      cur = [];
    } else if (t === "l") {
      const b: V2 = [at[0] + n(), at[1] + n()];
      cur.push({ k: "l", a: at, b });
      at = b;
    } else if (t === "q") {
      const c: V2 = [at[0] + n(), at[1] + n()];
      const b: V2 = [at[0] + n(), at[1] + n()];
      cur.push({ k: "q", a: at, c, b });
      at = b;
    } else if (t === "Z") {
      if (cur.length) out.push(cur);
      cur = [];
    }
  }
  shapeCache.set(key, out);
  return out;
}

/** The characters of `text` the font has no letter for (each once). */
export function missingChars(text: string, font: TextFont): string[] {
  const chars = FONTS[font].chars;
  return [...new Set([...text].filter((ch) => !chars[ch]))];
}

/** The letters along the line, in font units: each contour with its offset, and the ink's extent. */
interface Layout {
  contours: { pieces: Piece[]; dx: number; dy: number }[];
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}
const layoutCache = new Map<string, Layout>();
function layout(text: string, font: TextFont): Layout {
  const key = `${font}\u0000${text}`;
  const hit = layoutCache.get(key);
  if (hit) {
    layoutCache.delete(key);
    layoutCache.set(key, hit);
    return hit;
  }
  const f = FONTS[font];
  const L: Layout = { contours: [], x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  let pen = 0;
  let prev = "";
  for (const ch of text) {
    const e = f.chars[ch];
    if (!e) continue;
    pen += f.pairs[prev + ch] ?? 0;
    for (let i = 1; i < e.length; ) {
      const name = e[i++] as string;
      let dx = 0;
      let dy = 0;
      if (typeof e[i] === "number") {
        dx = e[i++] as number;
        dy = e[i++] as number;
      }
      for (const pieces of shape(font, name)) {
        L.contours.push({ pieces, dx: pen + dx, dy });
        // TrueType outlines have on-curve points at their extremes, so the points bound the ink
        for (const p of pieces) {
          L.x0 = Math.min(L.x0, pen + dx + p.a[0]);
          L.x1 = Math.max(L.x1, pen + dx + p.a[0]);
          L.y0 = Math.min(L.y0, dy + p.a[1]);
          L.y1 = Math.max(L.y1, dy + p.a[1]);
        }
      }
    }
    pen += e[0] as number;
    prev = ch;
  }
  if (!L.contours.length) Object.assign(L, { x0: 0, x1: pen, y0: 0, y1: f.cap });
  layoutCache.set(key, L);
  if (layoutCache.size > 200) layoutCache.delete(layoutCache.keys().next().value!);
  return L;
}

/** Font units to the sketch: the point stands at the middle of the capitals' height, at the start, middle or end. */
function placer(spec: TextSpec, at: V2, L: Layout) {
  const f = FONTS[spec.font];
  const s = spec.size / f.cap;
  const ox = spec.align === "left" ? -L.x0 : spec.align === "right" ? -L.x1 : -(L.x0 + L.x1) / 2;
  const oy = -f.cap / 2;
  const t = (spec.angle * Math.PI) / 180;
  const co = Math.cos(t) * s;
  const si = Math.sin(t) * s;
  return (x: number, y: number): V2 => {
    const u = x + ox;
    const v = y + oy;
    return [at[0] + co * u - si * v, at[1] + si * u + co * v];
  };
}

/** The letters' outlines as closed loops of the profile's pieces (lines and cubic curves). */
export function textSegs(spec: TextSpec, at: V2): Seg2[][] {
  const L = layout(spec.text, spec.font);
  const T = placer(spec, at, L);
  return L.contours.map(({ pieces, dx, dy }) =>
    pieces.map((p): Seg2 => {
      const a = T(p.a[0] + dx, p.a[1] + dy);
      const b = T(p.b[0] + dx, p.b[1] + dy);
      if (p.k === "l") return { k: "l", a, b };
      const c = T(p.c[0] + dx, p.c[1] + dy);
      // a quadratic is the cubic with its handles two thirds of the way to the control point
      return { k: "b", a, c1: [a[0] + (2 / 3) * (c[0] - a[0]), a[1] + (2 / 3) * (c[1] - a[1])], c2: [b[0] + (2 / 3) * (c[0] - b[0]), b[1] + (2 / 3) * (c[1] - b[1])], b };
    }),
  );
}

/** The outlines as closed polylines (first point repeated at the end), each curved piece in `steps` straight ones. */
export function textOutlines(spec: TextSpec, at: V2, steps = 6): V2[][] {
  const L = layout(spec.text, spec.font);
  const T = placer(spec, at, L);
  return L.contours.map(({ pieces, dx, dy }) => {
    const out: V2[] = [];
    for (const p of pieces) {
      if (p.k === "l") out.push(T(p.a[0] + dx, p.a[1] + dy));
      else
        for (let i = 0; i < steps; i++) {
          const t = i / steps;
          const u = 1 - t;
          out.push(T(u * u * p.a[0] + 2 * u * t * p.c[0] + t * t * p.b[0] + dx, u * u * p.a[1] + 2 * u * t * p.c[1] + t * t * p.b[1] + dy));
        }
    }
    if (out.length) out.push(out[0]);
    return out;
  });
}

/** The box round the letters' ink, as its four corners counter-clockwise from the start of the baseline side. */
export function textBox(spec: TextSpec, at: V2): V2[] {
  const L = layout(spec.text, spec.font);
  const T = placer(spec, at, L);
  return [T(L.x0, L.y0), T(L.x1, L.y0), T(L.x1, L.y1), T(L.x0, L.y1)];
}

/** How wide and tall the letters' ink is, mm. */
export function textExtent(spec: TextSpec): { width: number; height: number } {
  const L = layout(spec.text, spec.font);
  const s = spec.size / FONTS[spec.font].cap;
  return { width: (L.x1 - L.x0) * s, height: (L.y1 - L.y0) * s };
}

/** A sketch text curve's settings. */
export const textSpec = (c: { text?: string; size?: number; font?: TextFont; align?: TextAlign; angle?: number }): TextSpec => ({
  text: c.text ?? "",
  size: c.size ?? 5,
  font: c.font ?? "sans",
  align: c.align ?? "center",
  angle: c.angle ?? 0,
});

/** The words as a string in the language: quotes and backslashes escaped. */
export const quoteText = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** A first letter height for text placed at this zoom: about 24 pixels tall on screen, on a round number. */
export function textSizeFor(pxPerMm: number): number {
  const want = 24 / Math.max(1e-6, pxPerMm);
  const steps = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 150, 200, 300, 500];
  return steps.reduce((best, s) => (Math.abs(Math.log(s / want)) < Math.abs(Math.log(best / want)) ? s : best), steps[0]);
}
