// What parts being dragged can line up with: the flat faces, middles and hole centres of the parts round them, met by
// their own. Each is a value along the way the drag goes that brings one of theirs level with one of the others', so
// a drag catches there as it passes (handleMath.snapValue). The faces and holes of a part are found once from its
// mesh (the kernel's faces and edges, MeshData) and kept with it.

import * as THREE from "three";
import type { Catch } from "../../app/handleMath";
import type { MeshData } from "../../kernel/build";

/** A part's flat faces and round edges (hole and boss rims), in its own frame. */
interface Features {
  planes: { n: THREE.Vector3; p: THREE.Vector3 }[];
  circles: { c: THREE.Vector3; n: THREE.Vector3; r: number }[];
}

const kept = new WeakMap<MeshData, Features>();

/** A face's triangles all face one way: it is flat. */
function flatFaces(d: MeshData): Features["planes"] {
  const out: Features["planes"] = [];
  const fg = d.faceGroups;
  if (!fg) return out;
  const I = d.indices;
  const P = d.positions;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  const n0 = new THREE.Vector3();
  for (let g = 0; g < fg.length && out.length < 400; g += 3) {
    const start = fg[g];
    const count = fg[g + 1];
    let flat = true;
    let first = true;
    // a big face is judged by up to 60 of its triangles
    const every = Math.max(1, Math.floor(count / 3 / 60));
    for (let i = start; i + 2 < start + count; i += 3 * every) {
      a.fromArray(P, I[i] * 3);
      b.fromArray(P, I[i + 1] * 3);
      c.fromArray(P, I[i + 2] * 3);
      n.subVectors(b, a).cross(c.clone().sub(a));
      if (n.lengthSq() < 1e-14) continue;
      n.normalize();
      if (first) {
        n0.copy(n);
        first = false;
      } else if (n.dot(n0) < 0.9995) {
        flat = false;
        break;
      }
    }
    if (flat && !first) out.push({ n: n0.clone(), p: a.fromArray(P, I[start] * 3).clone() });
  }
  return out;
}

/** An edge whose points close up round a centre at one distance, in one plane: the rim of a hole or a boss. */
function roundEdges(d: MeshData): Features["circles"] {
  const out: Features["circles"] = [];
  const eg = d.edgeGroups;
  if (!eg) return out;
  const E = d.edges;
  for (let g = 0; g < eg.length && out.length < 300; g += 3) {
    const first = eg[g];
    const count = eg[g + 1];
    if (count < 12) continue;
    const pts: THREE.Vector3[] = [];
    // edges come as segments, two points each: every other point is enough
    for (let k = first; k < first + count; k += 2) pts.push(new THREE.Vector3().fromArray(E, k * 3));
    const c = pts.reduce((s, p) => s.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length);
    const rs = pts.map((p) => p.distanceTo(c));
    const r = rs.reduce((s, x) => s + x, 0) / rs.length;
    if (!(r > 1e-3) || rs.some((x) => Math.abs(x - r) > r * 0.02 + 1e-3)) continue;
    // its plane: from two points a quarter of the way round from each other
    const q = Math.floor(pts.length / 4);
    const n = pts[0].clone().sub(c).cross(pts[q].clone().sub(c));
    if (n.lengthSq() < 1e-12) continue;
    n.normalize();
    if (pts.some((p) => Math.abs(p.clone().sub(c).dot(n)) > r * 0.02 + 1e-3)) continue;
    out.push({ c, n, r });
  }
  return out;
}

function featuresOf(d: MeshData): Features {
  let f = kept.get(d);
  if (!f) kept.set(d, (f = { planes: flatFaces(d), circles: roundEdges(d) }));
  return f;
}

/** A part taking part in a drag: its mesh in the view, the mesh data it was made from, and its name in words. */
export interface DragPart {
  mesh: THREE.Mesh;
  data?: MeshData;
  label: string;
}

/** The values along `dir` (unit, world) where something of the part sits, with what it is. */
function valuesAlong(p: DragPart, dir: THREE.Vector3): { v: number; what: string; at: THREE.Vector3 }[] {
  const m = p.mesh;
  m.updateWorldMatrix(true, false);
  const g = m.geometry;
  if (!g.boundingBox) g.computeBoundingBox();
  const box = g.boundingBox!.clone().applyMatrix4(m.matrixWorld);
  const mid = box.getCenter(new THREE.Vector3());
  const out = [{ v: mid.dot(dir), what: "middle", at: mid }];
  // its box's sides, along X, Y or Z (along a slanted way a box's corners are not sides)
  if (Math.max(Math.abs(dir.x), Math.abs(dir.y), Math.abs(dir.z)) > 0.9999) {
    const a = box.min.dot(dir);
    const b = box.max.dot(dir);
    out.push({ v: Math.min(a, b), what: "side", at: mid.clone() }, { v: Math.max(a, b), what: "side", at: mid.clone() });
  }
  if (!p.data) return out;
  const f = featuresOf(p.data);
  const nm = new THREE.Matrix3().getNormalMatrix(m.matrixWorld);
  for (const pl of f.planes) {
    const n = pl.n.clone().applyMatrix3(nm).normalize();
    if (Math.abs(n.dot(dir)) < 0.9995) continue;
    const at = pl.p.clone().applyMatrix4(m.matrixWorld);
    out.push({ v: at.dot(dir), what: "face", at });
  }
  for (const ci of f.circles) {
    const at = ci.c.clone().applyMatrix4(m.matrixWorld);
    out.push({ v: at.dot(dir), what: `Ø${(ci.r * 2).toFixed(ci.r * 2 < 10 ? 1 : 0)} rim`, at });
  }
  return out;
}

/** The parts nearest the dragged ones, by the gap between their boxes, at most `max`. */
export function nearestParts(moved: readonly DragPart[], all: readonly DragPart[], max = 40): DragPart[] {
  const box = new THREE.Box3();
  for (const p of moved) {
    const g = p.mesh.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    box.union(g.boundingBox!.clone().applyMatrix4(p.mesh.matrixWorld));
  }
  const skip = new Set(moved.map((p) => p.mesh));
  return all
    .filter((p) => !skip.has(p.mesh))
    .map((p) => {
      const g = p.mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      const b = g.boundingBox!.clone().applyMatrix4(p.mesh.matrixWorld);
      const gap = Math.max(0, b.min.x - box.max.x, box.min.x - b.max.x) + Math.max(0, b.min.y - box.max.y, box.min.y - b.max.y) + Math.max(0, b.min.z - box.max.z, box.min.z - b.max.z);
      return { p, gap };
    })
    .sort((a, b) => a.gap - b.gap)
    .slice(0, max)
    .map((x) => x.p);
}

/**
 * The drags along `dir` (unit, world) that bring something of the moved parts level with something of the others: a
 * face with a face, a middle with a middle, a rim with a rim. Sorted by value; the nearest few hundred only.
 */
export function catchesAlong(moved: readonly DragPart[], others: readonly DragPart[], dir: THREE.Vector3): Catch[] {
  const own = moved.flatMap((p) => valuesAlong(p, dir).map((x) => ({ ...x, label: p.label })));
  const theirs = others.flatMap((p) => valuesAlong(p, dir).map((x) => ({ ...x, label: p.label })));
  const out: Catch[] = [];
  const seen = new Set<string>();
  for (const o of own)
    for (const t of theirs) {
      // a face lines up with a face or a side, a rim with a rim, a middle with a middle
      const kindO = o.what.endsWith("rim") ? "rim" : o.what;
      const kindT = t.what.endsWith("rim") ? "rim" : t.what;
      const ok = kindO === kindT || ((kindO === "face" || kindO === "side") && (kindT === "face" || kindT === "side"));
      if (!ok) continue;
      const value = t.v - o.v;
      const key = `${Math.round(value * 1000)}|${t.label}|${kindT}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ value, what: `${kindO === "rim" ? "rim" : kindO} level with ${t.label}'s ${t.what}`, at: [t.at.x, t.at.y, t.at.z] });
      if (out.length > 3000) break;
    }
  return out.sort((a, b) => a.value - b.value);
}

/**
 * The pushes along `dir` (unit, world) that bring a face now at `from` level with a flat face or a side of the parts
 * given (its own part among them): a value for each, sorted.
 */
export function levelsAlong(from: THREE.Vector3, parts: readonly DragPart[], dir: THREE.Vector3): Catch[] {
  const o = from.dot(dir);
  const out: Catch[] = [];
  const seen = new Set<string>();
  for (const p of parts)
    // (a face before a side of its box at the same place, for the words)
    for (const t of valuesAlong(p, dir).sort((x, y) => Number(x.what !== "face") - Number(y.what !== "face"))) {
      if (t.what !== "face" && t.what !== "side") continue;
      const value = t.v - o;
      if (Math.abs(value) < 1e-4) continue;
      const key = `${Math.round(value * 1000)}|${p.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ value, what: `level with ${p.label}'s ${t.what}`, at: [t.at.x, t.at.y, t.at.z] });
    }
  return out.sort((a, b) => a.value - b.value);
}
