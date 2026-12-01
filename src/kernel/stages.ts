// The feature tree's pictures and its scrubbing through a build (app/stages.ts): a part built a step at a time, its
// solid kept after each step the tree lists and meshed for that step's picture and for the 3D view. The faces each
// step made are marked: the faces of the solid after it that do not lie on the solid before it (a hole's wall, a
// fillet, a boss's sides and top, a shell's inside, a face a draft tilted), told apart from the faces the step only
// trimmed (the top a hole goes through), so the picture and the view show what that step changed.
//
// Each stage is asked for on its own and carries on from the stage before while the worker still has it, so a
// part's pictures cost about one build of the part, and the worker takes builds and checks between stages.

import * as R from "replicad";
import type { Shape3D } from "replicad";
import { buildPartTo, meshShape, type MeshData, type PartSoFar } from "./build";
import type { PartRecipe, V3 } from "./recipe";
import { cornerViews } from "./stagePicture";

export interface StageRequest {
  /** this stage's key (its recipe's hash) */
  key: string;
  /** the part up to the end of this stage's step */
  recipe: PartRecipe;
  /** the stage before: its key and how many of the recipe's ops it ends after */
  prev: { key: string; ops: number } | null;
  /** build the detail the 3D view shows (knurls, cosmetic steps), threads left plain */
  detail: boolean;
  /** how much of what the step made each picture corner shows (the feature tree's pictures); false: not wanted */
  views?: boolean;
}

export interface StageResult {
  /** the part after this step; the triangles of the faces this step made come last */
  mesh: MeshData;
  /** index (into mesh.indices) where the faces this step made begin */
  changedFrom: number;
  /** what share of the part's surface this step made */
  changedShare: number;
  bbox: [V3, V3];
  /** how much of what the step made shows from each of the picture corners (stagePicture.ts CORNERS) */
  views: number[] | null;
  ms: number;
}

interface Kept {
  so: PartSoFar;
  ops: number;
  detail: boolean;
  /** the solid's faces by the hash its mesh's face groups carry */
  hashes: Set<number>;
  /** its faces' kinds and boxes, read when the next stage asks what is new */
  faces: { face: R.Face; kind: string; box: [V3, V3] }[] | null;
  used: number;
}

const kept = new Map<string, Kept>();
let tick = 0;
/** stages kept for carrying on from: a long part's whole build, and a little over */
const MAX_KEPT = 40;
/** how far a point may be from a face to lie on it, mm */
const ON = 2e-3;

function hashesOf(mesh: MeshData): Set<number> {
  const out = new Set<number>();
  const g = mesh.faceGroups;
  if (g) for (let i = 2; i < g.length; i += 3) out.add(g[i]);
  return out;
}

function boxOf(s: { boundingBox: R.BoundingBox }): [V3, V3] {
  const bb = s.boundingBox;
  const [a, b] = bb.bounds;
  bb.delete();
  return [
    [a[0], a[1], a[2]],
    [b[0], b[1], b[2]],
  ];
}

const inBox = (p: V3, b: [V3, V3], pad: number) => p[0] >= b[0][0] - pad && p[0] <= b[1][0] + pad && p[1] >= b[0][1] - pad && p[1] <= b[1][1] + pad && p[2] >= b[0][2] - pad && p[2] <= b[1][2] + pad;

function facesOf(k: Kept) {
  if (k.faces) return k.faces;
  k.faces = k.so.shape.faces.map((face) => ({ face, kind: String(face.geomType), box: boxOf(face) }));
  return k.faces;
}

/** The shape's faces whose hash is one of `want`, by hash. */
function facesByHash(shape: Shape3D, want: Set<number>): Map<number, R.Face> {
  const oc = R.getOC() as unknown as { ReplicadShapeHasher: { HashCode(s: unknown, max: number): number } };
  const out = new Map<number, R.Face>();
  for (const f of shape.faces) {
    const h = oc.ReplicadShapeHasher.HashCode(f.wrapped, R.HASH_CODE_MAX);
    if (want.has(h) && !out.has(h)) out.set(h, f);
    else f.delete();
  }
  return out;
}

/**
 * Up to four points on a face: the middles of its largest triangles in the mesh, moved onto the face itself when it
 * is curved (a coarse mesh's triangles cut inside a curve).
 */
function samples(f: R.Face, mesh: MeshData, start: number, count: number, flat: boolean): V3[] {
  const P = mesh.positions;
  const I = mesh.indices;
  const tris: { c: V3; area: number }[] = [];
  for (let t = start; t + 2 < start + count; t += 3) {
    const a = I[t] * 3,
      b = I[t + 1] * 3,
      c = I[t + 2] * 3;
    const ux = P[b] - P[a],
      uy = P[b + 1] - P[a + 1],
      uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a],
      vy = P[c + 1] - P[a + 1],
      vz = P[c + 2] - P[a + 2];
    const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    if (area < 1e-9) continue;
    tris.push({ c: [(P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3], area });
  }
  tris.sort((x, y) => y.area - x.area);
  // the largest triangles, and spread out: a long face's samples should not all sit at one end
  const picked: V3[] = [];
  for (const t of tris) {
    if (picked.length >= 4) break;
    if (picked.some((p) => Math.hypot(p[0] - t.c[0], p[1] - t.c[1], p[2] - t.c[2]) < 1e-3)) continue;
    picked.push(t.c);
  }
  if (flat) return picked;
  return picked.map((p) => {
    try {
      const [u, v] = f.uvCoordinates(p);
      const b = f.UVBounds;
      const du = b.uMax - b.uMin,
        dv = b.vMax - b.vMin;
      if (!(du > 0) || !(dv > 0)) return p;
      const q = f.pointOnSurface((u - b.uMin) / du, (v - b.vMin) / dv);
      const out: V3 = [q.x, q.y, q.z];
      q.delete();
      return out;
    } catch {
      return p;
    }
  });
}

/**
 * The faces (by mesh hash) of the solid after a step that the step made. A face the solid before had too (the same
 * face, untouched) is not; nor is one lying on a face of the solid before (trimmed by the step: a plate's top with a
 * new hole through it). The rest are: their surface is new.
 */
function madeFaces(shape: Shape3D, mesh: MeshData, before: Kept): Set<number> {
  const g = mesh.faceGroups;
  const made = new Set<number>();
  if (!g) return made;
  const fresh: { id: number; start: number; count: number }[] = [];
  for (let i = 0; i + 2 < g.length; i += 3) if (!before.hashes.has(g[i + 2])) fresh.push({ id: g[i + 2], start: g[i], count: g[i + 1] });
  if (!fresh.length) return made;
  const olds = facesOf(before);
  const faces = facesByHash(shape, new Set(fresh.map((f) => f.id)));
  const dist = new R.DistanceTool();
  try {
    for (const fr of fresh) {
      const f = faces.get(fr.id);
      if (!f) {
        made.add(fr.id);
        continue;
      }
      const kind = String(f.geomType);
      const pts = samples(f, mesh, fr.start, fr.count, kind === "PLANE");
      const onBefore = pts.length > 0 && pts.every((p) => {
        const v = R.makeVertex(p);
        try {
          return olds.some((o) => o.kind === kind && inBox(p, o.box, ON) && dist.distanceBetween(v, o.face) <= ON);
        } catch {
          return false;
        } finally {
          v.delete();
        }
      });
      if (!onBefore) made.add(fr.id);
    }
  } finally {
    dist.delete();
    for (const f of faces.values()) f.delete();
  }
  return made;
}

/** The mesh with the made faces' triangles moved to the end (face groups following), and where they begin. */
function madeLast(mesh: MeshData, made: Set<number> | "all"): { mesh: MeshData; changedFrom: number; changedShare: number } {
  const g = mesh.faceGroups;
  const I = mesh.indices;
  if (made === "all" || !g) return { mesh, changedFrom: made === "all" ? 0 : I.length, changedShare: made === "all" ? 1 : 0 };
  const keep: number[] = [];
  const moved: number[] = [];
  for (let i = 0; i + 2 < g.length; i += 3) (made.has(g[i + 2]) ? moved : keep).push(i);
  const indices = new Uint32Array(I.length);
  const groups = new Int32Array(g.length);
  let at = 0;
  let gi = 0;
  const P = mesh.positions;
  let total = 0;
  let mine = 0;
  for (const list of [keep, moved])
    for (const i of list) {
      const start = g[i],
        count = g[i + 1];
      indices.set(I.subarray(start, start + count), at);
      groups[gi++] = at;
      groups[gi++] = count;
      groups[gi++] = g[i + 2];
      let area = 0;
      for (let t = start; t + 2 < start + count; t += 3) {
        const a = I[t] * 3,
          b = I[t + 1] * 3,
          c = I[t + 2] * 3;
        const ux = P[b] - P[a],
          uy = P[b + 1] - P[a + 1],
          uz = P[b + 2] - P[a + 2];
        const vx = P[c] - P[a],
          vy = P[c + 1] - P[a + 1],
          vz = P[c + 2] - P[a + 2];
        area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      }
      total += area;
      if (list === moved) mine += area;
      at += count;
    }
  const changedFrom = keep.reduce((n, i) => n + g[i + 1], 0);
  return { mesh: { ...mesh, indices, faceGroups: groups }, changedFrom, changedShare: total > 0 ? mine / total : 0 };
}

function forget(key: string) {
  const k = kept.get(key);
  if (!k) return;
  kept.delete(key);
  for (const f of k.faces ?? []) f.face.delete();
}

function trim() {
  while (kept.size > MAX_KEPT) {
    let oldest = "";
    let at = Infinity;
    for (const [key, k] of kept)
      if (k.used < at) {
        at = k.used;
        oldest = key;
      }
    forget(oldest);
  }
}

/** A whole part the worker has built already (its cache), by its recipe's hash: the solid so far and its mesh. */
export type BuiltPart = (key: string) => { so: PartSoFar; mesh: MeshData } | null;

/**
 * Build one stage of a part (carrying on from the stage before when it is kept), mesh it and mark what it made. A
 * stage before that is a whole part the worker has built (`built`: a fillet tried on a part as it is) is taken from
 * there rather than built again.
 */
export function buildStage(req: StageRequest, built?: BuiltPart): StageResult {
  const t0 = performance.now();
  const opts = { detail: req.detail, threads: false };
  let before = req.prev ? kept.get(req.prev.key) : undefined;
  if (before && before.detail !== req.detail) before = undefined;
  // the stage before was let go (or the worker restarted): build it again, to carry on from and to compare with
  if (req.prev && !before) {
    const whole = req.detail ? null : built?.(req.prev.key);
    if (whole) {
      // its own handle on the solid: the cache may let its copy go
      before = { so: { ...whole.so, shape: whole.so.shape.clone() }, ops: req.prev.ops, detail: false, hashes: hashesOf(whole.mesh), faces: null, used: ++tick };
    } else {
      const so = buildPartTo(req.recipe, req.prev.ops, opts);
      const mesh = meshShape(so.shape, "preview");
      before = { so, ops: req.prev.ops, detail: req.detail, hashes: hashesOf(mesh), faces: null, used: ++tick };
    }
    kept.set(req.prev.key, before);
  }
  if (before) before.used = ++tick;
  const so = buildPartTo(req.recipe, req.recipe.ops.length, opts, before && req.prev ? { ops: req.prev.ops, so: before.so } : undefined);
  const raw = meshShape(so.shape, "preview");
  const made = before ? madeFaces(so.shape, raw, before) : "all";
  const out = madeLast(raw, made);
  kept.set(req.key, { so, ops: req.recipe.ops.length, detail: req.detail, hashes: hashesOf(raw), faces: null, used: ++tick });
  trim();
  const bbox = boxOf(so.shape);
  const { positions, normals, indices } = out.mesh;
  const views = made === "all" || !(out.changedShare > 0) || req.views === false ? null : cornerViews({ positions, normals, indices, changedFrom: out.changedFrom }, bbox);
  return { mesh: out.mesh, changedFrom: out.changedFrom, changedShare: out.changedShare, bbox, views, ms: performance.now() - t0 };
}

/** Let every kept stage go (the worker is asked to free memory). */
export function dropStages() {
  for (const key of [...kept.keys()]) forget(key);
}
