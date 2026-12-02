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
 */
export function roofMesh(R: number, L: number, th: number, t: number, nArc: number, nLen: number): TriMesh {
  const P: number[] = [];
  const T: number[] = [];
  const at = (r: number, i: number, k: number) => {
    const a = -th + (2 * th * i) / nArc;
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
