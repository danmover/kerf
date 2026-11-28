// Analysis results in the viewport: owns the results overlay while an
// analysis is shown, and draws its legend and the value under the cursor.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SceneController } from "./viewport/scene";
import { ResultsOverlay, fieldMode, fieldRange, lifeWords } from "./viewport/resultsOverlay";
import { TopologyPreviewOverlay } from "./viewport/topologyPreview";
import { useAnalysis, showResults, type ResultField } from "../analysis/runtime";
import type { StructuralResult } from "../analysis/fe/structural";
import type { StructuralSpec } from "../analysis/spec";
import { gradientCss, lifeAt, safetyAt } from "../analysis/colormap";
import { modeWords } from "../analysis/dynamics";
import { followers } from "../analysis/carried";
import { meshes, useDesign } from "../core/engine";
import { useSettings } from "../app/settings";
import { reduceMotionNow } from "../app/motion";
import { useView } from "../app/view";
import { useTheme } from "../app/theme";
import { degC, duration } from "../analysis/thermalSummary";
import { fmtNum } from "../lang/values";
import { Icon } from "./icons";
import { compareWith, defaultWith, differenceWords, stopComparing, useCompare } from "../app/compare";
import { compareLink, otherSide } from "./viewport/compareLink";
import { sharedRange } from "./viewport/resultsOverlay";
import { branchVersions, useProject } from "../app/project";
import "../styles/analysis.css";

export const FIELD_INFO: Record<ResultField, { label: string; short: string; unit: string }> = {
  stress: { label: "Von Mises stress", short: "Stress", unit: "MPa" },
  safety: { label: "Factor of safety", short: "Safety", unit: "" },
  disp: { label: "Deflection", short: "Deflection", unit: "mm" },
  strain: { label: "Principal strain", short: "Strain", unit: "%" },
  temp: { label: "Temperature", short: "Temp", unit: "°C" },
  life: { label: "Fatigue life", short: "Life", unit: "" },
  current: { label: "Current density", short: "Current", unit: "A/mm²" },
};

export const FIELDS: ResultField[] = ["stress", "safety", "disp", "strain"];

/**
 * The fields a result can colour the model by: only temperatures (and the current, when one flows) for a heat analysis
 * with nothing holding the parts.
 */
export function resultFields(r?: StructuralResult): ResultField[] {
  const current = r?.ranges.current ? (["current"] as const) : [];
  if (r?.heatOnly) return ["temp", ...current];
  return [...FIELDS, ...(r?.ranges.temp ? (["temp"] as const) : []), ...current, ...(r?.ranges.life ? (["life"] as const) : [])];
}

/** The field to draw: the one picked when the result has it, otherwise the result's first. */
export function fieldFor(r: StructuralResult | undefined, field: ResultField): ResultField {
  const fs = resultFields(r);
  return fs.includes(field) ? field : fs[0];
}

const sizes = new WeakMap<StructuralResult, number>();

/** Diagonal of the analysed parts (worked out once per result: it walks every vertex). */
export function resultSize(r: StructuralResult): number {
  let d = sizes.get(r);
  if (d === undefined) sizes.set(r, (d = diagonal(r)));
  return d;
}

function diagonal(r: StructuralResult): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of r.parts)
    for (let i = 0; i < p.positions.length; i++) {
      const k = i % 3;
      if (p.positions[i] < lo[k]) lo[k] = p.positions[i];
      if (p.positions[i] > hi[k]) hi[k] = p.positions[i];
    }
  return Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]), 1);
}

/** Exaggeration that makes the largest deflection about 6% of the part's size (never less than true scale). */
export function autoDeform(r: StructuralResult): number {
  const d = r.maxDisp.value;
  if (!(d > 0)) return 0;
  return Math.max(1, (0.06 * resultSize(r)) / d);
}

/** How many shapes a result can swing on the model: its natural frequencies, or its buckled shapes. */
export function shapeCount(r: StructuralResult): number {
  return r.modal?.modes.length ?? r.buckling?.factors.length ?? 0;
}

/** The mode shape to draw: the one picked, or the first when the analysis only finds frequencies (nothing else moves). */
export function shownMode(r: StructuralResult, picked: number | null): number | null {
  const n = shapeCount(r);
  if (!n) return null;
  if (picked !== null) return picked < n ? picked : null;
  return r.maxDisp.value > 0 ? null : 0;
}

function ModeLegend({ result, mode, label }: { result: StructuralResult; mode: number; label: string }) {
  const m = result.modal?.modes[mode];
  const factor = result.buckling?.factors[mode] ?? 0;
  return (
    <>
      <div className="row" style={{ gap: 8, marginBottom: 6 }}>
        <span className="res-legend-title">{m ? `Mode ${mode + 1}` : `Buckled shape ${mode + 1}`}</span>
        <span className="dim mono">{m ? `${fmtNum(m.freq, m.freq < 100 ? 1 : 0)} Hz` : `at ${fmtNum(factor, 2)}× the loads`}</span>
        <div className="grow" />
        <button className="icon-btn sm" onClick={() => showResults(null)} aria-label="Hide results" data-tip="Hide results">
          <Icon.X size={13} />
        </button>
      </div>
      <div className="res-bar" style={{ background: gradientCss("sequential", 12) }} />
      <div className="res-ticks">
        <span style={{ left: "0%" }}>still</span>
        <span style={{ left: "100%" }}>moves most</span>
      </div>
      <div className="res-meta mono">
        {label} · {m ? modeWords(m) : "how it would buckle"} · shape exaggerated
      </div>
    </>
  );
}

export function deformScale(r: StructuralResult, deform: number, trueScale: boolean): number {
  if (deform <= 0) return 0;
  return trueScale ? 1 : deform * autoDeform(r);
}

/**
 * The shape's scale with another result beside it: one for both, so a difference in shape is a real one, and the one
 * that suits the result that bends more, so neither is drawn bent out of all recognition.
 */
export function sharedDeform(a: StructuralResult, b: StructuralResult | null | undefined, deform: number, trueScale: boolean): number {
  const s = deformScale(a, deform, trueScale);
  if (!b || trueScale) return s;
  const t = deformScale(b, deform, trueScale);
  return t > 0 ? Math.min(s, t) : s;
}

export function ResultsLayer({ scene }: { scene: SceneController }) {
  const shown = useAnalysis((s) => s.shown);
  const run = useAnalysis((s) => (s.shown ? s.runs.get(s.shown) : undefined));
  const deform = useAnalysis((s) => s.deform);
  const trueScale = useAnalysis((s) => s.trueScale);
  const animate = useAnalysis((s) => s.animate);
  const pickedMode = useAnalysis((s) => s.mode);
  const picked = useAnalysis((s) => s.field);
  const model = useDesign((s) => s.model);
  const reduceMotion = useSettings((s) => s.reduceMotion);
  const theme = useTheme();
  const spec = model?.analyses.find((a): a is StructuralSpec => a.label === shown && a.kind === "structural");
  const target = spec?.safety ?? 2;
  // while a topology run finds a new shape, the shape so far is drawn instead of the last one found
  const preview = run?.status === "running" ? run.preview : undefined;
  const result = preview ? undefined : run?.result;
  const field = fieldFor(result, picked);
  const mode = result ? shownMode(result, pickedMode) : null;
  const ov = useRef<ResultsOverlay | null>(null);
  const [probe, setProbe] = useState<{ x: number; y: number; text: string; part: string; other?: string } | null>(null);
  // a study beside this one (app/compare.ts): both on one colour scale, when they show the same field
  const resultB = useCompare((s) => s.result);
  const range = result && resultB && mode === null && fieldFor(resultB, picked) === field ? sharedRange(result, resultB, field) : undefined;
  const pv = useRef<TopologyPreviewOverlay | null>(null);
  const previewing = !!preview;
  const previewParts = spec && previewing ? (model?.parts ?? []).filter((p) => spec.parts.includes(p.name)).map((p) => p.id).join("|") : "";

  useEffect(() => {
    if (!previewing) return;
    const o = new TopologyPreviewOverlay(previewParts ? previewParts.split("|") : [], theme === "light" ? "#6b7f9e" : "#a9bde0");
    pv.current = o;
    scene.addOverlay(o);
    return () => {
      scene.removeOverlay(o);
      o.dispose();
      if (pv.current === o) pv.current = null;
    };
  }, [previewing, previewParts, scene, theme]);
  useEffect(() => {
    if (!preview || !pv.current) return;
    pv.current.update(preview);
    scene.invalidate();
  }, [preview, previewParts, scene, theme]);

  // rebuilt on a theme change, as its markers and labels are drawn in the theme's colours; the parts the analysed ones
  // carry (a number clicked into a bracket) move with them
  const swept = useRef<typeof result | null>(null);
  useEffect(() => {
    if (!result) return;
    const design = useDesign.getState().model;
    const carried = design ? followers(design, result, (p) => meshes.get(p.hash)?.bbox) : [];
    const o = new ResultsOverlay(result, theme, carried.length ? { followers: carried, pose: (m) => scene.setPose(m) } : undefined);
    // a new result sweeps up over the model as it lands (not again for a change of theme)
    if (swept.current !== result && !reduceMotionNow()) o.sweepIn();
    swept.current = result;
    ov.current = o;
    compareLink.a = o;
    scene.addOverlay(o);
    return () => {
      scene.removeOverlay(o);
      o.dispose();
      if (ov.current === o) ov.current = null;
      if (compareLink.a === o) compareLink.a = null;
    };
  }, [result, scene, theme]);

  const scale = result ? sharedDeform(result, range ? resultB : null, deform, trueScale) : 0;
  useEffect(() => {
    ov.current?.configure({ field, scale, animate: animate && !reduceMotion, safetyTarget: target, mode, range });
    scene.invalidate();
  }, [field, scale, animate, reduceMotion, target, result, scene, theme, mode, range?.[0], range?.[1]]);

  // the value under the cursor
  useEffect(() => {
    if (!result) return;
    const el = scene.renderer.domElement;
    let pending: PointerEvent | null = null;
    const onMove = (e: PointerEvent) => {
      if (e.buttons) return setProbe(null);
      if (!pending)
        requestAnimationFrame(() => {
          const ev = pending;
          pending = null;
          if (!ev || !ov.current) return;
          const hit = ov.current.probe(scene.raycasterAt(ev.clientX, ev.clientY), scene.activeSection());
          const rect = el.getBoundingClientRect();
          // with a study beside it: the same point of the parts read there too, and marked
          const b = useCompare.getState().result;
          const there = hit && b && fieldFor(b, hit.field) === hit.field ? otherSide(hit.point, hit.part) : null;
          compareLink.markB?.(there?.at ?? null);
          // read now, not when the probe was set up: the right half may have arrived since
          const span = there ? ((r) => r[1] - r[0])(sharedRange(result, b!, hit!.field)) : undefined;
          const other = hit && there && there.value !== null ? `Right: ${formatValue(hit.field, there.value, b!)}, ${differenceWords(hit.value, there.value, span)}` : undefined;
          setProbe(hit ? { x: ev.clientX - rect.left, y: ev.clientY - rect.top, text: formatValue(hit.field, hit.value, result), part: hit.part, other } : null);
        });
      pending = e;
    };
    const onLeave = () => {
      setProbe(null);
      compareLink.markB?.(null);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      setProbe(null);
    };
  }, [result, scene]);

  return (
    <>
      <AnimatePresence>
        {preview && shown && (
          <motion.div key="topo" className="vp-float res-legend" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}>
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <span className="spinner xs" />
              <span className="res-legend-title">Finding the shape</span>
              <div className="grow" />
              <button className="icon-btn sm" onClick={() => showResults(null)} aria-label="Hide" data-tip="Hide">
                <Icon.X size={13} />
              </button>
            </div>
            <div className="res-meta mono">
              {shown} · step {preview.iteration} · {Math.round(preview.volume * 100)} % of the material
            </div>
          </motion.div>
        )}
        {result && shown && (
          <motion.div key="legend" className="vp-float res-legend" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}>
            {mode !== null ? (
              <ModeLegend result={result} mode={mode} label={shown} />
            ) : (
              <Legend result={result} field={field} target={target} scale={scale} trueScale={trueScale} label={shown} stale={run?.status === "running" || run?.status === "waiting"} range={range} />
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {probe && result && (
        <div className="res-probe" style={{ left: probe.x + 14, top: probe.y + 12 }}>
          <b>{probe.text}</b> <span>{probe.part}</span>
          {probe.other && <div className="cmp-probe-other">{probe.other}</div>}
        </div>
      )}
    </>
  );
}

export function formatValue(field: ResultField, v: number, r?: StructuralResult): string {
  if (field === "temp") return degC(v);
  if (field === "current") return `${fmtNum(v, v < 10 ? 2 : 1)} A/mm²`;
  if (field === "life") {
    const f = r?.fatigue;
    if (v >= 9) return "no fatigue limit";
    const ratio = Math.pow(10, v);
    return f ? `life ${lifeWords(ratio * f.design, f.unit)} (${fmtNum(ratio, ratio < 10 ? 2 : 0)}× the target)` : `${fmtNum(ratio, 2)}× the target life`;
  }
  if (field === "safety") return v >= 100 ? "safety > 100" : `safety ${fmtNum(v, 2)}`;
  if (field === "strain") return `${fmtNum(v * 100, 3)} %`;
  if (field === "disp") return `${fmtNum(v, v < 0.1 ? 4 : 3)} mm`;
  return `${fmtNum(v, v < 10 ? 2 : 1)} MPa`;
}

function Legend({ result, field, target, scale, trueScale, label, stale, range }: { result: StructuralResult; field: ResultField; target: number; scale: number; trueScale: boolean; label: string; stale: boolean; range?: [number, number] }) {
  const mode = fieldMode(field);
  const ticks = useMemo(() => {
    if (field === "safety") return [0, 0.25, 0.5, 1].map((t) => ({ t, text: t === 1 ? `≥${fmtNum(safetyAt(1, target), 1)}` : fmtNum(safetyAt(t, target), 2) }));
    if (field === "life") return [0, 0.25, 0.5, 1].map((t) => ({ t, text: t === 0 ? "≤0.001×" : t === 1 ? "≥10⁵×" : `${fmtNum(Math.pow(10, lifeAt(t)), 0)}×` }));
    const [lo, hi] = range ?? fieldRange(result, field);
    if (field === "temp") return [0, 0.5, 1].map((t) => ({ t, text: fmtNum(lo + (hi - lo) * t, hi - lo < 2 ? 2 : 1) }));
    if (field === "current") return [0, 0.5, 1].map((t) => ({ t, text: fmtNum(hi * t, hi < 10 ? 2 : 1) }));
    const mul = field === "strain" ? 100 : 1;
    return [0, 0.5, 1].map((t) => ({ t, text: fmtNum((lo + (hi - lo) * t) * mul, Math.abs(hi * mul) < 1 ? 4 : 2) }));
  }, [result, field, target, range?.[0], range?.[1]]);
  const info = FIELD_INFO[field];
  const section = useView((v) => v.section);
  const comparing = useCompare((s) => !!s.with);
  const studies = useDesign((s) => s.model?.analyses.filter((a) => a.kind === "structural").map((a) => a.label).join("\u0000") ?? "");
  const versions = useProject((s) => s.versions);
  const project = useProject((s) => s.current);
  const source = useDesign((s) => s.source);
  const beside = useMemo(() => defaultWith(studies ? studies.split("\u0000") : [], label, branchVersions({ current: project, versions }), source), [studies, label, versions, project, source]);
  return (
    <>
      <div className="row" style={{ gap: 8, marginBottom: 6 }}>
        <span className="res-legend-title">{info.label}</span>
        {info.unit && <span className="dim mono">{info.unit}</span>}
        <div className="grow" />
        {stale && <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} aria-label="Updating" />}
        {result.interior && (
          <button
            className={`icon-btn sm ${section.on ? "active" : ""}`}
            onClick={() => useView.setState({ section: { ...section, on: !section.on } })}
            aria-label="Section through the result"
            aria-pressed={section.on}
            data-tip={section.on ? "Close the section" : `Cut it open to see the ${info.short.toLowerCase()} inside (S)`}
          >
            <Icon.Scissors size={13} />
          </button>
        )}
        <button
          className={`icon-btn sm ${comparing ? "active" : ""}`}
          disabled={!comparing && !beside}
          onClick={() => (comparing ? stopComparing() : beside && compareWith(beside))}
          aria-label={comparing ? "Back to one view" : "Side by side"}
          aria-pressed={comparing}
          data-tip={comparing ? "Back to one view" : beside ? (beside.kind === "study" ? `Side by side with ${beside.label}, on one colour scale` : "Side by side with the version before, with this study solved on it too") : "Nothing to set beside it yet: add another study, or change the design"}
        >
          <Icon.Compare size={13} />
        </button>
        <button className="icon-btn sm" onClick={() => showResults(null)} aria-label="Hide results" data-tip="Hide results">
          <Icon.X size={13} />
        </button>
      </div>
      <div className="res-bar" style={{ background: gradientCss(mode, 12) }} />
      {range && <div className="res-meta">One colour scale for both sides</div>}
      <div className="res-ticks">
        {ticks.map((k) => (
          <span key={k.t} style={{ left: `${k.t * 100}%` }}>
            {k.text}
          </span>
        ))}
      </div>
      {field === "safety" && (
        <div className="res-safety-key">
          <span className="fail">below 1: fails</span>
          <span className="warn">below target {fmtNum(target, 1)}</span>
          <span className="pass">meets target</span>
        </div>
      )}
      {field === "life" && result.fatigue && (
        <div className="res-safety-key">
          <span className="fail">breaks before {lifeWords(result.fatigue.design, result.fatigue.unit)}</span>
          <span className="warn">within 10× of it</span>
          <span className="pass">lasts</span>
        </div>
      )}
      <div className="res-meta mono">
        {label} · {result.heatOnly ? (result.thermal?.transient ? `after ${duration(result.thermal.transient.time)}` : "settled temperatures") : scale <= 0 ? "undeformed" : trueScale ? "true-scale shape" : `shape ×${fmtNum(scale, scale < 10 ? 1 : 0)}`}
        {result.vibration && (result.vibration.kind === "sine" ? ` · shaking at ${fmtNum(result.vibration.at ?? 0, (result.vibration.at ?? 0) < 100 ? 1 : 0)} Hz, each spot at its peak` : " · 3σ of the random shaking")}
        {section.on && result.interior && " · the cut face shows inside"}
        {field === "safety" && result.shells?.parts.some((p) => p.plies) && " · composite walls by their weakest ply (Tsai–Wu)"}
      </div>
    </>
  );
}
