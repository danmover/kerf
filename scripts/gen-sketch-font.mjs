// Writes src/sketch/fontData.gen.ts: the letters sketch text is drawn with (sketch statements like
// text t1 = (0, 0), "KERF", size: 5), from the same IBM Plex fonts the kernel's text() uses. The sketch evaluator
// runs synchronously on the main thread, in workers and in Node, so the outlines are built in rather than loaded.
//
// Each letter's outline is checked here: no contour crosses itself or another, and the contours nest the way the
// sketch fills them (outline, hole, island…). Pairs of letters that would come closer than MIN_GAP at their normal
// spacing get a little extra, so the letters of one text never touch at any size.
//
// Run: node scripts/gen-sketch-font.mjs  (opentype.js comes with replicad)
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const opentype = require("opentype.js");

const FONTS = {
  sans: "node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff",
  mono: "node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff",
};
/** closest two letters' outlines may come at their normal spacing, in font units (1000 to the em) */
const MIN_GAP = 30;
/** printable ASCII and Latin-1 (no soft hyphen) */
const CHARS = [];
for (let c = 32; c < 127; c++) CHARS.push(String.fromCharCode(c));
for (let c = 0xa1; c <= 0xff; c++) if (c !== 0xad) CHARS.push(String.fromCharCode(c));

function load(path) {
  const b = readFileSync(path);
  return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** A simple glyph's contours as lists of segments, font units, y up. */
function contoursOf(glyph) {
  const out = [];
  let cur = null;
  let at = null;
  for (const c of glyph.path.commands) {
    if (c.type === "M") {
      cur = { start: [c.x, c.y], segs: [] };
      out.push(cur);
      at = [c.x, c.y];
    } else if (c.type === "L") {
      if (at[0] !== c.x || at[1] !== c.y) cur.segs.push({ k: "l", a: at, b: [c.x, c.y] });
      at = [c.x, c.y];
    } else if (c.type === "Q") {
      cur.segs.push({ k: "q", a: at, c: [c.x1, c.y1], b: [c.x, c.y] });
      at = [c.x, c.y];
    } else if (c.type === "Z") {
      if (at[0] !== cur.start[0] || at[1] !== cur.start[1]) cur.segs.push({ k: "l", a: at, b: cur.start });
      at = cur.start;
    } else throw new Error(`unexpected path command ${c.type} in ${glyph.name}`);
  }
  return out.filter((k) => k.segs.length);
}

/** One contour as text: M x y, then each piece relative to where the last ended (l dx dy, q dcx dcy dx dy), Z. */
function encode(contours) {
  let s = "";
  for (const k of contours) {
    s += `M${k.start[0]} ${k.start[1]}`;
    for (const g of k.segs) {
      if (g.k === "l") s += `l${g.b[0] - g.a[0]} ${g.b[1] - g.a[1]}`;
      else s += `q${g.c[0] - g.a[0]} ${g.c[1] - g.a[1]} ${g.b[0] - g.a[0]} ${g.b[1] - g.a[1]}`;
    }
    s += "Z";
  }
  return s.replace(/ -/g, "-");
}

const quadAt = (g, t) => {
  const u = 1 - t;
  return [u * u * g.a[0] + 2 * u * t * g.c[0] + t * t * g.b[0], u * u * g.a[1] + 2 * u * t * g.c[1] + t * t * g.b[1]];
};
/** a contour as a closed polygon (pieces of curve in 12 straight steps) */
const polyOf = (k) => k.segs.flatMap((g) => (g.k === "l" ? [g.a] : Array.from({ length: 12 }, (_, i) => quadAt(g, i / 12))));
const area = (p) => p.reduce((s, q, i) => s + (q[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * q[1]) / 2, 0);
function inside(p, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function segCross(a, b, c, d) {
  const r0 = b[0] - a[0];
  const r1 = b[1] - a[1];
  const s0 = d[0] - c[0];
  const s1 = d[1] - c[1];
  const den = r0 * s1 - r1 * s0;
  if (Math.abs(den) < 1e-12) return false;
  const t = ((c[0] - a[0]) * s1 - (c[1] - a[1]) * s0) / den;
  const u = ((c[0] - a[0]) * r1 - (c[1] - a[1]) * r0) / den;
  return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9;
}
function distToSeg(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
/** nearest approach of two closed polygons, the second moved dx along */
function gap(P, Q, dx = 0) {
  let best = Infinity;
  for (let i = 0; i < P.length; i++) {
    const a = P[i];
    const b = P[(i + 1) % P.length];
    for (let j = 0; j < Q.length; j++) {
      const c = [Q[j][0] + dx, Q[j][1]];
      const d = [Q[(j + 1) % Q.length][0] + dx, Q[(j + 1) % Q.length][1]];
      if (segCross(a, b, c, d)) return 0;
      best = Math.min(best, distToSeg(c, a, b), distToSeg(a, c, d));
    }
  }
  return best;
}
function selfCrosses(P) {
  for (let i = 0; i < P.length; i++)
    for (let j = i + 2; j < P.length; j++) {
      if (i === 0 && j === P.length - 1) continue;
      if (segCross(P[i], P[(i + 1) % P.length], P[j], P[(j + 1) % P.length])) return true;
    }
  return false;
}
const box = (polys) => {
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const p of polys) for (const q of p) (x0 = Math.min(x0, q[0])), (x1 = Math.max(x1, q[0]));
  return { x0, x1 };
};

const out = [];
out.push("// Generated by scripts/gen-sketch-font.mjs from the IBM Plex fonts (SIL Open Font License); do not edit by hand.");
out.push("/* eslint-disable */");
out.push("");
out.push('import type { FontData } from "./text";');
out.push("");
const report = [];
for (const [name, path] of Object.entries(FONTS)) {
  const font = load(path);
  const cap = font.tables.os2.sCapHeight;
  const shapes = new Map();
  /** a glyph's simple parts with where each sits, composites taken apart */
  const partsOf = (g, dx = 0, dy = 0) => {
    g.path; // opentype.js reads a glyph's outline when first asked
    if (!g.isComposite) return [{ g, dx, dy }];
    return g.components.flatMap((c) => {
      if ((c.xScale ?? 1) !== 1 || (c.yScale ?? 1) !== 1 || c.scale01 || c.scale10) throw new Error(`${g.name}: a scaled component`);
      return partsOf(font.glyphs.get(c.glyphIndex), dx + c.dx, dy + c.dy);
    });
  };
  const chars = {};
  const polys = {};
  const issues = [];
  for (const ch of CHARS) {
    const g = font.charToGlyph(ch);
    if (g.index === 0) {
      issues.push(`${JSON.stringify(ch)} missing`);
      continue;
    }
    const parts = partsOf(g).filter((p) => contoursOf(p.g).length);
    const entry = [g.advanceWidth];
    for (const p of parts) {
      if (!shapes.has(p.g.name)) shapes.set(p.g.name, encode(contoursOf(p.g)));
      entry.push(p.g.name);
      if (p.dx || p.dy) entry.push(p.dx, p.dy);
    }
    chars[ch] = entry;
    // the letter as the sketch will fill it: every contour, placed
    const P = parts.flatMap((p) => contoursOf(p.g).map((k) => polyOf(k).map((q) => [q[0] + p.dx, q[1] + p.dy])));
    polys[ch] = P;
    P.forEach((A, i) => {
      if (selfCrosses(A)) issues.push(`${ch}: contour ${i} crosses itself`);
      for (let j = 0; j < i; j++) if (gap(A, P[j]) < MIN_GAP / 3) issues.push(`${ch}: contours ${j} and ${i} cross or touch`);
      // TrueType fills by winding: outlines run clockwise and holes counter-clockwise, which must agree with nesting
      const depth = P.filter((B, j) => j !== i && Math.abs(area(B)) > Math.abs(area(A)) && inside(A[0], B)).length;
      if (area(A) < 0 !== (depth % 2 === 0)) issues.push(`${ch}: contour ${i} winds the wrong way for its depth ${depth}`);
    });
  }
  // pairs that come too close at their normal spacing
  const pairs = {};
  const inked = Object.keys(polys).filter((c) => polys[c].length);
  const boxes = Object.fromEntries(inked.map((c) => [c, box(polys[c])]));
  let worstAfter = Infinity;
  for (const a of inked)
    for (const b of inked) {
      const dx = chars[a][0];
      if (boxes[a].x1 + MIN_GAP <= boxes[b].x0 + dx) continue;
      let d = Infinity;
      for (const A of polys[a]) for (const B of polys[b]) d = Math.min(d, gap(A, B, dx));
      if (d >= MIN_GAP) continue;
      // push b along until it is MIN_GAP clear (the nearest approach may be at a slant, so step and check)
      let extra = Math.ceil(MIN_GAP - d);
      for (;;) {
        let e = Infinity;
        for (const A of polys[a]) for (const B of polys[b]) e = Math.min(e, gap(A, B, dx + extra));
        if (e >= MIN_GAP) {
          worstAfter = Math.min(worstAfter, e);
          break;
        }
        extra += 2;
      }
      pairs[a + b] = extra;
    }
  // a letter that reaches past its neighbour could meet the one after; check none reaches that far
  const reach = Math.max(...inked.map((c) => boxes[c].x1 - chars[c][0]));
  const back = Math.max(...inked.map((c) => -boxes[c].x0));
  const narrowest = Math.min(...Object.values(chars).map((e) => e[0]));
  if (reach + back + MIN_GAP >= narrowest) issues.push(`letters reach ${reach} + ${back} past their spacing, more than the narrowest letter (${narrowest})`);
  report.push(`${name}: ${Object.keys(chars).length} characters, ${shapes.size} shapes, ${Object.keys(pairs).length} pairs spaced further (closest after: ${worstAfter === Infinity ? "-" : worstAfter.toFixed(1)})`);
  if (issues.length) report.push(...issues.map((s) => `  ${name} ${s}`));

  out.push(`export const ${name.toUpperCase()}: FontData = {`);
  out.push(`  cap: ${cap},`);
  out.push(`  ascent: ${font.ascender},`);
  out.push(`  descent: ${font.descender},`);
  out.push("  shapes: {");
  for (const [k, v] of shapes) out.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  out.push("  },");
  out.push("  chars: {");
  for (const [k, v] of Object.entries(chars)) out.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  out.push("  },");
  out.push(`  pairs: ${JSON.stringify(pairs)},`);
  out.push("};");
  out.push("");
}
writeFileSync("src/sketch/fontData.gen.ts", out.join("\n"));
console.log(report.join("\n"));
