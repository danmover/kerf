// Shapes with a known drag, for checking the wind tunnel: the Ahmed body (Ahmed, Ramm and Faltin 1984), the bluff
// car-like body every vehicle aerodynamics code is compared on. Meshes are closed, outward facing, in mm, with x
// along the body from its nose, y across and z up from the floor.

import type { V3 } from "./geometry";

export interface Mesh {
  positions: Float32Array;
  indices: Uint32Array;
}

/** The Ahmed body's size, mm: length, width, height, the front edges' radius, the rear slant's length along x. */
export const AHMED = { L: 1044, W: 389, H: 288, R: 100, slant: 222, clearance: 50, stilt: 30 } as const;

/**
 * Measured drag coefficients of the Ahmed body on the frontal area W × H (0.112 m²) at 60 m/s, without the stilts,
 * by slant angle, read off Ahmed, Ramm and Faltin's drag curve (their figure 4) as comparisons quote it: 0.2875 at 25°
 * (the flow stays on part of the slant), 0.257 at 35° (it leaves the slant's top edge). Another tunnel measured 0.298
 * at 25° over a moving floor, so a model can hold to a few per cent of these at best.
 */
export const AHMED_CD: Record<number, number> = { 25: 0.2875, 35: 0.257 };

/** Triangles from quads and caps, each turned to face its own outward direction. */
class Builder {
  P: number[] = [];
  I: number[] = [];
  vert(p: V3): number {
    this.P.push(p[0], p[1], p[2]);
    return this.P.length / 3 - 1;
  }
  tri(a: number, b: number, c: number, out: V3) {
    const P = this.P;
    const u = [P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]];
    const v = [P[3 * c] - P[3 * a], P[3 * c + 1] - P[3 * a + 1], P[3 * c + 2] - P[3 * a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) this.I.push(a, c, b);
    else this.I.push(a, b, c);
  }
  quad(a: number, b: number, c: number, d: number, out: V3) {
    this.tri(a, b, c, out);
    this.tri(a, c, d, out);
  }
  mesh(): Mesh {
    return { positions: Float32Array.from(this.P), indices: Uint32Array.from(this.I) };
  }
}

/**
 * The Ahmed body with its rear slant at `slant` degrees: a box with the four front edges rounded (radius 100 mm, so
 * every section along it is a rectangle), sharp edges along it and round the base, standing 50 mm above the floor.
 * The slant takes the top's last 222 mm along x. Returns the body and, separately, its four 30 mm stilts down to
 * the floor (z = 0), whose drag the measurements leave out.
 */
export function ahmedBody(slant: number): { body: Mesh; stilts: Mesh } {
  const { L, W, H, R, clearance } = AHMED;
  const zc = clearance + H / 2;
  const xs = L - AHMED.slant;
  const t = Math.tan((slant * Math.PI) / 180);
  const stations: number[] = [];
  const n = 16;
  for (let k = 0; k <= n; k++) stations.push(R - R * Math.cos((k * Math.PI) / 2 / n));
  stations.push(xs, L);
  const b = new Builder();
  const rings = stations.map((x) => {
    const r = x < R ? Math.sqrt(Math.max(0, R * R - (R - x) * (R - x))) : R;
    const a = W / 2 - R + r;
    const h = H / 2 - R + r;
    const top = Math.min(zc + h, x > xs ? clearance + H - (x - xs) * t : Infinity);
    return [b.vert([x, -a, zc - h]), b.vert([x, a, zc - h]), b.vert([x, a, top]), b.vert([x, -a, top])];
  });
  for (let k = 0; k + 1 < rings.length; k++) {
    const [p, q] = [rings[k], rings[k + 1]];
    const x = stations[k + 1];
    b.quad(p[0], p[1], q[1], q[0], [0, 0, -1]);
    b.quad(p[1], p[2], q[2], q[1], [0, 1, 0]);
    b.quad(p[2], p[3], q[3], q[2], x > xs ? [t, 0, 1] : [0, 0, 1]);
    b.quad(p[3], p[0], q[0], q[3], [0, -1, 0]);
  }
  const [f, e] = [rings[0], rings[rings.length - 1]];
  b.quad(f[0], f[1], f[2], f[3], [-1, 0, 0]);
  b.quad(e[0], e[1], e[2], e[3], [1, 0, 0]);
  // the stilts: under the forebody's end and ahead of the slant, a little into the body so they join it
  const s = new Builder();
  const seg = 24;
  for (const x of [200, xs - 150])
    for (const y of [-W / 2 + 80, W / 2 - 80]) {
      const lo = [] as number[];
      const hi = [] as number[];
      for (let k = 0; k < seg; k++) {
        const a = (2 * Math.PI * k) / seg;
        const p: V3 = [x + (AHMED.stilt / 2) * Math.cos(a), y + (AHMED.stilt / 2) * Math.sin(a), 0];
        lo.push(s.vert(p));
        hi.push(s.vert([p[0], p[1], clearance + 5]));
      }
      const c0 = s.vert([x, y, 0]);
      const c1 = s.vert([x, y, clearance + 5]);
      for (let k = 0; k < seg; k++) {
        const k1 = (k + 1) % seg;
        const a = (2 * Math.PI * (k + 0.5)) / seg;
        s.quad(lo[k], lo[k1], hi[k1], hi[k], [Math.cos(a), Math.sin(a), 0]);
        s.tri(c0, lo[k1], lo[k], [0, 0, -1]);
        s.tri(c1, hi[k], hi[k1], [0, 0, 1]);
      }
    }
  return { body: b.mesh(), stilts: s.mesh() };
}
