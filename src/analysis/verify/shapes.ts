// Shapes for the verification cases (analysis/verify/cases): meshes whose faces are known by name, the triangles of
// each, so a case can hold and load exactly the faces its benchmark names ("tris" regions).

import type { TriMesh, V3 } from "../fe/voxel";

export type V2 = [number, number];

export interface Shape {
  mesh: TriMesh;
  /** each named face's triangles */
  faces: Record<string, number[]>;
}

/** A mesh made face by face: each triangle is turned to face `out`, the way out of the solid there. */
class Builder {
  private P: number[] = [];
  private T: number[] = [];
  faces: Record<string, number[]> = {};
  point(p: V3): number {
    this.P.push(p[0], p[1], p[2]);
    return this.P.length / 3 - 1;
  }
  tri(face: string, a: number, b: number, c: number, out: V3) {
    const P = this.P;
    const u = [P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]];
    const v = [P[3 * c] - P[3 * a], P[3 * c + 1] - P[3 * a + 1], P[3 * c + 2] - P[3 * a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) this.T.push(a, c, b);
    else this.T.push(a, b, c);
    (this.faces[face] ??= []).push(this.T.length / 3 - 1);
  }
  /** a quad a b c d (in order round it) as two triangles */
  quad(face: string, a: V3, b: V3, c: V3, d: V3, out: V3) {
    const [i, j, k, l] = [a, b, c, d].map((p) => this.point(p));
    this.tri(face, i, j, k, out);
    this.tri(face, i, k, l, out);
  }
  done(): Shape {
    return { mesh: { positions: new Float64Array(this.P), indices: new Uint32Array(this.T) }, faces: this.faces };
  }
}

const sub2 = (a: V2, b: V2): V2 => [a[0] - b[0], a[1] - b[1]];

/**
 * A flat plate between two curves in XY, z0 to z1 thick: inner[i] to outer[i] across it, i = 0..n along it. Its faces:
 * "inner" and "outer" (the curves' sides; outer segments can be named one by one), "start" and "end" (the sides at
 * i = 0 and i = n), "top" and "bottom".
 */
export function stripPlate(inner: V2[], outer: V2[], z0: number, z1: number, outerName: (i: number) => string = () => "outer"): Shape {
  const n = inner.length - 1;
  const b = new Builder();
  const at = (p: V2, z: number): V3 => [p[0], p[1], z];
  const mid = (i: number): V2 => [(inner[i][0] + outer[i][0]) / 2, (inner[i][1] + outer[i][1]) / 2];
  for (let i = 0; i < n; i++) {
    const [a, c] = [inner[i], inner[i + 1]];
    const [o, q] = [outer[i], outer[i + 1]];
    b.quad("top", at(a, z1), at(o, z1), at(q, z1), at(c, z1), [0, 0, 1]);
    b.quad("bottom", at(a, z0), at(o, z0), at(q, z0), at(c, z0), [0, 0, -1]);
    const across = sub2([(o[0] + q[0]) / 2, (o[1] + q[1]) / 2], [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2]);
    b.quad("inner", at(a, z0), at(c, z0), at(c, z1), at(a, z1), [-across[0], -across[1], 0]);
    b.quad(outerName(i), at(o, z0), at(q, z0), at(q, z1), at(o, z1), [across[0], across[1], 0]);
  }
  const s = sub2(mid(1), mid(0));
  b.quad("start", at(inner[0], z0), at(outer[0], z0), at(outer[0], z1), at(inner[0], z1), [-s[0], -s[1], 0]);
  const e = sub2(mid(n), mid(n - 1));
  b.quad("end", at(inner[n], z0), at(outer[n], z0), at(outer[n], z1), at(inner[n], z1), [e[0], e[1], 0]);
  return b.done();
}

/**
 * A solid turned about Z: its profile (r, z) round its section, either from the axis round to the axis (a bolt: its
 * first and last points on it) or a loop off it (a sleeve), counter-clockwise with r across and z up; n facets round.
 */
export function turned(profile: V2[], n = 64): TriMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  const at = profile.map(([r, z]) => {
    if (r === 0) {
      pos.push(0, 0, z);
      return [pos.length / 3 - 1];
    }
    const ring: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = (2 * Math.PI * i) / n;
      pos.push(r * Math.cos(t), r * Math.sin(t), z);
      ring.push(pos.length / 3 - 1);
    }
    return ring;
  });
  const m = profile.length;
  const loop = profile[0][0] !== 0 || profile[m - 1][0] !== 0;
  for (let k = 0; k < (loop ? m : m - 1); k++) {
    const a = at[k],
      b = at[(k + 1) % m];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const [ai, aj] = a.length === 1 ? [a[0], a[0]] : [a[i], a[j]];
      const [bi, bj] = b.length === 1 ? [b[0], b[0]] : [b[i], b[j]];
      if (a.length > 1) idx.push(ai, aj, bj);
      if (b.length > 1) idx.push(ai, bj, bi);
    }
  }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

/** Points along an ellipse's quarter, a and b its half-axes along X and Y, from the X axis (i = 0) to the Y axis. */
export function quarterEllipse(a: number, b: number, n: number): V2[] {
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = (Math.PI / 2) * (i / n);
    return [a * Math.cos(t), b * Math.sin(t)] as V2;
  });
}

/** n + 1 points along a path of straight legs, spaced evenly along its length; the corners are among them when they fall on a step. */
export function alongPath(corners: V2[], n: number): V2[] {
  const legs = corners.slice(1).map((p, i) => Math.hypot(p[0] - corners[i][0], p[1] - corners[i][1]));
  const total = legs.reduce((s, l) => s + l, 0);
  return Array.from({ length: n + 1 }, (_, i) => {
    let d = (total * i) / n;
    let k = 0;
    while (k < legs.length - 1 && d > legs[k]) d -= legs[k++];
    const f = legs[k] ? Math.min(1, d / legs[k]) : 0;
    const [p, q] = [corners[k], corners[k + 1]];
    return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f] as V2;
  });
}

/**
 * A thin cylindrical roof about the X axis, as a closed solid with its corners shared (the shells find its wall from
 * its two faces): mid-surface radius R, length L along X from 0, spanning th either side of the top (+Z), t thick.
 * `a0` starts its arc elsewhere (from the top toward +Y), spanning 2·th from there.
 */
export function roofMesh(R: number, L: number, th: number, t: number, nArc: number, nLen: number, a0 = -th): TriMesh {
  const P: number[] = [];
  const T: number[] = [];
  const at = (r: number, i: number, k: number) => {
    const a = a0 + (2 * th * i) / nArc;
    return [(L * k) / nLen, r * Math.sin(a), r * Math.cos(a)];
  };
  const id = (side: number, i: number, k: number) => side * (nArc + 1) * (nLen + 1) + k * (nArc + 1) + i;
  for (const side of [0, 1]) for (let k = 0; k <= nLen; k++) for (let i = 0; i <= nArc; i++) P.push(...at(side ? R - t / 2 : R + t / 2, i, k));
  for (let k = 0; k < nLen; k++)
    for (let i = 0; i < nArc; i++) {
      const [a, b, c, d] = [id(0, i, k), id(0, i + 1, k), id(0, i + 1, k + 1), id(0, i, k + 1)];
      T.push(a, c, b, a, d, c);
      const [A, B, C, D] = [id(1, i, k), id(1, i + 1, k), id(1, i + 1, k + 1), id(1, i, k + 1)];
      T.push(A, B, C, A, C, D);
    }
  // the two free sides, then the two ends
  for (let k = 0; k < nLen; k++)
    for (const [i, flip] of [
      [0, false],
      [nArc, true],
    ] as [number, boolean][]) {
      const [a, b, c, d] = [id(0, i, k), id(0, i, k + 1), id(1, i, k + 1), id(1, i, k)];
      if (flip) T.push(a, b, c, a, c, d);
      else T.push(a, c, b, a, d, c);
    }
  for (let i = 0; i < nArc; i++)
    for (const [k, flip] of [
      [0, false],
      [nLen, true],
    ] as [number, boolean][]) {
      const [a, b, c, d] = [id(0, i, k), id(0, i + 1, k), id(1, i + 1, k), id(1, i, k)];
      if (flip) T.push(a, c, b, a, d, c);
      else T.push(a, b, c, a, c, d);
    }
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

/**
 * A hemispherical wall of middle radius R and thickness t, open at its rim (z = 0) and with a hole round its top from
 * latitude `top` (radians) up, over azimuths 0 to `sweep` (2π: all round; less: cut by the planes there): its outside
 * and inside nLat × nLon cells each, its rim's and hole's edges, and the cut faces.
 */
export function domeMesh(R: number, t: number, top: number, nLat: number, nLon: number, sweep = 2 * Math.PI): TriMesh {
  const P: number[] = [];
  const T: number[] = [];
  const whole = sweep >= 2 * Math.PI - 1e-9;
  const nI = whole ? nLon : nLon + 1;
  const at = (r: number, i: number, k: number) => {
    const az = (sweep * i) / nLon,
      la = (top * k) / nLat;
    return [r * Math.cos(la) * Math.cos(az), r * Math.cos(la) * Math.sin(az), r * Math.sin(la)];
  };
  // points: side 0 outside, 1 inside; i round, k up (0..nLat)
  const id = (side: number, i: number, k: number) => side * nI * (nLat + 1) + k * nI + (whole ? i % nLon : i);
  for (const side of [0, 1]) for (let k = 0; k <= nLat; k++) for (let i = 0; i < nI; i++) P.push(...at(side ? R - t / 2 : R + t / 2, i, k));
  /** a quad's two triangles turned to face `out` */
  const quad = (a: number, b: number, c: number, d: number, out: number[]) => {
    for (const [p, q, r] of [
      [a, b, c],
      [a, c, d],
    ]) {
      const u = [P[3 * q] - P[3 * p], P[3 * q + 1] - P[3 * p + 1], P[3 * q + 2] - P[3 * p + 2]];
      const v = [P[3 * r] - P[3 * p], P[3 * r + 1] - P[3 * p + 1], P[3 * r + 2] - P[3 * p + 2]];
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) T.push(p, r, q);
      else T.push(p, q, r);
    }
  };
  const mid = (a: number, b: number, c: number, d: number) => [0, 1, 2].map((j) => (P[3 * a + j] + P[3 * b + j] + P[3 * c + j] + P[3 * d + j]) / 4);
  for (let k = 0; k < nLat; k++)
    for (let i = 0; i < nLon; i++) {
      const o = [id(0, i, k), id(0, i + 1, k), id(0, i + 1, k + 1), id(0, i, k + 1)];
      quad(o[0], o[1], o[2], o[3], mid(o[0], o[1], o[2], o[3]));
      const n = [id(1, i, k), id(1, i + 1, k), id(1, i + 1, k + 1), id(1, i, k + 1)];
      const m = mid(n[0], n[1], n[2], n[3]);
      quad(n[0], n[1], n[2], n[3], [-m[0], -m[1], -m[2]]);
    }
  for (let i = 0; i < nLon; i++) {
    // the rim (facing down) and the hole's edge (facing up and in)
    quad(id(0, i, 0), id(0, i + 1, 0), id(1, i + 1, 0), id(1, i, 0), [0, 0, -1]);
    const az = (sweep * (i + 0.5)) / nLon;
    quad(id(0, i, nLat), id(0, i + 1, nLat), id(1, i + 1, nLat), id(1, i, nLat), [-Math.sin(top) * Math.cos(az), -Math.sin(top) * Math.sin(az), Math.cos(top)]);
  }
  if (!whole)
    for (let k = 0; k < nLat; k++) {
      // the cuts: at azimuth 0 facing −y round, at `sweep` facing the other way
      quad(id(0, 0, k), id(0, 0, k + 1), id(1, 0, k + 1), id(1, 0, k), [0, -1, 0]);
      quad(id(0, nLon, k), id(0, nLon, k + 1), id(1, nLon, k + 1), id(1, nLon, k), [-Math.sin(sweep), Math.cos(sweep), 0]);
    }
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

/**
 * A quarter of a ball's lower half (x, y ≥ 0), radius R, its lowest point at the origin: its round face in nLat rings
 * of nLon cells, the rings closer the nearer the bottom (the k-th at a polar angle of 90° × (k / nLat)^grade), with the
 * sphere's own normals at their points (the smooth face the elements are laid on), and its three flat faces (x = 0,
 * y = 0 and the top, z = R) fanned from their middles.
 */
export function quarterBall(R: number, nLat: number, nLon: number, grade: number): { mesh: TriMesh; normals: Float32Array } {
  const P: number[] = [];
  const N: number[] = [];
  const T: number[] = [];
  const add = (p: number[], n: number[]) => {
    P.push(p[0], p[1], p[2]);
    N.push(n[0], n[1], n[2]);
    return P.length / 3 - 1;
  };
  /** a triangle turned to face `out` */
  const tri = (a: number, b: number, c: number, out: number[]) => {
    const u = [P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]];
    const v = [P[3 * c] - P[3 * a], P[3 * c + 1] - P[3 * a + 1], P[3 * c + 2] - P[3 * a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) T.push(a, c, b);
    else T.push(a, b, c);
  };
  // ring k (from the bottom), point i round (azimuth 0..90°): its place and the sphere's normal there (the edges on the
  // flat faces on them exactly)
  const at = (k: number, i: number) => {
    const t = (Math.PI / 2) * (k / nLat) ** grade,
      f = (Math.PI / 2) * (i / nLon);
    const [cf, sf] = i === nLon ? [0, 1] : [Math.cos(f), Math.sin(f)];
    const ct = k === nLat ? 0 : Math.cos(t);
    const d = [Math.sin(t) * cf, Math.sin(t) * sf, -ct];
    return { p: [R * d[0], R * d[1], R + R * d[2]], n: d };
  };
  const pole = add([0, 0, 0], [0, 0, -1]);
  const ring: number[][] = [];
  for (let k = 1; k <= nLat; k++)
    ring.push(
      Array.from({ length: nLon + 1 }, (_, i) => {
        const q = at(k, i);
        return add(q.p, q.n);
      }),
    );
  const outOf = (...v: number[]) => [0, 1, 2].map((j) => v.reduce((s, a) => s + P[3 * a + j], 0) / v.length - (j === 2 ? R : 0));
  for (let i = 0; i < nLon; i++) tri(pole, ring[0][i], ring[0][i + 1], outOf(pole, ring[0][i], ring[0][i + 1]));
  for (let k = 0; k + 1 < nLat; k++)
    for (let i = 0; i < nLon; i++) {
      const [a, b, c, d] = [ring[k][i], ring[k][i + 1], ring[k + 1][i + 1], ring[k + 1][i]];
      tri(a, b, c, outOf(a, b, c));
      tri(a, c, d, outOf(a, c, d));
    }
  // the flat faces, with points of their own (their own normals): fans from their middles to the round face's edge
  const fan = (pts: number[][], n: number[]) => {
    const c = add([0, 0, R], n);
    const ids = pts.map((p) => add(p, n));
    for (let q = 0; q + 1 < ids.length; q++) tri(c, ids[q], ids[q + 1], n);
  };
  const arc = (i: number) => [[0, 0, 0], ...Array.from({ length: nLat }, (_, k) => at(k + 1, i).p)];
  fan(arc(nLon), [-1, 0, 0]);
  fan(arc(0), [0, -1, 0]);
  fan(
    Array.from({ length: nLon + 1 }, (_, i) => at(nLat, i).p),
    [0, 0, 1],
  );
  return { mesh: { positions: new Float64Array(P), indices: new Uint32Array(T) }, normals: new Float32Array(N) };
}

/**
 * A round rod along Z from z = 0 to L, radius R: its round face in nLen + 1 rings of nRound points, with the cylinder's
 * own normals at them (the smooth face the elements are laid on), and its flat ends fanned from their middles, with
 * points of their own (their own normals).
 */
export function rod(R: number, L: number, nRound: number, nLen: number): { mesh: TriMesh; normals: Float32Array } {
  const P: number[] = [];
  const N: number[] = [];
  const T: number[] = [];
  const add = (p: number[], n: number[]) => {
    P.push(p[0], p[1], p[2]);
    N.push(n[0], n[1], n[2]);
    return P.length / 3 - 1;
  };
  // (counter-clockwise seen from +Z; a ring with its own normal for an end, else the cylinder's)
  const ring = (z: number, n?: number[]) =>
    Array.from({ length: nRound }, (_, i) => {
      const t = (2 * Math.PI * i) / nRound;
      const [c, s] = [Math.cos(t), Math.sin(t)];
      return add([R * c, R * s, z], n ?? [c, s, 0]);
    });
  const side = Array.from({ length: nLen + 1 }, (_, k) => ring((L * k) / nLen));
  for (let k = 0; k < nLen; k++)
    for (let i = 0; i < nRound; i++) {
      const j = (i + 1) % nRound;
      T.push(side[k][i], side[k][j], side[k + 1][j], side[k][i], side[k + 1][j], side[k + 1][i]);
    }
  const foot = add([0, 0, 0], [0, 0, -1]);
  const f = ring(0, [0, 0, -1]);
  const top = add([0, 0, L], [0, 0, 1]);
  const t = ring(L, [0, 0, 1]);
  for (let i = 0; i < nRound; i++) {
    const j = (i + 1) % nRound;
    T.push(foot, f[j], f[i], top, t[i], t[j]);
  }
  return { mesh: { positions: new Float64Array(P), indices: new Uint32Array(T) }, normals: new Float32Array(N) };
}

/**
 * A sphere's surface about the origin, radius R, in nLat rings from pole to pole of nLon points, facing out (or in:
 * the inside of a hollow), with the sphere's own normals at its points (the smooth face the elements are laid on).
 */
function sphereSurface(R: number, nLat: number, nLon: number, inward: boolean, P: number[], N: number[], T: number[]) {
  const s = inward ? -1 : 1;
  const add = (d: number[]) => {
    P.push(R * d[0], R * d[1], R * d[2]);
    N.push(s * d[0], s * d[1], s * d[2]);
    return P.length / 3 - 1;
  };
  const tri = (a: number, b: number, c: number) => (inward ? T.push(a, c, b) : T.push(a, b, c));
  const south = add([0, 0, -1]);
  const ring: number[][] = [];
  for (let k = 1; k < nLat; k++) {
    const t = Math.PI * (k / nLat) - Math.PI / 2;
    ring.push(Array.from({ length: nLon }, (_, i) => add([Math.cos(t) * Math.cos((2 * Math.PI * i) / nLon), Math.cos(t) * Math.sin((2 * Math.PI * i) / nLon), Math.sin(t)])));
  }
  const north = add([0, 0, 1]);
  // (counter-clockwise seen from outside: round the south pole from below, the rings' quads, round the north pole)
  for (let i = 0; i < nLon; i++) tri(south, ring[0][(i + 1) % nLon], ring[0][i]);
  for (let k = 0; k + 1 < ring.length; k++)
    for (let i = 0; i < nLon; i++) {
      const j = (i + 1) % nLon;
      tri(ring[k][i], ring[k][j], ring[k + 1][j]);
      tri(ring[k][i], ring[k + 1][j], ring[k + 1][i]);
    }
  const top = ring[ring.length - 1];
  for (let i = 0; i < nLon; i++) tri(north, top[i], top[(i + 1) % nLon]);
}

/** A ball about the origin, radius R (sphereSurface's rings and points), with its normals. */
export function ball(R: number, nLat: number, nLon: number): { mesh: TriMesh; normals: Float32Array } {
  const [P, N, T]: number[][] = [[], [], []];
  sphereSurface(R, nLat, nLon, false, P, N, T);
  return { mesh: { positions: new Float64Array(P), indices: new Uint32Array(T) }, normals: new Float32Array(N) };
}

/** A hollow ball about the origin, inside radius r and outside R, with its normals; its faces "outside" and "inside". */
export function hollowBall(r: number, R: number, nLat: number, nLon: number): Shape & { normals: Float32Array } {
  const [P, N, T]: number[][] = [[], [], []];
  sphereSurface(R, nLat, nLon, false, P, N, T);
  const out = T.length / 3;
  sphereSurface(r, nLat, nLon, true, P, N, T);
  const all = T.length / 3;
  return {
    mesh: { positions: new Float64Array(P), indices: new Uint32Array(T) },
    normals: new Float32Array(N),
    faces: { outside: Array.from({ length: out }, (_, i) => i), inside: Array.from({ length: all - out }, (_, i) => out + i) },
  };
}
