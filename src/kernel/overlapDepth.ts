// How deep two solids are into each other: the widest ball that fits inside their overlap.
//
// Volume says little about an overlap. A film a hundredth of a millimetre thick over a large face has more of it than
// a lug that stands two millimetres into a wall, and the film is how two parts drawn from rounded numbers touch while
// the lug stops them going together. What matters when the parts are made is how far one would have to give for the
// other, and that is the overlap's thickness where it is thickest: the diameter of the largest ball that fits inside.
//
// It is found the way a medial axis is, with shrinking balls: at each triangle of the overlap's mesh a ball touching
// the surface there, on the inside, is shrunk until none of the surface is inside it, and the widest of those are
// then moved to where they are widest. A flat film gives its thickness; a tube-shaped overlap (a shaft drawn larger
// than its hole) gives the wall of the tube, not its diameter; a block gives its smallest side.

import { TriBVH } from "../mfg/bvh";

/** Triangles looked at: a mesh with more is sampled evenly. */
const MAX_TRIS = 20000;
/** The widest balls found at the triangles, each then moved to where it is widest. */
const CLIMBERS = 8;

/** The 26 ways to a neighbouring cell, as unit directions. */
const WAYS: [number, number, number][] = [];
for (let x = -1; x <= 1; x++)
  for (let y = -1; y <= 1; y++)
    for (let z = -1; z <= 1; z++) {
      const l = Math.hypot(x, y, z);
      if (l > 0) WAYS.push([x / l, y / l, z / l]);
    }

/**
 * The diameter of the largest ball inside a closed mesh, mm (0 when the mesh has no inside to speak of).
 */
export function overlapDepth(positions: ArrayLike<number>, indices: ArrayLike<number>): number {
  const bvh = new TriBVH(positions, indices);
  const n = bvh.count;
  if (n < 4) return 0;
  const T = bvh.tris;
  // which way the triangles are wound: outward when the volume they enclose comes out positive
  let six = 0;
  let lo0 = Infinity,
    lo1 = Infinity,
    lo2 = Infinity,
    hi0 = -Infinity,
    hi1 = -Infinity,
    hi2 = -Infinity;
  for (let i = 0; i < n; i++) {
    const o = i * 9;
    six += T[o] * (T[o + 4] * T[o + 8] - T[o + 5] * T[o + 7]) - T[o + 1] * (T[o + 3] * T[o + 8] - T[o + 5] * T[o + 6]) + T[o + 2] * (T[o + 3] * T[o + 7] - T[o + 4] * T[o + 6]);
    for (let k = 0; k < 9; k += 3) {
      lo0 = Math.min(lo0, T[o + k]);
      hi0 = Math.max(hi0, T[o + k]);
      lo1 = Math.min(lo1, T[o + k + 1]);
      hi1 = Math.max(hi1, T[o + k + 1]);
      lo2 = Math.min(lo2, T[o + k + 2]);
      hi2 = Math.max(hi2, T[o + k + 2]);
    }
  }
  const out = six >= 0 ? 1 : -1;
  const diag = Math.hypot(hi0 - lo0, hi1 - lo1, hi2 - lo2);
  if (!(diag > 0)) return 0;
  const step = Math.max(1, Math.ceil(n / MAX_TRIS));
  // the widest balls so far: centre and radius, widest first
  const best: { c: [number, number, number]; r: number }[] = [];
  const hit = new Float64Array(4);
  for (let i = 0; i < n; i += step) {
    const o = i * 9;
    const ax = T[o + 3] - T[o],
      ay = T[o + 4] - T[o + 1],
      az = T[o + 5] - T[o + 2];
    const bx = T[o + 6] - T[o],
      by = T[o + 7] - T[o + 1],
      bz = T[o + 8] - T[o + 2];
    let nx = ay * bz - az * by,
      ny = az * bx - ax * bz,
      nz = ax * by - ay * bx;
    const twice = Math.hypot(nx, ny, nz);
    if (twice < 1e-14) continue;
    nx *= out / twice;
    ny *= out / twice;
    nz *= out / twice;
    const cx = (T[o] + T[o + 3] + T[o + 6]) / 3,
      cy = (T[o + 1] + T[o + 4] + T[o + 7]) / 3,
      cz = (T[o + 2] + T[o + 5] + T[o + 8]) / 3;
    // a ball touching the surface at the triangle's middle, on the inside: shrunk until nothing of the surface is in it
    let r = diag / 2;
    for (let it = 0; it < 48; it++) {
      const d = bvh.closest(cx - nx * r, cy - ny * r, cz - nz * r, r * (1 - 1e-7), hit);
      if (d === Infinity) break;
      const wx = cx - hit[0],
        wy = cy - hit[1],
        wz = cz - hit[2];
      // how far below the triangle's plane the point in the ball lies: the ball through it and touching the plane here
      const h = wx * nx + wy * ny + wz * nz;
      if (!(h > 1e-12)) {
        r = 0;
        break;
      }
      const next = (wx * wx + wy * wy + wz * wz) / (2 * h);
      if (!(next < r)) break;
      r = next;
    }
    if (!(r > 0)) continue;
    if (best.length === CLIMBERS && r <= best[CLIMBERS - 1].r) continue;
    best.push({ c: [cx - nx * r, cy - ny * r, cz - nz * r], r });
    best.sort((a, b) => b.r - a.r);
    if (best.length > CLIMBERS) best.pop();
  }
  // a ball that touches at the middle of a triangle is rarely the widest there is (a cube's sits against the middles of
  // its faces, where no triangle's middle is): each is moved, a part of its radius at a time, to wherever it is wider
  let widest = 0;
  const far = 2 * diag;
  for (const b of best) {
    let [x, y, z] = b.c;
    // (a stray triangle wound the wrong way puts its ball outside the solid: left out)
    if (!bvh.contains(x, y, z)) continue;
    let r = bvh.closest(x, y, z, far, hit);
    if (r === Infinity) continue;
    let reach = r / 2;
    for (let it = 0; it < 64 && reach > 1e-4 * r; it++) {
      let better = r;
      let to: [number, number, number] | null = null;
      for (const w of WAYS) {
        const d = bvh.closest(x + w[0] * reach, y + w[1] * reach, z + w[2] * reach, far, hit);
        if (d !== Infinity && d > better * (1 + 1e-9)) {
          better = d;
          to = [x + w[0] * reach, y + w[1] * reach, z + w[2] * reach];
        }
      }
      if (to) {
        [x, y, z] = to;
        r = better;
        reach = Math.min(reach, r / 2);
      } else reach /= 2;
    }
    widest = Math.max(widest, r);
  }
  return 2 * widest;
}
