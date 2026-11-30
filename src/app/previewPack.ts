// A design's look for the live previews on the home screen: its parts' shapes merged into one small mesh, in place and
// in their colours, packed into one buffer that is kept in this browser and drawn turning on the design's card.
//
// A big assembly has far more triangles than a card needs, so corners that fall in the same small cell of a grid
// are merged into one (vertex clustering), with the cell sized from the surface's area to land near the budget. A
// cell's corners take one place (so faces never crack apart), but keep a normal for each direction their faces look
// in, so a box's edges stay sharp while a round face stays smooth. Packing runs a slice at a time between frames
// (runSliced), so a large design never holds the page up.

import { noteWork } from "./stalls";

export interface PackPart {
  /** xyz, in the part's own frame */
  positions: ArrayLike<number>;
  normals?: ArrayLike<number> | null;
  index?: ArrayLike<number> | null;
  /** 4×4, column-major: the part's frame to the design's */
  matrix: ArrayLike<number>;
  /** sRGB, 0 to 1 */
  color: [number, number, number];
  /** 0 for a plastic, 1 for a bare metal */
  metal?: number;
}

export interface PreviewPack {
  /** the box the positions are spread over */
  min: [number, number, number];
  size: [number, number, number];
  /** xyz, from −32767 at min to 32767 at min + size */
  positions: Int16Array;
  /** xyz, ×127 */
  normals: Int8Array;
  /** rgb and how metal, 0 to 255 */
  colors: Uint8Array;
  index: Uint16Array | Uint32Array;
}

/** triangles a card's preview keeps at most: plenty for a card a few hundred pixels across */
export const PREVIEW_TRIANGLES = 24_000;

const MAGIC = 0x3156504b; // "KPV1"

/** Merge a design's parts into a preview of at most about `budget` triangles; yields now and then so it can be sliced. */
export function* packPreview(parts: PackPart[], budget = PREVIEW_TRIANGLES): Generator<void, PreviewPack> {
  // ---- the parts in the design's frame, their box and how much surface they have ----
  const world: { pos: Float32Array; nrm: Float32Array | null; idx: ArrayLike<number> | null; tris: number; part: PackPart }[] = [];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  let area = 0;
  let tris = 0;
  let work = 0;
  for (const part of parts) {
    const m = part.matrix;
    const n = Math.floor(part.positions.length / 3);
    if (!n) continue;
    const pos = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) {
      const x = part.positions[3 * v],
        y = part.positions[3 * v + 1],
        z = part.positions[3 * v + 2];
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      pos[3 * v] = wx;
      pos[3 * v + 1] = wy;
      pos[3 * v + 2] = wz;
      if (wx < lo[0]) lo[0] = wx;
      if (wy < lo[1]) lo[1] = wy;
      if (wz < lo[2]) lo[2] = wz;
      if (wx > hi[0]) hi[0] = wx;
      if (wy > hi[1]) hi[1] = wy;
      if (wz > hi[2]) hi[2] = wz;
      if (++work % 16384 === 0) yield;
    }
    let nrm: Float32Array | null = null;
    if (part.normals && part.normals.length >= n * 3) {
      // the inverse transpose of the frame's turn: a frame that stretches keeps its normals square to the faces
      const inv = normalMatrix(m);
      nrm = new Float32Array(n * 3);
      for (let v = 0; v < n; v++) {
        const x = part.normals[3 * v],
          y = part.normals[3 * v + 1],
          z = part.normals[3 * v + 2];
        const a = inv[0] * x + inv[3] * y + inv[6] * z;
        const b = inv[1] * x + inv[4] * y + inv[7] * z;
        const c = inv[2] * x + inv[5] * y + inv[8] * z;
        const l = Math.hypot(a, b, c) || 1;
        nrm[3 * v] = a / l;
        nrm[3 * v + 1] = b / l;
        nrm[3 * v + 2] = c / l;
        if (++work % 16384 === 0) yield;
      }
    }
    const idx = part.index && part.index.length >= 3 ? part.index : null;
    const t = idx ? Math.floor(idx.length / 3) : Math.floor(n / 3);
    for (let k = 0; k < t; k++) {
      const a = idx ? idx[3 * k] : 3 * k,
        b = idx ? idx[3 * k + 1] : 3 * k + 1,
        c = idx ? idx[3 * k + 2] : 3 * k + 2;
      area += triArea(pos, a, b, c);
      if (++work % 16384 === 0) yield;
    }
    tris += t;
    world.push({ pos, nrm, idx, tris: t, part });
  }
  if (!world.length) return { min: [0, 0, 0], size: [1, 1, 1], positions: new Int16Array(0), normals: new Int8Array(0), colors: new Uint8Array(0), index: new Uint16Array(0) };
  const min: [number, number, number] = [lo[0], lo[1], lo[2]];
  const size: [number, number, number] = [Math.max(hi[0] - lo[0], 1e-6), Math.max(hi[1] - lo[1], 1e-6), Math.max(hi[2] - lo[2], 1e-6)];

  // ---- merged, or as they are when they are small enough already ----
  let out: Merged;
  if (tris <= budget) out = yield* asIs(world);
  else {
    // a cell about the size of an output triangle's legs: area / budget per triangle, half a square each
    let cell = Math.sqrt((2 * area) / budget);
    out = yield* cluster(world, min, cell);
    for (let tries = 0; tries < 3 && out.index.length / 3 > budget * 1.25; tries++) {
      cell *= Math.sqrt(out.index.length / 3 / budget) * 1.05;
      out = yield* cluster(world, min, cell);
    }
    // a CAD mesh puts a few long triangles on each flat face, so its area guesses the cells too big: a design of
    // plates, gears and small parts comes out far under the budget. Finer cells then, keeping the finest that fits.
    const finest = Math.max(size[0], size[1], size[2]) / 100_000;
    for (let tries = 0; tries < 3 && out.index.length / 3 < budget * 0.6 && cell > finest; tries++) {
      const finer = Math.max(finest, cell * Math.max(0.3, Math.sqrt(out.index.length / 3 / budget)));
      const next = yield* cluster(world, min, finer);
      if (next.index.length / 3 > budget * 1.25) break;
      cell = finer;
      out = next;
    }
  }

  // ---- packed small ----
  const nv = out.pos.length / 3;
  const positions = new Int16Array(nv * 3);
  const normals = new Int8Array(nv * 3);
  for (let v = 0; v < nv; v++)
    for (let d = 0; d < 3; d++) {
      positions[3 * v + d] = Math.max(-32767, Math.min(32767, Math.round(((out.pos[3 * v + d] - min[d]) / size[d]) * 65534 - 32767)));
      normals[3 * v + d] = Math.max(-127, Math.min(127, Math.round(out.nrm[3 * v + d] * 127)));
    }
  const index = nv < 65536 ? Uint16Array.from(out.index) : Uint32Array.from(out.index);
  return { min, size, positions, normals, colors: out.col, index };
}

interface Merged {
  pos: Float32Array;
  nrm: Float32Array;
  col: Uint8Array;
  index: number[];
}

function colorBytes(part: PackPart): [number, number, number, number] {
  const c = part.color.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255));
  return [c[0], c[1], c[2], Math.round(Math.max(0, Math.min(1, part.metal ?? 0)) * 255)];
}

/** The parts' own corners and triangles, with face normals where they came without any. */
function* asIs(world: { pos: Float32Array; nrm: Float32Array | null; idx: ArrayLike<number> | null; part: PackPart }[]): Generator<void, Merged> {
  let nv = 0;
  for (const w of world) nv += w.pos.length / 3;
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  const col = new Uint8Array(nv * 4);
  const index: number[] = [];
  let base = 0;
  let work = 0;
  for (const w of world) {
    const n = w.pos.length / 3;
    pos.set(w.pos, base * 3);
    if (w.nrm) nrm.set(w.nrm, base * 3);
    const c = colorBytes(w.part);
    for (let v = 0; v < n; v++) col.set(c, (base + v) * 4);
    const t = w.idx ? Math.floor(w.idx.length / 3) : Math.floor(n / 3);
    for (let k = 0; k < t; k++) {
      const a = w.idx ? w.idx[3 * k] : 3 * k,
        b = w.idx ? w.idx[3 * k + 1] : 3 * k + 1,
        cc = w.idx ? w.idx[3 * k + 2] : 3 * k + 2;
      index.push(base + a, base + b, base + cc);
      if (!w.nrm) {
        const f = faceNormal(w.pos, a, b, cc);
        for (const q of [a, b, cc]) for (let d = 0; d < 3; d++) nrm[(base + q) * 3 + d] = f[d];
      }
      if (++work % 16384 === 0) yield;
    }
    base += n;
  }
  return { pos, nrm, col, index };
}

/** Corners in the same cell of a grid of `cell` merged into one place, with one normal for each way their faces look. */
function* cluster(world: { pos: Float32Array; nrm: Float32Array | null; idx: ArrayLike<number> | null; part: PackPart }[], min: [number, number, number], cell: number): Generator<void, Merged> {
  const cellPos: number[] = [];
  const cellCount: number[] = [];
  const repCell: number[] = [];
  const repNrm: number[] = [];
  const repCol: number[] = [];
  const index: number[] = [];
  let work = 0;
  const inv = 1 / cell;
  for (const w of world) {
    // a part's corners merge only with its own, so each keeps its colour
    const cells = new Map<number, number>();
    const reps = new Map<number, number>();
    const n = w.pos.length / 3;
    const vRep = new Int32Array(n);
    const c = colorBytes(w.part);
    // face normals summed onto each corner, for parts without normals of their own
    let fn: Float32Array | null = null;
    const t = w.idx ? Math.floor(w.idx.length / 3) : Math.floor(n / 3);
    if (!w.nrm) {
      fn = new Float32Array(n * 3);
      for (let k = 0; k < t; k++) {
        const a = w.idx ? w.idx[3 * k] : 3 * k,
          b = w.idx ? w.idx[3 * k + 1] : 3 * k + 1,
          cc = w.idx ? w.idx[3 * k + 2] : 3 * k + 2;
        const f = faceNormal(w.pos, a, b, cc);
        for (const q of [a, b, cc]) for (let d = 0; d < 3; d++) fn[q * 3 + d] += f[d];
        if (++work % 16384 === 0) yield;
      }
    }
    const nrmOf = w.nrm ?? fn!;
    for (let v = 0; v < n; v++) {
      const x = w.pos[3 * v],
        y = w.pos[3 * v + 1],
        z = w.pos[3 * v + 2];
      const ix = Math.floor((x - min[0]) * inv),
        iy = Math.floor((y - min[1]) * inv),
        iz = Math.floor((z - min[2]) * inv);
      // unique for up to 2^17 cells along each side (the finest cell is a 100 000th of the design), within 2^53
      const key = (ix * 131072 + iy) * 131072 + iz;
      let ci = cells.get(key);
      if (ci === undefined) {
        ci = cellCount.length;
        cells.set(key, ci);
        cellPos.push(0, 0, 0);
        cellCount.push(0);
      }
      cellPos[3 * ci] += x;
      cellPos[3 * ci + 1] += y;
      cellPos[3 * ci + 2] += z;
      cellCount[ci]++;
      const nx = nrmOf[3 * v],
        ny = nrmOf[3 * v + 1],
        nz = nrmOf[3 * v + 2];
      const l = Math.hypot(nx, ny, nz) || 1;
      const bucket = band(nx / l) * 9 + band(ny / l) * 3 + band(nz / l);
      const rk = ci * 27 + bucket;
      let ri = reps.get(rk);
      if (ri === undefined) {
        ri = repCell.length;
        reps.set(rk, ri);
        repCell.push(ci);
        repNrm.push(0, 0, 0);
        repCol.push(c[0], c[1], c[2], c[3]);
      }
      repNrm[3 * ri] += nx / l;
      repNrm[3 * ri + 1] += ny / l;
      repNrm[3 * ri + 2] += nz / l;
      vRep[v] = ri;
      if (++work % 16384 === 0) yield;
    }
    for (let k = 0; k < t; k++) {
      const a = vRep[w.idx ? w.idx[3 * k] : 3 * k],
        b = vRep[w.idx ? w.idx[3 * k + 1] : 3 * k + 1],
        cc = vRep[w.idx ? w.idx[3 * k + 2] : 3 * k + 2];
      // two corners in one cell: the triangle has shrunk to nothing
      if (repCell[a] !== repCell[b] && repCell[b] !== repCell[cc] && repCell[a] !== repCell[cc]) index.push(a, b, cc);
      if (++work % 16384 === 0) yield;
    }
  }
  const nr = repCell.length;
  const pos = new Float32Array(nr * 3);
  const nrm = new Float32Array(nr * 3);
  for (let r = 0; r < nr; r++) {
    const ci = repCell[r];
    const k = cellCount[ci];
    for (let d = 0; d < 3; d++) pos[3 * r + d] = cellPos[3 * ci + d] / k;
    const l = Math.hypot(repNrm[3 * r], repNrm[3 * r + 1], repNrm[3 * r + 2]) || 1;
    for (let d = 0; d < 3; d++) nrm[3 * r + d] = repNrm[3 * r + d] / l;
  }
  return { pos, nrm, col: Uint8Array.from(repCol), index };
}

/** which of three bands a normal's component falls in: well below, about level, well above (22° either side) */
const band = (x: number) => (x > 0.38 ? 2 : x < -0.38 ? 0 : 1);

function triArea(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[3 * b] - p[3 * a],
    uy = p[3 * b + 1] - p[3 * a + 1],
    uz = p[3 * b + 2] - p[3 * a + 2];
  const vx = p[3 * c] - p[3 * a],
    vy = p[3 * c + 1] - p[3 * a + 1],
    vz = p[3 * c + 2] - p[3 * a + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

function faceNormal(p: Float32Array, a: number, b: number, c: number): [number, number, number] {
  const ux = p[3 * b] - p[3 * a],
    uy = p[3 * b + 1] - p[3 * a + 1],
    uz = p[3 * b + 2] - p[3 * a + 2];
  const vx = p[3 * c] - p[3 * a],
    vy = p[3 * c + 1] - p[3 * a + 1],
    vz = p[3 * c + 2] - p[3 * a + 2];
  const x = uy * vz - uz * vy,
    y = uz * vx - ux * vz,
    z = ux * vy - uy * vx;
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

/** the inverse transpose of a 4×4's upper 3×3 (column-major in, column-major 3×3 out) */
function normalMatrix(m: ArrayLike<number>): number[] {
  const a = m[0],
    b = m[1],
    c = m[2],
    d = m[4],
    e = m[5],
    f = m[6],
    g = m[8],
    h = m[9],
    i = m[10];
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C || 1;
  // the cofactor matrix over the determinant is the inverse transpose
  return [A / det, B / det, C / det, -(b * i - c * h) / det, (a * i - c * g) / det, -(a * h - b * g) / det, (b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det];
}

// ---------- one buffer ----------

const pad4 = (n: number) => (n + 3) & ~3;

/** The pack as one buffer, to keep. */
export function encodePack(p: PreviewPack): ArrayBuffer {
  const nv = p.positions.length / 3;
  const ni = p.index.length;
  const ib = p.index instanceof Uint16Array ? 2 : 4;
  const head = 48;
  const bytes = head + pad4(nv * 6) + pad4(nv * 3) + nv * 4 + ni * ib;
  const buf = new ArrayBuffer(bytes);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, nv, true);
  dv.setUint32(8, ni, true);
  dv.setUint32(12, ib, true);
  for (let d = 0; d < 3; d++) {
    dv.setFloat32(16 + 4 * d, p.min[d], true);
    dv.setFloat32(28 + 4 * d, p.size[d], true);
  }
  let o = head;
  new Int16Array(buf, o, nv * 3).set(p.positions);
  o += pad4(nv * 6);
  new Int8Array(buf, o, nv * 3).set(p.normals);
  o += pad4(nv * 3);
  new Uint8Array(buf, o, nv * 4).set(p.colors);
  o += nv * 4;
  if (ib === 2) new Uint16Array(buf, o, ni).set(p.index);
  else new Uint32Array(buf, o, ni).set(p.index);
  return buf;
}

/** A kept pack read back; null when it is not one. */
export function decodePack(buf: ArrayBuffer): PreviewPack | null {
  if (buf.byteLength < 48) return null;
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) return null;
  const nv = dv.getUint32(4, true);
  const ni = dv.getUint32(8, true);
  const ib = dv.getUint32(12, true);
  const head = 48;
  if (buf.byteLength !== head + pad4(nv * 6) + pad4(nv * 3) + nv * 4 + ni * ib || (ib !== 2 && ib !== 4)) return null;
  const min: [number, number, number] = [0, 1, 2].map((d) => dv.getFloat32(16 + 4 * d, true)) as [number, number, number];
  const size: [number, number, number] = [0, 1, 2].map((d) => dv.getFloat32(28 + 4 * d, true)) as [number, number, number];
  let o = head;
  const positions = new Int16Array(buf, o, nv * 3);
  o += pad4(nv * 6);
  const normals = new Int8Array(buf, o, nv * 3);
  o += pad4(nv * 3);
  const colors = new Uint8Array(buf, o, nv * 4);
  o += nv * 4;
  const index = ib === 2 ? new Uint16Array(buf, o, ni) : new Uint32Array(buf, o, ni);
  return { min, size, positions, normals, colors, index };
}

// ---------- a slice at a time ----------

/** Run a sliced job a few milliseconds at a time, in the gaps between frames. */
export function runSliced<T>(job: Generator<void, T>, sliceMs = 5): Promise<T> {
  return new Promise((resolve, reject) => {
    const step = () => {
      const t0 = performance.now();
      try {
        for (;;) {
          const r = job.next();
          if (r.done) return resolve(r.value);
          if (performance.now() - t0 > sliceMs) break;
        }
      } catch (e) {
        return reject(e);
      } finally {
        noteWork("the home screen's live preview of the design, packed a slice at a time", t0);
      }
      later(step);
    };
    later(step);
  });
}

const later = (f: () => void) => {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(f, { timeout: 200 });
  else setTimeout(f, 0);
};

/** Run a sliced job straight through (tests, and workers). */
export function runNow<T>(job: Generator<void, T>): T {
  for (;;) {
    const r = job.next();
    if (r.done) return r.value;
  }
}
