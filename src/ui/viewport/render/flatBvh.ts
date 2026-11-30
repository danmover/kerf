// One BVH over a scene of shapes and their copies, put together from a BVH per shape (photoreal.ts). A shape's tree is
// built once, in its own frame (copies of a shape share it, and an edit rebuilds only the shapes it changed), on as
// many workers as there are shapes to build; here each copy's tree is put in place under a small tree of the copies.
// The layout is three-mesh-bvh's own (32 bytes a node: the box as 6 floats; a leaf's first triangle and count, or an
// inner node's right child and split axis; its left child follows it), "indirect": a leaf's triangles are a run of
// the indirect buffer, which names triangles of the merged geometry.

/** A shape's own tree: its nodes and its indirect buffer (the shape's own triangle numbers). */
export interface ShapeTree {
  root: ArrayBuffer;
  indirect: Uint32Array | Uint16Array;
}

export interface Placed {
  tree: ShapeTree;
  /** where the copy's triangles start in the merged geometry */
  triStart: number;
  /** the copy's world matrix (column-major, as three.js keeps it) */
  matrix: ArrayLike<number>;
}

const NODE = 32;
const LEAF = 0xffff;

/**
 * The box round a box carried by an affine matrix (Arvo's method), a hair larger so float rounding never leaves a
 * triangle outside it. `s`: min x y z, max x y z.
 */
export function placeBox(s: ArrayLike<number>, e: ArrayLike<number>, d: Float32Array, o: number) {
  for (let i = 0; i < 3; i++) {
    let lo = e[12 + i];
    let hi = lo;
    for (let j = 0; j < 3; j++) {
      const m = e[j * 4 + i];
      const a = m * s[j];
      const b = m * s[3 + j];
      if (a < b) {
        lo += a;
        hi += b;
      } else {
        lo += b;
        hi += a;
      }
    }
    const pad = (hi - lo) * 1e-6 + (Math.abs(lo) + Math.abs(hi)) * 1e-7 + 1e-9;
    d[o + i] = lo - pad;
    d[o + 3 + i] = hi + pad;
  }
}

const area = (b: ArrayLike<number>, o: number) => {
  const x = b[o + 3] - b[o];
  const y = b[o + 4] - b[o + 1];
  const z = b[o + 5] - b[o + 2];
  return x > 0 && y > 0 && z > 0 ? x * y + y * z + z * x : Math.max(0, x * y + y * z + z * x);
};

/** Where a copy's tree goes in the scene's: its first node, and its first place in the indirect buffer. */
interface Slot {
  copy: number;
  at: number;
  ind: number;
}

/** The trees of the copies, as one tree, and its indirect buffer. */
export function flatten(list: Placed[]): { root: ArrayBuffer; indirect: Uint32Array } {
  const steps = layOut(list);
  let r = steps.next();
  while (!r.done) r = steps.next();
  const plan = r.value;
  for (const slot of plan.slots) plan.putCopy(slot, 0, Infinity);
  return plan.done();
}

/** The same, a slice at a time: `check` is awaited every so many nodes (photoScene.ts's Slicer). */
export async function flattenInSlices(list: Placed[], check: () => Promise<void>): Promise<{ root: ArrayBuffer; indirect: Uint32Array }> {
  const steps = layOut(list);
  let r = steps.next();
  while (!r.done) {
    await check();
    r = steps.next();
  }
  const plan = r.value;
  const RUN = 32768;
  for (const slot of plan.slots) {
    const count = list[slot.copy].tree.root.byteLength / NODE;
    for (let from = 0; from < count; from += RUN) {
      plan.putCopy(slot, from, from + RUN);
      await check();
    }
  }
  return plan.done();
}

/** What layOut gives: where each copy's tree goes, putting one in (a run of its nodes at a time), and the whole. */
interface Plan {
  slots: Slot[];
  putCopy: (slot: Slot, from: number, to: number) => void;
  done: () => { root: ArrayBuffer; indirect: Uint32Array };
}

/** a range of copies at least this many long may stop for a slice after it is split: splitting one sorts it three times */
const SPLIT_RUN = 64;

/**
 * The scene's tree laid out: the small tree of the copies written, and where each copy's own tree goes in it (each
 * put in later by putCopy, a run of its nodes at a time). It yields now and then while the small tree is built
 * (thousands of copies take tens of milliseconds).
 */
function* layOut(list: Placed[]): Generator<void, Plan, void> {
  const n = list.length;
  if (!n) throw new Error("flatten: no shapes");
  const boxes = new Float64Array(n * 6);
  const one = new Float32Array(6);
  const cent = new Float64Array(n * 3);
  // the expected cost of going into a copy's tree: its depth, about
  const cost = new Float64Array(n);
  let nodes = n - 1;
  let tris = 0;
  for (let i = 0; i < n; i++) {
    const t = list[i].tree;
    if (t.root.byteLength % NODE) throw new Error("flatten: a shape's tree is not whole nodes");
    nodes += t.root.byteLength / NODE;
    tris += t.indirect.length;
    placeBox(new Float32Array(t.root, 0, 6), list[i].matrix, one, 0);
    for (let k = 0; k < 6; k++) boxes[i * 6 + k] = one[k];
    for (let k = 0; k < 3; k++) cent[i * 3 + k] = (one[k] + one[k + 3]) / 2;
    cost[i] = Math.log2(t.indirect.length + 1) + 1;
  }
  const buf = new ArrayBuffer(nodes * NODE);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  const u16 = new Uint16Array(buf);
  const indirect = new Uint32Array(tris);
  let at = 0;
  let ind = 0;

  // each copy's place, as the small tree is laid out; its nodes are put there later (putCopy)
  const slots: Slot[] = [];
  const placeCopy = (i: number) => {
    slots.push({ copy: i, at, ind });
    ind += list[i].tree.indirect.length;
    at += list[i].tree.root.byteLength / NODE;
  };
  /** The copy's nodes from `from` to `to` (its own numbering) in place, and with its first run its indirect buffer. */
  const putCopy = (slot: Slot, from: number, to: number) => {
    const { tree, triStart, matrix: e } = list[slot.copy];
    const sf = new Float32Array(tree.root);
    const su = new Uint32Array(tree.root);
    const sh = new Uint16Array(tree.root);
    const count = tree.root.byteLength / NODE;
    const base = slot.at * 8;
    // the world axis each of the copy's own axes mostly runs along (the split axis only orders the children)
    const axis = [0, 1, 2].map((a) => {
      const x = Math.abs(e[a * 4]);
      const y = Math.abs(e[a * 4 + 1]);
      const z = Math.abs(e[a * 4 + 2]);
      return x >= y && x >= z ? 0 : y >= z ? 1 : 2;
    });
    for (let j = from, end = Math.min(count, to); j < end; j++) {
      const s = j * 8;
      const d = base + s;
      placeBox(sf.subarray(s, s + 6), e, f32, d);
      if (sh[s * 2 + 15] === LEAF) {
        u32[d + 6] = su[s + 6] + slot.ind;
        u16[d * 2 + 14] = sh[s * 2 + 14];
        u16[d * 2 + 15] = LEAF;
      } else {
        u32[d + 6] = su[s + 6] + base;
        u32[d + 7] = axis[su[s + 7]] ?? 0;
      }
    }
    if (from) return;
    const loc = tree.indirect;
    for (let t = 0; t < loc.length; t++) indirect[slot.ind + t] = loc[t] + triStart;
    putDone++;
  };
  let putDone = 0;

  const order = Array.from({ length: n }, (_, i) => i);
  const tmp = new Float64Array(6);
  const boxOf = (lo: number, hi: number, out: Float64Array) => {
    out.fill(Infinity, 0, 3);
    out.fill(-Infinity, 3, 6);
    for (let k = lo; k < hi; k++) {
      const o = order[k] * 6;
      for (let a = 0; a < 3; a++) {
        if (boxes[o + a] < out[a]) out[a] = boxes[o + a];
        if (boxes[o + 3 + a] > out[3 + a]) out[3 + a] = boxes[o + 3 + a];
      }
    }
  };
  // the split of order[lo, hi) with the least surface-area cost, along any axis: [axis, where]; order is left sorted
  // along that axis
  const rb = new Float64Array(n * 6);
  const rc = new Float64Array(n + 1);
  const acc = new Float64Array(6);
  const bestSplit = (lo: number, hi: number): [number, number] => {
    let best = Infinity;
    let bestAxis = 0;
    let bestAt = (hi - lo) >> 1;
    const run = order.slice(lo, hi);
    const m = run.length;
    for (let a = 0; a < 3; a++) {
      run.sort((x, y) => cent[x * 3 + a] - cent[y * 3 + a]);
      // boxes and costs of every tail
      acc.fill(Infinity, 0, 3);
      acc.fill(-Infinity, 3, 6);
      rc[m] = 0;
      for (let k = m - 1; k >= 0; k--) {
        const o = run[k] * 6;
        for (let q = 0; q < 3; q++) {
          if (boxes[o + q] < acc[q]) acc[q] = boxes[o + q];
          if (boxes[o + 3 + q] > acc[3 + q]) acc[3 + q] = boxes[o + 3 + q];
        }
        for (let q = 0; q < 6; q++) rb[k * 6 + q] = acc[q];
        rc[k] = rc[k + 1] + cost[run[k]];
      }
      // and of every head, against its tail
      acc.fill(Infinity, 0, 3);
      acc.fill(-Infinity, 3, 6);
      let lc = 0;
      for (let k = 0; k < m - 1; k++) {
        const o = run[k] * 6;
        for (let q = 0; q < 3; q++) {
          if (boxes[o + q] < acc[q]) acc[q] = boxes[o + q];
          if (boxes[o + 3 + q] > acc[3 + q]) acc[3 + q] = boxes[o + 3 + q];
        }
        lc += cost[run[k]];
        const c = area(acc, 0) * lc + area(rb, (k + 1) * 6) * rc[k + 1];
        if (c < best) {
          best = c;
          bestAxis = a;
          bestAt = k + 1;
        }
      }
    }
    run.sort((x, y) => cent[x * 3 + bestAxis] - cent[y * 3 + bestAxis]);
    for (let q = 0; q < m; q++) order[lo + q] = run[q];
    return [bestAxis, lo + bestAt];
  };

  function* put(lo: number, hi: number): Generator<void, void, void> {
    if (hi - lo === 1) {
      placeCopy(order[lo]);
      return;
    }
    const me = at * 8;
    at++;
    boxOf(lo, hi, tmp);
    for (let k = 0; k < 6; k++) f32[me + k] = tmp[k];
    const [axis, mid] = bestSplit(lo, hi);
    u32[me + 7] = axis;
    if (hi - lo >= SPLIT_RUN) yield;
    yield* put(lo, mid);
    u32[me + 6] = at * 8;
    yield* put(mid, hi);
  }
  yield* put(0, n);
  if (at !== nodes || ind !== tris) throw new Error("flatten: the tree came out the wrong size");
  return {
    slots,
    putCopy,
    done: () => {
      if (putDone !== n) throw new Error("flatten: a copy's tree was left out");
      return { root: buf, indirect };
    },
  };
}
