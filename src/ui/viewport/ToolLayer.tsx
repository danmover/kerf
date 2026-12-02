// The modelling tools on the model (their panel is beside the view, ui/ModelTools.tsx). While a tool is open its
// result shows on the model before it is applied, worked out in the design's own kernel (app/toolTrial.ts): a hole
// drilled, a box or cylinder added, a part shelled or rounded, copies laid out, a mirror image, a cut, the parts a
// delete takes away, a part moved or turned. Its sizes have handles on the model (app/toolRigs.ts); a handle changes
// the tool's form as it is dragged, and the result follows; the tool is applied from its panel or with Enter. A
// shell's wall and a fillet's or chamfer's size stop at the largest that builds, found in the background once the
// tool shows (a bigger one can still be typed, to see why not). A hole's dot slides it on its face, measured in from
// the face's edges in steps, catching on what lines up with it (app/holePlace.ts); its distances can be typed. A tool
// that works on a spot lights the face or edge under the pointer, and before the first click shows the hole, box or
// cylinder there. A section has an arrow on its plane to slide it. And what a button under the pointer would do shows
// the same way (usePeek): a mate's choices, the plane "Sketch on it" would start on. Handles step as set in Settings,
// and [ ] change the step while one is dragged; a size or an arrow catches where it brings something level with the
// parts round (a box as tall as its neighbour, a part moved flush with another, a section through a hole's middle).

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { meshes, useDesign } from "../../core/engine";
import type { QuickCommand } from "../../core/quickCommands";
import { axisParam, basisOf, evalTyped, planePoint, ringAngle, snapAngle, snapModeOf, snapValue, typedKey, wrapAngle, type Catch, type SnapMode } from "../../app/handleMath";
import { slideFace, slideOn, slidWords, type Slid, type SlideFace } from "../../app/holePlace";
import { PICKS, commandFor, cutFor, setToolForm, useModelTool, type ToolId } from "../../app/modelTool";
import { ghostOf, mirrorPlane, sectionRig, tipOf, toolRigs, type Rig, type RigView } from "../../app/toolRigs";
import { largestStep, sourcePlan, toolActions, toolPlan, tryPlan, usePeek, useToolShown, type SizedStep, type ToolPlan } from "../../app/toolTrial";
import type { Live } from "../../app/roundTrial";
import type { SpotRef } from "../../app/spot";
import { useView } from "../../app/view";
import { fmtNum } from "../../lang/values";
import { useSketch } from "../sketch/session";
import { HandleOverlay, type HandleSpec } from "./handleOverlay";
import { LivePill } from "./HandlesLayer";
import { edgeNearPoint, faceAt, faceOutline, flatFaceAt } from "./edgeFacts";
import { catchesAlong, levelsAlong, lineUpsOf, nearestParts, type DragPart } from "./dragSnaps";
import { meshData, partMeshes, snapAt, useMeasure } from "./MeasureTool";
import { startStep, stepWords, steppedBy, turnStepNow, turnSteppedBy } from "./stepKeys";
import { GLOW_DARK, GLOW_LIGHT, glowOf, isTyping, toPick, usePickHover, type PickHost } from "./PickLayer";
import { PickGlow, type GlowGroup } from "./pickGlow";
import { ToolPreview, type PreviewPart } from "./toolPreview";
import { Decor } from "./decor";
import type { SceneController } from "./scene";

/** Plans kept by what they were asked for, so a value dragged back to shows at once. */
const KEEP_PLANS = 12;
/** A design that takes longer than this to read (ms) gets a pause after each try while a handle moves. */
const SLOW_READ_MS = 12;

/** The tools whose size stops at the largest that builds: the step that size is in, and the handle it is on. */
const SIZED: Partial<Record<ToolId, { op: SizedStep; rig: string }>> = {
  shell: { op: "shell", rig: "shell:t" },
  fillet: { op: "fillet", rig: "round:r" },
  chamfer: { op: "chamfer", rig: "round:r" },
};

/** What is asked to be shown: a tool's command, or a design a button would make (a peek). */
type Ask = { key: string; peek: string } | { key: string; cmd: QuickCommand; spot: SpotRef | null };

interface Drag {
  rig: Rig;
  A: THREE.Vector3;
  D: THREE.Vector3;
  s0: number;
  v0: number;
  value: number;
  step: number;
  /** ring: its plane's sides, and the angle the pointer started at */
  u?: THREE.Vector3;
  v?: THREE.Vector3;
  a0?: number;
  /**
   * ball: the face it slides on (null: none found, it slides on the face's grid), where it landed last, the spot it
   * began at (Escape puts it back), and the distances typed for each way across (Tab goes to the other)
   */
  face?: SlideFace | null;
  slid?: Slid | null;
  spot0?: SpotRef | null;
  which?: 0 | 1;
  typedAt?: [number | null, number | null];
  /** size and arrow: the values it catches at (found as it is first moved), and the one it is at */
  catches?: Catch[];
  caught?: Catch | null;
  typed: string;
  moved: boolean;
  x0: number;
  y0: number;
  x: number;
  y: number;
}

/** The world box of a part as the view draws it. */
const worldBox = (mesh: THREE.Mesh) => {
  const g = mesh.geometry;
  if (!g.boundingBox) g.computeBoundingBox();
  mesh.updateWorldMatrix(true, false);
  return g.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
};

/** A square's outline and a grid across it (side `size`, about its middle, in its own xy), for a plane. */
function gridLines(size: number, n = 8): THREE.BufferGeometry {
  const h = size / 2;
  const p: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = -h + (size * i) / n;
    p.push(t, -h, 0, t, h, 0, -h, t, 0, h, t, 0);
  }
  return new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
}

export function ToolLayer({ host, scene }: { host: () => PickHost | null; scene: SceneController }) {
  const tool = useModelTool((s) => s.tool);
  const measureOn = useMeasure((s) => s.on);
  const sketching = useSketch((s) => !!s.active || s.picking);
  // handles and peeks show unless measuring or sketching; a tool's own only while it is open
  const free = !measureOn && !sketching;
  const on = !!tool && free;
  const [live, setLive] = useState<string | null>(null);
  const [handles, setHandles] = useState<HandleOverlay | null>(null);
  const cursorWas = useRef("");
  const onRef = useRef(on);
  onRef.current = on;
  const freeRef = useRef(free);
  freeRef.current = free;
  const kick = useRef<(() => void) | null>(null);
  useEffect(() => kick.current?.(), [on, free]);

  useEffect(() => {
    const h = host();
    if (!h) return;
    const invalidate = () => scene.invalidate();
    const preview = new ToolPreview({ invalidate, changed: () => scene.overlaysChanged() }, "tool preview");
    const o = new HandleOverlay({ camera: scene.camera, canvas: scene.renderer.domElement, invalidate });
    const glow = new PickGlow({ canvas: scene.renderer.domElement, invalidate, pixelRatio: () => scene.renderer.getPixelRatio() });
    const ghost = new Decor("tool ghost");
    const plane = new Decor("mirror plane");
    const sketchPlane = new Decor("sketch plane");
    const overlays = [preview, glow, ghost, plane, sketchPlane, o];
    o.set([]);
    for (const x of overlays) scene.addOverlay(x);
    setHandles(o);
    const el = h.canvas;
    const form = () => useModelTool.getState().form;

    // ---------- the result: the design read with the tool's command in it, tried in the kernel ----------

    let srcVersion = 0;
    let wantKey = "";
    let trying = false;
    const live: Live = {};
    const plans = new Map<string, ToolPlan | { why: string }>();
    // the newest plan of the tool's command that read, for its handles
    let plan: ToolPlan | null = null;
    let drag: Drag | null = null;
    let rigs: Rig[] = [];
    let mode: SnapMode = "step";

    /** What to show now: a design a button under the pointer would make, or the open tool's command; or nothing. */
    const inputs = (): Ask | null => {
      const peek = usePeek.getState().src;
      if (peek && freeRef.current) return { peek, key: `peek|${srcVersion}|${peek}` };
      const st = useModelTool.getState();
      if (!onRef.current || !st.tool || useToolShown.getState().resting) return null;
      if (PICKS[st.tool] === "needs" && !st.spot) return null;
      const model = useDesign.getState().model;
      const selected = useView.getState().selected;
      const cmd = commandFor(st.tool, st.form, st.spot, cutFor(model, selected, st.form));
      if (!cmd) return null;
      return { cmd, spot: st.spot, key: `${srcVersion}|${JSON.stringify({ cmd, spot: st.spot, selected })}` };
    };

    const planOf = (inp: Ask) => {
      let p = plans.get(inp.key);
      if (p) {
        plans.delete(inp.key);
        plans.set(inp.key, p);
        return { p, ms: 0 };
      }
      const t0 = performance.now();
      p = "peek" in inp ? sourcePlan(inp.peek) : toolPlan(inp.cmd, inp.spot);
      const ms = performance.now() - t0;
      plans.set(inp.key, p);
      while (plans.size > KEEP_PLANS) plans.delete(plans.keys().next().value!);
      return { p, ms };
    };

    /** The panel hears how the tool's own result stands; a peek's is only drawn. */
    const tell = (peek: boolean, s: { state: "off" | "trying" | "shown" | "cant" | "failed"; why?: string }) => {
      if (!peek) useToolShown.setState({ why: undefined, most: largestNow(), ...s });
    };

    // ---------- the largest size that builds (a shell's wall, a fillet's radius), found once the tool shows
    // ----------

    const found = new Map<string, number | null>();
    let finding = "";
    /** What the largest depends on: the design, the tool, where it works, and its form but for the size itself. */
    const largestKey = () => {
      const st = useModelTool.getState();
      const t = st.tool;
      if (!t || !SIZED[t] || !onRef.current || (t === "fillet" && st.form.roundKind !== "even")) return "";
      return `${srcVersion}|${t}|${JSON.stringify({ spot: st.spot, form: { ...st.form, t: 0, r: 0 }, selected: useView.getState().selected })}`;
    };
    const largestNow = () => {
      const k = largestKey();
      return k ? found.get(k) : undefined;
    };
    /** Find it in the background, once for where the tool works: halving on the part's recipe (toolTrial). */
    const findLargest = (p: ToolPlan) => {
      const k = largestKey();
      const sized = SIZED[useModelTool.getState().tool!];
      const part = p.parts.find((x) => x.change === "reshaped");
      if (!k || !sized || !part || found.has(k) || finding === k) return;
      const box = rigView().boxOf(part.id);
      if (!box) return;
      const size = box.getSize(new THREE.Vector3());
      // no wall or round is thicker than the part's thinnest side
      const hi = Math.round(Math.min(size.x, size.y, size.z) * 100) / 100;
      finding = k;
      void largestStep(p, sized.op, hi, () => largestKey() === k).then((m) => {
        if (finding === k) finding = "";
        if (largestKey() !== k) return;
        found.set(k, m);
        useToolShown.setState({ most: m });
        // the handle held or under the pointer says so, and shows where it stops
        const r = drag?.rig ?? rigs.find((x) => x.id === o.hoveredId);
        if (r?.max) {
          if (drag) say(drag);
          else setLive(r.say(r.get()) + topSay(r, r.get()));
          showTop(r);
        }
        scene.invalidate();
      });
    };

    const present = (res: Awaited<ReturnType<typeof tryPlan>>, peek: boolean) => {
      if (!res) return;
      if (!res.ok) {
        preview.show(null);
        tell(peek, { state: "failed", why: res.why });
        return;
      }
      const byId = partMeshes(h.scene);
      const parts: PreviewPart[] = res.parts.map((x) => {
        const mesh = byId.get(x.id);
        const copies = mesh ? [{ id: x.id, mesh }] : [];
        if (x.change === "gone") return { copies, mesh: x.mesh, changedFrom: 0, gone: true };
        // reshaped where it stands: in place of the part; else where it goes, the part as it is left faintly
        if (x.change === "reshaped" && mesh && !x.moved) return { copies, mesh: x.mesh, changedFrom: x.changedFrom };
        const color = (mesh?.material as THREE.MeshStandardMaterial | undefined)?.color;
        return { copies: [], at: x.matrix, mesh: x.mesh, changedFrom: x.changedFrom, color: color ? `#${color.getHexString()}` : x.color, leaves: mesh ? [x.id] : undefined };
      });
      preview.show(parts);
      tell(peek, { state: "shown" });
      if (!drag) placeHandles();
    };

    const refresh = () => {
      const inp = inputs();
      const key = inp?.key ?? "";
      if (key === wantKey) return;
      wantKey = key;
      if (!inp) {
        live.cancel?.();
        plan = null;
        preview.show(null);
        tell(false, { state: "off" });
        placeHandles();
        return;
      }
      if (!trying) void run();
    };

    const run = async () => {
      trying = true;
      try {
        while (wantKey) {
          const key = wantKey;
          const inp = inputs();
          if (!inp) break;
          const peek = "peek" in inp;
          if (useToolShown.getState().state !== "shown") tell(peek, { state: "trying" });
          const { p, ms } = planOf(inp);
          if ("why" in p) {
            preview.show(null);
            tell(peek, { state: "cant", why: p.why });
            if (key === wantKey) break;
            continue;
          }
          if (!peek) {
            const first = !plan;
            plan = p;
            if (first && !drag) placeHandles();
          }
          const res = await tryPlan(p, live);
          if (!res) break;
          present(res, peek);
          if (!peek) findLargest(p);
          if (key === wantKey) break;
          // a big design takes a while to read: the view gets frames to draw between reads while a handle moves
          if (ms > SLOW_READ_MS) await new Promise((r) => setTimeout(r, Math.min(300, ms * 2)));
        }
      } finally {
        trying = false;
      }
    };

    // ---------- the handles ----------

    /** Where the view draws the parts, and where it is looked at from. */
    const rigView = (): RigView => {
      const byId = partMeshes(h.scene);
      return {
        matrixOf: (id) => {
          const m = byId.get(id);
          if (!m) return null;
          m.updateWorldMatrix(true, false);
          return m.matrixWorld.clone();
        },
        boxOf: (id) => {
          const g = byId.get(id)?.geometry;
          if (!g) return null;
          if (!g.boundingBox) g.computeBoundingBox();
          return g.boundingBox!.clone();
        },
        eye: new THREE.Vector3().setFromMatrixPosition(scene.camera.matrixWorld),
        right: new THREE.Vector3().setFromMatrixColumn(scene.camera.matrixWorld, 0),
        edgeNear: (id, local, normal) => {
          const part = useDesign.getState().model?.parts.find((q) => q.id === id);
          const m = part && meshes.get(part.hash);
          const d = m?.display ?? m?.preview;
          return d ? edgeNearPoint(d, local, normal) : null;
        },
        faceAround: (id, local, normal) => {
          const mesh = byId.get(id);
          const model = useDesign.getState().model;
          const part = model?.parts.find((q) => q.id === id);
          const d = part && mesh ? meshData(part, mesh) : undefined;
          const f = d && flatFaceAt(d, local, normal);
          if (!mesh || !d || !f) return null;
          mesh.updateWorldMatrix(true, false);
          const M = mesh.matrixWorld;
          const outline = faceOutline(d, f.index).slice();
          const q = new THREE.Vector3();
          for (let i = 0; i + 2 < outline.length; i += 3) {
            q.fromArray(outline, i).applyMatrix4(M);
            outline[i] = q.x;
            outline[i + 1] = q.y;
            outline[i + 2] = q.z;
          }
          const n = f.normal.clone().transformDirection(M);
          // where the spot is, on the face's plane
          const at = local.clone().applyMatrix4(M);
          at.addScaledVector(n, -at.clone().sub(f.inside.clone().applyMatrix4(M)).dot(n));
          const axes = [0, 1, 2].map((i) => new THREE.Vector3().setFromMatrixColumn(M, i).normalize());
          // what it can line up with: the rims of its own part's holes and bosses, and those and the middles of the
          // parts round it
          const toDrag = (pid: string, m: THREE.Mesh): DragPart => {
            const p = model?.parts.find((x) => x.id === pid);
            return { mesh: m, data: p ? meshData(p, m) : undefined, label: p?.label ?? pid };
          };
          const own = toDrag(id, mesh);
          const all = [...byId].filter(([pid, m]) => pid !== id && m.visible).map(([pid, m]) => toDrag(pid, m));
          return slideFace(outline, n, at, axes, lineUpsOf(own, nearestParts([own], all, 12)));
        },
      };
    };
    /** The parts the tool works on, by the spot or the selection (as the command takes them), or the only part. */
    const sources = (): string[] => {
      const st = useModelTool.getState();
      const ids = st.spot ? [st.spot.partId] : useView.getState().selected;
      if (ids.length) return ids;
      const own = useDesign.getState().model?.parts.filter((p) => p.kind === "part") ?? [];
      return new Set(own.map((p) => p.name)).size === 1 ? own.map((p) => p.id) : [];
    };

    const rigsNow = (): Rig[] => {
      const out: Rig[] = [];
      const st = useModelTool.getState();
      if (onRef.current && st.tool && plan && !usePeek.getState().src)
        out.push(
          ...toolRigs({
            tool: st.tool, plan, spot: st.spot, sources: sources(), form, setForm: setToolForm, setSpot: (spot) => useModelTool.setState({ spot }),
            view: rigView(), largest: (id) => (SIZED[st.tool!]?.rig === id ? largestNow() : undefined),
          }),
        );
      const section = () => useView.getState().section;
      const toT = (t: number) => {
        scene.sectionAt(t);
        useView.setState({ section: { ...section(), t } });
      };
      const cut = freeRef.current ? sectionRig(() => scene.sectionGrip(), () => section().t, toT) : null;
      if (cut) out.push(cut);
      return out;
    };

    const placeHandles = () => {
      rigs = rigsNow();
      const specs: HandleSpec[] = rigs.map((r) => ({
        id: r.id,
        kind: r.kind,
        at: tipOf(r, r.get()),
        dir: r.dir,
        color: r.color,
        place: () => {
          const v = drag?.rig.id === r.id ? drag.value : r.get();
          // a ball being slid sits where the pointer put it, until the hole is read again there
          return { at: drag?.rig.id === r.id && r.kind === "ball" ? drag.A.clone() : tipOf(r, v), dir: r.dir };
        },
      }));
      o.set(specs);
      if (!specs.length) o.clearDrag();
      decorate();
      // the panel says whether there are handles to drag (a fillet whose radius changes along the edge has none)
      const n = rigs.filter((r) => r.id !== "section:at").length;
      if (useToolShown.getState().handles !== n) useToolShown.setState({ handles: n });
    };

    /** A mirror's plane, while the mirror tool is open. */
    const decorate = () => {
      const st = useModelTool.getState();
      const at = drag?.rig.id === "mirror:at" ? drag.value : st.form.mAt;
      const m = onRef.current && st.tool === "mirror" ? mirrorPlane({ sources: sources(), view: rigView() }, st.form.mAxis, at) : null;
      plane.show(m && new THREE.PlaneGeometry(m.w, m.h), m?.matrix);
      scene.invalidate();
    };

    // ---------- dragging a handle ----------

    const rayAt = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), scene.camera);
      return rc.ray;
    };
    const say = (d: Drag) => {
      const failed = onRef.current && useToolShown.getState().state === "failed" && d.rig.id !== "section:at";
      const what = d.slid ? slidWords(d.slid) : `${d.rig.say(d.value)}${d.caught ? ` · ${d.caught.what}` : ""}`;
      const steps = d.rig.only ? "" : stepWords(d.rig.kind === "ring");
      // a hole's distances are typed one way at a time: which, and Tab for the other (said once, as the dot is taken)
      const ways = d.slid ? [d.slid.names[d.which ?? 0], d.slid.names[d.which ? 0 : 1]] : null;
      const typed = d.typed ? `  ⌨ ${d.typed}${ways ? ` for ${ways[0]} · Tab for ${ways[1]}` : ""}` : ways && !d.moved ? ` · type ${ways[0]}, Tab for ${ways[1]}` : "";
      setLive(`${what}${topSay(d.rig, d.value)}${failed ? " · doesn't build" : ""}${steps}${typed}`);
    };
    /** What a size's pill adds of the largest that builds: being found, up to it, or at it. */
    const topSay = (r: Rig, v: number) => {
      if (!r.max) return "";
      const m = r.max();
      const word = r.maxWord ?? "largest";
      if (typeof m === "number") return v >= m - 1e-9 ? ` · the ${word} that builds` : ` · up to ${fmtNum(m, m < 1 ? 2 : 1)}`;
      return m === undefined && finding && finding === largestKey() ? ` · finding the ${word}` : "";
    };
    /** A size's stop at the largest that builds, across the line it runs along (shown first with showAxis). */
    const showTop = (r: Rig) => {
      const m = r.kind === "size" ? r.max?.() : undefined;
      o.showLimit(typeof m === "number" ? (m - (r.base ?? 0)) / (r.scale ?? 1) : null);
    };
    /**
     * The values a size or an arrow catches at as it is dragged: where its tip, or the parts it moves, come level with
     * the faces of the parts round and of their own (sides of their boxes, a section's plane middles and rims too).
     * None for a size that stops at the largest that builds, or one that steps through set values.
     */
    const catchesFor = (d: Drag): Catch[] => {
      const r = d.rig;
      if (r.only || r.max || (r.kind !== "size" && r.kind !== "arrow")) return [];
      const model = useDesign.getState().model;
      const all = [...partMeshes(h.scene)].filter(([, m]) => m.visible).map(([id, m]): [string, DragPart] => {
        const p = model?.parts.find((x) => x.id === id);
        return [id, { mesh: m, data: p ? meshData(p, m) : undefined, label: p?.label ?? id }];
      });
      const src = new Set(sources());
      const own = all.filter(([id]) => src.has(id)).map(([, p]) => p);
      const tool = useModelTool.getState().tool;
      if (r.kind === "arrow" && (tool === "move" || tool === "copy") && r.id.startsWith(`${tool}:`)) {
        // the parts moved (as they stand, an offset of 0) level with those round; a copy with its original too
        const near = nearestParts(own, all.map(([, p]) => p), 40);
        return catchesAlong(own, tool === "copy" ? [...own, ...near] : near, d.D);
      }
      // (a section with nothing picked: every part, the first few dozen)
      const every = all.map(([, p]) => p);
      const parts = own.length ? [...own, ...nearestParts(own, every, 16)] : every.slice(0, 60);
      const at = r.kind === "size" ? d.A : tipOf(r, d.v0);
      return levelsAlong(at, parts, d.D, r.id === "section:at").map((c) => ({ ...c, value: r.kind === "size" ? (r.base ?? 0) + (r.scale ?? 1) * c.value : d.v0 + c.value }));
    };
    const update = (d: Drag, x: number, y: number) => {
      const r = d.rig;
      const typed = d.typed ? evalTyped(d.typed) : null;
      const ray = rayAt(x, y);
      if (r.kind === "ball") {
        const f = d.face;
        const p = f ? planePoint(ray, f.origin, f.normal) : planePoint(ray, d.A, d.D);
        if (!p) return;
        if (f) {
          // measured in from the face's edges, in steps, catching on what lines up; or as typed
          if (d.typed) d.typedAt![d.which!] = typed;
          const s = slideOn(f, p, d.step, mode, 8 * o.pxAt(p), d.typedAt);
          // a flash where it newly caught (once for a rim it is now on the axis of)
          const was = d.slid?.caught ?? [null, null];
          for (const at of new Set(s.caught.filter((c) => c?.at && !was.includes(c)).map((c) => c!.at!))) o.flash(new THREE.Vector3(...at));
          d.slid = s;
          r.slide?.(s.at, true);
          d.A = s.at;
          o.showDims([[s.from[0], s.at], [s.from[1], s.at]], mode === "fine" ? d.step / 10 : mode === "free" ? 0 : d.step);
        } else {
          r.slide?.(p);
          d.A = p;
        }
      } else if (r.kind === "ring") {
        if (typed !== null) d.value = typed;
        else {
          const a = ringAngle(ray, d.A, d.D, d.u!, d.v!);
          if (a === null) return;
          d.value = d.v0 + snapAngle((wrapAngle(a - d.a0!) * 180) / Math.PI, mode, turnStepNow());
        }
        o.showArc(d.A, d.D, d.u!, d.v!, 0, ((d.value - d.v0) * Math.PI) / 180, r.color);
      } else {
        let raw: number;
        if (typed !== null) raw = typed;
        else {
          const s = axisParam(ray, d.A, d.D);
          if (s === null) return;
          raw = r.kind === "arrow" ? d.v0 + (s - d.s0) : (r.base ?? 0) + (r.scale ?? 1) * s;
        }
        // a value typed is taken as it is (a screw size's diameter as the size nearest it)
        d.catches ??= catchesFor(d);
        const reach = 8 * o.pxAt(tipOf(r, d.value)) * (r.kind === "size" ? Math.abs(r.scale ?? 1) : 1);
        const snapped = typed === null && !r.only ? snapValue(raw, d.step, mode, d.catches, reach) : null;
        let v = r.only ? r.only(raw) : snapped ? snapped.value : raw;
        // dragged, it stops at the largest that builds; a bigger one can be typed, to see why not
        const top = typed === null ? r.max?.() : undefined;
        if (typeof top === "number") v = Math.min(v, top);
        d.value = Math.max(r.min ?? -Infinity, v);
        const caught = snapped?.caught && d.value === snapped.value ? snapped.caught : null;
        if (caught?.at && caught !== d.caught) o.flash(new THREE.Vector3(...caught.at));
        d.caught = caught;
        if (r.kind === "size") {
          o.showAxis(d.A, d.D, (d.value - (r.base ?? 0)) / (r.scale ?? 1), d.step / (r.scale ?? 1), r.color);
          showTop(r);
        }
      }
      if (r.kind !== "ball") r.set(Math.round(d.value * 1000) / 1000);
      say(d);
      if (useModelTool.getState().tool === "mirror") decorate();
      scene.invalidate();
    };
    const end = () => {
      drag = null;
      if (h.orbit) h.orbit.enabled = true;
      o.setActive(null);
      o.clearDrag();
      setLive(null);
      placeHandles();
      scene.invalidate();
    };

    const pd = (e: PointerEvent) => {
      if (e.button !== 0 || drag || e.altKey || e.target !== el || !rigs.length) return;
      const ray = rayAt(e.clientX, e.clientY);
      const hit = o.hitHandle(ray);
      const rig = hit && rigs.find((r) => r.id === hit.id);
      if (!rig) return;
      // the press is the handle's: the view doesn't turn and nothing under it is picked
      e.stopImmediatePropagation();
      e.preventDefault();
      mode = snapModeOf(e);
      const v0 = rig.get();
      const A = rig.kind === "size" ? rig.at() : tipOf(rig, v0);
      const D = rig.dir.clone();
      const s0 = axisParam(ray, A, D) ?? 0;
      const [x, y] = [e.clientX, e.clientY];
      const d: Drag = { rig, A, D, s0, v0, value: v0, step: startStep(o.pxAt(A)), typed: "", moved: false, x0: x, y0: y, x, y };
      if (rig.kind === "ring") {
        const b = basisOf(D);
        d.u = b.u;
        d.v = b.v;
        d.a0 = ringAngle(ray, A, D, b.u, b.v) ?? 0;
      }
      if (rig.kind === "ball") {
        // the face it slides on, and how far in from its edges it is now
        d.face = rig.face?.() ?? null;
        d.spot0 = useModelTool.getState().spot;
        d.which = 0;
        d.typedAt = [null, null];
        const f = d.face;
        if (f) {
          d.slid = slideOn(f, A.clone().addScaledVector(f.normal, -A.clone().sub(f.origin).dot(f.normal)), d.step, "free", 0);
          o.showDims([[d.slid.from[0], d.slid.at], [d.slid.from[1], d.slid.at]], d.step);
        }
      }
      drag = d;
      if (h.orbit) h.orbit.enabled = false;
      o.setActive(rig.id);
      say(d);
    };
    const pm = (e: PointerEvent) => {
      const d = drag;
      if (!d) return hover(e);
      d.x = e.clientX;
      d.y = e.clientY;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 3) return;
      d.moved = true;
      mode = snapModeOf(e);
      update(d, e.clientX, e.clientY);
    };
    const pu = (e: PointerEvent) => {
      if (drag && e.button === 0) end();
    };
    const key = (e: KeyboardEvent) => {
      const d = drag;
      const held = d?.rig ?? rigs.find((r) => r.id === o.hoveredId);
      if (held?.more && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "_") && !isTyping(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        held.more(e.key === "+" || e.key === "=" ? 1 : -1);
        if (d) say(d);
        else setLive(held.say(held.get()));
        return;
      }
      // Enter applies the open tool, as its button does: on the model, or letting go of one of its handles
      const apply = onRef.current && !!useModelTool.getState().tool && (!d || d.rig.id !== "section:at");
      if (!d) {
        if (apply && e.key === "Enter" && !isTyping(e.target) && useToolShown.getState().state === "shown") {
          e.preventDefault();
          toolActions.apply?.();
        }
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        if (d.rig.kind !== "ball") d.rig.set(d.v0);
        else if (d.spot0) useModelTool.setState({ spot: d.spot0 });
        return end();
      }
      if (e.key === "Enter") {
        e.stopPropagation();
        e.preventDefault();
        end();
        if (apply) toolActions.apply?.();
        return;
      }
      if (e.key === "Shift" || e.key === "Control" || e.key === "Meta") {
        mode = snapModeOf(e);
        if (d.moved) update(d, d.x, d.y);
        return;
      }
      // [ ] make the steps finer or coarser (kept for the next drag)
      const stepped = d.rig.only ? null : d.rig.kind === "ring" ? turnSteppedBy(e.key) : steppedBy(e.key, d.step);
      if (stepped !== null) {
        e.stopPropagation();
        e.preventDefault();
        if (d.rig.kind !== "ring") d.step = stepped;
        if (d.moved) update(d, d.x, d.y);
        else {
          if (d.rig.kind === "size") o.showAxis(d.A, d.D, (d.value - (d.rig.base ?? 0)) / (d.rig.scale ?? 1), d.step / (d.rig.scale ?? 1), d.rig.color);
          say(d);
        }
        return;
      }
      if (d.rig.kind === "ball") {
        if (!d.face) return;
        // a hole's distances: Tab goes to the other way, keeping what was typed for this one
        if (e.key === "Tab") {
          e.stopPropagation();
          e.preventDefault();
          d.which = d.which ? 0 : 1;
          const t = d.typedAt![d.which];
          d.typed = t === null ? "" : String(t);
          return say(d);
        }
      }
      const next = typedKey(d.typed, e.key);
      if (next === null) return;
      e.stopPropagation();
      e.preventDefault();
      d.typed = next;
      // (a hole's distance wiped out goes back to the pointer's)
      if (d.typedAt && !next) d.typedAt[d.which!] = null;
      d.moved = true;
      update(d, d.x, d.y);
    };

    o.onHover = (id) => {
      if (id && !usePickHover.getState().held) cursorWas.current = el.style.cursor;
      el.style.cursor = id ? "grab" : cursorWas.current;
      usePickHover.setState({ held: !!id });
      if (drag) return;
      const r = id ? rigs.find((x) => x.id === id) : null;
      if (r?.kind === "size") {
        o.showAxis(r.at(), r.dir, (r.get() - (r.base ?? 0)) / (r.scale ?? 1), startStep(o.pxAt(r.at())) / (r.scale ?? 1), r.color);
        showTop(r);
      } else o.clearDrag();
      setLive(r ? r.say(r.get()) + topSay(r, r.get()) : null);
    };

    // ---------- the face or edge under the pointer, and the shape there before the first click ----------

    let hoverRaf = 0;
    let hoverAt: { x: number; y: number } | null = null;
    const clearHover = () => {
      glow.set([]);
      ghost.show(null);
    };
    const hover = (e: PointerEvent) => {
      hoverAt = e.buttons || e.target !== el ? null : { x: e.clientX, y: e.clientY };
      if (!hoverAt) return clearHover();
      if (!hoverRaf)
        hoverRaf = requestAnimationFrame(() => {
          hoverRaf = 0;
          if (hoverAt) hoverTest(hoverAt.x, hoverAt.y);
        });
    };
    const hoverTest = (x: number, y: number) => {
      const st = useModelTool.getState();
      const t = st.tool;
      if (!onRef.current || !t || !PICKS[t] || drag || o.hoveredId) return clearHover();
      const kind = t === "fillet" || t === "chamfer" ? "edge" : "face";
      const s = snapAt(h, x, y, kind);
      const mesh = s && partMeshes(h.scene).get(s.partId);
      if (!s || !mesh) return clearHover();
      const pk = toPick(s);
      const out: GlowGroup[] = [];
      glowOf(pk, mesh, "hover", `tool|${pk.partId}|${pk.range?.[0] ?? pk.at.join(",")}`, out, kind === "edge");
      glow.setColors(el.closest(".viewport")?.getAttribute("data-backdrop") === "light" ? GLOW_LIGHT : GLOW_DARK);
      glow.set(out);
      // before the first click (and after one is applied, for the next): the hole, box or cylinder where it would go
      const face = kind === "face" && s.range ? faceAt(s.data, s.range[0]) : null;
      if ((st.spot && !useToolShown.getState().resting) || !face) return ghost.show(null);
      mesh.updateWorldMatrix(true, false);
      const g = ghostOf(t, st.form, s.local, face.normal, mesh.matrixWorld, worldBox(mesh));
      if (!g) return ghost.show(null);
      const geo = g.shape === "box" ? new THREE.BoxGeometry(g.size[0], g.size[1], g.size[2]) : new THREE.CylinderGeometry(g.size[0] / 2, g.size[0] / 2, g.size[1], 40, 1, !!g.open);
      ghost.show(geo, g.matrix);
    };

    /** The plane a sketch would start on, while the button that starts it is under the pointer. */
    const showSketchPlane = (p: ReturnType<typeof usePeek.getState>["plane"]) => {
      if (!p || !freeRef.current) return sketchPlane.show(null);
      const n = new THREE.Vector3(...p.normal).normalize();
      // a hair off the face, so it is not lost in it
      const at = new THREE.Vector3(...p.point).addScaledVector(n, 0.02);
      const m = new THREE.Matrix4().compose(at, new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n), new THREE.Vector3(1, 1, 1));
      sketchPlane.show(new THREE.PlaneGeometry(p.size, p.size), m, gridLines(p.size));
      scene.invalidate();
    };

    // for app checks: the handles there are, the one held, and the handle a point on the page reaches
    if (import.meta.env.DEV)
      Object.assign(window as unknown as Record<string, unknown>, {
        __kerfTools: { rigs: () => rigs.map((r) => r.id), dragging: () => drag?.rig.id ?? null, hitAt: (x: number, y: number) => o.hitHandle(rayAt(x, y))?.id ?? null },
      });
    window.addEventListener("pointerdown", pd, true);
    window.addEventListener("pointermove", pm);
    window.addEventListener("pointerup", pu);
    window.addEventListener("keydown", key, true);
    const leave = () => clearHover();
    el.addEventListener("pointerleave", leave);

    // a tool just applied rests until it is changed
    const wake = () => {
      if (useToolShown.getState().resting) useToolShown.setState({ resting: false });
    };
    const unsubs = [
      useModelTool.subscribe((s, was) => {
        if (s.tool !== was.tool || s.spot !== was.spot || s.form !== was.form) wake();
        if (s.tool !== was.tool || s.spot !== was.spot) {
          clearHover();
          if (s.tool !== was.tool) {
            plan = null;
            if (drag) end();
          }
        }
        if (s.tool !== was.tool || s.spot !== was.spot || s.form !== was.form) {
          refresh();
          if (!drag) placeHandles();
          else if (s.tool === "mirror") decorate();
        }
      }),
      useView.subscribe((s, was) => {
        if (s.selected !== was.selected) {
          wake();
          refresh();
        }
        if (s.selected !== was.selected && !drag) placeHandles();
        // the view takes a new section on its next render: its arrow goes on after that
        if (s.section !== was.section && !drag) requestAnimationFrame(() => !drag && placeHandles());
      }),
      useDesign.subscribe((s, was) => {
        if (s.source !== was.source) {
          srcVersion++;
          plans.clear();
          found.clear();
          refresh();
          if (!drag) placeHandles();
        }
      }),
      useToolShown.subscribe((s, was) => {
        if (s.resting !== was.resting) {
          refresh();
          if (!drag) placeHandles();
        }
      }),
      usePeek.subscribe((s, was) => {
        if (s.src !== was.src) {
          refresh();
          if (!drag) placeHandles();
        }
        if (s.plane !== was.plane) showSketchPlane(s.plane);
      }),
    ];
    kick.current = () => {
      if (!freeRef.current && drag) end();
      clearHover();
      refresh();
      placeHandles();
      showSketchPlane(usePeek.getState().plane);
    };
    refresh();
    placeHandles();

    return () => {
      kick.current = null;
      for (const u of unsubs) u();
      live.cancel?.();
      cancelAnimationFrame(hoverRaf);
      window.removeEventListener("pointerdown", pd, true);
      window.removeEventListener("pointermove", pm);
      window.removeEventListener("pointerup", pu);
      window.removeEventListener("keydown", key, true);
      el.removeEventListener("pointerleave", leave);
      if (drag) end();
      for (const x of overlays) scene.removeOverlay(x);
      o.dispose();
      preview.dispose();
      glow.dispose();
      ghost.dispose();
      plane.dispose();
      sketchPlane.dispose();
      setHandles(null);
      usePickHover.setState({ held: false });
      useToolShown.setState({ state: "off", why: undefined });
    };
  }, [scene, host]);

  return live ? (
    <div className="hd-pills">
      <LivePill text={live} overlay={handles} />
    </div>
  ) : null;
}
