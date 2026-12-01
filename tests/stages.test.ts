// The feature tree's pictures: a part built a step at a time in the kernel (kernel/stages.ts), each stage marking the
// faces its step made, and the pictures drawn from those stages (ui/left/stageThumb.ts).

import { beforeAll, describe, expect, it } from "vitest";
import { loadOC } from "./occt";
import { buildStage, dropStages, type StageResult } from "../src/kernel/stages";
import { buildPartTo, meshShape } from "../src/kernel/build";
import type { PartOp, PartRecipe, V3 } from "../src/kernel/recipe";
import { bestCorner, CORNERS, renderThumb, type ThumbMesh } from "../src/kernel/stagePicture";

beforeAll(async () => {
  await loadOC();
}, 120_000);

// a 40 × 30 × 10 plate: its upright edges rounded, a hole through it, a boss on top
const base = { t: "box", w: 40, d: 30, h: 10, at: [0, 0, 0], r: 0 } as const;
const OPS: PartOp[] = [
  { op: "fillet", r: 3, edges: "vertical" },
  { op: "cut", shape: { t: "hole", d: 6, depth: 10, at: [-10, 0, 10], dir: [0, 0, -1] } },
  { op: "add", shape: { t: "cyl", d: 10, h: 8, at: [10, 0, 10], dir: [0, 0, 1] } },
];
const upTo = (n: number): PartRecipe => ({ base: { ...base, at: [0, 0, 0] }, ops: OPS.slice(0, n) });

/** The middle of each triangle the stage says its step made, with its normal (from the winding). */
function madeTriangles(s: StageResult): { c: V3; n: V3 }[] {
  const P = s.mesh.positions;
  const I = s.mesh.indices;
  const out: { c: V3; n: V3 }[] = [];
  for (let t = s.changedFrom; t + 2 < I.length; t += 3) {
    const a = I[t] * 3,
      b = I[t + 1] * 3,
      c = I[t + 2] * 3;
    const u: V3 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const v: V3 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const n: V3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n) || 1;
    out.push({ c: [(P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3], n: [n[0] / l, n[1] / l, n[2] / l] });
  }
  return out;
}

function stages(): StageResult[] {
  const out: StageResult[] = [];
  for (let k = 0; k <= OPS.length; k++) out.push(buildStage({ key: `s${k}`, recipe: upTo(k), prev: k ? { key: `s${k - 1}`, ops: k - 1 } : null, detail: false }));
  return out;
}

describe("stages: a part built a step at a time", () => {
  it("marks the faces each step made, and not the faces it only trimmed", () => {
    dropStages();
    const s = stages();
    // the body: all of it is new
    expect(s[0].changedFrom).toBe(0);
    expect(s[0].changedShare).toBe(1);

    // rounding the upright edges made four quarter-round faces at the corners; the sides it shortened are not new
    const fillets = madeTriangles(s[1]);
    expect(fillets.length).toBeGreaterThan(8);
    for (const t of fillets) {
      const corner = [Math.sign(t.c[0]) * 20, Math.sign(t.c[1]) * 15];
      // within the fillet's reach of a corner, and upright
      expect(Math.hypot(t.c[0] - corner[0], t.c[1] - corner[1])).toBeLessThan(3.2);
      expect(Math.abs(t.n[2])).toBeLessThan(0.05);
    }
    expect(s[1].changedShare).toBeGreaterThan(0.01);
    expect(s[1].changedShare).toBeLessThan(0.08);

    // the hole made its wall only: the top and bottom it goes through are the plate's, trimmed
    const hole = madeTriangles(s[2]);
    expect(hole.length).toBeGreaterThan(4);
    for (const t of hole) {
      expect(Math.hypot(t.c[0] + 10, t.c[1])).toBeGreaterThan(2.2);
      expect(Math.hypot(t.c[0] + 10, t.c[1])).toBeLessThan(3.05);
      expect(Math.abs(t.n[2])).toBeLessThan(0.05);
    }

    // the boss made its side and its top, above the plate; the plate's top under it is not new
    const boss = madeTriangles(s[3]);
    expect(boss.length).toBeGreaterThan(4);
    for (const t of boss) {
      expect(t.c[2]).toBeGreaterThan(9.99);
      expect(Math.hypot(t.c[0] - 10, t.c[1])).toBeLessThan(5.05);
    }
    expect(boss.some((t) => t.n[2] > 0.99 && Math.abs(t.c[2] - 18) < 1e-3)).toBe(true);
    expect(boss.some((t) => Math.abs(t.c[2] - 10) < 1e-3 && Math.abs(t.n[2]) > 0.9)).toBe(false);

    // the hole is still there and still not this step's
    expect(madeTriangles(s[3]).some((t) => Math.hypot(t.c[0] + 10, t.c[1]) < 3.05)).toBe(false);
  });

  it("carries on from the stage before, and gives what a build from scratch gives", () => {
    dropStages();
    const carried = stages();
    dropStages();
    // asked for the last stage alone: it builds the stage before itself to compare with
    const alone = buildStage({ key: "s3", recipe: upTo(3), prev: { key: "s2", ops: 2 }, detail: false });
    expect(alone.mesh.indices.length).toBe(carried[3].mesh.indices.length);
    expect(alone.changedFrom).toBe(carried[3].changedFrom);
    expect(alone.bbox[1][2]).toBeCloseTo(18, 5);
  });

  it("starts from a whole part built already, with its own hold on the solid", () => {
    dropStages();
    const carried = stages();
    dropStages();
    // the part up to its second step, as the worker's cache has it
    const whole = buildPartTo(upTo(2), 2);
    const mesh = meshShape(whole.shape, "preview");
    let asked = "";
    const s3 = buildStage({ key: "t3", recipe: upTo(3), prev: { key: "whole", ops: 2 }, detail: false, views: false }, (key) => {
      asked = key;
      return { so: whole, mesh };
    });
    expect(asked).toBe("whole");
    expect(s3.mesh.indices.length).toBe(carried[3].mesh.indices.length);
    expect(s3.changedFrom).toBe(carried[3].changedFrom);
    expect(s3.views).toBeNull();
    // the cache lets its solid go: the stage kept from it still carries on
    whole.shape.delete();
    const boss: PartOp = { op: "add", shape: { t: "cyl", d: 12, h: 4, at: [10, 0, 10], dir: [0, 0, 1] } };
    const again = buildStage({ key: "t3b", recipe: { ...upTo(3), ops: [...OPS.slice(0, 2), boss] }, prev: { key: "whole", ops: 2 }, detail: false });
    expect(again.changedShare).toBeGreaterThan(0);
    expect(again.bbox[1][2]).toBeCloseTo(14, 5);
  });
});

describe("stages: the pictures", () => {
  const thumb = (s: StageResult): ThumbMesh => ({ positions: s.mesh.positions, normals: s.mesh.normals, indices: s.mesh.indices, changedFrom: s.changedFrom });
  const look = { base: [0.6, 0.64, 0.7] as [number, number, number], accent: [0.43, 0.55, 1] as [number, number, number], ink: [0.04, 0.05, 0.08] as [number, number, number], mark: true };
  const box: [V3, V3] = [
    [-20, -15, 0],
    [20, 15, 18],
  ];

  it("draws the part, what the step made in the change colour, outlined, on a clear ground", () => {
    dropStages();
    const s = stages();
    const w = 88,
      h = 64;
    const px = renderThumb(thumb(s[3]), { dir: CORNERS[0], box }, look, w, h);
    expect(px.length).toBe(w * h * 4);
    let covered = 0,
      accent = 0,
      clear = 0;
    for (let i = 0; i < w * h; i++) {
      const a = px[i * 4 + 3];
      if (a === 0) clear++;
      if (a > 200) {
        covered++;
        // bluer than the grey part: the boss
        if (px[i * 4 + 2] > px[i * 4] + 40) accent++;
      }
    }
    expect(covered).toBeGreaterThan(w * h * 0.2);
    expect(clear).toBeGreaterThan(w * h * 0.15);
    expect(accent).toBeGreaterThan(20);
    // the corners of the picture are clear: the part is fitted inside a margin
    expect(px[3]).toBe(0);
    expect(px[(w * h - 1) * 4 + 3]).toBe(0);
  });

  it("chooses a corner from above that shows what each step made", () => {
    dropStages();
    const s = stages().map(thumb);
    const dir = bestCorner(s, box);
    expect(dir[2]).toBeGreaterThan(0);
    // a pocket cut up into the underside can only be seen from below
    const plate = { base: { ...base, at: [0, 0, 0] as V3 }, ops: [] as PartOp[] };
    const pocket: PartOp = { op: "cut", shape: { t: "hole", d: 12, depth: 5, at: [0, 0, 0], dir: [0, 0, 1] } };
    buildStage({ key: "p0", recipe: plate, prev: null, detail: false });
    const cut = buildStage({ key: "p1", recipe: { ...plate, ops: [pocket] }, prev: { key: "p0", ops: 0 }, detail: false });
    expect(cut.changedShare).toBeGreaterThan(0);
    expect(bestCorner([thumb(cut)], box)[2]).toBeLessThan(0);
  });

  it("draws quickly", () => {
    dropStages();
    const s = stages();
    const t0 = performance.now();
    for (let k = 0; k < 20; k++) renderThumb(thumb(s[3]), { dir: CORNERS[k % 4], box }, look, 88, 64);
    const per = (performance.now() - t0) / 20;
    expect(per).toBeLessThan(25);
  });
});
