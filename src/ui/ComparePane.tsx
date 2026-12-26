// The right half of the 3D view while two takes on a design sit side by side (app/compare.ts): a view of its own with
// the left half's camera, lighting, section and colour scale. It shows another study of the design, or another version
// of it, built in a geometry worker of its own, with the parts that differ marked and the study shown on the left
// solved on it too. A probe over either half reads both at the same point of the parts.

import { useEffect, useMemo, useRef, useState } from "react";
import { SceneController } from "./viewport/scene";
import { ResultsOverlay, sharedRange } from "./viewport/resultsOverlay";
import { compareLink } from "./viewport/compareLink";
import { besideWords, compareWith, sameWith, setSplit, stopComparing, useCompare, versionWith, type CompareWith } from "../app/compare";
import { resolveThermal, solveOnce, structuralInput, useAnalysis } from "../analysis/runtime";
import { makeSolverMeshes } from "../analysis/solverMesh";
import type { StructuralResult } from "../analysis/fe/structural";
import type { StructuralSpec } from "../analysis/spec";
import { followers } from "../analysis/carried";
import { meshes, useDesign, type MeshEntry } from "../core/engine";
import type { Model } from "../core/model";
import { partChanges, type PartChange } from "../core/changes";
import { measureIsolated } from "../agents/isolated";
import { alternatives } from "../ai/compare";
import { useSettings } from "../app/settings";
import { useTheme } from "../app/theme";
import { useView } from "../app/view";
import { branchVersions, useProject } from "../app/project";
import { useReduceMotion } from "../app/motion";
import { soloHidden } from "../app/partGroups";
import { toast } from "../app/ui";
import { deformScale, fieldFor, formatValue, sharedDeform } from "./ResultsLayer";
import { useRealModel } from "./useRealModel";
import { Menu, MenuItem, timeAgo } from "./common";
import { Icon } from "./icons";

/** Another version built for the right half. */
interface Built {
  source: string;
  status: "building" | "ready" | "error";
  stage: string;
  model?: Model;
  meshes?: Map<string, MeshEntry>;
  /** checks it fails */
  failing?: number;
  error?: string;
}

/** The study on the left solved on the other version. */
interface Solved {
  key: string;
  status: "solving" | "done" | "error";
  result?: StructuralResult;
  error?: string;
}

interface Probe {
  x: number;
  y: number;
  text: string;
  part: string;
  other?: string;
  /** shown to the left of the pointer, near the right edge */
  flip?: boolean;
}

/** The two halves, the line between them, and what each shows. */
export function ComparePane({ scene }: { scene: SceneController }) {
  const w = useCompare((s) => s.with);
  const split = useCompare((s) => s.split);
  const project = useProject((s) => s.current?.id);
  // another project, or leaving the workspace: back to one view
  const opened = useRef(project);
  useEffect(() => {
    if (project !== opened.current) stopComparing();
    opened.current = project;
  }, [project]);
  useEffect(() => () => stopComparing(), []);
  if (!w) return null;
  return (
    <>
      <div className="cmp-pane" style={{ left: `${split * 100}%` }}>
        <CompareView scene={scene} w={w} />
      </div>
      <SplitLine split={split} />
      <LeftLabel split={split} />
      <LeftMark scene={scene} />
    </>
  );
}

/** The line between the halves: drag to give one more room, double-click to share it evenly. */
function SplitLine({ split }: { split: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = (e: React.PointerEvent) => {
    const host = ref.current?.parentElement;
    if (!host) return;
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const r = host.getBoundingClientRect();
    const move = (ev: PointerEvent) => setSplit((ev.clientX - r.left) / r.width);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      ref={ref}
      className="cmp-split"
      style={{ left: `${split * 100}%` }}
      role="separator"
      aria-orientation="vertical"
      aria-label="Line between the two views"
      aria-valuenow={Math.round(split * 100)}
      aria-valuemin={25}
      aria-valuemax={75}
      tabIndex={0}
      onPointerDown={drag}
      onDoubleClick={() => setSplit(0.5)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") setSplit(split - 0.05);
        else if (e.key === "ArrowRight") setSplit(split + 0.05);
        else return;
        e.preventDefault();
      }}
      data-tip="Drag to make one side bigger; double-click to share the view evenly"
    >
      <span className="cmp-split-grip" />
    </div>
  );
}

/** What the left half shows: the design as it is, with its study. */
function LeftLabel({ split }: { split: number }) {
  const shown = useAnalysis((s) => s.shown);
  const previewing = useProject((s) => s.preview);
  return (
    <div className="cmp-label left" style={{ left: `${(split * 100) / 2}%` }}>
      <span className="cmp-side">A</span>
      <span className="cmp-what">{previewing ? previewing.label : "Now"}</span>
      {shown && <span className="cmp-study">{shown}</span>}
    </div>
  );
}

/** A mark on the left half where the probe over the right half is, at the same point of the parts. */
function LeftMark({ scene }: { scene: SceneController }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    compareLink.markA = (p) => {
      if (!p) return setAt(null);
      const s = scene.toScreen([p.x, p.y, p.z]);
      setAt(s.front ? { x: s.x, y: s.y } : null);
    };
    return () => {
      compareLink.markA = null;
    };
  }, [scene]);
  return at ? <span className="cmp-mark" style={{ left: at.x, top: at.y }} aria-hidden="true" /> : null;
}

function CompareView({ scene, w }: { scene: SceneController; w: CompareWith }) {
  const host = useRef<HTMLDivElement>(null);
  const [b, setB] = useState<SceneController | null>(null);
  const settings = useSettings();
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const model = useDesign((s) => s.model);
  const meshVersion = useDesign((s) => s.meshVersion);
  const report = useDesign((s) => s.report);
  const hiddenIds = useView((s) => s.hiddenIds);
  const solo = useView((s) => s.soloGroups);
  const selected = useView((s) => s.selected);
  const section = useView((s) => s.section);

  // ---- the view ----
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let c: SceneController;
    try {
      c = new SceneController(el);
    } catch (e) {
      toast({ kind: "error", title: "The second view couldn't start", detail: e instanceof Error ? e.message : String(e) });
      stopComparing();
      return;
    }
    c.adoptCamera(scene.cameraState());
    c.onContextChange = (lost) => {
      if (!lost) return;
      toast({ kind: "warn", title: "The side-by-side view lost its drawing context", detail: "Kerf went back to one view. Your design is fine." });
      stopComparing();
    };
    c.onBroken = () => stopComparing();
    setB(c);
    if (import.meta.env.DEV) (window as unknown as { __kerfCompare?: SceneController | null }).__kerfCompare = c;
    return () => {
      c.dispose();
      setB(null);
      if (import.meta.env.DEV) (window as unknown as { __kerfCompare?: SceneController | null }).__kerfCompare = null;
    };
  }, [scene]);

  useEffect(() => {
    b?.setRenderSettings({ lighting: settings.lighting, lightAngle: settings.lightAngle, look: settings.look, quality: settings.quality, photoreal: false, theme, focusBlur: settings.focusBlur, floorGloss: settings.floorGloss });
  }, [b, settings.lighting, settings.lightAngle, settings.look, settings.quality, theme, settings.focusBlur, settings.floorGloss]);
  useEffect(() => b?.setMouse(settings.mouseScheme, settings.wheelReverse), [b, settings.mouseScheme, settings.wheelReverse]);
  useEffect(() => b?.setTouchpad(settings.touchpad), [b, settings.touchpad]);

  // ---- one camera for both halves: the one being moved leads ----
  useEffect(() => {
    if (!b) return;
    let lead: "a" | "b" = "a";
    const same = (x: ReturnType<SceneController["cameraState"]>, y: ReturnType<SceneController["cameraState"]>) =>
      x.pos.every((v, i) => Math.abs(v - y.pos[i]) < 1e-6) && x.target.every((v, i) => Math.abs(v - y.target[i]) < 1e-6);
    const copy = (from: SceneController, to: SceneController) => {
      const s = from.cameraState();
      if (!same(s, to.cameraState())) to.adoptCamera(s);
    };
    const offA = scene.onRendered(() => lead === "a" && copy(scene, b));
    const offB = b.onRendered(() => lead === "b" && copy(b, scene));
    const canvas = b.renderer.domElement;
    const toB = () => (lead = "b");
    const toA = (e: Event) => {
      if (!canvas.contains(e.target as Node)) lead = "a";
    };
    const keys = () => (lead = "a");
    canvas.addEventListener("pointerdown", toB);
    canvas.addEventListener("wheel", toB, { passive: true });
    window.addEventListener("pointerdown", toA, true);
    window.addEventListener("wheel", toA, { capture: true, passive: true });
    window.addEventListener("keydown", keys, true);
    return () => {
      offA();
      offB();
      canvas.removeEventListener("pointerdown", toB);
      canvas.removeEventListener("wheel", toB);
      window.removeEventListener("pointerdown", toA, true);
      window.removeEventListener("wheel", toA, true);
      window.removeEventListener("keydown", keys, true);
    };
  }, [b, scene]);

  // ---- another version: built in a geometry worker of its own ----
  const [built, setBuilt] = useState<Built | null>(null);
  const source = w.kind === "design" ? w.source : null;
  useEffect(() => {
    if (source === null) return setBuilt(null);
    let live = true;
    setBuilt({ source, status: "building", stage: "Waiting for a geometry worker" });
    measureIsolated(source, () => [], (stage) => {
      if (live) setBuilt((x) => (x && x.source === source && x.status === "building" ? { ...x, stage } : x));
    }).then(
      (r) => {
        if (!live) return;
        const m = new Map<string, MeshEntry>();
        for (const [h, p] of r.parts) m.set(h, { preview: p.mesh, volume: p.volume, bbox: p.bbox, rev: 0 });
        const failing = r.report ? r.report.items.filter((i) => i.status === "fail").length : undefined;
        setBuilt({ source, status: r.parts.size ? "ready" : "error", stage: "", model: r.model, meshes: m, failing, error: r.error });
      },
      (e) => {
        if (live) setBuilt({ source, status: "error", stage: "", error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [source]);

  // the design this half draws, and its meshes
  const shownModel = w.kind === "study" ? model : (built?.model ?? null);
  const shownMeshes = w.kind === "study" ? meshes : (built?.meshes ?? null);
  useEffect(() => {
    if (!b || !shownModel || !shownMeshes) return;
    b.setParts(shownModel.parts, shownMeshes, { quiet: true });
  }, [b, shownModel, shownMeshes, w.kind === "study" ? meshVersion : 0]);

  // the parts that differ from the design as it is
  const changes = useMemo<PartChange[]>(() => (w.kind === "design" && model && built?.model ? partChanges(model, built.model) : []), [w.kind, model, built?.model]);
  const differ = useMemo(() => new Set(changes.filter((c) => c.kind !== "removed").map((c) => c.id)), [changes]);
  const hidden = useMemo(() => new Set([...hiddenIds, ...(shownModel ? soloHidden(shownModel.parts, solo) : [])]), [hiddenIds, solo, shownModel]);
  useEffect(() => {
    b?.setDisplay({
      hidden,
      // another version: the parts that differ are marked; another study: the parts picked on the left
      selected: w.kind === "design" ? differ : new Set(selected),
      hovered: null,
      focus: new Set(),
      isolate: false,
      xray: false,
      edges: settings.edges,
      grid: settings.grid,
      reduceMotion,
    });
  }, [b, hidden, differ, selected, w.kind, settings.edges, settings.grid, reduceMotion, shownModel]);
  useEffect(() => b?.setSection(section), [b, section, shownModel]);

  // ---- the study drawn here ----
  const shownA = useAnalysis((s) => s.shown);
  const runA = useAnalysis((s) => (s.shown ? s.runs.get(s.shown) : undefined));
  const resultA = runA?.status === "running" && runA.preview ? undefined : runA?.result;
  const runB = useAnalysis((s) => (w.kind === "study" ? s.runs.get(w.label) : undefined));
  const [solved, setSolved] = useState<Solved | null>(null);
  // another version: the study on the left, solved on it as the left one was
  const solveKey = w.kind === "design" && shownA && built?.status === "ready" ? `${built.source}\u0000${shownA}\u0000${runA?.fine ? "fine" : ""}` : "";
  useEffect(() => {
    if (!solveKey || !built?.model || !shownA) return setSolved(null);
    const spec = built.model.analyses.find((a): a is StructuralSpec => a.kind === "structural" && a.label === shownA);
    if (!spec) return setSolved({ key: solveKey, status: "error", error: `This version has no study called “${shownA}”.` });
    const bm = built.meshes!;
    const model = built.model;
    const parts = model.parts.filter((q) => spec.parts.includes(q.name));
    const ac = new AbortController();
    setSolved({ key: solveKey, status: "solving" });
    makeSolverMeshes(parts)
      .then(() => {
        const prep = structuralInput(resolveThermal(spec, model), parts, !!runA?.fine, new Map(), (h) => bm.get(h)?.preview);
        if (!prep?.input) throw new Error(prep?.error ?? prep?.wait ?? "Its parts did not build.");
        return solveOnce(prep.input, undefined, ac.signal);
      })
      .then(
        (result) => {
          if (!ac.signal.aborted) setSolved({ key: solveKey, status: "done", result });
        },
        (e) => {
          if (!ac.signal.aborted) setSolved({ key: solveKey, status: "error", error: e instanceof Error ? e.message : String(e) });
        },
      );
    return () => ac.abort();
  }, [solveKey]);
  const resultB = w.kind === "study" ? (runB?.status === "running" && runB.preview ? undefined : runB?.result) : solved?.key === solveKey && solved.status === "done" ? solved.result : undefined;
  useEffect(() => {
    useCompare.setState({ result: resultB ?? null });
  }, [resultB]);
  useEffect(() => () => useCompare.setState({ result: null }), []);

  const ovB = useRef<ResultsOverlay | null>(null);
  useEffect(() => {
    if (!b || !resultB) return;
    const design = shownModel;
    const carried = design ? followers(design, resultB, (p) => shownMeshes?.get(p.hash)?.bbox) : [];
    const o = new ResultsOverlay(resultB, theme, carried.length ? { followers: carried, pose: (m) => b.setPose(m) } : undefined);
    ovB.current = o;
    compareLink.b = o;
    b.addOverlay(o);
    return () => {
      b.removeOverlay(o);
      o.dispose();
      if (ovB.current === o) ovB.current = null;
      if (compareLink.b === o) compareLink.b = null;
    };
    // the parts it carries are worked out once per result
  }, [b, resultB, theme]);

  const picked = useAnalysis((s) => s.field);
  const deform = useAnalysis((s) => s.deform);
  const trueScale = useAnalysis((s) => s.trueScale);
  const animate = useAnalysis((s) => s.animate);
  const fieldA = resultA ? fieldFor(resultA, picked) : null;
  const fieldB = resultB ? fieldFor(resultB, picked) : null;
  const together = !!resultA && !!resultB && fieldA === fieldB;
  const specB = (w.kind === "study" ? model : built?.model)?.analyses.find((a): a is StructuralSpec => a.kind === "structural" && a.label === (w.kind === "study" ? w.label : shownA));
  useEffect(() => {
    if (!resultB || !fieldB) return;
    // both drawn on one colour scale, and bent by the same amount, so a difference in colour or shape is a real one
    const scale = resultA && together ? sharedDeform(resultA, resultB, deform, trueScale) : deformScale(resultB, deform, trueScale);
    ovB.current?.configure({ field: fieldB, scale, animate: animate && !reduceMotion, safetyTarget: specB?.safety ?? 2, mode: null, range: together ? sharedRange(resultA!, resultB, fieldB) : undefined });
    b?.invalidate();
  }, [b, resultA, resultB, fieldB, together, deform, trueScale, animate, reduceMotion, specB?.safety, theme]);

  // ---- the probe here, read on both halves ----
  const [probe, setProbe] = useState<Probe | null>(null);
  useEffect(() => {
    if (!b || !resultB) return;
    const el = b.renderer.domElement;
    let pending: PointerEvent | null = null;
    const clear = () => {
      setProbe(null);
      compareLink.markA?.(null);
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons) return clear();
      if (!pending)
        requestAnimationFrame(() => {
          const ev = pending;
          pending = null;
          const o = ovB.current;
          if (!ev || !o) return;
          const hit = o.probe(b.raycasterAt(ev.clientX, ev.clientY), b.activeSection());
          if (!hit) return clear();
          const rect = el.getBoundingClientRect();
          const a = compareLink.a;
          const rest = o.restPoint(hit.point);
          const part = hit.part.replace(/, inside$/, "");
          const va = together && a && a.hasPart(part) ? a.valueAtRest(rest) : null;
          const span = together && resultA ? ((r) => r[1] - r[0])(sharedRange(resultA, resultB, hit.field)) : undefined;
          setProbe({
            x: ev.clientX - rect.left,
            y: ev.clientY - rect.top,
            text: formatValue(hit.field, hit.value, resultB),
            part: hit.part,
            other: va === null ? undefined : `${besideWords(va, hit.value, span)} (${formatValue(hit.field, va, resultA)})`,
            flip: ev.clientX - rect.left > rect.width * 0.55,
          });
          compareLink.markA?.(va !== null && a ? a.drawnPoint(rest) : null);
        });
      pending = e;
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", clear);
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", clear);
      clear();
    };
  }, [b, resultA, resultB, together]);

  // ---- a mark here where the probe over the left half is ----
  const [mark, setMark] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!b) return;
    compareLink.markB = (p) => {
      if (!p) return setMark(null);
      const s = b.toScreen([p.x, p.y, p.z]);
      setMark(s.front ? { x: s.x, y: s.y } : null);
    };
    return () => {
      compareLink.markB = null;
      setMark(null);
    };
  }, [b]);

  // ---- what this half shows, in words ----
  const failingNow = report ? report.items.filter((i) => i.status === "fail").length : undefined;
  let status = "";
  if (w.kind === "study") {
    if (model && !model.analyses.some((a) => a.kind === "structural" && a.label === w.label)) status = `The design has no study called “${w.label}” now.`;
    else if (!runB) status = "This study has not run yet.";
    else if (runB.status === "error") status = "This study could not be solved.";
    else if (!resultB) status = runB.status === "idle" ? "This study has not run yet." : "Solving…";
    else if (runB.stale || runB.status === "running" || runB.status === "waiting") status = "Solving again for the latest change…";
    else if (!together && resultA) status = "Drawn in its own field: the two studies have different results to show.";
  } else if (built?.status === "building") status = `${built.stage}…`;
  else if (built?.status === "error") status = built.error ?? "This version could not be built.";
  else if (built?.status === "ready") {
    const n = changes.length;
    const parts = n === 0 ? "No part differs" : `${n} part${n === 1 ? "" : "s"} differ${n === 1 ? "s" : ""}`;
    const f = built.failing;
    const checks = f === undefined ? "" : f === failingNow ? (f ? `, ${f} check${f === 1 ? "" : "s"} failing, as now` : ", no checks failing, as now") : `, ${f || "no"} check${f === 1 ? "" : "s"} failing (${failingNow ?? "?"} now)`;
    const study = !shownA ? "" : solved?.status === "solving" ? `. Solving ${shownA} on it…` : solved?.status === "error" ? `. ${solved.error}` : "";
    status = `${parts}${checks}${study}`;
  }

  return (
    <>
      <div className="cmp-host" ref={host} />
      <PickWith w={w} />
      {status && <div className={`cmp-status ${built?.status === "error" || solved?.status === "error" ? "bad" : ""}`}>{status}</div>}
      {(built?.status === "building" || solved?.status === "solving" || (w.kind === "study" && runB && !resultB && runB.status !== "error" && runB.status !== "idle")) && <span className="spinner cmp-spin" aria-hidden="true" />}
      {mark && <span className="cmp-mark" style={{ left: mark.x, top: mark.y }} aria-hidden="true" />}
      {probe && (
        <div className="res-probe cmp-probe" style={probe.flip ? { right: `calc(100% - ${probe.x - 14}px)`, top: probe.y + 12 } : { left: probe.x + 14, top: probe.y + 12 }}>
          <b>{probe.text}</b> <span>{probe.part}</span>
          {probe.other && <div className="cmp-probe-other">{probe.other}</div>}
        </div>
      )}
    </>
  );
}

/** What the right half shows, and the choice of what else to set beside the design. */
function PickWith({ w }: { w: CompareWith }) {
  const { model, source } = useRealModel();
  const versions = useProject((s) => s.versions);
  const project = useProject((s) => s.current);
  const shown = useAnalysis((s) => s.shown);
  const studies = useMemo(() => (model?.analyses ?? []).filter((a): a is StructuralSpec => a.kind === "structural").map((a) => a.label), [model]);
  // the open branch's own line, newest first
  const recent = useMemo(() => [...branchVersions({ current: project, versions })].sort((x, y) => y.ts - x.ts).filter((v) => v.source !== source).slice(0, 10), [versions, project, source]);
  const alts = alternatives(source);
  const label = w.label;
  return (
    <div className="cmp-label right">
      <span className="cmp-side">B</span>
      <Menu
        className="cmp-pick"
        width={300}
        align="right"
        trigger={(open, toggle) => (
          <button className={`cmp-pick-btn ${open ? "open" : ""}`} onClick={toggle} aria-label={`Showing ${label}: choose what to compare with`} data-tip="Choose what to set beside the design">
            <span className="cmp-what">{w.kind === "design" ? (w.version ? "Version" : "Alternative") : "Study"}</span>
            <span className="cmp-study">{label}</span>
            <Icon.ChevronDown size={12} />
          </button>
        )}
      >
        {(close) => {
          const pick = (x: CompareWith) => {
            compareWith(x);
            close();
          };
          return (
            <>
              {studies.length > 1 && <div className="menu-label">Another study of the design</div>}
              {studies.length > 1 &&
                studies
                  .filter((s) => s !== shown)
                  .map((s) => (
                    <MenuItem key={`s:${s}`} icon={<Icon.Stress size={13} />} hint={sameWith(w, { kind: "study", label: s }) ? "shown" : undefined} onClick={() => pick({ kind: "study", label: s })}>
                      {s}
                    </MenuItem>
                  ))}
              {alts.length > 0 && <div className="menu-label">Alternatives Claude compared</div>}
              {alts.map((a) => (
                <MenuItem key={`a:${a.label}`} icon={<Icon.Sparkle size={13} />} hint={sameWith(w, { kind: "design", label: a.label, source: a.source }) ? "shown" : undefined} onClick={() => pick({ kind: "design", label: a.label, source: a.source })}>
                  {a.label}
                </MenuItem>
              ))}
              {recent.length > 0 && <div className="menu-label">An earlier version</div>}
              {recent.map((v) => (
                <MenuItem key={`v:${v.id}`} icon={<Icon.History size={13} />} hint={sameWith(w, versionWith(v)) ? "shown" : timeAgo(v.ts)} onClick={() => pick(versionWith(v))}>
                  {v.message || "A version"}
                </MenuItem>
              ))}
              <div className="menu-sep" />
              <MenuItem icon={<Icon.X size={13} />} onClick={() => (close(), stopComparing())}>
                Back to one view
              </MenuItem>
            </>
          );
        }}
      </Menu>
      <button className="icon-btn sm cmp-close" onClick={stopComparing} aria-label="Back to one view" data-tip="Back to one view">
        <Icon.X size={13} />
      </button>
    </div>
  );
}
