// The tree of boxes the wiring's distance queries use: it finds every box a scan of them all finds, for any number of
// boxes, and Solids.near answers with the same parts in the same order as before it had one.

import { describe, expect, it } from "vitest";
import type { V3 } from "../src/kernel/recipe";
import { BoxTree } from "../src/machine/harness/boxTree";
import { Solids } from "../src/machine/harness/solids";

/** A small, repeatable random sequence. */
function rand(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const meets = (b: { lo: V3; hi: V3 }, lo: V3, hi: V3, grow: number) =>
  !(b.lo[0] > hi[0] + grow || b.hi[0] < lo[0] - grow || b.lo[1] > hi[1] + grow || b.hi[1] < lo[1] - grow || b.lo[2] > hi[2] + grow || b.hi[2] < lo[2] - grow);

describe("BoxTree", () => {
  it("finds every box a scan finds, from none to many boxes", () => {
    const r = rand(7);
    for (const n of [0, 1, 3, 4, 5, 9, 20, 33, 100, 561, 2000]) {
      const boxes = Array.from({ length: n }, () => {
        const c: V3 = [r() * 500, r() * 300, r() * 200];
        // parts of every size, from a screw to a frame that spans the rest
        const s = r() < 0.05 ? 200 : r() * 20;
        return { lo: [c[0] - s * r(), c[1] - s * r(), c[2] - s * r()] as V3, hi: [c[0] + s * r(), c[1] + s * r(), c[2] + s * r()] as V3 };
      });
      const tree = new BoxTree(boxes);
      for (let q = 0; q < 300; q++) {
        const p: V3 = [r() * 520 - 10, r() * 320 - 10, r() * 220 - 10];
        const size = r() < 0.5 ? 0 : r() * 30;
        const hi: V3 = [p[0] + size, p[1] + size * r(), p[2] + size * r()];
        const grow = r() < 0.3 ? 0 : r() * 15;
        const want = boxes.flatMap((b, i) => (meets(b, p, hi, grow) ? [i] : []));
        const got = tree
          .query(p, hi, grow, [])
          .filter((i) => meets(boxes[i], p, hi, grow))
          .sort((a, b) => a - b);
        expect(got).toEqual(want);
      }
    }
  });

  it("gives Solids.near the same parts in the same order as looking at each", () => {
    const r = rand(11);
    const cube = (s: number) => {
      const p: number[] = [];
      for (let c = 0; c < 8; c++) p.push(c & 1 ? s : 0, c & 2 ? s : 0, c & 4 ? s : 0);
      return { positions: new Float32Array(p), indices: new Uint32Array([0, 1, 2, 1, 3, 2]) };
    };
    const geos = [cube(5), cube(40), cube(1)];
    const placed = Array.from({ length: 400 }, (_, i) => ({ geo: i % 3, m: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, r() * 600, r() * 400, r() * 300, 1], id: `p${i}` }));
    const many = new Solids(geos, placed);
    for (let q = 0; q < 400; q++) {
      const p: V3 = [r() * 600, r() * 400, r() * 300];
      const grow = r() * 25;
      const skip = (_: unknown, i: number) => i % 7 === 3;
      const want = many.items.flatMap((it, i) => (meets(it, p, p, grow) && !skip(it, i) ? [i] : []));
      expect(many.near(p, p, grow, skip)).toEqual(want);
    }
  });
});
