// Fillet and chamfer on the model. While edges of parts made in this design are picked, the result shows on the model
// before it is made: with the pick card's Fillet or Chamfer under the pointer, while its size is typed, or while the
// radius arrow is held. The arrow lies across a face from the first picked edge, its foot where the round begins; it
// is dragged for the size, along a line marked at each step from the edge, with a stop at the largest size that
// builds (found in the background as soon as the edges are picked), and the size is made on release. A size that
// doesn't build makes the edges at fault pulse red, and the card says why and offers the largest that does. Made, the
// result stays on screen until the part's own new mesh is there, so it never goes back to sharp edges in between.

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { meshes, useDesign } from "../../core/engine";
import { anchorOf, clearPicks, picksByBlock, usePicks, type Pick } from "../../app/picks";
import { realSource } from "../../app/project";
import { roundPicked } from "../../app/quickRun";
import { toast } from "../../app/ui";
import { SIZE_COLOR, axisParam, evalTyped, snapModeOf, snapValue, typedKey, type Catch, type SnapMode } from "../../app/handleMath";
import { startStep, stepWords, steppedBy } from "./stepKeys";
import { faultyEdges, largestRound, roundActions, roundTrial, triedAlready, tryRound, useRound, type Live, type RoundGroup, type RoundKind, type RoundTrial, type Tried } from "../../app/roundTrial";
import { fmtNum } from "../../lang/values";
import { useSketch } from "../sketch/session";
import { HandleOverlay } from "./handleOverlay";
import { LivePill } from "./HandlesLayer";
import { bendOf, edgeAt, outwardOf } from "./edgeFacts";
import { partMeshes, useMeasure } from "./MeasureTool";
import { glowKey, usePickHover, type PickHost } from "./PickLayer";
import { ToolPreview } from "./toolPreview";
import type { SceneController } from "./scene";

/** The colour of the stop at the largest size that builds. */
const LIMIT_COLOR = 0xffb547;
/** How long after the picks change the design is read with the fillet in it, ms. */
const SETTLE_MS = 140;
/** How long after a size fails the edges at fault are looked for (not while the size is still moving), ms. */
const FAULT_WAIT_MS = 260;
/** Longest the result of a fillet just made stays up waiting for the part's new mesh, ms. */
const HOLD_MS = 6000;

/** The picked edges by part, as the fillet is written for them, and whether every part can take one. */
function edgeGroups(picks: readonly Pick[]): { groups: RoundGroup[]; edges: Pick[]; ok: boolean } {
  const edges = picks.filter((p) => p.kind === "edge");
  const gs = picksByBlock(useDesign.getState().model, edges);
  return { groups: gs.map((g) => ({ block: g.block, edges: g.picks.map((p) => anchorOf("edge", p.at, p.range, p.data)) })), edges, ok: gs.length > 0 && gs.every((g) => g.local) };
}

const fmt = (r: number) => fmtNum(r, r < 1 ? 2 : 1);
export const roundWord = (kind: RoundKind) => (kind === "fillet" ? "Fillet" : "Chamfer");

/** The arrow's edge: the first picked edge, with the way out of the solid from its middle. */
interface ArrowEdge {
  pick: Pick;
  mid: THREE.Vector3;
  out: THREE.Vector3;
  mesh: THREE.Mesh;
}

interface RoundDrag {
  e: ArrowEdge;
  kind: RoundKind;
  /** the edge's middle and the way out, in the world: the size is the distance along it */
  A: THREE.Vector3;
  D: THREE.Vector3;
  s0: number;
  r0: number;
  step: number;
  value: number;
  caught: Catch | null;
  typed: string;
  moved: boolean;
  x0: number;
  y0: number;
  x: number;
  y: number;
}

export function RoundLayer({ host, scene }: { host: () => PickHost | null; scene: SceneController }) {
  const filter = usePicks((s) => s.filter);
  const box = usePicks((s) => s.box);
  const measureOn = useMeasure((s) => s.on);
  const sketching = useSketch((s) => !!s.active || s.picking);
  const on = filter === "edge" && !box && !measureOn && !sketching;
  const [live, setLive] = useState<string | null>(null);
  const [handles, setHandles] = useState<HandleOverlay | null>(null);
  const cursorWas = useRef("");
  // whether the arrow may show (edges being picked), read as it is placed; and how to place it again
  const onRef = useRef(on);
  onRef.current = on;
  const placeArrow = useRef<(() => void) | null>(null);
  useEffect(() => placeArrow.current?.(), [on]);

  useEffect(() => {
    const h = host();
    if (!h) return;
    const preview = new ToolPreview({ invalidate: () => scene.invalidate(), changed: () => scene.overlaysChanged() }, "round preview");
    const o = new HandleOverlay({ camera: scene.camera, canvas: scene.renderer.domElement, invalidate: () => scene.invalidate() });
    o.set([]);
    scene.addOverlay(preview);
    scene.addOverlay(o);
    setHandles(o);
    const el = h.canvas;

    // ---------- the trial: the design read once with the fillet in it, for the picks as they are ----------

    let trial: RoundTrial | null = null;
    let trialKey = "";
    let settle = 0;
    let search: { kind: RoundKind; live: Live; stop: boolean } | null = null;
    let fault: { timer: number; live: Live; stop: boolean } | null = null;
    // the preview: the size wanted now, and the try under way
    let want: { kind: RoundKind; r: number } | null = null;
    let trying = false;
    const previewLive: Live = {};
    // a fillet just made: its result stays up until the parts' new meshes are there
    let hold: { blocks: string[]; before: Set<string>; until: number } | null = null;
    let drag: RoundDrag | null = null;
    let arrowSet = false;
    let mode: SnapMode = "step";

    const stopSearch = () => {
      if (!search) return;
      search.stop = true;
      search.live.cancel?.();
      search = null;
    };
    const stopFault = () => {
      if (!fault) return;
      window.clearTimeout(fault.timer);
      fault.stop = true;
      fault.live.cancel?.();
      fault = null;
    };

    /** The largest size that builds, for this kind, if not known or being found: up to the parts' smallest side. */
    const findLargest = (kind: RoundKind) => {
      const t = trial;
      if (!t || useRound.getState().max[kind] !== undefined || search?.kind === kind) return;
      stopSearch();
      let hi = Infinity;
      for (const p of t.parts)
        for (const c of copiesOf(p.block)) {
          const g = c.mesh.geometry;
          if (!g.boundingBox) g.computeBoundingBox();
          const s = g.boundingBox!.getSize(new THREE.Vector3());
          hi = Math.min(hi, s.x, s.y, s.z);
        }
      if (!Number.isFinite(hi) || hi <= 0) hi = 50;
      const s = { kind, live: {} as Live, stop: false };
      search = s;
      void largestRound(t, kind, Math.round(hi * 100) / 100, () => !s.stop && trial === t, s.live).then((max) => {
        if (s.stop || trial !== t) return;
        search = null;
        useRound.setState((st) => ({ max: { ...st.max, [kind]: max } }));
        refreshArrow();
      });
    };

    /** The picks or the design changed: read the design with the fillet in it again, if it is for other edges now. */
    const refresh = () => {
      window.clearTimeout(settle);
      settle = 0;
      const { groups, edges, ok } = edgeGroups(usePicks.getState().picks);
      const key = ok ? edges.map(glowKey).sort().join(";") : "";
      if (key === trialKey && (!trial || trial.src === realSource())) return;
      trialKey = key;
      trial = null;
      stopSearch();
      stopFault();
      previewLive.cancel?.();
      useRound.setState({ key, max: {}, failed: null, shown: null });
      if (!hold) showResult(null);
      if (key) {
        const t = roundTrial(groups);
        if ("why" in t) trialKey = `${key}#${t.why}`;
        else {
          trial = t;
          findLargest(useRound.getState().kind);
          if (want) wantPreview(want);
        }
      }
      refreshArrow();
    };
    const later = () => {
      window.clearTimeout(settle);
      settle = window.setTimeout(refresh, SETTLE_MS);
    };

    // ---------- what the model shows ----------

    /** Every copy in the view of a part block. */
    const copiesOf = (block: string): { id: string; mesh: THREE.Mesh }[] => {
      const model = useDesign.getState().model;
      const ids = new Set(model?.parts.filter((p) => p.name === block).map((p) => p.id));
      return [...partMeshes(h.scene)].filter(([id]) => ids.has(id)).map(([id, mesh]) => ({ id, mesh }));
    };

    const showResult = (res: Tried | null) => {
      if (!res || !res.ok) {
        preview.show(null);
        useRound.setState({ covered: [] });
        return;
      }
      const parts = res.parts.map((p) => ({ copies: copiesOf(p.block), mesh: p.stage.mesh, changedFrom: p.stage.changedFrom }));
      preview.show(parts);
      useRound.setState({ covered: parts.flatMap((p) => p.copies.map((c) => c.id)) });
    };

    /** A size tried: its result on the model, or the failure said and, a moment later, the edges at fault found. */
    const present = (w: { kind: RoundKind; r: number }, res: Tried) => {
      if (hold) return;
      showResult(res);
      if (res.ok) {
        stopFault();
        useRound.setState({ shown: { ...w, state: "shown" }, failed: null });
        return;
      }
      useRound.setState((s) => ({ shown: { ...w, state: "failed" }, failed: s.failed?.kind === w.kind && s.failed.r === w.r ? s.failed : { ...w, why: res.why, picks: [], alone: true } }));
      if (useRound.getState().failed?.picks.length) return;
      stopFault();
      const t = trial;
      const f = { timer: 0, live: {} as Live, stop: false };
      fault = f;
      f.timer = window.setTimeout(async () => {
        if (!t) return;
        const bad = await faultyEdges(t, w.kind, w.r, () => !f.stop && trial === t, 16, f.live);
        if (f.stop || trial !== t || !bad) return;
        const picks = usePicks.getState().picks.filter((p) => p.kind === "edge");
        const model = useDesign.getState().model;
        const keys: string[] = [];
        for (const b of bad)
          for (const p of picks) {
            if (model?.parts.find((q) => q.id === p.partId)?.name !== b.block) continue;
            const a = anchorOf("edge", p.at, p.range, p.data);
            if (b.edges.some((x) => Math.hypot(x[0] - a[0], x[1] - a[1], x[2] - a[2]) < 2e-3)) keys.push(glowKey(p));
          }
        fault = null;
        useRound.setState((s) => (s.failed && s.failed.kind === w.kind && s.failed.r === w.r ? { failed: { ...s.failed, picks: keys, alone: bad.every((x) => x.alone) } } : s));
      }, FAULT_WAIT_MS);
    };

    /** Show the result at a size (or none): at once if tried before, else when the kernel has it. */
    const wantPreview = (w: { kind: RoundKind; r: number } | null) => {
      want = w;
      if (!w || !trial || !(w.r > 0)) {
        if (!hold) showResult(null);
        useRound.setState({ shown: null });
        return;
      }
      const known = triedAlready(trial, w.kind, w.r);
      if (known) return present(w, known);
      useRound.setState({ shown: { ...w, state: "trying" } });
      if (!trying) void run();
    };
    const run = async () => {
      trying = true;
      try {
        for (;;) {
          const w = want;
          const t = trial;
          if (!w || !t) break;
          const res = await tryRound(t, w.kind, w.r, previewLive);
          if (!res || trial !== t || !want) break;
          // shown even when the size has moved on meanwhile (a drag): the newest result there is, then the newest
          // size
          present(w, res);
          if (want.kind === w.kind && want.r === w.r) break;
          const known = triedAlready(t, want.kind, want.r);
          if (known) {
            present(want, known);
            break;
          }
        }
      } finally {
        trying = false;
      }
    };

    /** Make it at this size on the picked edges, once tried; a size that doesn't build is not made. */
    const make = async (kind: RoundKind, r: number) => {
      const { groups, ok } = edgeGroups(usePicks.getState().picks);
      if (!ok) return void toast({ kind: "warn", title: "Only parts made in this design can be rounded" });
      if (!(r > 0)) return void toast({ kind: "warn", title: `Give the ${kind} a size in mm` });
      if (!trial || trial.src !== realSource()) refresh();
      const t = trial;
      if (t) {
        const res = triedAlready(t, kind, r) ?? (await tryRound(t, kind, r));
        if (!res || trial !== t) return;
        if (!res.ok) {
          want = { kind, r };
          present(want, res);
          const max = useRound.getState().max[kind];
          toast({ kind: "warn", title: `A ${fmt(r)} mm ${kind} doesn't build here`, detail: max ? `The largest that builds is ${fmt(max)} mm.` : res.why }, 7000);
          return;
        }
      }
      const blocks = groups.map((g) => g.block);
      const before = new Set(useDesign.getState().model?.parts.filter((p) => blocks.includes(p.name)).map((p) => p.hash));
      const out = roundPicked(kind, r, groups);
      if (!out.ok) return void toast({ kind: "warn", title: out.why });
      toast({ kind: "success", title: out.title });
      // the result stays up until the parts are built again
      if (t && preview.showing && want?.kind === kind && want.r === r) hold = { blocks, before, until: performance.now() + HOLD_MS };
      want = null;
      useRound.setState({ preview: null });
      clearPicks();
      void out.built.then((err) => {
        release();
        if (err) toast({ kind: "warn", title: `The ${kind} doesn't build`, detail: err }, 9000);
      });
    };
    roundActions.make = make;

    /** The result of a fillet just made goes once the parts' new meshes are there (or it has waited long enough). */
    const release = () => {
      if (!hold) return;
      hold = null;
      showResult(null);
    };
    const checkHold = () => {
      if (!hold) return;
      const model = useDesign.getState().model;
      const h0 = hold;
      const ready = h0.blocks.every((b) => model?.parts.filter((p) => p.name === b).every((p) => !h0.before.has(p.hash) && meshes.get(p.hash)?.preview));
      if (ready || performance.now() > hold.until) requestAnimationFrame(() => requestAnimationFrame(release));
    };

    // ---------- the radius arrow ----------

    const arrowEdge = (): ArrowEdge | null => {
      if (!onRef.current || !trial) return null;
      const p = usePicks.getState().picks.find((q) => q.kind === "edge" && q.data && q.range);
      if (!p?.data || !p.range) return null;
      const e = edgeAt(p.data, p.range[0]);
      const mesh = partMeshes(h.scene).get(p.partId);
      if (!e || !mesh) return null;
      // across the face that shows the longer on screen, square to the edge: the arrow lies on it, its foot where the
      // round or bevel begins (for faces square to each other); out between the faces where there is no such face
      const across = bendOf(p.data, e).across;
      let out = outwardOf(p.data, e);
      if (across) {
        mesh.updateWorldMatrix(true, false);
        const c = h.canvas;
        const A = e.mid.clone().applyMatrix4(mesh.matrixWorld).project(scene.camera);
        const onScreen = (v: THREE.Vector3) => {
          const B = e.mid.clone().add(v).applyMatrix4(mesh.matrixWorld).project(scene.camera);
          return Math.hypot((B.x - A.x) * c.clientWidth, (B.y - A.y) * c.clientHeight);
        };
        out = onScreen(across[0]) >= onScreen(across[1]) ? across[0] : across[1];
      }
      if (!out) return null;
      return { pick: p, mid: e.mid.clone(), out: out.clone(), mesh };
    };
    const world = (e: ArrowEdge) => {
      e.mesh.updateWorldMatrix(true, false);
      return { A: e.mid.clone().applyMatrix4(e.mesh.matrixWorld), D: e.out.clone().transformDirection(e.mesh.matrixWorld) };
    };
    const sizeNow = () => {
      const r = Number(useRound.getState().size);
      return r > 0 ? r : 1;
    };
    let arrow: ArrowEdge | null = null;
    const refreshArrow = () => {
      const e = arrowEdge();
      arrow = e;
      if (!e) {
        if (arrowSet) {
          o.set([]);
          o.clearDrag();
        }
        arrowSet = false;
        return;
      }
      arrowSet = true;
      o.set([
        {
          id: "round",
          kind: "size",
          at: world(e).A,
          dir: world(e).D,
          color: SIZE_COLOR,
          place: () => {
            const w = world(e);
            const r = drag && drag.e === e ? drag.value : sizeNow();
            return { at: w.A.addScaledVector(w.D, r), dir: w.D };
          },
        },
      ]);
      if (drag || o.hoveredId === "round") showAxis();
    };
    /** The line the size runs along, from the edge, with the stop at the largest that builds. */
    const showAxis = () => {
      const e = drag?.e ?? arrow;
      if (!e) return;
      const { A, D } = world(e);
      const r = drag ? drag.value : sizeNow();
      o.showAxis(A, D, r, drag?.step ?? startStep(o.pxAt(A)), SIZE_COLOR);
      const kind = drag?.kind ?? useRound.getState().kind;
      const max = useRound.getState().max[kind];
      o.showLimit(typeof max === "number" ? max : null, LIMIT_COLOR);
    };

    o.onHover = (id) => {
      const c = el;
      if (id && !usePickHover.getState().held) cursorWas.current = c.style.cursor;
      c.style.cursor = id ? "grab" : cursorWas.current;
      usePickHover.setState({ held: !!id });
      if (drag) return;
      if (id === "round") {
        showAxis();
        useRound.setState((s) => ({ preview: { kind: s.kind, r: sizeNow() } }));
      } else {
        o.clearDrag();
        useRound.setState({ preview: null });
      }
    };

    const say = (d: RoundDrag) => {
      const st = useRound.getState();
      const max = st.max[d.kind];
      const fails = st.shown?.kind === d.kind && st.shown.r === d.value && st.shown.state === "failed";
      const limit = max === undefined ? " · finding the largest" : max === null ? " · no size builds" : d.value >= max - 1e-9 ? " · the largest that builds" : ` · up to ${fmt(max)}`;
      setLive(`${roundWord(d.kind)} ${d.kind === "fillet" ? "R" : ""}${fmt(d.value)} mm${fails ? " · doesn't build" : limit}${stepWords()}${d.typed ? `  ⌨ ${d.typed}` : ""}`);
    };
    const rayAt = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), scene.camera);
      return rc.ray;
    };
    const update = (d: RoundDrag, x: number, y: number) => {
      const typed = d.typed ? evalTyped(d.typed) : null;
      const max = useRound.getState().max[d.kind];
      let caught: Catch | null = null;
      if (typed !== null) d.value = Math.max(0.01, typed);
      else {
        const s = axisParam(rayAt(x, y), d.A, d.D);
        if (s !== null) {
          const catches: Catch[] = typeof max === "number" ? [{ value: max, what: "the largest that builds", at: d.A.clone().addScaledVector(d.D, max).toArray() as [number, number, number] }] : [];
          const r = snapValue(d.r0 + s - d.s0, d.step, mode, catches, 8 * o.pxAt(d.A));
          caught = r.caught;
          // the arrow stops at the largest size that builds (a bigger one can be typed, to see why not)
          d.value = Math.max(Math.min(d.step, 0.5), typeof max === "number" ? Math.min(r.value, max) : r.value);
        }
      }
      if (caught && caught !== d.caught && caught.at) o.flash(new THREE.Vector3(...caught.at));
      d.caught = caught;
      const text = fmt(d.value);
      useRound.setState({ size: text, preview: { kind: d.kind, r: Number(text) } });
      showAxis();
      say(d);
      scene.invalidate();
    };
    const end = () => {
      drag = null;
      if (h.orbit) h.orbit.enabled = true;
      o.setActive(null);
      o.clearDrag();
      setLive(null);
      scene.invalidate();
    };

    const pd = (e: PointerEvent) => {
      if (e.button !== 0 || drag || e.altKey || e.target !== el || !arrow) return;
      const ray = rayAt(e.clientX, e.clientY);
      const hit = o.hitHandle(ray);
      if (!hit || hit.id !== "round") return;
      // the press is the arrow's: the view doesn't turn and the edge under it is not picked
      e.stopImmediatePropagation();
      e.preventDefault();
      const { A, D } = world(arrow);
      const r0 = sizeNow();
      mode = snapModeOf(e);
      const [x, y] = [e.clientX, e.clientY];
      const s0 = axisParam(ray, A, D) ?? 0;
      drag = { e: arrow, kind: useRound.getState().kind, A, D, s0, r0, step: startStep(o.pxAt(A)), value: r0, caught: null, typed: "", moved: false, x0: x, y0: y, x, y };
      if (h.orbit) h.orbit.enabled = false;
      o.setActive("round");
      showAxis();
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
    const finish = (d: RoundDrag) => {
      end();
      if (!d.moved) return;
      void make(d.kind, Number(fmt(d.value)));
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
        useRound.setState({ size: fmt(d.r0), preview: null });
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
        return d.moved ? update(d, d.x, d.y) : say(d);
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

    const unsubs = [
      usePicks.subscribe((s, was) => {
        if (s.picks !== was.picks || s.filter !== was.filter) {
          // the arrow goes at once from edges no longer picked; the design is read again when the picks settle
          if (s.picks.length === 0 || s.filter !== "edge") refresh();
          else later();
        }
      }),
      useDesign.subscribe((s, was) => {
        if (s.source !== was.source) later();
        if (s.meshVersion !== was.meshVersion) checkHold();
      }),
      useRound.subscribe((s, was) => {
        if (s.preview !== was.preview && (s.preview?.kind !== was.preview?.kind || s.preview?.r !== was.preview?.r)) wantPreview(s.preview);
        if (s.kind !== was.kind) {
          findLargest(s.kind);
          if (drag) drag.kind = s.kind;
        }
        if (s.max !== was.max || s.size !== was.size || s.kind !== was.kind) {
          if (drag) say(drag);
          else if (o.hoveredId === "round") showAxis();
        }
      }),
    ];
    placeArrow.current = () => {
      refreshArrow();
      if (!onRef.current && drag) end();
    };
    refresh();

    return () => {
      placeArrow.current = null;
      for (const u of unsubs) u();
      window.clearTimeout(settle);
      stopSearch();
      stopFault();
      previewLive.cancel?.();
      window.removeEventListener("pointerdown", pd, true);
      window.removeEventListener("pointermove", pm);
      window.removeEventListener("pointerup", pu);
      window.removeEventListener("keydown", key, true);
      if (roundActions.make === make) roundActions.make = undefined;
      if (drag) end();
      scene.removeOverlay(o);
      scene.removeOverlay(preview);
      o.dispose();
      preview.dispose();
      setHandles(null);
      usePickHover.setState({ held: false });
      useRound.setState({ key: "", max: {}, failed: null, shown: null, preview: null, covered: [] });
    };
  }, [scene, host]);

  return live ? (
    <div className="hd-pills">
      <LivePill text={live} overlay={handles} />
    </div>
  ) : null;
}
