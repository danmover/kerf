// Sketch editor chrome: the header with the sketch's state, the selection panel with relations and dimensions to add,
// the panel that turns a sketch into a solid, and the plane picker for new sketches. The sketch tools themselves are
// on the bar over the view (toolbar/ToolBar.tsx), in its Sketch mode.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SceneController } from "../viewport/scene";
import { useDesign } from "../../core/engine";
import { commitSource } from "../../app/project";
import { select } from "../../app/view";
import { toast } from "../../app/ui";
import { addFeature, addStatements, deleteSelection, entitiesOf, extrudeExpr, regionRef, setCurveOption, setTextOptions, suggestionsFor, toggleConstruction, fmt, type FeatureSpec } from "../../sketch/edits";
import { MIN_TEXT_SIZE, TEXT_ALIGNS, TEXT_FONTS, quoteText } from "../../sketch/text";
import { MAX_PATTERN, sketchStatusText } from "../../sketch/evaluate";
import { copyable } from "../../sketch/modify";
import type { EvalSketch, SkConstraint, SkCurve } from "../../sketch/types";
import { useChatDraft } from "../chatDraft";
import { Icon } from "../icons";
import { Segmented } from "../common";
import { editSketch, exitSketch, createSketch, makePattern, setSelection, setTool, useSketch, type PatternUi, type SketchTool } from "./session";
import { SketchOverlay, faceSketch } from "./SketchOverlay";
import { T } from "./glyphs";
import { GLYPH, describeRelation } from "./dims";
import "./sketch.css";

/** Everything sketch-related in the viewport. Mounted by the viewport once its scene exists. */
export function SketchLayer({ ctl }: { ctl: SceneController }) {
  const active = useSketch((s) => s.active);
  const picking = useSketch((s) => s.picking);
  const model = useDesign((d) => d.model);
  const sk = active ? (model?.sketches.find((x) => x.name === active) ?? null) : null;
  useEffect(() => {
    if (active || picking) select([]);
  }, [active, picking]);
  return (
    <>
      {active && <SketchOverlay ctl={ctl} />}
      {picking && <PlanePicker ctl={ctl} />}
      <AnimatePresence>
        {sk && <SketchHeader key="hdr" sk={sk} ctl={ctl} />}
        {sk && <SidePanel key="side" sk={sk} />}
        {sk && <HintBar key="hint" />}
      </AnimatePresence>
    </>
  );
}

// ---------------- header ----------------

function SketchHeader({ sk, ctl }: { sk: EvalSketch; ctl: SceneController }) {
  // over-defined: the one that broke it first, then the ones it fights
  const clashes = [...sk.constraints.filter((c) => c.status === "conflict"), ...sk.constraints.filter((c) => c.status === "involved")];
  const empty = !sk.curves.some((c) => !c.external) && !sk.points.some((p) => !p.implicit);
  const state = empty ? "free" : !sk.solved ? "conflict" : sk.dof === 0 ? "defined" : "free";
  const usedBy = sk.usedBy;
  const regions = sk.profile.regions.length;
  const short = empty ? "empty" : sk.tooBig ? "too big to solve" : !sk.solved ? "conflict" : sk.dof === 0 ? "fully defined" : `${sk.dof} free`;
  const shape = empty ? "pick a tool on the bar" : sk.profile.error ? "profile problem" : regions ? `${regions > 1 ? `${regions} regions · ` : ""}${fmt(Math.round(sk.profile.area * 10) / 10)} mm²` : "open outline";
  return (
    <motion.div className="sk-ui sk-header vp-float" style={{ x: "-50%" }} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }}>
      <div className="row sk-header-row">
        <span className="sk-badge">
          <T.Sketch size={13} /> sketch
        </span>
        <b className="mono">{sk.name}</b>
        <span className="mono muted">{sk.planeText}</span>
        <span className={`sk-state st-${state}`} data-tip={`${sketchStatusText(sk)}${state === "free" ? ". Blue points can still move: drag them, or add dimensions and relations." : ""}`}>
          <span className="dot" />
          {short} · {shape}
        </span>
        {usedBy.length > 0 && (
          <span className="sk-usedby mono" data-tip={`Edits rebuild ${usedBy.join(", ")} live`}>
            → {usedBy.join(", ")}
          </span>
        )}
        <div className="grow" />
        {/* extruding and finishing are on the bar above (toolbar/ToolBar.tsx) */}
        <button className="icon-btn sm" onClick={() => faceSketch(ctl, sk)} data-tip="Look straight at the sketch (N)" aria-label="Look at the sketch">
          <T.Normal size={14} />
        </button>
      </div>
      {sk.message && (clashes.length ? <ClashList sk={sk} clashes={clashes} /> : <div className="sk-problem">{sk.message}</div>)}
      {!sk.message && sk.profile.error && <div className="sk-problem warn">{sk.profile.error.message}</div>}
      {!sk.message && !sk.profile.error && sk.profile.open && <div className="sk-problem note">{sk.profile.open.message}</div>}
    </motion.div>
  );
}

/** Constraints that can't all hold: each says what it holds, lights its geometry when pointed at, and can go. */
function ClashList({ sk, clashes }: { sk: EvalSketch; clashes: SkConstraint[] }) {
  const remove = (c: SkConstraint) => {
    useSketch.setState({ hoverCon: null });
    editSketch((src, cur) => deleteSelection(src, cur, [`#${c.index}`]), `removed ${c.kind} ${c.args.join(", ")}`);
  };
  return (
    <div className="sk-problem sk-clashes">
      <span>These can't all hold together. Remove one, or change a size:</span>
      <ul>
        {clashes.map((c) => (
          <li key={c.index} className={`st-${c.status}`} onPointerEnter={() => useSketch.setState({ hoverCon: c.index })} onPointerLeave={() => useSketch.setState({ hoverCon: null })}>
            <span className="g">{GLYPH[c.kind] ?? (c.dimension ? "↔" : "•")}</span>
            <span className="t">{describeRelation(c)}</span>
            {c.status === "conflict" && <span className="tag">clashes</span>}
            <button className="icon-btn sm" onClick={() => remove(c)} data-tip="Remove it (Ctrl+Z brings it back)" aria-label={`Remove: ${describeRelation(c)}`}>
              ×
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------- tools ----------------

const TOOLS: { id: SketchTool; label: string; key: string; icon: ReactNode; help: string }[] = [
  { id: "select", label: "Select", key: "V", icon: <T.Pointer />, help: "Click or box-select geometry. Drag points and curves; the constraints keep holding." },
  { id: "line", label: "Line", key: "L", icon: <T.Line />, help: "Click points to draw connected lines. While drawing, type a length, Tab, then an angle; what you type holds and the pointer gives the rest. Pass over a line first to draw along it or square to it. Double-click or Esc to stop." },
  { id: "rect", label: "Rectangle", key: "R", icon: <T.Rect />, help: "Click two corners. While drawing, type the width, Tab, then the height (or 40,25), and press Enter. Press R again for a centre or 3-point rectangle." },
  { id: "crect", label: "Centre rectangle", key: "R", icon: <T.RectCenter />, help: "Click the centre, then a corner. While drawing, type the width, Tab, then the height, and press Enter. Centre it on the origin to keep it centred." },
  { id: "rect3", label: "3-point rectangle", key: "R", icon: <T.Rect3 />, help: "Click two corners along one side (at any angle), then a point for the width." },
  { id: "circle", label: "Circle", key: "C", icon: <T.Circle />, help: "Click the centre, then the radius. While drawing, type a diameter and press Enter. Press C again for an ellipse." },
  { id: "ellipse", label: "Ellipse", key: "C", icon: <T.Ellipse />, help: "Click the centre, then the end of one axis (its length and turn), then a point for the other axis. While drawing, type the width, Tab, then the height, and press Enter. Its sizes are in the panel when it is selected." },
  { id: "arc", label: "Arc", key: "A", icon: <T.Arc />, help: "Click the start, the end, then a point the arc passes through. Starting on a line end makes it tangent." },
  { id: "spline", label: "Spline", key: "S", icon: <T.Spline />, help: "Click the points the curve passes through; it bends smoothly through each one. Enter or double-click to finish, click the first point to close it round, Backspace to take the last point back. Drag the points afterwards to reshape it." },
  { id: "slot", label: "Slot", key: "O", icon: <T.Slot />, help: "Click the two centres, then the width." },
  { id: "polygon", label: "Polygon", key: "H", icon: <T.Polygon />, help: "Click the centre, then a corner. Type the number of sides (3 to 32) first; 6 makes a hexagon. The sides stay equal and the corners on a construction circle, so dimension the circle for the size across the corners." },
  { id: "point", label: "Point", key: "P", icon: <T.Point />, help: "Click to place a reference point." },
  { id: "text", label: "Text", key: "X", icon: <T.Text />, help: "Click where the words go and type them; Enter puts them down. The point you clicked is the middle of the line of capitals. Click a text already there to change its words. Letters are closed outlines: click inside one (with Select) and pull the arrow to raise them, or push it to cut them in." },
  { id: "dimension", label: "Dimension", key: "D", icon: <T.Dim />, help: "Click one item to size it, or two to measure between them. Type the value, or a formula like w / 2." },
  { id: "trim", label: "Trim", key: "T", icon: <T.Trim />, help: "Click the piece of a curve to cut away, back to where other curves cross it. A curve nothing crosses is deleted. Press T again (or E) to extend instead." },
  { id: "extend", label: "Extend", key: "E", icon: <T.Extend />, help: "Click near a loose end of a line or arc to run it on to the next curve it meets." },
  { id: "fillet", label: "Fillet", key: "B", icon: <T.Fillet />, help: "Click a corner where two lines meet to round it. Drag from the corner to size it, or type the radius first; corners clicked in a row share one radius. Click a rounded corner to change its radius. Press B again to cut corners instead." },
  { id: "chamfer", label: "Chamfer", key: "B", icon: <T.Chamfer />, help: "Click a corner where two lines meet to cut it off, the same distance back along each line. Drag from the corner to size it, or type the distance first. Press B again to round corners instead." },
  { id: "offset", label: "Offset", key: "F", icon: <T.Offset />, help: "Click a curve: the chain it is part of is offset. Move to the side the copy goes and click, or type the distance and press Enter. The copy stays that far away as the original changes." },
  { id: "mirror", label: "Mirror", key: "M", icon: <T.Mirror />, help: "Select what to mirror (click, or box-select first), then click the line to mirror across, or the x or y axis. The copy stays mirrored as the original changes." },
  { id: "pattern", label: "Pattern", key: "K", icon: <T.Pattern />, help: "Select what to repeat, set a row or a ring in the panel, and press Make pattern. The copies follow the original." },
  { id: "project", label: "Project", key: "J", icon: <T.Project />, help: "Click a face of a part to bring its edges into this sketch, fixed where they are, to draw and dimension from." },
];

function HintBar() {
  const tool = useSketch((s) => s.tool);
  const hint = useSketch((s) => s.hint);
  const help = hint || TOOLS.find((t) => t.id === tool)?.help || "";
  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => useSketch.setState({ hint: "" }), 6000);
    return () => clearTimeout(t);
  }, [hint]);
  return (
    <motion.div className={`sk-ui sk-hint ${hint ? "flash" : ""}`} style={{ x: "-50%" }} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}>
      <AnimatePresence mode="wait">
        <motion.span key={help} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          {help}
        </motion.span>
      </AnimatePresence>
    </motion.div>
  );
}

// ---------------- selection / feature panel ----------------

function SidePanel({ sk }: { sk: EvalSketch }) {
  const feature = useSketch((s) => s.feature);
  const selection = useSketch((s) => s.selection);
  const tool = useSketch((s) => s.tool);
  if (feature) return <FeaturePanel sk={sk} />;
  if (tool === "pattern") return <PatternPanel sk={sk} selection={selection} />;
  if (selection.length) return <SelectionPanel sk={sk} selection={selection} />;
  return null;
}

function PatternPanel({ sk, selection }: { sk: EvalSketch; selection: string[] }) {
  const p = useSketch((s) => s.pattern);
  const set = (q: Partial<PatternUi>) => useSketch.setState({ pattern: { ...p, ...q } });
  const ids = copyable(sk, selection);
  const n = (v: string, min: number) => Math.max(min, Math.min(MAX_PATTERN, Math.round(Number(v) || min)));
  const x = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const num = (label: string, value: number, onChange: (v: string) => void, tip: string, w = 52) => (
    <label className="row" style={{ gap: 4 }} data-tip={tip}>
      <span className="muted">{label}</span>
      <input className="input mono" style={{ width: w }} defaultValue={fmt(value)} key={`${label}${value}`} onBlur={(e) => onChange(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} aria-label={label} />
    </label>
  );
  return (
    <motion.div className="sk-ui sk-side vp-float" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }}>
      <div className="row" style={{ marginBottom: 6 }}>
        <b className="grow">Pattern</b>
        <button className="icon-btn sm" onClick={() => setTool("select")} aria-label="Close pattern">
          <Icon.X size={14} />
        </button>
      </div>
      <div className="mono muted sk-desc">{ids.length ? `${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ` and ${ids.length - 6} more` : ""}` : "Select what to repeat: click it, or drag a box round it"}</div>
      <Segmented
        id="sk-pattern-mode"
        value={p.mode}
        onChange={(mode) => set({ mode })}
        options={[
          { value: "row", label: "Row" },
          { value: "ring", label: "Ring" },
        ]}
      />
      <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        {num("Count", p.count, (v) => set({ count: n(v, 2) }), "How many in all, counting the original", 44)}
        {p.mode === "row" ? (
          <>
            {num("Step x", p.step[0], (v) => set({ step: [x(v), p.step[1]] }), "How far each copy moves across, in mm")}
            {num("y", p.step[1], (v) => set({ step: [p.step[0], x(v)] }), "How far each copy moves up, in mm")}
          </>
        ) : (
          <>
            {num("Angle", p.angle, (v) => set({ angle: Math.max(-360, Math.min(360, x(v) || 360)) }), "How far round the copies spread; 360 spaces them evenly all the way round", 48)}
            <button className={`btn sm ${p.pickCentre ? "active" : ""}`} onClick={() => set({ pickCentre: !p.pickCentre })} data-tip="Then click a point, or a circle or arc for its centre">
              Centre <span className="mono muted">{p.around}</span>
            </button>
          </>
        )}
      </div>
      {p.mode === "row" && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
          <label className="sk-check" data-tip="A second direction, for a grid">
            <input type="checkbox" checked={p.grid} onChange={(e) => set({ grid: e.target.checked })} /> grid
          </label>
          {p.grid && (
            <>
              {num("Rows", p.count2, (v) => set({ count2: n(v, 1) }), "How many rows", 40)}
              {num("Step x", p.step2[0], (v) => set({ step2: [x(v), p.step2[1]] }), "How far each row moves across, in mm")}
              {num("y", p.step2[1], (v) => set({ step2: [p.step2[0], x(v)] }), "How far each row moves up, in mm")}
            </>
          )}
        </div>
      )}
      <div className="row sk-actions" style={{ marginTop: 10 }}>
        <button className="btn sm primary" onClick={() => makePattern()} disabled={!ids.length} data-tip="Or press Enter">
          <T.Pattern size={13} /> Make pattern
        </button>
      </div>
    </motion.div>
  );
}

function describe(sk: EvalSketch, id: string): string {
  if (id.startsWith("#")) {
    const c = sk.constraints.find((q) => `#${q.index}` === id);
    return c ? `${c.kind} ${c.args.join(", ")}${c.valueText ? ` = ${c.valueText}` : ""}` : id;
  }
  const c = sk.curves.find((q) => q.id === id);
  const P = (pid: string) => sk.points.find((p) => p.id === pid)!;
  if (c?.kind === "line") {
    const a = P(c.pts[0]);
    const b = P(c.pts[1]);
    return `line · ${fmt(Math.hypot(b.x - a.x, b.y - a.y))} mm`;
  }
  if (c?.kind === "circle") return `circle · ⌀${fmt(2 * c.r!)}`;
  if (c?.kind === "ellipse") return `ellipse · ${fmt(2 * (c.rx ?? 0))} × ${fmt(2 * (c.ry ?? 0))}${c.angle ? ` · turned ${fmt(c.angle)}°` : ""}`;
  if (c?.kind === "spline") return `spline · through ${c.pts.length} points${c.closed ? ", closed" : ""}`;
  if (c?.kind === "text") return `text · “${(c.text ?? "").length > 24 ? `${c.text!.slice(0, 23)}…` : c.text}” · ${fmt(c.size ?? 5)} mm${c.angle ? ` · turned ${fmt(c.angle)}°` : ""}`;
  if (c?.kind === "arc") {
    const a = P(c.pts[0]);
    const m = P(c.pts[2]);
    return `arc · R${fmt(Math.hypot(a.x - m.x, a.y - m.y))}`;
  }
  const p = sk.points.find((q) => q.id === id);
  return p ? `point · (${fmt(p.x)}, ${fmt(p.y)})` : id;
}

const STATUS_WORD: Record<string, string> = { free: "can still move", defined: "fully defined", fixed: "fixed", conflict: "in conflict" };

function SelectionPanel({ sk, selection }: { sk: EvalSketch; selection: string[] }) {
  const setDraft = useChatDraft((s) => s.set);
  const sugs = useMemo(() => suggestionsFor(sk, selection), [sk, selection]);
  const ents = entitiesOf(sk, selection);
  const cons = selection.filter((id) => id.startsWith("#"));
  const relations = sugs.filter((s) => !s.dimension);
  const dims = sugs.filter((s) => s.dimension && s.kind !== "fillet" && s.kind !== "chamfer");
  const corners = sugs.filter((s) => s.kind === "fillet" || s.kind === "chamfer");
  const add = (stmt: string, dimension: boolean) => {
    const before = sk.constraints.length;
    const next = editSketch((src, cur) => addStatements(src, cur, { constraints: [stmt] }), `added ${stmt}`);
    if (dimension && next) {
      const c = next.constraints.filter((q) => q.index >= before).pop();
      if (c) useSketch.setState({ editDim: c.index, selection: [`#${c.index}`] });
    }
  };
  const curves = ents.filter((e) => e.c);
  const status = ents.length === 1 ? (ents[0].c?.status ?? ents[0].p?.status) : undefined;
  return (
    <motion.div className="sk-ui sk-side vp-float" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }}>
      <div className="row" style={{ marginBottom: 6 }}>
        <b className="mono grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {selection.length === 1 ? selection[0].replace(/^#\d+$/, "constraint") : `${selection.length} selected`}
        </b>
        <button className="icon-btn sm" onClick={() => setSelection([])} aria-label="Clear selection">
          <Icon.X size={14} />
        </button>
      </div>
      <div className="mono muted sk-desc">
        {selection.slice(0, 4).map((id) => (
          <div key={id}>{describe(sk, id)}</div>
        ))}
        {status && <div className={`sk-st st-${status}`}>{STATUS_WORD[status]}</div>}
      </div>
      {curves.length === 1 && (curves[0].c!.kind === "ellipse" || curves[0].c!.kind === "spline") && !curves[0].c!.derived && <CurveShape c={curves[0].c!} />}
      {curves.length === 1 && curves[0].c!.kind === "text" && !curves[0].c!.derived && !curves[0].c!.external && <TextShape c={curves[0].c!} />}
      {relations.length > 0 && (
        <Group title="Relations">
          {relations.map((s) => (
            <button key={s.stmt} className="btn sm" onClick={() => add(s.stmt, false)} data-tip={s.stmt}>
              {s.label}
              {s.key && <span className="kbd">{s.key.toUpperCase()}</span>}
            </button>
          ))}
        </Group>
      )}
      {dims.length > 0 && (
        <Group title="Dimensions">
          {dims.map((s) => (
            <button key={s.stmt} className="btn sm" onClick={() => add(s.stmt, true)} data-tip={s.stmt}>
              {s.label} <span className="mono muted">{s.stmt.split("= ")[1]}</span>
            </button>
          ))}
        </Group>
      )}
      {corners.length > 0 && (
        <Group title="Corner">
          {corners.map((s) => (
            <button key={s.stmt} className="btn sm" onClick={() => add(s.stmt, true)} data-tip={`${s.stmt} — dimensions keep measuring to the sharp corner`}>
              {s.label} <span className="mono muted">{s.stmt.split("= ")[1]}</span>
            </button>
          ))}
        </Group>
      )}
      {curves.length > 0 && (
        <Group title="Copy">
          <button className="btn sm" onClick={() => setTool("mirror")} data-tip="Then click the line to mirror across, or the x or y axis (M)">
            <T.Mirror size={13} /> Mirror
          </button>
          <button className="btn sm" onClick={() => setTool("pattern")} data-tip="Repeat in a row, a grid or a ring (K)">
            <T.Pattern size={13} /> Pattern
          </button>
          {curves.every((c) => c.c!.kind !== "spline" && c.c!.kind !== "ellipse") && (
            <button className="btn sm" onClick={() => setTool("offset")} data-tip="Then click one of them and move to the side the copy goes (F)">
              <T.Offset size={13} /> Offset
            </button>
          )}
        </Group>
      )}
      <div className="row sk-actions">
        {curves.length > 0 && (
          <button className="btn sm" onClick={() => editSketch((src, cur) => toggleConstruction(src, cur, curves.map((c) => c.id)), "toggled construction")} data-tip="Construction geometry guides the sketch but is not part of the profile (G)">
            <T.Construction size={13} /> {curves.every((c) => c.c!.construction) ? "Make solid" : "Construction"}
          </button>
        )}
        <button
          className="btn sm"
          onClick={() => {
            setSelection([]);
            editSketch((src, cur) => deleteSelection(src, cur, selection), `deleted ${selection.length > 1 ? `${selection.length} items` : describe(sk, selection[0])}`);
          }}
          data-tip="Delete (⌫). Lines that started at deleted geometry keep their position."
        >
          <Icon.Trash size={13} /> Delete
        </button>
        <button className="btn sm" onClick={() => setDraft(`In sketch ${sk.name}, about ${selection.map((id) => (id.startsWith("#") ? describe(sk, id) : id)).join(", ")}: `)} data-tip="Ask Claude about the selection">
          <Icon.Sparkle size={13} /> Ask
        </button>
      </div>
      {cons.length === 0 && relations.length === 0 && dims.length === 0 && <div className="muted" style={{ fontSize: 12 }}>Select a second item to relate it to this one.</div>}
    </motion.div>
  );
}

/** An ellipse's radii and turn, or whether a spline closes round, written straight into its statement. */
function CurveShape({ c }: { c: SkCurve }) {
  const set = (name: "rx" | "ry" | "angle" | "closed", text: string, what: string) =>
    editSketch((src, cur) => {
      const cc = cur.curves.find((q) => q.id === c.id);
      return cc ? setCurveOption(src, cc, name, text) : src;
    }, what);
  if (c.kind === "spline")
    return (
      <Group title="Shape">
        <label className="sk-check" data-tip="Run the curve on from its last point back round to its first, so it makes a loop on its own">
          <input type="checkbox" checked={!!c.closed} onChange={(e) => set("closed", e.target.checked ? "true" : "false", `${e.target.checked ? "closed" : "opened"} spline ${c.id}`)} /> closed round
        </label>
      </Group>
    );
  const field = (k: "rx" | "ry" | "angle", label: string, value: number, tip: string) => {
    const literal = c.optLiteral?.[k] !== false;
    const commit = (text: string) => {
      const v = Number(text);
      if (!Number.isFinite(v) || Math.abs(v - value) < 1e-9 || (k !== "angle" && !(v > 0))) return;
      set(k, fmt(v), `ellipse ${c.id} ${k} = ${fmt(v)}`);
    };
    return (
      <label className="row" style={{ gap: 4 }} data-tip={literal ? tip : `${tip}; it is written as a formula, so change it in the code`}>
        <span className="muted">{label}</span>
        <input className="input mono" style={{ width: 52 }} disabled={!literal} defaultValue={fmt(value)} key={`${k}${value}`} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} aria-label={`${c.id} ${k}`} />
      </label>
    );
  };
  return (
    <Group title="Size">
      {field("rx", "rx", c.rx ?? 0, "Radius along its first axis, in mm")}
      {field("ry", "ry", c.ry ?? 0, "Radius along its second axis, in mm")}
      {field("angle", "turn °", c.angle ?? 0, "How far the first axis turns from the sketch's x axis, counter-clockwise")}
    </Group>
  );
}

/**
 * A text's words, letter height, turn, font and which end stands at its point, written straight into its statement.
 */
function TextShape({ c }: { c: SkCurve }) {
  const set = (o: Parameters<typeof setTextOptions>[2], what: string) =>
    editSketch((src, cur) => {
      const cc = cur.curves.find((q) => q.id === c.id);
      return cc ? setTextOptions(src, cc, o) : src;
    }, `text ${c.id}: ${what}`);
  const num = (k: "size" | "angle", label: string, value: number, tip: string, ok: (v: number) => boolean) => {
    const literal = c.optLiteral?.[k] !== false;
    const commit = (text: string) => {
      const v = Number(text);
      if (!Number.isFinite(v) || Math.abs(v - value) < 1e-9 || !ok(v)) return;
      set({ [k]: fmt(v) }, `${k} ${fmt(v)}`);
    };
    return (
      <label className="row" style={{ gap: 4 }} data-tip={literal ? tip : `${tip}; it is written as a formula, so change it in the code`}>
        <span className="muted">{label}</span>
        <input className="input mono" style={{ width: 52 }} disabled={!literal} defaultValue={fmt(value)} key={`${k}${value}`} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} aria-label={`${c.id} ${k}`} />
      </label>
    );
  };
  const words = c.text ?? "";
  const literalWords = c.optLiteral?.text !== false;
  return (
    <Group title="Text">
      <input
        className="input sk-text-words"
        defaultValue={words}
        key={words}
        aria-label={`${c.id} words`}
        disabled={!literalWords}
        data-tip={literalWords ? "What it says" : "Its words are worked out by a formula, so change them in the code"}
        onBlur={(e) => e.target.value.trim() && e.target.value !== words && set({ text: quoteText(e.target.value) }, "new words")}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {num("size", "height", c.size ?? 5, "The height of its capital letters, in mm", (v) => v >= MIN_TEXT_SIZE)}
      {num("angle", "turn °", c.angle ?? 0, "How far the line of letters turns from the sketch's x axis, counter-clockwise", () => true)}
      <Segmented
        id={`font-${c.id}`}
        value={c.font ?? "sans"}
        options={TEXT_FONTS.map((f) => ({ value: f, label: f === "sans" ? "Sans" : "Mono", title: f === "sans" ? "IBM Plex Sans, semibold" : "IBM Plex Mono: every letter the same width" }))}
        onChange={(f) => f !== (c.font ?? "sans") && set({ font: `"${f}"` }, `font ${f}`)}
      />
      <Segmented
        id={`align-${c.id}`}
        value={c.align ?? "center"}
        options={TEXT_ALIGNS.map((a) => ({ value: a, label: a === "left" ? "Start" : a === "center" ? "Middle" : "End", title: `Its point is at the ${a === "center" ? "middle" : a === "left" ? "start" : "end"} of the line` }))}
        onChange={(a) => a !== (c.align ?? "center") && set({ align: `"${a}"` }, a === "center" ? "middle on its point" : `${a === "left" ? "start" : "end"} on its point`)}
      />
    </Group>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="sk-group">
      <div className="field-label">{title}</div>
      <div className="sk-chips">{children}</div>
    </div>
  );
}

function FeaturePanel({ sk }: { sk: EvalSketch }) {
  const model = useDesign((d) => d.model);
  const parts = useMemo(() => [...new Set(model?.parts.filter((p) => p.kind === "part").map((p) => p.name) ?? [])], [model]);
  const lines = sk.curves.filter((c) => c.kind === "line").sort((a, b) => Number(b.construction) - Number(a.construction));
  const [kind, setKind] = useState<"extrude" | "revolve">("extrude");
  const [op, setOp] = useState<"new" | "add" | "cut">(sk.usedBy.length ? "add" : "new");
  const [part, setPart] = useState(sk.usedBy[0] ?? parts[0] ?? "");
  const [depth, setDepth] = useState("10");
  const [dir, setDir] = useState<"normal" | "reverse" | "both">("normal");
  const [end, setEnd] = useState<"depth" | "next" | "through">("depth");
  const through = end === "through";
  const next = end === "next";
  const [taper, setTaper] = useState("0");
  const [thin, setThin] = useState(false);
  const [wall, setWall] = useState("2");
  const [side, setSide] = useState<"inside" | "outside" | "center">("inside");
  const [asParam, setAsParam] = useState(true);
  const [axis, setAxis] = useState(lines.find((l) => l.construction)?.id ?? "y_axis");
  const [angle, setAngle] = useState("360");
  // regions picked in the sketch (click one, Shift for more): only those; none picked, the whole sketch
  const region = useSketch((s) => s.region);
  const depthRef = useRef<HTMLInputElement>(null);
  useEffect(() => depthRef.current?.focus(), []);
  useEffect(() => {
    if (op === "cut") setEnd("through");
    else if (op === "new") setEnd((e) => (e === "next" ? "depth" : e));
  }, [op]);
  useEffect(() => {
    if (next) setDir((v) => (v === "both" ? "normal" : v));
  }, [next]);
  const d = Number(depth);
  const a = Number(angle);
  const tp = Number(taper);
  const w = Number(wall);
  const extrude = kind === "extrude";
  const bad = !sk.profile.regions.length
    ? sk.profile.error?.message ?? "The sketch has no closed profile yet."
    : op !== "new" && !part
      ? "Pick a part."
      : extrude && end === "depth" && !(d > 0)
        ? "Depth must be a positive number."
        : extrude && next && op === "new"
          ? "Up to next stops at a part's face: add to or cut from a part."
          : extrude && !through && !(Math.abs(tp) < 80)
            ? "Taper must be between -80 and 80 degrees."
            : extrude && thin && !(w > 0)
              ? "The wall must be thicker than 0."
              : kind === "revolve" && !(a > 0 && a <= 360)
                ? "Angle must be between 0 and 360."
                : "";
  const spec: FeatureSpec = {
    kind,
    op,
    part: op === "new" ? undefined : part,
    depth: d,
    reverse: dir === "reverse",
    symmetric: dir === "both" && end === "depth",
    through: extrude && through,
    until: extrude && next ? "next" : undefined,
    taper: extrude && !through && tp ? tp : undefined,
    thin: extrude && thin ? w : undefined,
    thinSide: side,
    axis,
    angle: a,
    param: asParam,
    region: region?.curves.map((id) => regionRef(sk, id)),
  };
  const create = () => {
    if (bad) return;
    try {
      const src = useDesign.getState().source;
      const r = addFeature(src, sk, spec);
      const what = extrude ? (through ? "through all" : next ? "up to the next face" : `${fmt(d)} mm`) : `${fmt(a)}°`;
      const m = commitSource(r.src, "you", `${kind === "extrude" ? "Extruded" : "Revolved"} ${region ? `${region.curves.length === 1 ? "a region" : `${region.curves.length} regions`} of ` : ""}${sk.name} ${what} ${op === "new" ? `into new part ${r.part}` : op === "add" ? `onto ${r.part}` : `out of ${r.part}`}`);
      exitSketch();
      const err = m.diagnostics.find((x) => x.severity === "error");
      if (err) toast({ kind: "warn", title: "The new feature has a problem", detail: err.message }, 8000);
      else toast({ kind: "success", title: `${op === "new" ? "Created" : "Updated"} ${r.part}`, detail: r.param ? `The depth is parameter ${r.param}; drag its slider in the params tab to adjust it.` : undefined });
      select(m.parts.filter((p) => p.name === r.part).map((p) => p.id));
    } catch (e) {
      toast({ kind: "error", title: "Could not add the feature", detail: (e as Error).message });
    }
  };
  return (
    <motion.div className="sk-ui sk-side vp-float sk-feature" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} onKeyDown={(e) => e.key === "Enter" && create()}>
      <div className="row" style={{ marginBottom: 8 }}>
        <b className="grow">Make a solid from {sk.name}</b>
        <button className="icon-btn sm" onClick={() => useSketch.setState({ feature: false })} aria-label="Close">
          <Icon.X size={14} />
        </button>
      </div>
      <div className="sk-field sk-which">
        {region ? (
          <>
            <span className="grow">
              Only the {region.curves.length === 1 ? "region" : `${region.curves.length} regions`} picked (shaded)
            </span>
            <button className="btn ghost sm" onClick={() => useSketch.setState({ region: null })}>
              Whole sketch
            </button>
          </>
        ) : (
          <span className="muted">The whole sketch. Click a region in it (Shift for more) to use only those.</span>
        )}
      </div>
      <Segmented
        id="sk-kind"
        value={kind}
        onChange={setKind}
        options={[
          { value: "extrude", label: "Extrude" },
          { value: "revolve", label: "Revolve" },
        ]}
      />
      <div className="sk-field">
        <span className="field-label">Result</span>
        <Segmented
          id="sk-op"
          value={op}
          onChange={setOp}
          options={[
            { value: "new", label: "New part" },
            { value: "add", label: "Add to", title: parts.length ? undefined : "No parts yet" },
            { value: "cut", label: "Cut from", title: parts.length ? undefined : "No parts yet" },
          ]}
        />
        {op !== "new" && (
          <select className="input" value={part} onChange={(e) => setPart(e.target.value)} aria-label="Part">
            {parts.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        )}
      </div>
      {kind === "extrude" ? (
        <>
          <div className="sk-field">
            <span className="field-label">Ends</span>
            <Segmented
              id="sk-end"
              value={end}
              onChange={setEnd}
              options={[
                { value: "depth", label: "Depth" },
                { value: "next", label: "Up to next", title: op === "new" ? "Add to or cut from a part first" : "Runs until it meets the part (cut: through the first wall)" },
                { value: "through", label: "Through all" },
              ]}
            />
          </div>
          {end === "depth" && (
            <div className="sk-field">
              <span className="field-label">Depth</span>
              <div className="row" style={{ gap: 6 }}>
                <input ref={depthRef} className="input mono" style={{ width: 90 }} value={depth} onChange={(e) => setDepth(e.target.value)} aria-label="Depth in mm" />
                <span className="muted">mm</span>
              </div>
            </div>
          )}
          {!through && (
            <div className="sk-field">
              <span className="field-label">Direction</span>
              <Segmented
                id="sk-dir"
                value={dir}
                onChange={setDir}
                options={[
                  { value: "normal", label: "Out", title: "Along the plane's normal" },
                  { value: "reverse", label: "In", title: "Against the plane's normal" },
                  ...(next ? [] : [{ value: "both" as const, label: "Both sides", title: "Half each way" }]),
                ]}
              />
            </div>
          )}
          {!through && (
            <div className="sk-field">
              <span className="field-label">Taper</span>
              <div className="row" style={{ gap: 6 }}>
                <input className="input mono" style={{ width: 90 }} value={taper} onChange={(e) => setTaper(e.target.value)} aria-label="Taper in degrees" data-tip="Draft on the sides: they lean in by this angle (out when negative), so a moulded part comes out of its mould" />
                <span className="muted">degrees</span>
              </div>
            </div>
          )}
          <div className="sk-field">
            <label className="sk-check">
              <input type="checkbox" checked={thin} onChange={(e) => setThin(e.target.checked)} /> thin wall only
            </label>
            {thin && (
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <input className="input mono" style={{ width: 70 }} value={wall} onChange={(e) => setWall(e.target.value)} aria-label="Wall thickness in mm" />
                <span className="muted">mm</span>
                <Segmented
                  id="sk-thin"
                  value={side}
                  onChange={setSide}
                  options={[
                    { value: "inside", label: "In", title: "Inside the outline: the outer size stays" },
                    { value: "outside", label: "Out", title: "Outside the outline" },
                    { value: "center", label: "Centre", title: "Centred on the outline" },
                  ]}
                />
              </div>
            )}
          </div>
          {end === "depth" && (
            <label className="sk-check">
              <input type="checkbox" checked={asParam} onChange={(e) => setAsParam(e.target.checked)} /> keep the depth as a parameter (slider)
            </label>
          )}
        </>
      ) : (
        <>
          <div className="sk-field">
            <span className="field-label">Axis</span>
            <select className="input mono" value={axis} onChange={(e) => setAxis(e.target.value)} aria-label="Axis">
              {lines.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.id}
                  {l.construction ? " (construction)" : ""}
                </option>
              ))}
              <option value="y_axis">y_axis</option>
              <option value="x_axis">x_axis</option>
            </select>
          </div>
          <div className="sk-field">
            <span className="field-label">Angle</span>
            <div className="row" style={{ gap: 6 }}>
              <input className="input mono" style={{ width: 90 }} value={angle} onChange={(e) => setAngle(e.target.value)} aria-label="Angle in degrees" />
              <span className="muted">degrees</span>
            </div>
          </div>
        </>
      )}
      <div className="sk-preview mono">{previewCode(sk, spec, asParam)}</div>
      {bad && <div className="sk-problem warn">{bad}</div>}
      <button className="btn primary" style={{ width: "100%", marginTop: 8 }} disabled={!!bad} onClick={create}>
        <Icon.Check size={14} /> {op === "new" ? "Create part" : op === "add" ? `Add to ${part}` : `Cut from ${part}`}
      </button>
    </motion.div>
  );
}

function previewCode(sk: EvalSketch, o: FeatureSpec, asParam: boolean) {
  const depth = asParam ? `${sk.name}_depth` : fmt(o.depth || 0);
  const angle = o.angle ?? 360;
  const only = o.region?.length ? `, region: ${o.region.length === 1 ? o.region[0] : `[${o.region.join(", ")}]`}` : "";
  const expr = o.kind === "extrude" ? extrudeExpr(sk.name, o, depth) : `revolve(${sk.name}, axis: ${sk.name}.${o.axis}${angle !== 360 ? `, angle: ${fmt(angle)}` : ""}${only})`;
  return o.op === "new" ? `body ${expr}` : `${o.op} ${expr}   // in ${o.part}`;
}

// ---------------- plane picker ----------------

type PlanePick = { plane: string; offset?: number; label: string; poly: { x: number; y: number }[]; n?: [number, number, number] };

const NAMED_PLANES = new Set(["XY", "-XY", "XZ", "-XZ", "YZ", "-YZ"]);

/** Reference-plane settings the plane picker applies to what is clicked. */
interface PickOpts {
  offset: number;
  tilt: number;
  about: "x" | "y";
  midway: boolean;
}

/** The plane text for a pick, moved and tilted as asked: a named plane stays a name with an offset when it can. */
function pickedPlane(h: PlanePick, o: PickOpts, base?: string): { plane: string; offset?: number } {
  const turn = o.tilt ? `, turn: ${fmt(o.tilt)}${o.about === "y" ? ', about: "y"' : ""}` : "";
  if (!base && NAMED_PLANES.has(h.plane)) {
    const off = (h.offset ?? 0) + o.offset;
    if (!turn) return { plane: h.plane, offset: off || undefined };
    return { plane: `plane(${h.plane}${off ? `, offset: ${fmt(off)}` : ""}${turn})` };
  }
  const b = base ?? (h.offset ? `plane(${h.plane}, offset: ${fmt(h.offset)})` : h.plane);
  return { plane: o.offset || turn ? `plane(${b}${o.offset ? `, offset: ${fmt(o.offset)}` : ""}${turn})` : b };
}

const NAMED: { n: [number, number, number]; plane: string }[] = [
  { n: [0, 0, 1], plane: "XY" },
  { n: [0, 0, -1], plane: "-XY" },
  { n: [0, -1, 0], plane: "XZ" },
  { n: [0, 1, 0], plane: "-XZ" },
  { n: [1, 0, 0], plane: "YZ" },
  { n: [-1, 0, 0], plane: "-YZ" },
];

/** A face under the cursor as a sketch plane: a named plane with an offset when it is axis-aligned. */
export function planeForFace(point: [number, number, number], normal: [number, number, number]): { plane: string; offset?: number; label: string } {
  for (const k of NAMED) {
    const dot = k.n[0] * normal[0] + k.n[1] * normal[1] + k.n[2] * normal[2];
    if (dot > 0.9999) {
      const off = Math.round((k.n[0] * point[0] + k.n[1] * point[1] + k.n[2] * point[2]) * 1000) / 1000;
      return { plane: k.plane, offset: off || undefined, label: `face · ${k.plane}${off ? ` + ${fmt(off)}` : ""}` };
    }
  }
  const r = (v: number) => fmt(Math.round(v * 1000) / 1000);
  const plane = `plane(origin: (${point.map(r).join(", ")}), normal: (${normal.map((v) => fmt(Math.round(v * 10000) / 10000)).join(", ")}))`;
  return { plane, label: "face (angled)" };
}

function PlanePicker({ ctl }: { ctl: SceneController }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<PlanePick | null>(null);
  const [, setTick] = useState(0);
  const hoverRef = useRef(hover);
  hoverRef.current = hover;
  useEffect(() => {
    let last = "";
    const off = ctl.onRendered(() => {
      const k = ctl.camera.matrixWorld.elements.join(",");
      if (k !== last) {
        last = k;
        setTick((t) => t + 1);
      }
    });
    ctl.setSketchMode(true);
    return () => {
      off();
      ctl.setSketchMode(false);
    };
  }, [ctl]);

  const [offset, setOffset] = useState("0");
  const [tilt, setTilt] = useState("0");
  const [about, setAbout] = useState<"x" | "y">("x");
  const [midway, setMidway] = useState(false);
  const [first, setFirst] = useState<PlanePick | null>(null);
  const opts: PickOpts = { offset: Number(offset) || 0, tilt: Number(tilt) || 0, about, midway };
  const pick = (h: PlanePick) => {
    if (!opts.midway) {
      const r = pickedPlane(h, opts);
      return createSketch(r.plane, r.offset);
    }
    if (!first) return setFirst(h);
    const na = first.n ?? NAMED.find((k) => k.plane === first.plane)?.n;
    const nb = h.n ?? NAMED.find((k) => k.plane === h.plane)?.n;
    if (na && nb && Math.abs(na[0] * nb[0] + na[1] * nb[1] + na[2] * nb[2]) < Math.cos(Math.PI / 180)) {
      toast({ kind: "warn", title: "Those two aren't parallel", detail: "Pick two faces (or planes) that face the same or opposite ways, or use Tilt for a plane at an angle." });
      return;
    }
    const expr = (q: PlanePick) => (q.offset ? `plane(${q.plane}, offset: ${fmt(q.offset)})` : q.plane);
    setFirst(null);
    const r = pickedPlane(h, opts, `plane(between: [${expr(first)}, ${expr(h)}])`);
    createSketch(r.plane, r.offset);
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  const planes = (): PlanePick[] => {
    const o = ctl.toScreen([0, 0, 0]);
    const ux = ctl.toScreen([1, 0, 0]);
    const scale = Math.max(1e-6, Math.hypot(ux.x - o.x, ux.y - o.y));
    const s = 150 / scale;
    const q = (pts: [number, number, number][]) => pts.map((p) => ctl.toScreen(p));
    const g = s * 0.08;
    return [
      { plane: "XY", label: "Top · XY", poly: q([[g, g, 0], [s, g, 0], [s, s, 0], [g, s, 0]]), n: [0, 0, 1] },
      { plane: "XZ", label: "Front · XZ", poly: q([[g, 0, g], [s, 0, g], [s, 0, s], [g, 0, s]]), n: [0, -1, 0] },
      { plane: "YZ", label: "Right · YZ", poly: q([[0, g, g], [0, s, g], [0, s, s], [0, g, s]]), n: [1, 0, 0] },
    ];
  };

  useEffect(() => {
    const host = ref.current?.parentElement;
    if (!host) return;
    const pos = (e: MouseEvent) => {
      const r = ref.current!.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const find = (e: MouseEvent): PlanePick | null => {
      const p = pos(e);
      const face = ctl.surfaceAt(p.x, p.y);
      if (face) {
        const f = planeForFace(face.point, face.normal);
        // a small square on the face, to show where the sketch goes
        const n = face.normal;
        const t: [number, number, number] = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        const u = norm3(cross3(t, n));
        const v = cross3(n, u);
        const k = 12 / Math.max(1e-6, Math.hypot(ctl.toScreen(add3(face.point, u)).x - p.x, ctl.toScreen(add3(face.point, u)).y - p.y));
        const poly = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ].map(([a, b]) => ctl.toScreen(add3(face.point, add3(scale3(u, a * k), scale3(v, b * k)))));
        return { ...f, poly, n: face.normal };
      }
      for (const pl of planes()) if (inPoly(p, pl.poly)) return pl;
      return null;
    };
    const onMove = (e: PointerEvent) => setHover(find(e));
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const t = e.target as HTMLElement;
      if (t.closest(".sk-ui, .kb, .kb-card, .vp-float")) return;
      e.stopPropagation();
      const h = find(e);
      if (h) pickRef.current(h);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        useSketch.setState({ picking: false });
      }
    };
    host.addEventListener("pointermove", onMove, true);
    host.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      host.removeEventListener("pointermove", onMove, true);
      host.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [ctl]);

  const pl = planes();
  const path = (poly: { x: number; y: number }[]) => poly.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("") + "Z";
  return (
    <div ref={ref} className="sk-layer picking">
      <svg className="sk-svg" width="100%" height="100%">
        {pl.map((p) => (
          <g key={p.plane} className={`sk-plane ${hover?.plane === p.plane && hover.offset === undefined && hover.poly === p.poly ? "hover" : ""} ${hover?.label === p.label ? "hover" : ""}`}>
            <path d={path(p.poly)} />
            <text x={(p.poly[0].x + p.poly[2].x) / 2} y={(p.poly[0].y + p.poly[2].y) / 2}>
              {p.label}
            </text>
          </g>
        ))}
        {hover && !pl.some((p) => p.label === hover.label) && (
          <g className="sk-plane hover face">
            <path d={path(hover.poly)} />
          </g>
        )}
      </svg>
      <motion.div className="sk-ui sk-pick-card vp-float" style={{ x: "-50%" }} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className="sk-badge">
            <T.Sketch size={13} /> new sketch
          </span>
          <span className="grow">{midway && first ? <>Now the face or plane opposite <span className="mono muted">{first.label}</span></> : hover ? <span className="mono">{hover.label}</span> : midway ? "Click the first of two parallel faces or planes" : "Click a plane, or a flat face of a part"}</span>
          <button className="btn sm ghost" onClick={() => useSketch.setState({ picking: false })}>
            Cancel
          </button>
        </div>
        <div className="row" style={{ gap: 6, marginTop: 8 }}>
          {[
            ["XY", "Top"],
            ["XZ", "Front"],
            ["YZ", "Right"],
          ].map(([p, l]) => (
            <button key={p} className="btn sm" onClick={() => pick({ plane: p, label: `${l} · ${p}`, poly: [], n: NAMED.find((k) => k.plane === p)?.n })}>
              {l} <span className="mono muted">{p}</span>
            </button>
          ))}
        </div>
        <div className="row sk-ref" style={{ gap: 6, marginTop: 8, flexWrap: "wrap" }}>
          <label className="row" style={{ gap: 4 }} data-tip="Moves the sketch plane this far off what you click, along its normal">
            <span className="muted">Offset</span>
            <input className="input mono" style={{ width: 56 }} value={offset} onChange={(e) => setOffset(e.target.value)} aria-label="Offset in mm" />
            <span className="muted">mm</span>
          </label>
          <label className="row" style={{ gap: 4 }} data-tip="Tilts the sketch plane by this angle about its own x or y axis">
            <span className="muted">Tilt</span>
            <input className="input mono" style={{ width: 48 }} value={tilt} onChange={(e) => setTilt(e.target.value)} aria-label="Tilt in degrees" />
            <span className="muted">° about</span>
          </label>
          <Segmented
            id="sk-about"
            value={about}
            onChange={setAbout}
            options={[
              { value: "x", label: "x" },
              { value: "y", label: "y" },
            ]}
          />
          <label className="sk-check" data-tip="A plane halfway between two parallel faces: pick both">
            <input
              type="checkbox"
              checked={midway}
              onChange={(e) => {
                setMidway(e.target.checked);
                setFirst(null);
              }}
            />{" "}
            midway between two
          </label>
        </div>
      </motion.div>
    </div>
  );
}

const add3 = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a: [number, number, number], k: number): [number, number, number] => [a[0] * k, a[1] * k, a[2] * k];
const cross3 = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a: [number, number, number]): [number, number, number] => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
function inPoly(p: { x: number; y: number }, poly: { x: number; y: number }[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}
