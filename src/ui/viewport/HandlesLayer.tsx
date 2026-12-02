// Drag handles in the 3D view, as real 3D objects drawn over the model (handleOverlay.ts). With parts selected, a
// gizmo sits in their middle: arrows slide them along X, Y or Z, squares slide them on a plane, rings turn them, and
// the ball in the middle is the pivot, to drag onto a hole's rim or an edge to turn about it. With one part, arrows
// also sit on the sizes of its body (a box's sides and top, a cylinder's side and end, an extrusion's far face) with
// their values: drag one to pull the face, or click its value to type a new one. A size given by a parameter moves
// the parameter.
//
// Moving and turning show the parts where they go without building the model again (the view poses them), so a drag
// runs at the screen's rate; letting go writes one undoable edit and the model is built once. While dragging, a faint
// copy stays where the parts were, the drag snaps to steps that suit the zoom (or the step set: Settings, or [ and ]
// while dragging) and catches on the faces, middles and hole rims of the parts round them (Shift: finer steps; Ctrl:
// none), digits typed set the value exactly (Tab goes on to the next axis, Enter finishes), Esc puts everything back,
// and parts that would run into others show it in red.
// Clicking an arrow or a ring without dragging asks for the value. H turns the handles off and on.

import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { create } from "zustand";
import { evaluateOnly, useDesign } from "../../core/engine";
import type { EvalPart, Model } from "../../core/model";
import { draggedValue, sizeHandles, type SizeHandle } from "../../core/handles";
import { applyQuick, type QuickCommand, type Vec3 } from "../../core/quickCommands";
import { dragHow } from "../../core/mateDrag";
import type { V3 } from "../../kernel/recipe";
import { commitSoon, commitSource, endPreview, flushSoon, previewSource, realSource } from "../../app/project";
import { revealSpan, useView } from "../../app/view";
import { toast, useUi } from "../../app/ui";
import { isCommand } from "../../app/shortcuts";
import { usePicks } from "../../app/picks";
import { fmtNum } from "../../lang/values";
import { AXIS_COLOR, LAYOUT, PIVOT_COLOR, SIZE_COLOR, axisParam, basisOf, evalTyped, planePoint, ringAngle, snapAngle, snapModeOf, snapValue, turnCommand, typedKey, wrapAngle, type Catch, type SnapMode } from "../../app/handleMath";
import { useModelTool } from "../../app/modelTool";
import { useSketch } from "../sketch/session";
import { useMarkup } from "../Markup";
import { meshData, partMeshes, snapAt, useMeasure } from "./MeasureTool";
import { isTyping, type PickHost } from "./PickLayer";
import { HandleOverlay, type Anchor, type HandleSpec } from "./handleOverlay";
import { catchesAlong, gapFinder, nearestParts, type DragPart, type Gap } from "./dragSnaps";
import { ClashWatch } from "./dragClash";
import { useDragPose } from "./DragLayer";
import type { SceneOverlay } from "./scene";
import { borderSize, cssSize } from "./cssSize";
import { startStep, stepWords, steppedBy, turnStepNow, turnSteppedBy } from "./stepKeys";

/** What the handles need of the 3D view. */
export interface HandleScene {
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  addOverlay(o: SceneOverlay): void;
  removeOverlay(o: SceneOverlay): void;
  invalidate(): void;
  setPose(offsets: Map<string, [number, number, number] | THREE.Matrix4> | null, dragged?: boolean): void;
}

/** A point to turn about other than the selection's middle: a hole's rim, an edge, a corner, with its axis. */
interface Pivot {
  at: V3;
  dir?: V3;
  what: string;
  /** the selection it was set for */
  key: string;
}

/** Whether the handles show, what the selection turns about, and whether a handle is being dragged (the bar beside
 * the selection steps aside meanwhile). */
export const useHandles = create<{ on: boolean; pivot: Pivot | null; dragging: boolean }>(() => ({ on: true, pivot: null, dragging: false }));
/**
 * What a drag says as it goes (its value, what it caught, the steps), shown by the handle: a store of its own (one for
 * each view's handles), so a move of a drag draws that one pill again, not the whole layer of handles.
 */
const saidStore = () => create<{ text: string | null }>(() => ({ text: null }));
type SaidStore = ReturnType<typeof saidStore>;
export const toggleHandles = (on = !useHandles.getState().on) => useHandles.setState({ on });

const AXES = ["X", "Y", "Z"] as const;
const AXIS_V = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
const PREVIEW = "handle";
const mm = (v: number) => `${fmtNum(v, 2)} mm`;
const signed = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${fmtNum(Math.abs(v), d)}`;
const v3 = (v: THREE.Vector3): Vec3 => [Math.round(v.x * 1000) / 1000, Math.round(v.y * 1000) / 1000, Math.round(v.z * 1000) / 1000];
/** a pill at its handle's tip on the page, or hidden where that is off the view */
const placePill = (el: HTMLDivElement, p: Anchor | undefined) => {
  if (!p || !p.on) {
    el.style.visibility = "hidden";
    return;
  }
  el.style.visibility = "visible";
  el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, -50%)`;
};
/**
 * How much of a frame the live clash test may take: what is left of CLASH_FRAME_SHARE of a frame from its start once
 * the pointer's move and the view's drawing are done (they go first), up to CLASH_MAX_MS; a frame with less than
 * CLASH_MIN_MS left has none of it, unless CLASH_WAIT_FRAMES have gone by so. A frame is the screen's (the shortest
 * gap between frames seen; 120 a second until one is seen): on dan's 240 Hz screen, a frame between a drag's moves
 * keeps to one refresh with the test's slice in it. A slice of 1.5 ms in every frame, whatever the frame held, put a
 * moved part's frames over 8.3 ms on the robot dog on dan's PC (one in twenty, round s44): it now waits for the
 * frames with room in them, which between a drag's moves is most of them. With 0.72 of a frame the page's script
 * still took 6 ms of a slow move frame there, against 2.3 in a turn (round s49), and the browser's own work for the
 * frame comes after it: half a frame leaves that room. `localStorage kerf.debug.clashShare` sets another share, to
 * time drags with it (0: no live clash test).
 */
const CLASH_FRAME_SHARE = 0.5;
const CLASH_MIN_MS = 0.5;
const CLASH_MAX_MS = 3;
const CLASH_WAIT_FRAMES = 3;
const FRAME_120_MS = 1000 / 120;
let clashShareSet: number | null = null;
/** CLASH_FRAME_SHARE, or what `kerf.debug.clashShare` says (read once) */
const clashShare = (): number => {
  if (clashShareSet === null) {
    let v = NaN;
    try {
      const s = typeof localStorage !== "undefined" ? localStorage.getItem("kerf.debug.clashShare") : null;
      if (s !== null && s.trim() !== "") v = Number(s);
    } catch {
      // no storage here: as shipped
    }
    clashShareSet = Number.isFinite(v) && v >= 0 && v <= 1 ? v : CLASH_FRAME_SHARE;
  }
  return clashShareSet;
};

/** A part the gizmo moves, with its mesh in the view. */
interface Target {
  part: EvalPart;
  mesh: THREE.Mesh;
}

interface Common {
  id: string;
  x0: number;
  y0: number;
  moved: boolean;
  typed: string;
  /** the pointer's last place, to start again from on Tab */
  x: number;
  y: number;
}
interface AxisDrag extends Common {
  kind: "axis";
  axis: number;
  D: THREE.Vector3;
  A: THREE.Vector3;
  s0: number;
  step: number;
  /** the other axes' values, set before Tab moved on from them */
  fixed: [number, number, number];
  value: number;
  /** what the drag catches on along X, Y or Z (found when first wanted) */
  catches: (axis: number) => Catch[];
  caught: Catch | null;
  /** the gap along X, Y or Z to the nearest part in line, with the parts moved by an offset */
  gap: (axis: number, by: THREE.Vector3) => Gap | null;
}
interface PlaneDrag extends Common {
  kind: "plane";
  axes: [number, number];
  n: THREE.Vector3;
  A: THREE.Vector3;
  p0: THREE.Vector3;
  step: number;
  /** which of the two the typed digits set (Tab swaps) */
  which: 0 | 1;
  vals: [number, number];
  catches: (axis: number) => Catch[];
  caught: Catch | null;
}
interface TurnDrag extends Common {
  kind: "turn";
  /** 0, 1, 2 for X, Y, Z; -1 for the pivot's own axis */
  axis: number;
  W: THREE.Vector3;
  P: THREE.Vector3;
  u: THREE.Vector3;
  v: THREE.Vector3;
  /** where on the ring the pointer was, and the turn so far (counted on round, past half a turn) */
  prev: number | null;
  total: number;
  /** pixels the pointer moves along the ring per radian, seen edge on */
  tangent: { x: number; y: number; per: number };
  deg: number;
  /** turns about the axes Tab moved on from */
  done: { axis: number; W: THREE.Vector3; deg: number }[];
}
interface PivotDrag extends Common {
  kind: "pivot";
  to: Pivot | null;
  at: THREE.Vector3;
}
interface SizeDrag extends Common {
  kind: "size";
  key: string;
  base: string;
  handle: SizeHandle;
  write: (src: string, v: number) => string;
  A: THREE.Vector3;
  D: THREE.Vector3;
  s0: number;
  step: number;
  last: number;
}
type Drag = AxisDrag | PlaneDrag | TurnDrag | PivotDrag | SizeDrag;

/** What a move or turn drag works on: the parts, where it began, and its live clash test. */
interface Moving {
  targets: Target[];
  /** their meshes */
  moved: Set<THREE.Mesh>;
  base: string;
  model: Model;
  clash: ClashWatch;
  /** the motion they were last shown with */
  shown?: THREE.Matrix4;
}

/** A size handle's arrow in the world: on whichever side faces the viewer when it grows both ways. */
function worldArrow(mesh: THREE.Mesh, hd: SizeHandle, eye: THREE.Vector3) {
  const A = new THREE.Vector3(...hd.at).applyMatrix4(mesh.matrixWorld);
  const D = new THREE.Vector3(...hd.dir).transformDirection(mesh.matrixWorld);
  if (hd.back && D.dot(eye.clone().sub(A)) < 0) {
    const B = new THREE.Vector3(...hd.back).applyMatrix4(mesh.matrixWorld);
    if (D.dot(eye.clone().sub(B)) < 0) return { A: B, D: D.negate() };
  }
  return { A, D };
}

/** The middle of the meshes' boxes, in the world (where they are drawn now). */
function middleOf(meshes: readonly THREE.Mesh[]): THREE.Vector3 {
  const box = new THREE.Box3();
  for (const m of meshes) {
    const g = m.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    m.updateWorldMatrix(true, false);
    box.union(g.boundingBox!.clone().applyMatrix4(m.matrixWorld));
  }
  return box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
}

/**
 * A pivot from what is under the pointer: a round edge's centre and axis, a straight edge's middle and way, a corner.
 */
function pivotUnder(h: PickHost, x: number, y: number, key: string): { pivot: Pivot; at: THREE.Vector3 } | null {
  const s = snapAt(h, x, y);
  if (!s) return null;
  const mesh = partMeshes(h.scene).get(s.partId);
  const part = useDesign.getState().model?.parts.find((p) => p.id === s.partId);
  if (!mesh || !part) return null;
  mesh.updateWorldMatrix(true, false);
  const W = (v: THREE.Vector3) => v.clone().applyMatrix4(mesh.matrixWorld);
  const dirW = (v: THREE.Vector3) => v.clone().transformDirection(mesh.matrixWorld);
  if (s.kind === "edge" && s.range) {
    const E = s.data.edges;
    const pts: THREE.Vector3[] = [];
    for (let k = s.range[0]; k < s.range[0] + s.range[1]; k++) pts.push(new THREE.Vector3().fromArray(E, k * 3));
    if (pts.length >= 2) {
      const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length);
      const rs = pts.map((p) => p.distanceTo(c));
      const r = rs.reduce((a, b) => a + b, 0) / rs.length;
      const q = Math.floor(pts.length / 4);
      const n = pts[0].clone().sub(c).cross(pts[q].clone().sub(c));
      const round = pts.length >= 12 && r > 1e-3 && rs.every((x) => Math.abs(x - r) < r * 0.03 + 1e-3) && n.lengthSq() > 1e-12;
      if (round) {
        const at = W(c);
        const d = dirW(n.normalize());
        return { pivot: { at: [at.x, at.y, at.z], dir: [d.x, d.y, d.z], what: `the Ø${fmtNum(r * 2, 1)} rim of ${part.label}`, key }, at };
      }
      const a = pts[0];
      const b = pts[pts.length - 1];
      if (a.distanceTo(b) > 1e-3) {
        const at = W(a.clone().add(b).multiplyScalar(0.5));
        const d = dirW(b.clone().sub(a).normalize());
        return { pivot: { at: [at.x, at.y, at.z], dir: [d.x, d.y, d.z], what: `an edge of ${part.label}`, key }, at };
      }
    }
  }
  const at = W(s.local);
  return { pivot: { at: [at.x, at.y, at.z], what: s.kind === "vertex" ? `a corner of ${part.label}` : `a point on ${part.label}`, key }, at };
}

export function HandlesLayer({ host, scene }: { host: () => PickHost | null; scene: HandleScene }) {
  const on = useHandles((s) => s.on);
  const pivot = useHandles((s) => s.pivot);
  const selected = useView((s) => s.selected);
  const playing = useView((s) => s.playing);
  const explode = useView((s) => s.explode);
  const model = useDesign((s) => s.model);
  const source = useDesign((s) => s.source);
  const meshVersion = useDesign((s) => s.meshVersion);
  const filter = usePicks((s) => s.filter);
  const picking = usePicks((s) => s.picks.length > 0);
  const measureOn = useMeasure((s) => s.on);
  const sketching = useSketch((s) => !!s.active || s.picking);
  // a modelling tool open has handles of its own (ToolLayer)
  const toolOpen = useModelTool((s) => !!s.tool);
  const markup = useMarkup((s) => s.on);
  const [pills, setPills] = useState<{ id: string; text: string; cls: string; tip?: string }[]>([]);
  const [said] = useState(saidStore);
  const live = said((s) => s.text !== null);
  const [edit, setEdit] = useState<{ id: string; text: string; x: number; y: number; label: string } | null>(null);
  const overlay = useRef<HandleOverlay | null>(null);
  const pillEls = useRef(new Map<string, HTMLDivElement>());
  const anchors = useRef(new Map<string, Anchor>());
  const drag = useRef<Drag | null>(null);
  const moving = useRef<Moving | null>(null);
  const timer = useRef(0);
  const pending = useRef<string | null>(null);
  const clashRaf = useRef(0);
  /** where the ball is while it is dragged (null: where the pivot is) */
  const ballAt = useRef<THREE.Vector3 | null>(null);

  // the overlay lives as long as the view: made once, its handles set as the selection changes
  useEffect(() => {
    const o = new HandleOverlay({ camera: scene.camera, canvas: scene.renderer.domElement, invalidate: () => scene.invalidate() });
    o.onAnchors = (a) => {
      anchors.current = a;
      for (const [id, el] of pillEls.current) placePill(el, a.get(id));
    };
    o.onHover = (id) => {
      const c = scene.renderer.domElement;
      c.style.cursor = id ? (id === "pivot" ? "move" : "grab") : "";
    };
    o.set([]);
    scene.addOverlay(o);
    overlay.current = o;
    // (for the checks that drive the app, as the view's own controller is)
    if (import.meta.env.DEV) Object.assign(window as unknown as Record<string, unknown>, { __kerfHandles: o, __kerfHandleState: useHandles });
    return () => {
      scene.removeOverlay(o);
      o.dispose();
      overlay.current = null;
      scene.renderer.domElement.style.cursor = "";
    };
  }, [scene]);

  const parts = useMemo(() => (model ? selected.map((id) => model.parts.find((p) => p.id === id)).filter((p): p is EvalPart => !!p) : []), [model, selected]);
  const shown = !!(on && model && parts.length && filter === "part" && !picking && !measureOn && !sketching && !toolOpen && !markup && !playing && explode === 0);
  const selKey = selected.join("|");

  // the parts the gizmo moves: free to move (not locked, not on mates or a mechanism, which drag their own way)
  const movable = useMemo(() => {
    if (!shown || !model) return { ok: [] as EvalPart[], why: "" };
    const ok: EvalPart[] = [];
    let why = "";
    for (const p of parts) {
      if (p.locked) why ||= `${p.label} is locked`;
      else if (p.hidden) continue;
      else if (dragHow(model, p).kind !== "none") why ||= `${p.label} moves on its mates: drag it on the model`;
      else ok.push(p);
    }
    return { ok, why: ok.length ? "" : why };
  }, [shown, model, parts]);

  // whether the text of the design lets them move and turn (one worked out from other values can't)
  const can = useMemo(() => {
    if (!movable.ok.length || !model) return { move: null as string | null, turn: null as string | null };
    let move: string | null = null;
    let turn: string | null = null;
    for (const p of movable.ok) {
      const m = applyQuick({ k: "move", by: [1, 0, 0], target: p.name }, { src: source, model, target: p.name });
      if (!m.ok) move ??= m.why;
      const t = applyQuick({ k: "rotate", angle: 15, axis: 2, pivot: [0, 0, 0], target: p.name }, { src: source, model, target: p.name });
      if (!t.ok) turn ??= t.why;
    }
    return { move, turn };
  }, [movable, model, source]);

  const sizeList = useMemo(() => {
    const p = parts.length === 1 ? parts[0] : undefined;
    return shown && p && p.kind === "part" && !p.locked && model ? sizeHandles(source, model, p) : [];
  }, [shown, parts, model, source]);

  // the pivot belongs to the selection it was set for
  useEffect(() => {
    const p = useHandles.getState().pivot;
    if (p && p.key !== selKey) useHandles.setState({ pivot: null });
  }, [selKey]);

  // H turns the handles off and on
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || !isCommand(e, "handles")) return;
      const ui = useUi.getState();
      const sk = useSketch.getState();
      if (ui.settingsOpen || ui.shortcutsOpen || ui.findOpen || ui.confirm || sk.active || sk.picking || useMarkup.getState().on || document.querySelector(".drawing-shell")) return;
      toggleHandles();
      toast({ kind: "info", title: useHandles.getState().on ? "Handles on: select a part to move, turn or pull its sizes" : "Handles off (H brings them back)" }, 2200);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // the handles for what is selected
  useEffect(() => {
    const o = overlay.current;
    const h = host();
    if (!o) return;
    if (!shown || !h) {
      o.set([]);
      setPills([]);
      return;
    }
    const byId = partMeshes(h.scene);
    const targets: Target[] = movable.ok.map((p) => ({ part: p, mesh: byId.get(p.id)! })).filter((t) => !!t.mesh);
    const meshes = targets.map((t) => t.mesh);
    const eye = () => new THREE.Vector3().setFromMatrixPosition(scene.camera.matrixWorld);
    const piv = pivot && pivot.key === selKey ? pivot : null;
    const centre = () => (piv ? new THREE.Vector3(...piv.at) : meshes.length ? middleOf(meshes) : null);
    const specs: HandleSpec[] = [];
    const nextPills: { id: string; text: string; cls: string; tip?: string }[] = [];
    if (targets.length) {
      const place = () => {
        const c = centre();
        return c ? { at: c } : null;
      };
      for (let i = 0; i < 3; i++) {
        specs.push({ id: `move:${i}`, kind: "arrow", at: new THREE.Vector3(), dir: AXIS_V[i].clone(), color: AXIS_COLOR[i], off: !!can.move, place });
        const [a, b] = [(i + 1) % 3, (i + 2) % 3];
        specs.push({ id: `slide:${i}`, kind: "plane", at: new THREE.Vector3(), dir: AXIS_V[i].clone(), u: AXIS_V[a].clone(), v: AXIS_V[b].clone(), color: AXIS_COLOR[i], off: !!can.move, place });
        specs.push({ id: `turn:${i}`, kind: "ring", at: new THREE.Vector3(), dir: AXIS_V[i].clone(), color: AXIS_COLOR[i], off: !!can.turn, place });
      }
      // a ring of its own about the pivot's way, unless that is one of X, Y and Z, whose rings turn about it already
      const own = piv?.dir && new THREE.Vector3(...piv.dir).normalize();
      if (own && !AXIS_V.some((a) => Math.abs(a.dot(own)) > 0.9999)) specs.push({ id: "turn:axis", kind: "ring", at: new THREE.Vector3(), dir: own, color: PIVOT_COLOR, off: !!can.turn, place });
      specs.push({ id: "pivot", kind: "ball", at: new THREE.Vector3(), dir: AXIS_V[2].clone(), color: piv ? PIVOT_COLOR : 0xd7dbe6, place: () => (ballAt.current ? { at: ballAt.current } : place()) });
    }
    const one = parts.length === 1 ? byId.get(parts[0].id) : undefined;
    if (one)
      for (const hd of sizeList) {
        const id = `size:${hd.key}`;
        const roomy = () => {
          const g = one.geometry;
          if (!g.boundingSphere) g.computeBoundingSphere();
          const r = g.boundingSphere!.radius;
          // a part smaller than about 90 pixels across gets only the gizmo
          return (r * 2) / o.pxAt(new THREE.Vector3().setFromMatrixPosition(one.matrixWorld)) > 90;
        };
        specs.push({
          id,
          kind: "size",
          at: new THREE.Vector3(),
          dir: new THREE.Vector3(0, 0, 1),
          color: SIZE_COLOR,
          off: !hd.write,
          place: () => {
            if (!roomy()) return null;
            const { A, D } = worldArrow(one, hd, eye());
            // clear of the arrow of the gizmo's that points the same way along the same line (a box's height arrow
            // stands on its top face, on the line of the Z arrow from its middle): past that arrow's tip, so either
            // can be taken hold of
            const c = targets.length ? centre() : null;
            if (c && AXIS_V.some((a) => a.dot(D) > 0.9999)) {
              const k = o.pxAt(c);
              const along = A.clone().sub(c).dot(D);
              const off = A.clone().sub(c).addScaledVector(D, -along).length();
              const past = (LAYOUT.arrowTip + 8) * k;
              if (off < (LAYOUT.headRadius + LAYOUT.reach) * k && along < past && along + LAYOUT.sizeLength * k > (LAYOUT.arrowFrom - LAYOUT.reach) * k) A.addScaledVector(D, past - along);
            }
            return { at: A, dir: D };
          },
        });
        const tip = hd.write ? `Drag to change the ${hd.name}${hd.via ? ` (moves the parameter ${hd.via})` : ""}; click the value to type it. Shift: finer steps.` : `The ${hd.name} is ${hd.why}. Click to see it in the design file.`;
        nextPills.push({ id, text: `${hd.label} ${fmtNum(hd.value, 2)}`, cls: hd.write ? "size" : "size fixed", tip });
        o.anchor(id, () => o.tipOf(id));
      }
    // anchors of handles gone
    for (const p of pills) if (!nextPills.some((q) => q.id === p.id)) o.anchor(p.id, null);
    o.set(specs);
    setPills(nextPills);
    // (pills come from these specs; the list itself is what is set)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, movable, can, sizeList, pivot, selKey, host, scene, meshVersion]);

  // ---------- dragging ----------

  // what the drag reads, as it is now: the drag goes on while a size it pulls is built again
  const latest = useRef({ movable, can, parts, source, model });
  latest.current = { movable, can, parts, source, model };

  useEffect(() => {
    const h = host();
    const o = overlay.current;
    if (!shown || !h || !o) return;
    const L = () => latest.current;
    const el = h.canvas;
    const eye = () => new THREE.Vector3().setFromMatrixPosition(scene.camera.matrixWorld);
    const rayAt = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), scene.camera);
      return rc.ray;
    };
    const byId = () => partMeshes(h.scene);
    const targetsNow = (): Target[] => {
      const m = byId();
      return L().movable.ok.map((p) => ({ part: p, mesh: m.get(p.id)! })).filter((t) => !!t.mesh);
    };
    const piv = () => {
      const p = useHandles.getState().pivot;
      return p && p.key === selKey ? p : null;
    };

    /** show a source while dragging a size, at most every 60 ms (it is built each time) */
    const schedule = (src: string, label: string) => {
      pending.current = src;
      if (timer.current) return;
      timer.current = window.setTimeout(() => {
        timer.current = 0;
        const next = pending.current;
        pending.current = null;
        if (next !== null && drag.current) previewSource({ key: PREVIEW, label: `Dragging ${label}`, quiet: true }, next);
      }, 60);
    };

    const say = (text: string | null) => {
      said.setState({ text });
    };

    // ----- the motion a move or turn drag shows, as one matrix in the world -----
    const motionOf = (d: Drag): THREE.Matrix4 => {
      if (d.kind === "axis") {
        const v = new THREE.Vector3(...d.fixed);
        v.setComponent(d.axis, d.value);
        return new THREE.Matrix4().makeTranslation(v.x, v.y, v.z);
      }
      if (d.kind === "plane") {
        const v = AXIS_V[d.axes[0]].clone().multiplyScalar(d.vals[0]).addScaledVector(AXIS_V[d.axes[1]], d.vals[1]);
        return new THREE.Matrix4().makeTranslation(v.x, v.y, v.z);
      }
      if (d.kind === "turn") {
        const m = new THREE.Matrix4();
        const turn = (W: THREE.Vector3, deg: number) =>
          new THREE.Matrix4()
            .makeTranslation(d.P.x, d.P.y, d.P.z)
            .multiply(new THREE.Matrix4().makeRotationAxis(W, THREE.MathUtils.degToRad(deg)))
            .multiply(new THREE.Matrix4().makeTranslation(-d.P.x, -d.P.y, -d.P.z));
        for (const t of d.done) m.premultiply(turn(t.W, t.deg));
        m.premultiply(turn(d.W, d.deg));
        return m;
      }
      return new THREE.Matrix4();
    };

    const pose = (d: Drag) => {
      const mv = moving.current;
      if (!mv) return;
      const M = motionOf(d);
      // the same motion again (the pointer moved less than a step): nothing to show or test anew
      if (mv.shown?.equals(M)) return;
      mv.shown = M;
      scene.setPose(new Map(mv.targets.map((t) => [t.part.id, M])), true);
      mv.clash.setMotion(M);
      kickClash();
    };

    // the clash test runs a slice a frame while it has pairs to test, after the view's own drawing (which asked for
    // the frame first): as much as that left room for
    // (the screen's frame, and the frames the clash test has waited for one with room: see CLASH_FRAME_SHARE)
    let frameMs = Infinity;
    let lastFrame = 0;
    let waited = 0;
    const kickClash = () => {
      if (clashRaf.current) return;
      const share = clashShare();
      if (!share) return;
      const step = (began: number) => {
        clashRaf.current = 0;
        const mv = moving.current;
        if (!mv) return;
        if (lastFrame && began > lastFrame) frameMs = Math.min(frameMs, began - lastFrame);
        lastFrame = began;
        const room = Math.min(CLASH_MAX_MS, share * (frameMs === Infinity ? FRAME_120_MS : frameMs) - (performance.now() - began));
        if (room >= CLASH_MIN_MS || ++waited > CLASH_WAIT_FRAMES) {
          waited = 0;
          if (mv.clash.work(Math.max(CLASH_MIN_MS, room))) o.showClash(mv.clash.clashing, mv.moved);
        }
        if (mv.clash.busy) clashRaf.current = requestAnimationFrame(step);
      };
      clashRaf.current = requestAnimationFrame(step);
    };

    const startMoving = (): Moving | string => {
      const targets = targetsNow();
      if (!targets.length) return "Nothing selected can move";
      const base = realSource();
      const { source, model } = L();
      const m = base === source && model ? model : evaluateOnly(base);
      // a pose left showing by a drag on mates goes: this drag poses the view itself
      if (useDragPose.getState().held) useDragPose.setState({ held: null });
      const moved = new Set(targets.map((t) => t.mesh));
      const others = [...byId().values()].filter((x) => !moved.has(x) && x.visible);
      o.showGhosts(targets.map((t) => t.mesh));
      return { targets, moved, base, model: m, clash: new ClashWatch([...moved], others) };
    };

    const dragParts = (targets: Target[]): { moved: DragPart[]; others: DragPart[] } => {
      const all = byId();
      const mdl = useDesign.getState().model;
      const moved = new Set(targets.map((t) => t.part.id));
      const toDrag = (id: string, mesh: THREE.Mesh): DragPart => {
        const p = mdl?.parts.find((q) => q.id === id);
        return { mesh, data: p ? meshData(p, mesh) : undefined, label: p?.label ?? id };
      };
      const others = [...all].filter(([id, mesh]) => !moved.has(id) && mesh.visible).map(([id, mesh]) => toDrag(id, mesh));
      const ms = targets.map((t) => toDrag(t.part.id, t.mesh));
      return { moved: ms, others: nearestParts(ms, others, 40) };
    };

    // ----- starting a drag -----
    const begin = (id: string, x: number, y: number, ray: THREE.Ray): Drag | string | null => {
      // (a drag let go a moment ago has its edit made first: this one builds on it)
      flushSoon();
      const c: Common = { id, x0: x, y0: y, moved: false, typed: "", x, y };
      const { parts, source, model, can } = L();
      if (id.startsWith("size:")) {
        const key = id.slice(5);
        const part = parts[0];
        const mesh = part && byId().get(part.id);
        if (!part || !mesh) return null;
        const base = realSource();
        const m = base === source && model ? model : evaluateOnly(base);
        const bp = m.parts.find((p) => p.id === part.id);
        const bh = bp && sizeHandles(base, m, bp).find((q) => q.key === key);
        if (!bh) return null;
        if (!bh.write) {
          revealSpan(bh.field.span);
          return `${part.label}: the ${bh.name} is ${bh.why ?? "set in the design file"}`;
        }
        const { A, D } = worldArrow(mesh, bh, eye());
        const s0 = axisParam(ray, A, D) ?? 0;
        return { ...c, kind: "size", key, base, handle: bh, write: bh.write, A, D, s0, step: startStep(o.pxAt(A)), last: bh.value };
      }
      if (id === "pivot") return { ...c, kind: "pivot", to: null, at: new THREE.Vector3() };
      if (id.startsWith("move:") || id.startsWith("slide:")) {
        if (can.move) return can.move;
        const mv = startMoving();
        if (typeof mv === "string") return mv;
        moving.current = mv;
        const A = middleOf(mv.targets.map((t) => t.mesh));
        const step = startStep(o.pxAt(A));
        const { moved, others } = dragParts(mv.targets);
        const found: Catch[][] = [];
        const catches = (i: number) => (found[i] ??= catchesAlong(moved, others, AXIS_V[i]));
        if (id.startsWith("move:")) {
          const axis = Number(id.slice(5));
          const D = AXIS_V[axis].clone();
          // (the parts' boxes are taken as they stand at the first try, before the drag poses them)
          let gaps: ReturnType<typeof gapFinder> | null = null;
          const gap = (i: number, by: THREE.Vector3) => (gaps ??= gapFinder(moved, others))(i, by);
          return { ...c, kind: "axis", axis, D, A, s0: axisParam(ray, A, D) ?? 0, step, fixed: [0, 0, 0], value: 0, catches, caught: null, gap };
        }
        const n = Number(id.slice(6));
        const axes: [number, number] = [(n + 1) % 3, (n + 2) % 3];
        const p0 = planePoint(ray, A, AXIS_V[n]) ?? A.clone();
        return { ...c, kind: "plane", axes, n: AXIS_V[n].clone(), A, p0, step, which: 0, vals: [0, 0], catches, caught: null };
      }
      if (id.startsWith("turn:")) {
        if (can.turn) return can.turn;
        const mv = startMoving();
        if (typeof mv === "string") return mv;
        moving.current = mv;
        const p = piv();
        const axis = id === "turn:axis" ? -1 : Number(id.slice(5));
        const W = axis < 0 && p?.dir ? new THREE.Vector3(...p.dir).normalize() : AXIS_V[Math.max(0, axis)].clone();
        const P = p ? new THREE.Vector3(...p.at) : middleOf(mv.targets.map((t) => t.mesh));
        const { u, v } = basisOf(W);
        // seen edge on, the turn follows the pointer along the ring's direction on screen where it was grabbed
        const a = ringAngle(ray, P, W, u, v);
        const grab = o.hitHandle(ray)?.point ?? P.clone().addScaledVector(u, 70 * o.pxAt(P));
        const t3 = W.clone().cross(grab.clone().sub(P)).normalize();
        const s1 = grab.clone().project(scene.camera);
        const s2 = grab.clone().addScaledVector(t3, o.pxAt(P) * 20).project(scene.camera);
        const r = el.getBoundingClientRect();
        let tx = ((s2.x - s1.x) * r.width) / 2;
        let ty = (-(s2.y - s1.y) * r.height) / 2;
        const l = Math.hypot(tx, ty) || 1;
        tx /= l;
        ty /= l;
        return { ...c, kind: "turn", axis, W, P, u, v, prev: a, total: 0, tangent: { x: tx, y: ty, per: 70 }, deg: 0, done: [] };
      }
      return null;
    };

    // ----- following the pointer -----
    const update = (d: Drag, x: number, y: number, mode: SnapMode) => {
      d.x = x;
      d.y = y;
      const ray = rayAt(x, y);
      const typed = d.typed ? evalTyped(d.typed) : null;
      if (d.kind === "size") {
        const s = axisParam(ray, d.A, d.D);
        const val = typed ?? (s === null ? d.last : draggedValue(d.handle, d.handle.value, s - d.s0, mode === "fine" ? d.step / 10 : mode === "free" ? 0.01 : d.step));
        if (val === d.last && !d.typed) return;
        d.last = val;
        say(`${d.handle.label} ${fmtNum(val, 2)}${stepWords(false)}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
        schedule(d.write(d.base, val), L().parts[0]?.label ?? "");
        return;
      }
      if (d.kind === "pivot") {
        const hit = pivotUnder(h, x, y, selKey);
        if (hit) {
          if (!d.to || hit.pivot.what !== d.to.what) o.flash(hit.at);
          d.to = hit.pivot;
          d.at.copy(hit.at);
          ballAt.current = d.at;
          say(`Turn about ${hit.pivot.what}`);
        } else {
          // off the parts: on the plane through the middle square to the view
          const look = new THREE.Vector3(0, 0, -1).transformDirection(scene.camera.matrixWorld);
          const A = piv() ? new THREE.Vector3(...piv()!.at) : middleOf(targetsNow().map((t) => t.mesh));
          const p = planePoint(ray, A, look.negate());
          if (p) d.at.copy(p);
          ballAt.current = d.at;
          d.to = null;
          say("Drop it on a hole's rim, an edge or a corner to turn about it");
        }
        scene.invalidate();
        return;
      }
      if (d.kind === "axis") {
        const s = axisParam(ray, d.A, d.D);
        const k = o.pxAt(d.A);
        let caught: Catch | null = null;
        if (typed !== null) d.value = typed;
        else if (s !== null) {
          const raw = s - d.s0 + d.fixed[d.axis];
          // its steps count from the nearer of where it began and the part it nears in line, so that once it is
          // nearer that part the gap comes out in whole steps (as a hole's distances count from its face's nearer edge)
          const near = mode === "free" ? null : d.gap(d.axis, new THREE.Vector3(...d.fixed).setComponent(d.axis, raw));
          const r = snapValue(raw, d.step, mode, d.catches(d.axis), 8 * k, near && near.gap < Math.abs(raw) ? raw + near.side * near.gap : 0);
          d.value = r.value;
          caught = r.caught;
        }
        if (caught && caught !== d.caught && caught.at) o.flash(new THREE.Vector3(...caught.at));
        d.caught = caught;
        o.showAxis(d.A, d.D, d.value, d.step, AXIS_COLOR[d.axis]);
        // how far it is from the nearest part in line along the way it moves, with a dimension line across the gap
        // from that part (its ticks every step from there)
        const g = d.gap(d.axis, new THREE.Vector3(...d.fixed).setComponent(d.axis, d.value));
        o.showDims(g && g.gap > 0.005 ? [[g.b, g.a]] : null, d.step);
        // (touching it, that is said rather than the faces caught level: on the plate, not bottom level with its top)
        const touching = !!g && g.gap <= 0.005;
        const gapWords = !g ? "" : touching ? ` · ${d.axis !== 2 ? "against" : g.side < 0 ? "on" : "under"} ${g.label}` : ` · ${fmtNum(g.gap, 2)} mm from ${g.label}`;
        const others = d.fixed.map((v, i) => (i !== d.axis && v ? ` ${AXES[i]} ${signed(v)}` : "")).join("");
        say(`${AXES[d.axis]} ${signed(d.value)} mm${others}${caught && !touching ? ` · ${caught.what}` : ""}${gapWords}${stepWords(false)}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
        pose(d);
        return;
      }
      if (d.kind === "plane") {
        const p = planePoint(ray, d.A, d.n);
        const k = o.pxAt(d.A);
        let caught: Catch | null = null;
        if (p) {
          const delta = p.sub(d.p0);
          for (const j of [0, 1] as const) {
            if (typed !== null && d.which === j) {
              d.vals[j] = typed;
              continue;
            }
            const r = snapValue(delta.dot(AXIS_V[d.axes[j]]), d.step, mode, d.catches(d.axes[j]), 8 * k);
            d.vals[j] = r.value;
            caught ??= r.caught;
          }
        }
        if (caught && caught !== d.caught && caught.at) o.flash(new THREE.Vector3(...caught.at));
        d.caught = caught;
        say(`${AXES[d.axes[0]]} ${signed(d.vals[0])}  ${AXES[d.axes[1]]} ${signed(d.vals[1])} mm${caught ? ` · ${caught.what}` : ""}${stepWords(false)}${d.typed ? `  ⌨ ${AXES[d.axes[d.which]]} ${d.typed}` : ""}`);
        pose(d);
        return;
      }
      // a turn: round the ring, counted on past half a turn
      const a = ringAngle(ray, d.P, d.W, d.u, d.v);
      if (a !== null && d.prev !== null) d.total += wrapAngle(a - d.prev);
      else d.total = ((x - d.x0) * d.tangent.x + (y - d.y0) * d.tangent.y) / d.tangent.per;
      if (a !== null) d.prev = a;
      const deg = typed ?? snapAngle(THREE.MathUtils.radToDeg(d.total), mode, turnStepNow());
      d.deg = deg;
      const from = d.prev !== null ? d.prev - d.total : 0;
      o.showArc(d.P, d.W, d.u, d.v, from, from + THREE.MathUtils.degToRad(deg), d.axis < 0 ? PIVOT_COLOR : AXIS_COLOR[d.axis]);
      const about = d.axis < 0 ? (piv()?.what ?? "the axis picked") : AXES[d.axis];
      say(`${signed(deg, 1)}° about ${about}${stepWords(true)}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
      pose(d);
    };

    // ----- letting go -----
    const settle = () => {
      // the parts stay posed until the model built from the edit shows them there
      const was = useDesign.getState().model;
      let done = false;
      const clear = () => {
        if (done) return;
        done = true;
        unsub();
        window.clearTimeout(t);
        requestAnimationFrame(() => requestAnimationFrame(() => scene.setPose(null)));
      };
      const unsub = useDesign.subscribe((s) => s.model !== was && clear());
      const t = window.setTimeout(clear, 4000);
    };

    const finish = (d: Drag) => {
      drag.current = null;
      ballAt.current = null;
      useHandles.setState({ dragging: false });
      o.setActive(null);
      say(null);
      window.clearTimeout(timer.current);
      timer.current = 0;
      pending.current = null;
      cancelAnimationFrame(clashRaf.current);
      clashRaf.current = 0;
      if (h.orbit) h.orbit.enabled = true;
      const mv = moving.current;
      moving.current = null;
      o.clearDrag();
      if (d.kind === "size") {
        if (!d.moved && !d.typed) {
          endPreview(PREVIEW);
          const a = anchors.current.get(d.id);
          return setEdit({ id: d.id, text: fmtNum(d.handle.value, 3), x: a?.x ?? 0, y: a?.y ?? 0, label: d.handle.name });
        }
        if (d.last === d.handle.value) return endPreview(PREVIEW);
        const part = L().parts[0];
        return commitSource(d.write(d.base, d.last), "you", `${part?.label}: ${d.handle.name} ${mm(d.handle.value)} → ${mm(d.last)}${d.handle.via ? ` (parameter ${d.handle.via})` : ""}`);
      }
      if (d.kind === "pivot") {
        if (!d.moved) {
          if (piv()) {
            useHandles.setState({ pivot: null });
            toast({ kind: "info", title: "Turns about the middle of the selection again" }, 2400);
          } else toast({ kind: "info", title: "Drag the ball onto a hole's rim, an edge or a corner to turn about it" }, 3200);
          return;
        }
        if (d.to) useHandles.setState({ pivot: d.to });
        return;
      }
      if (!mv) return;
      const clickOnly = !d.moved && !d.typed;
      const cmd = commandFor(d);
      if (clickOnly || !cmd) {
        scene.setPose(null);
        if (clickOnly && (d.kind === "axis" || d.kind === "turn")) {
          const a = anchors.current.get(d.id) ?? { x: d.x, y: d.y };
          const r = el.getBoundingClientRect();
          const vp = el.closest(".viewport")?.getBoundingClientRect() ?? r;
          const label = d.kind === "axis" ? `Move along ${AXES[d.axis]}, mm` : `Turn about ${d.axis < 0 ? "the axis picked" : AXES[d.axis]}, degrees`;
          setEdit({ id: d.id, text: "", x: a.x || d.x - vp.left, y: a.y || d.y - vp.top, label });
        }
        return;
      }
      // each part in turn, on the text so far (where each part is comes from the model as the drag began)
      let src = mv.base;
      const titles: string[] = [];
      for (const t of mv.targets) {
        const r = applyQuick({ ...cmd, target: t.part.name } as QuickCommand, { src, model: mv.model, target: t.part.name });
        if (!r.ok) {
          scene.setPose(null);
          return toast({ kind: "warn", title: r.why }, 6000);
        }
        src = r.src;
        titles.push(r.title);
      }
      const many = mv.targets.length > 1;
      const title = many ? `${d.kind === "turn" ? "Turned" : "Moved"} ${mv.targets.length} parts: ${describe(d)}` : titles[0];
      settle();
      // the release drawn at once, the edit made over the next frames (the part shows where it was let go meanwhile)
      commitSoon(src, "you", title);
    };

    const describe = (d: Drag): string => {
      if (d.kind === "axis") return d.fixed.map((v, i) => (i === d.axis ? d.value : v)).map((v, i) => (v ? `${AXES[i]} ${signed(v)} mm` : "")).filter(Boolean).join(", ");
      if (d.kind === "plane") return `${AXES[d.axes[0]]} ${signed(d.vals[0])} mm, ${AXES[d.axes[1]]} ${signed(d.vals[1])} mm`;
      if (d.kind === "turn") return `${signed(d.deg, 1)}°`;
      return "";
    };

    const commandFor = (d: Drag): QuickCommand | null => {
      if (d.kind === "axis") {
        const v: Vec3 = [...d.fixed];
        v[d.axis] = d.value;
        return v.some((x) => Math.abs(x) > 1e-9) ? { k: "move", by: v.map((x) => Math.round(x * 1000) / 1000) as Vec3 } : null;
      }
      if (d.kind === "plane") {
        const v = AXIS_V[d.axes[0]].clone().multiplyScalar(d.vals[0]).addScaledVector(AXIS_V[d.axes[1]], d.vals[1]);
        return v.lengthSq() > 1e-12 ? { k: "move", by: v3(v) } : null;
      }
      if (d.kind === "turn") return turnCommand([...d.done, { W: d.W, deg: d.deg }], d.P);
      return null;
    };

    const cancel = () => {
      const d = drag.current;
      if (!d) return;
      drag.current = null;
      ballAt.current = null;
      useHandles.setState({ dragging: false });
      o.setActive(null);
      say(null);
      window.clearTimeout(timer.current);
      timer.current = 0;
      cancelAnimationFrame(clashRaf.current);
      clashRaf.current = 0;
      if (h.orbit) h.orbit.enabled = true;
      moving.current = null;
      o.clearDrag();
      scene.setPose(null);
      endPreview(PREVIEW);
    };

    // ----- the pointer and the keys -----
    let mode: SnapMode = "step";
    const pd = (e: PointerEvent) => {
      if (e.button !== 0 || drag.current || e.altKey) return;
      if (e.target !== el) return;
      const ray = rayAt(e.clientX, e.clientY);
      const hit = o.hitHandle(ray);
      if (!hit) return;
      // this press is the handle's: the view doesn't turn, and nothing behind it is picked
      e.stopImmediatePropagation();
      e.preventDefault();
      setEdit(null);
      mode = snapModeOf(e);
      const d = begin(hit.id, e.clientX, e.clientY, ray);
      if (typeof d === "string") {
        moving.current = null;
        o.clearDrag();
        return toast({ kind: "warn", title: d }, 5000);
      }
      if (!d) return;
      if (h.orbit) h.orbit.enabled = false;
      drag.current = d;
      o.setActive(hit.id);
    };
    const pm = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 3) return;
      if (!d.moved) useHandles.setState({ dragging: true });
      d.moved = true;
      mode = snapModeOf(e);
      update(d, e.clientX, e.clientY, mode);
    };
    const pu = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.button !== 0) return;
      // a typed value waits for Enter
      if (d.typed && evalTyped(d.typed) !== null) return finish(d);
      finish(d);
    };
    const key = (e: KeyboardEvent) => {
      const d = drag.current;
      if (!d) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        return cancel();
      }
      if (e.key === "Enter") {
        e.stopPropagation();
        e.preventDefault();
        return finish(d);
      }
      if (e.key === "Shift" || e.key === "Control" || e.key === "Meta") {
        mode = snapModeOf(e);
        if (d.moved) update(d, d.x, d.y, mode);
        return;
      }
      // [ and ] make the steps finer or coarser, kept for the drags after (Settings → Mouse and keys)
      const stepped = d.kind === "pivot" ? null : d.kind === "turn" ? turnSteppedBy(e.key) : steppedBy(e.key, d.step);
      if (stepped !== null && d.kind !== "pivot") {
        e.stopPropagation();
        e.preventDefault();
        if (d.kind !== "turn") d.step = stepped;
        // (a size's value is built again only when it changes: its pill says the new steps now)
        if (d.kind === "size") return say(`${d.handle.label} ${fmtNum(d.last, 2)}${stepWords(false)}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
        return update(d, d.x, d.y, mode);
      }
      if (e.key === "Tab") {
        e.stopPropagation();
        e.preventDefault();
        if (d.kind === "axis") {
          d.fixed[d.axis] = d.value;
          d.axis = (d.axis + 1) % 3;
          d.D = AXIS_V[d.axis].clone();
          d.s0 = axisParam(rayAt(d.x, d.y), d.A, d.D) ?? 0;
          d.value = d.fixed[d.axis];
          d.typed = "";
          o.setActive(`move:${d.axis}`);
        } else if (d.kind === "plane") {
          d.which = d.which ? 0 : 1;
          d.typed = "";
        } else if (d.kind === "turn" && d.axis >= 0) {
          d.done.push({ axis: d.axis, W: d.W.clone(), deg: d.deg });
          d.axis = (d.axis + 1) % 3;
          d.W = AXIS_V[d.axis].clone();
          ({ u: d.u, v: d.v } = basisOf(d.W));
          d.prev = ringAngle(rayAt(d.x, d.y), d.P, d.W, d.u, d.v);
          d.total = 0;
          d.deg = 0;
          d.x0 = d.x;
          d.y0 = d.y;
          d.typed = "";
          o.setActive(`turn:${d.axis}`);
        }
        d.moved = true;
        return update(d, d.x, d.y, mode);
      }
      const next = typedKey(d.typed, e.key);
      if (next === null || d.kind === "pivot") return;
      e.stopPropagation();
      e.preventDefault();
      d.typed = next;
      d.moved = true;
      update(d, d.x, d.y, mode);
    };

    // Shift and Ctrl let go: back to the steps
    const keyUp = (e: KeyboardEvent) => {
      const d = drag.current;
      if (!d || (e.key !== "Shift" && e.key !== "Control" && e.key !== "Meta")) return;
      mode = snapModeOf(e);
      if (d.moved) update(d, d.x, d.y, mode);
    };
    // (on the window, first of all: a press on a handle is not the start of a box or a turn of the view)
    window.addEventListener("pointerdown", pd, true);
    window.addEventListener("pointermove", pm);
    window.addEventListener("pointerup", pu);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", keyUp, true);
    return () => {
      window.removeEventListener("pointerdown", pd, true);
      window.removeEventListener("pointermove", pm);
      window.removeEventListener("pointerup", pu);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", keyUp, true);
      if (drag.current) cancel();
    };
  }, [shown, host, scene, selKey]);

  // a value typed into the box an arrow or ring opened
  const typed = () => {
    if (!edit) return;
    const e = edit;
    setEdit(null);
    const val = evalTyped(e.text);
    if (val === null) return;
    const base = realSource();
    const m = base === source && model ? model : evaluateOnly(base);
    if (e.id.startsWith("size:")) {
      const part = parts[0];
      const bp = part && m.parts.find((p) => p.id === part.id);
      const hd = bp && sizeHandles(base, m, bp).find((q) => q.key === e.id.slice(5));
      if (!hd?.write || !part) return;
      if (val < hd.min || (hd.max !== undefined && val > hd.max)) return toast({ kind: "warn", title: `The ${hd.name} must be ${hd.max !== undefined ? `between ${fmtNum(hd.min, 2)} and ${fmtNum(hd.max, 2)}` : `more than ${fmtNum(hd.min, 2)}`} mm` });
      if (val === hd.value) return;
      return commitSource(hd.write(base, val), "you", `${part.label}: ${hd.name} ${mm(hd.value)} → ${mm(val)}${hd.via ? ` (parameter ${hd.via})` : ""}`);
    }
    if (!val) return;
    const h = host();
    const meshes = h ? partMeshes(h.scene) : new Map<string, THREE.Mesh>();
    const piv = pivot && pivot.key === selKey ? pivot : null;
    const P = piv ? new THREE.Vector3(...piv.at) : middleOf(movable.ok.map((p) => meshes.get(p.id)).filter((x): x is THREE.Mesh => !!x));
    let cmd: QuickCommand | null = null;
    if (e.id.startsWith("move:")) {
      const by: Vec3 = [0, 0, 0];
      by[Number(e.id.slice(5))] = val;
      cmd = { k: "move", by };
    } else if (e.id === "turn:axis" && piv?.dir) cmd = turnCommand([{ W: new THREE.Vector3(...piv.dir).normalize(), deg: val }], P);
    else if (e.id.startsWith("turn:")) cmd = turnCommand([{ W: AXIS_V[Number(e.id.slice(5))], deg: val }], P);
    if (!cmd) return;
    let src = base;
    const titles: string[] = [];
    for (const p of movable.ok) {
      const r = applyQuick({ ...cmd, target: p.name } as QuickCommand, { src, model: m, target: p.name });
      if (!r.ok) return toast({ kind: "warn", title: r.why }, 6000);
      src = r.src;
      titles.push(r.title);
    }
    commitSource(src, "you", titles.length > 1 ? `${cmd.k === "rotate" ? "Turned" : "Moved"} ${titles.length} parts` : titles[0]);
  };

  if (!shown) return null;
  return (
    <>
      <div className={`hd-pills${live ? " dragging" : ""}`} aria-hidden={!pills.length}>
        {pills.map((p) => (
          <div
            key={p.id}
            ref={(el) => {
              // (placed at once: the overlay places the pills again only when their handles move, see placeAnchors)
              if (el) {
                pillEls.current.set(p.id, el);
                const a = anchors.current.get(p.id);
                if (a) placePill(el, a);
              } else pillEls.current.delete(p.id);
            }}
            className={`hd-pill ${p.cls}`}
            style={{ visibility: "hidden" }}
            data-tip={p.tip}
            onClick={() => {
              const a = anchors.current.get(p.id);
              const hd = sizeList.find((q) => `size:${q.key}` === p.id);
              if (!hd) return;
              if (!hd.write) return revealSpan(hd.field.span);
              setEdit({ id: p.id, text: fmtNum(hd.value, 3), x: a?.x ?? 0, y: a?.y ?? 0, label: hd.name });
            }}
          >
            {p.text}
          </div>
        ))}
      </div>
      {live && <Said said={said} overlay={overlay.current} />}
      {edit && (
        <label className="hd-edit-box" style={{ left: edit.x, top: edit.y }}>
          <span>{edit.label}</span>
          <input
            className="input mono hd-edit"
            autoFocus
            value={edit.text}
            placeholder="0"
            onChange={(e) => setEdit({ ...edit, text: e.target.value })}
            onFocus={(e) => e.target.select()}
            onBlur={() => setEdit(null)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") typed();
              if (e.key === "Escape") setEdit(null);
            }}
            aria-label={edit.label}
          />
        </label>
      )}
    </>
  );
}

/** The value of the drag going on, beside the pointer's handle. */
/** the drag's words (saidStore) in their pill */
function Said({ said, overlay }: { said: SaidStore; overlay: HandleOverlay | null }) {
  const text = said((s) => s.text);
  return text === null ? null : <LivePill text={text} overlay={overlay} />;
}

export function LivePill({ text, overlay }: { text: string; overlay: HandleOverlay | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const o = overlay;
    if (!o) return;
    // it follows the handle being dragged, as the pills do
    let raf = 0;
    const place = () => {
      const el = ref.current;
      const c = o.liveAnchor();
      if (el && c) {
        // kept inside the view, whole, near the edges of it
        // (sizes as last laid out: asking the page each frame, just after the value changed, laid it all out again)
        const view = el.parentElement ? cssSize(el.parentElement) : { w: 0, h: 0 };
        const W = view.w;
        const H = view.h;
        const own = borderSize(el);
        const w = own.w / 2 + 8;
        const x = W >= 2 * w ? Math.min(Math.max(c.x, w), W - w) : c.x;
        const y = H ? Math.min(Math.max(c.y, own.h * 1.4 + 8), H - 8) : c.y;
        el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -140%)`;
        el.style.visibility = "visible";
      }
      raf = requestAnimationFrame(place);
    };
    raf = requestAnimationFrame(place);
    return () => cancelAnimationFrame(raf);
  }, [overlay]);
  return (
    <div ref={ref} className="hd-pill live" style={{ visibility: "hidden" }} role="status">
      {text}
    </div>
  );
}
