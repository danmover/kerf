// The sketch editor's drawing surface: an SVG layer over the 3D view that
// draws the open sketch on its plane (following the camera), and turns
// clicks and drags into sketch edits. Geometry is coloured by how
// constrained it is; dimensions and relations sit next to what they act on.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SceneController } from "../viewport/scene";
import { setSource, useDesign } from "../../core/engine";
import type { V2 } from "../../kernel/recipe";
import { budgetMs, solveSketch } from "../../sketch/solver";
import { buildProfile } from "../../sketch/regions";
import { addStatements, consId, deleteSelection, dimensionFor, fmt, fmtPt, nextName, setConstraintValue, suggestionsFor, takenNames, toggleConstruction, writePositions } from "../../sketch/edits";
import type { EvalSketch, SkConstraint } from "../../sketch/types";
import { MAX_POLYGON_SIDES, activeSketch, editSketch, exitSketch, flash, makePattern, patternSpec, setSelection, setTool, useSketch, type LiveSolve, type SketchTool } from "./session";
import { chainFrom, copyable, extendAt, extensionAt, mirrorStatement, offsetFor, offsetStatement, patternMoves, pieceAt, reflectAcross, trimAt } from "../../sketch/modify";
import { projectEdges } from "../../sketch/project";
import { insertDxfIntoSketch, pickDxf } from "../../app/dxf";
import { sampleEllipse, splinePolyline } from "../../sketch/curves";
import { kernel } from "../../kernel/client";
import { applyXforms } from "../../kernel/recipe";
import { Projector, add, arcPoints, ccwThrough, circlePoints, circleThrough, closestOnSeg, curvePoints, dist, len, mul, niceStep, positionsOf, pxDist, radiusOf, roundTo, snapAt, sub, type Positions, type Px, type Snap } from "./geom";
import { labelWidth, layoutDims, layoutGlyphs, type DimGfx } from "./dims";
import { commitSource } from "../../app/project";
import { useView } from "../../app/view";
import { evaluate } from "../../lang/evaluator";

type Draft =
  | { t: "line"; start: Snap }
  | { t: "rect"; a: Snap }
  | { t: "crect"; c: Snap }
  | { t: "rect3"; a: Snap; b?: Snap }
  | { t: "polygon"; c: Snap }
  | { t: "circle"; c: Snap }
  /** ellipse: the centre, then the end of its first axis */
  | { t: "ellipse"; c: Snap; a?: Snap }
  | { t: "arc"; a: Snap; b?: Snap }
  /** spline: the points clicked so far */
  | { t: "spline"; pts: Snap[] }
  | { t: "slot"; a: Snap; b?: Snap }
  | { t: "dim"; first: string }
  | { t: "box"; from: Px; to: Px; additive: boolean }
  | { t: "drag"; ids: string[]; circle?: string; from: V2; base: Positions; moved: boolean }
  | { t: "scrub"; index: number; fromX: number; start: number; moved: boolean; step: number; angle: boolean; base: string }
  /** offset: the chain picked, waiting for the side and distance */
  | { t: "offset"; ids: string[] }
  /** mirror: what to copy is chosen, waiting for the line to mirror across */
  | { t: "mirror" };

const HIDDEN_POINTS = new Set(["x_axis.end", "y_axis.end"]);
/** tools that change geometry already drawn: no snapping, the cursor picks curves */
const MODIFY = new Set<SketchTool>(["trim", "extend", "offset", "mirror", "pattern", "project"]);

export function SketchOverlay({ ctl }: { ctl: SceneController }) {
  const s = useSketch();
  const model = useDesign((d) => d.model);
  const sk = s.active ? (model?.sketches.find((x) => x.name === s.active) ?? null) : null;
  const root = useRef<HTMLDivElement>(null);
  const [, setTick] = useState(0);
  const [cursor, setCursor] = useState<{ px: Px; snap: Snap | null } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [typed, setTyped] = useState("");
  const [hoverDim, setHoverDim] = useState<number | null>(null);

  // follow the camera: redraw when the view matrix changes
  useEffect(() => {
    let last = "";
    return ctl.onRendered(() => {
      const k = ctl.camera.matrixWorld.elements.join(",") + ctl.camera.projectionMatrix.elements[0] + ":" + ctl.renderer.domElement.clientWidth + "x" + ctl.renderer.domElement.clientHeight;
      if (k !== last) {
        last = k;
        setTick((t) => t + 1);
      }
    });
  }, [ctl]);

  // leave the session if the sketch disappears (undo, rename, deleted in code)
  useEffect(() => {
    if (s.active && model && !sk) exitSketch();
  }, [s.active, model, sk]);

  // on entry the parts turn see-through and the camera faces the sketch; both go back on exit
  const enteredFor = useRef<string | null>(null);
  useEffect(() => {
    const camera = ctl.cameraState();
    const xray = useView.getState().xray;
    useView.setState({ xray: true });
    return () => {
      enteredFor.current = null;
      ctl.restoreCamera(camera);
      useView.setState({ xray });
    };
  }, [ctl]);
  useEffect(() => {
    if (sk && enteredFor.current !== sk.name) {
      enteredFor.current = sk.name;
      faceSketch(ctl, sk);
    }
  }, [sk, ctl]);
  // geometry that came in from a file may lie outside the view
  const faceCount = s.face;
  const faced = useRef(faceCount);
  useEffect(() => {
    if (faced.current === faceCount) return;
    faced.current = faceCount;
    const cur = activeSketch();
    if (cur) faceSketch(ctl, cur);
  }, [faceCount, ctl]);

  useEffect(() => {
    ctl.setSketchMode(!!s.active);
    return () => ctl.setSketchMode(false);
  }, [ctl, s.active]);

  useEffect(() => {
    // mirror with something already selected goes straight to picking the line to mirror across
    const st = useSketch.getState();
    const cur = activeSketch();
    const ready = st.tool === "mirror" && !!cur && copyable(cur, st.selection).length > 0;
    setDraft(ready ? { t: "mirror" } : null);
    if (ready) flash("Click the line to mirror across, or the x or y axis.");
    setTyped("");
  }, [s.tool, s.active]);

  const proj = useMemo(() => (sk ? new Projector(ctl, sk.frame) : null), [ctl, sk]);
  const P: Positions = useMemo(() => {
    if (!sk) return {};
    const base = positionsOf(sk);
    return s.live ? { ...base, ...s.live.points } : base;
  }, [sk, s.live]);
  const radii = s.live?.radii ?? {};

  // ---------------- pointer and keyboard handling ----------------

  const state = useRef({ sk, s, draft, typed, P, proj, cursor });
  state.current = { sk, s, draft, typed, P, proj, cursor };

  const local = (e: { clientX: number; clientY: number }): Px => {
    const r = root.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const hitTest = useCallback((px: Px, curvesOnly = false): string | null => {
    const { sk, P, proj } = state.current;
    if (!sk || !proj) return null;
    let best: { d: number; id: string } | null = null;
    for (const p of sk.points) {
      if (curvesOnly || HIDDEN_POINTS.has(p.id)) continue;
      const d = pxDist(proj.S(P[p.id]), px);
      if (d < 9 && (!best || d < best.d)) best = { d, id: p.id };
    }
    if (best) return best.id;
    for (const c of sk.curves) {
      const pts = curvePoints(sk, c, P, state.current.s.live?.radii).map(proj.S);
      for (let i = 0; i + 1 < pts.length; i++) {
        const d = segDist(px, pts[i], pts[i + 1]);
        if (d < 7 && (!best || d < best.d)) best = { d, id: c.id };
      }
    }
    return best?.id ?? null;
  }, []);

  useEffect(() => {
    if (!s.active) return;
    const host = root.current?.parentElement;
    if (!host) return;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const t = e.target as HTMLElement;
      if (t.closest(".sk-ui, .kb, .kb-card, .vp-float, input, button")) return;
      e.stopPropagation();
      e.preventDefault();
      host.setPointerCapture?.(e.pointerId);
      pointerDown(e);
    };
    const onMove = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest?.(".sk-ui")) return;
      pointerMove(e);
    };
    const onUp = (e: PointerEvent) => {
      if (e.button !== 0) return;
      pointerUp(e);
    };
    const onCancel = () => pointerCancel();
    const onDbl = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest(".sk-ui, .kb, .kb-card, .vp-float")) return;
      e.stopPropagation();
      const { draft } = state.current;
      if (draft?.t === "line") setDraft(null);
      if (draft?.t === "spline") finishSpline(draft.pts, false);
    };
    host.addEventListener("pointerdown", onDown, true);
    host.addEventListener("pointermove", onMove, true);
    host.addEventListener("pointerup", onUp, true);
    host.addEventListener("pointercancel", onCancel, true);
    host.addEventListener("dblclick", onDbl, true);
    const onLeave = () => setCursor(null);
    host.addEventListener("pointerleave", onLeave);
    return () => {
      host.removeEventListener("pointerleave", onLeave);
      host.removeEventListener("pointerdown", onDown, true);
      host.removeEventListener("pointermove", onMove, true);
      host.removeEventListener("pointerup", onUp, true);
      host.removeEventListener("pointercancel", onCancel, true);
      host.removeEventListener("dblclick", onDbl, true);
    };
    // handlers read the latest state through `state`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.active]);

  useEffect(() => {
    if (!s.active) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || el.closest?.(".cm-editor"))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // a dialog on top (the drawing pad, settings) keeps its own shortcuts
      if (document.querySelector('.overlay:not([aria-hidden="true"]) [aria-modal="true"]')) return;
      if (keyDown(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.active]);

  function sketchAt(px: Px): V2 | null {
    return state.current.proj?.toSketch(px.x, px.y) ?? null;
  }

  function snapFor(px: Px, opts: { exclude?: Set<string>; from?: V2 } = {}): Snap | null {
    const { sk, P, proj } = state.current;
    if (!sk || !proj) return null;
    const raw = sketchAt(px);
    if (!raw) return null;
    return snapAt(sk, P, proj, px, raw, opts);
  }

  function pointerDown(e: PointerEvent) {
    const { sk, s, draft } = state.current;
    if (!sk) return;
    const px = local(e);
    const tool = s.tool;
    const dimEl = (e.target as HTMLElement).closest?.("[data-dim]") as HTMLElement | null;
    const conEl = (e.target as HTMLElement).closest?.("[data-con]") as HTMLElement | null;
    if (tool === "select" || (tool === "dimension" && dimEl)) {
      if (dimEl) {
        const index = Number(dimEl.dataset.dim);
        const c = sk.constraints.find((q) => q.index === index);
        if (!c) return;
        const literal = /^-?\d+(\.\d+)?$/.test((c.valueText ?? "").trim());
        if (literal) {
          const scale = state.current.proj!.scale();
          setDraft({ t: "scrub", index, fromX: px.x, start: c.value ?? 0, moved: false, step: c.kind === "angle" ? 0.5 : niceStep(scale * 1.5), angle: c.kind === "angle", base: useDesign.getState().source });
        } else useSketch.setState({ editDim: index });
        setSelection([`#${index}`]);
        return;
      }
      if (conEl) {
        const id = `#${conEl.dataset.con}`;
        setSelection(e.shiftKey ? toggle(s.selection, id) : [id]);
        return;
      }
      const hit = hitTest(px);
      if (hit) {
        const sel = e.shiftKey ? toggle(s.selection, hit) : s.selection.includes(hit) ? s.selection : [hit];
        setSelection(sel);
        const raw = sketchAt(px);
        if (!raw) return;
        const curve = sk.curves.find((c) => c.id === hit);
        if (curve?.kind === "circle") setDraft({ t: "drag", ids: [], circle: curve.id, from: raw, base: state.current.P, moved: false });
        else setDraft({ t: "drag", ids: curve ? [...new Set(curve.pts)] : [hit], from: raw, base: state.current.P, moved: false });
        return;
      }
      setDraft({ t: "box", from: px, to: px, additive: e.shiftKey });
      return;
    }
    if (tool === "dimension") {
      const hit = hitTest(px);
      if (draft?.t === "dim") {
        placeDimension(hit ? [draft.first, hit] : [draft.first]);
        setDraft(null);
      } else if (hit) {
        setDraft({ t: "dim", first: hit });
        setSelection([hit]);
      }
      return;
    }
    if (MODIFY.has(tool)) return modifyDown(e, px);
    const snap = draftSnap(px);
    if (!snap) return;
    switch (tool) {
      case "point":
        addPoint(snap);
        return;
      case "line":
        if (draft?.t === "line") finishLine(draft.start, snap);
        else setDraft({ t: "line", start: snap });
        return;
      case "rect":
        if (draft?.t === "rect") {
          addRect(draft.a, snap);
          setDraft(null);
        } else setDraft({ t: "rect", a: snap });
        return;
      case "circle":
        if (draft?.t === "circle") {
          addCircle(draft.c, dist(draft.c.p, snap.p));
          setDraft(null);
        } else setDraft({ t: "circle", c: snap });
        return;
      case "ellipse":
        if (draft?.t === "ellipse" && draft.a) {
          addEllipse(draft.c, ellipseFrom(draft.c.p, draft.a.p, snap.p));
          setDraft(null);
          setTyped("");
        } else if (draft?.t === "ellipse") {
          if (pxDist(state.current.proj!.S(draft.c.p), px) < 4) return;
          setDraft({ ...draft, a: snap });
        } else setDraft({ t: "ellipse", c: snap });
        return;
      case "spline": {
        if (draft?.t !== "spline") return setDraft({ t: "spline", pts: [snap] });
        const proj = state.current.proj!;
        const last = draft.pts[draft.pts.length - 1];
        // the same place again (the second click of a double-click): nothing new
        if ((snap.ref && snap.ref === last.ref) || pxDist(proj.S(last.p), px) < 4) return;
        // back on the first point: the curve closes round
        const first = draft.pts[0];
        if (draft.pts.length >= 3 && ((snap.ref && snap.ref === first.ref) || pxDist(proj.S(first.p), px) < 8)) return finishSpline(draft.pts, true);
        setDraft({ t: "spline", pts: [...draft.pts, snap] });
        return;
      }
      case "arc":
        if (draft?.t === "arc" && draft.b) {
          addArc(draft.a, draft.b, snap.p);
          setDraft(null);
        } else if (draft?.t === "arc") setDraft({ ...draft, b: snap });
        else setDraft({ t: "arc", a: snap });
        return;
      case "slot":
        if (draft?.t === "slot" && draft.b) {
          addSlot(draft.a, draft.b, snap.p);
          setDraft(null);
        } else if (draft?.t === "slot") setDraft({ ...draft, b: snap });
        else setDraft({ t: "slot", a: snap });
        return;
      case "crect":
        if (draft?.t === "crect") {
          addCenterRect(draft.c, snap);
          setDraft(null);
        } else setDraft({ t: "crect", c: snap });
        return;
      case "rect3":
        if (draft?.t === "rect3" && draft.b) {
          addRect3(draft.a, draft.b, snap.p);
          setDraft(null);
        } else if (draft?.t === "rect3") setDraft({ ...draft, b: snap });
        else setDraft({ t: "rect3", a: snap });
        return;
      case "polygon":
        if (draft?.t === "polygon") {
          addPolygon(draft.c, snap, useSketch.getState().polygonSides);
          setDraft(null);
          setTyped("");
        } else setDraft({ t: "polygon", c: snap });
        return;
    }
  }

  /** Snap for drawing tools, with horizontal/vertical inference for lines. */
  function draftSnap(px: Px): Snap | null {
    const { draft } = state.current;
    const from = draft?.t === "line" ? draft.start.p : draft?.t === "rect" ? draft.a.p : draft?.t === "crect" || draft?.t === "polygon" || (draft?.t === "ellipse" && !draft.a) ? draft.c.p : draft?.t === "rect3" && !draft.b ? draft.a.p : draft?.t === "spline" ? draft.pts[draft.pts.length - 1].p : undefined;
    const snap = snapFor(px, { from });
    if (!snap) return null;
    return snap;
  }

  // drags and scrubs solve at most once per frame; releasing runs what is still waiting
  const frame = useRef<{ id: number; run: () => void } | null>(null);
  const perFrame = (run: () => void) => {
    if (frame.current) cancelAnimationFrame(frame.current.id);
    const f = { id: 0, run };
    f.id = requestAnimationFrame(() => {
      if (frame.current === f) frame.current = null;
      run();
    });
    frame.current = f;
  };
  const flushFrame = (run = true) => {
    const f = frame.current;
    if (!f) return;
    cancelAnimationFrame(f.id);
    frame.current = null;
    if (run) f.run();
  };

  function pointerMove(e: PointerEvent) {
    const px = local(e);
    const { draft, sk, s } = state.current;
    if (!sk) return;
    if (draft?.t === "box") {
      setDraft({ ...draft, to: px });
      return;
    }
    if (draft?.t === "scrub") {
      const dx = px.x - draft.fromX;
      if (!draft.moved && Math.abs(dx) < 3) return;
      const v = roundTo(draft.start + dx * (draft.angle ? 0.5 : draft.step / 1.5) * 0.5, draft.step);
      const c = sk.constraints.find((q) => q.index === draft.index);
      if (!c) return;
      if (!draft.moved) setDraft({ ...draft, moved: true });
      perFrame(() => {
        const cur = activeSketch();
        const cc = cur?.constraints.find((q) => q.index === draft.index);
        if (!cc || (cc.kind !== "angle" && v <= 0)) return;
        editSketch((src) => setConstraintValue(src, cc, v), `${cc.kind} = ${fmt(v)}`, { live: true });
      });
      return;
    }
    if (draft?.t === "drag") {
      const raw = sketchAt(px);
      if (!raw) return;
      if (!draft.moved && pxDist(state.current.proj!.S(raw), state.current.proj!.S(draft.from)) < 3) return;
      if (!draft.moved) setDraft({ ...draft, moved: true });
      // the grabbed point lands on round numbers for the zoom level, so moved coordinates stay tidy
      const step = niceStep(state.current.proj!.scale(raw));
      const anchor = draft.ids.length ? draft.base[draft.ids[0]] : undefined;
      const want = add(anchor ?? draft.from, sub(raw, draft.from));
      const d = anchor ? sub([roundTo(want[0], step), roundTo(want[1], step)], anchor) : sub(raw, draft.from);
      perFrame(() => useSketch.setState({ live: dragSolve(sk, draft, d, raw, step) }));
      return;
    }
    const modify = MODIFY.has(s.tool);
    const hover = s.tool === "select" || s.tool === "dimension" ? hitTest(px) : modify ? modifyHover(px) : null;
    if (hover !== s.hover) useSketch.setState({ hover });
    const snap = s.tool === "select" || modify ? null : draftSnap(px);
    setCursor({ px, snap });
  }

  function pointerUp(e: PointerEvent) {
    flushFrame();
    const { draft, sk } = state.current;
    if (!sk || !draft) return;
    if (draft.t === "box") {
      const sel = boxSelect(sk, state.current.P, state.current.proj!, draft.from, draft.to);
      const moved = pxDist(draft.from, draft.to) > 4;
      setSelection(moved ? (draft.additive ? [...new Set([...state.current.s.selection, ...sel])] : sel) : draft.additive ? state.current.s.selection : []);
      setDraft(null);
      return;
    }
    if (draft.t === "scrub") {
      setDraft(null);
      if (!draft.moved) useSketch.setState({ editDim: draft.index });
      else {
        // record the scrub as one version that undoes back to where it started
        const final = useDesign.getState().source;
        const c = activeSketch()?.constraints.find((q) => q.index === draft.index);
        if (final !== draft.base) commitSource(final, "you", `Sketch ${sk.name}: ${c ? `${c.kind} ${c.args.join(", ")} = ${c.valueText ?? fmt(c.value ?? 0)}` : "changed a dimension"}`, { undoBase: draft.base });
      }
      return;
    }
    if (draft.t === "drag") {
      setDraft(null);
      const live = useSketch.getState().live;
      if (draft.moved && live) {
        const ids = draft.circle ? [draft.circle] : draft.ids;
        const stuck = draft.ids.filter((id) => sk.points.find((p) => p.id === id && !p.literal && p.coordSpan));
        editSketch((src, cur) => writePositions(src, cur, live.points, live.radii), `moved ${ids.join(", ")}`);
        if (stuck.length) flash(`${stuck.join(", ")} is placed by a formula; change the formula or its parameters to move it.`);
        else if (!live.ok) flash("That position does not fit the constraints; the nearest fit was kept.");
      } else if (!draft.moved && draft.ids.length === 1) {
        const p = sk.points.find((q) => q.id === draft.ids[0]);
        if (p && (p.status === "defined" || p.status === "fixed")) flash(`${p.id} is fully defined. Change a dimension to move it.`);
      }
      useSketch.setState({ live: null });
      void e;
    }
  }

  /** The browser took the pointer away (a touch scroll, a system gesture): drop drags and scrubs. */
  function pointerCancel() {
    flushFrame(false);
    const { draft } = state.current;
    if (!draft) return;
    if (draft.t === "scrub" && draft.moved && useDesign.getState().source !== draft.base) setSource(draft.base);
    if (draft.t === "drag" || draft.t === "scrub" || draft.t === "box") {
      setDraft(null);
      useSketch.setState({ live: null });
    }
  }

  // ---------------- creating geometry ----------------

  const consPrefix = () => (useSketch.getState().construction ? "construction " : "");
  const arg = (sn: Snap) => sn.ref ?? fmtPt(sn.p);
  const extras = (sn: Snap, name: string): string[] => (sn.ref ? [] : sn.on ? [`coincident ${name}, ${sn.on}`] : sn.mid ? [`midpoint ${name}, ${sn.mid}`] : []);

  function hv(a: V2, b: V2): "h" | "v" | null {
    const d = sub(b, a);
    const ang = Math.abs(Math.atan2(d[1], d[0]) * (180 / Math.PI));
    if (len(d) < 1e-9) return null;
    if (ang < 3 || ang > 177) return "h";
    if (Math.abs(ang - 90) < 3) return "v";
    return null;
  }

  function lineEnd(start: Snap, end: Snap, typedLen?: number): { end: Snap; hv: "h" | "v" | null } {
    let e = end;
    let k = !end.ref ? hv(start.p, end.p) : null;
    if (k === "h") e = { ...e, p: [e.p[0], start.p[1]] };
    if (k === "v") e = { ...e, p: [start.p[0], e.p[1]] };
    if (typedLen && typedLen > 0) {
      const d = sub(e.p, start.p);
      const l = len(d) || 1;
      e = { p: add(start.p, mul(d, typedLen / l)), guides: [] };
      k = hv(start.p, e.p);
    }
    return { end: e, hv: k };
  }

  function finishLine(start: Snap, endIn: Snap, typedLen?: number) {
    const cur = activeSketch();
    if (!cur) return;
    const { end, hv: k } = lineEnd(start, endIn, typedLen);
    if (dist(start.p, end.p) < 1e-6) return;
    const taken = takenNames(cur);
    const n = nextName(taken, "l");
    const cons = [...extras(start, `${n}.start`), ...extras(end, `${n}.end`)];
    if (k === "h") cons.push(`horizontal ${n}`);
    if (k === "v") cons.push(`vertical ${n}`);
    if (typedLen) cons.push(`length ${n} = ${fmt(typedLen)}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}line ${n} = ${arg(start)} -> ${arg(end)}`], constraints: cons }), `added line ${n}`);
    // keep drawing from the new end unless the line closed onto existing geometry
    if (end.ref && end.ref !== start.ref) setDraft(null);
    else setDraft({ t: "line", start: { p: end.p, ref: `${n}.end`, guides: [] } });
  }

  function addPoint(sn: Snap) {
    const cur = activeSketch();
    if (!cur || sn.ref) return;
    const n = nextName(takenNames(cur), "p");
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`point ${n} = ${fmtPt(sn.p)}`], constraints: extras(sn, n) }), `added point ${n}`);
  }

  function addRect(a: Snap, c: Snap, size?: [number, number]) {
    const cur = activeSketch();
    if (!cur) return;
    let C = c;
    if (size) C = { p: [a.p[0] + size[0] * Math.sign(c.p[0] - a.p[0] || 1), a.p[1] + size[1] * Math.sign(c.p[1] - a.p[1] || 1)], guides: [] };
    if (Math.abs(C.p[0] - a.p[0]) < 1e-6 || Math.abs(C.p[1] - a.p[1]) < 1e-6) return;
    const taken = takenNames(cur);
    const [l1, l2, l3, l4] = [nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l")];
    const cp = consPrefix();
    const geometry = [
      `${cp}line ${l1} = ${arg(a)} -> ${fmtPt([C.p[0], a.p[1]])}`,
      `${cp}line ${l2} = ${l1}.end -> ${arg(C)}`,
      `${cp}line ${l3} = ${l2}.end -> ${fmtPt([a.p[0], C.p[1]])}`,
      `${cp}line ${l4} = ${l3}.end -> ${l1}.start`,
    ];
    const cons = [`horizontal ${l1}, ${l3}`, `vertical ${l2}, ${l4}`, ...extras(a, `${l1}.start`), ...extras(C, `${l2}.end`)];
    if (size) cons.push(`length ${l1} = ${fmt(size[0])}`, `length ${l2} = ${fmt(size[1])}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added rectangle ${l1}–${l4}`);
  }

  /** A rectangle drawn out from its centre: the corner clicked and the one opposite stay symmetric about the centre. */
  function addCenterRect(c: Snap, k: Snap, size?: [number, number]) {
    const cur = activeSketch();
    if (!cur) return;
    let K = k;
    if (size) K = { p: [c.p[0] + (size[0] / 2) * Math.sign(k.p[0] - c.p[0] || 1), c.p[1] + (size[1] / 2) * Math.sign(k.p[1] - c.p[1] || 1)], guides: [] };
    if (Math.abs(K.p[0] - c.p[0]) < 1e-6 || Math.abs(K.p[1] - c.p[1]) < 1e-6) return;
    const taken = takenNames(cur);
    const [l1, l2, l3, l4] = [nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l")];
    const P1: V2 = [2 * c.p[0] - K.p[0], 2 * c.p[1] - K.p[1]];
    const cp = consPrefix();
    const geometry = [
      `${cp}line ${l1} = ${fmtPt(P1)} -> ${fmtPt([K.p[0], P1[1]])}`,
      `${cp}line ${l2} = ${l1}.end -> ${arg(K)}`,
      `${cp}line ${l3} = ${l2}.end -> ${fmtPt([P1[0], K.p[1]])}`,
      `${cp}line ${l4} = ${l3}.end -> ${l1}.start`,
    ];
    const cons = [`horizontal ${l1}, ${l3}`, `vertical ${l2}, ${l4}`, ...extras(K, `${l2}.end`)];
    // the centre: a point already there (the origin, a line end), or a new construction point
    let centre = c.ref;
    if (!centre) {
      centre = nextName(taken, "p");
      geometry.push(`point ${centre} = ${fmtPt(c.p)}`);
      cons.push(...extras(c, centre));
    }
    cons.push(`symmetric ${l1}.start, ${l2}.end, ${centre}`);
    if (size) cons.push(`length ${l1} = ${fmt(size[0])}`, `length ${l2} = ${fmt(size[1])}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added centre rectangle ${l1}–${l4}`);
  }

  /** A rectangle at any angle: one side from a to b, the width out to m. */
  function addRect3(a: Snap, b: Snap, m: V2) {
    const cur = activeSketch();
    if (!cur) return;
    const d0 = sub(b.p, a.p);
    const L = len(d0);
    if (L < 1e-6) return;
    const nrm: V2 = [-d0[1] / L, d0[0] / L];
    const scale = state.current.proj?.scale(a.p) ?? 1;
    const w = roundTo((m[0] - a.p[0]) * nrm[0] + (m[1] - a.p[1]) * nrm[1], niceStep(scale));
    if (Math.abs(w) < 1e-6) return flash("Move the last point off the first side to give the rectangle a width.");
    const taken = takenNames(cur);
    const [l1, l2, l3, l4] = [nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l"), nextName(taken, "l")];
    const cp = consPrefix();
    const geometry = [
      `${cp}line ${l1} = ${arg(a)} -> ${arg(b)}`,
      `${cp}line ${l2} = ${l1}.end -> ${fmtPt(add(b.p, mul(nrm, w)))}`,
      `${cp}line ${l3} = ${l2}.end -> ${fmtPt(add(a.p, mul(nrm, w)))}`,
      `${cp}line ${l4} = ${l3}.end -> ${l1}.start`,
    ];
    const cons = [`perpendicular ${l1}, ${l2}`, `parallel ${l1}, ${l3}`, `parallel ${l2}, ${l4}`, ...extras(a, `${l1}.start`), ...extras(b, `${l1}.end`)];
    const way = hv(a.p, b.p);
    if (way) cons.push(`${way === "h" ? "horizontal" : "vertical"} ${l1}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added rectangle ${l1}–${l4}`);
  }

  /** A regular polygon: equal sides with their corners on a construction circle round the centre. */
  function addPolygon(c: Snap, k: Snap, n: number) {
    const cur = activeSketch();
    if (!cur) return;
    const R = dist(c.p, k.p);
    if (R < 1e-6 || n < 3) return;
    const taken = takenNames(cur);
    const circ = nextName(taken, "c");
    const lines = Array.from({ length: n }, () => nextName(taken, "l"));
    const a0 = Math.atan2(k.p[1] - c.p[1], k.p[0] - c.p[0]);
    const corner = (i: number): V2 => [c.p[0] + R * Math.cos(a0 + (2 * Math.PI * i) / n), c.p[1] + R * Math.sin(a0 + (2 * Math.PI * i) / n)];
    const cp = consPrefix();
    const geometry = [`construction circle ${circ} = ${arg(c)}, d: ${fmt(2 * R)}`];
    lines.forEach((l, i) => {
      const from = i === 0 ? arg(k) : `${lines[i - 1]}.end`;
      const to = i === n - 1 ? `${lines[0]}.start` : fmtPt(corner(i + 1));
      geometry.push(`${cp}line ${l} = ${from} -> ${to}`);
    });
    const cons = [...extras(c, `${circ}.center`), ...extras(k, `${lines[0]}.start`), ...lines.map((l) => `coincident ${l}.start, ${circ}`), `equal ${lines.join(", ")}`];
    // a corner straight across or up from the centre keeps the polygon from turning
    const way = hv(c.p, k.p);
    if (way) cons.push(`${way === "h" ? "horizontal" : "vertical"} ${circ}.center, ${lines[0]}.start`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added ${n}-sided polygon ${lines[0]}–${lines[n - 1]}`);
  }

  function addCircle(c: Snap, r: number, exact?: number) {
    const cur = activeSketch();
    const scale = state.current.proj?.scale(c.p) ?? 1;
    const rr = exact ? exact / 2 : roundTo(r, niceStep(scale));
    if (!cur || !(rr > 0)) return;
    const n = nextName(takenNames(cur), "c");
    const cons = extras(c, `${n}.center`);
    if (exact) cons.push(`diameter ${n} = ${fmt(exact)}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}circle ${n} = ${arg(c)}, d: ${fmt(2 * rr)}`], constraints: cons }), `added circle ${n}`);
  }

  /** An ellipse round c: the radii and turn come from where its axes were clicked (or a typed width and height). */
  function addEllipse(c: Snap, e: { rx: number; ry: number; angle: number }) {
    const cur = activeSketch();
    if (!cur) return;
    if (!(e.rx > 0) || !(e.ry > 0)) return flash("Move the last point away from the first axis to give the ellipse its width.");
    const n = nextName(takenNames(cur), "e");
    const turn = e.angle ? `, angle: ${fmt(e.angle)}` : "";
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}ellipse ${n} = ${arg(c)}, rx: ${fmt(e.rx)}, ry: ${fmt(e.ry)}${turn}`], constraints: extras(c, `${n}.center`) }), `added ellipse ${n}`);
  }

  const ellipseFrom = (c: V2, a: V2, m: V2 | null) => ellipseThrough(c, a, m, niceStep(state.current.proj?.scale(c) ?? 1));

  /** A spline through the points clicked; closed when the last click went back to the first point. */
  function finishSpline(pts: Snap[], closed: boolean) {
    const cur = activeSketch();
    if (!cur) return;
    if (pts.length < 3) {
      if (pts.length === 2) flash("A spline needs three points or more; for two, draw a line.");
      setDraft(null);
      return;
    }
    const n = nextName(takenNames(cur), "s");
    const cons = pts.flatMap((sn, k) => extras(sn, `${n}.p${k + 1}`));
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}spline ${n} = ${pts.map(arg).join(", ")}${closed ? ", closed: true" : ""}`], constraints: cons }), `added spline ${n}`);
    setDraft(null);
  }

  function addArc(a: Snap, b: Snap, m: V2) {
    const cur = activeSketch();
    if (!cur) return;
    const ctr = circleThrough(a.p, b.p, m);
    if (!ctr) return flash("Those three points are in a line; move the last one off the line to make an arc.");
    const ccw = ccwThrough(ctr, a.p, b.p, m);
    const [s1, s2] = ccw ? [a, b] : [b, a];
    const n = nextName(takenNames(cur), "a");
    const cons = [...extras(s1, `${n}.start`), ...extras(s2, `${n}.end`)];
    // tangent to a line it starts from, when drawn that way
    for (const sn of [a, b]) {
      if (!sn.ref) continue;
      const line = cur.curves.find((c) => c.kind === "line" && c.pts.includes(sn.ref!));
      if (!line) continue;
      const P = state.current.P;
      const d = sub(P[line.pts[1]], P[line.pts[0]]);
      const rv = sub(sn.p, ctr);
      const c = Math.abs(d[0] * rv[0] + d[1] * rv[1]) / ((len(d) || 1) * (len(rv) || 1));
      if (c < Math.sin((6 * Math.PI) / 180)) cons.push(`tangent ${line.id}, ${n}`);
    }
    editSketch((src, sk2) => addStatements(src, sk2, { geometry: [`${consPrefix()}arc ${n} = ${arg(s1)} -> ${arg(s2)}, center: ${fmtPt(ctr)}`], constraints: cons }), `added arc ${n}`);
  }

  function addSlot(a: Snap, b: Snap, m: V2) {
    const cur = activeSketch();
    if (!cur) return;
    const d0 = sub(b.p, a.p);
    const L = len(d0);
    if (L < 1e-6) return;
    const d: V2 = [d0[0] / L, d0[1] / L];
    const nrm: V2 = [-d[1], d[0]];
    const scale = state.current.proj?.scale(a.p) ?? 1;
    const r = Math.max(roundTo(Math.abs((m[0] - a.p[0]) * nrm[0] + (m[1] - a.p[1]) * nrm[1]), niceStep(scale)), niceStep(scale));
    const taken = takenNames(cur);
    const [l1, a1, l2, a2] = [nextName(taken, "l"), nextName(taken, "a"), nextName(taken, "l"), nextName(taken, "a")];
    const cp = consPrefix();
    const at = (c: V2, k: number): V2 => add(c, mul(nrm, k * r));
    const geometry = [
      `${cp}line ${l1} = ${fmtPt(at(a.p, -1))} -> ${fmtPt(at(b.p, -1))}`,
      `${cp}arc ${a1} = ${l1}.end -> ${fmtPt(at(b.p, 1))}, center: ${arg(b)}`,
      `${cp}line ${l2} = ${a1}.end -> ${fmtPt(at(a.p, 1))}`,
      `${cp}arc ${a2} = ${l2}.end -> ${l1}.start, center: ${arg(a)}`,
    ];
    const cons = [`tangent ${l1}, ${a1}`, `tangent ${a1}, ${l2}`, `tangent ${l2}, ${a2}`, `tangent ${a2}, ${l1}`, `equal ${a1}, ${a2}`, ...extras(a, `${a2}.center`), ...extras(b, `${a1}.center`)];
    const way = hv(a.p, b.p);
    if (way) cons.push(`${way === "h" ? "horizontal" : "vertical"} ${l1}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added slot ${l1}, ${a1}, ${l2}, ${a2}`);
  }

  function placeDimension(ids: string[]) {
    const cur = activeSketch();
    if (!cur) return;
    const sug = dimensionFor(cur, ids);
    if (!sug) return flash("Pick a line, circle, arc, or two items to measure between.");
    applySuggestion(sug.stmt, true);
  }

  // ---------------- changing geometry already drawn ----------------

  /** The x or y axis under the cursor, for mirroring across. */
  function axisAt(px: Px): "x_axis" | "y_axis" | null {
    const raw = sketchAt(px);
    const proj = state.current.proj;
    if (!raw || !proj) return null;
    const k = proj.scale(raw);
    const toX = Math.abs(raw[1]) * k;
    const toY = Math.abs(raw[0]) * k;
    if (Math.min(toX, toY) > 7) return null;
    return toX <= toY ? "x_axis" : "y_axis";
  }

  /** What a click would act on with the trim, extend, offset, mirror and pattern tools. */
  function modifyHover(px: Px): string | null {
    const { s, draft, sk } = state.current;
    switch (s.tool) {
      case "trim":
      case "extend":
        return hitTest(px, true);
      case "offset":
        return draft?.t === "offset" ? null : hitTest(px, true);
      case "mirror": {
        if (draft?.t !== "mirror") return hitTest(px);
        // waiting for the line to mirror across: a line, or else the x or y axis
        const h = hitTest(px, true);
        if (h) return sk?.curves.find((c) => c.id === h)?.kind === "line" ? h : null;
        return axisAt(px);
      }
      case "pattern":
        return hitTest(px);
      default:
        return null;
    }
  }

  function modifyDown(e: PointerEvent, px: Px) {
    const { sk, s, draft } = state.current;
    const raw = sketchAt(px);
    if (!sk || !raw) return;
    switch (s.tool) {
      case "trim":
      case "extend": {
        const hit = hitTest(px, true);
        if (!hit) return flash(s.tool === "trim" ? "Click the piece of a curve to cut away." : "Click a line or arc near the loose end to extend.");
        const cur = activeSketch();
        if (!cur) return;
        const r = (s.tool === "trim" ? trimAt : extendAt)(useDesign.getState().source, cur, hit, raw);
        if ("error" in r) return flash(r.error);
        editSketch(() => r.src, r.message);
        useSketch.setState({ hover: null, selection: [] });
        return;
      }
      case "offset": {
        if (draft?.t === "offset") return commitOffset(draft.ids, raw);
        const hit = hitTest(px, true);
        if (!hit) return flash("Click the curve to offset; the curves joined to it come too.");
        setDraft({ t: "offset", ids: chainFrom(sk, hit) });
        setTyped("");
        return flash("Move to the side the copy goes and click, or type the distance and press Enter.");
      }
      case "mirror": {
        if (draft?.t === "mirror" && !e.shiftKey) {
          const about = modifyHover(px);
          if (!about) return flash("Click the line to mirror across, or the x or y axis. Esc to change what is mirrored.");
          const ids = copyable(sk, s.selection).filter((id) => id !== about);
          if (!ids.length) {
            setDraft(null);
            return flash("Select what to mirror first, then press Enter.");
          }
          if (addCopy(mirrorStatement(ids, about), `mirrored ${ids.join(", ")} across ${about}`)) {
            setSelection([]);
            setTool("select");
          }
          return;
        }
        const hit = hitTest(px);
        if (hit) return setSelection(toggle(s.selection, hit));
        setDraft({ t: "box", from: px, to: px, additive: true });
        return;
      }
      case "pattern": {
        const pu = useSketch.getState().pattern;
        const hit = hitTest(px);
        if (pu.pickCentre) {
          const c = hit ? sk.curves.find((q) => q.id === hit) : undefined;
          if (!hit || c?.kind === "line") return flash("Click a point, or a circle or arc for its centre.");
          useSketch.setState({ pattern: { ...pu, mode: "ring", around: hit, pickCentre: false } });
          return;
        }
        if (hit) return setSelection(toggle(s.selection, hit));
        setDraft({ t: "box", from: px, to: px, additive: true });
        return;
      }
      case "project":
        void projectAt(e.clientX, e.clientY);
        return;
    }
  }

  /** Offset the chain to the cursor's side, by the typed distance or the cursor's own (on round numbers for the zoom). */
  function commitOffset(ids: string[], raw: V2, distance?: number) {
    const cur = activeSketch();
    const proj = state.current.proj;
    if (!cur || !proj) return;
    const o = offsetFor(cur, ids, raw, { distance, step: niceStep(proj.scale(raw)) });
    if (!o) return flash("Move the cursor off the curve, to the side the copy goes.");
    if (addCopy(offsetStatement(ids, o.by), `offset ${ids.join(", ")} by ${fmt(Math.abs(o.by))}`)) {
      setDraft(null);
      setTyped("");
      setTool("select");
    }
  }

  /** Add a mirror or offset statement, unless it would not work out: then say why and leave the sketch alone. */
  function addCopy(stmt: string, message: string): boolean {
    const cur = activeSketch();
    if (!cur) return false;
    const { source, model } = useDesign.getState();
    const next = addStatements(source, cur, { geometry: [stmt] });
    const had = new Set((model?.diagnostics ?? []).filter((d) => d.severity === "error").map((d) => d.message));
    const fresh = evaluate(next).diagnostics.find((d) => d.severity === "error" && !had.has(d.message));
    if (fresh) {
      flash(fresh.message.split(". ")[0] + ".");
      return false;
    }
    editSketch(() => next, message);
    return true;
  }

  /** Bring the edges of the face under the cursor into the sketch, fixed where they are. */
  async function projectAt(x: number, y: number) {
    // the parts are see-through while sketching, and still there to project from
    const hit = ctl.hitAt(x, y, { ghosts: true });
    const part = hit ? useDesign.getState().model?.parts.find((p) => p.id === hit.id) : undefined;
    if (!hit || !part) return flash("Click a face of a part to bring its edges into this sketch.");
    flash(`Reading that face of ${part.id}…`);
    try {
      await kernel.ready();
      const res = await kernel.inspectPart({ hash: part.hash, recipe: part.recipe, label: part.id, at: hit.local, outline: true });
      const cur = activeSketch();
      if (!cur) return;
      const r = projectEdges(cur, res.pick?.outline ?? [], (p) => applyXforms(p, part.xf), `a face of ${part.id}`);
      if (!r.curves) return flash("That face is edge on to this sketch, so it has nothing to project.");
      const what = `${r.curves} edge${r.curves === 1 ? "" : "s"} of ${part.id}`;
      editSketch((src, s2) => addStatements(src, s2, r), `projected ${what}`);
      flash(`Projected ${what}, fixed where they are now. They stay put if the part changes.`);
    } catch (err) {
      flash(`Could not read that face: ${(err as Error).message}`);
    }
  }

  // ---------------- keyboard ----------------

  function keyDown(e: KeyboardEvent): boolean {
    const { draft, typed, s, sk, cursor } = state.current;
    if (!sk) return false;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // offset: type the distance, Enter puts it on the cursor's side
    if (draft?.t === "offset" && /^[0-9.]$/.test(key)) {
      setTyped(typed + key);
      return true;
    }
    if (key === "Enter" && draft?.t === "offset") {
      const raw = cursor ? sketchAt(cursor.px) : null;
      if (!raw) flash("Point to the side the copy goes, then press Enter.");
      else commitOffset(draft.ids, raw, Number(typed) || undefined);
      return true;
    }
    // typed sizes while drawing
    // the polygon tool takes its number of sides as typed, before or after the centre
    if (s.tool === "polygon" && /^[0-9]$/.test(key)) {
      const next = (typed + key).replace(/^0+/, "").slice(-2);
      setTyped(next);
      const n = Number(next);
      if (n >= 3 && n <= MAX_POLYGON_SIDES) useSketch.setState({ polygonSides: n });
      return true;
    }
    // spline: Enter finishes it open, Backspace takes the last point back
    if (draft?.t === "spline" && key === "Enter") {
      finishSpline(draft.pts, false);
      return true;
    }
    if (draft?.t === "spline" && key === "Backspace") {
      setDraft(draft.pts.length > 1 ? { t: "spline", pts: draft.pts.slice(0, -1) } : null);
      return true;
    }
    const sized = draft?.t === "rect" || draft?.t === "crect" || draft?.t === "ellipse";
    if (draft && ["line", "rect", "crect", "circle", "ellipse"].includes(draft.t) && (/^[0-9.]$/.test(key) || (key === "," && sized) || (key === "x" && sized && typed))) {
      setTyped(typed + (key === "x" ? "," : key));
      return true;
    }
    if (key === "Backspace" && typed) {
      setTyped(typed.slice(0, -1));
      return true;
    }
    if (key === "Enter" && typed && draft) {
      const nums = typed.split(",").map(Number).filter((n) => n > 0);
      const snap = cursor?.snap ?? draft;
      if (draft.t === "line" && nums[0] && cursor?.snap) finishLine(draft.start, cursor.snap, nums[0]);
      if (draft.t === "circle" && nums[0]) {
        addCircle(draft.c, 0, nums[0]);
        setDraft(null);
      }
      if (draft.t === "rect" && nums.length === 2 && cursor?.snap) {
        addRect(draft.a, cursor.snap, [nums[0], nums[1]]);
        setDraft(null);
      }
      if (draft.t === "crect" && nums.length === 2 && cursor?.snap) {
        addCenterRect(draft.c, cursor.snap, [nums[0], nums[1]]);
        setDraft(null);
      }
      if (draft.t === "ellipse" && nums.length === 2) {
        // width and height along its own axes; the turn from the first axis when it was clicked
        const angle = draft.a ? ellipseFrom(draft.c.p, draft.a.p, null).angle : 0;
        addEllipse(draft.c, { rx: nums[0] / 2, ry: nums[1] / 2, angle });
        setDraft(null);
      }
      void snap;
      setTyped("");
      return true;
    }
    if (key === "Escape") {
      if (s.editDim !== null) useSketch.setState({ editDim: null });
      else if (draft) setDraft(null);
      else if (s.tool !== "select") setTool("select");
      else if (s.selection.length) setSelection([]);
      else exitSketch();
      setTyped("");
      return true;
    }
    if (key === "Enter" && s.tool === "mirror" && !draft) {
      if (!copyable(sk, s.selection).length) flash("Select what to mirror first: click it, or drag a box round it.");
      else {
        setDraft({ t: "mirror" });
        flash("Now click the line to mirror across, or the x or y axis.");
      }
      return true;
    }
    if (key === "Enter" && s.tool === "pattern" && !draft) {
      makePattern();
      return true;
    }
    if (key === "Enter") {
      if (draft) {
        setDraft(null);
        return true;
      }
      exitSketch();
      return true;
    }
    if (key === "Delete" || key === "Backspace") {
      if (s.selection.length) {
        const sel = s.selection;
        setSelection([]);
        editSketch((src, cur) => deleteSelection(src, cur, sel), `deleted ${sel.map((x) => (x.startsWith("#") ? "a constraint" : x)).join(", ")}`);
      }
      return true;
    }
    // relation shortcuts for the selection, before tool keys
    if (s.selection.length && s.tool === "select") {
      const sug = suggestionsFor(sk, s.selection).find((x) => x.key === key);
      if (sug) {
        applySuggestion(sug.stmt, sug.dimension);
        return true;
      }
    }
    // R again steps through the corner, centre and 3-point rectangles
    const rects = ["rect", "crect", "rect3"] as const;
    if (key === "r" && (rects as readonly string[]).includes(s.tool)) {
      setTool(rects[(rects.indexOf(s.tool as (typeof rects)[number]) + 1) % rects.length]);
      return true;
    }
    // C again swaps the circle for the ellipse, and back
    if (key === "c" && (s.tool === "circle" || s.tool === "ellipse")) {
      setTool(s.tool === "circle" ? "ellipse" : "circle");
      return true;
    }
    // T again swaps trim for extend, and back
    if (key === "t" && (s.tool === "trim" || s.tool === "extend")) {
      setTool(s.tool === "trim" ? "extend" : "trim");
      return true;
    }
    // M is mirror here, so the view's markup shortcut stays off while sketching
    const tools: Record<string, typeof s.tool> = { l: "line", r: "rect", c: "circle", a: "arc", s: "spline", o: "slot", h: "polygon", p: "point", d: "dimension", v: "select", t: "trim", e: "extend", f: "offset", m: "mirror", k: "pattern", j: "project" };
    if (tools[key]) {
      setTool(tools[key]);
      return true;
    }
    if (key === "i") {
      pickDxf((f) => void insertDxfIntoSketch(f));
      return true;
    }
    if (key === "g") {
      if (s.selection.length) editSketch((src, cur) => toggleConstruction(src, cur, s.selection), "toggled construction");
      else useSketch.setState({ construction: !s.construction });
      return true;
    }
    if (key === "n") {
      faceSketch(ctl, sk);
      return true;
    }
    return false;
  }

  // ---------------- render ----------------

  if (!sk || !proj) return <div ref={root} className="sk-layer" />;

  const S = proj.S;
  const center = sketchCenter(sk, P);
  const sel = new Set(s.selection);
  const hoverIds = new Set<string>();
  if (s.hover) hoverIds.add(s.hover);
  if (hoverDim !== null) for (const id of sk.constraints.find((c) => c.index === hoverDim)?.ids ?? []) hoverIds.add(id);
  for (const id of s.selection) if (id.startsWith("#")) for (const x of sk.constraints.find((c) => `#${c.index}` === id)?.ids ?? []) hoverIds.add(x);
  // offset takes the whole chain the curve is part of
  if (s.tool === "offset") for (const id of draft?.t === "offset" ? draft.ids : s.hover ? chainFrom(sk, s.hover) : []) hoverIds.add(id);
  const conflictIds = new Set(sk.profile.error?.refs ?? []);

  const path = (pts: Px[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");
  const fills = liveFills(sk, P, s.live);
  const dims = layoutDims(sk, P, radii, proj, center);
  const glyphs = layoutGlyphs(sk, P, proj, center);
  const W = root.current?.clientWidth ?? 800;
  const H = root.current?.clientHeight ?? 600;

  return (
    <div ref={root} className={`sk-layer on tool-${s.tool}`}>
      <svg className="sk-svg" width="100%" height="100%">
        <defs>
          <marker id="sk-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,1 L10,5 L0,9 z" fill="currentColor" />
          </marker>
        </defs>
        <SketchGrid proj={proj} w={W} h={H} />
        {/* profile fill */}
        {fills.map((f, i) => (
          <path key={i} className="sk-fill" d={[f.outer, ...f.holes].map((loop) => path(loop.map(S)) + "Z").join("")} fillRule="evenodd" />
        ))}
        {/* curves */}
        {sk.curves.map((c) => {
          const pts = curvePoints(sk, c, P, radii).map(S);
          const cls = ["sk-curve", `st-${c.status}`, c.external ? "external" : c.construction ? "construction" : "", c.derived !== undefined ? "copy" : "", sel.has(c.id) ? "selected" : "", hoverIds.has(c.id) ? "hover" : "", conflictIds.has(c.id) ? "problem" : ""].join(" ");
          return <path key={c.id} className={cls} d={path(pts)} />;
        })}
        {/* rounded corners from fillet / chamfer statements */}
        {sk.profile.corners.map((k, i) => {
          const seg = k.seg;
          const pts = seg.k === "a" ? arcPoints(circleThrough(seg.a, seg.b, seg.m) ?? seg.m, ...(ccwThrough(circleThrough(seg.a, seg.b, seg.m) ?? seg.m, seg.a, seg.b, seg.m) ? [seg.a, seg.b] : [seg.b, seg.a]) as [V2, V2]) : seg.k === "l" ? [seg.a, seg.b] : [];
          return <path key={`k${i}`} className="sk-corner" d={path(pts.map(S))} />;
        })}
        {/* points */}
        {sk.points.map((p) => {
          if (HIDDEN_POINTS.has(p.id)) return null;
          const q = S(P[p.id]);
          const cls = ["sk-point", `st-${p.status}`, p.id === "origin" ? "origin" : "", p.external ? "external" : "", sel.has(p.id) ? "selected" : "", hoverIds.has(p.id) ? "hover" : "", conflictIds.has(p.id) ? "problem" : ""].join(" ");
          const fr = p.freedom;
          return (
            <g key={p.id} className={cls} transform={`translate(${q.x.toFixed(1)},${q.y.toFixed(1)})`}>
              {fr.kind === "line" && !s.live && <FreeArrow dir={screenDir(proj, P[p.id], fr.dir)} />}
              {p.fixed || p.id === "origin" ? <rect x={-3.5} y={-3.5} width={7} height={7} /> : <circle r={p.status === "free" ? 3.6 : 3.2} />}
            </g>
          );
        })}
        {/* relations */}
        {glyphs.map((g, i) => (
          <g key={`g${i}`} className={`sk-glyph st-${g.status} ${sel.has(`#${g.index}`) ? "selected" : ""}`} transform={`translate(${g.at.x.toFixed(1)},${g.at.y.toFixed(1)})`} data-con={g.index} onPointerEnter={() => setHoverDim(g.index)} onPointerLeave={() => setHoverDim(null)}>
            <rect x={-7} y={-7} width={14} height={14} rx={4} />
            <text y={0.5}>{g.text}</text>
          </g>
        ))}
        {/* dimensions */}
        {dims.map((d) => (
          <Dim key={`d${d.index}`} d={d} selected={sel.has(`#${d.index}`)} editing={s.editDim === d.index} onHover={(on) => setHoverDim(on ? d.index : null)} />
        ))}
        {/* drafting preview */}
        <DraftPreview draft={draft} cursor={cursor} typed={typed} proj={proj} sk={sk} lineEnd={lineEnd} />
        {MODIFY.has(s.tool) && <ModifyPreview sk={sk} P={P} proj={proj} tool={s.tool} hover={s.hover} cursor={cursor} draft={draft} typed={typed} selection={s.selection} />}
      </svg>
      {s.editDim !== null && <DimEditor sk={sk} index={s.editDim} dims={dims} />}
      {draft?.t === "box" && <div className="sk-box" style={{ left: Math.min(draft.from.x, draft.to.x), top: Math.min(draft.from.y, draft.to.y), width: Math.abs(draft.to.x - draft.from.x), height: Math.abs(draft.to.y - draft.from.y) }} />}
    </div>
  );

  function applySuggestion(stmt: string, dimension: boolean) {
    const cur = activeSketch();
    if (!cur) return;
    const before = cur.constraints.length;
    const next = editSketch((src, s2) => addStatements(src, s2, { constraints: [stmt] }), `added ${stmt}`);
    if (dimension && next) {
      const c = next.constraints.filter((q) => q.index >= before).pop();
      if (c) useSketch.setState({ editDim: c.index, selection: [`#${c.index}`] });
    }
  }
}

// ---------------- pieces ----------------

function Dim({ d, selected, editing, onHover }: { d: DimGfx; selected: boolean; editing: boolean; onHover: (on: boolean) => void }) {
  const path = (pts: Px[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");
  const w = labelWidth(d.text);
  return (
    <g className={`sk-dim st-${d.status} ${d.driven ? "driven" : ""} ${selected ? "selected" : ""}`}>
      {d.lines.map((l, i) => (
        <path key={i} d={path(l)} />
      ))}
      {d.dashed.map((l, i) => (
        <path key={`x${i}`} className="dash" d={path(l)} />
      ))}
      {d.arrows.map((a, i) => (
        <path key={`a${i}`} className="arrow" d={arrowPath(a.at, a.dir)} />
      ))}
      {!editing && (
        <g className="sk-dim-label" data-dim={d.index} transform={`translate(${d.label.x.toFixed(1)},${d.label.y.toFixed(1)})`} onPointerEnter={() => onHover(true)} onPointerLeave={() => onHover(false)}>
          <rect x={-w / 2} y={-9} width={w} height={18} rx={5} />
          <text y={0.5}>{d.text}</text>
        </g>
      )}
    </g>
  );
}

function arrowPath(at: Px, dir: Px) {
  const l = 8;
  const w = 3.2;
  const bx = at.x - dir.x * l;
  const by = at.y - dir.y * l;
  return `M${at.x.toFixed(1)},${at.y.toFixed(1)}L${(bx - dir.y * w).toFixed(1)},${(by + dir.x * w).toFixed(1)}L${(bx + dir.y * w).toFixed(1)},${(by - dir.x * w).toFixed(1)}Z`;
}

function DimEditor({ sk, index, dims }: { sk: EvalSketch; index: number; dims: DimGfx[] }) {
  const c = sk.constraints.find((q) => q.index === index);
  const d = dims.find((q) => q.index === index);
  const [text, setText] = useState(c?.valueText?.trim() ?? "");
  const [err, setErr] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  if (!c || !d) return null;
  const commit = () => {
    const t = text.trim();
    if (!t) return;
    const { source, model } = useDesign.getState();
    const next = setConstraintValue(source, c, t);
    const before = model?.diagnostics.filter((x) => x.severity === "error").length ?? 0;
    const m = evaluate(next);
    const after = m.diagnostics.filter((x) => x.severity === "error");
    if (after.length > before) {
      setErr(after[after.length - 1].message);
      return;
    }
    editSketch((src, cur) => setConstraintValue(src, cur.constraints.find((q) => q.index === index) ?? c, t), `${c.kind} ${c.args.join(", ")} = ${t}`);
    useSketch.setState({ editDim: null });
  };
  return (
    <div className="sk-ui sk-dim-edit" style={{ left: d.label.x, top: d.label.y }}>
      <input
        ref={ref}
        className="input mono"
        value={text}
        spellCheck={false}
        aria-label={`${c.kind} value`}
        onChange={(e) => {
          setText(e.target.value);
          setErr("");
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") commit();
          if (e.key === "Escape") useSketch.setState({ editDim: null });
        }}
        onBlur={() => useSketch.setState({ editDim: null })}
      />
      <div className={`sk-dim-hint ${err ? "err" : ""}`}>{err || "a number, or a formula like w / 2"}</div>
    </div>
  );
}

function FreeArrow({ dir }: { dir: Px }) {
  const l = 11;
  const a = { x: dir.x * l, y: dir.y * l };
  return (
    <g className="sk-free-arrow">
      <path d={`M${-a.x},${-a.y}L${a.x},${a.y}`} />
      <path d={arrowPath(a, dir)} />
      <path d={arrowPath({ x: -a.x, y: -a.y }, { x: -dir.x, y: -dir.y })} />
    </g>
  );
}

function DraftPreview({ draft, cursor, typed, proj, sk, lineEnd }: { draft: Draft | null; cursor: { px: Px; snap: Snap | null } | null; typed: string; proj: Projector; sk: EvalSketch; lineEnd: (a: Snap, b: Snap) => { end: Snap; hv: "h" | "v" | null } }) {
  const S = proj.S;
  const snap = cursor?.snap;
  const path = (pts: V2[]) => pts.map((p, i) => `${i ? "L" : "M"}${S(p).x.toFixed(1)},${S(p).y.toFixed(1)}`).join("");
  const out: JSX.Element[] = [];
  let readout = "";
  if (snap) {
    for (const [i, g] of snap.guides.entries()) out.push(<path key={`gd${i}`} className="sk-guide" d={path(g)} />);
    if (draft?.t === "line") {
      const { end, hv } = lineEnd(draft.start, snap);
      out.push(<path key="pl" className="sk-draft" d={path([draft.start.p, end.p])} />);
      const L = dist(draft.start.p, end.p);
      const ang = (Math.atan2(end.p[1] - draft.start.p[1], end.p[0] - draft.start.p[0]) * 180) / Math.PI;
      readout = `${typed ? `length ${typed}▌` : fmt(L)}${hv ? (hv === "h" ? "  H" : "  V") : `  ${fmt(ang)}°`}`;
    } else if (draft?.t === "rect") {
      const a = draft.a.p;
      const c = snap.p;
      out.push(<path key="pr" className="sk-draft" d={path([a, [c[0], a[1]], c, [a[0], c[1]], a])} />);
      readout = typed ? `size ${typed}▌` : `${fmt(Math.abs(c[0] - a[0]))} × ${fmt(Math.abs(c[1] - a[1]))}`;
    } else if (draft?.t === "crect") {
      const c = draft.c.p;
      const k = snap.p;
      const o: V2 = [2 * c[0] - k[0], 2 * c[1] - k[1]];
      out.push(<path key="pr" className="sk-draft" d={path([o, [k[0], o[1]], k, [o[0], k[1]], o])} />);
      out.push(<path key="pd" className="sk-draft dash" d={path([o, k])} />);
      readout = typed ? `size ${typed}▌` : `${fmt(2 * Math.abs(k[0] - c[0]))} × ${fmt(2 * Math.abs(k[1] - c[1]))}`;
    } else if (draft?.t === "rect3") {
      if (!draft.b) {
        out.push(<path key="pr" className="sk-draft" d={path([draft.a.p, snap.p])} />);
        readout = fmt(dist(draft.a.p, snap.p));
      } else {
        const a = draft.a.p;
        const b = draft.b.p;
        const d0 = sub(b, a);
        const L = len(d0) || 1;
        const nrm: V2 = [-d0[1] / L, d0[0] / L];
        const w = (snap.p[0] - a[0]) * nrm[0] + (snap.p[1] - a[1]) * nrm[1];
        out.push(<path key="pr" className="sk-draft" d={path([a, b, add(b, mul(nrm, w)), add(a, mul(nrm, w)), a])} />);
        readout = `${fmt(L)} × ${fmt(Math.abs(w))}`;
      }
    } else if (draft?.t === "polygon") {
      const n = useSketch.getState().polygonSides;
      const R = dist(draft.c.p, snap.p);
      const a0 = Math.atan2(snap.p[1] - draft.c.p[1], snap.p[0] - draft.c.p[0]);
      const pts = Array.from({ length: n + 1 }, (_, i): V2 => [draft.c.p[0] + R * Math.cos(a0 + (2 * Math.PI * i) / n), draft.c.p[1] + R * Math.sin(a0 + (2 * Math.PI * i) / n)]);
      out.push(<path key="pp" className="sk-draft" d={path(pts)} />);
      out.push(<path key="pc" className="sk-draft dash" d={path(circlePoints(draft.c.p, R))} />);
      readout = `${n} sides · ⌀${fmt(2 * R)} across corners`;
    } else if (draft?.t === "circle") {
      const r = dist(draft.c.p, snap.p);
      out.push(<path key="pc" className="sk-draft" d={path(circlePoints(draft.c.p, r))} />);
      readout = typed ? `⌀ ${typed}▌` : `⌀${fmt(2 * r)}`;
    } else if (draft?.t === "ellipse") {
      const e = ellipseThrough(draft.c.p, draft.a ? draft.a.p : snap.p, draft.a ? snap.p : null, niceStep(proj.scale(draft.c.p)));
      const pts = sampleEllipse({ c: draft.c.p, rx: e.rx, ry: e.ry, rot: e.angle }, 120);
      out.push(<path key="pe" className={`sk-draft ${draft.a ? "" : "dash"}`} d={path([...pts, pts[0]])} />);
      const t = (e.angle * Math.PI) / 180;
      const ax: V2 = [Math.cos(t) * e.rx, Math.sin(t) * e.rx];
      out.push(<path key="pa" className="sk-draft dash" d={path([sub(draft.c.p, ax), add(draft.c.p, ax)])} />);
      readout = typed ? `size ${typed}▌` : `${fmt(2 * e.rx)} × ${draft.a ? fmt(2 * e.ry) : "…"}${e.angle ? `  ${fmt(e.angle)}°` : ""}`;
    } else if (draft?.t === "spline") {
      const pts = [...draft.pts.map((q) => q.p), snap.p];
      const closing = draft.pts.length >= 3 && dist(snap.p, draft.pts[0].p) * proj.scale(snap.p) < 8;
      out.push(<path key="ps" className="sk-draft" d={path(closing ? [...splinePolyline(pts.slice(0, -1), true, 0.01), pts[0]] : splinePolyline(pts, false, 0.01))} />);
      for (const [i, q] of draft.pts.entries()) out.push(<circle key={`sp${i}`} className="sk-snap" cx={S(q.p).x} cy={S(q.p).y} r={2.6} />);
      readout = closing ? "close it round" : `${draft.pts.length + 1} points · Enter to finish${draft.pts.length >= 2 ? ", or click the first point to close" : ""}`;
    } else if (draft?.t === "arc") {
      if (!draft.b) out.push(<path key="pa" className="sk-draft dash" d={path([draft.a.p, snap.p])} />);
      else {
        const ctr = circleThrough(draft.a.p, draft.b.p, snap.p);
        if (ctr) {
          const ccw = ccwThrough(ctr, draft.a.p, draft.b.p, snap.p);
          out.push(<path key="pa" className="sk-draft" d={path(ccw ? arcPoints(ctr, draft.a.p, draft.b.p) : arcPoints(ctr, draft.b.p, draft.a.p))} />);
          readout = `R${fmt(dist(ctr, draft.a.p))}`;
        }
      }
    } else if (draft?.t === "slot") {
      if (!draft.b) out.push(<path key="ps" className="sk-draft dash" d={path([draft.a.p, snap.p])} />);
      else {
        const d0 = sub(draft.b.p, draft.a.p);
        const L = len(d0) || 1;
        const nrm: V2 = [-d0[1] / L, d0[0] / L];
        const r = Math.abs((snap.p[0] - draft.a.p[0]) * nrm[0] + (snap.p[1] - draft.a.p[1]) * nrm[1]);
        const A1 = add(draft.a.p, mul(nrm, -r));
        const B1 = add(draft.b.p, mul(nrm, -r));
        const B2 = add(draft.b.p, mul(nrm, r));
        const A2 = add(draft.a.p, mul(nrm, r));
        out.push(<path key="ps" className="sk-draft" d={path([A1, B1, ...arcPoints(draft.b.p, B1, B2), A2, ...arcPoints(draft.a.p, A2, A1)])} />);
        readout = `width ${fmt(2 * r)}`;
      }
    } else if (!draft && useSketch.getState().tool === "polygon") readout = `${useSketch.getState().polygonSides} sides (type a number to change)`;
    else if (!draft && useSketch.getState().tool === "spline") readout = "first point";
    else if (!draft && useSketch.getState().tool === "ellipse") readout = "centre";
    const q = S(snap.p);
    out.push(<circle key="snap" className={`sk-snap ${snap.ref || snap.on || snap.mid ? "hit" : ""}`} cx={q.x} cy={q.y} r={snap.ref ? 6 : 3.5} />);
    const label = [snap.label, readout].filter(Boolean).join(" · ");
    if (label)
      out.push(
        <g key="ro" className="sk-readout" transform={`translate(${(cursor!.px.x + 16).toFixed(1)},${(cursor!.px.y + 22).toFixed(1)})`}>
          <rect x={0} y={-10} width={label.length * 6.6 + 14} height={19} rx={5} />
          <text x={7} y={0.5}>
            {label}
          </text>
        </g>,
      );
  }
  if (draft?.t === "dim") {
    const c = sk.curves.find((x) => x.id === draft.first);
    void c;
  }
  return <g className="sk-drafting">{out}</g>;
}

/** What trim, extend, offset, mirror and pattern would do: the piece that goes, where an end runs to, the copies. */
function ModifyPreview({ sk, P, proj, tool, hover, cursor, draft, typed, selection }: { sk: EvalSketch; P: Positions; proj: Projector; tool: SketchTool; hover: string | null; cursor: { px: Px } | null; draft: Draft | null; typed: string; selection: string[] }) {
  const pattern = useSketch((x) => x.pattern);
  const S = proj.S;
  const path = (pts: V2[]) => pts.map((p, i) => `${i ? "L" : "M"}${S(p).x.toFixed(1)},${S(p).y.toFixed(1)}`).join("");
  const out: JSX.Element[] = [];
  let readout = "";
  // the selection moved by each of `moves`
  const ghosts = (moves: ((p: V2) => V2)[]) => {
    const ids = copyable(sk, selection);
    moves.forEach((mv, k) => {
      for (const id of ids) {
        const c = sk.curves.find((q) => q.id === id);
        if (c) out.push(<path key={`g${k}-${id}`} className="sk-ghost" d={path(curvePoints(sk, c, P).map(mv))} />);
        else if (P[id]) {
          const q = S(mv(P[id]));
          out.push(<circle key={`g${k}-${id}`} className="sk-ghost" cx={q.x} cy={q.y} r={3.2} />);
        }
      }
    });
  };
  if (tool === "pattern" && selection.length) {
    const moves = patternMoves(sk, patternSpec(pattern));
    ghosts(moves);
    if (pattern.mode === "ring" && moves.length) {
      const c = sk.curves.find((q) => q.id === pattern.around);
      const at = P[c ? (c.kind === "arc" ? c.pts[2] : c.pts[0]) : pattern.around];
      if (at) out.push(<circle key="ctr" className="sk-ghost" cx={S(at).x} cy={S(at).y} r={6} />);
    }
  }
  const raw = cursor ? proj.toSketch(cursor.px.x, cursor.px.y) : null;
  if (raw) {
    if (tool === "trim" && hover) {
      const piece = pieceAt(sk, hover, raw);
      if (piece) out.push(<path key="cut" className="sk-cutaway" d={path(piece.pts)} />);
      if (piece?.kind === "whole") readout = "nothing crosses it: trimming deletes it";
    } else if (tool === "extend" && hover) {
      const ext = extensionAt(sk, hover, raw);
      if (ext) out.push(<path key="ext" className="sk-ghost" d={path(ext.pts)} />);
      readout = ext ? `to ${ext.cut.with}` : "nothing in the way";
    } else if (tool === "offset" && draft?.t === "offset") {
      const o = offsetFor(sk, draft.ids, raw, { distance: Number(typed) || undefined, step: niceStep(proj.scale(raw)) });
      if (o) o.pts.forEach((pts, i) => out.push(<path key={`o${i}`} className="sk-ghost" d={path(pts)} />));
      readout = typed ? `distance ${typed}▌` : o ? `distance ${fmt(Math.abs(o.by))}` : "";
    } else if (tool === "mirror" && draft?.t === "mirror" && hover) {
      const line = sk.curves.find((q) => q.id === hover && q.kind === "line");
      const [a, b]: [V2, V2] = line ? [P[line.pts[0]], P[line.pts[1]]] : hover === "x_axis" ? [[0, 0], [1, 0]] : [[0, 0], [0, 1]];
      if (!line) {
        // the axis, along the stretch round the cursor
        const half = 400 / proj.scale(raw);
        const foot = hover === "x_axis" ? raw[0] : raw[1];
        const along = (t: number): V2 => (hover === "x_axis" ? [t, 0] : [0, t]);
        out.push(<path key="axis" className="sk-ghost axis" d={path([along(foot - half), along(foot + half)])} />);
      }
      ghosts([reflectAcross(a, b)]);
      readout = `across ${hover}`;
    }
    if (readout && cursor)
      out.push(
        <g key="ro" className="sk-readout" transform={`translate(${(cursor.px.x + 16).toFixed(1)},${(cursor.px.y + 22).toFixed(1)})`}>
          <rect x={0} y={-10} width={readout.length * 6.6 + 14} height={19} rx={5} />
          <text x={7} y={0.5}>
            {readout}
          </text>
        </g>,
      );
  }
  return <g className="sk-drafting">{out}</g>;
}

function SketchGrid({ proj, w, h }: { proj: Projector; w: number; h: number }) {
  // visible part of the plane: unproject the corners
  const corners = [proj.toSketch(0, 0), proj.toSketch(w, 0), proj.toSketch(w, h), proj.toSketch(0, h)].filter(Boolean) as V2[];
  if (corners.length < 4) return null;
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const c0: V2 = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  const scale = proj.scale(c0);
  let step = niceStep(scale) * 5;
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  while (span / step > 120) step *= 2;
  const lines: JSX.Element[] = [];
  const x0 = Math.floor(Math.min(...xs) / step) * step;
  const y0 = Math.floor(Math.min(...ys) / step) * step;
  const S = proj.S;
  for (let x = x0; x <= Math.max(...xs); x += step) {
    const major = Math.abs(roundTo(x / step, 1) % 5) < 1e-9;
    const a = S([x, Math.min(...ys)]);
    const b = S([x, Math.max(...ys)]);
    lines.push(<line key={`x${x}`} className={Math.abs(x) < step / 2 ? "axis-y" : major ? "major" : ""} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />);
  }
  for (let y = y0; y <= Math.max(...ys); y += step) {
    const major = Math.abs(roundTo(y / step, 1) % 5) < 1e-9;
    const a = S([Math.min(...xs), y]);
    const b = S([Math.max(...xs), y]);
    lines.push(<line key={`y${y}`} className={Math.abs(y) < step / 2 ? "axis-x" : major ? "major" : ""} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />);
  }
  return <g className="sk-grid">{lines}</g>;
}

// ---------------- helpers ----------------

function toggle(list: string[], id: string) {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

function segDist(p: Px, a: Px, b: Px) {
  const { q } = closestOnSeg([p.x, p.y], [a.x, a.y], [b.x, b.y]);
  return Math.hypot(q[0] - p.x, q[1] - p.y);
}

function screenDir(proj: Projector, at: V2, d: V2): Px {
  const a = proj.S(at);
  const b = proj.S(add(at, mul(d, 1 / proj.scale(at))));
  const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
}

export function sketchCenter(sk: EvalSketch, P: Positions): V2 {
  const pts = sk.points.filter((p) => !HIDDEN_POINTS.has(p.id) && p.id !== "origin").map((p) => P[p.id]);
  if (!pts.length) return [0, 0];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

export function faceSketch(ctl: SceneController, sk: EvalSketch) {
  const P = positionsOf(sk);
  const drawn = sk.points.filter((p) => !HIDDEN_POINTS.has(p.id) && p.id !== "origin");
  if (!drawn.length) {
    // nothing drawn yet: show the plane with the model around it for reference
    const f = sk.frame;
    ctl.viewPlane(f.n, f.v, f.o, Math.max(30, Math.min(ctl.modelRadius() * 0.9, 400)));
    return;
  }
  const pts = sk.points.filter((p) => !HIDDEN_POINTS.has(p.id)).map((p) => P[p.id]);
  for (const c of sk.curves) if (c.kind === "circle" || c.kind === "ellipse") {
    const ctr = P[c.pts[0]];
    const r = c.kind === "circle" ? c.r! : Math.max(c.rx ?? 0, c.ry ?? 0);
    pts.push([ctr[0] - r, ctr[1] - r], [ctr[0] + r, ctr[1] + r]);
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const c: V2 = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  // fill a bit over half the view, leaving room around it for dimensions and the panels
  const r = Math.max(20, (Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2) * 1.5);
  const f = sk.frame;
  const w: [number, number, number] = [f.o[0] + f.u[0] * c[0] + f.v[0] * c[1], f.o[1] + f.u[1] * c[0] + f.v[1] * c[1], f.o[2] + f.u[2] * c[0] + f.v[2] * c[1]];
  ctl.viewPlane(f.n, f.v, w, r);
}

function dragSolve(sk: EvalSketch, draft: Extract<Draft, { t: "drag" }>, d: V2, raw: V2, step: number): LiveSolve {
  const base = draft.base;
  const moved = new Set(draft.ids);
  const def = {
    ...sk.def,
    points: sk.def.points.map((p) => {
      const b = base[p.id] ?? [p.x, p.y];
      const q = moved.has(p.id) ? add(b, d) : b;
      return { ...p, x: q[0], y: q[1] };
    }),
    circles: sk.def.circles.map((c) => (c.id === draft.circle ? { ...c, r: Math.max(step, roundTo(dist(raw, base[sk.curves.find((q) => q.id === c.id)!.pts[0]]), step)) } : { ...c, r: sk.curves.find((q) => q.id === c.id)?.r ?? c.r })),
  };
  // one solve per frame, cut short on huge sketches so the pointer keeps up
  const res = solveSketch(def, { heavy: draft.circle ? [draft.circle] : draft.ids, analyse: false, maxIter: 40, budget: budgetMs(40) });
  return { points: res.points, radii: res.radii, ok: res.ok };
}

/** Radii and turn for an ellipse round c, from the end of its first axis (a) and a point the other axis reaches (m), on round numbers of `step`. */
function ellipseThrough(c: V2, a: V2, m: V2 | null, step: number): { rx: number; ry: number; angle: number } {
  const d = sub(a, c);
  let ang = (Math.atan2(d[1], d[0]) * 180) / Math.PI;
  // near level or upright: exactly so; otherwise whole degrees, kept between -90 and 90 (the axis runs both ways)
  const k = Math.round(ang / 90) * 90;
  ang = Math.abs(ang - k) < 3 ? k : Math.round(ang);
  ang = ((((ang + 90) % 180) + 180) % 180) - 90;
  if (ang === -90) ang = 90;
  const rx = Math.max(step, roundTo(len(d), step));
  const u: V2 = [-Math.sin((ang * Math.PI) / 180), Math.cos((ang * Math.PI) / 180)];
  const ry = m ? Math.max(step, roundTo(Math.abs((m[0] - c[0]) * u[0] + (m[1] - c[1]) * u[1]), step)) : rx / 2;
  return { rx, ry, angle: ang === 0 ? 0 : ang };
}

function liveFills(sk: EvalSketch, P: Positions, live: LiveSolve | null): { outer: V2[]; holes: V2[][] }[] {
  if (!live) return sk.profile.fills;
  const solid = sk.curves.filter((c) => !c.construction);
  const corners = sk.profile.corners.map((k) => {
    const c = sk.constraints.find((q) => q.index === k.src);
    return { at: k.at, r: c?.value ?? 1, kind: (c?.kind === "chamfer" ? "chamfer" : "fillet") as "fillet" | "chamfer", src: k.src };
  });
  const pr = buildProfile(
    P,
    solid.filter((c) => c.kind === "line").map((c) => ({ id: c.id, a: c.pts[0], b: c.pts[1] })),
    solid.filter((c) => c.kind === "arc").map((c) => ({ id: c.id, a: c.pts[0], b: c.pts[1], c: c.pts[2] })),
    solid.filter((c) => c.kind === "circle").map((c) => ({ id: c.id, c: c.pts[0], r: live.radii[c.id] ?? c.r! })),
    corners,
    {
      splines: solid.filter((c) => c.kind === "spline").map((c) => ({ id: c.id, pts: c.pts, closed: !!c.closed })),
      ellipses: solid.filter((c) => c.kind === "ellipse").map((c) => ({ id: c.id, c: c.pts[0], rx: c.rx!, ry: c.ry!, rot: c.angle ?? 0 })),
    },
  );
  return pr.fills;
}

function boxSelect(sk: EvalSketch, P: Positions, proj: Projector, a: Px, b: Px): string[] {
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  const inside = (p: V2) => {
    const q = proj.S(p);
    return q.x >= x0 && q.x <= x1 && q.y >= y0 && q.y <= y1;
  };
  const out: string[] = [];
  for (const c of sk.curves) if (curvePoints(sk, c, P).every(inside)) out.push(c.id);
  for (const p of sk.points) if (!HIDDEN_POINTS.has(p.id) && p.id !== "origin" && !p.implicit && inside(P[p.id])) out.push(p.id);
  return out;
}

export type { SkConstraint };
export { consId, radiusOf };
