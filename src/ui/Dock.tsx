// The bottom dock. It opens on the overview (status, brief, the design at a
// glance, the selected part and recent changes); the brief, checks, analysis,
// build and simulate (for machines and scenarios), the parts list and the
// graph sit next to it, and design.kerf sits at the end of the row as the
// file behind it all, one click (or C) away. Features add a tab with an
// entry in DOCK_TABS, the way they add left-panel tabs through LEFT_TABS.
//
// The dock is the bottom area of the workspace's layout (app/panels): its tabs
// can be pulled out to float or docked elsewhere, and other panels docked here.

import { useEffect, useRef, type ReactNode } from "react";
import { useDesign } from "../core/engine";
import { useView } from "../app/view";
import { CodeEditor } from "./CodeEditor";
import { ChecksPanel } from "./ChecksPanel";
import { AnalysisPanel } from "./AnalysisPanel";
import { useAnalysis } from "../analysis/runtime";
import { useAirflow } from "../analysis/aeroRuntime";
import { GraphView } from "./GraphView";
import { BomTable } from "./BomTable";
import { BriefPanel, briefOf } from "./BriefPanel";
import { Overview, OverviewGlyph } from "./Overview";
import { BIcon } from "./briefIcons";
import { openAssumptions } from "../core/brief";
import { MachinePanel, MachinePrep } from "./MachinePanel";
import { PanelPrep } from "./PanelPrep";
import { WiringTab } from "./wiring/WiringTab";
import { useHarness } from "../machine/harness/runtime";
import { SimPanel } from "./sim/SimPanel";
import { MakePanel } from "./make/MakePanel";
import { useSim } from "../sim/runtime";
import { Icon } from "./icons";
import { Slide } from "./common";
import { AppsPanel } from "./apps/AppsPanel";
import { AppGlyph } from "./apps/actions";
import { lineCol } from "../lang/lexer";
import { ScriptGlyph, ScriptsPanel } from "./scripts/ScriptsPanel";
import { useScripts } from "../scripts/runtime";
import { useProject } from "../app/project";
import { panelDef, useAreaIds } from "./panelDefs";
import { PanelCount, PanelFrame } from "./FloatPanels";
import { openPanelMenu, tabPointerDown } from "./panelDrag";

export interface DockTabDef {
  id: string;
  label: string;
  icon: ReactNode;
  /** badge after the label: a count and its tone */
  useBadge?: () => { count?: number; tone?: "fail" | "warn" } | null;
  /** hide the tab when this returns false (a hook) */
  useShown?: () => boolean;
  Body: () => JSX.Element | null;
  /** the source file: drawn as a file tab at the end of the row and kept mounted so the editor keeps its state */
  file?: boolean;
}

function useBriefBadge() {
  const report = useDesign((s) => s.report);
  const model = useDesign((s) => s.model);
  const briefFails = report?.items.filter((i) => i.category === "brief" && i.status === "fail").length ?? 0;
  const toConfirm = openAssumptions(briefOf(model)).length;
  if (briefFails) return { count: briefFails, tone: "fail" as const };
  return toConfirm ? { count: toConfirm, tone: "warn" as const } : null;
}

function useChecksBadge() {
  const report = useDesign((s) => s.report);
  if (!report) return null;
  return report.counts.fail ? { count: report.counts.fail, tone: "fail" as const } : { count: report.counts.pass };
}

function useCodeBadge() {
  const errors = useDesign((s) => s.model?.diagnostics.filter((d) => d.severity === "error").length ?? 0);
  return errors ? { count: errors, tone: "fail" as const } : null;
}

function useAnalysisBadge() {
  const analyses = useDesign((s) => s.model?.analyses.length ?? 0);
  const fails = useDesign((s) => s.report?.items.filter((i) => i.category === "analysis" && i.status === "fail").length ?? 0);
  if (!analyses) return null;
  return fails ? { count: fails, tone: "fail" as const } : { count: analyses };
}

const busy = (runs: Map<string, { status: string }>) => [...runs.values()].some((r) => r.status === "running" || r.status === "waiting");

/** the analysis tab's icon turns into a spinner while a strength or airflow analysis runs */
function AnalysisIcon() {
  const analysing = useAnalysis((s) => busy(s.runs));
  const blowing = useAirflow((s) => busy(s.runs));
  return analysing || blowing ? <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} /> : <Icon.Stress size={13} />;
}

function useBuildBadge() {
  const fails = useDesign((s) => s.report?.items.filter((i) => i.status === "fail" && (i.category === "electrical" || i.category === "engineering")).length ?? 0);
  return fails ? { count: fails, tone: "fail" as const } : null;
}

const useIsMachine = () => useDesign((s) => !!s.model?.machine);

/** the wiring tab shows for a machine with wires */
const useHasWires = () => useDesign((s) => !!s.model?.machine && s.model.machine.wires.length + s.model.machine.nets.length > 0);

/** what the wiring checks found on the cables and plugs */
function useWiringBadge() {
  const cables = useHarness((s) => s.harness?.wires.length ?? 0);
  const fails = useDesign((s) => s.report?.items.filter((i) => i.id.startsWith("wiring:") && i.status === "fail").length ?? 0);
  if (fails) return { count: fails, tone: "fail" as const };
  return cables ? { count: cables } : null;
}

function useSimBadge() {
  const scenarios = useDesign((s) => s.model?.scenarios?.length ?? 0);
  const fails = useDesign((s) => s.report?.items.filter((i) => i.category === "simulation" && i.status === "fail").length ?? 0);
  if (!scenarios) return null;
  return fails ? { count: fails, tone: "fail" as const } : { count: scenarios };
}

/** the simulate tab's icon turns into a spinner while a scenario runs */
function SimIcon() {
  const simulating = useSim((s) => [...s.runs.values()].some((r) => r.status === "running" || r.status === "waiting"));
  return simulating ? <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} /> : <Icon.Flask size={13} />;
}

const useHasMadeParts = () => useDesign((s) => !!s.model?.parts.some((p) => p.kind === "part" && !p.imported));

/** apps are for machines (they talk to the firmware), or any design that has one */
const useHasApps = () => useDesign((s) => !!s.model?.machine || !!s.model?.apps?.length);

function useAppsBadge() {
  const n = useDesign((s) => s.model?.apps?.length ?? 0);
  return n ? { count: n } : null;
}

const useHasSims = () => useDesign((s) => !!s.model?.machine || !!s.model?.scenarios?.length);

/** scripts show once the design has one, or the tab was opened (from Find or the Tools menu) */
function useHasScripts() {
  const n = useProject((s) => s.current?.scripts?.length ?? 0);
  const opened = useScripts((s) => s.opened);
  return n > 0 || opened;
}

function useScriptsBadge() {
  const n = useProject((s) => s.current?.scripts?.length ?? 0);
  const fails = useScripts((s) => (s.checks ? Object.values(s.checks.byScript).reduce((k, r) => k + r.checks.filter((c) => c.status === "fail").length + (r.error ? 1 : 0), 0) : 0));
  if (fails) return { count: fails, tone: "fail" as const };
  return n ? { count: n } : null;
}

/** the scripts tab's icon turns into a spinner while a script runs */
function ScriptsIcon() {
  const running = useScripts((s) => !!s.running);
  return running ? <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} /> : <ScriptGlyph size={13} />;
}

export const DOCK_TABS: DockTabDef[] = [
  { id: "overview", label: "overview", icon: <OverviewGlyph size={13} />, Body: Overview },
  { id: "brief", label: "brief", icon: <BIcon.Brief size={13} />, useBadge: useBriefBadge, Body: BriefPanel },
  { id: "checks", label: "checks", icon: <Icon.Shield size={13} />, useBadge: useChecksBadge, Body: ChecksPanel },
  { id: "analysis", label: "analysis", icon: <AnalysisIcon />, useBadge: useAnalysisBadge, Body: AnalysisPanel },
  { id: "wiring", label: "wiring", icon: <Icon.Plug size={13} />, useBadge: useWiringBadge, useShown: useHasWires, Body: WiringTab },
  { id: "build", label: "build", icon: <Icon.Wrench size={13} />, useBadge: useBuildBadge, useShown: useIsMachine, Body: MachinePanel },
  { id: "sim", label: "simulate", icon: <SimIcon />, useBadge: useSimBadge, useShown: useHasSims, Body: SimPanel },
  { id: "apps", label: "apps", icon: <AppGlyph size={13} />, useBadge: useAppsBadge, useShown: useHasApps, Body: AppsPanel },
  { id: "make", label: "make", icon: <Icon.Factory size={13} />, useShown: useHasMadeParts, Body: MakePanel },
  { id: "bom", label: "parts list", icon: <Icon.List size={13} />, Body: BomTable },
  { id: "graph", label: "graph", icon: <Icon.Graph size={13} />, Body: GraphView },
  { id: "scripts", label: "scripts", icon: <ScriptsIcon />, useBadge: useScriptsBadge, useShown: useHasScripts, Body: ScriptsPanel },
  { id: "code", label: "design.kerf", icon: <Icon.Code size={13} />, useBadge: useCodeBadge, Body: () => null, file: true },
];

/** A panel's tab in the dock's row (or the row beside the chat): pulled out of the row it floats, right-click offers every place it can go. */
export function TabButton({ id, active, onClick, movable = true, layoutId = "dock-tab" }: { id: string; active: boolean; onClick: () => void; movable?: boolean; layoutId?: string }) {
  const t = panelDef(id)!;
  const ref = useRef<HTMLButtonElement>(null);
  // a tab opened from elsewhere (Find, a button) scrolls into the row's view: once the frame showing its panel is
  // drawn, when the page's layout is already worked out (asked for at once, it made the click lay out the new panel
  // there and then: 70 ms for the robot dog's checks)
  useEffect(() => {
    if (!active) return;
    let t = 0;
    const raf = requestAnimationFrame(() => (t = window.setTimeout(() => ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" }))));
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [active]);
  return (
    <button
      ref={ref}
      role="tab"
      aria-selected={active}
      data-tab={t.id}
      className={`tab ${t.file ? "file-tab" : ""} ${active ? "active" : ""}`}
      onClick={onClick}
      onPointerDown={movable ? (e) => tabPointerDown(e, id) : undefined}
      onContextMenu={
        movable
          ? (e) => {
              e.preventDefault();
              openPanelMenu({ x: e.clientX, y: e.clientY }, id);
            }
          : undefined
      }
    >
      {t.icon}
      {t.label}
      <PanelCount def={t} />
      {active && <Slide id={layoutId} className="tab-line" as="div" />}
    </button>
  );
}

export function Dock({ projectKey, homeOnly = false }: { projectKey: string; homeOnly?: boolean }) {
  const tab = useView((s) => s.dockTab);
  const open = useView((s) => s.dockOpen);
  const model = useDesign((s) => s.model);
  const source = useDesign((s) => s.source);
  const errors = model?.diagnostics.filter((d) => d.severity === "error") ?? [];
  // the panels the layout docks here (on a phone, the dock's own)
  const ids = useAreaIds("bottom", homeOnly);
  const current = ids.includes(tab) ? tab : ids.includes("overview") ? "overview" : ids[0];
  const set = (t: string) => useView.setState({ dockTab: t, dockOpen: true });
  const main = ids.filter((id) => !panelDef(id)?.file);
  const files = ids.filter((id) => panelDef(id)?.file);
  const def = current ? panelDef(current) : undefined;
  const hasCode = ids.includes("code");
  const click = (id: string) => (current === id && open ? useView.setState({ dockOpen: false }) : set(id));
  // the code editor, once made, stays when the dock folds (hidden, as behind another tab): making it again on the
  // robot dog's code was 13 ms of every unfolding, and it keeps its own undo history and place
  const editorMade = useRef(open);
  if (open) editorMade.current = true;
  const keepEditor = hasCode && editorMade.current;
  return (
    <div className="dock" data-area={homeOnly ? undefined : "bottom"}>
      {!homeOnly && <MachinePrep />}
      {!homeOnly && <PanelPrep />}
      <div className="dock-head">
        <div className="tabs" role="tablist">
          {main.map((id) => (
            <TabButton key={id} id={id} active={current === id && open} onClick={() => click(id)} movable={!homeOnly} />
          ))}
        </div>
        <div className="grow" />
        {current === "code" && open && errors[0] && (
          <button className="btn ghost sm dock-error" onClick={() => useView.setState({ reveal: { span: { start: errors[0].start, end: errors[0].end }, nonce: Date.now() } })}>
            <Icon.Alert size={13} /> line {lineCol(source, errors[0].start).line}: {errors[0].message.slice(0, 70)}
          </button>
        )}
        <div className="tabs file-tabs" role="tablist">
          {files.map((id) => (
            <TabButton key={id} id={id} active={current === id && open} onClick={() => click(id)} movable={!homeOnly} />
          ))}
        </div>
        <button className="icon-btn sm" style={{ alignSelf: "center" }} onClick={() => useView.setState({ dockOpen: !open })} aria-label={open ? "Collapse panel" : "Expand panel"} data-tip={open ? "Collapse" : "Expand"}>
          <span style={{ transform: open ? "rotate(0)" : "rotate(180deg)", display: "inline-grid", transition: "transform .2s" }}>
            <Icon.ChevronDown size={14} />
          </span>
        </button>
      </div>
      {(open || keepEditor) && (
        <div className="dock-body" style={open ? undefined : { display: "none" }}>
          {keepEditor && (
            <div className={`dock-file ${open && current === "code" ? "shown" : ""}`} style={{ display: open && current === "code" ? "block" : "none", position: "absolute", inset: 0 }}>
              <CodeEditor key={projectKey} shown={open && current === "code"} />
            </div>
          )}
          {open && def && !def.file && (
            <div key={current} className="dock-pane">
              {def.home === "bottom" ? <def.Body filter="" /> : <PanelFrame def={def} />}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
