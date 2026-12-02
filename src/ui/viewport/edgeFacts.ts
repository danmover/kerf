// What a part's mesh tells about its edges and faces, for picking them in the 3D view: how long an edge is and its
// shape (a line, an arc or a circle), whether it is convex or concave, the edges a fillet on it runs on to (those it
// meets tangent), the loop it makes with others round a face, and the edges like it; a face's area, whether it is
// flat, which way it faces, a point well on it and its outline. All in the part's own frame, from MeshData
// (kernel/build.ts), whose edge points are corners of the faces' triangles (kernel/meshSmooth.ts matches them the
// same way). What is worked out is kept with the mesh.

import * as THREE from "three";
import type { MeshData } from "../../kernel/build";

const keyOf = (x: number, y: number, z: number) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
const keyV = (v: THREE.Vector3) => keyOf(v.x, v.y, v.z);

export type EdgeShape = "line" | "arc" | "circle" | "curve";
/** how the faces either side of an edge meet: in a ridge, in a valley, smoothly, or there is no face on one side */
export type Bend = "convex" | "concave" | "smooth" | "open";

export interface EdgeFact {
  /** its place among the mesh's edges (edgesOfMesh) */
  index: number;
  /** the kernel's edge id */
  id: number;
  /** its first point and its point count in MeshData.edges (segments, two points each) */
  first: number;
  count: number;
  start: THREE.Vector3;
  end: THREE.Vector3;
  /** the way it runs where it starts and where it ends, from start towards end */
  dirStart: THREE.Vector3;
  dirEnd: THREE.Vector3;
  /** the point halfway along it */
  mid: THREE.Vector3;
  /** the segment that point is on, whose faces say how the edge bends */
  midA: THREE.Vector3;
  midB: THREE.Vector3;
  length: number;
  closed: boolean;
  shape: EdgeShape;
  /** arcs and circles */
  center?: THREE.Vector3;
  radius?: number;
}

export interface FaceFact {
  /** its place among the mesh's faces (the n-th face group) */
  index: number;
  id: number;
  /** its first index and index count in MeshData.indices */
  start: number;
  count: number;
  area: number;
  flat: boolean;
  /** which way it faces, on average (for a flat face, the way it faces) */
  normal: THREE.Vector3;
  /** a point on it near its middle */
  inside: THREE.Vector3;
}

interface Facts {
  edges: EdgeFact[];
  /** where edges end: a point → the edges ending there, and which end (0 its start, 1 its end) */
  ends: Map<string, [number, 0 | 1][]>;
  faces: Map<number, FaceFact>;
  outlines: Map<number, Float32Array>;
  bends: Map<number, EdgeBend>;
}

const kept = new WeakMap<MeshData, Facts>();

function factsOf(d: MeshData): Facts {
  let f = kept.get(d);
  if (!f) {
    const edges = edgesOf(d);
    const ends = new Map<string, [number, 0 | 1][]>();
    const add = (k: string, v: [number, 0 | 1]) => {
      const l = ends.get(k);
      if (l) l.push(v);
      else ends.set(k, [v]);
    };
    for (const e of edges) {
      add(keyV(e.start), [e.index, 0]);
      if (!e.closed) add(keyV(e.end), [e.index, 1]);
    }
    kept.set(d, (f = { edges, ends, faces: new Map(), outlines: new Map(), bends: new Map() }));
  }
  return f;
}

function edgesOf(d: MeshData): EdgeFact[] {
  const G = d.edgeGroups;
  const E = d.edges;
  const out: EdgeFact[] = [];
  if (!G) return out;
  for (let g = 0; g + 2 < G.length; g += 3) {
    const first = G[g];
    const count = G[g + 1];
    const pts: THREE.Vector3[] = [];
    for (let k = first; k + 1 < first + count; k += 2) {
      if (!pts.length) pts.push(new THREE.Vector3().fromArray(E, k * 3));
      pts.push(new THREE.Vector3().fromArray(E, (k + 1) * 3));
    }
    if (pts.length < 2) continue;
    let length = 0;
    const along = [0];
    for (let i = 1; i < pts.length; i++) along.push((length += pts[i].distanceTo(pts[i - 1])));
    // the segment halfway along, and the point halfway along it
    let m = 1;
    while (m < pts.length - 1 && along[m] < length / 2) m++;
    const midA = pts[m - 1];
    const midB = pts[m];
    const span = along[m] - along[m - 1];
    const mid = midA.clone().lerp(midB, span > 0 ? THREE.MathUtils.clamp((length / 2 - along[m - 1]) / span, 0, 1) : 0.5);
    const start = pts[0];
    const end = pts[pts.length - 1];
    const closed = start.distanceTo(end) < Math.max(1e-6, length * 1e-6);
    const e: EdgeFact = {
      index: out.length,
      id: G[g + 2],
      first,
      count,
      start,
      end,
      dirStart: endDir(pts[0], pts[1], pts[2]),
      dirEnd: endDir(end, pts[pts.length - 2], pts[pts.length - 3]).negate(),
      mid,
      midA: midA.clone(),
      midB: midB.clone(),
      length,
      closed,
      shape: "curve",
    };
    shapeOf(e, pts);
    out.push(e);
  }
  return out;
}

/**
 * The way a curve leaves its end `a`, from its first two segments (a to b, b to c): a segment's direction is the way
 * the curve runs halfway along it, so the end's is half a turn further back.
 */
function endDir(a: THREE.Vector3, b: THREE.Vector3, c?: THREE.Vector3): THREE.Vector3 {
  const d0 = b.clone().sub(a).normalize();
  if (!c) return d0;
  const d1 = c.clone().sub(b).normalize();
  const t = d0.clone().multiplyScalar(1.5).addScaledVector(d1, -0.5);
  return t.lengthSq() > 1e-12 ? t.normalize() : d0;
}

/**
 * A line when every point is on the line between its ends; an arc or circle when they are all one way from a centre.
 */
function shapeOf(e: EdgeFact, pts: THREE.Vector3[]) {
  const tol = Math.max(1e-4, e.length * 1e-4);
  if (!e.closed) {
    const line = new THREE.Line3(e.start, e.end);
    const p = new THREE.Vector3();
    if (pts.every((q) => line.closestPointToPoint(q, true, p).distanceTo(q) <= tol)) {
      e.shape = "line";
      return;
    }
  }
  if (pts.length < 4) return;
  // the circle through three points spread along it
  const a = pts[0];
  const b = pts[Math.floor(pts.length / 3)];
  const c = pts[Math.floor((2 * pts.length) / 3)];
  const ab = b.clone().sub(a);
  const ac = c.clone().sub(a);
  const n = ab.clone().cross(ac);
  const n2 = n.lengthSq();
  if (n2 < 1e-18) return;
  // circumcentre: a + ((|ac|² (n × ab)) + (|ab|² (ac × n))) / 2|n|²
  const center = a
    .clone()
    .add(
      n
        .clone()
        .cross(ab)
        .multiplyScalar(ac.lengthSq())
        .add(ac.clone().cross(n).multiplyScalar(ab.lengthSq()))
        .multiplyScalar(1 / (2 * n2)),
    );
  const r = a.distanceTo(center);
  const nn = n.normalize();
  const rt = Math.max(1e-3, r * 0.01);
  if (pts.some((p) => Math.abs(p.distanceTo(center) - r) > rt || Math.abs(p.clone().sub(center).dot(nn)) > rt)) return;
  e.shape = e.closed ? "circle" : "arc";
  e.center = center;
  e.radius = r;
  // an arc's ends run square to the way to its centre
  const tangent = (p: THREE.Vector3, along: THREE.Vector3) => {
    const t = nn.clone().cross(p.clone().sub(center)).normalize();
    return t.dot(along) < 0 ? t.negate() : t;
  };
  e.dirStart = tangent(e.start, e.dirStart);
  e.dirEnd = tangent(e.end, e.dirEnd);
}

/** The mesh's edges. */
export function edgesOfMesh(d: MeshData): readonly EdgeFact[] {
  return factsOf(d).edges;
}

/** The edge whose points start at `first` in MeshData.edges (a pick's range), if any. */
export function edgeAt(d: MeshData, first: number): EdgeFact | null {
  return factsOf(d).edges.find((e) => e.first === first) ?? null;
}

/** The face group that holds the triangle starting at index `t`. */
function faceOfTriangle(d: MeshData, t: number): number {
  const F = d.faceGroups;
  if (!F) return -1;
  for (let g = 0; g + 2 < F.length; g += 3) if (t >= F[g] && t < F[g] + F[g + 1]) return g / 3;
  return -1;
}

/** The triangles (by first index) that have both `a` and `b` among their corners. */
function trianglesOn(d: MeshData, a: THREE.Vector3, b: THREE.Vector3): number[] {
  const P = d.positions;
  const I = d.indices;
  const e2 = 1e-8;
  const out: number[] = [];
  for (let t = 0; t + 2 < I.length; t += 3) {
    let ha = false;
    let hb = false;
    for (let k = 0; k < 3; k++) {
      const i = I[t + k] * 3;
      const x = P[i];
      const y = P[i + 1];
      const z = P[i + 2];
      if ((x - a.x) ** 2 + (y - a.y) ** 2 + (z - a.z) ** 2 < e2) ha = true;
      else if ((x - b.x) ** 2 + (y - b.y) ** 2 + (z - b.z) ** 2 < e2) hb = true;
    }
    if (ha && hb) out.push(t);
  }
  return out;
}

const tA = new THREE.Triangle();
const tB = new THREE.Triangle();
const nA = new THREE.Vector3();
const nB = new THREE.Vector3();

function setTri(d: MeshData, t: number, out: THREE.Triangle) {
  const P = d.positions;
  const I = d.indices;
  out.a.fromArray(P, I[t] * 3);
  out.b.fromArray(P, I[t + 1] * 3);
  out.c.fromArray(P, I[t + 2] * 3);
  return out;
}

/** The corner of a triangle that is not on the segment a–b. */
function apex(t: THREE.Triangle, a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 {
  const far = (p: THREE.Vector3) => Math.min(p.distanceToSquared(a), p.distanceToSquared(b));
  return [t.a, t.b, t.c].reduce((m, p) => (far(p) > far(m) ? p : m));
}

/** The normal the mesh gives at the corner of triangle `t` that is at `p` (unit), or null. */
function cornerNormal(d: MeshData, t: number, p: THREE.Vector3): THREE.Vector3 | null {
  const N = d.normals;
  if (!N) return null;
  for (let k = 0; k < 3; k++) {
    const i = d.indices[t + k] * 3;
    const P = d.positions;
    if ((P[i] - p.x) ** 2 + (P[i + 1] - p.y) ** 2 + (P[i + 2] - p.z) ** 2 < 1e-8) {
      const n = new THREE.Vector3(N[i], N[i + 1], N[i + 2]);
      return n.lengthSq() > 1e-12 ? n.normalize() : null;
    }
  }
  return null;
}

/** How the faces either side of an edge meet, which faces they are, and which way each faces at the edge's middle. */
export interface EdgeBend {
  bend: Bend;
  faces: number[];
  /** the two faces' outward normals by the edge's middle (none for an open edge) */
  normals?: [THREE.Vector3, THREE.Vector3];
  /** the way across each face away from the edge, square to it, by its middle (matched to `normals`) */
  across?: [THREE.Vector3, THREE.Vector3];
}

/** How the faces either side of an edge meet, and which faces they are. */
export function bendOf(d: MeshData, e: EdgeFact): EdgeBend {
  const f = factsOf(d);
  const was = f.bends.get(e.index);
  if (was) return was;
  const out = sidesAt(d, e.midA, e.midB);
  f.bends.set(e.index, out);
  return out;
}

/**
 * The edge nearest a point (both in the mesh's frame), the point on it nearest, and the way across the face the point
 * is on away from the edge, square to it: of the two faces either side, the one facing most along `normal`. Worked
 * out where that point is, so round a curved edge it turns with it. Null when there is no edge, or a face on only
 * one side of it.
 */
export function edgeNearPoint(d: MeshData, p: THREE.Vector3, normal?: THREE.Vector3): { at: THREE.Vector3; across: THREE.Vector3; edge: EdgeFact } | null {
  const E = d.edges;
  const seg = new THREE.Line3();
  const q = new THREE.Vector3();
  let best: { e: EdgeFact; a: THREE.Vector3; b: THREE.Vector3; q: THREE.Vector3; d2: number } | null = null;
  for (const e of edgesOfMesh(d))
    for (let k = e.first; k + 1 < e.first + e.count; k += 2) {
      seg.start.fromArray(E, k * 3);
      seg.end.fromArray(E, (k + 1) * 3);
      seg.closestPointToPoint(p, true, q);
      const d2 = q.distanceToSquared(p);
      if (!best || d2 < best.d2) best = { e, a: seg.start.clone(), b: seg.end.clone(), q: q.clone(), d2 };
    }
  if (!best) return null;
  const s = sidesAt(d, best.a, best.b);
  if (!s.normals || !s.across || s.faces.length < 2) return null;
  const k = normal && s.normals[1].dot(normal) > s.normals[0].dot(normal) ? 1 : 0;
  return { at: best.q, across: s.across[k].clone(), edge: best.e };
}

/** How the faces either side of one segment a–b of an edge meet there (bendOf, at its middle segment). */
function sidesAt(d: MeshData, a: THREE.Vector3, b: THREE.Vector3): EdgeBend {
  const tris = trianglesOn(d, a, b);
  const faces = [...new Set(tris.map((t) => faceOfTriangle(d, t)).filter((x) => x >= 0))];
  let bend: Bend = "open";
  let normals: [THREE.Vector3, THREE.Vector3] | undefined;
  let across: [THREE.Vector3, THREE.Vector3] | undefined;
  if (tris.length >= 2) {
    // one triangle on each side, from two faces when there are two
    const t0 = tris[0];
    const t1 = tris.find((t) => faceOfTriangle(d, t) !== faceOfTriangle(d, t0)) ?? tris[1];
    setTri(d, t0, tA).getNormal(nA);
    setTri(d, t1, tB).getNormal(nB);
    // the surfaces' own normals at the edge, as the kernel gave them at the corner there: a coarse triangle of a
    // curve leans by half its angle, which would make an edge where a curve runs on flat into a face look like a
    // crease
    const sA = cornerNormal(d, t0, a) ?? nA.clone();
    const sB = cornerNormal(d, t1, a) ?? nB.clone();
    normals = [sA, sB];
    // from the edge towards each triangle's far corner, square to the edge: into that face
    const along = b.clone().sub(a).normalize();
    const m0 = a.clone().add(b).multiplyScalar(0.5);
    const into = (t: THREE.Triangle, n: THREE.Vector3) => {
      const v = apex(t, a, b).clone().sub(m0);
      v.addScaledVector(along, -v.dot(along));
      // kept in the face's plane, where a coarse curved face's triangle leans off it
      v.addScaledVector(n, -v.dot(n));
      return v.lengthSq() > 1e-12 ? v.normalize() : n.clone().cross(along).normalize();
    };
    across = [into(tA, sA), into(tB, sB)];
    if (faces.length < 2 || sA.dot(sB) > 0.9995) bend = "smooth";
    else {
      const m = a.clone().add(b).multiplyScalar(0.5);
      // the far corner of each triangle lies behind the other's face at a ridge, in front of it in a valley
      const s = apex(tB, a, b).clone().sub(m).dot(nA) + apex(tA, a, b).clone().sub(m).dot(nB);
      bend = s < 0 ? "convex" : "concave";
    }
  }
  return { bend, faces, normals, across };
}

/**
 * The way out of the solid from an edge's middle, between its two faces (their normals' sum): where a fillet's radius
 * arrow points. Along the one face's normal where the faces meet flat; null for an open edge.
 */
export function outwardOf(d: MeshData, e: EdgeFact): THREE.Vector3 | null {
  const n = bendOf(d, e).normals;
  if (!n) return null;
  const out = n[0].clone().add(n[1]);
  return out.lengthSq() > 1e-6 ? out.normalize() : n[0].clone();
}

/**
 * The edges a fillet or chamfer on this one runs on to: those that carry on from its ends without a corner, and on
 * from theirs. Not including the edge itself.
 */
export function tangentChain(d: MeshData, e: EdgeFact, cos = 0.998): EdgeFact[] {
  const f = factsOf(d);
  const seen = new Set([e.index]);
  const out: EdgeFact[] = [];
  // from a point, going on the way `dir` points
  const walk = (at: THREE.Vector3, dir: THREE.Vector3) => {
    for (let guard = 0; guard < 400; guard++) {
      let next: { e: EdgeFact; end: 0 | 1 } | null = null;
      for (const [i, end] of f.ends.get(keyV(at)) ?? []) {
        if (seen.has(i)) continue;
        const o = f.edges[i];
        // going on into it from this end: forwards from its start, backwards from its end
        const on = end === 0 ? o.dirStart : o.dirEnd.clone().negate();
        if (on.dot(dir) >= cos) {
          next = { e: o, end };
          break;
        }
      }
      if (!next) return;
      seen.add(next.e.index);
      out.push(next.e);
      if (next.e.closed) return;
      at = next.end === 0 ? next.e.end : next.e.start;
      dir = next.end === 0 ? next.e.dirEnd : next.e.dirStart.clone().negate();
    }
  };
  if (!e.closed) {
    walk(e.end, e.dirEnd);
    walk(e.start, e.dirStart.clone().negate());
  }
  return out;
}

/** A face's area, flatness, facing and a point on it. */
export function faceFact(d: MeshData, index: number): FaceFact | null {
  const f = factsOf(d);
  const was = f.faces.get(index);
  if (was) return was;
  const F = d.faceGroups;
  if (!F || index * 3 + 2 >= F.length) return null;
  const start = F[index * 3];
  const count = F[index * 3 + 1];
  const t = new THREE.Triangle();
  const n = new THREE.Vector3();
  const sumN = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const c = new THREE.Vector3();
  let area = 0;
  for (let i = start; i + 2 < start + count; i += 3) {
    setTri(d, i, t);
    const a = t.getArea();
    if (!(a > 0)) continue;
    area += a;
    sumN.addScaledVector(t.getNormal(n), a);
    centre.addScaledVector(t.getMidpoint(c), a);
  }
  if (!(area > 0)) return null;
  centre.multiplyScalar(1 / area);
  const normal = sumN.clone().normalize();
  // flat when every triangle (up to 400 of them, spread over it) faces the same way
  let flat = sumN.length() / area > 0.9995;
  const every = Math.max(1, Math.floor(count / 3 / 400)) * 3;
  for (let i = start; flat && i + 2 < start + count; i += every) {
    setTri(d, i, t);
    if (t.getArea() > 0 && t.getNormal(n).dot(normal) < 0.9995) flat = false;
  }
  // a point on it nearest the middle (a ring-shaped face's middle is in its hole)
  const inside = new THREE.Vector3();
  const p = new THREE.Vector3();
  let best = Infinity;
  for (let i = start; i + 2 < start + count; i += 3) {
    setTri(d, i, t).closestPointToPoint(centre, p);
    const d2 = p.distanceToSquared(centre);
    if (d2 < best) {
      best = d2;
      inside.copy(p);
    }
  }
  const out: FaceFact = { index, id: F[index * 3 + 2], start, count, area, flat, normal, inside };
  f.faces.set(index, out);
  return out;
}

/** The face whose triangles start at index `start` (a pick's range), if any. */
export function faceAt(d: MeshData, start: number): FaceFact | null {
  const F = d.faceGroups;
  if (!F) return null;
  for (let g = 0; g + 2 < F.length; g += 3) if (F[g] === start) return faceFact(d, g / 3);
  return null;
}

/**
 * The flat face facing `normal` that a point lies on (all in the mesh's frame): of those whose plane is within `tol`
 * of it, the one whose triangles come nearest, if any comes within `tol`.
 */
export function flatFaceAt(d: MeshData, p: THREE.Vector3, normal: THREE.Vector3, tol = 0.5): FaceFact | null {
  const F = d.faceGroups;
  if (!F) return null;
  const n = normal.clone().normalize();
  const t = new THREE.Triangle();
  const q = new THREE.Vector3();
  let best: FaceFact | null = null;
  let near = tol * tol;
  for (let g = 0; g * 3 + 2 < F.length; g++) {
    const f = faceFact(d, g);
    if (!f || !f.flat || f.normal.dot(n) < 0.999 || Math.abs(q.copy(p).sub(f.inside).dot(f.normal)) > tol) continue;
    for (let i = f.start; i + 2 < f.start + f.count; i += 3) {
      const d2 = setTri(d, i, t).closestPointToPoint(p, q).distanceToSquared(p);
      if (d2 < near) {
        near = d2;
        best = f;
      }
    }
    if (best === f && near < 1e-10) break;
  }
  return best;
}

/** A face's outline: the sides of its triangles that no other of its triangles shares, as pairs of points. */
export function faceOutline(d: MeshData, index: number): Float32Array {
  const f = factsOf(d);
  const was = f.outlines.get(index);
  if (was) return was;
  const F = d.faceGroups;
  if (!F || index * 3 + 2 >= F.length) return new Float32Array(0);
  const start = F[index * 3];
  const count = F[index * 3 + 1];
  const P = d.positions;
  const I = d.indices;
  const sides = new Map<string, [number, number, number]>();
  const k = (i: number) => keyOf(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  for (let t = start; t + 2 < start + count; t += 3)
    for (let s = 0; s < 3; s++) {
      const a = I[t + s];
      const b = I[t + ((s + 1) % 3)];
      const ka = k(a);
      const kb = k(b);
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const was = sides.get(key);
      if (was) was[2]++;
      else sides.set(key, [a, b, 1]);
    }
  const out: number[] = [];
  for (const [a, b, n] of sides.values()) if (n === 1) out.push(P[a * 3], P[a * 3 + 1], P[a * 3 + 2], P[b * 3], P[b * 3 + 1], P[b * 3 + 2]);
  const arr = new Float32Array(out);
  f.outlines.set(index, arr);
  return arr;
}

/** The edges that bound a face. */
function edgesOfFace(d: MeshData, face: number): EdgeFact[] {
  const outline = faceOutline(d, face);
  const on = new Set<string>();
  for (let i = 0; i + 5 < outline.length; i += 6) {
    const a = keyOf(outline[i], outline[i + 1], outline[i + 2]);
    const b = keyOf(outline[i + 3], outline[i + 4], outline[i + 5]);
    on.add(a < b ? `${a}|${b}` : `${b}|${a}`);
  }
  return factsOf(d).edges.filter((e) => {
    const a = keyV(e.midA);
    const b = keyV(e.midB);
    return on.has(a < b ? `${a}|${b}` : `${b}|${a}`);
  });
}

/**
 * The loop an edge makes with others round a face: the face's edges joined end to end with it. `face` is one of the
 * edge's two faces (the one under the pointer); without it, the first.
 */
export function loopOf(d: MeshData, e: EdgeFact, face?: number): EdgeFact[] {
  const faces = bendOf(d, e).faces;
  const fi = face !== undefined && faces.includes(face) ? face : faces[0];
  if (fi === undefined) return [e];
  const on = edgesOfFace(d, fi);
  if (!on.some((o) => o.index === e.index)) return [e];
  // joined by their ends
  const out: EdgeFact[] = [e];
  const seen = new Set([e.index]);
  const at = (p: THREE.Vector3) => keyV(p);
  const queue = e.closed ? [] : [at(e.start), at(e.end)];
  while (queue.length) {
    const k = queue.pop()!;
    for (const o of on) {
      if (seen.has(o.index) || o.closed) continue;
      const ks = at(o.start);
      const ke = at(o.end);
      if (ks !== k && ke !== k) continue;
      seen.add(o.index);
      out.push(o);
      queue.push(ks === k ? ke : ks);
    }
  }
  return out;
}

/** The edges of the part like this one: the same shape, length and size, bending the same way. */
export function similarEdges(d: MeshData, e: EdgeFact): EdgeFact[] {
  const bend = bendOf(d, e).bend;
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.005);
  return factsOf(d).edges.filter((o) => {
    if (o.index === e.index) return true;
    if (o.shape !== e.shape || !near(o.length, e.length)) return false;
    if (e.radius !== undefined && (o.radius === undefined || !near(o.radius, e.radius))) return false;
    return bendOf(d, o).bend === bend;
  });
}
