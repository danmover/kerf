// Trying a fillet or chamfer on picked edges before making it (app/roundTrial.ts): each size built a step on from the
// part as it was, the largest size that builds, and the edges that stop one that doesn't. The kernel worker is stood
// in for by the kernel itself, in this process.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOC } from "./occt";

const h = vi.hoisted(() => ({ asked: [] as { key: string; prev: { key: string; ops: number } | null }[] }));
vi.mock("../src/kernel/client", async () => {
  const { buildStage } = await import("../src/kernel/stages");
  const none = () => undefined;
  return {
    kernel: {
      stage: (req: Parameters<typeof buildStage>[0]) => {
        h.asked.push({ key: req.key, prev: req.prev });
        return { promise: Promise.resolve().then(() => buildStage(req)), cancel: none };
      },
      onReset: none,
      subscribe: none,
    },
    detailKernel: { onReset: none, subscribe: none },
  };
});

import { dropStages } from "../src/kernel/stages";
import { recipeHash, type PartRecipe, type Sel } from "../src/kernel/recipe";
import { evaluate } from "../src/lang/evaluator";
import { faultyEdges, largestRound, largestSize, nearList, roundSource, tryRound, triedAlready, type RoundTrial } from "../src/app/roundTrial";
import type { Vec3 } from "../src/core/quickCommands";

beforeAll(async () => {
  await loadOC();
}, 120_000);

beforeEach(() => {
  dropStages();
  h.asked = [];
});

const near = (p: Vec3): Sel => ({ s: "near", p, r: 0.2 });

/** A 40 × 30 × 10 plate with the fillet on the given edges as its one step. */
function plate(edges: Sel, base: Partial<{ w: number; d: number; h: number }> = {}): RoundTrial {
  const recipe: PartRecipe = { base: { t: "box", w: 40, d: 30, h: 10, at: [0, 0, 0], r: 0, ...base }, ops: [{ op: "fillet", r: 1, edges }] };
  return { src: "", parts: [{ block: "plate", label: "Plate", recipe, at: 0, before: recipeHash({ ...recipe, ops: [] }) }] };
}

describe("the largest size, by halving", () => {
  it("finds a limit from below, rounded down", async () => {
    const tries: number[] = [];
    const max = await largestSize(
      async (r) => {
        tries.push(r);
        return r <= 4.37;
      },
      20,
      () => true,
    );
    // eight halvings come within 20/256 below 4.37, then a tenth down
    expect(max).toBe(4.2);
    expect(tries[0]).toBe(20);
    expect(tries.length).toBe(9);
  });

  it("gives the top when it builds, and none when nothing does", async () => {
    expect(await largestSize(async () => true, 12, () => true)).toBe(12);
    expect(await largestSize(async () => false, 12, () => true)).toBeNull();
    // stopped: no answer
    let n = 0;
    expect(await largestSize(async (r) => r < 3, 12, () => ++n < 3)).toBeNull();
  });
});

describe("trying a fillet on a real solid", () => {
  // an upright edge of the plate, at its +x +y corner; the plate is 10 high
  const corner = near([20, 15, 5]);

  it("builds a step on from the part as it was, and keeps each size", async () => {
    const t = plate(corner);
    const a = await tryRound(t, "fillet", 3);
    expect(a?.ok).toBe(true);
    if (!a?.ok) return;
    // the rounded face is new, and comes last
    const s = a.parts[0].stage;
    expect(s.changedFrom).toBeGreaterThan(0);
    expect(s.changedFrom).toBeLessThan(s.mesh.indices.length);
    expect(h.asked[0].prev).toEqual({ key: t.parts[0].before, ops: 0 });
    // the same size again is not built again
    const n = h.asked.length;
    expect((await tryRound(t, "fillet", 3))?.ok).toBe(true);
    expect(h.asked.length).toBe(n);
    expect(triedAlready(t, "fillet", 3)?.ok).toBe(true);
    expect(triedAlready(t, "fillet", 4)).toBeUndefined();
  });

  it("says why a size too big for the edge doesn't build, and finds the largest that does", async () => {
    // the edge's faces are 30 and 40 wide: a 35 mm round runs off the narrower one
    const t = plate(corner);
    const big = await tryRound(t, "fillet", 35);
    expect(big?.ok).toBe(false);
    if (big && !big.ok) expect(big.why).toMatch(/fillet/);
    const max = await largestRound(t, "fillet", 35, () => true);
    expect(max).not.toBeNull();
    expect(max!).toBeGreaterThan(20);
    expect(max!).toBeLessThanOrEqual(30);
    expect((await tryRound(t, "fillet", max!))?.ok).toBe(true);
  });

  it("finds the edge that stops a size, among several", async () => {
    // two edges along the top: a long one (40 wide face beside it) and a short one by the 30 wide side; at 12 mm the
    // top edges of a 10 high plate run off its sides, so both fail alone
    const both: Sel = { s: "or", a: [near([0, 15, 10]), near([20, 0, 10])] };
    const t = plate(both);
    expect((await tryRound(t, "fillet", 4))?.ok).toBe(true);
    const at12 = await tryRound(t, "fillet", 12);
    expect(at12?.ok).toBe(false);
    const bad = await faultyEdges(t, "fillet", 12, () => true);
    expect(bad).not.toBeNull();
    expect(bad![0].edges.length).toBeGreaterThan(0);
    // and a size that builds has none at fault
    expect(await faultyEdges(t, "fillet", 4, () => true)).toEqual([]);
  });

  it("tells a single bad edge from a good one", async () => {
    // a 3 mm thin plate: a top edge (its side 3 high) can't take a 5 mm round, an upright corner edge (its sides 30
    // and 40 wide) can
    const top: Vec3 = [0, 15, 3];
    const upright: Vec3 = [20, 15, 1.5];
    const t = plate({ s: "or", a: [near(top), near(upright)] }, { h: 3 });
    const bad = await faultyEdges(t, "fillet", 5, () => true);
    expect(bad).toEqual([{ block: "plate", edges: [top], alone: true }]);
  });
});

describe("the fillet's edges, from what the pick card writes", () => {
  it("reads the anchors back in order", () => {
    expect(nearList(near([1, 2, 3])).map((x) => x.p)).toEqual([[1, 2, 3]]);
    expect(nearList({ s: "or", a: [near([1, 0, 0]), near([0, 1, 0])] }).map((x) => x.p)).toEqual([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    expect(nearList("all")).toEqual([]);
  });

  it("writes the fillet into the source the way the card does", () => {
    const src = `design "t"\npart plate { material: "PETG" body box(40, 30, 10) }\n`;
    const model = evaluate(src);
    const made = roundSource(src, model, "fillet", 2, [{ block: "plate", edges: [[20, 15, 5]] }]);
    expect("src" in made).toBe(true);
    if (!("src" in made)) return;
    expect(made.src).toMatch(/fillet\(2, edges: near\(\(20, 15, 5\)/);
    const ops = made.model.parts[0].recipe.ops;
    expect(ops[ops.length - 1]).toMatchObject({ op: "fillet", r: 2 });
  });
});
