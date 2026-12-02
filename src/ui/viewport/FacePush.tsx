// Pushing and pulling a face on the model. While faces are being picked, a flat face under the pointer gets an arrow
// standing out of it; dragging the arrow pushes the face out or pulls it in, catching level with the flat faces of
// its own part and the parts round it, with the solid it would add (or take away) drawn as it goes. The value shows
// beside the arrow (type a number for an exact one, Enter to finish, Esc to put it back) and one edit is written on
// release, the same push_pull the pick card's button writes. A picked face pushed this way takes the other picked
// faces with it.

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { useDesign } from "../../core/engine";
import type { MeshData } from "../../kernel/build";
import { fmtNum } from "../../lang/values";
import { picksByBlock, selectorFor, usePicks, type Pick } from "../../app/picks";
import { directPicked } from "../../app/quickRun";
import { toast } from "../../app/ui";
import { SIZE_COLOR, axisParam, evalTyped, snapModeOf, snapValue, typedKey, type Catch, type SnapMode } from "../../app/handleMath";
import { startStep, stepWords, steppedBy } from "./stepKeys";
import { useModelTool } from "../../app/modelTool";
import { useSketch } from "../sketch/session";
import { HandleOverlay } from "./handleOverlay";
import { LivePill } from "./HandlesLayer";
import { faceAt, faceOutline, type FaceFact } from "./edgeFacts";
import { levelsAlong, nearestParts, type DragPart } from "./dragSnaps";
import { meshData, partMeshes, useMeasure } from "./MeasureTool";
import { useMatePick, usePickHover, type PickHost } from "./PickLayer";
import type { SceneController } from "./scene";

/** How long the arrow stays once the pointer has left its face, to be reached. */
const LINGER_MS = 700;

/** The face the arrow is on. */
interface Target {
  pick: Pick;
  data: MeshData;
  face: FaceFact;
  /** where on it the arrow stands (where the pointer came onto it), in its part's frame */
  at: THREE.Vector3;
  mesh: THREE.Mesh;
  block: string;
  label: string;
  /** a part made in this design or an imported file: its faces can be changed */
  editable: boolean;
}

interface PushDrag {
  t: Target;
  /** the faces that go: the one dragged, or all the picked faces when it is one of them */
  picks: Pick[];
  A: THREE.Vector3;
  D: THREE.Vector3;
  s0: number;
  step: number;
  catches: Catch[];
  caught: Catch | null;
  value: number;
  typed: string;
  moved: boolean;
  x0: number;
  y0: number;
  /** the pointer now */
  x: number;
  y: number;
}

const PRISM_VERT = /* glsl */ `
attribute float lift;
uniform vec3 uN;
uniform float uBy;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position + uN * uBy * lift, 1.0);
}`;
const PRISM_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
void main() {
  gl_FragColor = vec4(uColor, uAlpha);
}`;
const OUT_COLOR = 0x7fd8ff;
const IN_COLOR = 0xff5a6a;

/**
 * The solid a push adds or a pull takes away, made once for a face: its triangles and its outline twice, once on the
 * face and once lifted (by `lift`, which the shader moves along the face's normal by the push), joined by walls.
 */
class Prism {
  readonly group = new THREE.Group();
  private fill: THREE.ShaderMaterial;
  private lines: THREE.ShaderMaterial;
  private geos: THREE.BufferGeometry[] = [];

  constructor(d: MeshData, f: FaceFact) {
    this.group.matrixAutoUpdate = false;
    const uniforms = () => ({ uN: { value: f.normal.clone() }, uBy: { value: 0 }, uColor: { value: new THREE.Color(OUT_COLOR) }, uAlpha: { value: 0.2 } });
    const opts = { vertexShader: PRISM_VERT, fragmentShader: PRISM_FRAG, transparent: true, depthTest: false, depthWrite: false };
    this.fill = new THREE.ShaderMaterial({ ...opts, uniforms: uniforms(), side: THREE.DoubleSide });
    this.lines = new THREE.ShaderMaterial({ ...opts, uniforms: uniforms() });
    this.lines.uniforms.uAlpha.value = 0.85;
    const I = d.indices;
    const P = d.positions;
    const outline = faceOutline(d, f.index);
    const sides = outline.length / 6;
    // the moved face, then the walls: two triangles for each side of the outline
    const pos = new Float32Array((f.count + sides * 6) * 3);
    const lift = new Float32Array(f.count + sides * 6);
    for (let i = 0; i < f.count; i++) {
      pos.set(P.subarray(I[f.start + i] * 3, I[f.start + i] * 3 + 3), i * 3);
      lift[i] = 1;
    }
    for (let k = 0; k < sides; k++) {
      const o = k * 6;
      const at = (f.count + k * 6) * 3;
      const a = outline.subarray(o, o + 3);
      const b = outline.subarray(o + 3, o + 6);
      const quad = [a, b, b, a, b, a];
      const up = [0, 0, 1, 0, 1, 1];
      for (let j = 0; j < 6; j++) {
        pos.set(quad[j], at + j * 3);
        lift[f.count + k * 6 + j] = up[j];
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("lift", new THREE.BufferAttribute(lift, 1));
    // the outline where the face was and where it goes
    const lp = new Float32Array(outline.length * 2);
    const ll = new Float32Array((outline.length / 3) * 2);
    lp.set(outline, 0);
    lp.set(outline, outline.length);
    ll.fill(1, outline.length / 3);
    const gl = new THREE.BufferGeometry();
    gl.setAttribute("position", new THREE.BufferAttribute(lp, 3));
    gl.setAttribute("lift", new THREE.BufferAttribute(ll, 1));
    this.geos.push(g, gl);
    const mesh = new THREE.Mesh(g, this.fill);
    const edges = new THREE.LineSegments(gl, this.lines);
    mesh.renderOrder = 860;
    edges.renderOrder = 861;
    mesh.frustumCulled = edges.frustumCulled = false;
    this.group.add(mesh, edges);
  }

  /** Out (positive) or in, by mm along the face's normal; placed where its part is drawn. */
  show(by: number, world: THREE.Matrix4) {
    const col = by >= 0 ? OUT_COLOR : IN_COLOR;
    for (const m of [this.fill, this.lines]) {
      m.uniforms.uBy.value = by;
      (m.uniforms.uColor.value as THREE.Color).set(col);
    }
    this.group.matrix.copy(world);
    this.group.matrixWorld.copy(world);
    this.group.visible = Math.abs(by) > 1e-6;
  }

  dispose() {
    this.group.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.fill.dispose();
    this.lines.dispose();
  }
}

/** A flat face under the pointer, as something the arrow can stand on. */
function targetOf(p: Pick | null, host: PickHost): Target | null {
  if (!p || p.kind !== "face" || !p.data || !p.range) return null;
  const face = faceAt(p.data, p.range[0]);
  if (!face || !face.flat) return null;
  const mesh = partMeshes(host.scene).get(p.partId);
  const model = useDesign.getState().model;
  const g = picksByBlock(model, [p])[0];
  if (!mesh || !g) return null;
  const editable = g.local || !!model?.parts.find((q) => q.name === g.block)?.imported;
  return { pick: p, data: p.data, face, at: new THREE.Vector3(...p.at), mesh, block: g.block, label: g.label, editable };
}

/** Where the face's arrow stands, in the world, as its part is drawn now. */
function arrowOf(t: Target): { at: THREE.Vector3; dir: THREE.Vector3 } {
  t.mesh.updateWorldMatrix(true, false);
  return { at: t.at.clone().applyMatrix4(t.mesh.matrixWorld), dir: t.face.normal.clone().transformDirection(t.mesh.matrixWorld) };
}

export function FacePush({ host, scene }: { host: () => PickHost | null; scene: SceneController }) {
  const filter = usePicks((s) => s.filter);
  const box = usePicks((s) => s.box);
  const measureOn = useMeasure((s) => s.on);
  const sketching = useSketch((s) => !!s.active || s.picking);
  // a modelling tool's clicks pick where it works, and a mate's pick its two faces: no arrow to catch them
  const toolOpen = useModelTool((s) => !!s.tool);
  const mating = useMatePick((s) => s.on);
  const on = filter === "face" && !box && !measureOn && !sketching && !toolOpen && !mating;
  const [live, setLive] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<HandleOverlay | null>(null);
  const cursorWas = useRef("");

  // the arrow's own overlay, for as long as the view lasts
  useEffect(() => {
    const o = new HandleOverlay({ camera: scene.camera, canvas: scene.renderer.domElement, invalidate: () => scene.invalidate() });
    o.onHover = (id) => {
      const c = scene.renderer.domElement;
      if (id && !usePickHover.getState().held) cursorWas.current = c.style.cursor;
      c.style.cursor = id ? "grab" : cursorWas.current;
      usePickHover.setState({ held: !!id });
    };
    o.set([]);
    scene.addOverlay(o);
    setOverlay(o);
    return () => {
      scene.removeOverlay(o);
      o.dispose();
      setOverlay(null);
      usePickHover.setState({ held: false });
    };
  }, [scene]);

  useEffect(() => {
    const o = overlay;
    const h = host();
    if (!on || !o || !h) {
      o?.set([]);
      return;
    }
    const el = h.canvas;
    let target: Target | null = null;
    let linger = 0;
    let drag: PushDrag | null = null;
    let prism: { t: Target; p: Prism } | null = null;
    let mode: SnapMode = "step";

    const show = (t: Target | null) => {
      window.clearTimeout(linger);
      linger = 0;
      target = t;
      if (!t) return o.set([]);
      const a = arrowOf(t);
      o.set([
        {
          id: "push",
          kind: "size",
          at: a.at,
          dir: a.dir,
          color: SIZE_COLOR,
          off: !t.editable,
          place: () => {
            const now = arrowOf(t);
            return drag && drag.t === t ? { at: now.at.addScaledVector(now.dir, drag.value), dir: now.dir } : now;
          },
        },
      ]);
    };
    // the face under the pointer changed: the arrow goes to a flat one at once, and stays a while for the pointer to
    // reach it when it leaves (or for good while the pointer is on it)
    const onHover = (p: Pick | null) => {
      if (drag) return;
      const t = targetOf(p, h);
      if (t) return target && t.pick.partId === target.pick.partId && t.face.index === target.face.index && t.data === target.data ? undefined : show(t);
      if (!target || linger) return;
      const wait = () => {
        linger = 0;
        if (o.hoveredId === "push" || drag) linger = window.setTimeout(wait, LINGER_MS);
        else show(null);
      };
      linger = window.setTimeout(wait, LINGER_MS);
    };
    onHover(usePickHover.getState().hover);
    const unsub = usePickHover.subscribe((s, was) => s.hover !== was.hover && onHover(s.hover));

    const rayAt = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), scene.camera);
      return rc.ray;
    };
    const say = (d: PushDrag) => {
      const v = d.value;
      const what = Math.abs(v) < 1e-9 ? "Drag out to push, in to pull" : `${v > 0 ? "Push" : "Pull"} ${fmtNum(Math.abs(v), 2)} mm`;
      const many = d.picks.length > 1 ? ` (${d.picks.length} faces)` : "";
      setLive(`${what}${many}${d.caught ? ` · ${d.caught.what}` : ""}${stepWords()}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
    };
    const update = (d: PushDrag, x: number, y: number) => {
      const typed = d.typed ? evalTyped(d.typed) : null;
      let caught: Catch | null = null;
      if (typed !== null) d.value = typed;
      else {
        const s = axisParam(rayAt(x, y), d.A, d.D);
        if (s !== null) {
          const r = snapValue(s - d.s0, d.step, mode, d.catches, 8 * o.pxAt(d.A));
          d.value = r.value;
          caught = r.caught;
        }
      }
      if (caught && caught !== d.caught && caught.at) o.flash(new THREE.Vector3(...caught.at));
      d.caught = caught;
      o.showAxis(d.A, d.D, d.value, d.step, SIZE_COLOR);
      if (prism) prism.p.show(d.value, d.t.mesh.matrixWorld);
      say(d);
      scene.invalidate();
    };
    const end = () => {
      drag = null;
      if (h.orbit) h.orbit.enabled = true;
      o.clearDrag();
      o.setActive(null);
      prism?.p.dispose();
      prism = null;
      setLive(null);
      scene.invalidate();
    };
    const finish = (d: PushDrag) => {
      end();
      const by = Math.round(d.value * 1000) / 1000;
      if (!d.moved || Math.abs(by) < 1e-6) return;
      const groups = picksByBlock(useDesign.getState().model, d.picks).map((g) => ({ block: g.block, faces: selectorFor(g.picks), count: g.picks.length }));
      const res = directPicked({ k: "push_pull", by }, groups);
      if (!res.ok) return toast({ kind: "warn", title: res.why }, 7000);
      toast({ kind: "success", title: res.title }, 4000);
      show(null);
      void res.built.then((err) => err && toast({ kind: "warn", title: "That push doesn't build: undo (Ctrl+Z) to take it back", detail: err }, 12000));
    };

    const pd = (e: PointerEvent) => {
      if (e.button !== 0 || drag || e.altKey || e.target !== el || !target) return;
      const ray = rayAt(e.clientX, e.clientY);
      const hit = o.hitHandle(ray);
      if (!hit || hit.id !== "push") return;
      // the press is the arrow's: the view doesn't turn and the face under it is not picked
      e.stopImmediatePropagation();
      e.preventDefault();
      const t = target;
      if (!t.editable) return toast({ kind: "info", title: `${t.label} is a library part: only parts made in this design and imported files can be pushed and pulled` }, 5000);
      const { at: A, dir: D } = arrowOf(t);
      const picked = usePicks.getState().picks;
      const mine = picked.some((q) => q.kind === "face" && q.partId === t.pick.partId && q.range?.[0] === t.pick.range?.[0] && q.data === t.data);
      const faces = mine ? picked.filter((q) => q.kind === "face") : [t.pick];
      // what the face can come level with: the flat faces of its own part and of the parts nearest it
      const model = useDesign.getState().model;
      const toDrag = (id: string, mesh: THREE.Mesh): DragPart => {
        const p = model?.parts.find((q) => q.id === id);
        return { mesh, data: p ? meshData(p, mesh) : undefined, label: p?.label ?? id };
      };
      const all = [...partMeshes(h.scene)].filter(([, m]) => m.visible).map(([id, m]) => toDrag(id, m));
      const own = all.find((p) => p.mesh === t.mesh) ?? toDrag(t.pick.partId, t.mesh);
      const catches = levelsAlong(A, [own, ...nearestParts([own], all, 16)], D);
      mode = snapModeOf(e);
      const s0 = axisParam(ray, A, D) ?? 0;
      drag = { t, picks: faces, A, D, s0, step: startStep(o.pxAt(A)), catches, caught: null, value: 0, typed: "", moved: false, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY };
      prism = { t, p: new Prism(t.data, t.face) };
      o.object.add(prism.p.group);
      if (h.orbit) h.orbit.enabled = false;
      o.setActive("push");
      say(drag);
    };
    const pm = (e: PointerEvent) => {
      const d = drag;
      if (!d) return;
      d.x = e.clientX;
      d.y = e.clientY;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 3) return;
      d.moved = true;
      mode = snapModeOf(e);
      update(d, e.clientX, e.clientY);
    };
    const pu = (e: PointerEvent) => {
      if (drag && e.button === 0) finish(drag);
    };
    const key = (e: KeyboardEvent) => {
      const d = drag;
      if (!d) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        return end();
      }
      if (e.key === "Enter") {
        e.stopPropagation();
        e.preventDefault();
        d.moved = true;
        return finish(d);
      }
      if (e.key === "Shift" || e.key === "Control" || e.key === "Meta") {
        mode = snapModeOf(e);
        if (d.moved) update(d, d.x, d.y);
        return;
      }
      // [ and ]: finer or coarser steps
      const stepped = steppedBy(e.key, d.step);
      if (stepped !== null) {
        e.stopPropagation();
        e.preventDefault();
        d.step = stepped;
        return update(d, d.x, d.y);
      }
      const next = typedKey(d.typed, e.key);
      if (next === null) return;
      e.stopPropagation();
      e.preventDefault();
      d.typed = next;
      d.moved = true;
      update(d, d.x, d.y);
    };
    window.addEventListener("pointerdown", pd, true);
    window.addEventListener("pointermove", pm);
    window.addEventListener("pointerup", pu);
    window.addEventListener("keydown", key, true);
    return () => {
      unsub();
      window.clearTimeout(linger);
      window.removeEventListener("pointerdown", pd, true);
      window.removeEventListener("pointermove", pm);
      window.removeEventListener("pointerup", pu);
      window.removeEventListener("keydown", key, true);
      if (drag) end();
      o.set([]);
      usePickHover.setState({ held: false });
    };
  }, [on, overlay, host, scene]);

  return live ? (
    <div className="hd-pills">
      <LivePill text={live} overlay={overlay} />
    </div>
  ) : null;
}
