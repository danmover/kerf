// Turns closed triangle meshes into a voxel grid with a fill fraction per
// cell. Rays are cast along +Z through each column at a few sub-sample
// positions; the length of each ray inside the solid gives the fill of every
// cell it crosses, exactly along Z and sampled across X and Y. Cells that are
// only partly inside keep a proportional stiffness, so walls that do not
// line up with the grid are not rounded to whole voxels.

export type V3 = [number, number, number];

export interface TriMesh {
  /** world-space vertex positions, xyz per vertex */
  positions: Float32Array | Float64Array;
  indices: Uint32Array;
}

export interface GridSpec {
  /** cell size, the same on every axis or per axis */
  h: number | V3;
  origin: V3;
  /** element counts along x, y, z */
  n: V3;
}

/** Per-cell fill fraction (0..1) of one mesh on a grid. */
export function voxelizeMesh(mesh: TriMesh, g: GridSpec, samples = 3): Float32Array {
  const [nx, ny, nz] = g.n;
  const fill = new Float32Array(nx * ny * nz);
  const b = voxelizeBox(mesh, g, samples);
  for (let k = 0; k < b.n[2]; k++)
    for (let j = 0; j < b.n[1]; j++)
      fill.set(b.fill.subarray(b.n[0] * (j + b.n[1] * k), b.n[0] * (j + 1 + b.n[1] * k)), b.lo[0] + nx * (b.lo[1] + j + ny * (b.lo[2] + k)));
  return fill;
}

/** A mesh's box of cells on a grid: its first cell on each axis and how many. */
export interface CellBox {
  lo: V3;
  n: V3;
}

/**
 * voxelizeMesh over the mesh's box of cells alone (a cell more each way: the grid's own cells outside it are empty),
 * cell (i, j, k) of the grid at fill[(i − lo[0]) + n[0]·((j − lo[1]) + n[1]·(k − lo[2]))]: a part of an assembly
 * takes the room and the time of its own size, not the whole grid's. Every number is voxelizeMesh's to the last bit
 * (each column's samples add up in the same order, in single precision).
 */
export function voxelizeBox(mesh: TriMesh, g: GridSpec, samples = 3): CellBox & { fill: Float32Array } {
  const [nx, ny, nz] = g.n;
  const [hx, hy, hz] = typeof g.h === "number" ? [g.h, g.h, g.h] : g.h;
  const [ox, oy, oz] = g.origin;
  const P = mesh.positions;
  const I = mesh.indices;
  const nt = I.length / 3;

  // the box: the cells under the mesh's bounds, a cell more each way (a hit can round a little past the bounds)
  const at = (v: number, o: number, h: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor((v - o) / h)));
  const lo: V3 = [nx, ny, nz],
    hi: V3 = [-1, -1, -1];
  for (let q = 0; q < nt; q++)
    for (let c = 0; c < 3; c++) {
      const v = 3 * I[3 * q + c];
      const ix = at(P[v], ox, hx, nx),
        iy = at(P[v + 1], oy, hy, ny),
        iz = at(P[v + 2], oz, hz, nz);
      if (ix < lo[0]) lo[0] = ix;
      if (ix > hi[0]) hi[0] = ix;
      if (iy < lo[1]) lo[1] = iy;
      if (iy > hi[1]) hi[1] = iy;
      if (iz < lo[2]) lo[2] = iz;
      if (iz > hi[2]) hi[2] = iz;
    }
  if (hi[0] < 0) return { lo: [0, 0, 0], n: [0, 0, 0], fill: new Float32Array(0) };
  for (let a = 0; a < 3; a++) {
    lo[a] = Math.max(0, lo[a] - 1);
    hi[a] = Math.min(g.n[a] - 1, hi[a] + 1);
  }
  const bn: V3 = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
  const fill = new Float32Array(bn[0] * bn[1] * bn[2]);

  // bin triangles by the grid columns their XY footprint overlaps
  const bins: number[][] = new Array(bn[0] * bn[1]);
  for (let t = 0; t < nt; t++) {
    const a = I[3 * t] * 3,
      b = I[3 * t + 1] * 3,
      c = I[3 * t + 2] * 3;
    // skip triangles seen edge-on from above: a vertical ray cannot cross them
    const area2 = (P[b] - P[a]) * (P[c + 1] - P[a + 1]) - (P[b + 1] - P[a + 1]) * (P[c] - P[a]);
    if (Math.abs(area2) < 1e-14) continue;
    const x0 = Math.min(P[a], P[b], P[c]),
      x1 = Math.max(P[a], P[b], P[c]);
    const y0 = Math.min(P[a + 1], P[b + 1], P[c + 1]),
      y1 = Math.max(P[a + 1], P[b + 1], P[c + 1]);
    const i0 = Math.max(0, Math.floor((x0 - ox) / hx)),
      i1 = Math.min(nx - 1, Math.floor((x1 - ox) / hx));
    const j0 = Math.max(0, Math.floor((y0 - oy) / hy)),
      j1 = Math.min(ny - 1, Math.floor((y1 - oy) / hy));
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const k = i - lo[0] + bn[0] * (j - lo[1]);
        (bins[k] ??= []).push(t);
      }
  }

  const s = Math.max(1, Math.round(samples));
  const w = 1 / (s * s * hz);
  // small irrational offsets so rays never run exactly along mesh edges or vertices
  const jx = 0.01371 * hx,
    jy = 0.02917 * hy;
  const hits: number[] = [];
  // a column's sums, as its cells take them (single precision, each sample's share added in turn)
  const col = new Float32Array(bn[2]);
  for (let j = lo[1]; j <= hi[1]; j++)
    for (let i = lo[0]; i <= hi[0]; i++) {
      const tris = bins[i - lo[0] + bn[0] * (j - lo[1])];
      if (!tris) continue;
      let kMin = bn[2],
        kMax = -1;
      for (let sy = 0; sy < s; sy++)
        for (let sx = 0; sx < s; sx++) {
          const x = ox + (i + (sx + 0.5) / s) * hx + jx / s;
          const y = oy + (j + (sy + 0.5) / s) * hy + jy / s;
          hits.length = 0;
          for (const t of tris) {
            const a = I[3 * t] * 3,
              b = I[3 * t + 1] * 3,
              c = I[3 * t + 2] * 3;
            const ax = P[a] - x,
              ay = P[a + 1] - y,
              bx = P[b] - x,
              by = P[b + 1] - y,
              cx = P[c] - x,
              cy = P[c + 1] - y;
            const w0 = bx * cy - by * cx;
            const w1 = cx * ay - cy * ax;
            const w2 = ax * by - ay * bx;
            if ((w0 < 0 || w1 < 0 || w2 < 0) && (w0 > 0 || w1 > 0 || w2 > 0)) continue;
            const sum = w0 + w1 + w2;
            if (Math.abs(sum) < 1e-18) continue;
            hits.push((w0 * P[a + 2] + w1 * P[b + 2] + w2 * P[c + 2]) / sum);
          }
          if (hits.length < 2) continue;
          sortSmall(hits);
          // even-odd rule: inside between consecutive pairs (an odd leftover means an open mesh; ignore it)
          for (let m = 0; m + 1 < hits.length; m += 2) {
            const z0 = hits[m] - oz,
              z1 = hits[m + 1] - oz;
            if (z1 <= z0) continue;
            const k0 = Math.max(0, Math.floor(z0 / hz)),
              k1 = Math.min(nz - 1, Math.floor(z1 / hz));
            for (let k = k0; k <= k1; k++) {
              const lo_ = Math.max(z0, k * hz),
                hi_ = Math.min(z1, (k + 1) * hz);
              if (hi_ > lo_) {
                const kk = k - lo[2];
                col[kk] += (hi_ - lo_) * w;
                if (kk < kMin) kMin = kk;
                if (kk > kMax) kMax = kk;
              }
            }
          }
        }
      for (let kk = kMin, e = i - lo[0] + bn[0] * (j - lo[1] + bn[1] * kMin); kk <= kMax; kk++, e += bn[0] * bn[1]) {
        fill[e] = col[kk] > 1 ? 1 : col[kk];
        col[kk] = 0;
      }
    }
  return { lo, n: bn, fill };
}

/** Sorts a few numbers in place, ascending (the order Array.prototype.sort with (p, q) => p − q gives them). */
function sortSmall(a: number[]) {
  for (let i = 1; i < a.length; i++) {
    const v = a[i];
    let j = i - 1;
    while (j >= 0 && a[j] > v) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = v;
  }
}

/** Enclosed volume of a closed mesh (divergence theorem); orientation-independent. */
export function meshVolume(mesh: TriMesh): number {
  const P = mesh.positions;
  const I = mesh.indices;
  let v = 0;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3,
      b = I[t + 1] * 3,
      c = I[t + 2] * 3;
    v += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return Math.abs(v / 6);
}

export function meshBounds(meshes: TriMesh[]): [V3, V3] {
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    const P = m.positions;
    for (let i = 0; i < P.length; i += 3)
      for (let k = 0; k < 3; k++) {
        if (P[i + k] < lo[k]) lo[k] = P[i + k];
        if (P[i + k] > hi[k]) hi[k] = P[i + k];
      }
  }
  return [lo, hi];
}

/** Box mesh helper (used by tests and as a reference shape). */
export function boxMesh(lo: V3, hi: V3): TriMesh {
  const p: number[] = [];
  for (let k = 0; k < 8; k++) p.push(k & 1 ? hi[0] : lo[0], k & 2 ? hi[1] : lo[1], k & 4 ? hi[2] : lo[2]);
  const f = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const idx: number[] = [];
  for (const [a, b, c, d] of f) idx.push(a, b, c, a, c, d);
  return { positions: new Float64Array(p), indices: new Uint32Array(idx) };
}

/** The squared distance from p to the triangle a, b, c (its nearest point: a corner, an edge or the inside). */
export function triangleDist2(p: V3, a: V3, b: V3, c: V3): number {
  const sub = (u: V3, v: V3): V3 => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const dot = (u: V3, v: V3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const ab = sub(b, a),
    ac = sub(c, a),
    ap = sub(p, a);
  const d1 = dot(ab, ap),
    d2 = dot(ac, ap);
  let q: V3;
  if (d1 <= 0 && d2 <= 0) q = a;
  else {
    const bp = sub(p, b);
    const d3 = dot(ab, bp),
      d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) q = b;
    else {
      const cp = sub(p, c);
      const d5 = dot(ab, cp),
        d6 = dot(ac, cp);
      if (d6 >= 0 && d5 <= d6) q = c;
      else {
        const vc = d1 * d4 - d3 * d2;
        const vb = d5 * d2 - d1 * d6;
        const va = d3 * d6 - d5 * d4;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          const v = d1 / (d1 - d3);
          q = [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]];
        } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
          const w = d2 / (d2 - d6);
          q = [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]];
        } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
          const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
          q = [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
        } else {
          const den = 1 / (va + vb + vc);
          const v = vb * den,
            w = vc * den;
          q = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
        }
      }
    }
  }
  const d = sub(p, q);
  return dot(d, d);
}

/**
 * Which way the faces near a point face, for the faces a set-up made in code names by its triangles (RegionSpec
 * "tris"): the sum of the normals (by area) of those of a mesh's triangles (by their indices) within `reach` of the
 * point, or null when none is. The triangles are sorted into cells `reach` wide or wider.
 */
export function nearTriangles(m: TriMesh, tris: ArrayLike<number>, reach: number): (p: V3) => V3 | null {
  const P = m.positions,
    I = m.indices;
  const cell = Math.max(2 * reach, 1e-9);
  const corner = (t: number, k: number): V3 => {
    const v = 3 * I[3 * t + k];
    return [P[v], P[v + 1], P[v + 2]];
  };
  const cells = new Map<string, number[]>();
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const c = [corner(t, 0), corner(t, 1), corner(t, 2)];
    const lo = [0, 1, 2].map((a) => Math.floor((Math.min(c[0][a], c[1][a], c[2][a]) - reach) / cell));
    const hi = [0, 1, 2].map((a) => Math.floor((Math.max(c[0][a], c[1][a], c[2][a]) + reach) / cell));
    for (let x = lo[0]; x <= hi[0]; x++)
      for (let y = lo[1]; y <= hi[1]; y++)
        for (let z = lo[2]; z <= hi[2]; z++) {
          const key = `${x},${y},${z}`;
          const list = cells.get(key);
          if (list) list.push(t);
          else cells.set(key, [t]);
        }
  }
  const r2 = reach * reach;
  return (p) => {
    const list = cells.get(`${Math.floor(p[0] / cell)},${Math.floor(p[1] / cell)},${Math.floor(p[2] / cell)}`);
    if (!list) return null;
    let n: V3 | null = null;
    for (const t of list) {
      const [a, b, c] = [corner(t, 0), corner(t, 1), corner(t, 2)];
      if (triangleDist2(p, a, b, c) > r2) continue;
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
        v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      n ??= [0, 0, 0];
      n[0] += (u[1] * v[2] - u[2] * v[1]) / 2;
      n[1] += (u[2] * v[0] - u[0] * v[2]) / 2;
      n[2] += (u[0] * v[1] - u[1] * v[0]) / 2;
    }
    return n;
  };
}
