// Shapes drawn by hand, written into the design as sketches: a part cut back to a line, and a new part from the
// sketch pad. What is written is what a careful person would write, held in place and with its sizes as sliders, so
// it can be changed in the sketch editor, by its sizes or by Claude like anything else.

import type { Model } from "../core/model";
import { addFeature, addSketch, fmtPt } from "../sketch/edits";
import { fmtNum } from "../lang/values";
import { boundsOf, outlineOf, type Neat, type P2, type Side } from "./strokes";

/** Evaluates a design's text (core/engine's evaluateOnly, or the evaluator's own in tests). */
export type Evaluate = (src: string) => Model;

const r2 = ([x, y]: P2): P2 => [Math.round(x * 100) / 100, Math.round(y * 100) / 100];

/** Statements for a cut's outline: the new edge (a line, or a smooth curve through its points), then straight round behind it. */
function cutOutline(edge: P2[], back: P2[]): string[] {
  const out: string[] = [];
  const e = edge.map(r2);
  if (e.length < 3) out.push(`line edge = ${fmtPt(e[0])} -> ${fmtPt(e[e.length - 1])}`);
  else out.push(`spline edge = ${e.map(fmtPt).join(", ")}`);
  let from = "edge.end";
  back.map(r2).forEach((p, i) => {
    out.push(`line b${i + 1} = ${from} -> ${fmtPt(p)}`);
    from = `b${i + 1}.end`;
  });
  out.push(`line b${back.length + 1} = ${from} -> edge.start`);
  const mids = e.length < 3 ? [] : e.slice(1, -1).map((_, i) => `edge.p${i + 2}`);
  out.push(`fix edge.start, ${[...mids, "edge.end", ...back.map((_, i) => `b${i + 1}.end`)].join(", ")}`);
  return out;
}

/** The design with a part cut back to a line. Throws when the part can't take it. */
export function trimmed(src: string, evaluate: Evaluate, cut: { block: string; plane: string; edge: P2[]; back: P2[] }): string {
  const made = addSketch(src, evaluate(src), { plane: cut.plane, body: cutOutline(cut.edge, cut.back) });
  const sk = evaluate(made.src).sketches.find((s) => s.name === made.name);
  if (!sk) throw new Error("The line could not be made a sketch.");
  return addFeature(made.src, sk, { kind: "extrude", op: "cut", part: cut.block, through: true }).src;
}

// ---------------------------------------------------------------------------
// The sketch pad

/** What was drawn on the pad: an outline and the holes in it, in mm. */
export interface PadShape {
  outline: Neat;
  holes: { c: P2; r: number }[];
  thick: number;
}

const half = (v: number) => Math.round(v * 2) / 2;

/** The centre of an arc through three points. */
function centreOf(a: P2, m: P2, b: P2): P2 | null {
  const D = 2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1]));
  if (Math.abs(D) < 1e-6) return null;
  const [A, M, B] = [a, m, b].map((q) => q[0] ** 2 + q[1] ** 2);
  return [(A * (m[1] - b[1]) + M * (b[1] - a[1]) + B * (a[1] - m[1])) / D, (A * (b[0] - m[0]) + M * (a[0] - b[0]) + B * (m[0] - a[0])) / D];
}

/** A shape moved so its middle is at x 0 and its lowest point at y 0, on the half millimetre. */
export function settled(shape: PadShape): PadShape {
  const b = boundsOf(outlineOf(shape.outline));
  const dx = half(b.cx);
  const dy = half(b.y0);
  const mv = ([x, y]: P2): P2 => r2([x - dx, y - dy]);
  const outline: Neat = "round" in shape.outline ? { round: { c: mv(shape.outline.round.c), r: shape.outline.round.r } } : { sides: shape.outline.sides.map((s): Side => (s.via ? { from: mv(s.from), via: mv(s.via) } : { from: mv(s.from) })) };
  return { ...shape, outline, holes: shape.holes.map((h) => ({ c: mv(h.c), r: h.r })) };
}

/**
 * A design with one part in it, from what was drawn on the pad. A shape of straight sides has its width and height as
 * sizes; every shape has its thickness, and its holes a size for each different one.
 */
export function padSource(shape: PadShape, name: string): string {
  const s = settled(shape);
  const b = boundsOf(outlineOf(s.outline));
  const [w, h] = [b.w, b.h].map(half);
  const straight = "sides" in s.outline && s.outline.sides.every((x) => !x.via);
  const range = (v: number, least: number) => `range ${fmtNum(Math.max(least, Math.floor(v / 3)))}..${fmtNum(Math.max(Math.ceil(v * 2), least + 10))}`;
  const params = [`param thickness = ${fmtNum(s.thick)} range 1..${fmtNum(Math.max(40, s.thick * 2))} "Thickness, mm"`];
  if (straight) params.unshift(`param width = ${fmtNum(w)} ${range(w, 5)} "Width, mm"`, `param height = ${fmtNum(h)} ${range(h, 5)} "Height, mm"`);
  // a point keeps its place in the shape as the width and height change
  const along = (v: number, of: number, size: string) => {
    const k = fmtNum(v / of, 4);
    return k === "0" || k === "-0" ? "0" : k === "1" ? size : k === "-1" ? `-${size}` : `${k} * ${size}`;
  };
  const at = (p: P2) => (straight ? `(${along(p[0], w, "width")}, ${along(p[1], h, "height")})` : fmtPt(p));

  const lines: string[] = [];
  const fixed: string[] = [];
  const held: string[] = [];
  if ("round" in s.outline) {
    params.unshift(`param width = ${fmtNum(s.outline.round.r * 2)} ${range(s.outline.round.r * 2, 5)} "Width, mm"`);
    lines.push(`circle edge = ${fmtPt(s.outline.round.c)}, d: ${fmtNum(s.outline.round.r * 2)}`);
    held.push("diameter edge = width");
    fixed.push("edge.center");
  } else {
    const { sides } = s.outline;
    const id = (i: number) => `${sides[i].via ? "a" : "l"}${i + 1}`;
    /** an arc runs anticlockwise, so one drawn the other way is written from its far end */
    const backwards = sides.map((x, i) => !!x.via && turns(x.from, x.via, sides[(i + 1) % sides.length].from) < 0);
    const startOf = (i: number) => `${id(i)}.${backwards[i] ? "end" : "start"}`;
    sides.forEach((x, i) => {
      const next = (i + 1) % sides.length;
      const from = i === 0 ? at(x.from) : `${id(i - 1)}.${backwards[i - 1] ? "start" : "end"}`;
      const to = next === 0 ? startOf(0) : at(sides[next].from);
      const c = x.via ? centreOf(x.from, x.via, sides[next].from) : null;
      if (!c) lines.push(`line ${id(i)} = ${from} -> ${to}`);
      else lines.push(`arc ${id(i)} = ${backwards[i] ? `${to} -> ${from}` : `${from} -> ${to}`}, center: ${fmtPt(r2(c))}`);
      fixed.push(startOf(i));
    });
  }
  const sizes: number[] = [];
  s.holes.forEach((x, i) => {
    const d = half(x.r * 2) || 1;
    let k = sizes.indexOf(d);
    if (k < 0) k = sizes.push(d) - 1;
    const size = k ? `hole_${k + 1}` : "hole";
    lines.push(`circle h${i + 1} = ${at(x.c)}, d: ${fmtNum(d)}`);
    held.push(`diameter h${i + 1} = ${size}`);
    fixed.push(`h${i + 1}.center`);
  });
  sizes.forEach((d, k) => params.push(`param ${k ? `hole_${k + 1}` : "hole"} = ${fmtNum(d)} range 1..${fmtNum(Math.max(20, d * 3))} "${sizes.length > 1 ? `Hole size ${k + 1}` : "Hole size"}, mm"`));
  lines.push(`fix ${fixed.join(", ")}`, ...held);

  return `design "${name.replace(/["\\]/g, "")}"

${params.join("\n")}

// drawn on the sketch pad
sketch outline {
  plane: XY
${lines.map((l) => `  ${l}`).join("\n")}
}

part piece {
  label: "${name.replace(/["\\]/g, "")}"
  body extrude(outline, thickness)
  material: "PETG"
}
`;
}

/** Which way a path through three points turns: positive to the left (anticlockwise). */
const turns = (a: P2, m: P2, b: P2) => (m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0]);
