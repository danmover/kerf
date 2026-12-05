// Thin walls as shells. A carbon layup is made as its outer surface with the plies laid inside it, so it is modelled
// as that surface carrying a skin as thick as the laminate; a sheet-metal part (or another part that is one thin
// wall) as one of its faces carrying the sheet behind it. Small cubes would have to be thinner than the wall to bend
// like it, which a bike frame's 1.1 mm laminate or a 1.5 mm bracket never allows at a sensible count; shells bend
// and stretch like the wall with a few thousand triangles.
//
// The surface is remeshed into even triangles (shellMesh.ts), each a flat shell with six freedoms per corner and the
// wall's material offset behind its face (shellElement.ts), and the whole system is solved directly (sparse.ts).
// Stresses are worked out on both faces of the wall: a sheet shows each face its own, a laminate's outside shows the
// worse of its two faces (the inside one cannot be seen). Several shell parts that touch are joined where they meet.

import { allowableStress, type MechMaterial } from "../materials";
import { describeRegion, type RegionSpec } from "../spec";
import { principal, vonMises } from "./element";
import { SHELL_SECTION, type LargePath, type ShellBars, type ShellCore, type WallSpot } from "./core";
import { feCoreNow } from "./solver";
import { BlockSystem, factorBlocks, nodeLinks, type BlockMatrix } from "./sparse";
import { planeQ, shellFrame, shellLocalK, shellLocalKg, shellStrains, toLocal18, toWorld18, type ShellFrame, type ShellLocal } from "./shellElement";
import { findPatches, ontoSmooth, remesh, sizeField, subSurface, TriBVH, wallSide, weld, type SurfaceMesh } from "./shellMesh";
import { failureStrength, fibreField, laminate, newPlyCheck, plyCheck, PLY_FAILURES, qBar, type FibreField, type FibreRule, type Laminate, type PlyFailure, type PlyMaterial } from "./laminate";
import { FeaError, type Band, type BucklingResult, type LargeBucklingResult, type ModalResult, type ModeResult, type PartField, type Progress, type SafetyAt, type StructuralInput, type StructuralResult } from "./structural";
import { bandOf, firstYieldOf, IMPERFECTION_SHARE, LARGE_BELOW, LARGE_FAR, LARGE_FIRST, LARGE_NEWTONS, LARGE_TOL, LARGE_UPTO, NearSet, peakAt, singular } from "./tetStructural";
import { dampModes } from "./vibration";
import type { V3 } from "./voxel";

const G0 = 9.80665;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** How a part is a thin wall, for shell elements. */
export interface ShellPart {
  /**
   * laminate: its whole outer surface is a skin t thick laid inside it (a carbon layup); sheet: one of its faces
   * carries a sheet t thick (sheet metal); wall: a thin-walled part whose wall is measured from its two faces
   */
  kind: "laminate" | "sheet" | "wall";
  /** the laminate's or the sheet's thickness, mm (a wall's is measured) */
  t?: number;
  /** a composite wall's plies, in place of an even quasi-isotropic laminate */
  plies?: ShellPlies;
  /** a wall picked by its shape (thinByShape), not asked for: where it cannot be modelled as one wall it is a solid, unremarked */
  byShape?: boolean;
}

/** A part is a thin wall by its shape when its material's mean thickness is under this share of its size... */
const THIN_OF_SIZE = 0.08;
/** ...and its surface is this many times wider than that thickness (so a rod or a shaft, thin but narrow, is not one). */
const WIDE_OF_THICK = 8;

/**
 * Whether a closed surface (positions, 3 numbers a point, and triangles) is a thin wall for its size, as a tube's, a
 * sheet's or an enclosure's wall is: its material's mean thickness (twice its volume over its area) small beside its
 * size, and its surface (half its area, over its size) wide beside that thickness.
 */
export function thinByShape(P: ArrayLike<number>, I: ArrayLike<number>): boolean {
  let vol = 0,
    area = 0;
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], P[i + k]);
      hi[k] = Math.max(hi[k], P[i + k]);
    }
  for (let t = 0; t < I.length; t += 3) {
    const a = 3 * I[t],
      b = 3 * I[t + 1],
      c = 3 * I[t + 2];
    const u = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const v = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    area += Math.hypot(n[0], n[1], n[2]) / 2;
    vol += (P[a] * n[0] + P[a + 1] * n[1] + P[a + 2] * n[2]) / 6;
  }
  const size = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const t = (2 * Math.abs(vol)) / area;
  return t > 0 && t <= THIN_OF_SIZE * size && area / 2 / size >= WIDE_OF_THICK * t;
}

/** One ply of a stack: its angle from 0° (degrees, counterclockwise seen from outside), material and thickness, mm. */
export interface ShellPly {
  angle: number;
  m: PlyMaterial;
  t: number;
}

/** A wall's plies: a stack laid from the outer surface inward, and more plies inside it over zones. */
export interface ShellPlies {
  plies: ShellPly[];
  /** plies added inside the stack over a region: reinforcement at joints, bearing seats and bolts */
  patches: { region: RegionSpec; plies: ShellPly[]; label: string }[];
  /** the layup as written, for the report: "[0/±45/90]s of T700-class carbon UD" */
  label: string;
  /** where 0° runs (default "auto": along the tubes on a part made of tubes, else along its length) */
  fibre?: FibreRule;
}

/** How a wall's plies came out: the first ply to fail and how, and the factor that breaks fibres. */
export interface ShellPliesResult {
  label: string;
  /** where 0° runs, in words: "along its tubes", "along its length (X)", "along (0, 0, 1)" */
  fibre: string;
  /** the plies through the wall from the outside in (the zones' plies after the stack) */
  stack: { angle: number; material: string; t: number; zone?: string }[];
  /** the base stack's thickness, mm */
  t: number;
  /** first-ply failure (Tsai–Wu): the factor on the loads that cracks the first ply, which ply (from 1), how, where */
  first: { safety: number; ply: number; angle: number; material: string; failure: PlyFailure; at: V3; strength: number };
  /** the factor on the loads at which stress along the fibres reaches their strength, and where */
  fibreSafety: number;
  fibreAt: V3;
  /** each ply's own lowest Tsai–Wu factor and how it would fail */
  perPly: { ply: number; angle: number; material: string; safety: number; failure: PlyFailure; zone?: string }[];
  /** share of the wall's area squeezed thinner than its plies (where two walls meet inside the part) */
  squeezed: number;
  /** share of the area where the 0° direction asked for runs nearly square to the wall, so 0° follows the part there */
  fallback: number;
}

export interface ShellPartResult {
  part: string;
  kind: ShellPart["kind"];
  /** the wall modelled: mean thickness and its range, mm */
  t: number;
  tMin: number;
  tMax: number;
  /** area of the surface the shell lies on, mm² */
  area: number;
  elements: number;
  /** peak von Mises stress on either face, MPa, and where */
  stress: number;
  at: V3;
  safety: number;
  /** a composite wall's plies, when it was given them */
  plies?: ShellPliesResult;
}

export interface ShellResult {
  parts: ShellPartResult[];
  elements: number;
  nodes: number;
  /** joins between shell parts that touch */
  ties: number;
  /** the lowest buckling factor of the loads as given, and the part that moves most in that shape */
  buckling?: { factor: number; part: string };
  /** how the walls were modelled, in words */
  notes: string[];
}

/** A part that is not one wall: when shells were chosen rather than asked for, the solid elements take it. */
export class ShellFallback extends Error {
  constructor(
    message: string,
    readonly part: string,
  ) {
    super(message);
  }
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const AXIS = ["X", "Y", "Z"];
/** a line's direction in words: an axis when it is one */
const lineText = (d: V3) => {
  const k = [0, 1, 2].reduce((b, i) => (Math.abs(d[i]) > Math.abs(d[b]) ? i : b), 0);
  const u = d[k] < 0 ? scale(d, -1) : d;
  return Math.abs(u[k]) > 0.999 ? AXIS[k] : `(${u.map((x) => fmt(x, 2)).join(", ")})`;
};
function fibreWords(f: FibreField): string {
  return f.how === "tubes" ? "along its tubes" : f.how === "length" ? `along its length (${lineText(f.dir)})` : `along ${lineText(f.dir)}`;
}
/** a triangle's stiffness before it is built */
const NO_LOCAL = { K: new Float64Array(0) } as ShellLocal;
const fmt = (x: number, d = 1) => (Math.round(x * 10 ** d) / 10 ** d).toString();

interface ShellEl {
  n: [number, number, number];
  part: number;
  t: number;
  fr: ShellFrame;
  loc: ShellLocal;
  /** world stiffness, 18 × 18 */
  Kw: Float64Array;
  /** outward unit normal of the face the shell lies on (the material is behind it) */
  nrm: V3;
  /** how thick the part leaves room for (a laminate meets the one from the other side in the middle), mm */
  room: number;
  /** a composite wall's plies through this triangle */
  lam?: ElPlies;
}

/** the plies through one triangle, from the outside in */
interface ElPlies {
  L: Laminate;
  m: PlyMaterial[];
  /** each ply's angle in the triangle's axes, radians */
  a: Float64Array;
  /** each ply's number in its part's list (the stack, then the zones' plies) */
  idx: Int32Array;
  /** the outer and inner plies' stiffness in the triangle's axes, for the stresses on the faces */
  qTop: Float64Array;
  qBot: Float64Array;
}

interface PartSurf {
  pi: number;
  kind: ShellPart["kind"];
  /** the part's own welded surface, for distances to it */
  full: TriBVH;
  /** the face kept, before and after remeshing */
  side: SurfaceMesh;
  /** the true surface's normals at the side's triangles' corners, 9 per triangle (the kernel's, where the part has them) */
  sideN: Float64Array | null;
  sideT: number[];
  /** each side triangle's room for the wall, mm (Infinity where nothing is behind it) */
  sideRoom: number[];
  mesh: SurfaceMesh;
  meshBvh: TriBVH;
  node0: number;
  el0: number;
  elN: number;
  /** each remeshed triangle's element (−1: too small to keep) */
  elOfTri: Int32Array;
  area: number;
  size: number;
  h: number;
}

/** A region's nodes on the walls, each with its share of it (area, or along an outline its length times the wall). */
interface Sel {
  nodes: number[];
  w: number[];
  area: number;
  /** a face region (held flat when it is an outline) */
  face: boolean;
  rim: boolean;
  dir?: V3;
  /** triangles under the region and which way the face it is on faces (for pressure) */
  els: { e: number; n: V3 }[];
  /** an edge region's outline direction at each of its nodes, along the outline it covers */
  tau?: Map<number, V3>;
  /** where on the wall a node's share of a load acts, from the node: the far face's point, an edge's middle */
  lever?: Map<number, V3>;
}

/** A composite wall's plies and where their fibres run. */
interface PartPlies {
  /** the part's plies in order (the stack, then each zone's), each with its zone and nominal depth to its middle */
  list: { angle: number; m: PlyMaterial; t: number; zone?: string; depth: number }[];
  field: FibreField;
  /** the stack's own thickness, mm */
  t: number;
  squeezedA: number;
  /** how far the plies were stretched or squeezed to fit a measured wall: the mean of |factor − 1| */
  fitted: number;
}

/**
 * How the study spread a load (or a mass's weight) over its region: its shares added up, and for a moment the
 * region's middle and the turn about it that its points take (each point's force: its share × al × its place from c).
 * A finer look spreads the same load over its own part of the region by these, so each unit of area carries what it
 * carried in the study.
 */
interface LoadPlan {
  tw: number;
  /** a bearing's: its shares, each times how squarely its place faces the push, added up */
  ws?: number;
  c?: V3;
  al?: V3;
}

/** A wall model a finer look is cut from: the study's own, or a look's. */
interface WallModel {
  surfs: PartSurf[];
  els: ShellEl[];
  /** each triangle's corner normals (9 a triangle) */
  dirs: Float64Array;
  /** the movements (6 a node) */
  U: Float64Array;
  nn: number;
  nodeP: ArrayLike<number>;
  /** its cut edges (where it was cut from the model it looks into), as node pairs a·nn + b with a < b */
  cut: Set<number>;
  /** each node joined to another wall's */
  tied: Uint8Array;
  /** each face region's triangles, or that it took the outline */
  selected: Map<RegionSpec, Set<number> | "rim">;
  /** per node: the von Mises stress on either face (2 a node), and a composite wall's worst ply's use of its strength */
  vm: Float64Array;
  use: Float64Array;
}

/**
 * One wall's part of a look: its mesh, each triangle's element in the model looked into (−1: none), the movements its
 * cut edges' nodes are held at (6 a node, NaN where free), the corner normals of the triangles there (9 a triangle,
 * NaN where the look works them out), each node's own in the model looked into (−1: a new one), and its cut edges
 * (node pairs).
 */
interface WallPiece {
  wall: number;
  mesh: SurfaceMesh;
  from: Int32Array;
  held: Float64Array;
  dir: Float64Array;
  parent: Int32Array;
  cut: number[];
}

/** A finer look into a wall model: the model, its walls' pieces, the look's element size, and what the study spread its loads and springs by. */
interface WallLook {
  M: WallModel;
  pieces: WallPiece[];
  h: number;
  plans: LoadPlan[];
  masses: LoadPlan[];
  springs: number[];
  partPlies: Map<number, PartPlies>;
}

export function runShells(inp: StructuralInput, progress: Progress = () => undefined): StructuralResult {
  const kept: { core: ShellCore | null } = { core: null };
  try {
    return shellStudy(inp, progress, kept);
  } finally {
    kept.core?.drop();
  }
}

/**
 * Nonlinear buckling of walls whose study has more triangles than one and a half times this follows them on a mesh of
 * their own of about this many (coarseLarge): the path factors the walls' tangent at each of its Newton iterations
 */
const LARGE_TRIANGLES = 3000;
/** a coarser study for nonlinear buckling under way (coarseLarge): it follows the walls on its own mesh */
let largeHere = false;

/** Where a wall's surface normal turns by more than this between two triangles, each side keeps its own. */
const FOLD_COS = Math.cos((35 * Math.PI) / 180);
/** Where a wall's outline turns by more than this at a corner, the corner keeps the averaged stress (no one way along). */
const EDGE_COS = Math.cos((45 * Math.PI) / 180);

/** A study's walls solved with its solid parts (mixed.ts): which of the parts are walls (the rest are solids). */
export interface WallMix {
  mine: boolean[];
}

/**
 * What the walls' side of a mixed study asks (shellSteps, and the frame members' side, beams.ts beamSteps, alike):
 * where points would rest on the solids (members only: points 3 a point, and the way along the member each looks
 * from); each load's region's area on the walls, for its share of the load; then to be solved with the solids, given
 * the walls' model (not held), their own supports, loads and entries (as ShellCore.hold takes them), where each node
 * may rest on a solid, what to say of a wall freedom nothing holds, and which parts hold which.
 */
export type WallAsk =
  | { t: "probe"; pts: Float64Array; ways: Float64Array }
  | {
      t: "areas";
      loads: number[];
      /** the walls: their triangles' size (mm, the mean edge), for the members they lie on (mixed.ts thinSteps) */
      h?: number;
    }
  | {
      t: "solve";
      sc: ShellCore;
      pos: Float64Array;
      isFixed: Uint8Array;
      fixedVal: Float64Array;
      f: Float64Array;
      idx: Uint32Array;
      val: Float64Array;
      spots: WallSpot[];
      notHeld: (dof: number) => string;
      /** each node's part (its place in the input), the parts joined to each other (two numbers a join), those a support holds, and how many nodes each support holds */
      partOf: Int32Array;
      links: number[];
      held: number[];
      supports: number[];
      /** walls (for walls and frame members in one model, mixed.ts thinSteps): the triangles, their corners' normals, their sections and the joins as FeCore.shells took them */
      made?: { tris: Uint32Array; dirs: Float64Array | null; secs: Float64Array; links: Uint32Array };
      /** members (likewise): their bars as FeCore.shells takes them, and where a wall's fibre (a to b) lies on them within reach */
      bars?: ShellBars;
      follow?: (a: V3, b: V3, reach: number) => MemberTie[];
      /** walls and members in one model: the nodes before this are the walls', the rest the members' */
      wallNodes?: number;
    };
/**
 * Where a point of a wall's fibre touches a frame member (beams.ts, with walls): the element's nodes, the member's
 * part, the point, and how it moves as one with the member's section there (3 rows of 12: the element's first node's
 * six freedoms, then its second's).
 */
export interface MemberTie {
  n0: number;
  n1: number;
  part: number;
  at: V3;
  C: Float64Array;
}
/**
 * The answers: where the points would rest (5 numbers a point, as JoinedTets.probe gives them; null: not known), with
 * the solid parts' element sizes (mm, in the probe's order of parts); each load's share on the walls; the walls'
 * movement (6 a node) and the part each node rests on (−1: none; a frame member's for a wall node on one), with
 * (walls with members) the walls' solve with the members on them, held as they were (what a buckling check takes),
 * and the forces the ties between walls and members carry at each node (6 a node).
 */
export type WallAnswer = { seats: Float64Array | null; h?: number[] } | { shares: number[] } | { U: Float64Array; on: Int32Array; solve?: (x: Float64Array) => void; forces?: Float64Array };

function shellStudy(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }): StructuralResult {
  const r = shellSteps(inp, progress, kept, null).next();
  if (!r.done) throw new Error("the walls' study asked for the solids it is joined to, and it has none");
  return r.value;
}

/**
 * The study of the walls (shellStudy). With `mix`, only the parts it marks, as one side of a study with solid parts:
 * it asks for each load's share and to be solved with the solids (WallAsk), regions that reach none of its walls hold
 * and load nothing here, and the rest is as alone.
 */
export function* shellSteps(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }, mix: WallMix | null): Generator<WallAsk, StructuralResult, WallAnswer> {
  return (yield* wallSteps(inp, progress, kept, mix, null)) as StructuralResult;
}

/**
 * shellSteps, or with `look` a finer look into a wall model (the bands): its walls' pieces solved alone, held on their
 * cut edges, loaded and held as the study's regions reach them; it gives back its model and stresses (WallModel).
 */
function* wallSteps(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }, mix: WallMix | null, look: WallLook | null): Generator<WallAsk, StructuralResult | WallModel, WallAnswer> {
  const t0 = now();
  const warnings: string[] = [];
  const notes: string[] = [];
  progress("Shells: finding the walls", 0.03);

  // ---- each part's wall: the face to model and the thickness behind it ----
  // (a look: the study's walls, each with the look's mesh)
  const surfs: PartSurf[] = look ? look.pieces.map((pc) => ({ ...look.M.surfs[pc.wall], mesh: pc.mesh, meshBvh: new TriBVH(pc.mesh.P, pc.mesh.T) })) : [];
  for (let pi = 0; pi < inp.parts.length; pi++) {
    if (look) break;
    if (mix && !mix.mine[pi]) continue;
    const p = inp.parts[pi];
    const sp = p.shell;
    if (!sp) throw new FeaError(`${p.name} is not a thin-walled part, so it cannot be analysed with shells. Analyse the thin parts on their own, or use elements: "solid".`);
    const Pp = p.mesh.positions;
    const lo: V3 = [Infinity, Infinity, Infinity],
      hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < Pp.length; i += 3)
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c], Pp[i + c]);
        hi[c] = Math.max(hi[c], Pp[i + c]);
      }
    const size = len(sub(hi, lo));
    if (!(size > 0)) throw new FeaError(`${p.name} has no size to analyse.`);
    const m = weld(Pp, p.mesh.indices, 1e-5 * size + 1e-7);
    // the true surface's normals at each triangle's corners, where the part brings them (the kernel's, from its faces)
    const Np = p.normals && p.normals.length === Pp.length ? p.normals : null;
    const cn = Np ? new Float64Array(9 * (m.T.length / 3)) : null;
    if (cn && Np && m.from)
      for (let t = 0; t < m.from.length; t++)
        for (let k = 0; k < 3; k++) {
          const v = p.mesh.indices[3 * m.from[t] + k];
          for (let c = 0; c < 3; c++) cn[9 * t + 3 * k + c] = Np[3 * v + c];
        }
    // a closed surface listed inside out is turned the right way
    let vol = 0;
    for (let t = 0; t < m.T.length; t += 3) {
      const a = m.T[t] * 3,
        b = m.T[t + 1] * 3,
        c = m.T[t + 2] * 3;
      vol += (m.P[a] * (m.P[b + 1] * m.P[c + 2] - m.P[b + 2] * m.P[c + 1]) - m.P[a + 1] * (m.P[b] * m.P[c + 2] - m.P[b + 2] * m.P[c]) + m.P[a + 2] * (m.P[b] * m.P[c + 1] - m.P[b + 1] * m.P[c])) / 6;
    }
    if (vol < 0)
      for (let t = 0; t < m.T.length; t += 3) {
        const x = m.T[t + 1];
        m.T[t + 1] = m.T[t + 2];
        m.T[t + 2] = x;
        if (cn)
          for (let c = 0; c < 3; c++) {
            const y = cn[3 * t + 3 + c];
            cn[3 * t + 3 + c] = cn[3 * t + 6 + c];
            cn[3 * t + 6 + c] = y;
          }
      }
    findPatches(m, 30);
    const full = new TriBVH(m.P, m.T);
    let tris: number[];
    let tt: number[];
    let room: number[];
    if (sp.kind === "laminate") {
      // the whole outside, the plies behind it; where the part is thinner than two laminates they meet in the middle
      const plyT = (list: ShellPly[]) => list.reduce((x, q) => x + q.t, 0);
      const wall = sp.plies ? plyT(sp.plies.plies) : (sp.t ?? 1.2);
      // as thick as it gets: with every zone's plies inside the stack
      const reach = wall + (sp.plies?.patches.reduce((x, z) => x + plyT(z.plies), 0) ?? 0);
      tris = [];
      tt = [];
      room = [];
      for (let t = 0; t < m.T.length / 3; t++) {
        const a: V3 = [m.P[3 * m.T[3 * t]], m.P[3 * m.T[3 * t] + 1], m.P[3 * m.T[3 * t] + 2]];
        const b: V3 = [m.P[3 * m.T[3 * t + 1]], m.P[3 * m.T[3 * t + 1] + 1], m.P[3 * m.T[3 * t + 1] + 2]];
        const c: V3 = [m.P[3 * m.T[3 * t + 2]], m.P[3 * m.T[3 * t + 2] + 1], m.P[3 * m.T[3 * t + 2] + 2]];
        const nn = cross(sub(b, a), sub(c, a));
        if (!(len(nn) > 0)) continue;
        const n = norm(nn);
        const g = scale(add(add(a, b), c), 1 / 3);
        const hit = full.ray(add(g, scale(n, -1e-7 * size)), scale(n, -1), 2 * reach + 1e-6, (o) => o === t);
        tris.push(t);
        tt.push(hit ? Math.min(wall, hit.s / 2) : wall);
        room.push(hit ? hit.s / 2 : Infinity);
      }
    } else {
      const side = wallSide(m, full, size, sp.t);
      if ("why" in side) throw new ShellFallback(`${p.name} cannot be modelled as one ${sp.kind === "sheet" ? "sheet" : "thin wall"}: ${side.why}`, p.name);
      tris = side.tris;
      // a sheet is as thick as the sheet it is cut from; a wall as thick as it measures
      tt = sp.kind === "sheet" && sp.t ? side.t.map(() => sp.t!) : side.t;
      room = tt.map(() => Infinity);
    }
    const { mesh: sideMesh } = subSurface(m, tris);
    const sideN = cn ? new Float64Array(9 * tris.length) : null;
    if (cn && sideN) tris.forEach((t, j) => sideN.set(cn.subarray(9 * t, 9 * t + 9), 9 * j));
    let area = 0;
    for (let t = 0; t < sideMesh.T.length / 3; t++) {
      const a: V3 = [sideMesh.P[3 * sideMesh.T[3 * t]], sideMesh.P[3 * sideMesh.T[3 * t] + 1], sideMesh.P[3 * sideMesh.T[3 * t] + 2]];
      const b: V3 = [sideMesh.P[3 * sideMesh.T[3 * t + 1]], sideMesh.P[3 * sideMesh.T[3 * t + 1] + 1], sideMesh.P[3 * sideMesh.T[3 * t + 1] + 2]];
      const c: V3 = [sideMesh.P[3 * sideMesh.T[3 * t + 2]], sideMesh.P[3 * sideMesh.T[3 * t + 2] + 1], sideMesh.P[3 * sideMesh.T[3 * t + 2] + 2]];
      area += len(cross(sub(b, a), sub(c, a))) / 2;
    }
    surfs.push({ pi, kind: sp.kind, full, side: sideMesh, sideN, sideT: tt, sideRoom: room, mesh: sideMesh, meshBvh: full, node0: 0, el0: 0, elN: 0, elOfTri: new Int32Array(0), area, size, h: 0 });
  }

  // ---- triangles of about the size the resolution asks for (a few thousand corners in all) ----
  const areaAll = surfs.reduce((s, x) => s + x.area, 0);
  const nodesWanted = Math.max(300, Math.min(6000, Math.round(inp.target / 12)));
  const hAll = inp.h ?? Math.sqrt((2 * areaAll) / (Math.sqrt(3) * nodesWanted));
  progress("Shells: laying the triangles", 0.08);
  for (const s of look ? [] : surfs) {
    const tMin = Math.min(...s.sideT);
    s.h = inp.h ?? Math.min(hAll, s.size / 8);
    // (nonlinear buckling's own coarser mesh, coarseLarge: its bends and curves no finer than a third of its size)
    const hMin = Math.max(0.6 * tMin, s.h / (largeHere ? 3 : 12));
    // (the core lays the same triangles, to the bit, in a fraction of the time)
    s.mesh = feCoreNow()?.remesh(s.side, s.h, Math.min(hMin, s.h)) ?? remesh(s.side, sizeField(s.side, s.h, Math.min(hMin, s.h)));
    // off the display's flat facets onto the curved surface they stand for, where the kernel gives its normals
    if (s.sideN) ontoSmooth(s.side, s.mesh, s.sideN);
    s.meshBvh = new TriBVH(s.mesh.P, s.mesh.T);
  }

  // ---- nodes and elements ----
  const nodeP: number[] = [];
  const nodePart: number[] = [];
  const els: ShellEl[] = [];
  /** a look's: each element's in the model it looks into */
  const elFrom: number[] = [];
  const mats = inp.parts.map((p) => inp.materials[p.material]);
  surfs.forEach((s, si) => {
    s.node0 = nodeP.length / 3;
    s.el0 = els.length;
    for (let i = 0; i < s.mesh.P.length; i++) nodeP.push(s.mesh.P[i]);
    for (let v = 0; v < s.mesh.P.length / 3; v++) nodePart.push(s.pi);
    // (a look: each triangle keeps the wall of the element it was cut from)
    const piece = look?.pieces[si];
    const sideBvh = piece ? null : new TriBVH(s.side.P, s.side.T);
    s.elOfTri = new Int32Array(s.mesh.T.length / 3).fill(-1);
    for (let t = 0; t < s.mesh.T.length / 3; t++) {
      const n: [number, number, number] = [s.node0 + s.mesh.T[3 * t], s.node0 + s.mesh.T[3 * t + 1], s.node0 + s.mesh.T[3 * t + 2]];
      const pa: V3 = [nodeP[3 * n[0]], nodeP[3 * n[0] + 1], nodeP[3 * n[0] + 2]];
      const pb: V3 = [nodeP[3 * n[1]], nodeP[3 * n[1] + 1], nodeP[3 * n[1] + 2]];
      const pc: V3 = [nodeP[3 * n[2]], nodeP[3 * n[2] + 1], nodeP[3 * n[2] + 2]];
      const fr = shellFrame(pa, pb, pc);
      if (!(fr.area > 1e-12 * s.size * s.size)) continue;
      if (piece) {
        const pe = piece.from[t];
        if (pe < 0) continue;
        const E = look!.M.els[pe];
        s.elOfTri[t] = els.length;
        elFrom.push(pe);
        els.push({ n, part: s.pi, t: E.t, fr, loc: NO_LOCAL, Kw: NO_LOCAL.K, nrm: [fr.R[6], fr.R[7], fr.R[8]], room: E.room, ...(E.lam ? { lam: turnPlies(E.lam, E.fr.R, fr.R) } : {}) });
        continue;
      }
      const g = scale(add(add(pa, pb), pc), 1 / 3);
      const hit = sideBvh!.nearest(g);
      const tEl = hit ? s.sideT[hit.tri] : s.sideT[0];
      const room = hit ? s.sideRoom[hit.tri] : s.sideRoom[0];
      s.elOfTri[t] = els.length;
      // the stiffness follows once the plies' fibre directions are known
      els.push({ n, part: s.pi, t: tEl, fr, loc: NO_LOCAL, Kw: NO_LOCAL.K, nrm: [fr.R[6], fr.R[7], fr.R[8]], room });
    }
    s.elN = els.length - s.el0;
    if (!s.elN && !look) throw new FeaError(`${inp.parts[s.pi].name} has no surface left to model as a shell.`);
  });
  const nn = nodeP.length / 3;
  const ne = els.length;
  const posOf = (n: number): V3 => [nodeP[3 * n], nodeP[3 * n + 1], nodeP[3 * n + 2]];
  let scaleLen = 0;
  for (let n = 0; n < nn; n++) scaleLen = Math.max(scaleLen, len(posOf(n)));
  const hMean = look ? look.h : Math.sqrt((4 * areaAll) / (Math.sqrt(3) * Math.max(1, ne)));
  const hNominal = Math.max(...surfs.map((x) => x.h));

  // per node: the area it stands for, its normal, the wall behind it, and the outline it lies on
  const nArea = new Float64Array(nn);
  const nNrm = new Float64Array(3 * nn);
  const nT = new Float64Array(nn);
  const elsOf: number[][] = Array.from({ length: nn }, () => []);
  els.forEach((e, ei) => {
    for (const v of e.n) {
      nArea[v] += e.fr.area / 3;
      for (let c = 0; c < 3; c++) nNrm[3 * v + c] += (e.fr.area / 3) * e.nrm[c];
      nT[v] += (e.fr.area / 3) * e.t;
      elsOf[v].push(ei);
    }
  });
  for (let v = 0; v < nn; v++) {
    if (nArea[v] > 0) nT[v] /= nArea[v];
    const l = Math.hypot(nNrm[3 * v], nNrm[3 * v + 1], nNrm[3 * v + 2]) || 1;
    for (let c = 0; c < 3; c++) nNrm[3 * v + c] /= l;
  }
  const normalOf = (v: number): V3 => [nNrm[3 * v], nNrm[3 * v + 1], nNrm[3 * v + 2]];
  /** the point behind a node on the wall's other face */
  const backOf = (v: number): V3 => sub(posOf(v), scale(normalOf(v), nT[v]));
  // outline: edges with one triangle; each outline node stands for half its outline edges times the wall
  const edgeCount = new Map<number, number>();
  for (const e of els)
    for (let j = 0; j < 3; j++) {
      const a = e.n[j],
        b = e.n[(j + 1) % 3];
      const k = a < b ? a * nn + b : b * nn + a;
      edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
    }
  // (a look's cut edges are not the wall's outline: the wall goes on past them)
  const cutEdges = new Set<number>();
  look?.pieces.forEach((pc, si) => {
    for (let i = 0; i < pc.cut.length; i += 2) {
      const a = surfs[si].node0 + pc.cut[i],
        b = surfs[si].node0 + pc.cut[i + 1];
      cutEdges.add(a < b ? a * nn + b : b * nn + a);
    }
  });
  for (const k of cutEdges) if (edgeCount.has(k)) edgeCount.set(k, 2);
  const rimLen = new Float64Array(nn);
  /** the outline's direction at each outline node */
  const rimDir = new Float64Array(3 * nn);
  for (const [k, c] of edgeCount) {
    if (c !== 1) continue;
    const a = Math.floor(k / nn),
      b = k % nn;
    const d = sub(posOf(b), posOf(a));
    const l = len(d);
    rimLen[a] += l / 2;
    rimLen[b] += l / 2;
    for (const v of [a, b]) {
      // kept pointing one way at a node, whichever way its two edges were listed
      const s = rimDir[3 * v] * d[0] + rimDir[3 * v + 1] * d[1] + rimDir[3 * v + 2] * d[2] < 0 ? -1 : 1;
      for (let c2 = 0; c2 < 3; c2++) rimDir[3 * v + c2] += s * d[c2];
    }
  }
  const tMesh = now();

  // ---- parts that touch are joined where one's wall meets the other ----
  const ties: { a: number; b: number }[] = [];
  if (surfs.length > 1) {
    progress("Shells: joining the parts", 0.2);
    for (let i = 0; i < surfs.length; i++)
      for (let j = 0; j < surfs.length; j++) {
        if (i === j) continue;
        const A = surfs[i],
          B = surfs[j];
        if (i > j && ties.some((t) => nodePart[t.a] === B.pi && nodePart[t.b] === A.pi)) continue;
        const reach = 0.3 + 0.5 * Math.max(...A.sideT, ...B.sideT);
        for (let v = A.node0; v < A.node0 + A.mesh.P.length / 3; v++) {
          const p = posOf(v);
          const d1 = B.full.nearest(p, undefined, reach);
          const d2 = d1 ? d1 : B.full.nearest(backOf(v), undefined, reach);
          if (!d2) continue;
          const hit = B.meshBvh.nearest(d2.q);
          if (!hit) continue;
          // (a look: only where the other wall's piece reaches)
          if (look && len(sub(hit.q, d2.q)) > reach + look.h) continue;
          const corner = hit.w[0] >= hit.w[1] && hit.w[0] >= hit.w[2] ? 0 : hit.w[1] >= hit.w[2] ? 1 : 2;
          ties.push({ a: v, b: B.node0 + B.mesh.T[3 * hit.tri + corner] });
        }
      }
  }

  // ---- regions → nodes ----
  const partsByName = new Map<string, number[]>();
  inp.parts.forEach((p, i) => {
    partsByName.set(p.name, [...(partsByName.get(p.name) ?? []), i]);
    if (p.group && p.group !== p.name) partsByName.set(p.group, [...(partsByName.get(p.group) ?? []), i]);
  });
  const inZone = (z: Extract<RegionSpec, { t: "sphere" | "box" | "cyl" }>, p: V3, pad: number): boolean => {
    switch (z.t) {
      case "sphere":
        return len(sub(p, z.at)) <= z.r + pad;
      case "box":
        return Math.abs(p[0] - z.at[0]) <= z.size[0] / 2 + pad && Math.abs(p[1] - z.at[1]) <= z.size[1] / 2 + pad && Math.abs(p[2] - z.at[2]) <= z.size[2] / 2 + pad;
      case "cyl": {
        const ax = norm(z.axis);
        const v = sub(p, z.at);
        const s = dot(v, ax);
        if (s < -pad || s > z.length + pad) return false;
        return len(sub(v, scale(ax, s))) <= z.d / 2 + pad;
      }
    }
  };
  /** each face region's triangles, or that it took the outline, as select took them (for the looks) */
  const selected = new Map<RegionSpec, Set<number> | "rim">();
  const select = (r: RegionSpec): Sel => {
    const sel: Sel = { nodes: [], w: [], area: 0, face: r.t === "face" || r.t === "extreme", rim: false, els: [] };
    const w = new Map<number, number>();
    if (r.t === "face" || r.t === "extreme") {
      let pis: number[];
      if (r.t === "face") {
        const idx = partsByName.get(r.part);
        if (!idx) throw new FeaError(`face(${r.part}, …): "${r.part}" is not one of the analysed parts (${[...partsByName.keys()].join(", ")}).`);
        pis = idx;
      } else pis = inp.parts.map((_, i) => i);
      const dir = norm(r.dir);
      sel.dir = dir;
      let maxProj = -Infinity;
      for (const pi of pis) {
        const P = inp.parts[pi].mesh.positions;
        for (let i = 0; i < P.length; i += 3) maxProj = Math.max(maxProj, P[i] * dir[0] + P[i + 1] * dir[1] + P[i + 2] * dir[2]);
      }
      const pset = new Set(pis);
      const tol = 0.3 * hMean + 1e-4 * scaleLen;
      // (a look: the triangles cut from those the model looked into took, so the region covers what it covered there;
      // or that model's outline, if it took the outline)
      const was = look?.M.selected.get(r);
      // the wall's faces that face dir at the far side, on either face of the wall
      for (let ei = 0; ei < ne; ei++) {
        const e = els[ei];
        if (!pset.has(e.part)) continue;
        const s = dot(e.nrm, dir);
        if (Math.abs(s) <= 0.5) continue;
        if (look) {
          if (!(was instanceof Set) || !was.has(elFrom[ei])) continue;
        } else {
          const pts = e.n.map((v) => (s > 0 ? posOf(v) : sub(posOf(v), scale(e.nrm, e.t))));
          if (!pts.every((q) => dot(q, dir) >= maxProj - tol)) continue;
        }
        for (const v of e.n) w.set(v, (w.get(v) ?? 0) + e.fr.area / 3);
        if (s < 0) for (const v of e.n) (sel.lever ??= new Map()).set(v, sub(backOf(v), posOf(v)));
        sel.area += e.fr.area;
        sel.els.push({ e: ei, n: s > 0 ? e.nrm : scale(e.nrm, -1) });
      }
      if (sel.els.length) selected.set(r, new Set(sel.els.map((x) => x.e)));
      // else the wall's edge there (the end of a tube, a flange's edge): its outline
      if (!w.size && (!look || was === "rim")) {
        sel.rim = true;
        for (let v = 0; v < nn; v++) {
          if (!pset.has(nodePart[v]) || !(rimLen[v] > 0)) continue;
          if (Math.max(dot(posOf(v), dir), dot(backOf(v), dir)) < maxProj - tol) continue;
          w.set(v, 0);
          (sel.lever ??= new Map()).set(v, scale(sub(backOf(v), posOf(v)), 0.5));
        }
        // each node's share: half the outline within the region on either side of it (a corner where the region's
        // edge meets another outline takes only its own side's, not the other outline's), times the wall; and the
        // outline's direction within the region
        sel.tau = new Map();
        for (const [k, c] of edgeCount) {
          if (c !== 1) continue;
          const a = Math.floor(k / nn),
            b = k % nn;
          if (!w.has(a) || !w.has(b)) continue;
          const d = sub(posOf(b), posOf(a));
          for (const v of [a, b]) {
            w.set(v, w.get(v)! + len(d) / 2);
            const o = sel.tau.get(v);
            sel.tau.set(v, o ? add(o, dot(o, d) < 0 ? scale(d, -1) : d) : d);
          }
        }
        for (const [v, l] of w) {
          const x = (l > 0 ? l : rimLen[v]) * nT[v];
          w.set(v, x);
          sel.area += x;
        }
        selected.set(r, "rim");
      }
    } else if (r.t === "tris") {
      if (mix || look) return sel;
      throw new FeaError(`${describeRegion(r)}: faces named by their triangles are for solids, not thin walls.`);
    } else {
      for (let v = 0; v < nn; v++) {
        const pad = 0.5 * nT[v] + 0.05 * hMean;
        const p = posOf(v),
          b = backOf(v);
        const inside = (q: V3) => inZone(r, q, pad) && (!r.within || inZone(r.within, q, pad));
        if (!inside(p) && !inside(b)) continue;
        w.set(v, nArea[v]);
        sel.area += nArea[v];
      }
      for (let ei = 0; ei < ne; ei++) if (els[ei].n.every((v) => w.has(v))) sel.els.push({ e: ei, n: els[ei].nrm });
    }
    if (!w.size) {
      // (mixed: it may reach the solids instead; a look: it is elsewhere on the walls)
      if (mix || look) return sel;
      throw new FeaError(`${describeRegion(r)} reaches none of the shells' surface, so it holds or loads nothing. Use face(part, dir) on a face or an edge of the wall, or a zone around the place.`);
    }
    for (const [v, x] of w) {
      sel.nodes.push(v);
      sel.w.push(x);
    }
    return sel;
  };

  // ---- composite walls: where each ply's fibres run, the zones' extra plies, then every wall's stiffness ----
  // (a look's triangles keep the plies of those they were cut from)
  const partPlies = look ? look.partPlies : new Map<number, PartPlies>();
  for (const s of look ? [] : surfs) {
    const sp = inp.parts[s.pi].shell?.plies;
    if (!sp) continue;
    // 0° on each triangle
    const ids = Array.from({ length: s.elN }, (_, k) => s.el0 + k);
    const field = fibreField(
      {
        corners: Int32Array.from(ids.flatMap((e) => els[e].n)),
        R: Float64Array.from(ids.flatMap((e) => [...els[e].fr.R])),
        xy: Float64Array.from(ids.flatMap((e) => [...els[e].fr.xy])),
        area: Float64Array.from(ids.map((e) => els[e].fr.area)),
        nodeP,
        nodeN: nNrm,
      },
      sp.fibre ?? "auto",
    );
    const list: PartPlies["list"] = [];
    let depth = 0;
    for (const q of sp.plies) {
      list.push({ ...q, depth: depth + q.t / 2 });
      depth += q.t;
    }
    const stackT = depth;
    // the zones' plies, inside the stack: which triangles each covers
    const extra: number[][] = ids.map(() => []);
    const zoneFirst: number[] = [];
    sp.patches.forEach((z, zi) => {
      zoneFirst.push(list.length);
      for (const q of z.plies) {
        list.push({ ...q, zone: z.label, depth: depth + q.t / 2 });
        depth += q.t;
      }
      let sel: Sel;
      try {
        sel = select(z.region);
      } catch (err) {
        if (err instanceof FeaError) throw new FeaError(`The plies of ${z.label} reach none of the walls, so they add nothing. Put their zone around a place on ${inp.parts[s.pi].name}'s wall.`);
        throw err;
      }
      let got = 0;
      for (const { e } of sel.els)
        if (e >= s.el0 && e < s.el0 + s.elN) {
          extra[e - s.el0].push(zi);
          got++;
        }
      if (!got) warnings.push(`The plies of ${z.label} reach none of ${inp.parts[s.pi].name}'s wall, so they add nothing there.`);
    });
    let squeezedA = 0,
      fit = 0;
    ids.forEach((ei, k) => {
      const e = els[ei];
      const mine: { q: ShellPly; idx: number }[] = sp.plies.map((q, i) => ({ q, idx: i }));
      for (const zi of extra[k]) sp.patches[zi].plies.forEach((q, i) => mine.push({ q, idx: zoneFirst[zi] + i }));
      const total = mine.reduce((x, p) => x + p.q.t, 0);
      // a laminate is as thick as its plies, but meets the one from the other side in the middle; a measured wall
      // (or a sheet) keeps its thickness, and the plies are taken to fill it
      let f: number;
      if (s.kind === "laminate") {
        e.t = Math.min(total, e.room);
        f = e.t / total;
        if (f < 0.999) squeezedA += e.fr.area;
      } else {
        f = e.t / total;
        fit += Math.abs(f - 1) * e.fr.area;
      }
      const laid = mine.map((p) => ({ m: p.q.m, t: p.q.t * f, a: field.phi[k] + (p.q.angle * Math.PI) / 180 }));
      const L = laminate(laid);
      e.lam = {
        L,
        m: laid.map((p) => p.m),
        a: Float64Array.from(laid.map((p) => p.a)),
        idx: Int32Array.from(mine.map((p) => p.idx)),
        qTop: qBar(laid[0].m, laid[0].a),
        qBot: qBar(laid[laid.length - 1].m, laid[laid.length - 1].a),
      };
    });
    const areaPart = ids.reduce((x, e) => x + els[e].fr.area, 0);
    partPlies.set(s.pi, { list, field, t: stackT, squeezedA, fitted: areaPart > 0 ? fit / areaPart : 0 });
  }
  // the walls' stiffness: in the finite element core where there is one (crates/kerf-fe shell: each wall in the middle
  // of its material, joined to its face by rigid links), else here as before
  // each corner's surface normal: the mean of its triangles' that face within FOLD_COS of this one's
  const dirs = new Float64Array(9 * ne);
  els.forEach((e, ei) => {
    for (let a = 0; a < 3; a++) {
      let d: V3 = [0, 0, 0];
      for (const fi of elsOf[e.n[a]]) {
        const f = els[fi];
        if (dot(f.nrm, e.nrm) >= FOLD_COS) d = add(d, scale(f.nrm, f.fr.area));
      }
      d = len(d) > 0 ? norm(d) : e.nrm;
      dirs.set(d, 9 * ei + 3 * a);
    }
  });
  // (a look: on its cut edges, where only some of a node's triangles are in it, the normals of the model it looks into)
  look?.pieces.forEach((pc, si) => {
    const s = surfs[si];
    for (let t = 0; t < s.elOfTri.length; t++) {
      const ei = s.elOfTri[t];
      if (ei >= 0) for (let a = 0; a < 3; a++) if (!Number.isNaN(pc.dir[9 * t + 3 * a])) dirs.set(pc.dir.subarray(9 * t + 3 * a, 9 * t + 3 * a + 3), 9 * ei + 3 * a);
    }
  });
  /** from corner a of triangle ei to the middle of the wall behind it */
  const toMiddle = (ei: number, a: number): V3 => {
    const h = -els[ei].t / 2;
    return [h * dirs[9 * ei + 3 * a], h * dirs[9 * ei + 3 * a + 1], h * dirs[9 * ei + 3 * a + 2]];
  };
  /** the area of triangle ei's middle (a curved wall's middle is smaller than its outside, larger than its inside) */
  const midArea = (ei: number): number => {
    const e = els[ei];
    const [p, q, r] = [0, 1, 2].map((a) => add(posOf(e.n[a]), toMiddle(ei, a)));
    return len(cross(sub(q, p), sub(r, p))) / 2;
  };
  const fe = feCoreNow();
  let made: { tris: Uint32Array; dirs: Float64Array; secs: Float64Array; links: Uint32Array } | null = null;
  if (fe) {
    // each triangle's section about its face, the wall behind it
    const secs = new Float64Array(SHELL_SECTION * ne);
    els.forEach((e, ei) => {
      const o = SHELL_SECTION * ei;
      if (e.lam) {
        secs.set(e.lam.L.A, o);
        secs.set(e.lam.L.B, o + 9);
        secs.set(e.lam.L.D, o + 18);
        secs[o + 28] = e.lam.L.A[8];
      } else {
        const mat = mats[e.part];
        const Q = planeQ(mat.E, mat.nu);
        const t = e.t;
        for (let k = 0; k < 9; k++) {
          secs[o + k] = Q[k] * t;
          secs[o + 9 + k] = (-Q[k] * t * t) / 2;
          secs[o + 18 + k] = (Q[k] * t * t * t) / 3;
        }
        secs[o + 28] = (mat.E / (2 * (1 + mat.nu))) * t;
      }
      secs[o + 27] = -e.t / 2;
    });
    made = { tris: Uint32Array.from(els.flatMap((e) => e.n)), dirs, secs, links: Uint32Array.from(ties.flatMap((t) => [t.a, t.b])) };
    kept.core = fe.shells(Float64Array.from(nodeP), made.tris, made.dirs, made.secs, made.links);
  }
  const sc = kept.core;
  if (!sc)
    for (const e of els) {
      const mat = mats[e.part];
      e.loc = shellLocalK(e.fr.xy, { E: mat.E, nu: mat.nu, z0: -e.t, z1: 0, ...(e.lam ? { abd: e.lam.L } : {}) });
      e.Kw = toWorld18(e.loc.K, e.fr.R);
    }
  if (partPlies.size) {
    // the zones' plies thicken the wall
    nT.fill(0);
    for (const e of els) for (const v of e.n) nT[v] += (e.fr.area / 3) * e.t;
    for (let v = 0; v < nn; v++) if (nArea[v] > 0) nT[v] /= nArea[v];
  }

  // ---- loads ----
  const F = new Float64Array(6 * nn);
  const loadsOut: StructuralResult["loads"] = [];
  const centroid = (sel: Sel): V3 => {
    let c: V3 = [0, 0, 0];
    const tw = sel.w.reduce((a, b) => a + b, 0);
    sel.nodes.forEach((n, i) => (c = add(c, scale(posOf(n), sel.w[i] / tw))));
    return c;
  };
  /** f over the region's nodes by their shares (of tw: a look's, of the study's whole region), and the shares' sum */
  const spread = (sel: Sel, f: V3, weights = sel.w, of?: number) => {
    const tw = of ?? weights.reduce((a, b) => a + b, 0);
    if (!(tw > 0)) return tw;
    sel.nodes.forEach((n, i) => {
      const fn = scale(f, weights[i] / tw);
      for (let k = 0; k < 3; k++) F[6 * n + k] += fn[k];
      // (acting on the far face or the edge's middle: the turn of it about the node too)
      const l = sel.lever?.get(n);
      if (l) {
        const m = cross(l, fn);
        for (let k = 0; k < 3; k++) F[6 * n + 3 + k] += m[k];
      }
    });
    return tw;
  };
  /**
   * a moment M on the region as forces round its centre: no net force, and exactly M; with the turn its points take
   * (each point's force: its share × al × its place from c). A look gives the study's c and al, for its own points.
   */
  const spreadMoment = (sel: Sel, M: V3, given?: LoadPlan): { c?: V3; al?: V3 } => {
    if (given) {
      if (given.c && given.al)
        sel.nodes.forEach((n, i) => {
          const f = scale(cross(given.al!, sub(posOf(n), given.c!)), sel.w[i]);
          for (let k = 0; k < 3; k++) F[6 * n + k] += f[k];
        });
      return {};
    }
    const c = centroid(sel);
    const S = new Float64Array(9);
    let J = 0;
    const r = sel.nodes.map((n) => sub(posOf(n), c));
    sel.nodes.forEach((_, i) => {
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) S[3 * a + b] += sel.w[i] * r[i][a] * r[i][b];
      J += sel.w[i] * dot(r[i], r[i]);
    });
    if (!(J > 0)) {
      // a single point: a turn at it
      for (const n of sel.nodes) for (let k = 0; k < 3; k++) F[6 * n + 3 + k] += M[k] / sel.nodes.length;
      return {};
    }
    // (J·I − S) α = M in its own axes; what the points cannot carry as forces (a turn about the line they lie on) goes on as turns
    const A = new Float64Array(9);
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) A[3 * a + b] = (a === b ? J : 0) - S[3 * a + b];
    const { val, V } = jacobi(A, 3);
    let al: V3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      if (!(val[k] > 1e-6 * J)) continue;
      const ev: V3 = [V[k], V[3 + k], V[6 + k]];
      al = add(al, scale(ev, dot(ev, M) / val[k]));
    }
    let got: V3 = [0, 0, 0];
    sel.nodes.forEach((n, i) => {
      const f = scale(cross(al, r[i]), sel.w[i]);
      for (let k = 0; k < 3; k++) F[6 * n + k] += f[k];
      got = add(got, cross(r[i], f));
    });
    const rest = sub(M, got);
    if (len(rest) > 1e-6 * (len(M) + 1e-30)) for (const n of sel.nodes) for (let k = 0; k < 3; k++) F[6 * n + 3 + k] += rest[k] / sel.nodes.length;
    return { c, al };
  };
  /** how each load (and each mass's weight) was spread: the study's own, for its looks (a look's: the study's) */
  const plans: LoadPlan[] = [];
  const massPlans: LoadPlan[] = [];
  /** the regions loaded (the loads', then the masses'), for the peaks a short way off them */
  const loadSels: Sel[] = [];
  // mixed: each load's region on the walls first, for the share of the load that lands on them (by area)
  const loadSel = mix ? inp.loads.map((ld) => (ld.t === "air" ? null : select(ld.region))) : null;
  let shares: number[] | null = null;
  if (loadSel) {
    const got = yield { t: "areas", loads: loadSel.map((sl) => sl?.area ?? 0), h: hMean };
    if (!("shares" in got)) throw new Error("the mixed study answered the walls' areas with something else");
    shares = got.shares;
  }
  for (let li = 0; li < inp.loads.length; li++) {
    const ld = inp.loads[li];
    if (ld.t === "air") {
      if (mix) continue;
      throw new FeaError(`air("${ld.analysis}") loads solid parts; it does not go on thin walls analysed as shells yet. Analyse the parts as solids for the air's loads.`);
    }
    const sel = loadSel ? loadSel[li]! : select(ld.region);
    loadSels.push(sel);
    // (mixed: a load that reaches no wall is listed with nothing, so the list keeps to the solids', one to one)
    if (mix && !sel.nodes.length) {
      loadsOut.push({ kind: ld.t, region: describeRegion(ld.region), at: [0, 0, 0], vector: [0, 0, 0], magnitude: 0, area: 0, nodes: 0 });
      continue;
    }
    /** this side's share of the load (all of it alone) */
    const k = shares ? shares[li] : 1;
    const c = centroid(sel);
    const was = look?.plans[li];
    const plan: LoadPlan = { tw: 0 };
    plans[li] = plan;
    if (ld.t === "force") {
      const fv = k === 1 ? ld.f : scale(ld.f, k);
      plan.tw = spread(sel, fv, sel.w, was?.tw);
      if (ld.from) Object.assign(plan, spreadMoment(sel, cross(sub(ld.from, c), fv), was));
      loadsOut.push({ kind: "force", region: describeRegion(ld.region), at: ld.from ?? c, vector: fv, magnitude: len(fv), area: sel.area, nodes: sel.nodes.length });
    } else if (ld.t === "bearing") {
      // pressed onto the half of the bore it pushes toward, with a cosine; along the axis, evenly
      const axis = ld.region.t === "cyl" ? norm(ld.region.axis) : null;
      const fb = k === 1 ? ld.f : scale(ld.f, k);
      const fAx = axis ? scale(axis, dot(fb, axis)) : ([0, 0, 0] as V3);
      const fPerp = sub(fb, fAx);
      if (axis && len(fPerp) > 0) {
        const fh = norm(fPerp);
        const at = (ld.region as { at: V3 }).at;
        const ws = sel.nodes.map((n, i) => {
          const v = sub(posOf(n), at);
          const rad = norm(sub(v, scale(axis, dot(v, axis))));
          return sel.w[i] * Math.max(0, dot(rad, fh));
        });
        if (was ? was.ws !== undefined : ws.some((x) => x > 0)) plan.ws = spread(sel, fPerp, ws, was?.ws);
        else spread(sel, fPerp, sel.w, was?.tw);
        plan.tw = spread(sel, fAx, sel.w, was?.tw);
      } else plan.tw = spread(sel, fb, sel.w, was?.tw);
      loadsOut.push({ kind: "bearing", region: describeRegion(ld.region), at: c, vector: fb, magnitude: len(fb), area: sel.area, nodes: sel.nodes.length });
    } else if (ld.t === "pressure") {
      let total: V3 = [0, 0, 0];
      if (sel.els.length) {
        for (const { e, n } of sel.els) {
          const f = scale(n, -ld.p * els[e].fr.area);
          total = add(total, f);
          for (const v of els[e].n) for (let k = 0; k < 3; k++) F[6 * v + k] += f[k] / 3;
        }
      } else {
        if (!sel.dir) throw new FeaError(`pressure() on ${describeRegion(ld.region)} finds no face of the wall to press on. Use face(part, dir).`);
        total = scale(sel.dir, -ld.p * sel.area);
        spread(sel, total);
      }
      loadsOut.push({ kind: "pressure", region: describeRegion(ld.region), at: c, vector: total, magnitude: len(total), area: sel.area, nodes: sel.nodes.length });
    } else if (ld.t === "torque") {
      const ax = norm(ld.axis);
      const tq = ld.torque * k;
      Object.assign(plan, spreadMoment(sel, scale(ax, tq), was));
      loadsOut.push({ kind: "torque", region: describeRegion(ld.region), at: ld.at ?? c, vector: [0, 0, 0], magnitude: tq, area: sel.area, nodes: sel.nodes.length, axis: ax });
    }
  }
  // the walls' own weight (and what they carry) under gravity or an acceleration
  let gravity: StructuralResult["gravity"] = null;
  let massKg = 0;
  let volume = 0;
  // the wall's material lies behind its face: its mass is the middle's area times the wall, and it weighs there
  const elArea = els.map((_, ei) => midArea(ei));
  const elMass = els.map((e, ei) => (e.lam ? e.lam.L.rhoT : mats[e.part].density * e.t) * 1e-6 * elArea[ei]);
  els.forEach((e, ei) => {
    massKg += elMass[ei];
    volume += e.t * elArea[ei];
  });
  if (inp.accel) {
    const a = inp.accel;
    let mt = 0;
    let c: V3 = [0, 0, 0];
    els.forEach((e, ei) => {
      const me = elMass[ei];
      const f = scale(a, (me / 3) * G0);
      e.n.forEach((v, k) => {
        // a third of the weight at the middle behind corner k: at the corner, with the turn that carries it there
        const o = toMiddle(ei, k);
        const m = cross(o, f);
        for (let j = 0; j < 3; j++) {
          F[6 * v + j] += f[j];
          F[6 * v + 3 + j] += m[j];
        }
        c = add(c, scale(add(posOf(v), o), me / 3));
      });
      mt += me;
    });
    for (const ms of inp.masses ?? []) {
      const sel = select(ms.region);
      loadSels.push(sel);
      const kg = ms.grams / 1000;
      massPlans.push({ tw: spread(sel, scale(a, kg * G0), sel.w, look?.masses[massPlans.length]?.tw) });
      mt += kg;
      c = add(c, scale(centroid(sel), kg));
    }
    if (mt > 0) gravity = { vector: scale(a, mt * G0), at: scale(c, 1 / mt) };
  }

  // ---- supports ----
  interface Hold {
    n: V3;
    val: number;
    sup: number;
  }
  const holds: Hold[][][] = Array.from({ length: nn }, () => [[], []]);
  const springs: { n: number; k: number; dir?: V3; sup: number }[] = [];
  const supportSel: Sel[] = [];
  const supWarn = new Set<string>();
  const perp = (d: V3): [V3, V3] => {
    const a: V3 = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const p = norm(cross(d, a));
    return [p, cross(d, p)];
  };
  /** each spring support's shares added up (a look: the study's) */
  const springTw: number[] = [];
  inp.supports.forEach((s, si) => {
    const sel = select(s.region);
    supportSel.push(sel);
    const dir = s.dir ? norm(s.dir) : undefined;
    if (s.spring) {
      const tw = look ? look.springs[si] : sel.w.reduce((a, b) => a + b, 0);
      springTw[si] = tw;
      sel.nodes.forEach((n, i) => {
        if (s.spring!.perArea !== undefined) springs.push({ n, k: s.spring!.perArea * sel.w[i], dir: dir ?? normalOf(n), sup: si });
        else springs.push({ n, k: ((s.spring!.rate ?? 0) * sel.w[i]) / tw, ...(dir ? { dir } : {}), sup: si });
      });
      return;
    }
    if (s.contact) supWarn.add("Seats that are only pressed on (contact:) are taken as held both ways in shells.");
    if (s.pin && !s.pin.tight) supWarn.add("Pins are taken as tight in shells (held all round the bore, free to turn).");
    for (const n of sel.nodes) {
      const T = holds[n][0],
        Rt = holds[n][1];
      if (s.pin && s.region.t === "cyl") {
        // the bore's wall held across the pin, each point toward the axis; along it unless it slides; free to turn
        const ax = norm(s.region.axis);
        const v = sub(posOf(n), s.region.at);
        const radial = sub(v, scale(ax, dot(v, ax)));
        if (len(radial) > 1e-9) T.push({ n: norm(radial), val: 0, sup: si });
        else {
          const [p1, p2] = perp(ax);
          T.push({ n: p1, val: 0, sup: si }, { n: p2, val: 0, sup: si });
        }
        if (!s.pin.slide) T.push({ n: ax, val: 0, sup: si });
        continue;
      }
      const mv = s.move ?? [0, 0, 0];
      if (dir) {
        T.push({ n: dir, val: dot(mv, dir), sup: si });
        // an edge of the wall held along dir: every point of it (along the outline and through the wall) keeps its
        // place along dir, so the edge cannot turn in any way that would move one of them along dir
        if (sel.rim) {
          const tau = norm(sel.tau?.get(n) ?? [rimDir[3 * n], rimDir[3 * n + 1], rimDir[3 * n + 2]]);
          for (const a of [cross(tau, dir), cross(normalOf(n), dir)]) if (len(a) > 0.2) Rt.push({ n: norm(a), val: 0, sup: si });
        }
      } else {
        T.push({ n: [1, 0, 0], val: mv[0], sup: si }, { n: [0, 1, 0], val: mv[1], sup: si }, { n: [0, 0, 1], val: mv[2], sup: si });
        Rt.push({ n: [1, 0, 0], val: 0, sup: si }, { n: [0, 1, 0], val: 0, sup: si }, { n: [0, 0, 1], val: 0, sup: si });
      }
    }
  });
  warnings.push(...supWarn);
  const fixedVal = new Float64Array(6 * nn);
  const isFixed = new Uint8Array(6 * nn);
  const penalties: { n: number; kind: number; dir: V3; val: number }[] = [];
  const supOfNode = new Int32Array(nn).fill(-1);
  for (let n = 0; n < nn; n++)
    for (let kind = 0; kind < 2; kind++) {
      // the held directions made independent: one nearly along another (two supports, or an edge's two rules, holding
      // the same turn) is the same hold, and must not lock the direction between them
      const basis: Hold[] = [];
      for (const h of holds[n][kind]) {
        if (supOfNode[n] < 0) supOfNode[n] = h.sup;
        let v = h.n;
        let val = h.val;
        for (const b of basis) {
          const c = dot(v, b.n);
          v = sub(v, scale(b.n, c));
          val -= c * b.val;
        }
        const l = len(v);
        if (l < 0.3) continue;
        v = scale(v, 1 / l);
        val /= l;
        const ax = v.findIndex((x) => Math.abs(x) > 1 - 1e-4);
        if (ax >= 0) {
          const sg = Math.sign(v[ax]);
          v = [0, 0, 0];
          v[ax] = sg;
        }
        basis.push({ n: v, val, sup: h.sup });
      }
      for (const h of basis) {
        const k = h.n.findIndex((x) => Math.abs(x) === 1);
        if (k >= 0) {
          const dof = 6 * n + 3 * kind + k;
          isFixed[dof] = 1;
          fixedVal[dof] = h.val * h.n[k];
        } else penalties.push({ n, kind, dir: h.n, val: h.val });
      }
    }
  for (const s of springs) if (supOfNode[s.n] < 0) supOfNode[s.n] = s.sup;
  // a look: its cut edges held where the model it looks into moves them, and so is a node joined to another wall
  // there whose join the look cannot make (the other wall's piece stops short of it)
  if (look) {
    const tiedNow = new Uint8Array(nn);
    for (const t of ties) tiedNow[t.a] = tiedNow[t.b] = 1;
    look.pieces.forEach((pc, si) => {
      const n0 = surfs[si].node0;
      for (let v = 0; v < pc.parent.length; v++) {
        const p = pc.parent[v];
        const cut = !Number.isNaN(pc.held[6 * v]);
        if (!cut && !(p >= 0 && look.M.tied[p] && !tiedNow[n0 + v])) continue;
        for (let k = 0; k < 6; k++) {
          isFixed[6 * (n0 + v) + k] = 1;
          fixedVal[6 * (n0 + v) + k] = cut ? pc.held[6 * v + k] : look.M.U[6 * p + k];
        }
      }
    });
  }

  // every part must reach a support, through its own wall or the parts it is joined to (mixed: or the solids, which
  // the mixed study checks)
  if (!mix && !look) {
    const adj: number[][] = Array.from({ length: nn }, () => []);
    for (const e of els)
      for (let j = 0; j < 3; j++) {
        adj[e.n[j]].push(e.n[(j + 1) % 3]);
        adj[e.n[(j + 1) % 3]].push(e.n[j]);
      }
    for (const t of ties) adj[t.a].push(t.b), adj[t.b].push(t.a);
    const seen = new Uint8Array(nn);
    const q: number[] = [];
    for (let n = 0; n < nn; n++) if (supOfNode[n] >= 0) (seen[n] = 1), q.push(n);
    for (let h = 0; h < q.length; h++) for (const t of adj[q[h]]) if (!seen[t]) (seen[t] = 1), q.push(t);
    const loose = surfs.filter((s) => !seen[s.node0]).map((s) => inp.parts[s.pi].name);
    if (loose.length) throw new FeaError(`${loose.join(", ")} ${loose.length > 1 ? "are" : "is"} not held: nothing holds ${loose.length > 1 ? "them" : "it"}, and ${loose.length > 1 ? "they do" : "it does"} not touch a part that is held. Hold ${loose.length > 1 ? "them" : "it"} too.`);
  }

  // ---- the equations ----
  progress("Shells: building the equations", 0.3);
  const rhs = new Float64Array(6 * nn);
  for (let g = 0; g < 6 * nn; g++) rhs[g] = F[g];
  const dofs = new Int32Array(18);
  /** each freedom's own stiffness, before any holds, and the scale held freedoms and joins take */
  let diagK: Float64Array;
  let dScale: number;
  /** here (without the core): the system and its matrix */
  let sys: BlockSystem | null = null;
  let K: BlockMatrix | null = null;
  // the core's entries beyond the walls' own: node, freedom, node, freedom; and their values
  const entIdx: number[] = [],
    entVal: number[] = [];
  if (sc) {
    diagK = sc.diag();
    dScale = sc.scale;
  } else {
    const extra: [number, number][] = ties.map((t) => [t.a, t.b]);
    const { ptr, idx } = nodeLinks(
      nn,
      els.map((e) => e.n),
      extra,
    );
    sys = new BlockSystem(nn, 6, nodeP, ptr, idx);
    K = sys.matrix();
    const kc = new Float64Array(18 * 18);
    let diagSum = 0,
      diagN = 0;
    diagK = new Float64Array(6 * nn);
    for (const e of els) for (let a = 0; a < 3; a++) for (let k = 0; k < 6; k++) diagK[6 * e.n[a] + k] += e.Kw[19 * (6 * a + k)];
    for (const e of els) {
      for (let a = 0; a < 3; a++) for (let k = 0; k < 6; k++) dofs[6 * a + k] = 6 * e.n[a] + k;
      kc.set(e.Kw);
      for (let i = 0; i < 18; i++) {
        if (isFixed[dofs[i]]) continue;
        for (let j = 0; j < 18; j++) if (isFixed[dofs[j]]) rhs[dofs[i]] -= e.Kw[18 * i + j] * fixedVal[dofs[j]];
      }
      for (let i = 0; i < 18; i++)
        if (isFixed[dofs[i]])
          for (let j = 0; j < 18; j++) {
            kc[18 * i + j] = 0;
            kc[18 * j + i] = 0;
          }
      for (let i = 0; i < 18; i++)
        if (i % 6 < 3) {
          diagSum += e.Kw[19 * i];
          diagN++;
        }
      K.addElement(e.n, kc);
    }
    dScale = diagN ? diagSum / diagN : 1;
  }
  const addEntry = (a: number, r: number, b: number, c: number, k: number) => {
    if (K) K.addEntry(a, r, b, c, k);
    else {
      entIdx.push(a, r, b, c);
      entVal.push(k);
    }
  };
  for (let g = 0; g < 6 * nn; g++)
    if (isFixed[g]) {
      // (the core puts the scale on the held freedoms itself)
      if (K) K.addEntry(Math.floor(g / 6), g % 6, Math.floor(g / 6), g % 6, dScale);
      rhs[g] = dScale * fixedVal[g];
    }
  // oblique holds as stiff springs, springs, and the joins between parts
  const kPenOf = (n: number, kind: number) => 1e5 * Math.max(diagK[6 * n + 3 * kind], diagK[6 * n + 3 * kind + 1], diagK[6 * n + 3 * kind + 2], 1e-30);
  const addBlock3 = (n: number, kind: number, M: number[], val: V3 | null) => {
    for (let i = 0; i < 3; i++) {
      const gi = 6 * n + 3 * kind + i;
      if (isFixed[gi]) continue;
      if (val) rhs[gi] += val[i];
      for (let j = 0; j < 3; j++) {
        const gj = 6 * n + 3 * kind + j;
        if (isFixed[gj] || M[3 * i + j] === 0) continue;
        addEntry(n, 3 * kind + i, n, 3 * kind + j, i === j ? M[3 * i + j] : M[3 * i + j] / 2);
      }
    }
  };
  const outer = (d: V3, k: number) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => k * d[i] * d[j]));
  for (const p of penalties) {
    const k = kPenOf(p.n, p.kind);
    addBlock3(p.n, p.kind, outer(p.dir, k), scale(p.dir, k * p.val));
  }
  for (const s of springs) addBlock3(s.n, 0, s.dir ? outer(s.dir, s.k) : [s.k, 0, 0, 0, s.k, 0, 0, 0, s.k], null);
  const kTie = 1e3 * dScale;
  for (const t of ties)
    for (let k = 0; k < 3; k++) {
      const ga = 6 * t.a + k,
        gb = 6 * t.b + k;
      if (!isFixed[ga]) addEntry(t.a, k, t.a, k, kTie);
      if (!isFixed[gb]) addEntry(t.b, k, t.b, k, kTie);
      if (!isFixed[ga] && !isFixed[gb]) addEntry(t.a, k, t.b, k, -kTie);
      else if (isFixed[gb] && !isFixed[ga]) rhs[ga] += kTie * fixedVal[gb];
      else if (isFixed[ga] && !isFixed[gb]) rhs[gb] += kTie * fixedVal[ga];
    }
  /**
   * where each node may rest on the solids (mixed): its fibre from the face it lies on through the wall, and on the
   * outline its share of the edge (halfway to its neighbours along it), which a wall standing on a solid spreads its
   * moment over
   */
  const wallSpots = (): WallSpot[] => {
    const along: number[][] = Array.from({ length: nn }, () => []);
    for (const [k, c] of edgeCount) {
      if (c !== 1) continue;
      const a = Math.floor(k / nn),
        b = k % nn;
      along[a].push(b);
      along[b].push(a);
    }
    const out: WallSpot[] = [];
    for (let v = 0; v < nn; v++) {
      const p = posOf(v);
      const q = along[v];
      const half = (o: number): V3 => scale(add(p, posOf(o)), 0.5);
      out.push(q.length ? { node: v, a: p, b: backOf(v), ends: q.length > 1 ? [half(q[0]), half(q[1])] : [p, half(q[0])] } : { node: v, a: p, b: backOf(v) });
    }
    return out;
  };
  const tSetup = now();
  progress("Shells: solving", 0.4);
  const notHeld = (dof: number) => {
    const n = Math.floor(dof / 6),
      k = dof % 6;
    return `${inp.parts[nodePart[n]].name} is not held enough: it can ${k < 3 ? `move along ${AXIS[k]}` : `turn about ${AXIS[k - 3]}`} near (${posOf(n).map((x) => fmt(x)).join(", ")}) without bending. Hold it more firmly (fix: rather than a roller), or add a support.`;
  };
  let solve: (x: Float64Array) => void;
  let U: Float64Array;
  /** mixed: the solid part each node rests on (its place in the input; −1: none), and the forces ties to members carry at the nodes */
  let on: Int32Array | null = null;
  let tieForces: Float64Array | null = null;
  if (mix) {
    // solved with the solids: the walls' own loads (the pull of their held freedoms the core takes itself), and where
    // each node may rest on them; back come the walls' movement and where they rest
    if (!sc) throw new Error("the walls of a study with solid parts are solved in the finite element core");
    const f = new Float64Array(6 * nn);
    for (let g = 0; g < 6 * nn; g++) if (!isFixed[g]) f[g] = rhs[g];
    const links: number[] = [];
    for (const t of ties) if (nodePart[t.a] !== nodePart[t.b]) links.push(nodePart[t.a], nodePart[t.b]);
    const heldParts = new Set<number>();
    for (let n = 0; n < nn; n++) if (supOfNode[n] >= 0) heldParts.add(nodePart[n]);
    const got = yield {
      t: "solve",
      sc,
      pos: Float64Array.from(nodeP),
      isFixed,
      fixedVal,
      f,
      idx: Uint32Array.from(entIdx),
      val: Float64Array.from(entVal),
      spots: wallSpots(),
      notHeld,
      partOf: Int32Array.from(nodePart),
      links,
      held: [...heldParts],
      supports: supportSel.map((sel) => sel.nodes.length),
      ...(made ? { made } : {}),
    };
    if (!("U" in got)) throw new Error("the mixed study answered the walls' solve with something else");
    U = got.U;
    on = got.on;
    tieForces = got.forces ?? null;
    // (the walls back, held where they rest on the solids, or with the members on them: what a buckling check solves)
    solve = got.solve ?? ((x) => sc.solve(x));
  } else {
    let freeDof = -1;
    if (sc) {
      freeDof = sc.hold(isFixed, Uint32Array.from(entIdx), Float64Array.from(entVal));
      // what the held freedoms' movements put on the rest (the core knows which are held once it holds them; mixed:
      // the walls joined to the solids take it themselves)
      const load = sc.heldLoad(fixedVal);
      for (let g = 0; g < 6 * nn; g++) if (!isFixed[g]) rhs[g] += load[g];
      solve = (x) => sc.solve(x);
    } else {
      const fac = factorBlocks(K!);
      if (fac.ok) solve = fac.solve;
      else {
        freeDof = fac.dof;
        solve = () => undefined;
      }
    }
    if (freeDof >= 0) throw new FeaError(notHeld(freeDof));
    U = Float64Array.from(rhs);
    solve(U);
  }
  for (let g = 0; g < 6 * nn; g++) if (isFixed[g]) U[g] = fixedVal[g];
  const tSolve = now();
  progress("Shells: stresses", 0.6);

  // ---- internal forces and reactions ----
  let Fint: Float64Array;
  /** each triangle's strains at its corners and centre (24 numbers a triangle; the core's), or its local freedoms (here) */
  let strainsAll: Float64Array | null = null;
  const ql: Float64Array[] = [];
  if (sc) {
    Fint = sc.internal(U);
    strainsAll = sc.strains(U);
  } else {
    Fint = new Float64Array(6 * nn);
    const dw = new Float64Array(18);
    for (const e of els) {
      for (let a = 0; a < 3; a++) for (let k = 0; k < 6; k++) dw[6 * a + k] = U[6 * e.n[a] + k];
      for (let i = 0; i < 18; i++) {
        let s = 0;
        for (let j = 0; j < 18; j++) s += e.Kw[18 * i + j] * dw[j];
        Fint[6 * e.n[Math.floor(i / 6)] + (i % 6)] += s;
      }
      const q = new Float64Array(18);
      toLocal18(dw, e.fr.R, q);
      ql.push(q);
    }
  }
  /** each triangle's axes, which its strains are in */
  const frames = sc ? sc.frames() : null;
  const axesOf = (ei: number): Float64Array => (frames ? frames.subarray(9 * ei, 9 * ei + 9) : els[ei].fr.R);
  /** triangle ei's strains at area coordinates point k (0–2 its corners, 3 its centre) */
  const strainsAt = (ei: number, k: number, out: Float64Array) => {
    if (strainsAll) out.set(strainsAll.subarray(24 * ei + 6 * k, 24 * ei + 6 * k + 6));
    else shellStrains(els[ei].loc, k < 3 ? CORNER_L[k] : [1 / 3, 1 / 3, 1 / 3], ql[ei], out);
  };
  // the joins pull the parts together like any spring inside the model (and the ties to members, theirs)
  for (const t of ties)
    for (let k = 0; k < 3; k++) {
      const f = kTie * (U[6 * t.a + k] - U[6 * t.b + k]);
      Fint[6 * t.a + k] += f;
      Fint[6 * t.b + k] -= f;
    }
  if (tieForces) for (let g = 0; g < 6 * nn; g++) Fint[g] += tieForces[g];
  const Fspring = new Float64Array(6 * nn);
  for (const s of springs)
    for (let i = 0; i < 3; i++) {
      let v = 0;
      for (let j = 0; j < 3; j++) v += (s.dir ? s.k * s.dir[i] * s.dir[j] : i === j ? s.k : 0) * U[6 * s.n + j];
      Fspring[6 * s.n + i] += v;
    }
  let resid = 0,
    fmax = 0;
  const held = new Uint8Array(nn);
  for (let n = 0; n < nn; n++) if (holds[n][0].length || holds[n][1].length || (on && on[n] >= 0)) held[n] = 1;
  for (let g = 0; g < 6 * nn; g++) {
    fmax = Math.max(fmax, Math.abs(F[g]));
    if (!held[Math.floor(g / 6)]) resid = Math.max(resid, Math.abs(Fint[g] + Fspring[g] - F[g]));
  }
  const residual = fmax > 0 ? resid / fmax : 0;
  const supportsOut: StructuralResult["supports"] = inp.supports.map((s, si) => {
    const sel = supportSel[si];
    const R: V3 = [0, 0, 0];
    for (const n of sel.nodes) {
      if (supOfNode[n] !== si) continue;
      for (let k = 0; k < 3; k++) R[k] += s.spring ? -Fspring[6 * n + k] : Fint[6 * n + k] + Fspring[6 * n + k] - F[6 * n + k];
    }
    const at = centroid(sel);
    // each held node and the way out of the face it is held on (the region's, else the wall's)
    const markers = new Float32Array(6 * sel.nodes.length);
    sel.nodes.forEach((n, i) => {
      markers.set(posOf(n), 6 * i);
      markers.set(sel.dir ?? normalOf(n), 6 * i + 3);
    });
    let give = 0;
    if (s.spring) {
      for (const n of sel.nodes) give += s.dir ? Math.abs(dot([U[6 * n], U[6 * n + 1], U[6 * n + 2]], norm(s.dir))) : Math.hypot(U[6 * n], U[6 * n + 1], U[6 * n + 2]);
      give /= sel.nodes.length;
    }
    return {
      region: describeRegion(s.region),
      ...(s.dir ? { dir: norm(s.dir) } : {}),
      at,
      nodes: sel.nodes.length,
      reaction: R,
      markers,
      ...(s.spring ? { kind: "spring" as const, spring: { ...(s.spring.rate !== undefined ? { rate: s.spring.rate } : {}), ...(s.spring.perArea !== undefined ? { perArea: s.spring.perArea } : {}), give } } : {}),
      ...(s.move ? { kind: "move" as const, moved: s.move } : {}),
      ...(s.pin
        ? {
            kind: "pin" as const,
            pin: {
              tight: true,
              slide: s.pin.slide,
              share: 1,
              pressure: s.region.t === "cyl" && s.region.d * s.region.length > 0 ? len(R) / (s.region.d * s.region.length) : 0,
              d: s.region.t === "cyl" ? s.region.d : 0,
              length: s.region.t === "cyl" ? s.region.length : 0,
              axis: norm(s.region.t === "cyl" ? s.region.axis : (s.dir ?? [0, 0, 1])),
              rounds: 0,
            },
          }
        : {}),
    };
  });
  const applied: V3 = [0, 0, 0];
  for (let n = 0; n < nn; n++) for (let k = 0; k < 3; k++) applied[k] += F[6 * n + k];
  const reaction: V3 = [0, 0, 0];
  for (const s of supportsOut) for (let k = 0; k < 3; k++) reaction[k] += s.reaction[k];
  const equilibrium = len(applied) > 1e-9 ? len(add(applied, reaction)) / len(applied) : 0;

  // ---- stresses on both faces, averaged to the nodes ----
  // per node and face (0: the face the shell lies on, 1: the other): the stress and strain tensors in world axes
  const nS = new Float64Array(12 * nn);
  const nE = new Float64Array(12 * nn);
  const nW = new Float64Array(nn);
  const memN: Float64Array[] = [];
  const st = new Float64Array(6);
  const CORNER_L: [number, number, number][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const tensor = (R: Float64Array, s: [number, number, number], out: Float64Array, o: number, w: number, shear2 = 1) => {
    // in-plane (σx, σy, τxy) in the triangle's axes → world xx yy zz xy yz zx
    const e1: V3 = [R[0], R[1], R[2]],
      e2: V3 = [R[3], R[4], R[5]];
    const [sx, sy, txy] = [s[0], s[1], s[2] / shear2];
    const comp = (i: number, j: number) => sx * e1[i] * e1[j] + sy * e2[i] * e2[j] + txy * (e1[i] * e2[j] + e2[i] * e1[j]);
    out[o] += w * comp(0, 0);
    out[o + 1] += w * comp(1, 1);
    out[o + 2] += w * comp(2, 2);
    out[o + 3] += w * comp(0, 1);
    out[o + 4] += w * comp(1, 2);
    out[o + 5] += w * comp(2, 0);
  };
  // composite walls: per node and ply (the part's own list), the Tsai–Wu utilisation and the stress along the fibres
  // over their strength, each the worse of the ply's top and bottom, averaged over the triangles round the node
  const plyOff = new Int32Array(nn + 1);
  for (let v = 0; v < nn; v++) plyOff[v + 1] = plyOff[v] + (partPlies.get(nodePart[v])?.list.length ?? 0);
  const plyU = new Float64Array(plyOff[nn]),
    plyF = new Float64Array(plyOff[nn]),
    plyW = new Float64Array(plyOff[nn]),
    plyTop = new Float64Array(plyOff[nn]);
  const plyMode = new Uint8Array(plyOff[nn]);
  const pc = newPlyCheck();
  // a laminate's strains at each triangle's centre in world axes (stretch, then bend), for the ply checks. Tsai–Wu is
  // far from linear in the stress across the fibres (a UD ply pulled along them loses half its margin to 1 MPa across
  // them), and a flat triangle's corners scatter where its neighbours meet it at an angle, so the strains at a node are
  // recovered from the centres round it before the check, not its answers averaged after.
  const lamC = new Float64Array(12 * ne);
  const cen = new Float64Array(3 * ne);
  els.forEach((e, ei) => {
    for (let a = 0; a < 3; a++) for (let k = 0; k < 3; k++) cen[3 * ei + k] += nodeP[3 * e.n[a] + k] / 3;
    if (!e.lam) return;
    strainsAt(ei, 3, st);
    tensor(axesOf(ei), [st[0], st[1], st[2]], lamC, 12 * ei, 1, 2);
    tensor(axesOf(ei), [st[3], st[4], st[5]], lamC, 12 * ei + 6, 1, 2);
  });
  const stamp = new Int32Array(ne).fill(-1);
  let stampN = 0;
  const patchEls: number[] = [];
  const edgeUse = new Map<number, number>();
  const fit = new Float64Array(12);
  const slope = new Float64Array(12);
  const sl = new Float64Array(6);
  /**
   * Corner a of laminate triangle ei: its strains (in its axes) recovered from the centres of the triangles round its
   * node that face within FOLD_COS of it, by Zienkiewicz and Zhu's patch recovery: a plane through those centres' values
   * by least squares, taken at the node. Where the node is on the patch's edge (or has few triangles round it) the next
   * ring joins, so the plane leans on the inside.
   */
  const recovered = (ei: number, a: number) => {
    const e = els[ei];
    const v = e.n[a];
    const id = stampN++;
    patchEls.length = 0;
    const take = (u: number) => {
      for (const fi of elsOf[u]) {
        if (stamp[fi] === id) continue;
        const f = els[fi];
        if (!f.lam !== !e.lam || dot(f.nrm, e.nrm) < FOLD_COS) continue;
        stamp[fi] = id;
        patchEls.push(fi);
      }
    };
    take(v);
    let open = patchEls.length < 5;
    if (!open) {
      edgeUse.clear();
      for (const fi of patchEls) for (const w of els[fi].n) if (w !== v) edgeUse.set(w, (edgeUse.get(w) ?? 0) + 1);
      for (const c of edgeUse.values()) if (c < 2) open = true;
    }
    if (open) for (const fi of patchEls.slice()) for (const w of els[fi].n) if (w !== v) take(w);
    const R = axesOf(ei);
    const x: V3 = [R[0], R[1], R[2]],
      y: V3 = [R[3], R[4], R[5]];
    // weighted means of the centres' places in the triangle's plane (from the node) and of their strains
    let W = 0,
      mx = 0,
      my = 0;
    fit.fill(0);
    for (const fi of patchEls) {
      const w = els[fi].fr.area;
      const d: V3 = [cen[3 * fi] - nodeP[3 * v], cen[3 * fi + 1] - nodeP[3 * v + 1], cen[3 * fi + 2] - nodeP[3 * v + 2]];
      W += w;
      mx += w * dot(d, x);
      my += w * dot(d, y);
      for (let i = 0; i < 12; i++) fit[i] += w * lamC[12 * fi + i];
    }
    mx /= W;
    my /= W;
    for (let i = 0; i < 12; i++) fit[i] /= W;
    // the plane's slopes: across the centres' spread, or along it alone where they lie in a line
    let cxx = 0,
      cxy = 0,
      cyy = 0;
    for (const fi of patchEls) {
      const w = els[fi].fr.area;
      const d: V3 = [cen[3 * fi] - nodeP[3 * v], cen[3 * fi + 1] - nodeP[3 * v + 1], cen[3 * fi + 2] - nodeP[3 * v + 2]];
      const px = dot(d, x) - mx,
        py = dot(d, y) - my;
      cxx += w * px * px;
      cxy += w * px * py;
      cyy += w * py * py;
    }
    const det = cxx * cyy - cxy * cxy;
    const tr = cxx + cyy;
    if (tr > 0) {
      // node − mean place, through the inverse spread: the weights of each centre's departure from the mean
      let gx = 0,
        gy = 0;
      if (det > 1e-3 * tr * tr) {
        gx = (cyy * -mx - cxy * -my) / det;
        gy = (cxx * -my - cxy * -mx) / det;
      } else {
        // along the line of centres: its direction, the larger eigenvector of the spread
        const l1 = tr / 2 + Math.sqrt(((cxx - cyy) / 2) ** 2 + cxy * cxy);
        let ux = cxy,
          uy = l1 - cxx;
        if (Math.abs(l1 - cyy) + Math.abs(cxy) > Math.abs(ux) + Math.abs(uy)) [ux, uy] = [l1 - cyy, cxy];
        const ul = Math.sqrt(ux * ux + uy * uy) || 1;
        [ux, uy] = [ux / ul, uy / ul];
        const css = ux * ux * cxx + 2 * ux * uy * cxy + uy * uy * cyy;
        const s0 = (ux * -mx + uy * -my) / css;
        gx = ux * s0;
        gy = uy * s0;
      }
      slope.fill(0);
      for (const fi of patchEls) {
        const w = els[fi].fr.area;
        const d: V3 = [cen[3 * fi] - nodeP[3 * v], cen[3 * fi + 1] - nodeP[3 * v + 1], cen[3 * fi + 2] - nodeP[3 * v + 2]];
        const c = w * (gx * (dot(d, x) - mx) + gy * (dot(d, y) - my));
        for (let i = 0; i < 12; i++) slope[i] += c * (lamC[12 * fi + i] - fit[i]);
      }
      for (let i = 0; i < 12; i++) fit[i] += slope[i];
    }
    const q = (o: number, p: V3, r: V3) =>
      fit[o] * p[0] * r[0] + fit[o + 1] * p[1] * r[1] + fit[o + 2] * p[2] * r[2] + fit[o + 3] * (p[0] * r[1] + p[1] * r[0]) + fit[o + 4] * (p[1] * r[2] + p[2] * r[1]) + fit[o + 5] * (p[2] * r[0] + p[0] * r[2]);
    for (let h = 0; h < 2; h++) {
      sl[3 * h] = q(6 * h, x, x);
      sl[3 * h + 1] = q(6 * h, y, y);
      sl[3 * h + 2] = 2 * q(6 * h, x, y);
    }
    return sl;
  };
  els.forEach((e, ei) => {
    const mat = mats[e.part];
    const Q = planeQ(mat.E, mat.nu);
    const nuz = mat.nu / (1 - mat.nu);
    const lam = e.lam;
    for (let a = 0; a < 3; a++) {
      strainsAt(ei, a, st);
      const v = e.n[a];
      const w = e.fr.area;
      nW[v] += w;
      if (lam) {
        const sv = recovered(ei, a);
        for (let k = 0; k < lam.m.length; k++) {
          let u = 0,
            f = 0,
            mode = 0;
          for (let side = 0; side < 2; side++) {
            const z = lam.L.z[k + side];
            plyCheck(lam.m[k], sv[0] + z * sv[3], sv[1] + z * sv[4], sv[2] + z * sv[5], lam.a[k], pc);
            if (pc.u > u) {
              u = pc.u;
              mode = pc.mode;
            }
            f = Math.max(f, pc.f);
          }
          const j = plyOff[v] + lam.idx[k];
          plyU[j] += w * u;
          plyF[j] += w * f;
          plyW[j] += w;
          if (u > plyTop[j]) {
            plyTop[j] = u;
            plyMode[j] = mode;
          }
        }
      }
      for (let face = 0; face < 2; face++) {
        const z = face ? -e.t : 0;
        const ex = st[0] + z * st[3],
          ey = st[1] + z * st[4],
          gxy = st[2] + z * st[5];
        // a laminate's faces are its outer and inner plies, at their own angles
        const q = lam ? (face ? lam.qBot : lam.qTop) : Q;
        const s: [number, number, number] = [q[0] * ex + q[1] * ey + q[2] * gxy, q[3] * ex + q[4] * ey + q[5] * gxy, q[6] * ex + q[7] * ey + q[8] * gxy];
        tensor(axesOf(ei), s, nS, 12 * v + 6 * face, w);
        const ez = -nuz * (ex + ey);
        tensor(axesOf(ei), [ex, ey, gxy], nE, 12 * v + 6 * face, w, 2);
        // through the wall (along the normal)
        const nrm = e.nrm;
        const zz = (i: number, j: number) => ez * nrm[i] * nrm[j];
        const o = 12 * v + 6 * face;
        nE[o] += w * zz(0, 0);
        nE[o + 1] += w * zz(1, 1);
        nE[o + 2] += w * zz(2, 2);
        nE[o + 3] += w * zz(0, 1);
        nE[o + 4] += w * zz(1, 2);
        nE[o + 5] += w * zz(2, 0);
      }
    }
    // membrane forces per width at the centre, for buckling
    strainsAt(ei, 3, st);
    if (lam) {
      const { A, B } = lam.L;
      const N = new Float64Array(3);
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) N[r] += A[3 * r + c] * st[c] + B[3 * r + c] * st[3 + c];
      memN.push(N);
      return;
    }
    const t = e.t;
    const a1 = t,
      b1 = -(t * t) / 2;
    const ex = a1 * st[0] + b1 * st[3],
      ey = a1 * st[1] + b1 * st[4],
      gxy = a1 * st[2] + b1 * st[5];
    memN.push(new Float64Array([Q[0] * ex + Q[1] * ey, Q[3] * ex + Q[4] * ey, Q[8] * gxy]));
  });
  for (let v = 0; v < nn; v++) {
    if (!(nW[v] > 0)) continue;
    for (let k = 0; k < 12; k++) {
      nS[12 * v + k] /= nW[v];
      nE[12 * v + k] /= nW[v];
    }
  }
  // a free edge's own stretch: where a wall's outline runs on smoothly and nothing holds, loads, joins or springs it,
  // the stress at its corners is a pull along it alone (the edge's face is free, and so is the wall's), E times the
  // stretch of the outline there on either face, which its corners' movements give straight: the mean of the two
  // pieces' stretches, each at its middle, weighted to the corner. The corners' averages read low wherever the stress
  // climbs to the edge, as round a hole (by 18% at a hole's edge in a plate at the standard size, where the stretch is
  // 6.5% low), and give a pull across the edge that is not there. Laminates keep the averages (a ply's stiffness
  // along the edge is its own).
  {
    const rimNb: number[][] = Array.from({ length: nn }, () => []);
    for (const [k, c] of edgeCount) {
      if (c !== 1) continue;
      const a = Math.floor(k / nn),
        b = k % nn;
      rimNb[a].push(b);
      rimNb[b].push(a);
    }
    const busy = new Uint8Array(nn);
    for (let g = 0; g < 6 * nn; g++) if (isFixed[g]) busy[Math.floor(g / 6)] = 1;
    for (let n = 0; n < nn; n++) if (held[n]) busy[n] = 1;
    for (const t of ties) busy[t.a] = busy[t.b] = 1;
    for (const sel of loadSels) if (!sel.face || sel.rim) for (const n of sel.nodes) busy[n] = 1;
    for (const s of springs) busy[s.n] = 1;
    if (tieForces) for (let n = 0; n < nn; n++) for (let k = 0; k < 6; k++) if (tieForces[6 * n + k] !== 0) busy[n] = 1;
    /** a node's place and movement on face 0 (where it lies) or 1 (behind it) */
    const placeOf = (n: number, face: number) => (face ? backOf(n) : posOf(n));
    const moveOf = (n: number, face: number): V3 => {
      const u: V3 = [U[6 * n], U[6 * n + 1], U[6 * n + 2]];
      return face ? add(u, cross([U[6 * n + 3], U[6 * n + 4], U[6 * n + 5]], scale(normalOf(n), -nT[n]))) : u;
    };
    for (let v = 0; v < nn; v++) {
      if (busy[v] || rimNb[v].length !== 2 || elsOf[v].some((ei) => els[ei].lam)) continue;
      const [a, b] = rimNb[v];
      const e1 = norm(sub(posOf(a), posOf(v))),
        e2 = norm(sub(posOf(b), posOf(v)));
      // (turning by more than 45° there: a corner, where the averages stay)
      if (dot(e1, e2) > -EDGE_COS) continue;
      const mat = mats[els[elsOf[v][0]].part];
      const t = norm(sub(e1, e2));
      const T = [t[0] * t[0], t[1] * t[1], t[2] * t[2], t[0] * t[1], t[1] * t[2], t[2] * t[0]];
      for (let face = 0; face < 2; face++) {
        const stretch = (w: number): [number, number] => {
          const d = sub(placeOf(w, face), placeOf(v, face));
          const L = len(d);
          return [dot(sub(moveOf(w, face), moveOf(v, face)), d) / (L * L), L];
        };
        const [s1, L1] = stretch(a),
          [s2, L2] = stretch(b);
        const eps = (L2 * s1 + L1 * s2) / (L1 + L2);
        const o = 12 * v + 6 * face;
        for (let k = 0; k < 6; k++) {
          nS[o + k] = mat.E * eps * T[k];
          nE[o + k] = eps * ((1 + mat.nu) * T[k] - (k < 3 ? mat.nu : 0));
        }
      }
    }
  }
  // per node: its worst ply's utilisation (and which ply, and how it fails) and its worst stress along the fibres
  const nodeU = new Float64Array(nn),
    nodeF = new Float64Array(nn);
  const nodePly = new Int32Array(nn);
  for (let v = 0; v < nn; v++)
    for (let j = plyOff[v]; j < plyOff[v + 1]; j++) {
      if (!(plyW[j] > 0)) continue;
      const u = plyU[j] / plyW[j],
        f = plyF[j] / plyW[j];
      if (u > nodeU[v]) {
        nodeU[v] = u;
        nodePly[v] = j - plyOff[v];
      }
      nodeF[v] = Math.max(nodeF[v], f);
    }
  const cycles = inp.cycles;
  const allow = inp.materials.map((m) => allowableStress(m, cycles));
  const vmN = new Float64Array(2 * nn);
  const epN = new Float64Array(2 * nn);
  const largestStrain = (o: number) => {
    const p = principal(nE[o], nE[o + 1], nE[o + 2], nE[o + 3], nE[o + 4], nE[o + 5]);
    return Math.abs(p[0]) >= Math.abs(p[2]) ? p[0] : p[2];
  };
  for (let v = 0; v < nn; v++)
    for (let face = 0; face < 2; face++) {
      vmN[2 * v + face] = vonMises(nS, 12 * v + 6 * face);
      epN[2 * v + face] = largestStrain(12 * v + 6 * face);
    }
  const tied = new Uint8Array(nn);
  for (const t of ties) tied[t.a] = tied[t.b] = 1;
  /** the model as a finer look takes it */
  const model: WallModel = { surfs, els, dirs, U, nn, nodeP, cut: cutEdges, tied, selected, vm: vmN, use: nodeU };
  // (a look gives back its model and stresses)
  if (look) return model;
  /**
   * Zienkiewicz and Zhu's estimate of the strain energy the solve misses, with the strain energy: each triangle's
   * strains (stretch and bend, at its face) against those recovered at its corners (the mean, by area, of the
   * triangles round each corner that face its way), through the wall's stiffness over its area: by its sides' middles,
   * exact for the straight-line differences
   */
  const energyError = () => {
    // each triangle's corners' strains as tensors in world axes: stretch, then bend (12 numbers a corner)
    const W = new Float64Array(36 * ne);
    const e6 = new Float64Array(6);
    els.forEach((_, ei) => {
      const R = axesOf(ei);
      for (let a = 0; a < 3; a++) {
        strainsAt(ei, a, e6);
        tensor(R, [e6[0], e6[1], e6[2]], W, 36 * ei + 12 * a, 1, 2);
        tensor(R, [e6[3], e6[4], e6[5]], W, 36 * ei + 12 * a + 6, 1, 2);
      }
    });
    /** tensor T (6 numbers at o: xx yy zz xy yz zx) in the plane of axes R: its x, y and (engineering) shear */
    const inPlane = (R: ArrayLike<number>, T: ArrayLike<number>, o: number, out: Float64Array, q: number) => {
      const mv = (x: ArrayLike<number>, i: number) => [
        T[o] * x[i] + T[o + 3] * x[i + 1] + T[o + 5] * x[i + 2],
        T[o + 3] * x[i] + T[o + 1] * x[i + 1] + T[o + 4] * x[i + 2],
        T[o + 5] * x[i] + T[o + 4] * x[i + 1] + T[o + 2] * x[i + 2],
      ];
      const m1 = mv(R, 0),
        m2 = mv(R, 3);
      out[q] = R[0] * m1[0] + R[1] * m1[1] + R[2] * m1[2];
      out[q + 1] = R[3] * m2[0] + R[4] * m2[1] + R[5] * m2[2];
      out[q + 2] = 2 * (R[0] * m2[0] + R[1] * m2[1] + R[2] * m2[2]);
    };
    const rec = new Float64Array(12);
    const own = new Float64Array(18),
      diff = new Float64Array(18),
      x = new Float64Array(6);
    const C = new Float64Array(27);
    /** x'·[A B; B D]·x (A, B and D the wall's, 3 × 3 each in C) */
    const quad = () => {
      let q = 0;
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) q += x[i] * (C[3 * i + j] * x[j] + 2 * C[9 + 3 * i + j] * x[3 + j]) + x[3 + i] * C[18 + 3 * i + j] * x[3 + j];
      return q;
    };
    let error = 0,
      energy = 0;
    els.forEach((e, ei) => {
      const R = axesOf(ei);
      if (e.lam) {
        C.set(e.lam.L.A, 0);
        C.set(e.lam.L.B, 9);
        C.set(e.lam.L.D, 18);
      } else {
        const Q = planeQ(mats[e.part].E, mats[e.part].nu);
        for (let k = 0; k < 9; k++) {
          C[k] = Q[k] * e.t;
          C[9 + k] = (-Q[k] * e.t * e.t) / 2;
          C[18 + k] = (Q[k] * e.t * e.t * e.t) / 3;
        }
      }
      for (let a = 0; a < 3; a++) {
        const v = e.n[a];
        rec.fill(0);
        let wt = 0;
        for (const fi of elsOf[v]) {
          const f = els[fi];
          if (dot(f.nrm, e.nrm) < FOLD_COS) continue;
          const b = f.n.indexOf(v);
          for (let k = 0; k < 12; k++) rec[k] += f.fr.area * W[36 * fi + 12 * b + k];
          wt += f.fr.area;
        }
        for (let k = 0; k < 12; k++) rec[k] /= wt;
        strainsAt(ei, a, e6);
        own.set(e6, 6 * a);
        inPlane(R, rec, 0, diff, 6 * a);
        inPlane(R, rec, 6, diff, 6 * a + 3);
        for (let k = 0; k < 6; k++) diff[6 * a + k] -= own[6 * a + k];
      }
      for (let j = 0; j < 3; j++) {
        const j2 = (j + 1) % 3;
        for (let k = 0; k < 6; k++) x[k] = (diff[6 * j + k] + diff[6 * j2 + k]) / 2;
        error += (e.fr.area / 3) * quad();
        for (let k = 0; k < 6; k++) x[k] = (own[6 * j + k] + own[6 * j2 + k]) / 2;
        energy += (e.fr.area / 3) * quad();
      }
    });
    return { error, energy };
  };
  // per part: peaks on either face
  const partOut: ShellPartResult[] = surfs.map((s) => {
    let stress = 0,
      at: V3 = posOf(s.node0);
    for (let v = s.node0; v < s.node0 + s.mesh.P.length / 3; v++)
      for (let face = 0; face < 2; face++)
        if (vmN[2 * v + face] > stress) {
          stress = vmN[2 * v + face];
          at = face ? backOf(v) : posOf(v);
        }
    const ts = els.slice(s.el0, s.el0 + s.elN).map((e) => e.t);
    const area = els.slice(s.el0, s.el0 + s.elN).reduce((x, e) => x + e.fr.area, 0);
    const tMean = els.slice(s.el0, s.el0 + s.elN).reduce((x, e) => x + e.t * e.fr.area, 0) / area;
    const al = allow[inp.parts[s.pi].material].value;
    const out: ShellPartResult = { part: inp.parts[s.pi].name, kind: s.kind, t: tMean, tMin: Math.min(...ts), tMax: Math.max(...ts), area, elements: s.elN, stress, at, safety: stress > 0 ? Math.min(al / stress, 1e6) : 1e6 };
    const pp = partPlies.get(s.pi);
    if (!pp) return out;
    // the first ply to fail, each ply's own worst, and the worst stress along the fibres
    let worst = 0,
      wv = s.node0,
      fWorst = 0,
      fv = s.node0;
    const per = pp.list.map(() => ({ u: 0, mode: 0 }));
    for (let v = s.node0; v < s.node0 + s.mesh.P.length / 3; v++) {
      if (nodeU[v] > worst) {
        worst = nodeU[v];
        wv = v;
      }
      if (nodeF[v] > fWorst) {
        fWorst = nodeF[v];
        fv = v;
      }
      for (let k = 0; k < pp.list.length; k++) {
        const j = plyOff[v] + k;
        if (!(plyW[j] > 0)) continue;
        const u = plyU[j] / plyW[j];
        if (u > per[k].u) per[k] = { u, mode: plyMode[j] };
      }
    }
    const k = nodePly[wv];
    const q = pp.list[k];
    const failure = PLY_FAILURES[per[k].mode];
    const sf = (u: number) => (u > 0 ? Math.min(1 / u, 1e6) : 1e6);
    out.safety = sf(worst);
    out.plies = {
      label: inp.parts[s.pi].shell!.plies!.label,
      fibre: fibreWords(pp.field),
      stack: pp.list.map((p) => ({ angle: p.angle, material: p.m.label, t: p.t, ...(p.zone ? { zone: p.zone } : {}) })),
      t: pp.t,
      first: { safety: out.safety, ply: k + 1, angle: q.angle, material: q.m.label, failure, strength: failureStrength(q.m, failure), at: sub(posOf(wv), scale(normalOf(wv), Math.min(q.depth, nT[wv]))) },
      fibreSafety: sf(fWorst),
      fibreAt: posOf(fv),
      perPly: pp.list.map((p, i) => ({ ply: i + 1, angle: p.angle, material: p.m.label, safety: sf(per[i].u), failure: PLY_FAILURES[per[i].mode], ...(p.zone ? { zone: p.zone } : {}) })),
      squeezed: area > 0 ? pp.squeezedA / area : 0,
      fallback: pp.field.fallback,
    };
    return out;
  });

  // ---- fields on the parts' own surfaces ----
  const ranges: StructuralResult["ranges"] = { stress: [Infinity, -Infinity], disp: [0, 0], strain: [Infinity, -Infinity], safety: [Infinity, -Infinity] };
  let maxDisp = { value: 0, at: [0, 0, 0] as V3 };
  let maxStress = { value: 0, at: [0, 0, 0] as V3 };
  let maxStrain = { value: 0, at: [0, 0, 0] as V3 };
  let minSafety: SafetyAt = { value: Infinity, at: [0, 0, 0], mode: allow[0].basis, allowable: allow[0].value, material: inp.materials[0].name };
  const tensorAt = (verts: number[], wts: V3, face: number, f: number, out: Float64Array) => {
    out.fill(0);
    for (let k = 0; k < 3; k++)
      for (let c = 0; c < 6; c++) {
        const v = verts[k];
        const top = nS[12 * v + c],
          bot = nS[12 * v + 6 + c];
        out[c] += wts[k] * (face < 0 ? (1 - f) * top + f * bot : face ? bot : top);
      }
  };
  const tmpS = new Float64Array(6);
  /** a point's movement from the shell's corners: their moves, plus their turns carrying the point off the face */
  const moveAt = (field: Float64Array, verts: number[], wts: V3, off: V3): V3 => {
    let u: V3 = [0, 0, 0],
      th: V3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const v = verts[k];
      u = add(u, scale([field[6 * v], field[6 * v + 1], field[6 * v + 2]], wts[k]));
      th = add(th, scale([field[6 * v + 3], field[6 * v + 4], field[6 * v + 5]], wts[k]));
    }
    return add(u, cross(th, off));
  };
  const surfOfPart = new Map<number, PartSurf>();
  for (const s of surfs) surfOfPart.set(s.pi, s);
  interface Spot {
    verts: number[];
    w: V3;
    off: V3;
    /** -1: between the faces at depth f, 0: the shell's face, 1: the other */
    face: number;
    f: number;
  }
  const spots: Spot[][] = [];
  const partsOut: PartField[] = inp.parts.map((p, pi) => {
    const s = surfOfPart.get(pi);
    // (mixed: a solid part's field is the solids' study's)
    if (!s) {
      spots.push([]);
      const none = new Float32Array(0);
      return { id: p.id, name: p.name, positions: none, normals: null, indices: new Uint32Array(0), disp: none, stress: none, strain: none, safety: none };
    }
    const P = p.mesh.positions;
    const nv = P.length / 3;
    const disp = new Float32Array(3 * nv),
      stress = new Float32Array(nv),
      strain = new Float32Array(nv),
      safety = new Float32Array(nv).fill(1e6);
    const al = allow[p.material].value;
    const plied = partPlies.has(pi);
    const sp: Spot[] = [];
    for (let v = 0; v < nv; v++) {
      const q: V3 = [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
      const hit = s.meshBvh.nearest(q);
      if (!hit) {
        sp.push({ verts: [s.node0, s.node0, s.node0], w: [1, 0, 0], off: [0, 0, 0], face: 0, f: 0 });
        continue;
      }
      const verts = [0, 1, 2].map((k) => s.node0 + s.mesh.T[3 * hit.tri + k]);
      const ei = s.elOfTri[hit.tri];
      const e = ei >= 0 ? els[ei] : undefined;
      const nrm = e ? e.nrm : normalOf(verts[0]);
      const t = e ? e.t : nT[verts[0]];
      const off = sub(q, hit.q);
      const z = dot(off, nrm);
      // a laminate's outside shows the worse of its two faces; a sheet shows the face the point is on
      const face = s.kind === "laminate" ? -2 : z > -0.25 * t ? 0 : z < -0.75 * t ? 1 : -1;
      const f = Math.max(0, Math.min(1, -z / Math.max(t, 1e-9)));
      sp.push({ verts, w: hit.w, off, face, f });
    }
    spots.push(sp);
    for (let v = 0; v < nv; v++) {
      const { verts, w, off, face, f } = sp[v];
      const u = moveAt(U, verts, w, off);
      disp[3 * v] = u[0];
      disp[3 * v + 1] = u[1];
      disp[3 * v + 2] = u[2];
      let vm: number, ep: number;
      if (face === -2) {
        tensorAt(verts, w, 0, 0, tmpS);
        const a = vonMises(tmpS);
        tensorAt(verts, w, 1, 0, tmpS);
        const b = vonMises(tmpS);
        vm = Math.max(a, b);
        const ea = w[0] * epN[2 * verts[0]] + w[1] * epN[2 * verts[1]] + w[2] * epN[2 * verts[2]];
        const eb = w[0] * epN[2 * verts[0] + 1] + w[1] * epN[2 * verts[1] + 1] + w[2] * epN[2 * verts[2] + 1];
        ep = Math.abs(ea) >= Math.abs(eb) ? ea : eb;
      } else {
        tensorAt(verts, w, face, f, tmpS);
        vm = vonMises(tmpS);
        const fr = face < 0 ? f : face;
        const ea = w[0] * epN[2 * verts[0]] + w[1] * epN[2 * verts[1]] + w[2] * epN[2 * verts[2]];
        const eb = w[0] * epN[2 * verts[0] + 1] + w[1] * epN[2 * verts[1] + 1] + w[2] * epN[2 * verts[2] + 1];
        ep = (1 - fr) * ea + fr * eb;
      }
      stress[v] = vm;
      strain[v] = ep;
      if (plied) {
        const u = w[0] * nodeU[verts[0]] + w[1] * nodeU[verts[1]] + w[2] * nodeU[verts[2]];
        safety[v] = u > 0 ? Math.min(1 / u, 1e6) : 1e6;
      } else safety[v] = vm > 0 ? Math.min(al / vm, 1e6) : 1e6;
      const q: V3 = [P[3 * v], P[3 * v + 1], P[3 * v + 2]];
      const dm = len(u);
      if (dm > maxDisp.value) maxDisp = { value: dm, at: q };
      if (Math.abs(ep) > Math.abs(maxStrain.value)) maxStrain = { value: ep, at: q };
    }
    for (let v = 0; v < nv; v++) {
      ranges.disp[1] = Math.max(ranges.disp[1], Math.hypot(disp[3 * v], disp[3 * v + 1], disp[3 * v + 2]));
      ranges.stress[0] = Math.min(ranges.stress[0], stress[v]);
      ranges.stress[1] = Math.max(ranges.stress[1], stress[v]);
      ranges.strain[0] = Math.min(ranges.strain[0], strain[v]);
      ranges.strain[1] = Math.max(ranges.strain[1], strain[v]);
      ranges.safety[0] = Math.min(ranges.safety[0], safety[v]);
      ranges.safety[1] = Math.max(ranges.safety[1], safety[v]);
    }
    return { id: p.id, name: p.name, positions: Float32Array.from(P), normals: p.normals ?? null, indices: p.mesh.indices, disp, stress, strain, safety };
  });
  // the walls' own peaks count (a display vertex may sit between the nodes where it peaks)
  for (const po of partOut) {
    const pi = inp.parts.findIndex((p) => p.name === po.part);
    if (po.stress > maxStress.value) maxStress = { value: po.stress, at: po.at };
    if (po.safety < minSafety.value) {
      const mi = inp.parts[pi].material;
      const f = po.plies?.first;
      minSafety = f
        ? { value: po.safety, at: f.at, mode: "ply", allowable: f.strength, material: f.material, ply: { index: f.ply, angle: f.angle, failure: f.failure } }
        : { value: po.safety, at: po.at, mode: allow[mi].basis, allowable: allow[mi].value, material: inp.materials[mi].name };
    }
  }
  for (let n = 0; n < nn; n++) {
    const dm = Math.hypot(U[6 * n], U[6 * n + 1], U[6 * n + 2]);
    if (dm > maxDisp.value) maxDisp = { value: dm, at: posOf(n) };
  }
  ranges.disp[1] = Math.max(ranges.disp[1], maxDisp.value);
  ranges.stress[1] = Math.max(ranges.stress[1], maxStress.value);

  // ---- the peaks a short way off the supports and loads, and how far the deciding one and the movements may be off ----
  const tBands = now();
  // each node within two triangles of a support or a load, where the idealised holding and loading distort the stress
  const bcAt: number[] = [];
  for (const sel of [...supportSel, ...loadSels]) for (const n of sel.nodes) bcAt.push(nodeP[3 * n], nodeP[3 * n + 1], nodeP[3 * n + 2]);
  const nearBC = new Uint8Array(nn);
  if (bcAt.length) {
    const ns = new NearSet(Float64Array.from(bcAt), [0, 0, 0], Infinity, 2 * hMean);
    for (let v = 0; v < nn; v++) nearBC[v] = ns.has(nodeP[3 * v], nodeP[3 * v + 1], nodeP[3 * v + 2]) ? 1 : 0;
  }
  const vmAt = (v: number) => Math.max(vmN[2 * v], vmN[2 * v + 1]);
  const faceAt = (v: number) => (vmN[2 * v] >= vmN[2 * v + 1] ? posOf(v) : backOf(v));
  const allowOf = (v: number) => allow[inp.parts[nodePart[v]].material];
  const sfAt = (v: number) => {
    if (partPlies.has(nodePart[v])) return nodeU[v] > 0 ? Math.min(1 / nodeU[v], 1e6) : 1e6;
    const x = vmAt(v);
    return x > 0 ? Math.min(allowOf(v).value / x, 1e6) : 1e6;
  };
  /** node v's safety factor as a result gives it: its material's, or its laminate's worst ply's */
  const safetyAtNode = (v: number): SafetyAt => {
    const pi = nodePart[v],
      mi = inp.parts[pi].material;
    const pp = partPlies.get(pi);
    if (!pp) return { value: sfAt(v), at: faceAt(v), mode: allow[mi].basis, allowable: allow[mi].value, material: inp.materials[mi].name };
    const k = nodePly[v],
      q = pp.list[k];
    const failure = PLY_FAILURES[plyMode[plyOff[v] + k]];
    return { value: sfAt(v), at: sub(posOf(v), scale(normalOf(v), Math.min(q.depth, nT[v]))), mode: "ply", allowable: failureStrength(q.m, failure), material: q.m.label, ply: { index: k + 1, angle: q.angle, failure } };
  };
  // the highest stress and lowest safety, anywhere and a short way off (the first of each, as the parts' peaks)
  let iS = -1,
    iA = -1,
    iF = -1,
    iFA = -1;
  for (let v = 0; v < nn; v++) {
    const x = vmAt(v),
      f = sfAt(v);
    if (iS < 0 || x > vmAt(iS)) iS = v;
    if (iF < 0 || f < sfAt(iF)) iF = v;
    if (nearBC[v]) continue;
    if (iA < 0 || x > vmAt(iA)) iA = v;
    if (iFA < 0 || f < sfAt(iFA)) iFA = v;
  }
  // the deciding peak (the lowest safety, or where that sits at a support or load, the lowest a short way off) looked
  // at again with finer triangles round it; alone (with solids, the walls rest on them), and not in an accuracy check's
  // own runs
  // (natural frequencies alone have no loads, so no peak)
  const bands = !mix && inp.band !== false && !(inp.modes && !inp.loads.length && !inp.accel && !inp.supports.some((s) => s.move));
  const spot = iF >= 0 && nearBC[iF] ? iFA : iF;
  let peak: { last: number; at: V3; band: Band } | null = null;
  if (bands && spot >= 0) {
    const pliedSpot = partPlies.has(nodePart[spot]);
    const of = pliedSpot ? (m: WallModel, v: number) => m.use[v] : (m: WallModel, v: number) => Math.max(m.vm[2 * v], m.vm[2 * v + 1]);
    const near = bcAt.length ? new NearSet(Float64Array.from(bcAt), posOf(spot), (WALL_REACH + 2) * hMean, 2 * hMean) : null;
    peak = settleWalls(inp, model, { plans, masses: massPlans, springs: springTw, partPlies }, hMean, nodePart[spot], posOf(spot), of(model, spot), of, near);
  }
  /** a node's stress or safety, the finest look's where it is the deciding peak (at a sharp corner, the study's own) */
  const stressOf = (v: number, base: { value: number; at: V3 }) => {
    if (!peak || v !== spot || partPlies.has(nodePart[v])) return base;
    return { value: peak.band.singular ? base.value : peak.last, at: peak.at, band: peak.band };
  };
  const safetyOf = (v: number, base: SafetyAt): SafetyAt => {
    if (!peak || v !== spot) return base;
    const value = peak.band.singular ? base.value : partPlies.has(nodePart[v]) ? (peak.last > 0 ? Math.min(1 / peak.last, 1e6) : 1e6) : Math.min(allowOf(v).value / peak.last, 1e6);
    return { ...base, value, at: peak.at, band: peak.band };
  };
  if (peak && !peak.band.singular && !partPlies.has(nodePart[spot])) ranges.stress[1] = Math.max(ranges.stress[1], peak.last);
  // the movements' band: the share by which the solve's strain energy is off (Zienkiewicz and Zhu's estimate)
  let dispBand: Band | undefined;
  if (bands) {
    const { error, energy } = energyError();
    if (energy > 0) dispBand = { rel: Math.max(WALL_DISP_FLOOR, (WALL_DISP_SAFETY * error) / energy), rounds: [maxDisp.value] };
  }
  const msBands = now() - tBands;

  // hot spots: the highest stresses, at least a few elements apart
  const hotSpots: StructuralResult["hotSpots"] = [];
  {
    // how hard each node is worked: its stress over the allowable, or a composite wall's worst ply
    const utilOf = (v: number, sv: number) => (partPlies.has(nodePart[v]) ? nodeU[v] : sv / allow[inp.parts[nodePart[v]].material].value);
    const cand = [...Array(nn).keys()].map((v) => {
      const sv = Math.max(vmN[2 * v], vmN[2 * v + 1]);
      return { v, s: sv, u: utilOf(v, sv) };
    });
    cand.sort((a, b) => (partPlies.size ? b.u - a.u : b.s - a.s));
    for (const c of cand) {
      if (hotSpots.length >= 5 || !(c.s > 0) || !(c.u > 0)) break;
      const p = vmN[2 * c.v] >= vmN[2 * c.v + 1] ? posOf(c.v) : backOf(c.v);
      if (hotSpots.some((h) => len(sub(h.at, p)) < 4 * hMean)) continue;
      hotSpots.push({ at: p, stress: c.s, safety: Math.min(1 / c.u, 1e6) });
    }
  }
  let maxTurn = 0;
  for (let n = 0; n < nn; n++) maxTurn = Math.max(maxTurn, Math.hypot(U[6 * n + 3], U[6 * n + 4], U[6 * n + 5]));
  if (maxTurn > 0.17)
    warnings.push(`The wall turns up to ${fmt((maxTurn * 180) / Math.PI, 0)}° under these loads, which is past what a small-deflection solve follows; treat the stresses and deflection as rough.`);
  const tPost = now();

  // ---- nonlinear buckling: the walls bent far (von Kármán's strains in each triangle's own plane, in the core) ----
  /**
   * The walls' most used point at the strains s (24 numbers a triangle, as the core lays them out): at each triangle's
   * corners and centre, von Mises on both faces over its material's allowable (plied walls: each ply's check on both its
   * faces, as the study checks them), measured alike on the walls drawn true and along the path; where, and the
   * allowable there.
   */
  const wallUse = (s: Float64Array): { use: number; at: V3; allow: number } => {
    let use = 0,
      at: V3 = [0, 0, 0],
      al = allow[inp.parts[els[0]?.part ?? 0]?.material ?? 0]?.value ?? 1;
    const Qs = mats.map((m) => planeQ(m.E, m.nu));
    els.forEach((e, ei) => {
      const a = allow[inp.parts[e.part].material].value;
      const lam = e.lam;
      for (let p = 0; p < 4; p++) {
        const o = 24 * ei + 6 * p;
        let u = 0;
        if (lam)
          for (let k = 0; k < lam.m.length; k++)
            for (let side = 0; side < 2; side++) {
              const z = lam.L.z[k + side];
              plyCheck(lam.m[k], s[o] + z * s[o + 3], s[o + 1] + z * s[o + 4], s[o + 2] + z * s[o + 5], lam.a[k], pc);
              u = Math.max(u, pc.u);
            }
        else
          for (let face = 0; face < 2; face++) {
            const z = face ? -e.t : 0;
            const ex = s[o] + z * s[o + 3],
              ey = s[o + 1] + z * s[o + 4],
              g = s[o + 2] + z * s[o + 5];
            const q = Qs[e.part];
            const sx = q[0] * ex + q[1] * ey + q[2] * g,
              sy = q[3] * ex + q[4] * ey + q[5] * g,
              txy = q[6] * ex + q[7] * ey + q[8] * g;
            u = Math.max(u, Math.sqrt(Math.max(0, sx * sx - sx * sy + sy * sy + 3 * txy * txy)) / a);
          }
        if (u > use) {
          use = u;
          al = a;
          at = p < 3 ? posOf(e.n[p]) : [cen[3 * ei], cen[3 * ei + 1], cen[3 * ei + 2]];
        }
      }
    });
    return { use, at, allow: al };
  };
  /**
   * Nonlinear buckling of the walls (stage 5.7): drawn `given` mm off true in their first buckled shape sh (at its peak,
   * node pn; unset, a thousandth of their longest side), strain-free, and their large-deflection path followed under the
   * loads from nothing (ShellCore.largePath: by the load to a quarter of the buckling load lcr, then by how far that
   * peak bows, so past the buckling load and any collapse alike), the walls drawn true again after. Its stresses are the
   * walls' most used point's (wallUse), as the material where the true walls are most used under the loads judges
   * them (MPa); the load that first yields them is filled in once the study's safety factor is known. Null where the
   * path found nothing.
   */
  /** the walls' longest side, which the imperfection is a share of when none is given */
  const wallsSize = () => {
    const lo: V3 = [Infinity, Infinity, Infinity],
      hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (let n = 0; n < nn; n++)
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], nodeP[3 * n + k]);
        hi[k] = Math.max(hi[k], nodeP[3 * n + k]);
      }
    return Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  };
  const wallLarge = (core: ShellCore, sh: Float64Array, pn: number, lcr: number, given: number | undefined): LargeBucklingResult | null => {
    const what = "Shells: following the walls past their buckling load";
    progress(what, 0.76);
    const t0 = now();
    const top0 = Math.hypot(sh[6 * pn], sh[6 * pn + 1], sh[6 * pn + 2]);
    const size = wallsSize();
    if (!(top0 > 0) || !(size > 0) || !strainsAll) return null;
    // the shape a unit at its peak, and the way that peak moves
    const shape = sh.map((v) => v / top0);
    const dir: V3 = [sh[6 * pn] / top0, sh[6 * pn + 1] / top0, sh[6 * pn + 2] / top0];
    const amp = given ?? IMPERFECTION_SHARE * size;
    const lin = wallUse(strainsAll);
    const linearPeak = lin.use * lin.allow;
    const bm = F.map((v, i) => (isFixed[i] ? 0 : v));
    const far = LARGE_FAR * size;
    const upto = LARGE_UPTO * lcr;
    core.imperfect(shape, amp);
    let path: LargePath;
    try {
      path = core.largePath(bm, {
        ctrl: pn,
        dir,
        first: LARGE_FIRST * lcr,
        upto,
        far,
        tol: LARGE_TOL,
        maxNewton: LARGE_NEWTONS,
        onStep: (p, u) => {
          progress(what, 0.76 + 0.04 * Math.min(1, Math.max(p.lam / upto, Math.abs(p.along) / far)));
          const w = wallUse(core.largeStrains(u));
          return { value: w.use * lin.allow, at: w.at };
        },
      });
    } finally {
      core.imperfect(shape, 0);
    }
    // its bow: how far the peak has moved along its buckled way past what the loads move the true walls there anyway
    const l0 = U[6 * pn] * dir[0] + U[6 * pn + 1] * dir[1] + U[6 * pn + 2] * dir[2];
    const pts = path.points.map((p) => ({ lam: p.lam, along: p.along - p.lam * l0, peak: p.peak }));
    if (pts.length < 2) {
      warnings.push("Nonlinear buckling could not take its first step: these are the perfect walls' buckling loads.");
      return null;
    }
    const top = pts.reduce((a, p) => Math.max(a, p.lam), 0);
    if (path.end === "stuck" || path.end === "cut")
      warnings.push(`Nonlinear buckling stopped at ${fmt(pts[pts.length - 1].lam, 2)}× the loads, short of a collapse or of bowing far (${path.end === "cut" ? "out of the iterations it is given" : "its steps would not settle"}): its answers hold up to there.`);
    return {
      imperfection: amp,
      given: given !== undefined,
      end: path.end,
      top,
      firstYield: null,
      southwell: null,
      readOff: readOffOf(pts, amp, nT[pn]),
      growth: linearPeak > 0 && top >= 1 ? peakAt(pts, 1) / linearPeak - 1 : null,
      at: posOf(pn),
      dir,
      path: pts,
      linearPeak,
      elements: ne,
      steps: path.steps,
      newtons: path.newtons,
      cgs: path.cgs,
      ms: now() - t0,
    };
  };

  /**
   * The walls' nonlinear buckling (wallLarge) on a mesh of their own of about LARGE_TRIANGLES triangles: its answers are
   * shares of the buckling load, which a coarser mesh finds about as well, so its load factors are put as this study's
   * finer mesh finds the buckling load lcr. Null where that mesh finds another buckling load (a tenth off) or no path.
   */
  const coarseLarge = (lcr: number, given: number | undefined): LargeBucklingResult | null => {
    const t0 = now();
    const amp = given ?? IMPERFECTION_SHARE * wallsSize();
    const h = Math.sqrt((4 * areaAll) / (Math.sqrt(3) * LARGE_TRIANGLES));
    let sub: StructuralResult;
    largeHere = true;
    try {
      sub = runShells({ ...inp, h, band: false, modes: undefined, prestress: undefined, converge: undefined, probes: undefined, buckling: { modes: 1, imperfection: amp } }, (what, f) =>
        progress("Shells: following the walls past their buckling load", 0.76 + 0.04 * f),
      );
    } catch {
      return null;
    } finally {
      largeHere = false;
    }
    const lg = sub.buckling?.large;
    const lcrC = sub.buckling?.factors[0];
    if (!lg || !lcrC || Math.abs(lcrC / lcr - 1) > 0.1) return null;
    const k = lcr / lcrC;
    for (const p of lg.path) p.lam *= k;
    lg.top *= k;
    if (lg.readOff != null) lg.readOff *= k;
    lg.growth = lg.linearPeak > 0 && lg.top >= 1 ? peakAt(lg.path, 1) / lg.linearPeak - 1 : null;
    lg.given = given !== undefined;
    lg.ms = now() - t0;
    warnings.push(...sub.warnings.filter((w) => w.startsWith("Nonlinear buckling")));
    return lg;
  };

  // ---- buckling: K + λ·Kg singular, Kg from the walls' in-plane forces ----
  let buckling: BucklingResult | undefined;
  let shellBuckling: ShellResult["buckling"];
  const loaded = inp.loads.length > 0 || !!inp.accel;
  // pressed somewhere: an element whose smaller in-plane force is a real push
  let nScale = 0;
  for (const N of memN) nScale = Math.max(nScale, Math.abs(N[0]), Math.abs(N[1]), Math.abs(N[2]));
  const pressed = memN.some((N) => {
    const c = (N[0] + N[1]) / 2,
      r = Math.hypot((N[0] - N[1]) / 2, N[2]);
    return c - r < -0.05 * nScale;
  });
  if (pressed && loaded) {
    progress("Shells: buckling", 0.75);
    const tb = now();
    const want = Math.max(1, inp.buckling?.modes ?? 1);
    let kgMul: (x: Float64Array, y: Float64Array) => void;
    if (sc) {
      const nf = new Float64Array(3 * ne);
      memN.forEach((N, ei) => nf.set(N, 3 * ei));
      sc.buckling(nf);
      kgMul = (x, y) => sc.bucklingMul(x, y);
    } else {
      const Kg = sys!.matrix();
      const kg = new Float64Array(18 * 18);
      els.forEach((e, ei) => {
        const kl = shellLocalKg(e.loc, memN[ei]);
        const kw = toWorld18(kl, e.fr.R);
        for (let a = 0; a < 3; a++) for (let k = 0; k < 6; k++) dofs[6 * a + k] = 6 * e.n[a] + k;
        kg.set(kw);
        for (let i = 0; i < 18; i++)
          if (isFixed[dofs[i]])
            for (let j = 0; j < 18; j++) {
              kg[18 * i + j] = 0;
              kg[18 * j + i] = 0;
            }
        Kg.addElement(e.n, kg);
      });
      kgMul = (x, y) => Kg.mul(x, y);
    }
    // not asked for, a quick check, first of whether the walls stand BUCKLE_SCREEN times the loads at all: one factor
    // of K + λ·Kg, positive definite exactly when no load factor up to λ buckles them. Where they stand it (nearly
    // always) that is all the check takes. The search below draws a few vectors towards the largest |μ|, backward
    // modes too, so it can miss a forward one behind easier backward ones (a plate pulled past a hole: pushed, it
    // folds at a small fraction of the loads, over and over); the factor cannot
    const stands = !inp.buckling && sc && !mix ? sc.stands(BUCKLE_SCREEN) : null;
    if (stands !== true) {
      // asked for: the modes to full accuracy; otherwise a quick look at the lowest, for a warning when it is near
      // the quick look starts from the bent shape (a pushed wall's first ripple often follows it) and stops at 1 %;
      // near the warning it goes on (a short subspace run only ever overestimates the factor)
      let res = inp.buckling ? subspace(kgMul, solve, 6 * nn, want, 2 * want + 6, 80, 1e-7, [U]) : subspace(kgMul, solve, 6 * nn, 1, 3, 10, 1e-2, [U]);
      const quick = res.mus.find((m) => m > 0);
      if (!inp.buckling && quick && 1 / quick < BUCKLE_SCREEN && !res.converged) res = subspace(kgMul, solve, 6 * nn, 1, 4, 30, 1e-3, res.X);
      const factors = res.mus.filter((m) => m > 0).slice(0, want).map((m) => 1 / m);
      const neg = res.mus.filter((m) => m < 0);
      const reversed = neg.length ? 1 / -Math.min(...neg) : null;
      const shapes = res.X.slice(0, factors.length);
      const peaks: V3[] = [];
      const peakNodes: number[] = [];
      for (const sh of shapes) {
        let best = 0,
          at: V3 = [0, 0, 0],
          bp = "",
          bn = -1;
        for (let n = 0; n < nn; n++) {
          const dm = Math.hypot(sh[6 * n], sh[6 * n + 1], sh[6 * n + 2]);
          if (dm > best) {
            best = dm;
            at = posOf(n);
            bp = inp.parts[nodePart[n]].name;
            bn = n;
          }
        }
        peaks.push(at);
        peakNodes.push(bn);
        if (!shellBuckling && factors.length) shellBuckling = { factor: factors[0], part: bp };
      }
      if (inp.buckling) {
        buckling = { factors, peaks, reversed, iterations: res.iterations, converged: res.converged, ms: now() - tb };
        partsOut.forEach((pf, pi) => {
          const sp = spots[pi];
          pf.modes = shapes.map((sh) => {
            let mx = 0;
            for (let n = 0; n < nn; n++) mx = Math.max(mx, Math.hypot(sh[6 * n], sh[6 * n + 1], sh[6 * n + 2]));
            const out = new Float32Array(3 * sp.length);
            sp.forEach((x, v) => {
              const u = moveAt(sh, x.verts, x.w, x.off);
              for (let k = 0; k < 3; k++) out[3 * v + k] = mx > 0 ? u[k] / mx : 0;
            });
            return out;
          });
        });
        // nonlinear buckling: the walls drawn a little off true in their first buckled shape and loaded on past their
        // buckling load, as a solid part is (tetStructural.ts tetLarge); unasked where they buckle under 10× the loads
        const imp = inp.buckling.imperfection;
        const lcr = factors[0];
        if (imp !== 0 && lcr !== undefined && (imp !== undefined || lcr < LARGE_BELOW) && !look) {
          if (mix) warnings.push("Nonlinear buckling is not followed for walls joined to solid parts yet: these are the perfect walls' buckling loads.");
          else if (inp.supports.some((s) => s.move && s.move.some((v) => v !== 0))) warnings.push("Nonlinear buckling is not followed where a support moves the part a set distance (displace): these are the perfect part's buckling loads.");
          else if (sc?.canLarge && strainsAll) {
            // on a coarser mesh of their own where this one is fine (the path factors the walls' tangent at every step)
            const lg = (ne > 1.5 * LARGE_TRIANGLES && !largeHere ? coarseLarge(lcr, imp) : null) ?? wallLarge(sc, shapes[0], peakNodes[0], lcr, imp);
            if (lg) buckling.large = lg;
          }
        }
      } else if (shellBuckling && shellBuckling.factor < 3)
        warnings.push(
          `${shellBuckling.part} would buckle at ${shellBuckling.factor.toFixed(2)}× these loads: thin walls that are pushed or sheared ripple and fold long before the material gives. Add buckling to the analysis to see the shape, and stiffen the wall there (a bend, a rib or a thicker wall).`,
        );
      else if (stands === false && !(shellBuckling && shellBuckling.factor <= BUCKLE_SCREEN) && sc!.stands(3) === false)
        // the factor says they buckle below BUCKLE_SCREEN and the search found nothing there (behind the backward
        // modes): below the warning's 3 too, it says the same of 3
        warnings.push(
          "The walls would buckle at under 3× these loads: thin walls that are pushed or sheared ripple and fold long before the material gives. Add buckling to the analysis to see the shape, and stiffen the wall there (a bend, a rib or a thicker wall).",
        );
    }
  }

  // ---- natural frequencies: K·φ = ω²·M·φ, from K⁻¹·M (the walls' factor), as buckling is ----
  let modal: ModalResult | undefined;
  if (inp.modes && !mix) {
    progress("Shells: natural frequencies", 0.8);
    const tm = now();
    const mMul = wallMass(els, elMass, isFixed, (ei, a) => toMiddle(ei, a));
    const want = Math.max(1, Math.min(12, Math.round(inp.modes)));
    const res = subspace(
      (x, y) => {
        mMul(x, y);
        for (let g = 0; g < y.length; g++) y[g] = -y[g];
      },
      solve,
      6 * nn,
      want,
      Math.max(2 * want, want + 4),
      MODE_STEPS,
      MODE_TOL,
    );
    const mus = res.mus.filter((m) => m > 0).slice(0, want);
    // the shapes M-normal (mm per √t), and how far each is from one: φ − ω²·K⁻¹·M·φ, against φ
    const mx = new Float64Array(6 * nn);
    const dotN = (a: Float64Array, b: Float64Array) => {
      let s = 0;
      for (let g = 0; g < a.length; g++) s += a[g] * b[g];
      return s;
    };
    let residual = 0;
    const shapes = mus.map((mu, j) => {
      const x = Float64Array.from(res.X[j]);
      mMul(x, mx);
      const s = Math.sqrt(Math.max(dotN(x, mx), 1e-300));
      for (let g = 0; g < x.length; g++) x[g] /= s;
      for (let g = 0; g < mx.length; g++) mx[g] /= s * mu;
      solve(mx);
      let r = 0,
        big = 0;
      for (let g = 0; g < x.length; g++) {
        r = Math.max(r, Math.abs(x[g] - mx[g]));
        big = Math.max(big, Math.abs(x[g]));
      }
      residual = Math.max(residual, big > 0 ? r / big : 0);
      return x;
    });
    // the mass that moves along x, y and z (the held freedoms' none), and each mode's share of it: (φᵀ·M·r)² over rᵀ·M·r
    const along: V3 = [0, 0, 0];
    const mr = [0, 1, 2].map((d) => {
      const r = new Float64Array(6 * nn);
      for (let n = 0; n < nn; n++) r[6 * n + d] = 1;
      const out = new Float64Array(6 * nn);
      mMul(r, out);
      along[d] = dotN(r, out);
      return out;
    });
    const modes: ModeResult[] = mus.map((mu, j) => {
      const phi = shapes[j];
      const gamma = [0, 1, 2].map((d) => dotN(phi, mr[d])) as V3;
      let peak = 0,
        at = 0;
      for (let n = 0; n < nn; n++) {
        const a = Math.hypot(phi[6 * n], phi[6 * n + 1], phi[6 * n + 2]);
        if (a > peak) {
          peak = a;
          at = n;
        }
      }
      return {
        freq: Math.sqrt(1 / mu) / (2 * Math.PI),
        share: gamma.map((g, d) => (along[d] > 0 ? (g * g) / along[d] : 0)) as V3,
        gamma,
        peak: { value: peak, at: posOf(at) },
      };
    });
    if (!res.converged || mus.length < want) warnings.push(`The frequency search stopped short (${mus.length} of ${want} modes settled); the frequencies may be off by a few percent.`);
    // (the moving mass in grams, as the solids give it)
    modal = { modes, mass: ((along[0] + along[1] + along[2]) * 1e6) / 3, iterations: res.iterations, residual, converged: res.converged && mus.length === want, ms: now() - tm };
    // each mode's damping: the joints' and supports', and what each material loses by the strain energy its
    // triangles hold there (uₑᵀ·Kₑ·uₑ, their stiffness made here where the core holds it), where the losses differ
    const losses = inp.materials.map((mm) => mm.loss ?? 0);
    const matOf = (e: ShellEl) => inp.parts[e.part].material;
    const differ = inp.damping === undefined && els.some((e) => losses[matOf(e)] !== losses[matOf(els[0])]);
    const Ks = differ ? els.map((e) => (sc ? toWorld18(shellLocalK(e.fr.xy, { E: mats[e.part].E, nu: mats[e.part].nu, z0: -e.t, z1: 0, ...(e.lam ? { abd: e.lam.L } : {}) }).K, e.fr.R) : e.Kw)) : [];
    const ue = new Float64Array(18);
    const energy = shapes.map((phi) => {
      const out = new Array<number>(inp.materials.length).fill(0);
      if (!differ) {
        out[els.length ? matOf(els[0]) : 0] = 1;
        return out;
      }
      els.forEach((e, ei) => {
        for (let a = 0; a < 3; a++) for (let k = 0; k < 6; k++) ue[6 * a + k] = phi[6 * e.n[a] + k];
        const K = Ks[ei];
        let w = 0;
        for (let r = 0; r < 18; r++) {
          let t = 0;
          for (let c = 0; c < 18; c++) t += K[18 * r + c] * ue[c];
          w += ue[r] * t;
        }
        out[matOf(e)] += w;
      });
      return out;
    });
    dampModes(modal, inp.damping, energy, losses);
    // each shape on the parts' surfaces, the largest movement over all the parts 1
    partsOut.forEach((pf, pi) => {
      const sp = spots[pi];
      pf.modes = shapes.map((sh) => {
        let big = 0;
        for (let n = 0; n < nn; n++) big = Math.max(big, Math.hypot(sh[6 * n], sh[6 * n + 1], sh[6 * n + 2]));
        const out = new Float32Array(3 * sp.length);
        sp.forEach((x, v) => {
          const u = moveAt(sh, x.verts, x.w, x.off);
          for (let k = 0; k < 3; k++) out[3 * v + k] = big > 0 ? u[k] / big : 0;
        });
        return out;
      });
    });
  }

  // ---- notes ----
  const lam = partOut.filter((p) => p.kind === "laminate");
  const sheets = partOut.filter((p) => p.kind !== "laminate");
  const tText = (p: ShellPartResult) => (p.tMax - p.tMin > 0.05 * p.t ? `${fmt(p.tMin, 2)} to ${fmt(p.tMax, 2)} mm` : `${fmt(p.t, 2)} mm`);
  const tris = (p: ShellPartResult) => `${p.elements.toLocaleString("en")} shell triangles`;
  const zoneWords = (p: ShellPliesResult) => {
    const zones = [...new Set(p.stack.filter((q) => q.zone).map((q) => q.zone!))];
    return zones.length ? `, with more plies in ${zones.join(", ")}` : "";
  };
  for (const p of lam)
    notes.push(
      p.plies
        ? `${p.part} as its plies under its outer surface: ${p.plies.label}, ${fmt(p.plies.t, 2)} mm, 0° ${p.plies.fibre}${zoneWords(p.plies)} (${tris(p)})`
        : `${p.part} as a ${tText(p)} laminate under its outer surface (${tris(p)})`,
    );
  for (const p of sheets)
    notes.push(
      p.plies
        ? `${p.part} as its ${tText(p)} ${p.kind === "sheet" ? "sheet" : "wall"} on one face, laid as ${p.plies.label} with 0° ${p.plies.fibre}${zoneWords(p.plies)} (${tris(p)})`
        : `${p.part} as its ${tText(p)} ${p.kind === "sheet" ? "sheet" : "wall"} on one face (${tris(p)})`,
    );
  if (lam.some((p) => !p.plies))
    notes.push("the laminate is taken as even and quasi-isotropic: its plies' directions are not modelled (give them with layup:), and the factory builds it up at joints and bearing seats, so stresses there come out higher than in the real part");
  if (partOut.some((p) => p.plies))
    notes.push(
      "each ply is checked at its top and bottom by Tsai–Wu against typical strengths for its material: its first crack (first-ply failure), usually in the resin and well before fibres break. A data sheet's values for the prepreg bought replace them for sign-off. Stress between the plies (interlaminar shear, and peel at edges and joints) and the cure's own stresses are not modelled",
    );
  for (const p of partOut) {
    const q = p.plies;
    if (!q) continue;
    if (q.squeezed > 0.01) notes.push(`where ${p.part}'s walls meet inside it (${fmt(q.squeezed * 100, 0)} % of its area) its plies are taken thinner, to fit`);
    const pp = partPlies.get(inp.parts.findIndex((x) => x.name === p.part));
    if (p.kind !== "laminate" && pp && pp.fitted > 0.1) notes.push(`${p.part}'s plies add to ${fmt(pp.t, 2)} mm; they are taken as thick as its ${tText(p)} wall`);
    if (q.fallback > 0.02)
      warnings.push(`The 0° direction asked for runs nearly square to ${p.part}'s wall over ${fmt(q.fallback * 100, 0)} % of it; its 0° plies follow the part there instead. Give fibre: a direction that lies along the wall.`);
  }
  if (ties.length) notes.push(`the parts are joined where they touch (${ties.length} points), as if bonded`);
  // mixed: where the walls rest on the solids, each pair with the area joined: a wall lying on a solid over the
  // triangles that rest on it whole, one standing on it over its edge's strip
  const glued: { parts: [string, string]; area: number }[] = [];
  if (on) {
    const got = new Map<string, { parts: [string, string]; area: number }>();
    const put = (solid: number, wall: number, area: number) => {
      const key = `${solid} ${wall}`;
      const g = got.get(key) ?? { parts: [inp.parts[solid].name, inp.parts[wall].name] as [string, string], area: 0 };
      g.area += area;
      got.set(key, g);
    };
    const whole = (ei: number) => on[els[ei].n[0]] >= 0 && els[ei].n.every((v) => on[v] === on[els[ei].n[0]]);
    els.forEach((e, ei) => {
      if (whole(ei)) put(on[e.n[0]], e.part, e.fr.area);
    });
    for (const [k, c] of edgeCount) {
      if (c !== 1) continue;
      const a = Math.floor(k / nn),
        b = k % nn;
      if (on[a] < 0 || on[a] !== on[b] || elsOf[a].some((ei) => els[ei].n.includes(b) && whole(ei))) continue;
      put(on[a], nodePart[a], (len(sub(posOf(b), posOf(a))) * (nT[a] + nT[b])) / 2);
    }
    glued.push(...got.values());
  }
  if (residual > 1e-6) warnings.push(`The shell solve left a residual of ${residual.toExponential(1)}; a part may be close to moving freely somewhere.`);

  // a material only plied walls use is their plies
  const plyNames = (i: number) => {
    const users = inp.parts.flatMap((p, pi) => (p.material === i ? [pi] : []));
    if (!users.length || !users.every((pi) => partPlies.has(pi))) return null;
    return `plies of ${[...new Set(users.flatMap((pi) => partPlies.get(pi)!.list.map((q) => q.m.label)))].join(" and ")}`;
  };
  const materials = inp.materials.map((m: MechMaterial, i) => ({ name: plyNames(i) ?? m.name, E: m.E, yield: m.yield, allowable: allow[i].value, basis: allow[i].basis, layerFactor: m.layerFactor, assumed: !!m.assumed }));
  if (inp.parts.some((p) => p.print)) warnings.push("Printed layers are not modelled in shells: the walls are taken as solid material.");
  const tEnd = now();
  progress("Shells: done", 1);
  const safetyOut = {
    ...(iF >= 0 ? safetyOf(iF, minSafety) : minSafety),
    ...(Number.isFinite(minSafety.value) ? {} : { value: 1e6 }),
    nearBoundary: iF >= 0 && !!nearBC[iF],
    away: iF >= 0 && nearBC[iF] && iFA >= 0 ? safetyOf(iFA, safetyAtNode(iFA)) : null,
  };
  if (buckling?.large) buckling.large.firstYield = firstYieldOf(buckling.large, (safetyOut.away ?? safetyOut).value);
  return {
    label: inp.label,
    // the size asked for (the largest triangles): curved and narrow places are finer; an accuracy check refines from it
    mesh: { h: hNominal, cell: [hMean, hMean, hMean], grid: [ne, 0, 0], elements: ne, nodes: nn, dofs: 6 * nn, levels: 0, partial: 0 },
    solve: { iterations: 1, residual, converged: residual < 1e-6, history: [residual], ms: { mesh: tMesh - t0, setup: tSetup - tMesh, solve: tSolve - tSetup, post: tPost - tSolve, total: tEnd - t0, ...(bands ? { bands: msBands } : {}) } },
    maxDisp: { ...maxDisp, ...(dispBand ? { band: dispBand } : {}) },
    maxStress: { ...(iS >= 0 ? stressOf(iS, maxStress) : maxStress), nearBoundary: iS >= 0 && !!nearBC[iS], away: iA >= 0 ? stressOf(iA, { value: vmAt(iA), at: faceAt(iA) }) : null },
    maxStrain,
    minSafety: safetyOut,
    layer: null,
    hotSpots,
    applied,
    reaction,
    equilibrium,
    mass: massKg * 1000,
    volume,
    loads: loadsOut,
    supports: supportsOut,
    gravity,
    parts: partsOut,
    ranges,
    warnings,
    materials,
    ...(buckling ? { buckling } : {}),
    ...(modal ? { modal } : {}),
    ...(glued.length ? { glued } : {}),
    shells: { parts: partOut, elements: ne, nodes: nn, ties: ties.length, ...(shellBuckling ? { buckling: shellBuckling } : {}), notes },
  };
}

/**
 * The walls' buckling load factor read off their path as a plate's bow grows: λ = λcr·(1 − W₀/W) + β·(W² − W₀²), W
 * the whole bow (W₀ as drawn, plus the path's), least squares over the path's points up to a bow of the wall's thickness
 * t. A plate stiffens as it ripples, so Southwell's line (β = 0) bends up below its buckling load and reads it high (a
 * square plate drawn a thousandth of its side off true: by a tenth); with β, von Kármán's form follows it (Marguerre's
 * one term). Null with fewer than three points there, or no load from them.
 */
export function readOffOf(pts: { lam: number; along: number }[], w0: number, t: number): number | null {
  let s11 = 0,
    s12 = 0,
    s22 = 0,
    r1 = 0,
    r2 = 0,
    n = 0;
  for (const p of pts) {
    const w = w0 + p.along;
    if (!(p.lam > 0) || !(p.along > 0) || w > t) continue;
    const [x1, x2] = [1 - w0 / w, w * w - w0 * w0];
    s11 += x1 * x1;
    s12 += x1 * x2;
    s22 += x2 * x2;
    r1 += x1 * p.lam;
    r2 += x2 * p.lam;
    n++;
  }
  const det = s11 * s22 - s12 * s12;
  if (n < 3 || !(det > 1e-12 * s11 * s22)) return null;
  const lcr = (r1 * s22 - r2 * s12) / det;
  return lcr > 0 ? lcr : null;
}

// ---------- the bands ----------
// As for solids (tetStructural.ts): the deciding peak looked at again with finer triangles round it, solved alone with
// its cut edges held where the coarser solve moves them, three times at most, each round the new peak with triangles
// half the size; reported is the finest look's value, its band Roache's grid convergence index from the last three.
// A look is cut from the model before it, not meshed afresh: the triangles round the peak split in four, those beside
// them in two, so the cut edges are the coarser model's own and held exactly where it moves their corners.
// A wall's study is further off than a solid's (flat triangles with straight sides: a round hole is a polygon in it,
// and the wall round it a little too stiff), and its held edges carry that into the looks, which settle short of the
// true value by a share of how far the study itself was off there: round a hole in a plate (157.2 MPa, from meshes
// down to 0.5 mm), by 1.6% at the draft size and 1.2% at the standard with looks reaching six triangles, 3.4% and
// 1.8% with three.

/** a look reaches this many of the study's triangles (its mean side) from the peak, halved at each look */
const WALL_REACH = 6;
const WALL_LOOKS = 3;
const WALL_SETTLED = 0.01;
/** the band at least this share of how far the finest look moved off the study's own value (what its held edges carry in) */
const WALL_CARRIED = 0.35;
/** the movements' band: the energy error's share times this, and at least WALL_DISP_FLOOR (as for solids) */
const WALL_DISP_SAFETY = 2;
const WALL_DISP_FLOOR = 0.002;

/** A triangle's plies (in its axes `from`, 9 numbers: the first axis first) as a triangle cut from it takes them, in its axes `to`. */
function turnPlies(lam: ElPlies, from: ArrayLike<number>, to: ArrayLike<number>): ElPlies {
  // the first triangle's first axis in the second's axes
  const th = Math.atan2(from[0] * to[3] + from[1] * to[4] + from[2] * to[5], from[0] * to[0] + from[1] * to[1] + from[2] * to[2]);
  const a = lam.a.map((x) => x + th);
  const L = laminate(lam.m.map((m, k) => ({ m, t: lam.L.z[k] - lam.L.z[k + 1], a: a[k] })));
  return { L, m: lam.m, a, idx: lam.idx, qTop: qBar(lam.m[0], a[0]), qBot: qBar(lam.m[lam.m.length - 1], a[a.length - 1]) };
}

/**
 * A look into model M round c: in each wall, the triangles whose middles are within R of c (and any that would then
 * have two or three sides split) split in four, those beside them in two toward their split side, so corners meet
 * corners; the new corners onto the wall's true surface where the part gives its normals. Its cut edges (where it
 * meets the rest of M) are held as M moves them. Null where no triangle is within R.
 */
function refineAround(M: WallModel, c: V3, R: number): WallPiece[] | null {
  const pieces: WallPiece[] = [];
  M.surfs.forEach((s, wall) => {
    const { P, T } = s.mesh;
    const nt = T.length / 3,
      nv = P.length / 3;
    const key = (a: number, b: number) => (a < b ? a * nv + b : b * nv + a);
    const onEdge = new Map<number, number[]>();
    for (let t = 0; t < nt; t++)
      for (let j = 0; j < 3; j++) {
        const k = key(T[3 * t + j], T[3 * t + ((j + 1) % 3)]);
        const l = onEdge.get(k);
        if (l) l.push(t);
        else onEdge.set(k, [t]);
      }
    const red = new Uint8Array(nt);
    let any = false;
    for (let t = 0; t < nt; t++) {
      let d2 = 0;
      for (let k = 0; k < 3; k++) {
        const g = (P[3 * T[3 * t] + k] + P[3 * T[3 * t + 1] + k] + P[3 * T[3 * t + 2] + k]) / 3 - c[k];
        d2 += g * g;
      }
      if (d2 <= R * R) red[t] = 1;
      if (red[t]) any = true;
    }
    if (!any) return;
    /** side j of triangle t (from corner j to the next) is split: a triangle split in four lies on it */
    const splitSide = (t: number, j: number) => onEdge.get(key(T[3 * t + j], T[3 * t + ((j + 1) % 3)]))!.some((o) => o !== t && red[o] === 1);
    for (let changed = true; changed; ) {
      changed = false;
      for (let t = 0; t < nt; t++) {
        if (red[t]) continue;
        let n = 0;
        for (let j = 0; j < 3; j++) if (splitSide(t, j)) n++;
        if (n >= 2) {
          red[t] = 1;
          changed = true;
        }
      }
    }
    // the look's corners: M's it keeps (each with its number in M), then the middles of the split sides
    const mine = new Int32Array(nv).fill(-1);
    const parent: number[] = [];
    const Pn: number[] = [];
    const midEnds = new Map<number, [number, number]>();
    const mids = new Map<number, number>();
    const nodeOf = (v: number) => {
      if (mine[v] < 0) {
        mine[v] = parent.length;
        parent.push(s.node0 + v);
        Pn.push(P[3 * v], P[3 * v + 1], P[3 * v + 2]);
      }
      return mine[v];
    };
    const midOf = (a: number, b: number) => {
      const k = key(a, b);
      let m = mids.get(k);
      if (m === undefined) {
        m = parent.length;
        parent.push(-1);
        Pn.push((P[3 * a] + P[3 * b]) / 2, (P[3 * a + 1] + P[3 * b + 1]) / 2, (P[3 * a + 2] + P[3 * b + 2]) / 2);
        mids.set(k, m);
        midEnds.set(m, [a, b]);
      }
      return m;
    };
    const Tn: number[] = [],
      patch: number[] = [],
      from: number[] = [];
    const tri = (a: number, b: number, d: number, t: number) => {
      Tn.push(a, b, d);
      patch.push(s.mesh.patch[t]);
      from.push(s.elOfTri[t]);
    };
    for (let t = 0; t < nt; t++) {
      const [a, b, d] = [T[3 * t], T[3 * t + 1], T[3 * t + 2]];
      if (red[t]) {
        const [A, B, D] = [nodeOf(a), nodeOf(b), nodeOf(d)];
        const [ab, bd, da] = [midOf(a, b), midOf(b, d), midOf(d, a)];
        tri(A, ab, da, t);
        tri(ab, B, bd, t);
        tri(da, bd, D, t);
        tri(ab, bd, da, t);
        continue;
      }
      // beside one split in four: in two, from its split side's middle to the corner across
      for (let j = 0; j < 3; j++) {
        if (!splitSide(t, j)) continue;
        const [x, y, z] = [T[3 * t + j], T[3 * t + ((j + 1) % 3)], T[3 * t + ((j + 2) % 3)]];
        const [X, Y, Z, m] = [nodeOf(x), nodeOf(y), nodeOf(z), midOf(x, y)];
        tri(X, m, Z, t);
        tri(m, Y, Z, t);
        break;
      }
    }
    // the look's outline: where it is M's outline (not M's own cut edges) it is the wall's; elsewhere it is cut from
    // M, and held there as M moves it (a split side's middle, which only a side of M's own cut edges can be, halfway)
    const nl = parent.length;
    const count = new Map<number, number>();
    for (let i = 0; i < Tn.length; i += 3)
      for (let j = 0; j < 3; j++) {
        const [a, b] = [Tn[i + j], Tn[i + ((j + 1) % 3)]];
        const k = a < b ? a * nl + b : b * nl + a;
        count.set(k, (count.get(k) ?? 0) + 1);
      }
    const held = new Float64Array(6 * nl).fill(NaN);
    const cut: number[] = [];
    const ofM = (a: number, b: number) => {
      const [ga, gb] = [s.node0 + a, s.node0 + b];
      return ga < gb ? ga * M.nn + gb : gb * M.nn + ga;
    };
    for (const [k, n] of count) {
      if (n !== 1) continue;
      const a = Math.floor(k / nl),
        b = k % nl;
      // the side of M it lies on
      let side: [number, number];
      if (parent[a] >= 0 && parent[b] >= 0) side = [parent[a] - s.node0, parent[b] - s.node0];
      else {
        const [m, o] = parent[a] < 0 ? [a, b] : [b, a];
        const ends = midEnds.get(m)!;
        if (parent[o] < 0 || !ends.includes(parent[o] - s.node0)) continue;
        side = ends;
      }
      if (onEdge.get(key(side[0], side[1]))?.length === 1 && !M.cut.has(ofM(side[0], side[1]))) continue;
      cut.push(a, b);
      for (const v of [a, b]) {
        if (!Number.isNaN(held[6 * v])) continue;
        const ends = parent[v] >= 0 ? [parent[v]] : midEnds.get(v)!.map((e) => s.node0 + e);
        for (let i = 0; i < 6; i++) held[6 * v + i] = ends.reduce((x, e) => x + M.U[6 * e + i], 0) / ends.length;
      }
    }
    // the corner normals there: M's (only some of a node's triangles are in the look)
    const dir = new Float64Array(Tn.length * 3).fill(NaN);
    for (let i = 0; i < Tn.length; i++) {
      const v = Tn[i],
        pe = from[Math.floor(i / 3)];
      if (Number.isNaN(held[6 * v]) || parent[v] < 0 || pe < 0) continue;
      const a = M.els[pe].n.indexOf(parent[v]);
      if (a >= 0) dir.set(M.dirs.subarray(9 * pe + 3 * a, 9 * pe + 3 * a + 3), 3 * i);
    }
    const mesh: SurfaceMesh = { P: Float64Array.from(Pn), T: Int32Array.from(Tn), patch: Int32Array.from(patch) };
    if (s.sideN) {
      ontoSmooth(s.side, mesh, s.sideN);
      // (M's corners stay where M has them)
      for (let v = 0; v < nl; v++) if (parent[v] >= 0) for (let k = 0; k < 3; k++) mesh.P[3 * v + k] = Pn[3 * v + k];
    }
    pieces.push({ wall, mesh, from: Int32Array.from(from), held, dir, parent: Int32Array.from(parent), cut });
  });
  return pieces.length ? pieces : null;
}

/**
 * The finest look's value at the deciding peak (the highest of `of` within R/2 of the last look's peak in the same
 * part, not near the study's supports and loads), where it is, and its band; null where no look could be made.
 * first: the study's value there.
 */
function settleWalls(inp: StructuralInput, study: WallModel, plan: Omit<WallLook, "M" | "pieces" | "h">, h: number, part: number, spot: V3, first: number, of: (m: WallModel, v: number) => number, near: NearSet | null): { last: number; at: V3; band: Band } | null {
  const vals = [first];
  let c = spot,
    M = study;
  for (let k = 1; k <= WALL_LOOKS; k++) {
    const R = (WALL_REACH * h) / 2 ** (k - 1);
    const pieces = refineAround(M, c, R);
    if (!pieces) break;
    const kept: { core: ShellCore | null } = { core: null };
    let out: WallModel;
    try {
      const r = wallSteps(inp, () => undefined, kept, null, { ...plan, M, pieces, h: h / 2 ** k }).next();
      if (!r.done) break;
      out = r.value as WallModel;
    } catch (e) {
      if (e instanceof FeaError) break;
      throw e;
    } finally {
      kept.core?.drop();
    }
    let best = -1,
      bv = -Infinity;
    for (const s of out.surfs) {
      if (s.pi !== part) continue;
      for (let v = s.node0; v < s.node0 + s.mesh.P.length / 3; v++) {
        const p: V3 = [out.nodeP[3 * v], out.nodeP[3 * v + 1], out.nodeP[3 * v + 2]];
        if (len(sub(p, c)) > R / 2 || near?.has(p[0], p[1], p[2])) continue;
        const x = of(out, v);
        if (x > bv) [bv, best] = [x, v];
      }
    }
    if (best < 0) break;
    vals.push(bv);
    c = [out.nodeP[3 * best], out.nodeP[3 * best + 1], out.nodeP[3 * best + 2]];
    M = out;
    const n = vals.length;
    if (n >= 3 && (Math.abs(vals[n - 1] - vals[n - 2]) < WALL_SETTLED * Math.abs(vals[n - 1]) || wallSingular(vals))) break;
  }
  if (vals.length < 2) return null;
  const last = vals[vals.length - 1];
  if (wallSingular(vals)) return { last, at: c, band: { rel: Infinity, rounds: vals, singular: true } };
  // and what the held edges carry in: a share of how far the looks moved off the study's own value
  const carried = (WALL_CARRIED * Math.abs(last - first)) / (Math.abs(last) || 1e-300);
  return { last, at: c, band: { rel: Math.max(bandOf(vals), carried), rounds: vals } };
}

/**
 * A singularity as for solids, still growing by 1% or more of itself at the last look: a wall's peak at a free edge
 * may creep up a little at each look (where it sits between the study's corners), which is none.
 */
function wallSingular(v: number[]): boolean {
  const n = v.length;
  return singular(v) && v[n - 1] - v[n - 2] >= 0.01 * Math.abs(v[n - 1]);
}

/** the load factor a study's quick buckling check makes sure of before it looks for where the walls buckle */
const BUCKLE_SCREEN = 10;

/** The natural frequencies' search: at most this many rounds, settled when no wanted 1/ω² moves by more than this share in one. */
const MODE_STEPS = 300;
const MODE_TOL = 1e-7;

/**
 * The walls' mass (t) on movements x (6 a node) into y: each triangle's at the middle of its wall, behind the face it is
 * laid on, a third at each corner, moving as the corner moves it there (u + θ × the way to it, `toMiddle`); and each
 * corner's third of the triangle turning about the triangle's own axes in its plane (ρ·t³/12 a unit of area), none
 * about its normal (a turn only the drilling stiffness holds). Held freedoms have none. Lumped rather than spread as
 * the corners' movements spread over the triangle (consistent): the flat triangles bend a little too freely, and the
 * lumped mass makes up for it, where the consistent one adds to it: a simply supported square plate's first six
 * frequencies within 0.44% of Navier's at 600 triangles and 0.18% at 2,000 (consistent: 2.2% and 1.0%).
 */
function wallMass(els: ShellEl[], elMass: number[], isFixed: Uint8Array, toMiddle: (ei: number, a: number) => V3): (x: Float64Array, y: Float64Array) => void {
  const ne = els.length;
  const at = new Int32Array(3 * ne);
  const off = new Float64Array(9 * ne);
  const nrm = new Float64Array(3 * ne);
  const m3 = new Float64Array(ne);
  const j3 = new Float64Array(ne);
  els.forEach((e, ei) => {
    for (let a = 0; a < 3; a++) {
      at[3 * ei + a] = 6 * e.n[a];
      off.set(toMiddle(ei, a), 9 * ei + 3 * a);
    }
    nrm.set(e.nrm, 3 * ei);
    m3[ei] = (elMass[ei] * 1e-3) / 3;
    j3[ei] = (m3[ei] * e.t * e.t) / 12;
  });
  let xf = new Float64Array(0);
  return (x, y) => {
    if (xf.length !== x.length) xf = new Float64Array(x.length);
    for (let g = 0; g < x.length; g++) xf[g] = isFixed[g] ? 0 : x[g];
    y.fill(0);
    for (let ei = 0; ei < ne; ei++) {
      const m = m3[ei],
        j = j3[ei],
        nx = nrm[3 * ei],
        ny = nrm[3 * ei + 1],
        nz = nrm[3 * ei + 2];
      for (let a = 0; a < 3; a++) {
        const v = at[3 * ei + a],
          o = 9 * ei + 3 * a;
        const ox = off[o],
          oy = off[o + 1],
          oz = off[o + 2];
        const tx = xf[v + 3],
          ty = xf[v + 4],
          tz = xf[v + 5];
        // the middle's movement (u + θ × o) times the mass there, and its turn about the corner (o × f)
        const fx = m * (xf[v] + ty * oz - tz * oy),
          fy = m * (xf[v + 1] + tz * ox - tx * oz),
          fz = m * (xf[v + 2] + tx * oy - ty * ox);
        const tn = tx * nx + ty * ny + tz * nz;
        y[v] += fx;
        y[v + 1] += fy;
        y[v + 2] += fz;
        y[v + 3] += oy * fz - oz * fy + j * (tx - tn * nx);
        y[v + 4] += oz * fx - ox * fz + j * (ty - tn * ny);
        y[v + 5] += ox * fy - oy * fx + j * (tz - tn * nz);
      }
    }
    for (let g = 0; g < y.length; g++) if (isFixed[g]) y[g] = 0;
  };
}

/**
 * The few largest μ of K⁻¹(−Kg) by subspace iteration (1/μ are the lowest buckling factors), with K-orthonormal
 * vectors kept apart by Gram–Schmidt and a Rayleigh–Ritz step on each round.
 */
function subspace(
  kgMul: (x: Float64Array, y: Float64Array) => void,
  solve: (x: Float64Array) => void,
  n: number,
  want: number,
  size: number,
  maxIt: number,
  tol: number,
  start: Float64Array[] = [],
): { mus: number[]; X: Float64Array[]; iterations: number; converged: boolean } {
  const q = Math.min(n, size);
  const dotv = (a: Float64Array, b: Float64Array) => {
    let t = 0;
    for (let j = 0; j < n; j++) t += a[j] * b[j];
    return t;
  };
  const seed = (i: number) => {
    const v = new Float64Array(n);
    for (let j = 0; j < n; j++) v[j] = Math.sin(1.3 * (j + 1) * (i + 1) + 0.4 * i) + 0.3 * Math.cos(0.7 * j * (i + 1) + i);
    return v;
  };
  let X: Float64Array[] = [...Array(q).keys()].map((i) => (i < start.length && start[i].some((x) => x !== 0) ? Float64Array.from(start[i]) : seed(i)));
  let seeds = q;
  const tmp = new Float64Array(n);
  let mus: number[] = [];
  let prev: number[] = [];
  let iterations = 0;
  let converged = false;
  for (; iterations < maxIt; iterations++) {
    const Q: Float64Array[] = [],
      KQ: Float64Array[] = [];
    for (const xv of X) {
      kgMul(xv, tmp);
      const ky = new Float64Array(n);
      for (let j = 0; j < n; j++) ky[j] = -tmp[j];
      const y = Float64Array.from(ky);
      solve(y);
      const n0 = dotv(y, ky);
      for (let pass = 0; pass < 2; pass++)
        for (let j = 0; j < Q.length; j++) {
          const c = dotv(KQ[j], y);
          for (let t = 0; t < n; t++) {
            y[t] -= c * Q[j][t];
            ky[t] -= c * KQ[j][t];
          }
        }
      const n2 = dotv(y, ky);
      if (!(n2 > 1e-12 * Math.abs(n0)) || !(n2 > 0)) continue;
      const sc = 1 / Math.sqrt(n2);
      for (let t = 0; t < n; t++) {
        y[t] *= sc;
        ky[t] *= sc;
      }
      Q.push(y);
      KQ.push(ky);
    }
    const qq = Q.length;
    if (!qq) break;
    const Ar = new Float64Array(qq * qq);
    for (let j = 0; j < qq; j++) {
      kgMul(Q[j], tmp);
      for (let i = 0; i <= j; i++) Ar[i * qq + j] = Ar[j * qq + i] = -dotv(Q[i], tmp);
    }
    const { val, V } = jacobi(Ar, qq);
    const ord = [...val.keys()].sort((a, b) => val[b] - val[a]);
    mus = ord.map((i) => val[i]);
    X = ord.map((ci) => {
      const v = new Float64Array(n);
      for (let a = 0; a < qq; a++) {
        const za = V[a * qq + ci];
        if (za === 0) continue;
        const y = Q[a];
        for (let t = 0; t < n; t++) v[t] += za * y[t];
      }
      let mx = 0;
      for (let t = 0; t < n; t++) mx = Math.max(mx, Math.abs(v[t]));
      if (mx > 0) for (let t = 0; t < n; t++) v[t] /= mx;
      return v;
    });
    while (X.length < q) X.push(seed(seeds++));
    const pos = mus.filter((m) => m > 0).slice(0, want);
    if (prev.length === pos.length && pos.every((m, i) => Math.abs(m - prev[i]) <= tol * Math.abs(m)) && (pos.length || iterations > 8)) {
      converged = true;
      iterations++;
      break;
    }
    prev = pos;
  }
  return { mus, X, iterations, converged };
}

/** eigenvalues and vectors (columns of V) of a small symmetric matrix, by Jacobi rotations */
function jacobi(A0: Float64Array, n: number): { val: number[]; V: Float64Array } {
  const A = Float64Array.from(A0);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i * n + j] ** 2;
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const th = (A[q * n + q] - A[p * n + p]) / (2 * apq);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1),
          s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k * n + p],
            akq = A[k * n + q];
          A[k * n + p] = c * akp - s * akq;
          A[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p * n + k],
            aqk = A[q * n + k];
          A[p * n + k] = c * apk - s * aqk;
          A[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k * n + p],
            vkq = V[k * n + q];
          V[k * n + p] = c * vkp - s * vkq;
          V[k * n + q] = s * vkp + c * vkq;
        }
      }
  }
  return { val: [...Array(n).keys()].map((i) => A[i * n + i]), V };
}
