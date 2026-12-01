// Text in sketches (sketch/text.ts): the statement, where its letters stand, the regions they make (holes in an O,
// holes in a plate round them), copies, the editor's edits, and that the solids built from them have the area the
// sketch reports.

import { beforeAll, describe, expect, it } from "vitest";
import * as R from "replicad";
import { evaluate } from "../src/lang/evaluator";
import { buildPart } from "../src/kernel/build";
import { setTextOptions } from "../src/sketch/edits";
import { MONO, SANS } from "../src/sketch/fontData.gen";
import { missingChars, quoteText, textBox, textExtent, textOutlines, textSizeFor, type TextSpec } from "../src/sketch/text";
import type { V2 } from "../src/kernel/recipe";
import { initKernel } from "./helpers/kernel";

const design = (body: string) => `design "t"\n${body}\n`;
const run = (body: string) => evaluate(design(body));
const errors = (body: string) =>
  run(body)
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.message);
const sketch = (body: string) => {
  const m = run(body);
  expect(m.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
  return m.sketches[0];
};
const bounds = (pts: V2[]) => ({
  x0: Math.min(...pts.map((p) => p[0])),
  x1: Math.max(...pts.map((p) => p[0])),
  y0: Math.min(...pts.map((p) => p[1])),
  y1: Math.max(...pts.map((p) => p[1])),
});
const spec = (text: string, more: Partial<TextSpec> = {}): TextSpec => ({ text, size: 10, font: "sans", align: "center", angle: 0, ...more });

describe("sketch text", () => {
  it("draws its letters as regions, the inside of an R a hole, capitals as tall as its size", () => {
    const sk = sketch(`sketch s {\n  plane: XY\n  text t1 = (0, 0), "KERF", size: 5\n}`);
    const t = sk.curves.find((c) => c.id === "t1")!;
    expect(t).toMatchObject({ kind: "text", text: "KERF", size: 5, font: "sans", align: "center", angle: 0, pts: ["t1.at"] });
    expect(sk.profile.error).toBeUndefined();
    expect(sk.profile.regions.length).toBe(4);
    expect(sk.profile.regions.map((r) => r.holes.length).sort()).toEqual([0, 0, 0, 1]);
    expect(sk.profile.fills.every((f) => f.curves?.join() === "t1")).toBe(true);
    // the point stands in the middle of the line, halfway up the capitals
    const b = bounds(sk.profile.fills.flatMap((f) => f.outer));
    expect(b.y0).toBeCloseTo(-2.5, 6);
    expect(b.y1).toBeCloseTo(2.5, 6);
    expect(b.x0 + b.x1).toBeCloseTo(0, 6);
    expect(sk.profile.area).toBeGreaterThan(5);
  });

  it("stands its start or end at the point, and turns about it", () => {
    const left = textBox(spec("Kerf", { align: "left" }), [3, 4]);
    expect(bounds(left).x0).toBeCloseTo(3, 9);
    const right = textBox(spec("Kerf", { align: "right" }), [3, 4]);
    expect(bounds(right).x1).toBeCloseTo(3, 9);
    // a quarter turn: the line runs up the sketch
    const up = bounds(textBox(spec("KERF", { angle: 90 }), [0, 0]));
    const flat = textExtent(spec("KERF"));
    expect(up.y1 - up.y0).toBeCloseTo(flat.width, 6);
    expect(up.x1 - up.x0).toBeCloseTo(flat.height, 6);
    // a size is the height of the capitals, in either font
    expect(textExtent(spec("H", { size: 7 })).height).toBeCloseTo(7, 9);
    expect(textExtent(spec("H", { size: 7, font: "mono" })).height).toBeCloseTo(7, 9);
  });

  it("never lets two letters touch, accented and tight pairs included", () => {
    const tight = "ffjgjyy()AVAWAYTTff ÅÂÄ àéîïõû çñ ß Ø ¼½¾ #©%@";
    const sk = sketch(`sketch s {\n  text t1 = (0, 0), ${quoteText(tight)}, size: 3\n  text t2 = (0, -10), ${quoteText(tight)}, size: 3, font: "mono"\n}`);
    expect(sk.profile.error).toBeUndefined();
    expect(sk.profile.regions.length).toBeGreaterThan(70);
    // every printable ASCII and Latin-1 character is in both fonts
    for (const f of [SANS, MONO]) for (let c = 33; c < 256; c++) if (c < 127 || (c > 0xa0 && c !== 0xad)) expect(f.chars[String.fromCharCode(c)], String.fromCharCode(c)).toBeDefined();
  });

  it("leaves out characters the font lacks with a warning, and says what is wrong with the statement", () => {
    expect(missingChars("Größe €5 →", "sans")).toEqual(["€", "→"]);
    const m = run(`sketch s {\n  text t1 = (0, 0), "€5 → 6"\n}`);
    expect(m.diagnostics.find((d) => d.severity === "warning")?.message).toMatch(/no letter for "€", "→"; text t1 leaves them out/);
    expect(m.sketches[0].profile.regions.length).toBe(2);
    expect(errors(`sketch s {\n  text t1 = (0, 0), ""\n}`)[0]).toMatch(/no words/);
    expect(errors(`sketch s {\n  text t1 = (0, 0), "→"\n}`)[0]).toMatch(/no letters the sans font can draw/);
    expect(errors(`sketch s {\n  text t1 = (0, 0), 5\n}`)[0]).toMatch(/words in quotes/);
    expect(errors(`sketch s {\n  text t1 = (0, 0), "A", size: 0.2\n}`)[0]).toMatch(/at least 0.5 mm/);
    expect(errors(`sketch s {\n  text t1 = (0, 0), "A", font: "serif"\n}`)[0]).toMatch(/font: should be "sans" or "mono"/);
    expect(errors(`sketch s {\n  text t1 = (0, 0), "A", aling: "left"\n}`)[0]).toMatch(/did you mean "align:"/);
    expect(errors(`sketch s {\n  text t1 = (0, 0) "A"\n}`)[0]).toMatch(/words in quotes/);
  });

  it("cuts letters out of a plate round them, their insides left as islands", () => {
    const PLATE = `sketch s {
  plane: XY
  line l1 = (-30, -10) -> (30, -10)
  line l2 = l1.end -> (30, 10)
  line l3 = l2.end -> (-30, 10)
  line l4 = l3.end -> l1.start
  text t1 = (0, 0), "OB", size: 8
}`;
    const sk = sketch(PLATE);
    expect(sk.profile.error).toBeUndefined();
    // the plate with two letter-shaped holes, the inside of the O, and the two insides of the B
    expect(sk.profile.regions.length).toBe(4);
    const plate = sk.profile.fills.find((f) => f.curves?.includes("l1"))!;
    expect(plate.holes.length).toBe(2);
    // the islands are not the text's to name; the letters in the plate's holes are
    expect(sk.profile.fills.filter((f) => !f.curves?.length).length).toBe(3);
    expect(sk.profile.holeFills.map((f) => [f.curves, f.holes.length])).toEqual([
      [["t1"], 1],
      [["t1"], 2],
    ]);
    const letters = run(`${PLATE}\npart p { body extrude(s, 2, region: s.t1) }`);
    expect(letters.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const regions = (letters.parts[0].recipe.base as unknown as { regions: { holes: unknown[] }[] }).regions;
    expect(regions.map((r) => r.holes.length)).toEqual([1, 2]);
    // a letter across the plate's edge crosses it
    expect(sketch(`sketch s {\n  line l1 = (0, 0) -> (40, 0)\n  line l2 = l1.end -> (40, 20)\n  line l3 = l2.end -> (0, 20)\n  line l4 = l3.end -> l1.start\n  text t1 = (40.3, 10), "O", size: 8\n}`).profile.error?.message).toMatch(/t1 crosses l2|l2 crosses t1/);
  });

  it("is held by its point: dimensions and fixes move it, a pattern copies it, a mirror will not", () => {
    const sk = sketch(`sketch s {
  text t1 = (3, 3), "A1", size: 4, align: "left"
  hdistance origin, t1.at = 10
  vdistance origin, t1.at = 5
}`);
    const at = sk.points.find((p) => p.id === "t1.at")!;
    expect([at.x, at.y]).toEqual([10, 5]);
    expect(sk.curves.find((c) => c.id === "t1")!.status).toBe("defined");
    const row = sketch(`sketch s {\n  text t1 = (0, 0), "A", size: 4\n  pattern t1, count: 3, step: (10, 0)\n}`);
    expect(row.curves.filter((c) => c.kind === "text").map((c) => c.id)).toEqual(["t1", "t1_2", "t1_3"]);
    expect(row.profile.regions.length).toBe(3);
    const ring = sketch(`sketch s {\n  text t1 = (20, 0), "A", size: 4\n  pattern t1, count: 4, around: origin\n}`);
    expect(ring.curves.filter((c) => c.kind === "text").map((c) => c.angle)).toEqual([0, 90, 180, 270]);
    expect(errors(`sketch s {\n  text t1 = (5, 0), "A"\n  mirror t1, about: y_axis\n}`)[0]).toMatch(/mirrored letters read backwards/);
    expect(errors(`sketch s {\n  text t1 = (5, 0), "A"\n  offset t1, by: 1\n}`)[0]).toMatch(/t1 is text, which can't be offset/);
    expect(errors(`sketch s {\n  text t1 = (5, 0), "A"\n  point p = (0, 0)\n  coincident p, t1\n}`)[0]).toMatch(/t1\.at/);
  });

  it("gives the language its size and picks its letters as regions", () => {
    // the letters' height and width, and region: picking just the letters
    const m = run(`sketch s {\n  plane: XY\n  circle c1 = (40, 0), d: 10\n  text t1 = (0, 0), "AB", size: 6\n}\npart p { body extrude(s, s.t1.height + s.t1.width - s.t1.size, region: s.t1) }`);
    expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const recipe = JSON.stringify(m.parts[0].recipe);
    expect(recipe).not.toContain('"r":5');
    const ext = textExtent(spec("AB", { size: 6 }));
    expect(recipe).toContain(String(Math.round((ext.height + ext.width - 6) * 1e6) / 1e6).slice(0, 6));
  });

  it("writes new words and sizes into its statement", () => {
    const src = design(`sketch s {\n  text t1 = (0, 0), "A"\n}`);
    const t = evaluate(src).sketches[0].curves[0];
    const next = setTextOptions(src, t, { text: quoteText('Say "hi"'), size: "8", font: '"mono"' });
    expect(next).toContain('text t1 = (0, 0), "Say \\"hi\\"", size: 8, font: "mono"');
    const t2 = evaluate(next).sketches[0].curves[0];
    expect(t2).toMatchObject({ text: 'Say "hi"', size: 8, font: "mono" });
    expect(setTextOptions(next, t2, { size: "6" })).toContain(', size: 6, font: "mono"');
    // a first height that reads well at the zoom
    expect(textSizeFor(4.8)).toBe(5);
    expect(textSizeFor(0.5)).toBe(50);
  });

  it("outlines every letter as closed polylines along its curves", () => {
    const loops = textOutlines(spec("O"), [0, 0]);
    expect(loops.length).toBe(2);
    for (const l of loops) expect(l[0]).toEqual(l[l.length - 1]);
  });
});

describe("sketch text solids", () => {
  beforeAll(() => initKernel(), 60_000);

  it("extrudes letters to the area the sketch reports", () => {
    const m = run(`sketch s {\n  plane: XY\n  text t1 = (0, 0), "R8%", size: 6\n}\npart p { body extrude(s, 2) }`);
    expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const area = m.sketches[0].profile.area;
    const v = R.measureShapeVolumeProperties(buildPart(m.parts[0].recipe)).volume;
    expect(v).toBeCloseTo(area * 2, 1);
  });
});
