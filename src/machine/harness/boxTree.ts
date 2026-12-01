// A tree of axis-aligned boxes, for finding the ones near a point or a box. The wiring's distance queries looked at
// every part of the assembly in turn (560 placed solids on the robot dog) for each of the hundreds of thousands of
// points the router and the checks ask about. Plain arithmetic: it runs in the cable worker and in Node tests.

import type { V3 } from "../../kernel/recipe";

/** boxes in a leaf */
const LEAF = 4;

export class BoxTree {
  private lo: Float64Array;
  private hi: Float64Array;
  /** a node's children, or -1 for a leaf */
  private left: Int32Array;
  private right: Int32Array;
  /** a leaf's boxes: a run of `order` */
  private first: Int32Array;
  private count: Int32Array;
  private order: Int32Array;
  private nodes = 0;
  private stack: Int32Array;

  constructor(boxes: readonly { lo: V3; hi: V3 }[]) {
    const n = boxes.length;
    // (halving leaves runs of two to four, so there are fewer than n nodes)
    const cap = Math.max(1, 2 * n);
    this.lo = new Float64Array(cap * 3);
    this.hi = new Float64Array(cap * 3);
    this.left = new Int32Array(cap);
    this.right = new Int32Array(cap);
    this.first = new Int32Array(cap);
    this.count = new Int32Array(cap);
    this.order = Int32Array.from({ length: n }, (_, i) => i);
    const depth = n ? this.build(boxes, 0, n) : 0;
    this.stack = new Int32Array(depth + 2);
  }

  /** Make the node for boxes order[a..b) and the ones under it; returns how deep they go. */
  private build(boxes: readonly { lo: V3; hi: V3 }[], a: number, b: number): number {
    const node = this.nodes++;
    const o = node * 3;
    const { lo, hi, order } = this;
    for (let k = 0; k < 3; k++) {
      lo[o + k] = Infinity;
      hi[o + k] = -Infinity;
    }
    const cl: V3 = [Infinity, Infinity, Infinity];
    const ch: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = a; i < b; i++) {
      const bx = boxes[order[i]];
      for (let k = 0; k < 3; k++) {
        lo[o + k] = Math.min(lo[o + k], bx.lo[k]);
        hi[o + k] = Math.max(hi[o + k], bx.hi[k]);
        const c = bx.lo[k] + bx.hi[k];
        cl[k] = Math.min(cl[k], c);
        ch[k] = Math.max(ch[k], c);
      }
    }
    if (b - a <= LEAF) {
      this.left[node] = -1;
      this.first[node] = a;
      this.count[node] = b - a;
      return 1;
    }
    // halved at the middle box along the way their centres spread most
    const axis = ch[0] - cl[0] >= ch[1] - cl[1] && ch[0] - cl[0] >= ch[2] - cl[2] ? 0 : ch[1] - cl[1] >= ch[2] - cl[2] ? 1 : 2;
    const run = Array.from(order.subarray(a, b)).sort((p, q) => boxes[p].lo[axis] + boxes[p].hi[axis] - (boxes[q].lo[axis] + boxes[q].hi[axis]));
    order.set(run, a);
    const m = (a + b) >> 1;
    const dl = this.build(boxes, a, m);
    this.left[node] = node + 1;
    this.right[node] = this.nodes;
    const dr = this.build(boxes, m, b);
    return 1 + Math.max(dl, dr);
  }

  /**
   * Add to `out` every box that may come within `grow` of the box lo..hi: all that do, and some others from the same
   * leaves, so a caller tests each one it gets as it would have tested them all.
   */
  query(lo: V3, hi: V3, grow: number, out: number[]): number[] {
    if (!this.nodes) return out;
    const L = this.lo;
    const H = this.hi;
    const ax = lo[0] - grow,
      ay = lo[1] - grow,
      az = lo[2] - grow;
    const bx = hi[0] + grow,
      by = hi[1] + grow,
      bz = hi[2] + grow;
    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;
    while (sp) {
      const n = stack[--sp];
      const o = n * 3;
      if (L[o] > bx || H[o] < ax || L[o + 1] > by || H[o + 1] < ay || L[o + 2] > bz || H[o + 2] < az) continue;
      if (this.left[n] < 0) {
        for (let k = this.first[n], e = k + this.count[n]; k < e; k++) out.push(this.order[k]);
        continue;
      }
      stack[sp++] = this.right[n];
      stack[sp++] = this.left[n];
    }
    return out;
  }
}
