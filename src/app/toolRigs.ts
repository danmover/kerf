// The handles a modelling tool puts on the model (ui/viewport/ToolLayer.tsx draws and drags them): which value of the
// tool's form each sets, where it sits for a value and which way it moves. Worked out from what the tool's command
// would do (app/toolTrial.ts) and where the view draws the parts, so each sits on the result shown: arrows on a box's
// sides and a cylinder's top and rim, a hole's mouth with a dot to slide it, a shell's rim and a fillet's or
// chamfer's edge (each stopping at the largest that builds, once the view has found it), a pattern's last copy, a
// mirror's plane, where a copy or a move goes, a ring round a turn's axis; and one on a section's plane. Also the
// shape a tool that works on a spot shows under the pointer before its first click.

import * as THREE from "three";
import { fmtNum } from "../lang/values";
import { xformMatrix, type OpenSpec, type PartOp, type ShapeRecipe, type V3 } from "../kernel/recipe";
import { AXIS_COLOR, SIZE_COLOR, basisOf } from "./handleMath";
import type { SlideFace } from "./holePlace";
import type { ToolForm, ToolId } from "./modelTool";
import type { SpotRef } from "./spot";
import type { ToolPart, ToolPlan } from "./toolTrial";

/** A handle a tool puts on the model, and the value of the tool's form it sets. */
export interface Rig {
  id: string;
  kind: "size" | "arrow" | "ball" | "ring";
  color: number;
  /**
   * size: the value is base + scale × the distance from at() along dir (the arrow sits at the value); arrow: the
   * value moves by the distance the pointer goes along dir; ring: by the angle it goes round dir (degrees); ball:
   * slides the tool's spot on the plane through at() square to dir
   */
  at: () => THREE.Vector3;
  dir: THREE.Vector3;
  base?: number;
  scale?: number;
  get: () => number;
  set: (v: number) => void;
  say: (v: number) => string;
  min?: number;
  /** the values it takes (screw sizes), in place of its steps */
  only?: (raw: number) => number;
  /** ball: the spot moved to a point in the world, there (exact) or on the face's grid */
  slide?: (p: THREE.Vector3, exact?: boolean) => void;
  /** ball: the face it slides on, measured from its edges (null: none found; it slides on the face's grid) */
  face?: () => SlideFace | null;
  /** + and − change this while the handle is held or under the pointer */
  more?: (by: number) => void;
  /** size: the largest value that builds, once it is found (null: none does); the arrow stops there */
  max?: () => number | null | undefined;
  /** what that largest value is called ("thickest wall") */
  maxWord?: string;
}

/** Where the view draws the parts, and where it is looked at from. */
export interface RigView {
  /** a part's world matrix as the view draws it (null: not shown) */
  matrixOf(id: string): THREE.Matrix4 | null;
  /** a part's box in its own frame */
  boxOf(id: string): THREE.Box3 | null;
  eye: THREE.Vector3;
  /** the screen's right, in the world */
  right: THREE.Vector3;
  /**
   * The edge of a part nearest a point in its own frame: the point on it, and the way across the face facing most
   * along `normal`, away from the edge (edgeFacts.edgeNearPoint on the part's mesh)
   */
  edgeNear?(id: string, local: THREE.Vector3, normal?: THREE.Vector3): { at: THREE.Vector3; across: THREE.Vector3 } | null;
  /** The flat face of a part a point lies on (its own frame), facing `normal`, as a spot slides on it (holePlace) */
  faceAround?(id: string, local: THREE.Vector3, normal: THREE.Vector3): SlideFace | null;
}

export interface RigInputs {
  tool: ToolId;
  plan: ToolPlan;
  spot: SpotRef | null;
  /** the parts the tool works on that the view shows (the spot's part, the selection, or the only part) */
  sources: string[];
  form: () => ToolForm;
  setForm: (patch: Partial<ToolForm>) => void;
  setSpot: (spot: SpotRef) => void;
  view: RigView;
  /** the largest value a handle's size builds at, as far as the view has found it (by the handle's id) */
  largest?: (id: string) => number | null | undefined;
}

/** The screw sizes a hole's diameter arrow steps through. */
export const SCREWS = ["M2", "M2.5", "M3", "M4", "M5", "M6", "M8", "M10"];
export const nominalOf = (size: string) => parseFloat(size.slice(1)) || 3;

const fmt = (v: number) => fmtNum(v, Math.abs(v) < 1 ? 2 : 1);
const v3 = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);
export const AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)] as const;
/** The axis a direction runs most along. */
const mostAlong = (d: THREE.Vector3 | readonly number[]) => {
  const c = (i: number) => Math.abs(Array.isArray(d) ? d[i] : (d as THREE.Vector3).getComponent(i));
  return [0, 1, 2].reduce((a, b) => (c(b) > c(a) ? b : a), 0);
};

/** A unit direction square to `n` that runs most across the screen (for an arrow lying on a face). */
function acrossScreen(n: THREE.Vector3, right: THREE.Vector3): THREE.Vector3 {
  const u = right.clone().addScaledVector(n, -right.dot(n));
  return u.lengthSq() > 1e-6 ? u.normalize() : basisOf(n).u;
}

/** +1 or −1: which way along `d` (world) from `p` faces the eye. */
const towardEye = (d: THREE.Vector3, p: THREE.Vector3, eye: THREE.Vector3): 1 | -1 => (eye.clone().sub(p).dot(d) >= 0 ? 1 : -1);

/** The first op from where the part as it is ends that is one of these shapes added or cut. */
function shapeOp(p: ToolPart, op: "add" | "cut", ts: readonly ShapeRecipe["t"][]): ShapeRecipe | null {
  for (const o of p.part.recipe.ops.slice(Math.max(0, p.at))) if (o.op === op && ts.includes(o.shape.t)) return o.shape;
  return null;
}

/** Where a rig's handle sits for a value. */
export function tipOf(r: Rig, value: number): THREE.Vector3 {
  const at = r.at();
  if (r.kind !== "size") return at;
  return at.addScaledVector(r.dir, (value - (r.base ?? 0)) / (r.scale ?? 1));
}

/** The world box round the parts the tool works on. */
function sourcesBox(inp: RigInputs): THREE.Box3 | null {
  const b = new THREE.Box3();
  for (const id of inp.sources) {
    const m = inp.view.matrixOf(id);
    const box = inp.view.boxOf(id);
    if (m && box) b.union(box.clone().applyMatrix4(m));
  }
  return b.isEmpty() ? null : b;
}

/** The handles of the open tool, on the result its plan shows. */
export function toolRigs(inp: RigInputs): Rig[] {
  const changed = inp.plan.parts.find((x) => x.change === "reshaped" || x.change === "added");
  switch (inp.tool) {
    case "hole":
      return changed?.change === "reshaped" ? holeRigs(inp, changed) : [];
    case "box":
    case "cylinder":
      return changed ? shapeRigs(inp, changed) : [];
    case "shell":
      return changed?.change === "reshaped" ? shellRigs(inp, changed) : [];
    case "fillet":
    case "chamfer":
      return changed?.change === "reshaped" ? roundRigs(inp, changed) : [];
    case "copy":
    case "move":
      return offsetRigs(inp);
    case "pattern":
      return patternRigs(inp);
    case "mirror":
      return mirrorRigs(inp);
    case "rotate":
      return turnRigs(inp);
    default:
      return [];
  }
}

/** A hole: its diameter across its mouth, its depth into the part, and a dot at its middle to slide it. */
function holeRigs(inp: RigInputs, p: ToolPart): Rig[] {
  const sh = shapeOp(p, "cut", ["hole"]);
  const M = inp.view.matrixOf(p.id);
  if (!sh || sh.t !== "hole" || !M) return [];
  const { form, setForm } = inp;
  const S = v3(sh.at).applyMatrix4(M);
  const into = v3(sh.dir).transformDirection(M);
  const across = acrossScreen(into, inp.view.right);
  // a screw size's hole is wider than the screw by its fit: the arrow keeps that share as it steps through sizes
  const f0 = form();
  const k = f0.size === "custom" ? 1 : sh.d / nominalOf(f0.size);
  const sized = () => form().size !== "custom";
  const nearest = (d: number) => SCREWS.reduce((a, b) => (Math.abs(nominalOf(b) * k - d) < Math.abs(nominalOf(a) * k - d) ? b : a));
  const toLocal = M.clone().invert();
  const out: Rig[] = [
    {
      id: "hole:d",
      kind: "size",
      color: SIZE_COLOR,
      at: () => S.clone(),
      dir: across,
      scale: 2,
      min: 0.5,
      get: () => (sized() ? nominalOf(form().size) * k : form().holeD),
      set: (v) => setForm(sized() ? { size: nearest(v) } : { holeD: v }),
      only: (raw) => (sized() ? nominalOf(nearest(raw)) * k : raw),
      say: (v) => (sized() ? `${nearest(v)} hole · ⌀${fmt(v)} mm` : `Hole ⌀${fmt(v)} mm`),
    },
    {
      id: "hole:at",
      kind: "ball",
      color: 0xf2f2f2,
      at: () => S.clone(),
      dir: into.clone().negate(),
      get: () => 0,
      set: () => undefined,
      say: () => "Slide the hole on its face",
      face: () => {
        const s = inp.spot;
        return s?.local && s.localNormal && inp.view.faceAround ? inp.view.faceAround(p.id, v3(s.local), v3(s.localNormal)) : null;
      },
      slide: (w, exact) => {
        const spot = inp.spot;
        if (!spot) return;
        const local = w.clone().applyMatrix4(toLocal);
        // where it was put, measured from the face's edges; else on the face's grid, as the hole command puts it
        // (half millimetres across the face)
        const n = spot.localNormal ?? [0, 0, 1];
        const ax = mostAlong(n);
        const at = local.toArray().map((x, i) => (exact ? Math.round(x * 1000) / 1000 : i === ax && Math.abs(n[ax]) > 0.99 ? x : Math.round(x * 2) / 2)) as V3;
        const point = v3(at).applyMatrix4(new THREE.Matrix4().fromArray(xformMatrix(p.part.xf))).toArray() as V3;
        inp.setSpot({ ...spot, local: at, point, exact: exact || undefined });
      },
    },
  ];
  if (!form().through)
    out.push({
      id: "hole:depth", kind: "size", color: SIZE_COLOR, at: () => S.clone(), dir: into, min: 0.5,
      get: () => form().depth, set: (v) => setForm({ depth: v }), say: (v) => `Depth ${fmt(v)} mm`,
    });
  return out;
}

/** A box or cylinder added: an arrow on each side it can grow from, the one on the face it stands on from there. */
function shapeRigs(inp: RigInputs, p: ToolPart): Rig[] {
  const { form, setForm, view } = inp;
  const reshaped = p.change === "reshaped";
  const sh = reshaped ? shapeOp(p, "add", ["box", "cyl"]) : p.part.recipe.base;
  const M = reshaped ? view.matrixOf(p.id) : new THREE.Matrix4().fromArray(xformMatrix(p.part.xf));
  if (!sh || !M) return [];
  if (sh.t === "cyl" && inp.tool === "cylinder") {
    const base = v3(sh.at).applyMatrix4(M);
    const up = v3(sh.dir).transformDirection(M);
    const across = acrossScreen(up, view.right);
    return [
      { id: "cyl:h", kind: "size", color: SIZE_COLOR, at: () => base.clone(), dir: up, min: 0.5, get: () => form().ch, set: (v) => setForm({ ch: v }), say: (v) => `H ${fmt(v)} mm` },
      {
        id: "cyl:d", kind: "size", color: SIZE_COLOR, at: () => base.clone().addScaledVector(up, form().ch / 2), dir: across, scale: 2, min: 0.5,
        get: () => form().cd, set: (v) => setForm({ cd: v }), say: (v) => `⌀ ${fmt(v)} mm`,
      },
    ];
  }
  if (sh.t !== "box" || inp.tool !== "box") return [];
  // the side it stands on: the face clicked (its normal in the frame the box is written in), else its bottom
  const n: V3 | undefined = reshaped ? inp.spot?.localNormal : inp.spot?.normal;
  let i = 2;
  let sign: 1 | -1 = 1;
  if (n) {
    const j = mostAlong(n);
    if (Math.abs(n[j]) > 0.92) {
      i = j;
      sign = n[j] > 0 ? 1 : -1;
    }
  }
  const keys = ["w", "d", "h"] as const;
  const words = ["W", "D", "H"];
  const size0 = [sh.w, sh.d, sh.h];
  const c0 = v3(sh.at).add(new THREE.Vector3(0, 0, sh.h / 2));
  // the middle of the face it stands on, which stays where it is as the box grows
  const F = c0.clone().setComponent(i, c0.getComponent(i) - (sign * size0[i]) / 2);
  const center = () => F.clone().setComponent(i, F.getComponent(i) + (sign * form()[keys[i]]) / 2);
  const out: Rig[] = [];
  for (let j = 0; j < 3; j++) {
    const key = keys[j];
    const dirW = AXES[j].clone().multiplyScalar(j === i ? sign : 1).transformDirection(M);
    if (j !== i && towardEye(dirW, center().applyMatrix4(M), view.eye) < 0) dirW.negate();
    out.push({
      id: `box:${key}`,
      kind: "size",
      color: SIZE_COLOR,
      at: () => (j === i ? F.clone() : center()).applyMatrix4(M),
      dir: dirW,
      scale: j === i ? 1 : 2,
      min: 0.5,
      get: () => form()[key],
      set: (v) => setForm({ [key]: v } as Partial<ToolForm>),
      say: (v) => `${words[j]} ${fmt(v)} mm`,
    });
  }
  return out;
}

/** A shell: its wall, at the rim of the opening on the side that faces the eye. */
function shellRigs(inp: RigInputs, p: ToolPart): Rig[] {
  const { form, setForm, view } = inp;
  const M = view.matrixOf(p.id);
  const b = view.boxOf(p.id);
  const op = p.part.recipe.ops.slice(Math.max(0, p.at)).find((x): x is Extract<PartOp, { op: "shell" }> => x.op === "shell");
  if (!M || !b || !op) return [];
  // the side it is open on: a direction, or an opening picked on a face (at the spot)
  const o = op.open;
  const open = typeof o[0] === "number" ? (o as V3) : ((o as OpenSpec[]).find((x): x is { dir: V3 } => "dir" in x)?.dir ?? null);
  let A: THREE.Vector3;
  let D: THREE.Vector3;
  if (open) {
    const k = mostAlong(open);
    const mid = b.getCenter(new THREE.Vector3());
    const rim = open[k] > 0 ? b.max.getComponent(k) : b.min.getComponent(k);
    // the wall that faces the eye most, of the four round the opening
    let best: { c: number; s: number; score: number } | null = null;
    for (const c of [0, 1, 2])
      for (const s of [1, -1]) {
        if (c === k) continue;
        const p0 = mid.clone().setComponent(c, s > 0 ? b.max.getComponent(c) : b.min.getComponent(c)).setComponent(k, rim);
        const w = AXES[c].clone().multiplyScalar(s).transformDirection(M);
        const score = w.dot(view.eye.clone().sub(p0.applyMatrix4(M)).normalize());
        if (!best || score > best.score) best = { c, s, score };
      }
    const { c, s } = best!;
    A = mid.clone().setComponent(c, s > 0 ? b.max.getComponent(c) : b.min.getComponent(c)).setComponent(k, rim);
    D = AXES[c].clone().multiplyScalar(-s);
  } else if (inp.spot?.local && inp.spot.localNormal) {
    A = v3(inp.spot.local);
    D = v3(inp.spot.localNormal).negate();
  } else {
    A = b.getCenter(new THREE.Vector3()).setZ(b.max.z);
    D = new THREE.Vector3(0, 0, -1);
  }
  const Aw = A.applyMatrix4(M);
  const Dw = D.transformDirection(M);
  const max = inp.largest && (() => inp.largest!("shell:t"));
  return [{
    id: "shell:t", kind: "size", color: SIZE_COLOR, at: () => Aw.clone(), dir: Dw, min: 0.2,
    get: () => form().t, set: (v) => setForm({ t: v }), say: (v) => `Wall ${fmt(v)} mm`, max, maxWord: "thickest wall",
  }];
}

/**
 * A fillet or chamfer of one size: its size, from the edge nearest the spot clicked across the face clicked, the
 * arrow ending where the round begins on that face. None for a radius that changes along the edge, or a face rounded
 * over.
 */
function roundRigs(inp: RigInputs, p: ToolPart): Rig[] {
  const { form, setForm, view, spot, tool } = inp;
  if (tool === "fillet" && form().roundKind !== "even") return [];
  const M = view.matrixOf(p.id);
  const e = spot?.local && view.edgeNear ? view.edgeNear(p.id, v3(spot.local), spot.localNormal ? v3(spot.localNormal) : undefined) : null;
  if (!M || !e) return [];
  const Aw = e.at.clone().applyMatrix4(M);
  const Dw = e.across.clone().transformDirection(M);
  const word = tool === "fillet" ? "R" : "Chamfer";
  const max = inp.largest && (() => inp.largest!("round:r"));
  return [{
    id: "round:r", kind: "size", color: SIZE_COLOR, at: () => Aw.clone(), dir: Dw, min: 0.05,
    get: () => form().r, set: (v) => setForm({ r: v }), say: (v) => `${word} ${fmt(v)} mm`,
    max, maxWord: tool === "fillet" ? "largest radius" : "largest chamfer",
  }];
}

/** A copy or a move: arrows along X, Y and Z at where it goes. */
function offsetRigs(inp: RigInputs): Rig[] {
  const { form, setForm, view, tool } = inp;
  const c0 = sourcesBox(inp)?.getCenter(new THREE.Vector3());
  if (!c0) return [];
  // where a copy goes when no offset is given: from the plan (beside the original)
  const placed = inp.plan.parts.find((x) => x.change === (tool === "copy" ? "added" : "moved"));
  let beside = new THREE.Vector3();
  const box = inp.sources[0] ? view.boxOf(inp.sources[0]) : null;
  if (placed && box) beside = box.getCenter(new THREE.Vector3()).applyMatrix4(new THREE.Matrix4().fromArray(xformMatrix(placed.part.xf))).sub(c0);
  const off = () => {
    const f = form();
    return f.dx || f.dy || f.dz ? new THREE.Vector3(f.dx, f.dy, f.dz) : beside.clone();
  };
  return [0, 1, 2].map((j) => ({
    id: `${tool}:${"xyz"[j]}`,
    kind: "arrow" as const,
    color: AXIS_COLOR[j],
    at: () => c0.clone().add(off()),
    dir: AXES[j].clone(),
    get: () => off().getComponent(j),
    set: (v: number) => {
      const o = off().setComponent(j, v);
      setForm({ dx: o.x, dy: o.y, dz: o.z });
    },
    say: (v: number) => `${tool === "copy" ? "Copy" : "Move"} ${"XYZ"[j]} ${v >= 0 ? "+" : "−"}${fmt(Math.abs(v))} mm`,
  }));
}

/** A pattern: its spacing at the last copy (+ and − for more or fewer copies), or its angle on a ring. */
function patternRigs(inp: RigInputs): Rig[] {
  const { form, setForm } = inp;
  const c0 = sourcesBox(inp)?.getCenter(new THREE.Vector3());
  if (!c0) return [];
  const f0 = form();
  const count = () => Math.round(form().count);
  const more = (by: number) => setForm({ count: Math.max(2, Math.min(50, count() + by)) });
  if (f0.patKind === "line") {
    const sign = f0.gap < 0 ? -1 : 1;
    return [
      {
        id: "pattern:gap",
        kind: "size",
        color: SIZE_COLOR,
        at: () => c0.clone(),
        dir: AXES[f0.patAxis].clone().multiplyScalar(sign),
        // the arrow sits at the last copy: the spacing is its distance over the number of gaps
        scale: 1 / Math.max(1, count() - 1),
        min: 0.5,
        get: () => Math.abs(form().gap),
        set: (v) => setForm({ gap: sign * v }),
        say: (v) => `${count()} in a row, ${fmt(v)} mm apart · + − for more or fewer`,
        more,
      },
    ];
  }
  const center = new THREE.Vector3(f0.cx, f0.cy, f0.cz);
  return [
    {
      id: "pattern:spread",
      kind: "ring",
      color: AXIS_COLOR[f0.patAxis],
      at: () => center.clone(),
      dir: AXES[f0.patAxis].clone(),
      get: () => form().spread,
      set: (v) => setForm({ spread: Math.max(-360, Math.min(360, v)) }),
      say: (v) => `${count()} round ${"XYZ"[f0.patAxis]}, over ${fmt(v)}° · + − for more or fewer`,
      more,
    },
  ];
}

/** A mirror: an arrow on the plane it is made across, which moves the plane. */
function mirrorRigs(inp: RigInputs): Rig[] {
  const { form, setForm } = inp;
  const c0 = sourcesBox(inp)?.getCenter(new THREE.Vector3());
  if (!c0) return [];
  const ax = form().mAxis;
  const origin = c0.clone().setComponent(ax, 0);
  return [
    {
      id: "mirror:at",
      kind: "size",
      color: AXIS_COLOR[ax],
      at: () => origin.clone(),
      dir: AXES[ax].clone(),
      get: () => form().mAt,
      set: (v) => setForm({ mAt: v }),
      say: (v) => `Mirror across ${["YZ", "XZ", "XY"][ax]} at ${"XYZ"[ax]} = ${fmt(v)} mm`,
    },
  ];
}

/** The plane a mirror is made across, while the mirror tool is open: its middle and size, square to its axis. */
export function mirrorPlane(inp: Pick<RigInputs, "sources" | "view">, axis: 0 | 1 | 2, at: number): { matrix: THREE.Matrix4; w: number; h: number } | null {
  const b = sourcesBox(inp as RigInputs);
  if (!b) return null;
  const size = b.getSize(new THREE.Vector3()).multiplyScalar(1.3);
  const c = b.getCenter(new THREE.Vector3()).setComponent(axis, at);
  const [u, v] = [0, 1, 2].filter((k) => k !== axis);
  // the plane's own x and y along the two other axes
  return { matrix: new THREE.Matrix4().makeBasis(AXES[u], AXES[v], AXES[axis]).setPosition(c), w: Math.max(size.getComponent(u), 10), h: Math.max(size.getComponent(v), 10) };
}

/** A turn: a ring round the axis it turns about. */
function turnRigs(inp: RigInputs): Rig[] {
  const { form, setForm } = inp;
  const c0 = sourcesBox(inp)?.getCenter(new THREE.Vector3());
  if (!c0) return [];
  const ax = form().axis;
  return [{
    id: "rotate:angle", kind: "ring", color: AXIS_COLOR[ax], at: () => c0.clone(), dir: AXES[ax].clone(),
    get: () => form().angle, set: (v) => setForm({ angle: v }), say: (v) => `Turn ${fmt(v)}° about ${"XYZ"[ax]}`,
  }];
}

/** Where a section's plane is drawn (it slides to where it is set), and how its place along its axis is told. */
export interface SectionGrip {
  /** the middle of the plane as drawn */
  at: THREE.Vector3;
  axis: 0 | 1 | 2;
  /** the place (mm along the axis) for a section's 0..1, and back */
  xOf: (t: number) => number;
  tOf: (x: number) => number;
}

/** The arrow on a section's plane that slides it along its axis. */
export function sectionRig(grip: () => SectionGrip | null, t: () => number, setT: (t: number) => void): Rig | null {
  const g = grip();
  if (!g) return null;
  const ax = g.axis;
  return {
    id: "section:at",
    kind: "arrow",
    color: AXIS_COLOR[ax],
    at: () => grip()?.at ?? g.at.clone(),
    dir: AXES[ax].clone(),
    get: () => g.xOf(t()),
    set: (x) => setT(Math.max(0, Math.min(1, g.tOf(x)))),
    say: (x) => `Section at ${"XYZ"[ax]} = ${fmt(x)} mm`,
  };
}

/** The shape a tool that works on a spot would make there, shown before its first click. */
export interface Ghost {
  shape: "box" | "cyl";
  /** box: w, d, h; cylinder: its diameter, its length, its diameter (made along its own y) */
  size: V3;
  /** a hole through: its ends open */
  open?: boolean;
  matrix: THREE.Matrix4;
}

/**
 * How far a hole right through goes from `p` along `dir` before it comes out of the part's box (all in one frame),
 * and a little past, so it reads as through.
 */
function throughOf(p: THREE.Vector3, dir: THREE.Vector3, box: THREE.Box3 | null): number {
  if (!box || box.isEmpty()) return 50;
  let t = Infinity;
  for (let i = 0; i < 3; i++) {
    const v = dir.getComponent(i);
    if (Math.abs(v) < 1e-9) continue;
    t = Math.min(t, ((v > 0 ? box.max : box.min).getComponent(i) - p.getComponent(i)) / v);
  }
  return Number.isFinite(t) && t > 0 ? t + Math.max(1, t * 0.08) : box.getSize(new THREE.Vector3()).length();
}

/**
 * The hole, box or cylinder a tool would make at a point on a face (`local`, `normal`: in the part's frame, `M`:
 * where the part is drawn), before its first click; `box`: the part's world box, for a hole's length through it.
 */
export function ghostOf(tool: ToolId, f: ToolForm, local: THREE.Vector3, normal: THREE.Vector3, M: THREE.Matrix4, box: THREE.Box3 | null): Ghost | null {
  if (tool === "box") {
    // as the box is written: along the part's own axes, standing on the face
    const size: V3 = [f.w, f.d, f.h];
    const i = mostAlong(normal);
    const out = AXES[i].clone().multiplyScalar(Math.sign(normal.getComponent(i)) || 1);
    const c = local.clone().addScaledVector(out, size[i] / 2).applyMatrix4(M);
    const rot = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(M));
    return { shape: "box", size, matrix: new THREE.Matrix4().compose(c, rot, new THREE.Vector3(1, 1, 1)) };
  }
  if (tool !== "hole" && tool !== "cylinder") return null;
  const P = local.clone().applyMatrix4(M);
  const n = normal.clone().transformDirection(M);
  const hole = tool === "hole";
  const d = hole ? (f.size === "custom" ? f.holeD : nominalOf(f.size) * 1.1) : f.cd;
  const dir = hole ? n.clone().negate() : n;
  const len = hole ? (f.through ? throughOf(P, dir, box) : f.depth) : f.ch;
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  return { shape: "cyl", size: [d, len, d], open: hole && f.through, matrix: new THREE.Matrix4().compose(P.addScaledVector(dir, len / 2), q, new THREE.Vector3(1, 1, 1)) };
}
