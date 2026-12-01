// Picking faces, edges and corners in the 3D view, and dragging a box to
// pick many at once. What is picked, and what is under the pointer, is lit
// on the model itself (pickGlow.ts), with what it is in a pill beside the
// pointer; a double click on an edge takes the loop it makes round the face
// under the pointer. The selection filter (Q, or the pointer menu in the
// toolbar) says what a click picks; with box select on (B) a drag draws a
// box instead of turning the view: dragged left to right it takes what is
// wholly inside, right to left whatever it touches. Picked edges can be
// filleted or chamfered in one go, picked faces pushed, pulled, deleted or
// moved (direct editing), a flat face sketched on, and any selection kept
// as a named set. Claude is told what is picked, as
// selectors it can use.

import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as THREE from "three";
import { create } from "zustand";
import { facesFor, meshes, useDesign } from "../../core/engine";
import { addMate, mateChoices, pickedRef, type MateChoice } from "../../core/mateTool";
import { usePeek } from "../../app/toolTrial";
import { commitSource, realSource } from "../../app/project";
import type { EvalPart } from "../../core/model";
import { kernel } from "../../kernel/client";
import type { EntityInfo } from "../../kernel/drawing";
import type { MeshData } from "../../kernel/build";
import type { V3 } from "../../kernel/recipe";
import { fmtNum } from "../../lang/values";
import { FILTERS, FILTER_WORD, addPicks, anchorOf, clearPicks, countText, cycleFilter, deleteSet, picksByBlock, resolvePick, savedSets, saveSet, selectorFor, setFilter, setPicks, toggleBox, usePicks, useSets, type Pick, type PickFilter, type SelectionSet } from "../../app/picks";
import { PickGlow, type GlowGroup, type GlowState } from "./pickGlow";
import { bendOf, edgeAt, faceAt, faceOutline, loopOf, similarEdges, tangentChain, type EdgeFact } from "./edgeFacts";
import type { SceneController } from "./scene";
import { directPicked, roundPicked } from "../../app/quickRun";
import { roundActions, shortWhy, useRound, type RoundKind } from "../../app/roundTrial";
import type { DirectAsk } from "../../core/directEdits";
import { select, useView } from "../../app/view";
import { toast, useUi } from "../../app/ui";
import { commandOf } from "../../app/shortcuts";
import { useSettings } from "../../app/settings";
import { MOUSE_SCHEMES } from "../../app/mouse";
import { useChatDraft } from "../chatDraft";
import { Menu, MenuItem } from "../common";
import { Icon } from "../icons";
import { createSketch, useSketch } from "../sketch/session";
import { planeForFace } from "../sketch/SketchPanels";
import { useMarkup } from "../Markup";
import { measuring, meshData, partMeshes, pickRef, snapAt, useMeasure, type MeasureHost, type Snap } from "./MeasureTool";

/** Picking two faces, holes or corners for a mate: each click adds a pick, up to two. */
export const useMatePick = create<{ on: boolean }>(() => ({ on: false }));

/**
 * The edge, face or corner under the pointer while picking (for the push arrow on faces, FacePush.tsx), and whether
 * the pointer is on a handle of one, which holds it: what is under the handle is not taken for it.
 */
export const usePickHover = create<{ hover: Pick | null; held: boolean }>(() => ({ hover: null, held: false }));

/** Start the mate tool: pick on the part that moves, then on the part it meets. */
export function startMatePick() {
  clearPicks();
  setFilter("face");
  useMatePick.setState({ on: true });
  toast({ kind: "info", title: "Mate: click a face, hole or corner on the part that moves, then one on the part it meets" }, 5000);
}

export interface PickHost extends MeasureHost {
  /** the view's orbit controls, held still while a box is dragged */
  orbit?: { enabled: boolean };
}

const LABEL: Record<PickFilter, string> = { part: "Parts", face: "Faces", edge: "Edges", vertex: "Corners" };
export const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || !!el.closest?.(".cm-editor"));
};

/** A pointer with what the filter picks beside it. */
export function FilterIcon({ filter, box, size = 16 }: { filter: PickFilter; box: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 3l9 5-4 1-2 4z" />
      {box && <rect x="11" y="11" width="10" height="10" rx="1" strokeDasharray="2.2 2" />}
      {!box && filter === "part" && <path d="M14 14h7v7h-7z" />}
      {!box && filter === "face" && <path d="M13 15l5-3 4 3-5 3z" fill="currentColor" fillOpacity={0.35} />}
      {!box && filter === "edge" && <path d="M13 20l8-8" strokeWidth={2.4} />}
      {!box && filter === "vertex" && <rect x="15.5" y="14.5" width="4.5" height="4.5" fill="currentColor" />}
    </svg>
  );
}

// ---------- the toolbar menu ----------

/** `trigger` puts the menu on another button (the bar's own). */
export function PickFilterMenu({ trigger }: { trigger?: (open: boolean, toggle: () => void) => ReactNode } = {}) {
  const filter = usePicks((s) => s.filter);
  const box = usePicks((s) => s.box);
  const picks = usePicks((s) => s.picks);
  const selected = useView((s) => s.selected);
  const model = useDesign((s) => s.model);
  useSets((s) => s.version);
  const sets = model ? savedSets(model.name) : [];
  const something = picks.length > 0 || selected.length > 0;
  return (
    <Menu
      className="vp-pick"
      width={262}
      trigger={
        trigger ??
        ((open, toggle) => (
          <button className={`icon-btn ${open || filter !== "part" || box ? "active" : ""}`} onClick={toggle} data-tip={`Click picks ${FILTER_WORD[filter]}${box ? "; dragging draws a box" : ""} (Q to change, B for box select)`} aria-label="Selection filter">
            <FilterIcon filter={filter} box={box} />
          </button>
        ))
      }
    >
      {(close) => (
        <>
          <div className="menu-label">Click picks</div>
          {FILTERS.map((f) => (
            <MenuItem
              key={f}
              icon={filter === f ? <Icon.Check size={13} /> : undefined}
              onClick={() => {
                setFilter(f);
                close();
              }}
            >
              {LABEL[f]}
            </MenuItem>
          ))}
          <div className="menu-sep" />
          <MenuItem
            icon={box ? <Icon.Check size={13} /> : undefined}
            hint="B"
            onClick={() => {
              toggleBox();
              close();
            }}
          >
            Box select: drag to pick
          </MenuItem>
          <div className="menu-sep" />
          <div className="menu-label">Selection sets</div>
          {sets.map((set) => (
            <div key={set.name} className="row pick-set">
              <MenuItem
                onClick={() => {
                  recallSet(set);
                  close();
                }}
                hint={setCount(set)}
              >
                {set.name}
              </MenuItem>
              <button className="icon-btn sm" onClick={() => model && deleteSet(model.name, set.name)} aria-label={`Delete the set ${set.name}`} data-tip="Delete this set">
                <Icon.X size={12} />
              </button>
            </div>
          ))}
          <MenuItem
            icon={<Icon.Plus size={13} />}
            disabled={!something}
            onClick={() => {
              useNaming.setState({ on: true });
              close();
            }}
          >
            {something ? "Save the selection as a set…" : "Select something to save it as a set"}
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

const setCount = (s: SelectionSet) => (s.parts?.length ? `${s.parts.length} part${s.parts.length === 1 ? "" : "s"}` : countText((s.picks ?? []).map((p) => ({ ...p }))));

/** the set name box is open */
const useNaming = create<{ on: boolean }>(() => ({ on: false }));

/** Open the box that names the selection as a set. */
export const openSetNamer = () => useNaming.setState({ on: true });

/** Bring a saved set back: its parts, or its faces, edges and corners found again on the parts as they are now. */
export function recallSet(set: SelectionSet) {
  const model = useDesign.getState().model;
  if (!model) return;
  if (set.parts?.length) {
    const ids = set.parts.filter((id) => model.parts.some((p) => p.id === id));
    setFilter("part");
    select(ids);
    if (ids.length < set.parts.length) toast({ kind: "warn", title: `${set.parts.length - ids.length} of the parts in “${set.name}” are no longer in the design` });
    return;
  }
  const found: Pick[] = [];
  for (const q of set.picks ?? []) {
    const part = model.parts.find((p) => p.id === q.partId);
    const data = part && currentMesh(part);
    const p = data && resolvePick(q.partId, q.kind, q.at, data);
    if (p) found.push(p);
  }
  const kinds = new Set(found.map((p) => p.kind));
  usePicks.setState({ filter: kinds.size === 1 ? [...kinds][0] : usePicks.getState().filter === "part" ? found[0]?.kind ?? "part" : usePicks.getState().filter, picks: found });
  const lost = (set.picks?.length ?? 0) - found.length;
  if (lost) toast({ kind: "warn", title: `${lost} of the picks in “${set.name}” could not be found`, detail: "The parts changed shape since the set was saved." });
}

function currentMesh(part: EvalPart): MeshData | undefined {
  const e = meshes.get(part.hash);
  return e?.display ?? e?.final ?? e?.preview;
}

// ---------- picking in the view ----------

export function PickLayer({ host, scene }: { host: () => PickHost | null; scene?: SceneController | null }) {
  const filter = usePicks((s) => s.filter);
  // box select turned on (B), or a mouse scheme whose left drag selects (SolidWorks, Fusion, Onshape)
  const schemeBox = useSettings((s) => MOUSE_SCHEMES[s.mouseScheme].leftBox);
  const box = usePicks((s) => s.box) || schemeBox;
  const picks = usePicks((s) => s.picks);
  const measureOn = useMeasure((s) => s.on);
  const sketching = useSketch((s) => !!s.active || s.picking);
  const meshVersion = useDesign((s) => s.meshVersion);
  const [hover, setHover] = useState<Pick | null>(null);
  const [rect, setRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const active = (filter !== "part" || box) && !measureOn && !sketching;
  // the glow on the model, what it shows (kept outside React, so a hover is lit in the frame drawn next), and the
  // pill
  const glow = useRef<PickGlow | null>(null);
  const hoverRef = useRef<Pick | null>(null);
  const hidden = useRef(false);
  const tip = useRef<HTMLDivElement | null>(null);
  const redraw = useCallback(() => {
    const g = glow.current;
    const h = host();
    if (!g || !h) return;
    if (hidden.current) return g.set([]);
    showGlow(g, h, usePicks.getState().picks, hoverRef.current);
  }, [host]);
  const showHover = useCallback(
    (p: Pick | null) => {
      const was = hoverRef.current;
      hoverRef.current = p;
      if (was === p || (was && p && glowKey(was) === glowKey(p) && was.data === p.data)) return;
      redraw();
      setHover(p);
      usePickHover.setState({ hover: p });
    },
    [redraw],
  );
  useEffect(() => {
    if (!scene) return;
    const g = new PickGlow({ canvas: scene.renderer.domElement, invalidate: () => scene.invalidate(), pixelRatio: () => scene.renderer.getPixelRatio() });
    scene.addOverlay(g);
    glow.current = g;
    redraw();
    // picks are lit as they are made, not when React next draws
    const unsub = usePicks.subscribe((s, p) => s.picks !== p.picks && redraw());
    // edges at fault pulse red; picked edges on parts shown filleted are not there to light
    const unsubRound = useRound.subscribe((s, p) => (s.failed !== p.failed || s.covered !== p.covered) && redraw());
    return () => {
      unsub();
      unsubRound();
      glow.current = null;
      scene.removeOverlay(g);
      g.dispose();
    };
  }, [scene, redraw]);
  useEffect(() => {
    hidden.current = sketching;
    redraw();
  }, [sketching, redraw]);

  // back to picking parts ends the mate tool
  useEffect(() => {
    if (filter === "part") useMatePick.setState({ on: false });
  }, [filter]);

  // Q steps through the filters (Shift+Q back), B turns box select on and off, Esc lets go of the picks
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;
      const ui = useUi.getState();
      const sk = useSketch.getState();
      if (ui.settingsOpen || ui.shortcutsOpen || ui.findOpen || ui.confirm || sk.active || sk.picking || useMarkup.getState().on || document.querySelector(".drawing-shell")) return;
      const cmd = commandOf(e);
      if (cmd === "filter.next" || cmd === "filter.back") {
        cycleFilter(cmd === "filter.back");
        toast({ kind: "info", title: `Click picks ${FILTER_WORD[usePicks.getState().filter]}` }, 1600);
      } else if (cmd === "box") {
        toggleBox();
        const scheme = MOUSE_SCHEMES[useSettings.getState().mouseScheme];
        toast({ kind: "info", title: usePicks.getState().box ? "Box select: drag to pick (left to right: wholly inside; right to left: touching)" : scheme.leftBox ? `Box select off: with the ${scheme.label} mouse, a left drag off the parts still draws a box` : "Box select off: dragging turns the view" }, 2400);
      } else if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && (usePicks.getState().picks.length || useMatePick.getState().on) && !measuring()) {
        clearPicks();
        useMatePick.setState({ on: false });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // after a rebuild, find each pick again on the new mesh (by where it was); drop the ones that went
  useEffect(() => {
    const model = useDesign.getState().model;
    const cur = usePicks.getState().picks;
    if (!model || !cur.length) return;
    let changed = false;
    const next: Pick[] = [];
    for (const p of cur) {
      const part = model.parts.find((q) => q.id === p.partId);
      const data = part && currentMesh(part);
      if (data && data === p.data) next.push(p);
      else {
        changed = true;
        const r = data && resolvePick(p.partId, p.kind, p.at, data);
        if (r) next.push(r);
      }
    }
    if (changed) setPicks(next);
  }, [meshVersion]);

  // pointer handling on the canvas: hover and click pick with the filter, or drag a box
  useEffect(() => {
    const h = host();
    if (!active || !h) {
      showHover(null);
      return;
    }
    const el = h.canvas;
    const parent = el.parentElement ?? el;
    let down: { x: number; y: number } | null = null;
    let drag: { x0: number; y0: number; x1: number; y1: number } | null = null;
    let pending: PointerEvent | null = null;
    let raf = 0;
    // a hover test ran this frame: a second move in it waits for the next
    let tested = false;
    const prevCursor = el.style.cursor;
    el.style.cursor = usePicks.getState().box ? "crosshair" : usePicks.getState().filter !== "part" ? "pointer" : prevCursor;
    const kindNow = () => {
      const f = usePicks.getState().filter;
      return f === "part" ? null : f;
    };
    // what is under the pointer, worked out in the event itself so the frame drawn next lights it
    const test = (e: PointerEvent) => {
      tested = true;
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          tested = false;
          const p = pending;
          pending = null;
          if (p && !drag && !p.buttons) test(p);
        });
      if (usePickHover.getState().held) return;
      const kind = kindNow();
      if (!kind || e.target !== el) return showHover(null);
      const s = snapAt(h, e.clientX, e.clientY, kind);
      placeTip(tip.current, h, e.clientX, e.clientY);
      showHover(s ? toPick(s) : null);
    };
    const move = (e: PointerEvent) => {
      if (drag) {
        drag = { ...drag, x1: e.clientX, y1: e.clientY };
        setRect(drag);
        return;
      }
      if (e.buttons) return showHover(null);
      if (tested) {
        pending = e;
        return;
      }
      test(e);
    };
    const pd = (e: PointerEvent) => {
      if (e.button !== 0 || e.altKey || e.target !== el) return;
      down = { x: e.clientX, y: e.clientY };
      // with a scheme's left drag, the box starts only off the parts: a drag on a part moves it
      if (usePicks.getState().box || (MOUSE_SCHEMES[useSettings.getState().mouseScheme].leftBox && !h.hit?.(e.clientX, e.clientY))) {
        drag = { x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY };
        if (h.orbit) h.orbit.enabled = false;
        showHover(null);
      }
    };
    const pu = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const additive = e.shiftKey || e.metaKey || e.ctrlKey;
      if (drag) {
        const d = drag;
        drag = null;
        if (h.orbit) h.orbit.enabled = true;
        setRect(null);
        if (Math.hypot(d.x1 - d.x0, d.y1 - d.y0) >= 5) {
          down = null;
          return finishBox(h, d, additive);
        }
      }
      const kind = kindNow();
      if (!down || !kind || Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 5) return;
      down = null;
      const s = snapAt(h, e.clientX, e.clientY, kind);
      if (!s) {
        if (!additive) clearPicks();
        return;
      }
      // the mate tool takes two picks with plain clicks
      const mating = useMatePick.getState().on && usePicks.getState().picks.length === 1;
      if (additive || mating) addPicks([toPick(s)], true);
      else setPicks([toPick(s)]);
    };
    // a double click on an edge takes the loop it makes round the face under the pointer (in place of zooming to the
    // part)
    const dbl = (e: MouseEvent) => {
      if (e.button !== 0 || e.target !== el || usePicks.getState().filter !== "edge" || usePicks.getState().box) return;
      const s = snapAt(h, e.clientX, e.clientY, "edge");
      const first = s?.range && edgeAt(s.data, s.range[0]);
      if (!s || !first) return;
      e.stopPropagation();
      e.preventDefault();
      const under = snapAt(h, e.clientX, e.clientY, "face");
      const face = under && under.partId === s.partId && under.range ? faceAt(s.data, under.range[0])?.index : undefined;
      const loop = loopOf(s.data, first, face).map((x) => edgePick(s.partId, s.data, x));
      if (e.shiftKey || e.metaKey || e.ctrlKey) addPicks(loop, false);
      else setPicks(loop);
      if (loop.length > 1) toast({ kind: "info", title: `The loop: ${loop.length} edges` }, 1600);
    };
    const leave = () => showHover(null);
    parent.addEventListener("pointerdown", pd, true);
    parent.addEventListener("dblclick", dbl, true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", pu);
    el.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(raf);
      if (h.orbit) h.orbit.enabled = true;
      el.style.cursor = prevCursor;
      parent.removeEventListener("pointerdown", pd, true);
      parent.removeEventListener("dblclick", dbl, true);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", pu);
      el.removeEventListener("pointerleave", leave);
    };
  }, [active, host, box, showHover]);

  const h = host();
  const vp = rect ? h?.canvas.closest(".viewport")?.getBoundingClientRect() : undefined;
  const said = hover && active ? hoverText(hover) : "";
  return (
    <>
      <div className="hd-pills pick-tips" aria-hidden="true">
        <div ref={tip} className={`hd-pill pick-tip ${hover?.kind ?? ""}`} style={{ visibility: said ? "visible" : "hidden" }}>
          {said}
        </div>
      </div>
      {rect && vp && (
        <div
          className={`vp-boxsel ${rect.x1 < rect.x0 ? "crossing" : "window"}`}
          style={{ left: Math.min(rect.x0, rect.x1) - vp.left, top: Math.min(rect.y0, rect.y1) - vp.top, width: Math.abs(rect.x1 - rect.x0), height: Math.abs(rect.y1 - rect.y0) }}
        />
      )}
      <AnimatePresence>{picks.length > 0 && !sketching && !measureOn && <PickCard key="picks" picks={picks} />}</AnimatePresence>
      <SetNamer />
    </>
  );
}

export function toPick(s: Snap): Pick {
  return { partId: s.partId, kind: s.kind, id: s.id, at: [s.local.x, s.local.y, s.local.z].map((v) => Math.round(v * 1e4) / 1e4) as V3, range: s.range, data: s.data };
}

function toSnap(p: Pick): Snap | null {
  if (!p.data) return null;
  return { partId: p.partId, kind: p.kind, id: p.id, local: new THREE.Vector3(...p.at), data: p.data, range: p.range };
}

// ---------- box select ----------

function shownMesh(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (!p.visible) return false;
  const m = (o as THREE.Mesh).material as THREE.Material;
  return !(m.transparent && m.opacity <= 0.5);
}

/**
 * Whether a triangle (its first index at i in data.indices) turns toward the
 * camera, judged by the mesh's own normals, so it holds whichever way the
 * mesher wound it. Worked out in the part's coordinates, where the sign comes
 * out the same as in the world's.
 */
function facingTest(h: PickHost, mesh: THREE.Mesh, data: MeshData): (i: number) => boolean {
  const N = data.normals;
  const P = data.positions;
  const I = data.indices;
  if (!N || N.length < P.length) return () => true;
  const inv = mesh.matrixWorld.clone().invert();
  const ortho = (h.camera as THREE.OrthographicCamera).isOrthographicCamera;
  const eye = new THREE.Vector3().setFromMatrixPosition(h.camera.matrixWorld).applyMatrix4(inv);
  const look = ortho ? new THREE.Vector3(0, 0, -1).transformDirection(h.camera.matrixWorld).transformDirection(inv) : null;
  return (i) => {
    const k = I[i] * 3;
    if (look) return N[k] * look.x + N[k + 1] * look.y + N[k + 2] * look.z < 0;
    return N[k] * (eye.x - P[k]) + N[k + 1] * (eye.y - P[k + 1]) + N[k + 2] * (eye.z - P[k + 2]) > 0;
  };
}

/** Screen tests for a dragged box: points inside it, and segments and triangles that touch it. */
function boxTests(X0: number, X1: number, Y0: number, Y1: number) {
  const inside = (x: number, y: number) => x >= X0 && x <= X1 && y >= Y0 && y <= Y1;
  /** a segment touches the box: an end inside it, or the segment clipped to it is not empty (Liang–Barsky) */
  const segment = (ax: number, ay: number, bx: number, by: number) => {
    if (Number.isNaN(ax) || Number.isNaN(bx)) return false;
    if (inside(ax, ay) || inside(bx, by)) return true;
    const dx = bx - ax;
    const dy = by - ay;
    let t0 = 0;
    let t1 = 1;
    for (const [p, q] of [
      [-dx, ax - X0],
      [dx, X1 - ax],
      [-dy, ay - Y0],
      [dy, Y1 - ay],
    ]) {
      if (p === 0) {
        if (q < 0) return false;
        continue;
      }
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
      if (t0 > t1) return false;
    }
    return true;
  };
  const cx = (X0 + X1) / 2;
  const cy = (Y0 + Y1) / 2;
  /** a triangle touches the box: a side does, or the box lies inside the triangle */
  const triangle = (S: Float32Array, i: number, j: number, k: number) => {
    const [ax, ay, bx, by, qx, qy] = [S[i * 2], S[i * 2 + 1], S[j * 2], S[j * 2 + 1], S[k * 2], S[k * 2 + 1]];
    if (Number.isNaN(ax) || Number.isNaN(bx) || Number.isNaN(qx)) return false;
    if (segment(ax, ay, bx, by) || segment(bx, by, qx, qy) || segment(qx, qy, ax, ay)) return true;
    const side = (px: number, py: number, ux: number, uy: number, vx: number, vy: number) => (vx - ux) * (py - uy) - (vy - uy) * (px - ux);
    const s1 = side(cx, cy, ax, ay, bx, by);
    const s2 = side(cx, cy, bx, by, qx, qy);
    const s3 = side(cx, cy, qx, qy, ax, ay);
    return (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
  };
  return { inside, segment, triangle };
}

/**
 * What a dragged box takes: dragged left to right, what lies wholly inside;
 * right to left, whatever it touches. Faces count when they face the
 * viewer; edges and corners when nothing hides them.
 */
function finishBox(h: PickHost, d: { x0: number; y0: number; x1: number; y1: number }, additive: boolean) {
  const filter = usePicks.getState().filter;
  const model = useDesign.getState().model;
  if (!model) return;
  const crossing = d.x1 < d.x0;
  const box = boxTests(Math.min(d.x0, d.x1), Math.max(d.x0, d.x1), Math.min(d.y0, d.y1), Math.max(d.y0, d.y1));
  const rect = h.canvas.getBoundingClientRect();
  const v = new THREE.Vector3();
  const camPos = new THREE.Vector3().setFromMatrixPosition(h.camera.matrixWorld);
  /** every point of a list on the screen (NaN behind the camera) */
  const project = (mesh: THREE.Mesh, arr: ArrayLike<number>) => {
    const n = Math.floor(arr.length / 3);
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      v.set(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]).applyMatrix4(mesh.matrixWorld).project(h.camera);
      const behind = v.z > 1 || v.z < -1;
      out[i * 2] = behind ? NaN : (v.x * 0.5 + 0.5) * rect.width + rect.left;
      out[i * 2 + 1] = behind ? NaN : (-v.y * 0.5 + 0.5) * rect.height + rect.top;
    }
    return out;
  };
  const pointIn = (S: Float32Array, i: number) => !Number.isNaN(S[i * 2]) && box.inside(S[i * 2], S[i * 2 + 1]);
  /** every point of a run (by index) lies inside the box */
  const allIn = (S: Float32Array, idx: (k: number) => number, count: number) => {
    for (let k = 0; k < count; k++) if (!pointIn(S, idx(k))) return false;
    return count > 0;
  };
  const list = [...partMeshes(h.scene)].filter(([, m]) => shownMesh(m));
  const visibleMeshes = list.map(([, m]) => m);
  const ray = new THREE.Raycaster();
  let rays = 0;
  /** nothing in front of a point (a part's own surface it lies on doesn't count) */
  const seen = (mesh: THREE.Mesh, local: V3) => {
    if (rays++ > 400) return true;
    const w = new THREE.Vector3(...local).applyMatrix4(mesh.matrixWorld);
    const dist = w.distanceTo(camPos);
    ray.set(camPos, w.clone().sub(camPos).normalize());
    ray.far = dist;
    const hit = ray.intersectObjects(visibleMeshes, false)[0];
    return !hit || hit.distance >= dist - Math.max(0.05, dist * 0.003);
  };

  if (filter === "part") {
    const ids = list
      .filter(([, mesh]) => {
        const pos = mesh.geometry.getAttribute("position");
        const S = project(mesh, pos.array as ArrayLike<number>);
        if (!crossing) return allIn(S, (k) => k, pos.count);
        const index = mesh.geometry.index;
        if (!index) {
          for (let k = 0; k < pos.count; k++) if (pointIn(S, k)) return true;
          return false;
        }
        const I = index.array;
        for (let i = 0; i + 2 < I.length; i += 3) if (box.triangle(S, I[i], I[i + 1], I[i + 2])) return true;
        return false;
      })
      .map(([id]) => id);
    const cur = useView.getState().selected;
    select(additive ? [...new Set([...cur, ...ids])] : ids);
    if (!ids.length) toast({ kind: "info", title: crossing ? "The box touched no parts" : "No part was wholly inside the box", detail: crossing ? undefined : "Drag right to left to take parts the box only touches." }, 2600);
    return;
  }
  const found: Pick[] = [];
  for (const [id, mesh] of list) {
    const part = model.parts.find((p) => p.id === id);
    const data = part && meshData(part, mesh);
    if (!part || !data) continue;
    if (filter === "face") {
      const fg = data.faceGroups;
      if (!fg) continue;
      const I = data.indices;
      const S = project(mesh, data.positions);
      const front = facingTest(h, mesh, data);
      for (let g = 0; g < fg.length; g += 3) {
        const [start, count] = [fg[g], fg[g + 1]];
        // turned to the viewer somewhere, and in (or touching) the box
        let facing = false;
        let touch = false;
        for (let i = start; i + 2 < start + count && !(facing && touch); i += 3) {
          if (!front(i)) continue;
          facing = true;
          if (crossing && !touch) touch = box.triangle(S, I[i], I[i + 1], I[i + 2]);
        }
        if (!facing || !(crossing ? touch : allIn(S, (k) => I[start + k], count))) continue;
        const at = anchorOf("face", [0, 0, 0], [start, count], data);
        found.push({ partId: id, kind: "face", id: fg[g + 2], at, range: [start, count], data });
      }
    } else {
      const eg = data.edgeGroups;
      if (!eg) continue;
      const E = data.edges;
      const S = project(mesh, E);
      const corners = new Set<string>();
      for (let g = 0; g < eg.length; g += 3) {
        const [start, count] = [eg[g], eg[g + 1]];
        if (filter === "edge") {
          let take = !crossing && allIn(S, (k) => start + k, count);
          for (let k = start; crossing && !take && k + 1 < start + count; k += 2) take = box.segment(S[k * 2], S[k * 2 + 1], S[(k + 1) * 2], S[(k + 1) * 2 + 1]);
          if (!take) continue;
          const at = anchorOf("edge", [E[start * 3], E[start * 3 + 1], E[start * 3 + 2]], [start, count], data);
          if (seen(mesh, at)) found.push({ partId: id, kind: "edge", id: eg[g + 2], at, range: [start, count], data });
        } else {
          for (const k of [start, start + count - 1]) {
            const at: V3 = [E[k * 3], E[k * 3 + 1], E[k * 3 + 2]].map((x) => Math.round(x * 1e4) / 1e4) as V3;
            const key = at.join(",");
            if (corners.has(key) || !pointIn(S, k)) continue;
            corners.add(key);
            if (seen(mesh, at)) found.push({ partId: id, kind: "vertex", at, range: [start, count], data });
          }
        }
      }
    }
  }
  if (additive) addPicks(found, false);
  else setPicks(found);
  if (!found.length) toast({ kind: "info", title: `No ${FILTER_WORD[filter]} ${crossing ? "touched by" : "wholly inside"} the box` }, 2400);
}

// ---------- lighting the picks on the model ----------

/** The same edge or face (wherever along or on it), or the same corner. */
export const glowKey = (p: Pick) => (p.kind === "vertex" || !p.range ? `${p.partId}|${p.kind}|${p.at.join(",")}` : `${p.partId}|${p.kind}|${p.range[0]}`);

// what each pick is drawn with, kept so that the same pick hands the glow the same arrays (and is not made again)
const edgeLines = new WeakMap<MeshData, Map<number, Float32Array>>();
const faceTris = new WeakMap<MeshData, Map<number, Float32Array>>();
const chainLines = new WeakMap<MeshData, Map<number, Float32Array>>();
const cornerDots = new Map<string, Float32Array>();
function kept(m: WeakMap<MeshData, Map<number, Float32Array>>, d: MeshData, k: number, make: () => Float32Array): Float32Array {
  let byKey = m.get(d);
  if (!byKey) m.set(d, (byKey = new Map()));
  let a = byKey.get(k);
  if (!a) byKey.set(k, (a = make()));
  return a;
}
const joined = (list: Float32Array[]) => {
  const out = new Float32Array(list.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of list) {
    out.set(a, at);
    at += a.length;
  }
  return out;
};
/** An edge's segments, as pairs of points (its point range in the mesh). */
const linesOf = (d: MeshData, first: number, count: number) => kept(edgeLines, d, first, () => d.edges.slice(first * 3, (first + count) * 3));
/** A face's triangles, nine numbers each (its index range in the mesh). */
const trisOf = (d: MeshData, start: number, count: number) =>
  kept(faceTris, d, start, () => {
    const out = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) out.set(d.positions.subarray(d.indices[start + i] * 3, d.indices[start + i] * 3 + 3), i * 3);
    return out;
  });
/** The edges a fillet or chamfer on this one would run on to. */
const chainOf = (d: MeshData, e: EdgeFact) => kept(chainLines, d, e.first, () => joined(tangentChain(d, e).map((o) => linesOf(d, o.first, o.count))));
const dotOf = (at: V3) => {
  const k = at.join(",");
  let a = cornerDots.get(k);
  if (!a) {
    if (cornerDots.size > 4000) cornerDots.clear();
    cornerDots.set(k, (a = Float32Array.from(at)));
  }
  return a;
};

/** An edge as a pick, at the point halfway along it. */
function edgePick(partId: string, d: MeshData, e: EdgeFact): Pick {
  return { partId, kind: "edge", id: e.id, at: [e.mid.x, e.mid.y, e.mid.z].map((v) => Math.round(v * 1e4) / 1e4) as V3, range: [e.first, e.count], data: d };
}

/** What to light for one pick: an edge with the edges a fillet on it would run on to, a face, a corner. */
export function glowOf(p: Pick, mesh: THREE.Mesh, state: GlowState, key: string, out: GlowGroup[], chain: boolean) {
  const d = p.data;
  if (p.kind === "vertex") return void out.push({ key, mesh, state, points: dotOf(p.at) });
  if (!d || !p.range) return;
  if (p.kind === "edge") {
    out.push({ key, mesh, state, lines: linesOf(d, p.range[0], p.range[1]) });
    const e = chain ? edgeAt(d, p.range[0]) : null;
    const run = e && chainOf(d, e);
    if (run && run.length) out.push({ key: `${key}|run`, mesh, state: "chain", lines: run });
    return;
  }
  const f = faceAt(d, p.range[0]);
  out.push({ key, mesh, state, tris: trisOf(d, p.range[0], p.range[1]), outline: f ? faceOutline(d, f.index) : undefined });
}

/** Many picks: one glow per part, made again when the picks change. */
const manyKept = new WeakMap<readonly Pick[], GlowGroup[]>();
let manyMade = 0;
function manyGlow(picks: readonly Pick[], byId: Map<string, THREE.Mesh>): GlowGroup[] {
  const was = manyKept.get(picks);
  if (was && was.every((g) => byId.get(g.key.split("|")[2]) === g.mesh)) return was;
  const per = new Map<string, { lines: Float32Array[]; tris: Float32Array[]; outline: Float32Array[]; points: number[] }>();
  for (const p of picks) {
    const d = p.data;
    let a = per.get(p.partId);
    if (!a) per.set(p.partId, (a = { lines: [], tris: [], outline: [], points: [] }));
    if (p.kind === "vertex") a.points.push(...p.at);
    else if (d && p.range && p.kind === "edge") a.lines.push(linesOf(d, p.range[0], p.range[1]));
    else if (d && p.range) {
      a.tris.push(trisOf(d, p.range[0], p.range[1]));
      const f = faceAt(d, p.range[0]);
      if (f) a.outline.push(faceOutline(d, f.index));
    }
  }
  const serial = ++manyMade;
  const out: GlowGroup[] = [];
  for (const [id, a] of per) {
    const mesh = byId.get(id);
    if (!mesh) continue;
    const some = (list: Float32Array[]) => (list.length ? joined(list) : undefined);
    const points = a.points.length ? Float32Array.from(a.points) : undefined;
    out.push({ key: `p|all|${id}|${serial}`, mesh, state: "pick", lines: some(a.lines), tris: some(a.tris), outline: some(a.outline), points });
  }
  manyKept.set(picks, out);
  return out;
}

export const GLOW_DARK = { hover: 0x9fb2ff, pick: 0x4fd1c5, fail: 0xff4d5e };
export const GLOW_LIGHT = { hover: 0x4763e6, pick: 0x0c8d83, fail: 0xd62839, light: true };

/** Light the picks, and what is under the pointer, on the model. */
function showGlow(glow: PickGlow, h: PickHost, picks: readonly Pick[], hover: Pick | null) {
  glow.setColors(h.canvas.closest(".viewport")?.getAttribute("data-backdrop") === "light" ? GLOW_LIGHT : GLOW_DARK);
  const byId = partMeshes(h.scene);
  const out: GlowGroup[] = [];
  const round = useRound.getState();
  const failed = new Set(round.failed?.picks);
  const covered = new Set(round.covered);
  if (picks.length > 60 && !failed.size && !covered.size) out.push(...manyGlow(picks, byId));
  else
    for (const p of picks) {
      const mesh = byId.get(p.partId);
      const fail = failed.has(glowKey(p));
      if (mesh && (fail || !covered.has(p.partId))) glowOf(p, mesh, fail ? "fail" : "pick", `${fail ? "f" : "p"}|${glowKey(p)}`, out, !fail);
    }
  if (hover) {
    const k = glowKey(hover);
    const mesh = byId.get(hover.partId);
    if (mesh && !picks.some((p) => glowKey(p) === k)) glowOf(hover, mesh, "hover", `h|${k}`, out, true);
  }
  glow.set(out);
}

/** What is under the pointer, in words: an edge's shape, length and how its faces meet; a face's kind and area. */
function hoverText(p: Pick): string {
  const d = p.data;
  if (p.kind === "vertex") return "Corner";
  if (!d || !p.range) return p.kind === "edge" ? "Edge" : "Face";
  if (p.kind === "edge") {
    const e = edgeAt(d, p.range[0]);
    if (!e) return "Edge";
    const r = e.radius ?? 0;
    const len = `${fmtNum(e.length, 2)} mm`;
    const shape = e.shape === "circle" ? `Circle Ø${fmtNum(r * 2, 2)}` : e.shape === "arc" ? `Arc R${fmtNum(r, 2)} · ${len}` : `${e.shape === "line" ? "Line" : "Curve"} · ${len}`;
    const bend = bendOf(d, e).bend;
    const run = tangentChain(d, e).length;
    return `${shape}${bend === "open" ? "" : ` · ${bend}`}${run ? ` · runs on to ${run} more` : ""}`;
  }
  const f = faceAt(d, p.range[0]);
  return f ? `${f.flat ? "Flat" : "Curved"} face · ${fmtNum(f.area, f.area < 100 ? 2 : 1)} mm²` : "Face";
}

/** The pill sits beside the pointer, on whichever side of it has room. */
function placeTip(el: HTMLDivElement | null, h: PickHost, x: number, y: number) {
  const vp = el && h.canvas.closest(".viewport")?.getBoundingClientRect();
  if (!el || !vp) return;
  let left = x - vp.left + 16;
  let top = y - vp.top + 18;
  const w = el.offsetWidth;
  if (left + w > vp.width - 8) left = x - vp.left - 12 - w;
  if (top + 24 > vp.height - 8) top = y - vp.top - 34;
  el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

// ---------- the card: what is picked, and what can be done with it ----------

const pickKey = (p: Pick) => `${p.partId}|${p.kind}|${p.at.join(",")}`;

function infoText(e: EntityInfo | undefined, kind: Pick["kind"]): string {
  if (!e) return kind === "vertex" ? "corner" : kind;
  if (e.kind === "vertex") return `corner (${e.point.map((x) => fmtNum(x, 1)).join(", ")})`;
  const type = e.type === "surface" || e.type === "curve" ? "" : `${e.type} `;
  if (e.radius !== undefined && (e.type === "cylinder" || e.type === "circle" || e.type === "sphere")) return `${type}${e.kind} · Ø${fmtNum(e.radius * 2, 2)}`;
  if (e.kind === "edge" && e.length !== undefined) return `${type}edge · ${fmtNum(e.length, 2)} mm`;
  if (e.area !== undefined) return `${type}face · ${fmtNum(e.area, 1)} mm²`;
  return `${type}${e.kind}`;
}

/** The pick card's line on the fillet or chamfer: the largest size that builds, or why the size tried doesn't. */
/** how long the pointer rests on the Fillet or Chamfer button before the kind looked at stays, ms */
const PEEK_MS = 300;

type RoundFailed = ReturnType<typeof useRound.getState>["failed"];

function RoundNote({ kind, max, failed, trying, onUse }: { kind: RoundKind; max: number | null | undefined; failed: RoundFailed; trying: boolean; onUse: (r: number) => void }) {
  const word = kind === "fillet" ? "fillet" : "chamfer";
  const largest =
    max === undefined ? `Finding the largest ${word} that builds…` : max === null ? `No ${word} builds on these edges` : `Largest ${word} that builds: ${fmtNum(max, max < 1 ? 2 : 1)} mm`;
  if (failed && failed.kind === kind)
    return (
      <div className="round-note fail" role="status" data-tip={failed.why}>
        <span>
          {fmtNum(failed.r, 2)} mm doesn't build: {shortWhy(failed.why, failed.picks.length ? failed.alone : undefined)}
          {failed.picks.length ? ` (the ${failed.picks.length === 1 ? "edge" : `${failed.picks.length} edges`} in red)` : ""}.
        </span>
        {typeof max === "number" && (
          <button className="btn sm" onClick={() => onUse(max)} data-tip={`Make the ${word} at the largest size that builds`}>
            {kind === "fillet" ? <Icon.Fillet size={12} /> : <Icon.Chamfer size={12} />} {fmtNum(max, max < 1 ? 2 : 1)} mm
          </button>
        )}
      </div>
    );
  return (
    <div className="round-note muted" role="status">
      {largest}
      {trying ? " · trying…" : ""}
    </div>
  );
}

function PickCard({ picks }: { picks: Pick[] }) {
  const model = useDesign((s) => s.model);
  const setDraft = useChatDraft((s) => s.set);
  // the fillet or chamfer's size, shared with the radius arrow on the model, and what is known of the sizes that
  // build
  const size = useRound((s) => s.size);
  const round = { kind: useRound((s) => s.kind), max: useRound((s) => s.max[s.kind]), failed: useRound((s) => s.failed), shown: useRound((s) => s.shown) };
  const sizeFocused = useRef(false);
  const setSize = (v: string) => {
    const r = Number(v);
    useRound.setState(sizeFocused.current && r > 0 ? { size: v, preview: { kind: useRound.getState().kind, r } } : { size: v });
  };
  // the result on the model while a button is pointed at or the size is being typed. The kind looked at stays (the
  // radius arrow drags it) once the pointer has rested on its button; one crossing it on the way to the arrow leaves
  // the kind as it was
  const peek = useRef<{ was: RoundKind; at: number } | null>(null);
  const showRound = (kind: RoundKind | null) => {
    const r = Number(useRound.getState().size);
    if (kind) {
      peek.current ??= { was: useRound.getState().kind, at: performance.now() };
      return useRound.setState({ kind, preview: r > 0 ? { kind, r } : null });
    }
    const p = peek.current;
    peek.current = null;
    useRound.setState(p && performance.now() - p.at < PEEK_MS ? { kind: p.was, preview: null } : { preview: null });
  };
  const [infos, setInfos] = useState<Map<string, EntityInfo>>(new Map());
  const groups = useMemo(() => picksByBlock(model, picks), [model, picks]);
  const edges = picks.filter((p) => p.kind === "edge");
  const edgeGroups = groups.map((g) => ({ ...g, picks: g.picks.filter((p) => p.kind === "edge") })).filter((g) => g.picks.length);
  const roundable = edgeGroups.length > 0 && edgeGroups.every((g) => g.local);
  // picked faces: push or pull, delete or move them (an imported file becomes a part first)
  const faces = picks.filter((p) => p.kind === "face");
  const faceGroups = groups.map((g) => ({ ...g, picks: g.picks.filter((p) => p.kind === "face") })).filter((g) => g.picks.length);
  const faceEditable = faceGroups.length > 0 && faceGroups.every((g) => g.local || !!model?.parts.find((p) => p.name === g.block)?.imported);
  const [dist, setDist] = useState("2");
  const [moveBy, setMoveBy] = useState<string | null>(null);
  const [copy, setCopy] = useState(false);
  const direct = (ask: DirectAsk) => {
    const res = directPicked(
      ask,
      faceGroups.map((g) => ({ block: g.block, faces: selectorFor(g.picks), count: g.picks.length })),
    );
    if (!res.ok) return toast({ kind: "warn", title: res.why }, 7000);
    toast({ kind: "success", title: res.title }, 5000);
    clearPicks();
    void res.built.then((err) => err && toast({ kind: "warn", title: "That edit doesn't build: undo (Ctrl+Z) to take it back", detail: err }, 12000));
  };
  const push = () => {
    const d = Number(dist);
    if (!Number.isFinite(d) || d === 0) return toast({ kind: "warn", title: "Give a distance in mm: positive pushes the faces out, negative pulls them in" });
    direct({ k: "push_pull", by: d });
  };
  const move = () => {
    const v = (moveBy ?? "").split(/[\s,]+/).filter(Boolean).map(Number);
    if (v.length > 3 || v.some((x) => !Number.isFinite(x)) || !v.some((x) => x !== 0)) return toast({ kind: "warn", title: "Give the move as x, y, z in mm, like 10, 0, 0" });
    direct({ k: "move_faces", by: [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0], copy });
  };

  // what each pick is, from the exact geometry (the first few)
  useEffect(() => {
    let alive = true;
    void (async () => {
      for (const p of picks.slice(0, 6)) {
        const key = pickKey(p);
        if (infos.has(key)) continue;
        const part = model?.parts.find((q) => q.id === p.partId);
        const s = toSnap(p);
        const ref = s && pickRef(s, part);
        if (!ref) continue;
        try {
          const r = await kernel.measurePick(ref);
          if (!alive) return;
          setInfos((m) => new Map(m).set(key, r.a));
        } catch {
          // still building, or nothing there: the line stays plain
        }
      }
    })();
    return () => {
      alive = false;
    };
    // infos is read, not watched: it only grows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picks, model]);

  const face = picks.length === 1 && picks[0].kind === "face" ? infos.get(pickKey(picks[0])) : undefined;
  // the loop each picked edge makes round one of its faces; pressed again, round the face on its other side
  const loopWas = useRef<{ seeds: Pick[]; side: number; made: Pick[] } | null>(null);
  const takeLoop = () => {
    const w = loopWas.current;
    const again = !!w && w.made === usePicks.getState().picks;
    const seeds = again ? w!.seeds : edges;
    const side = again ? w!.side + 1 : 0;
    const out = picks.filter((p) => p.kind !== "edge");
    let n = 0;
    for (const p of seeds) {
      const e = p.data && p.range ? edgeAt(p.data, p.range[0]) : null;
      if (!e || !p.data) {
        out.push(p);
        continue;
      }
      const faces = bendOf(p.data, e).faces;
      const loop = loopOf(p.data, e, faces[side % Math.max(1, faces.length)]);
      n = Math.max(n, loop.length);
      for (const x of loop) out.push(edgePick(p.partId, p.data, x));
    }
    setPicks(out);
    loopWas.current = { seeds, side, made: usePicks.getState().picks };
    if (n <= 1) toast({ kind: "info", title: "That edge closes on itself: it is its own loop" }, 2400);
  };
  // every edge of the part like the picked ones
  const takeSimilar = () => {
    const more: Pick[] = [];
    for (const p of edges) {
      const e = p.data && p.range ? edgeAt(p.data, p.range[0]) : null;
      if (e && p.data) for (const x of similarEdges(p.data, e)) more.push(edgePick(p.partId, p.data, x));
    }
    const before = usePicks.getState().picks.length;
    addPicks(more, false);
    const added = usePicks.getState().picks.length - before;
    toast({ kind: "info", title: added ? `Added ${added} edge${added === 1 ? "" : "s"} like ${edges.length === 1 ? "it" : "them"}` : "No other edge of the part is like it" }, 2400);
  };
  const makeRound = (k: RoundKind) => {
    peek.current = null;
    const r = Number(size);
    if (!(r > 0)) return toast({ kind: "warn", title: `Give the ${k} a size in mm` });
    // tried first, shown, and not made at a size that doesn't build (the 3D view's round layer)
    if (roundActions.make) return void roundActions.make(k, r);
    const res = roundPicked(
      k,
      r,
      edgeGroups.map((g) => ({ block: g.block, edges: g.picks.map((p) => anchorOf("edge", p.at, p.range, p.data)) })),
    );
    if (!res.ok) return toast({ kind: "warn", title: res.why });
    toast({ kind: "success", title: res.title });
    clearPicks();
    void res.built.then((err) => err && toast({ kind: "warn", title: `The ${k} doesn't build`, detail: err }, 9000));
  };
  // two picks on two parts: the mates that fit them
  const [mate, setMate] = useState<{ a: { part: string; label: string; text: string }; b: { part: string; label: string; text: string }; choices: MateChoice[] } | { why: string } | null>(null);
  useEffect(() => {
    setMate(null);
    if (picks.length !== 2 || !model) return;
    const A = model.parts.find((p) => p.id === picks[0].partId);
    const B = model.parts.find((p) => p.id === picks[1].partId);
    if (!A || !B || A.name === B.name) return;
    let alive = true;
    facesFor(model.parts.filter((p) => p.name === A.name || p.name === B.name).map((p) => p.hash)).then(
      (cats) => {
        if (!alive) return;
        const ra = pickedRef(model, A, cats, picks[0].kind, picks[0].at);
        const rb = pickedRef(model, B, cats, picks[1].kind, picks[1].at);
        if (typeof ra === "string" || typeof rb === "string") return setMate({ why: typeof ra === "string" ? ra : (rb as string) });
        setMate({ a: { part: A.name, label: A.label, text: ra.text }, b: { part: B.name, label: B.label, text: rb.text }, choices: mateChoices(ra.geom, rb.geom) });
      },
      () => alive && setMate({ why: "The parts' faces could not be listed: try again once they have built" }),
    );
    return () => {
      alive = false;
    };
  }, [picks, model]);
  // a mate's choice under the pointer shows on the model, the part that moves where it would go
  const peekMate = (c: MateChoice) => {
    if (!mate || "why" in mate || !model) return;
    usePeek.setState({ src: addMate(realSource(), model, c, mate.a, mate.b).src });
  };
  useEffect(() => () => usePeek.setState({ src: null, plane: null }), []);
  const makeMate = (c: MateChoice) => {
    if (!mate || "why" in mate || !model) return;
    usePeek.setState({ src: null });
    const r = addMate(realSource(), model, c, mate.a, mate.b);
    commitSource(r.src, "you", `Mate ${mate.a.label} to ${mate.b.label}: ${c.kind}`);
    useMatePick.setState({ on: false });
    clearPicks();
    toast({ kind: "success", title: `Added ${r.line}` }, 5000);
  };
  const code = groups.map((g) => `${g.block}: ${selectorFor(g.picks)}`).join("\n");
  const ask = () => setDraft(`About ${groups.map((g) => `${countText(g.picks)} of ${g.block} (${selectorFor(g.picks)})`).join(" and ")}: `);

  return (
    <motion.div className="vp-float vp-selection pick-card" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ type: "spring", stiffness: 420, damping: 36 }}>
      <div className="row" style={{ marginBottom: 6 }}>
        <span style={{ color: "var(--cyan)", display: "inline-flex" }}>
          <FilterIcon filter={picks[0].kind} box={false} size={15} />
        </span>
        <div className="grow" style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {countText(picks)}
          <span className="muted" style={{ fontWeight: 400 }}>
            {" "}
            of {groups.length === 1 ? groups[0].label : `${groups.length} parts`}
          </span>
        </div>
        <button className="icon-btn sm" onClick={clearPicks} aria-label="Clear the picks" data-tip="Clear (Esc)">
          <Icon.X size={14} />
        </button>
      </div>
      <div className="mono" style={{ fontSize: 11, color: "var(--text-3)", lineHeight: 1.75 }}>
        {picks.slice(0, 6).map((p) => (
          <div key={pickKey(p)}>{infoText(infos.get(pickKey(p)), p.kind)}</div>
        ))}
        {picks.length > 6 && <div>and {picks.length - 6} more</div>}
      </div>
      {mate && "why" in mate && (
        <div className="muted" style={{ marginTop: 8, fontSize: 12, lineHeight: 1.4 }}>
          Mate: {mate.why}
        </div>
      )}
      {mate && !("why" in mate) && (
        <div className="pick-mate">
          <div className="row" style={{ gap: 6 }}>
            <span className="muted grow" style={{ fontSize: 12 }}>
              Mate: {mate.a.label} moves to meet {mate.b.label}
            </span>
            <button className="icon-btn sm" onClick={() => usePicks.setState({ picks: [picks[1], picks[0]] })} data-tip={`Swap: ${mate.b.label} moves instead`} aria-label="Swap which part moves">
              <Icon.Refresh size={13} />
            </button>
          </div>
          <div className="row" style={{ marginTop: 6, gap: 6, flexWrap: "wrap" }}>
            {mate.choices.map((c, i) => (
              <button
                key={c.kind}
                className={`btn sm ${i === 0 ? "primary" : ""}`}
                onClick={() => makeMate(c)}
                onPointerEnter={() => peekMate(c)}
                onPointerLeave={() => usePeek.setState({ src: null })}
                onFocus={() => peekMate(c)}
                onBlur={() => usePeek.setState({ src: null })}
                data-tip={`${c.tip}: mate … = ${c.kind}(${mate.a.text}, ${mate.b.text}${c.arg ? `, ${c.arg}` : ""})`}
              >
                {c.kind}
              </button>
            ))}
          </div>
        </div>
      )}
      {edges.length > 0 && (
        <>
          <div className="row" style={{ marginTop: 10, gap: 6, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 4 }} data-tip="Fillet radius or chamfer size, in mm: the result shows on the model as you type" data-tip-pos="top">
              <input
                className="input mono"
                style={{ width: 50 }}
                value={size}
                onChange={(e) => setSize(e.target.value)}
                onFocus={() => {
                  sizeFocused.current = true;
                  if (roundable) showRound(useRound.getState().kind);
                }}
                onBlur={() => {
                  sizeFocused.current = false;
                  showRound(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && roundable && makeRound(useRound.getState().kind)}
                aria-label="Fillet or chamfer size"
              />
              <span className="muted">mm</span>
            </label>
            {(["fillet", "chamfer"] as const).map((k) => (
              <button
                key={k}
                className={`btn sm ${round.shown?.kind === k ? "previewing" : ""}`}
                disabled={!roundable}
                onClick={() => makeRound(k)}
                onPointerEnter={() => roundable && showRound(k)}
                onPointerLeave={() => showRound(null)}
                onFocus={() => roundable && showRound(k)}
                onBlur={() => showRound(null)}
                data-tip={
                  roundable
                    ? `${k === "fillet" ? "Round" : "Bevel"} the ${edges.length === 1 ? "edge" : `${edges.length} edges`}: the result shows on the model while the pointer is here`
                    : `Only parts made in this design can be ${k === "fillet" ? "rounded" : "chamfered"}`
                }
                data-tip-pos="top"
              >
                {k === "fillet" ? <Icon.Fillet size={13} /> : <Icon.Chamfer size={13} />} {k === "fillet" ? "Fillet" : "Chamfer"}
              </button>
            ))}
            <button className="btn sm" onClick={takeLoop} data-tip="Take the loop the edge makes round a face it is on (press again for the face on its other side; or double-click an edge)">
              Loop
            </button>
            <button className="btn sm" onClick={takeSimilar} data-tip="Add every edge of the part like this one: the same shape, length and size, with its faces meeting the same way">
              Similar
            </button>
          </div>
          {roundable && (
            <RoundNote
              kind={round.kind}
              max={round.max}
              failed={round.failed}
              trying={round.shown?.state === "trying"}
              onUse={(r) => {
                useRound.setState({ size: String(r) });
                void roundActions.make?.(round.kind, r);
              }}
            />
          )}
        </>
      )}
      {faces.length > 0 && (
        <>
          <div className="row" style={{ marginTop: 10, gap: 6, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 4 }} data-tip="How far to push the faces out, in mm (negative pulls them in)">
              <input className="input mono" style={{ width: 44 }} value={dist} onChange={(e) => setDist(e.target.value)} onKeyDown={(e) => e.key === "Enter" && faceEditable && push()} aria-label="Push or pull distance" />
              <span className="muted">mm</span>
            </label>
            <button className="btn sm" disabled={!faceEditable} onClick={push} data-tip={faceEditable ? "Push the faces out by that much, or pull them in: the faces round them stretch to follow, and a hole or boss gets bigger or smaller" : "Only parts made in this design and imported files can be changed"}>
              <Icon.ArrowDown size={13} style={{ transform: "rotate(180deg)" }} /> Push/pull
            </button>
            <button className="btn sm" disabled={!faceEditable} onClick={() => direct({ k: "delete_faces" })} data-tip={faceEditable ? "Take the faces away and close the solid up: fill a hole or pocket, cut off a boss, make a round or chamfer a sharp edge again" : "Only parts made in this design and imported files can be changed"}>
              <Icon.Trash size={13} /> Delete
            </button>
            <button className={`btn sm ${moveBy !== null ? "primary" : ""}`} disabled={!faceEditable} onClick={() => setMoveBy(moveBy === null ? "10, 0, 0" : null)} data-tip={faceEditable ? "Move or copy the feature these faces make (a hole, pocket, slot or boss), closing up where it was" : "Only parts made in this design and imported files can be changed"}>
              <Icon.Move size={13} /> Move…
            </button>
          </div>
          {moveBy !== null && (
            <div className="row" style={{ marginTop: 6, gap: 6 }}>
              <input className="input mono grow" style={{ minWidth: 0 }} value={moveBy} onChange={(e) => setMoveBy(e.target.value)} onKeyDown={(e) => e.key === "Enter" && move()} placeholder="x, y, z" aria-label="Move by x, y, z in mm" data-tip="How far to move it: x, y, z in mm, in the part's own directions" autoFocus />
              <label className="row muted" style={{ gap: 4, fontSize: 12 }} data-tip="Leave the original where it is">
                <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> copy
              </label>
              <button className="btn sm primary" onClick={move}>
                {copy ? "Copy" : "Move"}
              </button>
            </div>
          )}
        </>
      )}
      <div className="row" style={{ marginTop: 10, gap: 6, flexWrap: "wrap" }}>
        {face?.type === "plane" && face.normal && (
          <button
            className="btn sm"
            onClick={() => {
              const f = planeForFace(face.point, face.normal!);
              usePeek.setState({ plane: null });
              clearPicks();
              createSketch(f.plane, f.offset);
            }}
            // the plane it would start on shows on the face
            onPointerEnter={() => usePeek.setState({ plane: { point: face.point, normal: face.normal!, size: Math.max(20, Math.sqrt(face.area ?? 400) * 1.4) } })}
            onPointerLeave={() => usePeek.setState({ plane: null })}
            data-tip="Start a sketch on this face"
          >
            <Icon.Edit size={13} /> Sketch on it
          </button>
        )}
        <button className="btn sm" onClick={ask} data-tip="Ask Claude about these">
          <Icon.Sparkle size={13} /> Ask
        </button>
        <button
          className="btn sm"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(
              () => toast({ kind: "success", title: "Copied the selector", detail: code.length > 120 ? `${code.slice(0, 117)}…` : code }),
              () => toast({ kind: "warn", title: "Could not copy", detail: code }),
            );
          }}
          data-tip="Copy as code: near() selectors to use in fillet(edges: …), shell(open: …) and the like"
        >
          <Icon.Code size={13} /> Copy as code
        </button>
        <button className="btn sm" onClick={() => useNaming.setState({ on: true })} data-tip="Keep this selection under a name, to pick it again later">
          <Icon.Plus size={13} /> Save set
        </button>
      </div>
    </motion.div>
  );
}

/** A small box for naming a selection set. */
function SetNamer() {
  const on = useNaming((s) => s.on);
  const [name, setName] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (on) {
      setName("");
      requestAnimationFrame(() => ref.current?.focus());
    }
  }, [on]);
  if (!on) return null;
  const save = () => {
    const model = useDesign.getState().model;
    const n = name.trim();
    if (!model || !n) return;
    const { picks } = usePicks.getState();
    const parts = useView.getState().selected;
    const set: SelectionSet = picks.length ? { name: n, picks: picks.map((p) => ({ partId: p.partId, kind: p.kind, at: p.at })) } : { name: n, parts };
    if (!set.parts?.length && !set.picks?.length) return useNaming.setState({ on: false });
    saveSet(model.name, set);
    useNaming.setState({ on: false });
    toast({ kind: "success", title: `Saved the set “${n}”`, detail: "Pick it again from the selection menu in the toolbar." }, 3000);
  };
  return (
    <motion.div className="vp-float pick-namer" style={{ left: "50%", top: 54, x: "-50%" }} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
      <span className="muted">Name the set</span>
      <input
        ref={ref}
        className="input"
        value={name}
        placeholder="mounting holes"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") save();
          if (e.key === "Escape") useNaming.setState({ on: false });
        }}
        aria-label="Selection set name"
      />
      <button className="btn sm primary" onClick={save} disabled={!name.trim()}>
        Save
      </button>
      <button className="icon-btn sm" onClick={() => useNaming.setState({ on: false })} aria-label="Cancel">
        <Icon.X size={13} />
      </button>
    </motion.div>
  );
}
