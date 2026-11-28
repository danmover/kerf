// How far a mesh's triangles are from the true surface, for faces the kernel has no numbers for.
//
// A flat face lies on a plane and a round one about an axis, and the geometry core (src/geom) holds their triangles
// to those. A spline, a sweep or a loft (a spring's wire, a propeller's blade, a bicycle's tubes) it cannot describe,
// so all it could say was that the surface lies within the most a mesher has been seen to stray: a millimetre. Two
// parts a few tenths apart then looked as if they might overlap, and each such pair cost an exact boolean, a second
// or more with a spring in it.
//
// Here the straying is measured instead. The mesher gives each corner of a triangle its place on the surface (u, v).
// Halfway between two corners in (u, v) the surface is where it is, and how far that point is from the triangle is how
// far the surface has bulged from it there. It is taken at the middle of every edge and at the middle of every
// triangle. Between those the surface can bulge further: by a third at most where it bends evenly, and the answer
// allows half as much again, and a little.
//
// (The distance is to the triangle, not to the point of it with the same (u, v): on a loft whose (u, v) run unevenly
// the two are a millimetre apart along the surface where the surface is a tenth of a millimetre off the triangle.)
//
// It has to be done while the mesh is the one the kernel last made: the corners' (u, v) are read from the solid,
// which keeps only its latest triangles.

import * as R from "replicad";
import type { Shape3D } from "replicad";

/** What is allowed on top of the furthest the surface was found from its triangles: half as much again, and this, mm. */
const MARGIN = 1.5;
const FLOOR = 0.002;

interface OcPnt {
  X(): number;
  Y(): number;
  Z(): number;
  Transformed(t: unknown): OcPnt;
  delete(): void;
}
interface OcTriangulation {
  isNull?(): boolean;
  IsNull?(): boolean;
  HasUVNodes(): boolean;
  NbNodes(): number;
  NbTriangles(): number;
  Node(i: number): OcPnt;
  UVNode(i: number): { X(): number; Y(): number; delete(): void };
  Triangle(i: number): { Value(k: number): number; delete(): void };
  delete(): void;
}
interface OcAdaptor {
  GetType(): unknown;
  /** the point of the surface at (u, v), written into `into` */
  D0(u: number, v: number, into: OcPnt): void;
  delete(): void;
}
interface Oc {
  TopExp_Explorer: new (s: unknown, a: unknown, b: unknown) => { More(): boolean; Next(): void; Current(): unknown; delete(): void };
  TopAbs_ShapeEnum: { TopAbs_FACE: unknown; TopAbs_SHAPE: unknown };
  TopoDS: { Face(s: unknown): unknown };
  ReplicadShapeHasher: { HashCode(s: unknown, max: number): number };
  GeomAbs_SurfaceType: Record<string, unknown>;
  BRepAdaptor_Surface: new (face: unknown, restrict: boolean) => OcAdaptor;
  gp_Pnt: new () => OcPnt;
  TopLoc_Location: new () => { Transformation(): { delete(): void }; delete(): void };
  BRep_Tool: { Triangulation(face: unknown, loc: unknown, purpose: number): OcTriangulation | null };
}

/** Where the surface is looked at, as weights of a triangle's three corners: its middle, and the middle of each edge. */
const LOOKS: [number, number, number][] = [
  [1 / 3, 1 / 3, 1 / 3],
  [0.5, 0.5, 0],
  [0, 0.5, 0.5],
  [0.5, 0, 0.5],
];

/** The square of the distance from a point to a triangle (corners at `a`, `b`, `c` in `P`, three numbers each). */
function toTriangle2(px: number, py: number, pz: number, P: Float64Array, a: number, b: number, c: number): number {
  const ax = P[a], ay = P[a + 1], az = P[a + 2];
  const abx = P[b] - ax, aby = P[b + 1] - ay, abz = P[b + 2] - az;
  const acx = P[c] - ax, acy = P[c + 1] - ay, acz = P[c + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  // the nearest point of the triangle, as a + v ab + w ac
  let v = 0,
    w = 0;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (!(d1 <= 0 && d2 <= 0)) {
    const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) v = 1;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) v = d1 / (d1 - d3);
    else if (d6 >= 0 && d5 <= d6) w = 1;
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) w = d2 / (d2 - d6);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      v = 1 - w;
    } else {
      const all = va + vb + vc;
      v = vb / all;
      w = vc / all;
    }
  }
  const dx = apx - v * abx - w * acx;
  const dy = apy - v * aby - w * acy;
  const dz = apz - v * abz - w * acz;
  return dx * dx + dy * dy + dz * dz;
}

/** One face's straying, mm, or NaN when it cannot be measured (no (u, v) kept with its triangles). */
function strayOf(oc: Oc, face: unknown, ad: OcAdaptor): number {
  const loc = new oc.TopLoc_Location();
  const at = new oc.gp_Pnt();
  let tri: OcTriangulation | null = null;
  let trsf: { delete(): void } | null = null;
  try {
    tri = oc.BRep_Tool.Triangulation(face, loc, 0);
    if (!tri || (tri.isNull ? tri.isNull() : tri.IsNull?.()) || !tri.HasUVNodes()) return NaN;
    trsf = loc.Transformation();
    const n = tri.NbNodes();
    const P = new Float64Array(n * 3);
    const UV = new Float64Array(n * 2);
    for (let i = 1; i <= n; i++) {
      const local = tri.Node(i);
      const p = local.Transformed(trsf);
      P[(i - 1) * 3] = p.X();
      P[(i - 1) * 3 + 1] = p.Y();
      P[(i - 1) * 3 + 2] = p.Z();
      p.delete();
      local.delete();
      const q = tri.UVNode(i);
      UV[(i - 1) * 2] = q.X();
      UV[(i - 1) * 2 + 1] = q.Y();
      q.delete();
    }
    let worst2 = 0;
    // an edge between two triangles is looked at once
    const seen = new Set<number>();
    const nt = tri.NbTriangles();
    for (let t = 1; t <= nt; t++) {
      const T = tri.Triangle(t);
      const ids = [T.Value(1) - 1, T.Value(2) - 1, T.Value(3) - 1];
      T.delete();
      for (const w of LOOKS) {
        if (w[0] === 0 || w[1] === 0 || w[2] === 0) {
          const [a, b] = w[2] === 0 ? [ids[0], ids[1]] : w[0] === 0 ? [ids[1], ids[2]] : [ids[2], ids[0]];
          const key = Math.min(a, b) * n + Math.max(a, b);
          if (seen.has(key)) continue;
          seen.add(key);
        }
        let u = 0,
          v = 0;
        for (let k = 0; k < 3; k++) {
          u += w[k] * UV[ids[k] * 2];
          v += w[k] * UV[ids[k] * 2 + 1];
        }
        ad.D0(u, v, at);
        const d2 = toTriangle2(at.X(), at.Y(), at.Z(), P, ids[0] * 3, ids[1] * 3, ids[2] * 3);
        if (d2 > worst2) worst2 = d2;
      }
    }
    return MARGIN * Math.sqrt(worst2) + FLOOR;
  } catch {
    return NaN;
  } finally {
    trsf?.delete();
    try {
      tri?.delete();
    } catch {
      /* a null handle */
    }
    loc.delete();
    at.delete();
  }
}

/**
 * For the mesh the kernel has just made of `shape`: one number per face group, how far that face's triangles may be
 * from its true surface, mm. 0 for flat and round faces (the geometry core has their exact shapes), NaN where it
 * could not be measured. Undefined when the solid has no face that needs it.
 */
export function faceStrays(shape: Shape3D, groups: { faceId: number }[]): Float32Array | undefined {
  const oc = R.getOC() as unknown as Oc;
  const ga = oc.GeomAbs_SurfaceType;
  const exact = new Set([ga.GeomAbs_Plane, ga.GeomAbs_Cylinder, ga.GeomAbs_Cone, ga.GeomAbs_Sphere, ga.GeomAbs_Torus]);
  const byHash = new Map<number, number>();
  const ex = new oc.TopExp_Explorer(shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  try {
    for (; ex.More(); ex.Next()) {
      const cur = ex.Current();
      const h = oc.ReplicadShapeHasher.HashCode(cur, R.HASH_CODE_MAX);
      if (byHash.has(h)) continue;
      const face = oc.TopoDS.Face(cur);
      let ad: OcAdaptor | null = null;
      try {
        ad = new oc.BRepAdaptor_Surface(face, false);
        if (!exact.has(ad.GetType())) byHash.set(h, strayOf(oc, face, ad));
      } catch {
        byHash.set(h, NaN);
      } finally {
        ad?.delete();
      }
    }
  } finally {
    ex.delete();
  }
  if (!byHash.size) return undefined;
  const out = new Float32Array(groups.length);
  groups.forEach((g, i) => {
    out[i] = byHash.get(g.faceId) ?? 0;
  });
  return out;
}
