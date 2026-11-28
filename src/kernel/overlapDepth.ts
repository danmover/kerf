// How deep two solids are into each other: the widest ball that fits inside their overlap.
//
// Volume says little about an overlap. A film a hundredth of a millimetre thick over a large face has more of it than
// a lug that stands two millimetres into a wall, and the film is how two parts drawn from rounded numbers touch while
// the lug stops them going together. What matters when the parts are made is how far one would have to give for the
// other, and that is the overlap's thickness where it is thickest: the diameter of the largest ball that fits inside.
//
// It is found the way a medial axis is, with balls that touch the surface on the inside: at each triangle of the
// overlap's mesh the widest ball touching the surface there with none of the surface inside it, and the widest of
// those are then moved to where they are widest. A flat film gives its thickness; a tube-shaped overlap (a shaft drawn
// larger than its hole) gives the wall of the tube, not its diameter; a block gives its smallest side.
//
// Nearly every overlap there is to measure is a film far thinner than anyone cares about, so the caller says how deep
// matters and each triangle is first asked one short question: does a ball that size fit here? Only where it does is
// the ball grown, a doubling at a time, and then shrunk onto what it met.

import { TriBVH } from "../mfg/bvh";

/** Triangles a ball is grown at: where more of them have room for one, they are sampled evenly. */
const MAX_SEATS = 4000;
/** The widest balls found at the triangles, each then moved to where it is widest. */
const CLIMBERS = 6;

/** Fourteen ways to try a move: along each axis and toward each corner, as unit directions. */
const WAYS: [number, number, number][] = [];
for (let x = -1; x <= 1; x++)
  for (let y = -1; y <= 1; y++)
    for (let z = -1; z <= 1; z++) {
      const l = Math.hypot(x, y, z);
      if (Math.abs(x) + Math.abs(y) + Math.abs(z) !== 2 && l > 0) WAYS.push([x / l, y / l, z / l]);
    }

/**
 * The diameter of the largest ball inside a closed mesh, mm (0 when the mesh has no inside to speak of).
 *
 * `limit`: the depth the caller cares about. An overlap no deeper than it is not measured closely: the answer is
 * then only some number at or under the limit, found with one short look at each triangle, which is what nearly every
 * overlap is (two faces a hundredth of a millimetre into each other).
 */
export function overlapDepth(positions: ArrayLike<number>, indices: ArrayLike<number>, limit = 0): number {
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
  // no ball is wider than the mesh's smallest side
  const most = Math.min(hi0 - lo0, hi1 - lo1, hi2 - lo2);
  if (most <= limit) return most;
  // the smallest ball looked for: half the limit across, or, with no limit, a speck beside the mesh
  const least = limit > 0 ? limit / 2 : 1e-5 * diag;
  const top = Math.max(least, most / 2);
  const hit = new Float64Array(4);
  // each triangle's middle and the way in, for those a ball of the least size fits at
  const seats: number[] = [];
  for (let i = 0; i < n; i++) {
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
    if (bvh.closest(cx - nx * least, cy - ny * least, cz - nz * least, least * (1 - 1e-7), hit) === Infinity) seats.push(cx, cy, cz, nx, ny, nz);
  }
  if (!seats.length) return Math.min(limit, 2 * least);
  // the widest balls so far: centre and radius, widest first
  const best: { c: [number, number, number]; r: number }[] = [];
  const step = Math.max(1, Math.ceil(seats.length / 6 / MAX_SEATS));
  for (let s = 0; s < seats.length; s += 6 * step) {
    const cx = seats[s],
      cy = seats[s + 1],
      cz = seats[s + 2],
      nx = seats[s + 3],
      ny = seats[s + 4],
      nz = seats[s + 5];
    // a ball touching the surface at the triangle's middle, on the inside: grown while nothing of the surface is in
    // it, then shrunk onto whatever it met
    let r = least;
    for (let grown = Math.min(2 * r, top); r < top; grown = Math.min(2 * r, top)) {
      if (bvh.closest(cx - nx * grown, cy - ny * grown, cz - nz * grown, grown * (1 - 1e-7), hit) === Infinity) {
        r = grown;
        continue;
      }
      let fits = grown;
      for (let it = 0; it < 48; it++) {
        const wx = cx - hit[0],
          wy = cy - hit[1],
          wz = cz - hit[2];
        // how far below the triangle's plane the point in the ball lies: the ball through it and touching the plane here
        const h = wx * nx + wy * ny + wz * nz;
        if (!(h > 1e-12)) break;
        const next = (wx * wx + wy * wy + wz * wz) / (2 * h);
        if (!(next < fits) || next <= r) break;
        fits = next;
        if (bvh.closest(cx - nx * fits, cy - ny * fits, cz - nz * fits, fits * (1 - 1e-7), hit) === Infinity) {
          r = fits;
          break;
        }
      }
      break;
    }
    if (best.length === CLIMBERS && r <= best[CLIMBERS - 1].r) continue;
    best.push({ c: [cx - nx * r, cy - ny * r, cz - nz * r], r });
    best.sort((a, b) => b.r - a.r);
    if (best.length > CLIMBERS) best.pop();
  }
  // a ball that touches at the middle of a triangle is rarely the widest there is (a cube's sits against the middles of
  // its faces, where no triangle's middle is): each is moved, a part of its radius at a time, to wherever it is wider
  let widest = 0;
  const far = 2 * diag;
  const done: { c: [number, number, number]; r: number }[] = [];
  // (a ball that found no more room stands for the others its size: they sit in the same film or slab)
  let stuck = 0;
  for (const b of best) {
    let [x, y, z] = b.c;
    // (well under the widest, a ball would have to grow by more than this moving does to matter)
    if (b.r < 0.6 * best[0].r || b.r <= stuck * (1 + 1e-6)) continue;
    // (one that starts inside a ball already found would only find it again)
    if (done.some((d) => b.r <= d.r && Math.hypot(x - d.c[0], y - d.c[1], z - d.c[2]) < d.r)) continue;
    // (a stray triangle wound the wrong way puts its ball outside the solid: left out)
    if (!bvh.contains(x, y, z)) continue;
    let r = bvh.closest(x, y, z, far, hit);
    if (r === Infinity) continue;
    const from = r;
    // the nearest of the surface to where the ball is now: straight away from it is the likeliest way to more room
    let nearX = hit[0],
      nearY = hit[1],
      nearZ = hit[2];
    let reach = r / 2;
    for (let it = 0; it < 48 && reach > 2e-3 * r; it++) {
      let better = r;
      let to: [number, number, number] | null = null;
      const look = (wx: number, wy: number, wz: number) => {
        const px = x + wx * reach,
          py = y + wy * reach,
          pz = z + wz * reach;
        // (no further from the surface than where it came from, plus the move)
        const d = bvh.closest(px, py, pz, (r + reach) * (1 + 1e-9), hit);
        if (d === Infinity || !(d > better * (1 + 1e-9))) return false;
        better = d;
        to = [px, py, pz];
        nearX = hit[0];
        nearY = hit[1];
        nearZ = hit[2];
        return true;
      };
      const ax = x - nearX,
        ay = y - nearY,
        az = z - nearZ;
      const al = Math.hypot(ax, ay, az);
      if (!(al > 1e-12 && look(ax / al, ay / al, az / al))) for (const w of WAYS) look(w[0], w[1], w[2]);
      if (to) {
        [x, y, z] = to as [number, number, number];
        r = better;
        reach = Math.min(reach, r / 2);
      } else reach /= 2;
    }
    if (r <= from * (1 + 1e-6)) stuck = Math.max(stuck, r);
    done.push({ c: [x, y, z], r });
    widest = Math.max(widest, r);
  }
  return 2 * widest;
}
