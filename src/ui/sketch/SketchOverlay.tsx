// The sketch editor's drawing surface: an SVG layer over the 3D view that
// draws the open sketch on its plane (following the camera), and turns
// clicks and drags into sketch edits. Geometry is coloured by how
// constrained it is; dimensions and relations sit next to what they act on.
// While a line, rectangle, circle or ellipse is drawn, a box beside the
// pointer takes typed sizes (Tab moves between them), and a line lines up
// with lines nearby: square to them, along them, or running on from an arc.
// Closed regions shade under the pointer; click one (Shift for more) and pull
// its arrow, or type a depth, to extrude it there and then, still sketching.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SceneController } from "../viewport/scene";
import { setSource, useDesign } from "../../core/engine";
import type { V2, V3 } from "../../kernel/recipe";
import { budgetMs, solveSketch } from "../../sketch/solver";
import { buildProfile } from "../../sketch/regions";
import { addFeature, addStatements, applyChanges, consId, deleteSelection, dimensionFor, fmt, fmtPt, nextName, regionRef, setConstraintValue, setTextOptions, suggestionsFor, takenNames, toggleConstruction, writePositions, type FeatureSpec } from "../../sketch/edits";
import { quoteText, textBox, textOutlines, textSegs, textSizeFor, textSpec, MIN_TEXT_SIZE, type TextAlign, type TextFont } from "../../sketch/text";
import { toWorld } from "../../sketch/planes";
import { toast } from "../../app/ui";
import { RegionPull, facesOf, fillAt, fillOf, firstDepth, frameToPull, regionMiddle, type Fill, type Room } from "./regionPull";
import { cornerDefault, cornerFromPointer, cornerShape, cornerStatement, cornersOf, type Corner, type CornerKind } from "./corner";
import { Icon } from "../icons";
import type { EvalSketch, SkConstraint, SkCurve } from "../../sketch/types";
import { MAX_POLYGON_SIDES, activeSketch, editSketch, exitSketch, flash, makePattern, patternSpec, setSelection, setTool, useSketch, type LiveSolve, type SketchTool } from "./session";
import { chainFrom, copyable, extendAt, extensionAt, mirrorStatement, offsetFor, offsetStatement, patternMoves, pieceAt, reflectAcross, trimAt } from "../../sketch/modify";
import { projectEdges } from "../../sketch/project";
import { insertDxfIntoSketch, pickDxf } from "../../app/dxf";
import { sampleEllipse, splinePolyline } from "../../sketch/curves";
import { kernel } from "../../kernel/client";
import { applyXforms } from "../../kernel/recipe";
import { Projector, add, arcPoints, ccwThrough, circlePoints, circleThrough, closestOnSeg, curveLoops, curvePoints, dist, len, mul, niceStep, positionsOf, pxDist, radiusOf, roundTo, snapAt, sub, type Positions, type Px, type Snap } from "./geom";
import { describeRelation, labelWidth, layoutDims, layoutGlyphs, type DimGfx } from "./dims";
import { commitSource } from "../../app/project";
import { useView } from "../../app/view";
import { evaluate } from "../../lang/evaluator";
import { ENTRY_FIELDS, FIELD_LABEL, FIELD_UNIT, alongRay, angleStatement, entryKey, entryNum, entryTyped, isEntryKind, lineTarget, lineUp, newEntry, normAngle, rectTarget, tangentUp, type Entry, type EntryField, type EntryKind, type LineRef } from "./entry";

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
  /** a press on empty sketch, or on a text's letter (`text`): a click picks the region, a drag boxes (or moves it) */
  | { t: "box"; from: Px; to: Px; additive: boolean; text?: string }
  | { t: "drag"; ids: string[]; circle?: string; from: V2; base: Positions; moved: boolean }
  | { t: "scrub"; index: number; fromX: number; start: number; moved: boolean; step: number; angle: boolean; base: string }
  /** offset: the chain picked, waiting for the side and distance */
  | { t: "offset"; ids: string[] }
  /** mirror: what to copy is chosen, waiting for the line to mirror across */
  | { t: "mirror" }
  /** pulling a picked region's arrow: along the normal `n` from `A`, from depth h0 */
  | { t: "pull"; A: V3; n: V3; s0: number; h0: number; moved: boolean }
  /** a corner pressed on with the fillet or chamfer tool: dragged away from, its size is `v` */
  | { t: "corner"; c: Corner; kind: CornerKind; from: Px; v: number; moved: boolean }
  /** text being typed where it was clicked (or a text being changed: `editing` names it) */
  | { t: "text"; at: Snap; words: string; size: number; font: TextFont; align: TextAlign; angle: number; editing?: string };

/**
 * Where a line being drawn ends, and what it holds to: level or upright, a line or arc it lines up with, typed sizes.
 */
interface LineEnd {
  end: Snap;
  hv: "h" | "v" | null;
  along?: { id: string; rel: "parallel" | "perpendicular" | "tangent" };
  len?: number;
  ang?: number;
}

/** The point a shape being drawn grows from: the box starts empty for each new one. */
const anchorOf = (d: Draft): V2 | null =>
  d.t === "line" ? d.start.p : d.t === "rect" ? d.a.p : d.t === "crect" || d.t === "circle" || d.t === "ellipse" ? d.c.p : null;
const entryKeyOf = (d: Draft | null): string => {
  const at = d && isEntryKind(d.t) ? anchorOf(d) : null;
  return at ? `${d!.t}:${at[0]},${at[1]}` : "";
};

const HIDDEN_POINTS = new Set(["x_axis.end", "y_axis.end"]);
/** The point a text stands at, when it is the text's own: picked and dragged with the text, not on its own. */
const textAt = (sk: EvalSketch, p: { implicit: boolean; owner?: string }) => p.implicit && !!p.owner && sk.curves.some((c) => c.id === p.owner && c.kind === "text");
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
  // the relation symbol under the pointer: what it holds is said beside it
  const [glyphTip, setGlyphTip] = useState<{ index: number; at: Px } | null>(null);
  // the box beside the pointer, kept with the shape it belongs to (a new shape starts it empty)
  const [boxState, setBoxState] = useState<{ key: string; e: Entry } | null>(null);
  const boxKey = entryKeyOf(draft);
  const entry: Entry | null = boxKey ? (boxState?.key === boxKey ? boxState.e : newEntry(draft!.t as EntryKind)) : null;
  const setEntry = (e: Entry) => setBoxState({ key: entryKeyOf(state.current.draft), e });
  useEffect(() => {
    if (!boxKey) setBoxState(null);
  }, [boxKey]);
  // lines the pointer passed over while drawing a line: the ones a new line may line up with
  const woken = useRef<string[]>([]);
  // the closed region under the pointer, and the depth regions picked to pull out are pulled to
  const [hoverFill, setHoverFill] = useState(-1);
  const [pullH, setPullH] = useState(10);
  const [pullTyped, setPullTyped] = useState("");
  const [pullOp, setPullOp] = useState<"auto" | "new" | "add" | "cut">("auto");
  const pull = useRef<RegionPull | null>(null);
  // the fillet and chamfer tools: the corner under the pointer, the box its size is typed into, the sizes last used,
  // and the statement the last corner went into (the next one joins it while the size stays the same)
  const [corner, setCorner] = useState<Corner | null>(null);
  const [cornerBoxState, setCornerBox] = useState<Entry | null>(null);
  const cornerKind: CornerKind | null = s.tool === "fillet" || s.tool === "chamfer" ? s.tool : null;
  const cornerBox = cornerKind ? (cornerBoxState?.kind === cornerKind ? cornerBoxState : newEntry(cornerKind)) : null;
  const cornerSizes = useRef<Partial<Record<CornerKind, number>>>({});
  const lastCorner = useRef<{ kind: CornerKind; v: number; index: number } | null>(null);
  /** the last text's height and font, for the next */
  const lastText = useRef<{ size: number; font: TextFont } | null>(null);
  // a click on a letter waits a moment before it picks its text's letters, as a second click opens its words instead
  const letterClick = useRef<{ px: Px; additive: boolean; text: string; timer: number } | null>(null);
  useEffect(() => () => window.clearTimeout(letterClick.current?.timer), []);
  useEffect(() => {
    if (!s.active) return;
    const r = new RegionPull(ctl);
    pull.current = r;
    return () => {
      r.dispose();
      pull.current = null;
    };
  }, [ctl, s.active]);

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
    woken.current = [];
    setCorner(null);
    setCornerBox(null);
    lastCorner.current = null;
  }, [s.tool, s.active]);

  const proj = useMemo(() => (sk ? new Projector(ctl, sk.frame) : null), [ctl, sk]);
  const P: Positions = useMemo(() => {
    if (!sk) return {};
    const base = positionsOf(sk);
    return s.live ? { ...base, ...s.live.points } : base;
  }, [sk, s.live]);
  const radii = s.live?.radii ?? {};
  const workArea = useMemo(() => (sk ? planeFrame(sk, P) : { lo: [-50, -50] as V2, hi: [50, 50] as V2 }), [sk, P]);
  // corners two lines make: for the fillet and chamfer tools, and to end lines short of a corner rounded or cut
  const hasCornerStmts = !!sk?.constraints.some((c) => c.kind === "fillet" || c.kind === "chamfer");
  const allCorners = useMemo(() => (sk && (cornerKind || hasCornerStmts) ? cornersOf(sk, P) : []), [sk, P, cornerKind, hasCornerStmts]);
  const corners = cornerKind ? allCorners : [];
  // the sharp tips rounded or cut off the profile, by line: drawn faintly, as dimensions still measure to them
  const tips = useMemo(() => {
    const out = new Map<string, { from: V2; to: V2 }[]>();
    if (!sk) return out;
    for (const c of allCorners) {
      const q = c.by !== undefined ? sk.constraints.find((k) => k.index === c.by) : undefined;
      if (!q?.value || (q.kind !== "fillet" && q.kind !== "chamfer") || !sk.profile.corners.some((k) => k.src === q.index)) continue;
      const shape = cornerShape(c, q.kind, q.value);
      if (shape.fits) c.lines.forEach((id, i) => out.set(id, [...(out.get(id) ?? []), { from: c.at, to: i === 0 ? shape.t1 : shape.t2 }]));
    }
    return out;
  }, [sk, allCorners]);
  // the corner being rounded or cut: pressed on (and dragged), or under the pointer
  const cornerNow = ((): { c: Corner; v: number; label: string } | null => {
    const held = draft?.t === "corner" ? draft.c : corner;
    // as the sketch now stands (a corner just rounded says so)
    const c = held ? (corners.find((k) => k.pt === held.pt) ?? null) : null;
    if (!cornerKind || !c) return null;
    const v = draft?.t === "corner" && draft.moved ? draft.v : (entryNum(cornerBox, cornerKind === "fillet" ? "r" : "dist") ?? cornerSizes.current[cornerKind] ?? cornerDefault(c, cornerKind));
    const fits = cornerShape(c, cornerKind, v).fits;
    const had = c.by !== undefined ? sk?.constraints.find((q) => q.index === c.by) : undefined;
    const k = c.len[0] <= c.len[1] ? 0 : 1;
    const label = !fits
      ? `Too big for ${c.lines[k]} (${fmt(c.len[k])} mm)`
      : had?.kind === cornerKind
        ? `${cornerKind === "fillet" ? "Rounded" : "Cut"} already: click to change it`
        : had
          ? `${had.kind === "fillet" ? "Rounded" : "Cut"} now: click to ${cornerKind === "fillet" ? "round" : "cut"} it instead`
          : `Corner of ${c.lines[0]} and ${c.lines[1]}`;
    return { c, v, label };
  })();

  // ---------------- pointer and keyboard handling ----------------

  // the regions picked, as they now stand: dropped when one is no longer a closed region
  // (a text's letters are as many regions along the one curve, so a curve picks every region along it)
  const faces = sk ? facesOf(sk.profile) : [];
  const picked = sk && s.region ? faces.flatMap((f, i) => (f.curves?.some((c) => s.region!.curves.includes(c)) ? [i] : [])) : [];
  const lost = !!sk && !!s.region && s.region.curves.some((id) => fillOf(faces, id) < 0);
  useEffect(() => {
    if (lost) useSketch.setState({ region: null });
  });
  const pullDepth = pullTyped ? Number(pullTyped) || 0 : pullH;
  useEffect(() => {
    const r = pull.current;
    if (!r) return;
    if (!sk || !s.region || lost) return r.clear();
    r.show(sk.frame, picked.map((i) => faces[i]), s.region.at, pullDepth);
  }, [sk, s.region, pullDepth, picked.join()]);

  const state = useRef({ sk, s, draft, typed, P, proj, cursor, entry, pullDepth, pullOp, pullTyped, corner, corners, cornerKind, cornerBox });
  state.current = { sk, s, draft, typed, P, proj, cursor, entry, pullDepth, pullOp, pullTyped, corner, corners, cornerKind, cornerBox };

  const local = (e: { clientX: number; clientY: number }): Px => {
    const r = root.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const hitTest = useCallback((px: Px, curvesOnly = false): string | null => {
    const { sk, P, proj } = state.current;
    if (!sk || !proj) return null;
    let best: { d: number; id: string } | null = null;
    for (const p of sk.points) {
      if (curvesOnly || HIDDEN_POINTS.has(p.id) || textAt(sk, p)) continue;
      const d = pxDist(proj.S(P[p.id]), px);
      if (d < 9 && (!best || d < best.d)) best = { d, id: p.id };
    }
    if (best) return best.id;
    for (const c of sk.curves) {
      const pts = curvePoints(sk, c, P, state.current.s.live?.radii).map(proj.S);
      if (c.kind === "text") {
        // anywhere in the box round its letters picks a text, but inside a letter that is a region of the profile,
        // where a click picks the letters to pull out
        let d = insidePx(px, pts) ? 4 : Infinity;
        for (let i = 0; i + 1 < pts.length && d > 4; i++) d = Math.min(d, segDist(px, pts[i], pts[i + 1]));
        if (d > 7 || (best && best.d <= d)) continue;
        const raw = proj.toSketch(px.x, px.y);
        const fills = facesOf(sk.profile);
        const k = raw ? fillAt(fills, raw) : -1;
        if (k >= 0 && fills[k].curves?.includes(c.id)) continue;
        best = { d, id: c.id };
        continue;
      }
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
      const { draft, sk, s } = state.current;
      if (draft?.t === "line") setDraft(null);
      if (draft?.t === "spline") finishSpline(draft.pts, false);
      // a double-click on text opens its words to change
      if (sk && s.tool === "select" && (!draft || draft.t === "drag")) {
        const id = hitTest(local(e), true);
        const c = id ? sk.curves.find((q) => q.id === id && q.kind === "text") : undefined;
        if (c) editText(c);
      }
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
    // a click away puts down the text being typed (with the text tool, a click while nothing is typed moves it)
    if (draft?.t === "text") {
      const had = !!draft.words.trim();
      if (had) commitText(draft);
      setDraft(null);
      if (had || tool !== "text") return;
    }
    // a second click on a letter: its words open to change, and the first picks nothing
    const lc = letterClick.current;
    if (lc && tool === "select" && pxDist(lc.px, px) < 6) {
      window.clearTimeout(lc.timer);
      letterClick.current = null;
      const c = sk.curves.find((q) => q.id === lc.text);
      if (c) editText(c);
      return;
    }
    // a picked region's arrow: pull it out
    if (s.region && pull.current?.hit(px.x, px.y)) {
      const A = toWorld(sk.frame, s.region.at[0], s.region.at[1]);
      const n = sk.frame.n;
      setDraft({ t: "pull", A, n, s0: pull.current.along(px.x, px.y, A, n) ?? 0, h0: state.current.pullDepth, moved: false });
      pull.current.hold(true);
      return;
    }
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
        const index = Number(conEl.dataset.con);
        // a click takes the relation away (Ctrl+Z brings it back); Shift-click selects it with the rest
        if (e.shiftKey) setSelection(toggle(s.selection, `#${index}`));
        else removeRelation(index);
        return;
      }
      const hit = hitTest(px);
      if (hit) {
        const sel = e.shiftKey ? toggle(s.selection, hit) : s.selection.includes(hit) ? s.selection : [hit];
        setSelection(sel);
        if (s.region) useSketch.setState({ region: null });
        const raw = sketchAt(px);
        if (!raw) return;
        const curve = sk.curves.find((c) => c.id === hit);
        if (curve?.kind === "circle") setDraft({ t: "drag", ids: [], circle: curve.id, from: raw, base: state.current.P, moved: false });
        else setDraft({ t: "drag", ids: curve ? [...new Set(curve.pts)] : [hit], from: raw, base: state.current.P, moved: false });
        return;
      }
      setDraft({ t: "box", from: px, to: px, additive: e.shiftKey, text: e.shiftKey ? undefined : lettersAt(px) });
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
    if (tool === "fillet" || tool === "chamfer") return cornerDown(px);
    if (MODIFY.has(tool)) return modifyDown(e, px);
    const snap = draftSnap(px);
    if (!snap) return;
    switch (tool) {
      case "point":
        addPoint(snap);
        return;
      case "line":
        if (draft?.t === "line") place(draft, snap);
        else setDraft({ t: "line", start: snap });
        return;
      case "rect":
        if (draft?.t === "rect") place(draft, snap);
        else setDraft({ t: "rect", a: snap });
        return;
      case "circle":
        if (draft?.t === "circle") place(draft, snap);
        else setDraft({ t: "circle", c: snap });
        return;
      case "ellipse":
        if (draft?.t === "ellipse") {
          if (!draft.a && pxDist(state.current.proj!.S(draft.c.p), px) < 4 && !entryTyped(state.current.entry)) return;
          place(draft, snap);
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
        if (draft?.t === "crect") place(draft, snap);
        else setDraft({ t: "crect", c: snap });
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
      case "text": {
        // on a text already there: change its words; anywhere else: start typing there
        const hit = hitTest(px, true);
        const c = hit ? sk.curves.find((q) => q.id === hit && q.kind === "text") : undefined;
        if (c) return editText(c);
        const size = lastText.current?.size ?? textSizeFor(state.current.proj!.scale(snap.p));
        setDraft({ t: "text", at: snap, words: "", size, font: lastText.current?.font ?? "sans", align: "center", angle: 0 });
        return;
      }
    }
  }

  /** Open a text's words to change, where it stands. */
  function editText(c: SkCurve) {
    const P = state.current.P;
    if (c.external || c.derived !== undefined) return flash(`${c.id} is a copy; change the words of the text it was copied from`);
    const at = P[c.pts[0]];
    if (!at) return;
    setSelection([c.id]);
    setDraft({ t: "text", at: { p: at, guides: [] }, words: c.text ?? "", size: c.size ?? 5, font: c.font ?? "sans", align: c.align ?? "center", angle: c.angle ?? 0, editing: c.id });
  }

  /** Put down the text being typed, or the changes to one. */
  function commitText(d: Extract<Draft, { t: "text" }>) {
    const cur = activeSketch();
    if (!cur || !d.words.trim()) return;
    lastText.current = { size: d.size, font: d.font };
    if (d.editing) {
      const id = d.editing;
      editSketch(
        (src, s2) => {
          const c = s2.curves.find((q) => q.id === id);
          if (!c) return src;
          const changed = <T,>(now: T, was: T, text: string) => (now === was ? undefined : text);
          return setTextOptions(src, c, { text: changed(d.words, c.text, quoteText(d.words)), size: changed(d.size, c.size, fmt(d.size)), font: changed(d.font, c.font ?? "sans", `"${d.font}"`) });
        },
        `changed text ${id}`,
      );
      return;
    }
    const n = nextName(takenNames(cur), "t");
    const opts = [`size: ${fmt(d.size)}`, ...(d.font === "mono" ? ['font: "mono"'] : [])];
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}text ${n} = ${arg(d.at)}, ${quoteText(d.words)}, ${opts.join(", ")}`], constraints: extras(d.at, `${n}.at`) }), `added text ${n}`);
    flash(`Added text ${n}. Drag it to move it, double-click it to change the words; its size and turn are in the panel.`);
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
      // pressed on a letter and dragged: the text moves
      const c = draft.text && pxDist(draft.from, px) > 4 ? sk.curves.find((q) => q.id === draft.text) : undefined;
      const from = c && sketchAt(draft.from);
      if (c && from) {
        setSelection([c.id]);
        if (s.region) useSketch.setState({ region: null });
        setDraft({ t: "drag", ids: [...new Set(c.pts)], from, base: state.current.P, moved: false });
        return;
      }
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
    if (draft?.t === "pull") {
      const at = pull.current?.along(px.x, px.y, draft.A, draft.n);
      if (at == null || !pull.current) return;
      if (!draft.moved) setDraft({ ...draft, moved: true });
      const step = pull.current.step(draft.A);
      setPullTyped("");
      setPullH(roundTo(draft.h0 + at - draft.s0, step));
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
    if (draft?.t === "corner") {
      const raw = sketchAt(px);
      if (!raw || (!draft.moved && pxDist(px, draft.from) < 4)) return;
      // round numbers for the zoom, never below one step
      const step = niceStep(state.current.proj!.scale(raw));
      setDraft({ ...draft, v: Math.max(step, roundTo(cornerFromPointer(draft.c, draft.kind, raw), step)), moved: true });
      setCursor({ px, snap: null });
      return;
    }
    if (s.tool === "fillet" || s.tool === "chamfer") {
      setCorner(cornerUnder(px));
      if (s.hover) useSketch.setState({ hover: null });
      setCursor({ px, snap: null });
      return;
    }
    const modify = MODIFY.has(s.tool);
    if (s.tool === "line") {
      // a line passed over while drawing is one a new line can then line up with
      const h = hitTest(px, true);
      if (h && sk.curves.find((c) => c.id === h)?.kind === "line" && woken.current[0] !== h) woken.current = [h, ...woken.current.filter((x) => x !== h)].slice(0, 4);
    }
    const hover = s.tool === "select" || s.tool === "dimension" ? hitTest(px) : modify ? modifyHover(px) : null;
    if (hover !== s.hover) useSketch.setState({ hover });
    // a closed region under the pointer shades, to say a click picks it (not the inside of a letter, which it won't)
    const raw = s.tool === "select" && !hover && !pull.current?.hit(px.x, px.y) ? sketchAt(px) : null;
    const faces = facesOf(sk.profile);
    const k = raw ? fillAt(faces, raw) : -1;
    setHoverFill(k >= 0 && faces[k].curves?.length ? k : -1);
    const snap = s.tool === "select" || modify ? null : draftSnap(px);
    setCursor({ px, snap });
  }

  function pointerUp(e: PointerEvent) {
    flushFrame();
    const { draft, sk } = state.current;
    if (!sk || !draft) return;
    if (draft.t === "pull") {
      setDraft(null);
      pull.current?.hold(false);
      return;
    }
    if (draft.t === "corner") {
      setDraft(null);
      applyCorner(draft.c, draft.kind, draft.moved ? draft.v : cornerSize(draft.c, draft.kind), draft.moved);
      return;
    }
    if (draft.t === "box") {
      const sel = boxSelect(sk, state.current.P, state.current.proj!, draft.from, draft.to);
      const moved = pxDist(draft.from, draft.to) > 4;
      // a click (not a drag) in a closed region picks it to pull out; Shift adds or takes one away
      if (!moved && state.current.s.tool === "select" && draft.text) {
        const { from, additive, text } = draft;
        setDraft(null);
        window.clearTimeout(letterClick.current?.timer);
        const timer = window.setTimeout(() => {
          letterClick.current = null;
          if (root.current) pickRegion(from, additive);
        }, 260);
        letterClick.current = { px: from, additive, text, timer };
        return;
      }
      if (!moved && state.current.s.tool === "select" && pickRegion(draft.from, draft.additive)) {
        setDraft(null);
        return;
      }
      if (!moved && !draft.additive) useSketch.setState({ region: null });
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
    if (draft.t === "pull") {
      setPullH(draft.h0);
      pull.current?.hold(false);
      setDraft(null);
    }
    if (draft.t === "drag" || draft.t === "scrub" || draft.t === "box") {
      setDraft(null);
      useSketch.setState({ live: null });
    }
    if (draft.t === "corner") setDraft(null);
  }

  // ---------------- creating geometry ----------------

  const consPrefix = () => (useSketch.getState().construction ? "construction " : "");
  const arg = (sn: Snap) => sn.ref ?? fmtPt(sn.p);
  const extras = (sn: Snap, name: string): string[] => {
    if (sn.ref) return [];
    if (sn.mid) return [`midpoint ${name}, ${sn.mid}`];
    if (!sn.on) return [];
    const out = [`coincident ${name}, ${sn.on}`];
    if (sn.on2) out.push(`coincident ${name}, ${sn.on2}`);
    if (sn.quad) out.push(`${sn.quad.way === "h" ? "horizontal" : "vertical"} ${name}, ${sn.quad.centre}`);
    return out;
  };

  function hv(a: V2, b: V2): "h" | "v" | null {
    const d = sub(b, a);
    const ang = Math.abs(Math.atan2(d[1], d[0]) * (180 / Math.PI));
    if (len(d) < 1e-9) return null;
    if (ang < 3 || ang > 177) return "h";
    if (Math.abs(ang - 90) < 3) return "v";
    return null;
  }

  const same = (a: string, b: string) => {
    const al = state.current.sk?.aliases ?? {};
    return (al[a] ?? a) === (al[b] ?? b);
  };

  /** Lines a new line from `start` may line up with: those it starts from, and those the pointer passed over. */
  function lineRefs(start: Snap): LineRef[] {
    const { sk, P } = state.current;
    if (!sk) return [];
    const ids = new Set(woken.current);
    if (start.ref) for (const c of sk.curves) if (c.kind === "line" && c.pts.some((id) => same(id, start.ref!))) ids.add(c.id);
    return sk.curves.filter((c) => c.kind === "line" && ids.has(c.id) && P[c.pts[0]] && P[c.pts[1]]).map((c) => ({ id: c.id, a: P[c.pts[0]], b: P[c.pts[1]] }));
  }

  /** Arcs that end where a new line starts: it may run on from them smoothly. */
  function arcsFrom(start: Snap): { id: string; c: V2 }[] {
    const { sk, P } = state.current;
    if (!sk || !start.ref) return [];
    return sk.curves.filter((c) => c.kind === "arc" && (same(c.pts[0], start.ref!) || same(c.pts[1], start.ref!)) && P[c.pts[2]]).map((c) => ({ id: c.id, c: P[c.pts[2]] }));
  }

  /** Where a line from `start` towards the pointer ends: typed sizes hold, then lining up with what is near. */
  function lineEnd(start: Snap, end: Snap, box: Entry | null): LineEnd {
    const L = entryNum(box, "len");
    const A = entryNum(box, "ang");
    // a typed angle settles the way; the pointer says how far, unless the length is typed too
    if (A !== undefined) return { end: { p: lineTarget(start.p, end.p, box).end, guides: [], label: L ? undefined : "along the typed angle" }, hv: null, len: L, ang: A };
    const free = !end.ref && !end.on && !end.mid;
    let e: Snap = end;
    let k: "h" | "v" | null = null;
    let along: LineEnd["along"];
    const tan = free || L ? tangentUp(start.p, end.p, arcsFrom(start)) : null;
    if (tan) {
      along = { id: tan.id, rel: "tangent" };
      e = { p: alongRay(start.p, tan.dir, end.p), guides: [], label: `running on from ${tan.id}` };
    } else {
      k = !end.ref ? hv(start.p, end.p) : null;
      if (k === "h") e = { ...e, p: [e.p[0], start.p[1]] };
      if (k === "v") e = { ...e, p: [start.p[0], e.p[1]] };
      const up = !k && (free || L) ? lineUp(start.p, end.p, lineRefs(start)) : null;
      if (up) {
        along = { id: up.id, rel: up.rel };
        const ref = lineRefs(start).find((r) => r.id === up.id)!;
        e = { p: alongRay(start.p, up.dir, end.p), guides: [[ref.a, ref.b]], label: `${up.rel === "parallel" ? "along" : "square to"} ${up.id}` };
      }
    }
    if (L) {
      const d = sub(e.p, start.p);
      const l = len(d);
      e = { p: l > 1e-9 ? add(start.p, mul(d, L / l)) : add(start.p, [L, 0]), guides: along ? e.guides : [], label: along ? e.label : undefined };
      if (!along) k = hv(start.p, e.p);
    }
    return { end: e, hv: k, along, len: L };
  }

  function finishLine(start: Snap, endIn: Snap) {
    const cur = activeSketch();
    if (!cur) return;
    const r = lineEnd(start, endIn, state.current.entry);
    const end = r.end;
    if (dist(start.p, end.p) < 1e-6) return;
    const taken = takenNames(cur);
    const n = nextName(taken, "l");
    const cons = [...extras(start, `${n}.start`), ...extras(end, `${n}.end`)];
    if (r.ang !== undefined) cons.push(angleStatement(n, r.ang, fmt));
    else if (r.hv) cons.push(`${r.hv === "h" ? "horizontal" : "vertical"} ${n}`);
    else if (r.along) cons.push(`${r.along.rel} ${n}, ${r.along.id}`);
    if (r.len) cons.push(`length ${n} = ${fmt(r.len)}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`${consPrefix()}line ${n} = ${arg(start)} -> ${arg(end)}`], constraints: cons }), `added line ${n}`);
    // keep drawing from the new end unless the line closed onto existing geometry
    if (end.ref && end.ref !== start.ref) setDraft(null);
    else setDraft({ t: "line", start: { p: end.p, ref: `${n}.end`, guides: [] } });
  }

  /**
   * A click (or Enter) while a line, rectangle, circle or ellipse is drawn: typed sizes hold, the pointer gives the
   * rest.
   */
  function place(d: Draft, at: Snap) {
    const box = state.current.entry;
    switch (d.t) {
      case "line":
        return finishLine(d.start, at);
      case "rect":
        addRect(d.a, at, box);
        return setDraft(null);
      case "crect":
        addCenterRect(d.c, at, box);
        return setDraft(null);
      case "circle": {
        const D = entryNum(box, "d");
        addCircle(d.c, dist(d.c.p, at.p), D);
        return setDraft(null);
      }
      case "ellipse": {
        const W = entryNum(box, "w");
        const H = entryNum(box, "h");
        // the first click gives the first axis; with both sizes typed the ellipse goes down at once
        if (!d.a && (W === undefined || H === undefined)) {
          const e = ellipseNow(d, at.p, box);
          const t = (e.angle * Math.PI) / 180;
          return setDraft({ ...d, a: W !== undefined ? { p: add(d.c.p, [Math.cos(t) * e.rx, Math.sin(t) * e.rx]), guides: [] } : at });
        }
        addEllipse(d.c, ellipseNow(d, at.p, box));
        setDraft(null);
        return setTyped("");
      }
    }
  }

  /** The ellipse as it would go down now: from the axes clicked and the pointer, with typed sizes holding. */
  function ellipseNow(d: Extract<Draft, { t: "ellipse" }>, at: V2 | null, box: Entry | null) {
    const W = entryNum(box, "w");
    const H = entryNum(box, "h");
    const toward = at && dist(at, d.c.p) > 1e-9 ? at : add(d.c.p, [1, 0]);
    const e = ellipseFrom(d.c.p, d.a ? d.a.p : toward, d.a ? toward : null);
    return { rx: W !== undefined ? W / 2 : e.rx, ry: H !== undefined ? H / 2 : d.a || W === undefined ? e.ry : W / 4, angle: e.angle };
  }

  function addPoint(sn: Snap) {
    const cur = activeSketch();
    if (!cur || sn.ref) return;
    const n = nextName(takenNames(cur), "p");
    editSketch((src, s2) => addStatements(src, s2, { geometry: [`point ${n} = ${fmtPt(sn.p)}`], constraints: extras(sn, n) }), `added point ${n}`);
  }

  function addRect(a: Snap, c: Snap, box: Entry | null) {
    const cur = activeSketch();
    if (!cur) return;
    const W = entryNum(box, "w");
    const H = entryNum(box, "h");
    const C: Snap = W !== undefined || H !== undefined ? { p: rectTarget(a.p, c.p, box).corner, guides: [] } : c;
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
    if (W !== undefined) cons.push(`length ${l1} = ${fmt(W)}`);
    if (H !== undefined) cons.push(`length ${l2} = ${fmt(H)}`);
    editSketch((src, s2) => addStatements(src, s2, { geometry, constraints: cons }), `added rectangle ${l1}–${l4}`);
  }

  /** A rectangle drawn out from its centre: the corner clicked and the one opposite stay symmetric about the centre. */
  function addCenterRect(c: Snap, k: Snap, box: Entry | null) {
    const cur = activeSketch();
    if (!cur) return;
    const W = entryNum(box, "w");
    const H = entryNum(box, "h");
    const K: Snap = W !== undefined || H !== undefined ? { p: rectTarget(c.p, k.p, box, true).corner, guides: [] } : k;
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
    if (W !== undefined) cons.push(`length ${l1} = ${fmt(W)}`);
    if (H !== undefined) cons.push(`length ${l2} = ${fmt(H)}`);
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

  // ---------------- rounding and cutting corners ----------------

  /** The corner nearest the pointer, within reach of it. */
  function cornerUnder(px: Px): Corner | null {
    const { proj, corners } = state.current;
    if (!proj) return null;
    let best: { c: Corner; d: number } | null = null;
    for (const c of corners) {
      const d = pxDist(proj.S(c.at), px);
      if (d < 22 && (!best || d < best.d)) best = { c, d };
    }
    return best?.c ?? null;
  }

  /** The size a corner gets now: typed, else the last one used, else one to suit it. */
  function cornerSize(c: Corner, kind: CornerKind): number {
    return entryNum(state.current.cornerBox, kind === "fillet" ? "r" : "dist") ?? cornerSizes.current[kind] ?? cornerDefault(c, kind);
  }

  function cornerDown(px: Px) {
    const kind = state.current.cornerKind;
    const c = cornerUnder(px);
    if (!kind) return;
    if (!c) return flash(`Click a corner where two lines meet to ${kind === "fillet" ? "round" : "cut"} it.`);
    setDraft({ t: "corner", c, kind, from: px, v: cornerSize(c, kind), moved: false });
  }

  /**
   * Round (or cut) a corner to `v`. A corner done that way already gets the new size when dragged, or its size to
   * type when clicked; one done the other way is changed over. Corners done one after another at the same size share
   * one statement, so they keep the same size.
   */
  function applyCorner(held: Corner, kind: CornerKind, v: number, dragged: boolean) {
    const cur = activeSketch();
    if (!cur) return;
    // as the sketch now stands: a corner rounded a moment ago is rounded
    const c = cornersOf(cur, positionsOf(cur)).find((k) => k.pt === held.pt) ?? held;
    const word = kind === "fillet" ? "radius" : "distance";
    const shape = cornerShape(c, kind, v);
    if (!shape.fits) {
      const k = c.len[0] <= c.len[1] ? 0 : 1;
      return flash(`A ${word} of ${fmt(v)} needs more than the ${fmt(c.len[k])} mm of ${c.lines[k]}. Use a smaller one.`);
    }
    const had = c.by !== undefined ? cur.constraints.find((q) => q.index === c.by) : undefined;
    if (had?.kind === kind) {
      if (dragged) editSketch((src) => setConstraintValue(src, had, v), `${kind} ${had.args.join(", ")} = ${fmt(v)}`);
      else {
        useSketch.setState({ editDim: had.index, selection: [`#${had.index}`] });
        flash(`That corner is ${kind === "fillet" ? "rounded" : "cut"} already: type its ${word}, or drag it.`);
      }
      return;
    }
    const pos = (sk2: EvalSketch, id: string): V2 | null => {
      const p = sk2.points.find((q) => q.id === id);
      return p ? [p.x, p.y] : null;
    };
    const here = (sk2: EvalSketch, id: string) => {
      const p = pos(sk2, id);
      return !!p && Math.hypot(p[0] - c.at[0], p[1] - c.at[1]) < 1e-6;
    };
    const last = lastCorner.current;
    const join =
      !had && last && last.kind === kind && Math.abs(last.v - v) < 1e-9
        ? cur.constraints.find((q) => q.index === last.index && q.kind === kind && q.value !== undefined && Math.abs(q.value - v) < 1e-9 && q.ids.every((id) => !!pos(cur, id)))
        : undefined;
    const value = fmt(v);
    const next = editSketch(
      (src, s2) => {
        if (join) return applyChanges(src, [{ from: join.span.start, to: join.span.end, insert: cornerStatement(kind, [...join.args, c.pt], join.valueText ?? value) }]);
        if (had) {
          // the other kind on this corner: changed over in place, the rest of its corners kept as they were
          const rest = had.ids.every((id) => !!pos(s2, id)) ? had.args.filter((_, i) => !here(s2, had.ids[i])) : [];
          const indent = src.slice(src.lastIndexOf("\n", had.span.start - 1) + 1, had.span.start);
          const keep = rest.length ? `${cornerStatement(had.kind as CornerKind, rest, had.valueText ?? fmt(had.value ?? 0))}\n${indent}` : "";
          return applyChanges(src, [{ from: had.span.start, to: had.span.end, insert: keep + cornerStatement(kind, [c.pt], value) }]);
        }
        return addStatements(src, s2, { constraints: [cornerStatement(kind, [c.pt], value)] });
      },
      `${kind === "fillet" ? "rounded" : "cut"} the corner at ${c.pt}, ${value} mm`,
    );
    const made = next?.constraints.filter((q) => q.kind === kind && q.ids.some((id) => here(next, id))).pop();
    cornerSizes.current[kind] = v;
    lastCorner.current = made ? { kind, v, index: made.index } : null;
    setCornerBox(newEntry(kind));
    if (made) flash(`${kind === "fillet" ? "Rounded" : "Cut"} at ${value} mm. Click more corners for the same ${word}, or type a new one.`);
  }

  // ---------------- pulling regions out into a solid ----------------

  /** The text whose letter is under the pointer (a click there picks its letters to pull out, a drag moves it). */
  function lettersAt(px: Px): string | undefined {
    const { sk } = state.current;
    const raw = sketchAt(px);
    if (!sk || !raw) return undefined;
    const faces = facesOf(sk.profile);
    const k = fillAt(faces, raw);
    return k < 0 ? undefined : faces[k].curves?.find((id) => sk.curves.some((c) => c.id === id && c.kind === "text"));
  }

  /** Pick the closed region under a click to pull out (Shift: add it to those picked, or take it away). */
  function pickRegion(px: Px, additive: boolean): boolean {
    const { sk, s } = state.current;
    const raw = sketchAt(px);
    if (!sk || !raw) return false;
    const fills = facesOf(sk.profile);
    const i = fillAt(fills, raw);
    if (i < 0) return false;
    const f = fills[i];
    const id = f.curves?.find((c) => !sk.curves.find((q) => q.id === c)?.external) ?? f.curves?.[0];
    if (!id) return false;
    const cur = s.region;
    if (additive && cur) {
      const had = cur.curves.findIndex((c) => f.curves?.includes(c));
      const curves = had >= 0 ? cur.curves.filter((_, k) => k !== had) : [...cur.curves, id];
      useSketch.setState({ region: curves.length ? { ...cur, curves } : null });
      return true;
    }
    const at = regionMiddle(f, raw);
    // the part under the arrow: a solid pulled out of a part's face goes onto it (or into it, pulled back)
    const q = state.current.proj!.S(at);
    const box = root.current!.getBoundingClientRect();
    const hit = ctl.hitAt(box.left + q.x, box.top + q.y, { ghosts: true });
    const under = hit ? useDesign.getState().model?.parts.find((p) => p.id === hit.id)?.name : undefined;
    setSelection([]);
    useSketch.setState({ region: { curves: [id], at, under } });
    const depth = firstDepth(f);
    setPullH(depth);
    setPullTyped("");
    setPullOp("auto");
    const moved = frameToPull(ctl, sk.frame, toWorld(sk.frame, at[0], at[1]), depth, freeRoom(box));
    if (moved === "turned") flash("Turned to see it from an angle: pull the arrow out, or type a depth. N looks straight at the sketch again.");
    else flash("Pull the arrow out, or type a depth, then Enter. Shift-click more regions to take them too.");
    return true;
  }

  /**
   * What a pull makes: over a part, added to it (cut from it, pulled back into it); else a new part. Or what was
   * chosen: new, or added to or cut from the part under it (or the one the sketch already shapes).
   */
  function pullOpNow(h: number): { op: "new" | "add" | "cut"; part?: string } {
    const { sk, s, pullOp: chosen } = state.current;
    const under = s.region?.under;
    const target = under ?? sk?.usedBy[0];
    if (!target || chosen === "new") return { op: "new" };
    if (chosen === "add" || chosen === "cut") return { op: chosen, part: target };
    return under ? { op: h >= 0 ? "add" : "cut", part: under } : { op: "new" };
  }

  /** Tab: the next of new part, add to and cut from (as far as there is a part to add to). */
  function nextPullOp() {
    const { sk, s, pullDepth } = state.current;
    const target = s.region?.under ?? sk?.usedBy[0];
    if (!target) return flash("There is no part here to add to or cut from: this makes a new part.");
    const now = pullOpNow(pullDepth).op;
    setPullOp(now === "new" ? "add" : now === "add" ? "cut" : "new");
  }

  /** Extrude the regions picked by the depth pulled, and carry on sketching. */
  function makePull() {
    const cur = activeSketch();
    const { s, pullDepth: h } = state.current;
    if (!cur || !s.region) return;
    if (!(Math.abs(h) > 1e-6)) return flash("Pull the arrow out first, or type a depth.");
    const { op, part } = pullOpNow(h);
    const spec: FeatureSpec = { kind: "extrude", op, part, depth: Math.abs(h), reverse: h < 0, region: s.region.curves.map((id) => regionRef(cur, id)), param: true };
    try {
      const r = addFeature(useDesign.getState().source, cur, spec);
      const n = s.region.curves.length;
      const what = n === 1 ? "a region" : `${n} regions`;
      const m = commitSource(r.src, "you", `Extruded ${what} of ${cur.name} ${fmt(Math.abs(h))} mm ${op === "new" ? `into new part ${r.part}` : op === "add" ? `onto ${r.part}` : `out of ${r.part}`}`);
      useSketch.setState({ region: null });
      setPullTyped("");
      const err = m.diagnostics.find((x) => x.severity === "error");
      if (err) toast({ kind: "warn", title: "The new feature has a problem", detail: err.message }, 8000);
      flash(`${op === "new" ? `Made ${r.part}` : op === "add" ? `Added to ${r.part}` : `Cut from ${r.part}`}. Carry on sketching, or Enter to finish.`);
    } catch (e) {
      toast({ kind: "error", title: "Could not extrude that", detail: (e as Error).message });
    }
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
    // regions picked to pull out: type the depth (- for back from the plane), Tab for what it makes, Enter makes it
    if (s.region && (!draft || draft.t === "pull")) {
      const { pullTyped } = state.current;
      if (key === "Enter") {
        makePull();
        return true;
      }
      if (key === "Escape") {
        if (pullTyped) setPullTyped("");
        else useSketch.setState({ region: null });
        return true;
      }
      if (key === "Tab") {
        nextPullOp();
        return true;
      }
      if (/^[0-9.]$/.test(key) || (key === "-" && !pullTyped)) {
        if (key !== "." || !pullTyped.includes(".")) setPullTyped(pullTyped + key);
        return true;
      }
      if (key === "Backspace") {
        if (pullTyped) setPullTyped(pullTyped.slice(0, -1));
        return true;
      }
    }
    // the box beside the pointer: sizes typed while a line, rectangle, circle or ellipse is drawn
    const box = state.current.entry;
    if (box && draft && isEntryKind(draft.t)) {
      if (key === "Enter" && entryTyped(box)) {
        place(draft, cursor?.snap ?? { p: anchorOf(draft)!, guides: [] });
        return true;
      }
      // Escape takes back what was typed first, then the shape
      if (key === "Escape" && (entryTyped(box) || Object.keys(box.values).length)) {
        setEntry(newEntry(box.kind));
        return true;
      }
      const next = entryKey(box, e.key === "Tab" ? "Tab" : key, e.shiftKey);
      if (next) {
        setEntry(next);
        return true;
      }
      // an empty box: Backspace has nothing to take back, and must not delete what is selected
      if (key === "Backspace" || key === "Tab") return true;
    }
    // fillet and chamfer: the size typed into the box beside the pointer, Enter rounds the corner under it
    const ck = state.current.cornerKind;
    const cbox = state.current.cornerBox;
    if (ck && cbox && key !== "b") {
      if (key === "Enter") {
        const c = state.current.corner;
        if (c) applyCorner(c, ck, cornerSize(c, ck), false);
        else flash("Point at a corner where two lines meet, then press Enter or click it.");
        return true;
      }
      if (key === "Escape" && Object.keys(cbox.values).length) {
        setCornerBox(newEntry(ck));
        return true;
      }
      const next = entryKey(cbox, key, e.shiftKey);
      if (next) {
        setCornerBox(next);
        return true;
      }
      if (key === "Backspace" || key === "Tab") return true;
    }
    // B again swaps rounding corners for cutting them, and back
    if (key === "b") {
      setTool(s.tool === "fillet" ? "chamfer" : "fillet");
      return true;
    }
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
    if (key === "Backspace" && typed) {
      setTyped(typed.slice(0, -1));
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
    const tools: Record<string, typeof s.tool> = { l: "line", r: "rect", c: "circle", a: "arc", s: "spline", o: "slot", h: "polygon", p: "point", x: "text", d: "dimension", v: "select", t: "trim", e: "extend", f: "offset", m: "mirror", k: "pattern", j: "project" };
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
  if (s.hoverCon !== null) for (const id of sk.constraints.find((c) => c.index === s.hoverCon)?.ids ?? []) hoverIds.add(id);
  for (const id of s.selection) if (id.startsWith("#")) for (const x of sk.constraints.find((c) => `#${c.index}` === id)?.ids ?? []) hoverIds.add(x);
  // offset takes the whole chain the curve is part of
  if (s.tool === "offset") for (const id of draft?.t === "offset" ? draft.ids : s.hover ? chainFrom(sk, s.hover) : []) hoverIds.add(id);
  // a profile that won't make a solid (an open end, curves crossing): marked in amber, once nothing is being drawn;
  // red is kept for constraints that clash
  const issueIds = new Set(s.tool === "select" && !draft ? (sk.profile.error?.refs ?? []) : []);
  // and the loose ends of an outline that should close: every end only one curve reaches
  const loose: V2[] = [];
  if (s.tool === "select" && !draft && (sk.profile.error || sk.profile.open)) {
    const ends = sk.curves
      .filter((c) => !c.construction && !c.external && (c.kind === "line" || c.kind === "arc" || (c.kind === "spline" && !c.closed)))
      .flatMap((c) => [c.pts[0], c.kind === "spline" ? c.pts[c.pts.length - 1] : c.pts[1]])
      .map((id) => P[id])
      .filter(Boolean);
    for (const e of ends) if (ends.filter((f) => Math.hypot(f[0] - e[0], f[1] - e[1]) < 1e-6).length === 1) loose.push(e);
  }

  const path = (pts: Px[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");
  // every closed face: the regions, then the faces in their holes, shaded only when pointed at or picked
  const { faces: fills, regions: shown } = liveFaces(sk, P, s.live);
  const dims = layoutDims(sk, P, radii, proj, center);
  const glyphs = layoutGlyphs(sk, P, proj, center);
  // the region under the pointer lights up; a text's letters light up together, as a click picks them together
  const hoverLit = new Set<number>();
  if (hoverFill >= 0 && fills[hoverFill]) {
    const words = fills[hoverFill].curves?.filter((id) => sk.curves.some((c) => c.id === id && c.kind === "text")) ?? [];
    if (words.length) fills.forEach((f, i) => f.curves?.some((c) => words.includes(c)) && hoverLit.add(i));
    else hoverLit.add(hoverFill);
  }
  const W = root.current?.clientWidth ?? 800;
  const H = root.current?.clientHeight ?? 600;

  return (
    <div ref={root} className={`sk-layer on tool-${s.tool} ${s.region ? "pulling" : ""}`}>
      <svg className="sk-svg" width="100%" height="100%">
        <defs>
          <marker id="sk-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,1 L10,5 L0,9 z" fill="currentColor" />
          </marker>
        </defs>
        <SketchGrid proj={proj} w={W} h={H} frame={workArea} />
        {/* profile fill */}
        {fills.map((f, i) => (
          <path key={i} className={`sk-fill ${i >= shown ? "hole" : ""} ${picked.includes(i) ? "picked" : !draft && hoverLit.has(i) ? "hover" : ""}`} d={[f.outer, ...f.holes].map((loop) => path(loop.map(S)) + "Z").join("")} fillRule="evenodd" />
        ))}
        {/* curves */}
        {sk.curves.map((c) => {
          const pts = curvePoints(sk, c, P, radii).map(S);
          const cls = ["sk-curve", `st-${c.status}`, c.external ? "external" : c.construction ? "construction" : "", c.derived !== undefined ? "copy" : "", sel.has(c.id) ? "selected" : "", hoverIds.has(c.id) ? "hover" : "", issueIds.has(c.id) ? "issue" : ""].join(" ");
          const cut = c.kind === "line" ? tips.get(c.id) : undefined;
          if (cut) {
            // ends short of a rounded or cut corner; the sharp tip it measures to, faintly
            const ends = [P[c.pts[0]], P[c.pts[1]]].map((e) => cut.find((t) => Math.hypot(t.from[0] - e[0], t.from[1] - e[1]) < 1e-6)?.to ?? e);
            return (
              <g key={c.id}>
                <path className={cls} d={path(ends.map(S))} />
                {cut.map((t, i) => (
                  <path key={i} className={`sk-curve-tip st-${c.status}`} d={path([S(t.from), S(t.to)])} />
                ))}
              </g>
            );
          }
          if (c.kind === "text") {
            // the letters, and the box round them while it is pointed at or picked; hidden while its words are open
            if (draft?.t === "text" && draft.editing === c.id) return null;
            return (
              <g key={c.id}>
                <path className={`${cls} text`} d={curveLoops(sk, c, P).map((l) => path(l.map(S))).join("")} />
                {(sel.has(c.id) || hoverIds.has(c.id)) && <path className="sk-text-box" d={path(pts)} />}
              </g>
            );
          }
          return <path key={c.id} className={cls} d={path(pts)} />;
        })}
        {/* rounded corners from fillet / chamfer statements */}
        {sk.profile.corners.map((k, i) => {
          const seg = k.seg;
          const pts = seg.k === "a" ? arcPoints(circleThrough(seg.a, seg.b, seg.m) ?? seg.m, ...(ccwThrough(circleThrough(seg.a, seg.b, seg.m) ?? seg.m, seg.a, seg.b, seg.m) ? [seg.a, seg.b] : [seg.b, seg.a]) as [V2, V2]) : seg.k === "l" ? [seg.a, seg.b] : [];
          // as fixed as the lines it joins
          const kat = P[k.at];
          const lines = allCorners.find((c) => c.by === k.src && (!kat || Math.hypot(kat[0] - c.at[0], kat[1] - c.at[1]) < 1e-6))?.lines ?? [];
          const st = lines.map((id) => sk.curves.find((q) => q.id === id)?.status);
          const status = st.includes("conflict") ? "conflict" : st.includes("free") ? "free" : "defined";
          return <path key={`k${i}`} className={`sk-corner st-${status}`} d={path(pts.map(S))} />;
        })}
        {/* points */}
        {sk.points.map((p) => {
          if (HIDDEN_POINTS.has(p.id)) return null;
          // a text's own point shows while the text is pointed at or picked
          if (textAt(sk, p) && !sel.has(p.owner!) && !hoverIds.has(p.owner!) && !sel.has(p.id)) return null;
          const q = S(P[p.id]);
          const cls = ["sk-point", `st-${p.status}`, p.id === "origin" ? "origin" : "", p.external ? "external" : "", sel.has(p.id) ? "selected" : "", hoverIds.has(p.id) ? "hover" : "", issueIds.has(p.id) ? "issue" : ""].join(" ");
          const fr = p.freedom;
          return (
            <g key={p.id} className={cls} transform={`translate(${q.x.toFixed(1)},${q.y.toFixed(1)})`}>
              {fr.kind === "line" && !s.live && <FreeArrow dir={screenDir(proj, P[p.id], fr.dir)} />}
              {p.fixed || p.id === "origin" ? <rect x={-3.5} y={-3.5} width={7} height={7} /> : <circle r={p.status === "free" ? 3.6 : 3.2} />}
            </g>
          );
        })}
        {loose.map((e, i) => {
          const q = S(e);
          return <circle key={`o${i}`} className="sk-loose" cx={q.x} cy={q.y} r={8} />;
        })}
        {/* relations */}
        {glyphs.map((g, i) => (
          <g
            key={`g${i}`}
            className={`sk-glyph st-${g.status} ${sel.has(`#${g.index}`) ? "selected" : ""} ${s.tool === "select" ? "removable" : ""}`}
            transform={`translate(${g.at.x.toFixed(1)},${g.at.y.toFixed(1)})`}
            data-con={g.index}
            onPointerEnter={() => {
              setHoverDim(g.index);
              setGlyphTip({ index: g.index, at: g.at });
            }}
            onPointerLeave={() => {
              setHoverDim(null);
              setGlyphTip(null);
            }}
          >
            <rect x={-7} y={-7} width={14} height={14} rx={4} />
            <text y={0.5}>{g.text}</text>
          </g>
        ))}
        {/* dimensions */}
        {dims.map((d) => (
          <Dim key={`d${d.index}`} d={d} selected={sel.has(`#${d.index}`)} editing={s.editDim === d.index} onHover={(on) => setHoverDim(on ? d.index : null)} />
        ))}
        {/* drafting preview */}
        <DraftPreview draft={draft} cursor={cursor} entry={entry} proj={proj} sk={sk} lineEnd={lineEnd} ellipseNow={ellipseNow} circleR={circleR} />
        {MODIFY.has(s.tool) && <ModifyPreview sk={sk} P={P} proj={proj} tool={s.tool} hover={s.hover} cursor={cursor} draft={draft} typed={typed} selection={s.selection} />}
        {cornerKind && <CornerPreview corners={corners} at={cornerNow?.c ?? null} kind={cornerKind} v={cornerNow?.v ?? 0} proj={proj} />}
        {draft?.t === "text" && <TextDraft d={draft} proj={proj} />}
      </svg>
      {s.editDim !== null && <DimEditor sk={sk} index={s.editDim} dims={dims} />}
      {glyphTip && <GlyphTip c={sk.constraints.find((q) => q.index === glyphTip.index)} at={glyphTip.at} removable={s.tool === "select"} />}
      {s.region && picked.length > 0 && !lost && (
        <PullPill
          at={pullAt(sk, s.region.at, pullDepth)}
          w={W}
          layer={root.current?.getBoundingClientRect()}
          depth={pullDepth}
          typed={pullTyped}
          make={pullOpNow(pullDepth)}
          onOp={nextPullOp}
          onMake={makePull}
          onDrop={() => useSketch.setState({ region: null })}
        />
      )}
      {entry && draft && cursor?.snap && <EntryBox entry={entry} {...boxValues(draft, cursor.snap, entry)} at={cursor.px} w={W} h={H} layer={root.current?.getBoundingClientRect()} />}
      {cornerKind && cornerBox && cornerNow && cursor && <EntryBox entry={cornerBox} values={{ [cornerKind === "fillet" ? "r" : "dist"]: cornerNow.v }} label={cornerNow.label} at={cursor.px} w={W} h={H} layer={root.current?.getBoundingClientRect()} />}
      {draft?.t === "text" && (
        <TextEntry
          key={`${draft.editing ?? ""}:${draft.at.p.join(",")}`}
          d={draft}
          proj={proj}
          layer={root.current?.getBoundingClientRect()}
          onChange={(o) => setDraft({ ...draft, ...o })}
          onDone={() => {
            commitText(draft);
            setDraft(null);
          }}
          onCancel={() => setDraft(null)}
        />
      )}
      {draft?.t === "box" && <div className="sk-box" style={{ left: Math.min(draft.from.x, draft.to.x), top: Math.min(draft.from.y, draft.to.y), width: Math.abs(draft.to.x - draft.from.x), height: Math.abs(draft.to.y - draft.from.y) }} />}
    </div>
  );

  /** Where the panel beside a picked region's arrow goes: by the top of the solid pulled out, on screen. */
  function pullAt(k: EvalSketch, at: V2, h: number): Px {
    const w = toWorld(k.frame, at[0], at[1]);
    const n = k.frame.n;
    const q = ctl.toScreen([w[0] + n[0] * h, w[1] + n[1] * h, w[2] + n[2] * h]);
    return { x: q.x, y: q.y };
  }

  /** A circle's radius as it would go down: typed, or out to the pointer on round numbers for the zoom. */
  function circleR(c: V2, at: V2, box: Entry | null): number {
    const D = entryNum(box, "d");
    return D !== undefined ? D / 2 : roundTo(dist(c, at), niceStep(state.current.proj?.scale(c) ?? 1));
  }

  /** What the box shows in its fields while nothing is typed there: the shape's sizes as the pointer has them. */
  function boxValues(d: Draft, at: Snap, box: Entry): { values: Partial<Record<EntryField, number>>; label?: string } {
    switch (d.t) {
      case "line": {
        const r = lineEnd(d.start, at, box);
        const v = sub(r.end.p, d.start.p);
        return { values: { len: len(v), ang: len(v) > 1e-9 ? normAngle((Math.atan2(v[1], v[0]) * 180) / Math.PI) : undefined }, label: r.end.label };
      }
      case "rect":
      case "crect": {
        const t = d.t === "rect" ? rectTarget(d.a.p, at.p, box) : rectTarget(d.c.p, at.p, box, true);
        return { values: { w: t.w, h: t.h }, label: at.label };
      }
      case "circle":
        return { values: { d: 2 * circleR(d.c.p, at.p, box) }, label: at.label };
      case "ellipse": {
        const e = ellipseNow(d, at.p, box);
        return { values: { w: 2 * e.rx, h: d.a || entryNum(box, "h") !== undefined ? 2 * e.ry : undefined }, label: at.label };
      }
      default:
        return { values: {} };
    }
  }

  /** Take a relation or dimension out of the sketch, saying what it held. */
  function removeRelation(index: number) {
    const c = activeSketch()?.constraints.find((q) => q.index === index);
    if (!c) return;
    const what = describeRelation(c);
    setGlyphTip(null);
    setHoverDim(null);
    useSketch.setState({ selection: useSketch.getState().selection.filter((x) => x !== `#${index}`), hoverCon: null });
    editSketch((src, cur) => deleteSelection(src, cur, [`#${index}`]), `removed ${c.kind} ${c.args.join(", ")}`);
    flash(`Removed: ${what}. Ctrl+Z brings it back.`);
  }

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

/** The small square in the corner where a new line meets the line it is square to, at its start. */
function squareMark(a: V2, b: V2, proj: Projector): string {
  const A = proj.S(a);
  const B = proj.S(b);
  const l = Math.hypot(B.x - A.x, B.y - A.y);
  if (l < 20) return "";
  const u = { x: (B.x - A.x) / l, y: (B.y - A.y) / l };
  const k = 8;
  const p1 = { x: A.x + u.x * k, y: A.y + u.y * k };
  const p2 = { x: p1.x - u.y * k, y: p1.y + u.x * k };
  const p3 = { x: A.x - u.y * k, y: A.y + u.x * k };
  return `M${p1.x.toFixed(1)},${p1.y.toFixed(1)}L${p2.x.toFixed(1)},${p2.y.toFixed(1)}L${p3.x.toFixed(1)},${p3.y.toFixed(1)}`;
}

/**
 * A box of this size wanted at (left, top) in the sketch layer, moved clear of the panels over the view: below the
 * bar and the sketch's header, left of the side panel, above the hint along the bottom.
 */
/** Where a panel over the view is, in the view's pixels (null when it isn't showing). */
function panelRect(layer: DOMRect, sel: string): { l: number; t: number; r: number; b: number } | null {
  const r = document.querySelector(sel)?.getBoundingClientRect();
  return r && r.width > 0 ? { l: r.left - layer.left, t: r.top - layer.top, r: r.right - layer.left, b: r.bottom - layer.top } : null;
}

/** The view's free space: below the bar and the sketch header, above the hint, left of the side panel. */
function freeRoom(layer: DOMRect): Room {
  let y0 = 8;
  for (const sel of [".kb", ".sk-header"]) y0 = Math.max(y0, (panelRect(layer, sel)?.b ?? 0) + 8);
  const side = panelRect(layer, ".sk-side");
  const hint = panelRect(layer, ".sk-hint");
  return { x0: 8, y0, x1: (side?.l ?? layer.width) - 8, y1: (hint?.t ?? layer.height) - 8 };
}

function clearOfPanels(layer: DOMRect | undefined, left: number, top: number, w: number, h: number): { left: number; top: number } {
  if (!layer) return { left, top };
  const rect = (sel: string) => panelRect(layer, sel);
  const hits = (q: { l: number; t: number; r: number; b: number }) => left < q.r && left + w > q.l && top < q.b && top + h > q.t;
  for (const sel of [".kb", ".sk-header"]) {
    const q = rect(sel);
    if (q && hits(q)) top = q.b + 8;
  }
  const side = rect(".sk-side");
  if (side && hits(side)) left = side.l - w - 8;
  const hint = rect(".sk-hint");
  if (hint && hits(hint)) top = hint.t - h - 8;
  return { left: Math.max(8, left), top: Math.max(8, top) };
}

/** Beside a picked region's arrow: the depth (typed, or as pulled), what it makes, and the button to make it. */
function PullPill({ at, w, layer, depth, typed, make, onOp, onMake, onDrop }: { at: Px; w: number; layer?: DOMRect; depth: number; typed: string; make: { op: "new" | "add" | "cut"; part?: string }; onOp: () => void; onMake: () => void; onDrop: () => void }) {
  const W = 330;
  const H = 58;
  const pos = clearOfPanels(layer, at.x + 34 + W > w - 8 ? at.x - 34 - W : at.x + 34, at.y - 22, W, H);
  return (
    <div className="sk-ui sk-pull" style={pos}>
      <div className="sk-pull-row">
        <span className={`sk-pull-depth ${typed ? "typed" : ""}`}>
          {typed || fmt(depth)}
          {typed && <i className="caret" />}
          <small>mm</small>
        </span>
        <button className="sk-pull-op" onClick={onOp} title="What it makes (Tab)">
          {make.op === "new" ? "New part" : make.op === "add" ? `Add to ${make.part}` : `Cut from ${make.part}`}
        </button>
        <button className="btn primary sm" onClick={onMake}>
          <Icon.Check size={13} /> Extrude
        </button>
        <button className="icon-btn sm" onClick={onDrop} aria-label="Put it down">
          <Icon.X size={13} />
        </button>
      </div>
      <div className="sk-pull-hint">Drag the arrow, or type a depth · Tab: what it makes · Enter</div>
    </div>
  );
}

const BOX_W = 196;

/**
 * The box beside the pointer: each size of the shape being drawn, what is typed holding, the field taking keys lit.
 */
/** Beside a relation symbol under the pointer: what it holds, and that a click takes it away. */
function GlyphTip({ c, at, removable }: { c?: SkConstraint; at: Px; removable: boolean }) {
  if (!c) return null;
  const clash = c.status === "conflict" ? "Clashes with the others" : c.status === "involved" ? "Part of a clash" : c.status === "redundant" ? "Already held by the others" : "";
  return (
    <div className="sk-ui sk-glyph-tip" style={{ left: at.x + 13, top: at.y - 13 }} role="tooltip">
      <span className="what">{describeRelation(c)}</span>
      {clash && <span className={`clash st-${c.status}`}>{clash}</span>}
      {removable && <span className="how">Click to remove · Shift-click to select</span>}
    </div>
  );
}

/**
 * The fillet and chamfer tools: a ring on each corner they can take, and on the one under the pointer the round (or
 * cut) it would get, with the sharp corner it takes away dashed.
 */
function CornerPreview({ corners, at, kind, v, proj }: { corners: Corner[]; at: Corner | null; kind: CornerKind; v: number; proj: Projector }) {
  const S = proj.S;
  const path = (pts: V2[]) => pts.map((p, i) => `${i ? "L" : "M"}${S(p).x.toFixed(1)},${S(p).y.toFixed(1)}`).join("");
  const shape = at && v > 0 ? cornerShape(at, kind, v) : null;
  return (
    <g className="sk-corners">
      {corners.map((c) => {
        const q = S(c.at);
        const on = c.pt === at?.pt;
        return <circle key={c.pt} className={`sk-corner-spot ${on ? "on" : ""} ${c.by !== undefined ? "done" : ""}`} cx={q.x} cy={q.y} r={on ? 9 : 6} />;
      })}
      {at && shape && (
        <>
          <path className="sk-corner-cut" d={path([shape.t1, at.at, shape.t2, ...[...shape.pts].reverse()]) + "Z"} />
          <path className="sk-guide" d={path([shape.t1, at.at, shape.t2])} />
          <path className={`sk-draft ${shape.fits ? "" : "bad"}`} d={path(shape.pts)} />
        </>
      )}
    </g>
  );
}

function EntryBox({ entry, values, label, at, w, h, layer }: { entry: Entry; values: Partial<Record<EntryField, number>>; label?: string; at: Px; w: number; h: number; layer?: DOMRect }) {
  const fields = ENTRY_FIELDS[entry.kind];
  const typedAny = Object.keys(entry.values).length > 0;
  const tall = 30 + fields.length * 25 + (label ? 20 : 0);
  // below and right of the pointer, flipped clear of the side panel and the hint along the bottom
  const side = layer && document.querySelector(".sk-side")?.getBoundingClientRect();
  const besideSide = side && side.top - layer.top < at.y + 22 + tall && side.bottom - layer.top > at.y - 22 - tall;
  const right = besideSide ? side.left - layer.left - 8 : w - 8;
  const hint = layer && document.querySelector(".sk-hint")?.getBoundingClientRect();
  const floor = hint ? Math.min(h, hint.top - layer.top) - 8 : h - 8;
  const left = at.x + 22 + BOX_W > right ? at.x - 22 - BOX_W : at.x + 22;
  const top = at.y + 22 + tall > floor ? Math.max(8, Math.min(at.y - 22, floor) - tall) : at.y + 22;
  const pos = clearOfPanels(layer, left, top, BOX_W, tall);
  return (
    <div className="sk-entry" style={{ ...pos, width: BOX_W }} role="status" aria-live="polite">
      {label && <div className="sk-entry-snap">{label}</div>}
      {fields.map((f, i) => {
        const t = entry.values[f];
        const v = values[f];
        const held = entryNum(entry, f) !== undefined;
        return (
          <div key={f} className={`sk-entry-row ${i === entry.at ? "on" : ""} ${held ? "held" : ""}`}>
            <span className="k">{FIELD_LABEL[f]}</span>
            <span className="v">
              {t ?? (v !== undefined ? fmt(v) : "")}
              {i === entry.at && <i className="caret" />}
            </span>
            <span className="u">{FIELD_UNIT[f]}</span>
            <svg className="lock" width="9" height="10" viewBox="0 0 9 10" aria-label={held ? "held" : undefined}>
              {held && (
                <>
                  <path d="M2.2 4.4V3.1a2.3 2.3 0 0 1 4.6 0v1.3" fill="none" />
                  <rect x="1" y="4.4" width="7" height="5" rx="1.2" />
                </>
              )}
            </svg>
          </div>
        );
      })}
      <div className="sk-entry-hint">{typedAny ? "Enter or click to place · Esc clears" : fields.length > 1 ? "Type a size · Tab for the next" : "Type a size · Enter to place"}</div>
    </div>
  );
}

function DraftPreview({ draft, cursor, entry, proj, sk, lineEnd, ellipseNow, circleR }: { draft: Draft | null; cursor: { px: Px; snap: Snap | null } | null; entry: Entry | null; proj: Projector; sk: EvalSketch; lineEnd: (a: Snap, b: Snap, box: Entry | null) => LineEnd; ellipseNow: (d: Extract<Draft, { t: "ellipse" }>, at: V2 | null, box: Entry | null) => { rx: number; ry: number; angle: number }; circleR: (c: V2, at: V2, box: Entry | null) => number }) {
  const S = proj.S;
  const snap = cursor?.snap;
  const path = (pts: V2[]) => pts.map((p, i) => `${i ? "L" : "M"}${S(p).x.toFixed(1)},${S(p).y.toFixed(1)}`).join("");
  const out: JSX.Element[] = [];
  let readout = "";
  if (snap) {
    // a line's end may move off the pointer to line up with something, or to a typed size: guides and marker follow
    // it
    const line = draft?.t === "line" ? lineEnd(draft.start, snap, entry) : null;
    const mark = line ? line.end : snap;
    for (const [i, g] of mark.guides.entries()) out.push(<path key={`gd${i}`} className="sk-guide" d={path(g)} />);
    if (draft?.t === "line" && line) {
      out.push(<path key="pl" className="sk-draft" d={path([draft.start.p, line.end.p])} />);
      if (line.along?.rel === "perpendicular") out.push(<path key="sq" className="sk-guide square" d={squareMark(draft.start.p, line.end.p, proj)} />);
    } else if (draft?.t === "rect") {
      const a = draft.a.p;
      const c = rectTarget(a, snap.p, entry).corner;
      out.push(<path key="pr" className="sk-draft" d={path([a, [c[0], a[1]], c, [a[0], c[1]], a])} />);
    } else if (draft?.t === "crect") {
      const c = draft.c.p;
      const k = rectTarget(c, snap.p, entry, true).corner;
      const o: V2 = [2 * c[0] - k[0], 2 * c[1] - k[1]];
      out.push(<path key="pr" className="sk-draft" d={path([o, [k[0], o[1]], k, [o[0], k[1]], o])} />);
      out.push(<path key="pd" className="sk-draft dash" d={path([o, k])} />);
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
      const r = circleR(draft.c.p, snap.p, entry);
      out.push(<path key="pc" className="sk-draft" d={path(circlePoints(draft.c.p, r))} />);
    } else if (draft?.t === "ellipse") {
      const e = ellipseNow(draft, snap.p, entry);
      const pts = sampleEllipse({ c: draft.c.p, rx: e.rx, ry: e.ry, rot: e.angle }, 120);
      out.push(<path key="pe" className={`sk-draft ${draft.a || entryNum(entry, "h") !== undefined ? "" : "dash"}`} d={path([...pts, pts[0]])} />);
      const t = (e.angle * Math.PI) / 180;
      const ax: V2 = [Math.cos(t) * e.rx, Math.sin(t) * e.rx];
      out.push(<path key="pa" className="sk-draft dash" d={path([sub(draft.c.p, ax), add(draft.c.p, ax)])} />);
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
    const q = S(mark.p);
    out.push(<circle key="snap" className={`sk-snap ${mark.ref || mark.on || mark.mid ? "hit" : ""}`} cx={q.x} cy={q.y} r={mark.ref ? 6 : 3.5} />);
    // the box beside the pointer says what it snapped to while a shape with typed sizes is drawn
    const label = draft && isEntryKind(draft.t) ? "" : [snap.label, readout].filter(Boolean).join(" · ");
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
        if (c) out.push(<path key={`g${k}-${id}`} className="sk-ghost" d={curveLoops(sk, c, P).map((l) => path(l.map(mv))).join("")} />);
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

/**
 * The sketch's working area: what is drawn (and the origin), with a margin; a square round the origin while empty.
 */
export function planeFrame(sk: EvalSketch, P: Positions): { lo: V2; hi: V2 } {
  const pts: V2[] = sk.points.filter((p) => !HIDDEN_POINTS.has(p.id) && !p.external && P[p.id]).map((p) => P[p.id]);
  for (const c of sk.curves) {
    if (c.external) continue;
    if (c.kind === "text") {
      if (P[c.pts[0]]) pts.push(...textBox(textSpec(c), P[c.pts[0]]));
      continue;
    }
    // round curves reach out past their points
    const ctr = P[c.kind === "arc" ? c.pts[2] : c.pts[0]];
    const r = c.kind === "circle" ? (c.r ?? 0) : c.kind === "ellipse" ? Math.max(c.rx ?? 0, c.ry ?? 0) : c.kind === "arc" && ctr && P[c.pts[0]] ? dist(ctr, P[c.pts[0]]) : 0;
    if (ctr && r > 0) pts.push([ctr[0] - r, ctr[1] - r], [ctr[0] + r, ctr[1] + r]);
  }
  if (pts.length < 2) return { lo: [-50, -50], hi: [50, 50] };
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 20);
  const m = Math.max(5, size * 0.12);
  return { lo: [Math.min(...xs) - m, Math.min(...ys) - m], hi: [Math.max(...xs) + m, Math.max(...ys) + m] };
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * The grid on the sketch plane, and a faint frame round the working area so it is clear where the drawing goes.
 * Grid lines come in sizes (1, 5, 10, 50 mm, …); each size fades in as its lines spread from 6 to 30 px apart and
 * out again far apart, and a line on several sizes is that much brighter, so zooming never makes lines pop. Away from
 * the frame the grid fades.
 */
function SketchGrid({ proj, w, h, frame }: { proj: Projector; w: number; h: number; frame: { lo: V2; hi: V2 } }) {
  // visible part of the plane: unproject the corners
  const corners = [proj.toSketch(0, 0), proj.toSketch(w, 0), proj.toSketch(w, h), proj.toSketch(0, h)].filter(Boolean) as V2[];
  if (corners.length < 4) return null;
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const [xa, xb, ya, yb] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const c0: V2 = [(xa + xb) / 2, (ya + yb) / 2];
  const pxPerMm = proj.scale(c0);
  const weight = (spacing: number) => smooth(6, 30, spacing) * (1 - smooth(400, 4000, spacing));
  // sizes go 1, 5, 10, 50, 100, …: the finest worth drawing (6 px apart or more, and no more than a few hundred lines
  // along the view), and the two above it
  const size = (j: number) => 10 ** Math.floor(j / 2) * (j % 2 ? 5 : 1);
  let j0 = 2 * Math.floor(Math.log10(6 / pxPerMm)) - 1;
  const span = Math.max(xb - xa, yb - ya);
  while (size(j0) * pxPerMm < 6 || span / size(j0) > 400) j0++;
  const step = size(j0);
  const wt = [0, 1, 2].map((j) => weight(size(j0 + j) * pxPerMm));
  const on = (i: number, j: number) => {
    const q = (i * step) / size(j0 + j);
    return Math.abs(q - Math.round(q)) < 1e-6;
  };
  const alpha = (i: number) => Math.min(0.22, 0.085 * (wt[0] + (on(i, 1) ? wt[1] : 0) + (on(i, 2) ? wt[2] : 0)));
  const S = proj.S;
  const lines: JSX.Element[] = [];
  for (let i = Math.floor(xa / step); i * step <= xb; i++) {
    const a = alpha(i);
    if (a < 0.012 && i !== 0) continue;
    const p = S([i * step, ya]);
    const q = S([i * step, yb]);
    lines.push(<line key={`x${i}`} className={i === 0 ? "axis-y" : ""} strokeOpacity={i === 0 ? undefined : a} x1={p.x} y1={p.y} x2={q.x} y2={q.y} />);
  }
  for (let i = Math.floor(ya / step); i * step <= yb; i++) {
    const a = alpha(i);
    if (a < 0.012 && i !== 0) continue;
    const p = S([xa, i * step]);
    const q = S([xb, i * step]);
    lines.push(<line key={`y${i}`} className={i === 0 ? "axis-x" : ""} strokeOpacity={i === 0 ? undefined : a} x1={p.x} y1={p.y} x2={q.x} y2={q.y} />);
  }
  // the frame on screen, and the grid faded away from it
  const fc = [frame.lo, [frame.hi[0], frame.lo[1]] as V2, frame.hi, [frame.lo[0], frame.hi[1]] as V2].map(S);
  const mid = { x: fc.reduce((t, p) => t + p.x, 0) / 4, y: fc.reduce((t, p) => t + p.y, 0) / 4 };
  const reach = Math.max(220, ...fc.map((p) => Math.hypot(p.x - mid.x, p.y - mid.y))) * 1.5;
  const bracket = (c: Px, a: Px, b: Px) => {
    const leg = (to: Px) => {
      const l = Math.hypot(to.x - c.x, to.y - c.y) || 1;
      const k2 = Math.min(16, l * 0.25) / l;
      return `${c.x + (to.x - c.x) * k2},${c.y + (to.y - c.y) * k2}`;
    };
    return `M${leg(a)} L${c.x},${c.y} L${leg(b)}`;
  };
  return (
    <g>
      <defs>
        <radialGradient id="sk-grid-fade" cx={mid.x} cy={mid.y} r={reach} gradientUnits="userSpaceOnUse">
          <stop offset="0.5" stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.2" />
        </radialGradient>
        <mask id="sk-grid-mask" maskUnits="userSpaceOnUse" x={0} y={0} width={w} height={h}>
          <rect x={0} y={0} width={w} height={h} fill="url(#sk-grid-fade)" />
        </mask>
      </defs>
      <g className="sk-grid" mask="url(#sk-grid-mask)">
        {lines}
      </g>
      <g className="sk-frame">
        <path d={`M${fc.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" L")} Z`} />
        {fc.map((c, i) => (
          <path key={i} className="corner" d={bracket(c, fc[(i + 1) % 4], fc[(i + 3) % 4])} />
        ))}
      </g>
    </g>
  );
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
  } else if (c.kind === "text") pts.push(...textBox(textSpec(c), P[c.pts[0]]));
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

/** The closed faces as they stand while dragging: the regions, then the faces in their holes (as facesOf). */
function liveFaces(sk: EvalSketch, P: Positions, live: LiveSolve | null): { faces: Fill[]; regions: number } {
  if (!live) return { faces: facesOf(sk.profile), regions: sk.profile.fills.length };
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
      texts: solid.filter((c) => c.kind === "text" && P[c.pts[0]]).map((c) => ({ id: c.id, loops: textSegs(textSpec(c), P[c.pts[0]]) })),
    },
  );
  return { faces: facesOf(pr), regions: pr.fills.length };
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

/** Is a pixel inside a closed outline of pixels? */
function insidePx(p: Px, poly: Px[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

/** Text being typed: its letters as they will go down, or a caret where they start. */
function TextDraft({ d, proj }: { d: Extract<Draft, { t: "text" }>; proj: Projector }) {
  const S = proj.S;
  const path = (pts: V2[]) => pts.map((p, i) => `${i ? "L" : "M"}${S(p).x.toFixed(1)},${S(p).y.toFixed(1)}`).join("");
  const spec = { text: d.words, size: d.size, font: d.font, align: d.align, angle: d.angle };
  const has = !!d.words.trim();
  const box = textBox(has ? spec : { ...spec, text: "M" }, d.at.p);
  // the caret: at the end the letters grow from
  const end = d.align === "right" ? [box[1], box[2]] : d.align === "left" || !has ? [box[0], box[3]] : [box[1], box[2]];
  return (
    <g className="sk-text-draft">
      {has && <path className="sk-draft text" d={textOutlines(spec, d.at.p).map(path).join("")} />}
      <path className="sk-text-caret" d={path(end)} />
      <circle className="sk-text-at" cx={S(d.at.p).x} cy={S(d.at.p).y} r={3} />
    </g>
  );
}

/** The card under text being typed: its words, its height and its font; Enter puts it down, Escape drops it. */
function TextEntry({ d, proj, layer, onChange, onDone, onCancel }: { d: Extract<Draft, { t: "text" }>; proj: Projector; layer?: DOMRect; onChange: (o: Partial<Extract<Draft, { t: "text" }>>) => void; onDone: () => void; onCancel: () => void }) {
  const [sizeText, setSizeText] = useState(fmt(d.size));
  const box = textBox({ text: d.words.trim() ? d.words : "M", size: d.size, font: d.font, align: d.align, angle: d.angle }, d.at.p).map(proj.S);
  const below = Math.max(...box.map((q) => q.y));
  const mid = proj.S(d.at.p).x;
  const pos = clearOfPanels(layer, mid - TEXT_CARD_W / 2, below + 12, TEXT_CARD_W, 74);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      onDone();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };
  const setSize = (t: string) => {
    setSizeText(t);
    const v = Number(t);
    if (Number.isFinite(v) && v >= MIN_TEXT_SIZE) onChange({ size: v });
  };
  return (
    <div className="sk-ui sk-text-entry" style={{ ...pos, width: TEXT_CARD_W }}>
      <input className="words" autoFocus value={d.words} placeholder="Type the words" aria-label="Text" spellCheck={false} onChange={(e) => onChange({ words: e.target.value })} onKeyDown={keys} />
      <div className="row">
        <label title="The height of capital letters">
          Height
          <input className="size" value={sizeText} inputMode="decimal" aria-label="Letter height" onChange={(e) => setSize(e.target.value)} onKeyDown={keys} />
          mm
        </label>
        <div className="seg" role="group" aria-label="Font">
          {(["sans", "mono"] as const).map((f) => (
            <button key={f} className={d.font === f ? "on" : ""} aria-pressed={d.font === f} onClick={() => onChange({ font: f })}>
              {f === "sans" ? "Sans" : "Mono"}
            </button>
          ))}
        </div>
        <button className="done" disabled={!d.words.trim()} onClick={onDone} title="Enter">
          {d.editing ? "Change" : "Add"}
        </button>
      </div>
    </div>
  );
}
const TEXT_CARD_W = 268;

export type { SkConstraint };
export { consId, radiusOf };
