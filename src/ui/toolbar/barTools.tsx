// What each tool on the bar over the 3D view does (app/toolbar.ts lists the tools and lays the bar out): its picture,
// whether it is on, why it can't be used just now, and what it runs. The bar's buttons, its keys, the next-step slot
// and the find palette all run a tool through here, so it behaves the same whichever way it is reached.

import { useMemo, type ReactNode } from "react";
import { sendMessage, useChat } from "../../ai/chat";
import { usePlan } from "../../ai/plan";
import { useAgents, isLive } from "../../agents/progress";
import { useDesign } from "../../core/engine";
import { turns } from "../../core/model";
import { hasFitting } from "../../analysis/fitting";
import { requestCamera, useView } from "../../app/view";
import { updateSettings, useSettings } from "../../app/settings";
import { usePicks, toggleBox } from "../../app/picks";
import { useModelTool, setToolForm, type ToolId } from "../../app/modelTool";
import { panelVisible, usePanels } from "../../app/panels";
import { BAR_BY_ID, barActions, noteUse, setMode, toolFromText, useBar, type Mode } from "../../app/toolbar";
import { closeDrawings, openDrawings, useDrawings } from "../../drawing/engine";
import { openCam, closeCam, useCam } from "../../cam/job";
import { openFilmMaker, useFilm } from "../../film/store";
import { insertDxfIntoSketch, pickDxf } from "../../app/dxf";
import { Icon } from "../icons";
import { T } from "../sketch/glyphs";
import { exitSketch, setTool, startPicking, useSketch, type SketchTool } from "../sketch/session";
import { FIX_IT_UP, MAKE_BUILDABLE } from "../ModelTools";
import { apiKeyNow, useApiKey } from "../ChatPanel";
import { toggleMarkup, useMarkup } from "../Markup";
import { toggleWiring, useWiringView } from "../wiringView";
import { toggleLetGo, useLetGo } from "../letGoView";
import { playFitting, useFitView } from "../FitLayer";
import { togglePmi, usePmiView } from "../PmiLayer";
import { RulerIcon, toggleMeasure, useMeasure } from "../viewport/MeasureTool";
import { FilterIcon, startMatePick, useMatePick } from "../viewport/PickLayer";
import { toggleHandles, useHandles } from "../viewport/HandlesLayer";
import { openSchematic } from "../MachinePanel";
import { openSimulation } from "../sim/simUi";
import { openPrintPlates } from "../make/MakePanel";
import { toast } from "../../app/ui";

/** What the bar's buttons need to know about Kerf now: what is on, what there is, what is picked. */
export interface BarFacts {
  tool: ToolId | null;
  inSketch: boolean;
  picking: boolean;
  skTool: SketchTool;
  construction: boolean;
  feature: boolean;
  /** closed regions in the open sketch */
  regions: number;
  section: boolean;
  explode: boolean;
  xray: boolean;
  isolate: boolean;
  playing: boolean;
  turntable: boolean;
  /** parts selected */
  selected: number;
  solo: boolean;
  mate: boolean;
  fitting: boolean;
  letgo: boolean;
  wiring: boolean;
  measure: boolean;
  pmi: boolean;
  filter: string;
  box: boolean;
  markup: boolean;
  photoreal: boolean;
  drawings: boolean;
  handles: boolean;
  cam: boolean;
  film: boolean;
  /** the panels the bar opens that can be seen now */
  panels: ReadonlySet<string>;
  parts: number;
  ownParts: number;
  hasMotion: boolean;
  canFit: boolean;
  hasWires: boolean;
  isMachine: boolean;
  hasSims: boolean;
  hasKey: boolean;
  /** Claude is busy with the design */
  working: boolean;
  edges: number;
  faces: number;
  /** the tool the next unfinished step of Claude's plan is about */
  plan: string | null;
}

/** The panels some tools open (their ids in the dock and panel layouts). */
const PANEL_OF: Record<string, string> = { wires: "wiring", electronics: "build", analyses: "analysis", checks: "checks", made: "make", bom: "bom", sims: "sim" };
const PANELS = [...new Set(Object.values(PANEL_OF))];

/** Kerf's state as the bar sees it, each piece read on its own so the bar redraws only when one of them changes. */
export function useBarFacts(): BarFacts {
  const tool = useModelTool((s) => s.tool);
  const inSketch = useSketch((s) => !!s.active);
  const picking = useSketch((s) => s.picking);
  const skTool = useSketch((s) => s.tool);
  const construction = useSketch((s) => s.construction);
  const feature = useSketch((s) => !!s.feature);
  const active = useSketch((s) => s.active);
  const regions = useDesign((s) => (active ? (s.model?.sketches.find((k) => k.name === active)?.profile.regions.length ?? 0) : 0));
  const section = useView((s) => s.section.on);
  const explode = useView((s) => s.explode > 0);
  const xray = useView((s) => s.xray);
  const isolate = useView((s) => s.isolate);
  const playing = useView((s) => s.playing);
  const turntable = useView((s) => s.turntable);
  const selected = useView((s) => s.selected.length);
  const solo = useView((s) => s.soloGroups.length > 0);
  const mate = useMatePick((s) => s.on);
  const fitting = useFitView((s) => s.on);
  const letgo = useLetGo((s) => s.on);
  const wiring = useWiringView((s) => s.on);
  const measure = useMeasure((s) => s.on);
  const pmi = usePmiView((s) => s.on);
  const filter = usePicks((s) => s.filter);
  const box = usePicks((s) => s.box);
  const edges = usePicks((s) => s.picks.filter((p) => p.kind === "edge").length);
  const faces = usePicks((s) => s.picks.filter((p) => p.kind === "face").length);
  const markup = useMarkup((s) => s.on);
  const photoreal = useSettings((s) => s.photoreal);
  const drawings = useDrawings((s) => s.open);
  const handles = useHandles((s) => s.on);
  const cam = useCam((s) => s.open);
  const film = useFilm((s) => s.open);
  // which of the bar's panels show: the layout's places and the dock's tab
  const layoutKey = usePanels((s) => s.layouts[s.task]);
  const viewKey = useView((s) => `${s.leftTab}|${s.dockTab}|${s.dockOpen}`);
  const shownKey = useMemo(() => PANELS.filter((id) => panelVisible(id)).join(","), [layoutKey, viewKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const panels = useMemo(() => new Set(shownKey ? shownKey.split(",") : []), [shownKey]);
  const model = useDesign((s) => s.model);
  const facts = useMemo(() => {
    const parts = model?.parts.length ?? 0;
    return {
      parts,
      ownParts: model?.parts.filter((p) => p.kind === "part" && !p.imported).length ?? 0,
      hasMotion: !!model?.parts.some((p) => turns(p.motion)),
      canFit: !!model && hasFitting(model),
      hasWires: !!model?.machine && model.machine.wires.length + model.machine.nets.length > 0,
      isMachine: !!model?.machine,
      hasSims: !!model?.machine || !!model?.scenarios?.length,
    };
  }, [model]);
  const hasKey = !!useApiKey();
  const busy = useChat((s) => s.busy);
  const building = useAgents((s) => isLive(s.run));
  // the next step of Claude's plan left to do, once Claude has stopped
  const planStep = usePlan((s) => s.steps.find((x) => x.status === "todo" || x.status === "doing")?.title ?? "");
  const plan = busy ? null : toolFromText(planStep);
  return {
    tool,
    inSketch,
    picking,
    skTool,
    construction,
    feature,
    regions,
    section,
    explode,
    xray,
    isolate,
    playing,
    turntable,
    selected,
    solo,
    mate,
    fitting,
    letgo,
    wiring,
    measure,
    pmi,
    filter,
    box,
    markup,
    photoreal,
    drawings,
    handles,
    cam,
    film,
    panels,
    ...facts,
    hasKey,
    working: busy || building,
    edges,
    faces,
    plan,
  };
}

type IconFn = (size: number, f: BarFacts) => ReactNode;

/** A menu a tool opens instead of running (ToolBar.tsx draws each). */
export type BarMenu = "camera" | "look" | "export" | "groups" | "filter" | "analysis";

interface ToolUi {
  icon: IconFn;
  /** shown pressed: its tool, view or panel is on */
  on?: (f: BarFacts) => boolean;
  /** why it can't be used now; null when it can */
  why?: (f: BarFacts) => string | null;
  /** what a click runs (a tool with a menu opens the menu instead) */
  run?: () => void;
  menu?: BarMenu;
  /** a setting that is on most of the time: shown with its icon lit, not as a pressed button */
  quiet?: boolean;
}

const ic =
  (C: (p: { size?: number }) => ReactNode): IconFn =>
  (size) => <C size={size} />;

const MODEL_TOOLS: ToolId[] = ["box", "cylinder", "hole", "fillet", "chamfer", "shell", "move", "rotate", "copy", "pattern", "mirror", "subtract", "delete"];

/** Opens a modelling tool, or closes it when it is the one open (its panel and the preview on the model). */
function modelTool(id: ToolId) {
  const s = useModelTool.getState();
  if (s.tool === id) return useModelTool.setState({ tool: null });
  // a copy goes beside the original unless an offset is given; a move needs one
  if (id === "copy") setToolForm({ dx: 0, dy: 0, dz: 0 });
  if (id === "move" && !(s.form.dx || s.form.dy || s.form.dz)) setToolForm({ dz: 10 });
  useModelTool.setState({ tool: id });
}

const noParts = (f: BarFacts) => (f.parts ? null : "Nothing in the design yet");
const needsParts = (f: BarFacts) => (f.parts ? null : "Add a part first: a box, a cylinder or a sketch");
const claude = (f: BarFacts) => (!f.hasKey ? "Add a Claude key in Settings to use this" : f.working ? "Claude is working on the design" : f.parts ? null : "Nothing to work on yet");
const panelOn = (id: string) => (f: BarFacts) => f.panels.has(PANEL_OF[id]);
const show = (dockTab: string) => () => useView.setState({ dockTab, dockOpen: true });
const sk = (tool: SketchTool, glyph: (p: { size?: number }) => ReactNode): ToolUi => ({ icon: ic(glyph), on: (f) => f.skTool === tool, run: () => setTool(tool) });

/** Every tool on the bar: its picture, when it is on, why not, and what it runs. */
export const TOOL_UI: Record<string, ToolUi> = {
  // ---- design ----
  "sketch.new": { icon: ic(T.Sketch), on: (f) => f.inSketch || f.picking, run: () => (useSketch.getState().active || useSketch.getState().picking ? exitSketch() : startPicking()) },
  box: { icon: ic(Icon.Box), on: (f) => f.tool === "box", run: () => modelTool("box") },
  cylinder: { icon: ic(Icon.Cylinder), on: (f) => f.tool === "cylinder", run: () => modelTool("cylinder") },
  hole: { icon: ic(Icon.Hole), on: (f) => f.tool === "hole", why: needsParts, run: () => modelTool("hole") },
  fillet: { icon: ic(Icon.Fillet), on: (f) => f.tool === "fillet", why: needsParts, run: () => modelTool("fillet") },
  chamfer: { icon: ic(Icon.Chamfer), on: (f) => f.tool === "chamfer", why: needsParts, run: () => modelTool("chamfer") },
  shell: { icon: ic(Icon.Shell), on: (f) => f.tool === "shell", why: needsParts, run: () => modelTool("shell") },
  move: { icon: ic(Icon.Move), on: (f) => f.tool === "move", why: needsParts, run: () => modelTool("move") },
  rotate: { icon: ic(Icon.Refresh), on: (f) => f.tool === "rotate", why: needsParts, run: () => modelTool("rotate") },
  copy: { icon: ic(Icon.Copy), on: (f) => f.tool === "copy", why: needsParts, run: () => modelTool("copy") },
  pattern: { icon: ic(Icon.Pattern), on: (f) => f.tool === "pattern", why: needsParts, run: () => modelTool("pattern") },
  mirror: { icon: ic(Icon.Mirror), on: (f) => f.tool === "mirror", why: needsParts, run: () => modelTool("mirror") },
  handles: {
    icon: (size) => <HandlesIcon size={size} />,
    on: (f) => f.handles,
    quiet: true,
    why: needsParts,
    run: () => {
      toggleHandles();
      toast({ kind: "info", title: useHandles.getState().on ? "Handles on: select a part to move, turn or pull its sizes" : "Handles off" }, 2000);
    },
  },
  subtract: { icon: ic(Icon.Subtract), on: (f) => f.tool === "subtract", why: (f) => (f.parts > 1 ? null : "Needs two parts: the one to cut from, and the one to cut out"), run: () => modelTool("subtract") },
  delete: { icon: ic(Icon.Trash), on: (f) => f.tool === "delete", why: needsParts, run: () => modelTool("delete") },
  fixup: { icon: ic(Icon.Wand), why: claude, run: () => void sendMessage(FIX_IT_UP, { design: true }) },
  buildable: { icon: ic(Icon.Wrench), why: claude, run: () => void sendMessage(MAKE_BUILDABLE, { design: true }) },

  // ---- sketch ----
  "sk.select": sk("select", T.Pointer),
  "sk.line": sk("line", T.Line),
  "sk.rect": sk("rect", T.Rect),
  "sk.crect": sk("crect", T.RectCenter),
  "sk.rect3": sk("rect3", T.Rect3),
  "sk.circle": sk("circle", T.Circle),
  "sk.ellipse": sk("ellipse", T.Ellipse),
  "sk.arc": sk("arc", T.Arc),
  "sk.spline": sk("spline", T.Spline),
  "sk.slot": sk("slot", T.Slot),
  "sk.polygon": sk("polygon", T.Polygon),
  "sk.point": sk("point", T.Point),
  "sk.text": sk("text", T.Text),
  "sk.dimension": sk("dimension", T.Dim),
  "sk.trim": sk("trim", T.Trim),
  "sk.extend": sk("extend", T.Extend),
  "sk.fillet": sk("fillet", T.Fillet),
  "sk.chamfer": sk("chamfer", T.Chamfer),
  "sk.offset": sk("offset", T.Offset),
  "sk.mirror": sk("mirror", T.Mirror),
  "sk.pattern": sk("pattern", T.Pattern),
  "sk.project": sk("project", T.Project),
  "sk.insert": { icon: ic(T.Insert), run: () => pickDxf((file) => void insertDxfIntoSketch(file)) },
  "sk.construction": { icon: ic(T.Construction), on: (f) => f.construction, run: () => useSketch.setState((s) => ({ construction: !s.construction })) },
  "sk.extrude": { icon: (size) => <ExtrudeIcon size={size} />, on: (f) => f.feature, why: (f) => (f.regions ? null : "Close the outline first: lines that meet, a circle, a slot"), run: () => useSketch.setState((s) => ({ feature: !s.feature })) },
  "sketch.finish": { icon: ic(Icon.Check), run: () => exitSketch() },

  // ---- assemble ----
  mate: { icon: (size) => <MateIcon size={size} />, on: (f) => f.mate, why: (f) => (f.parts > 1 ? null : "Needs two parts to mate"), run: () => (useMatePick.getState().on ? useMatePick.setState({ on: false }) : startMatePick()) },
  fitting: { icon: ic(Icon.Assemble), on: (f) => f.fitting, why: (f) => (f.canFit ? null : f.parts ? "No part here has a way it goes on yet: mates, screws or a fit" : "Nothing in the design yet"), run: () => (useFitView.getState().on ? useFitView.setState({ on: false }) : playFitting()) },
  groups: { icon: ic(Icon.Layers), on: (f) => f.solo, why: noParts, menu: "groups" },
  explode: { icon: ic(Icon.Explode), on: (f) => f.explode, why: (f) => (f.parts > 1 ? null : "Needs two parts or more"), run: () => useView.setState((v) => ({ explode: v.explode > 0 ? 0 : 1 })) },
  assembly: { icon: ic(Icon.Steps), why: (f) => (f.parts > 1 ? null : "Needs two parts or more"), run: () => useView.setState((v) => ({ explode: 0, assemblyRequest: v.assemblyRequest + 1 })) },
  play: { icon: (size, f) => (f.playing ? <Icon.Pause size={size} /> : <Icon.Play size={size} />), on: (f) => f.playing, why: (f) => (f.hasMotion ? null : "Nothing in this design moves"), run: () => useView.setState((v) => ({ playing: !v.playing })) },
  letgo: { icon: ic(Icon.Drop), on: (f) => f.letgo, why: noParts, run: () => toggleLetGo() },

  // ---- wire ----
  wiring: { icon: ic(Icon.Plug), on: (f) => f.wiring, why: (f) => (f.hasWires ? null : "This design has no wiring yet"), run: () => toggleWiring() },
  wires: { icon: ic(Icon.Branch), on: panelOn("wires"), why: (f) => (f.hasWires ? null : "This design has no wiring yet"), run: show("wiring") },
  schematic: { icon: (size) => <SchematicIcon size={size} />, why: (f) => (f.isMachine ? null : "No electronics in this design yet"), run: () => openSchematic() },
  electronics: { icon: ic(Icon.Chip), on: panelOn("electronics"), why: (f) => (f.isMachine ? null : "No electronics in this design yet"), run: show("build") },

  // ---- inspect ----
  section: { icon: ic(Icon.Scissors), on: (f) => f.section, why: noParts, run: () => useView.setState((v) => ({ section: { ...v.section, on: !v.section.on } })) },
  xray: { icon: ic(Icon.Xray), on: (f) => f.xray, why: noParts, run: () => useView.setState((v) => ({ xray: !v.xray })) },
  isolate: { icon: ic(Icon.Target), on: (f) => f.isolate, why: (f) => (f.selected || f.isolate ? null : "Select the parts to show first"), run: () => useView.setState((v) => ({ isolate: !v.isolate })) },
  measure: { icon: (size) => <RulerIcon size={size} />, on: (f) => f.measure, why: noParts, run: () => toggleMeasure() },
  pmi: { icon: ic(Icon.Dimension), on: (f) => f.pmi, why: noParts, run: () => togglePmi() },
  filter: { icon: (size, f) => <FilterIcon filter={f.filter as "part"} box={false} size={size} />, on: (f) => f.filter !== "part", why: noParts, menu: "filter" },
  boxselect: { icon: (size) => <FilterIcon filter="part" box size={size} />, on: (f) => f.box, why: noParts, run: () => toggleBox() },
  markup: { icon: ic(Icon.Edit), on: (f) => f.markup, why: (f) => (f.inSketch || f.picking ? "Finish the sketch to draw on the view" : null), run: () => toggleMarkup() },

  // ---- simulate ----
  sims: { icon: ic(Icon.Graph), on: panelOn("sims"), why: (f) => (f.hasSims ? null : "No simulations yet: Claude adds them to a machine, or ask for one"), run: () => openSimulation() },
  analyses: { icon: ic(Icon.Stress), on: panelOn("analyses"), run: show("analysis") },
  "analysis.add": { icon: ic(Icon.Sparkle), why: claude, menu: "analysis" },
  checks: { icon: ic(Icon.Shield), on: panelOn("checks"), run: show("checks") },

  // ---- make ----
  drawings: { icon: ic(Icon.Doc), on: (f) => f.drawings, why: (f) => (f.parts ? null : "Drawings come once there are parts"), run: () => (useDrawings.getState().open ? closeDrawings() : openDrawings()) },
  made: { icon: ic(Icon.Factory), on: panelOn("made"), why: (f) => (f.ownParts ? null : "No parts of your own to make yet"), run: show("make") },
  cam: { icon: ic(Icon.EndMill), on: (f) => f.cam, why: (f) => (f.ownParts ? null : "No parts of your own to machine yet"), run: () => (useCam.getState().open ? closeCam() : void openCam()) },
  plates: { icon: ic(Icon.Grid), why: (f) => (f.ownParts ? null : "No parts of your own to print yet"), run: () => openPrintPlates() },
  bom: { icon: ic(Icon.List), on: panelOn("bom"), run: show("bom") },
  film: { icon: ic(Icon.Film), on: (f) => f.film, why: noParts, run: () => openFilmMaker() },
  export: { icon: ic(Icon.Download), menu: "export" },

  // ---- the view ----
  camera: { icon: ic(Icon.Cube), menu: "camera" },
  fit: { icon: ic(Icon.Fit), run: () => requestCamera("fit") },
  look: { icon: ic(Icon.Sun), menu: "look" },
  photoreal: { icon: ic(Icon.Aperture), on: (f) => f.photoreal, run: () => updateSettings({ photoreal: !useSettings.getState().photoreal }) },
  turntable: { icon: ic(Icon.Orbit), on: (f) => f.turntable, why: noParts, run: () => useView.setState((v) => ({ turntable: !v.turntable })) },
};

/** What was picked when a tool was used, for the habits the next-step slot learns from. */
function pickedNow(): "edges" | "face" | "parts1" | "parts2" | null {
  const picks = usePicks.getState().picks;
  if (picks.some((p) => p.kind === "edge")) return "edges";
  if (picks.some((p) => p.kind === "face")) return "face";
  const n = useView.getState().selected.length;
  return n > 1 ? "parts2" : n === 1 ? "parts1" : null;
}

/**
 * The mode whose bar a tool is on, when the one showing isn't (it is opened from a key, the find palette or a pin).
 */
function modeFor(id: string): Mode | null {
  const t = BAR_BY_ID.get(id);
  if (!t || t.view) return null;
  const mode = useBar.getState().mode;
  return t.modes.includes(mode) ? null : t.modes[0];
}

/**
 * Runs a tool as its button does. A tool that opens something on the model (a modelling tool, a sketch, a mate)
 * brings its mode's bar up, so what is open shows pressed there; a tool with a menu opens it from its button. Returns
 * false when the tool can't be used now (and says why).
 */
export function runTool(id: string, opts: { from?: "bar" | "key" | "next" | "find" } = {}): boolean {
  const ui = TOOL_UI[id];
  const t = BAR_BY_ID.get(id);
  if (!ui || !t) return false;
  const facts = factsNow();
  const why = ui.why?.(facts) ?? null;
  if (why) {
    if (opts.from !== "bar") toast({ kind: "info", title: `${t.label}: ${why}` }, 2400);
    return false;
  }
  const wasOn = ui.on?.(facts) ?? false;
  const opens = MODEL_TOOLS.includes(id as ToolId) || id === "sketch.new" || id === "mate";
  const mode = opts.from === "bar" ? null : modeFor(id);
  if (mode && (opens || ui.menu)) setMode(mode);
  if (ui.menu) {
    // its button opens the menu: once the bar shows it
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.kb [data-kb="${id}"]`)?.click());
  } else ui.run?.();
  if (!wasOn && !t.view) noteUse(id, pickedNow());
  return true;
}

barActions.run = (id) => void runTool(id, { from: "find" });

/** The facts read once, outside React (a key press, the find palette). */
function factsNow(): BarFacts {
  const model = useDesign.getState().model;
  const v = useView.getState();
  const skS = useSketch.getState();
  const picks = usePicks.getState();
  const busy = useChat.getState().busy || isLive(useAgents.getState().run);
  const parts = model?.parts.length ?? 0;
  return {
    tool: useModelTool.getState().tool,
    inSketch: !!skS.active,
    picking: skS.picking,
    skTool: skS.tool,
    construction: skS.construction,
    feature: !!skS.feature,
    regions: skS.active ? (model?.sketches.find((k) => k.name === skS.active)?.profile.regions.length ?? 0) : 0,
    section: v.section.on,
    explode: v.explode > 0,
    xray: v.xray,
    isolate: v.isolate,
    playing: v.playing,
    turntable: v.turntable,
    selected: v.selected.length,
    solo: v.soloGroups.length > 0,
    mate: useMatePick.getState().on,
    fitting: useFitView.getState().on,
    letgo: useLetGo.getState().on,
    wiring: useWiringView.getState().on,
    measure: useMeasure.getState().on,
    pmi: usePmiView.getState().on,
    filter: picks.filter,
    box: picks.box,
    markup: useMarkup.getState().on,
    photoreal: useSettings.getState().photoreal,
    drawings: useDrawings.getState().open,
    handles: useHandles.getState().on,
    cam: useCam.getState().open,
    film: useFilm.getState().open,
    panels: new Set(PANELS.filter((id) => panelVisible(id))),
    parts,
    ownParts: model?.parts.filter((p) => p.kind === "part" && !p.imported).length ?? 0,
    hasMotion: !!model?.parts.some((p) => turns(p.motion)),
    canFit: !!model && hasFitting(model),
    hasWires: !!model?.machine && model.machine.wires.length + model.machine.nets.length > 0,
    isMachine: !!model?.machine,
    hasSims: !!model?.machine || !!model?.scenarios?.length,
    hasKey: hasKeyNow(),
    working: busy,
    edges: picks.picks.filter((p) => p.kind === "edge").length,
    faces: picks.picks.filter((p) => p.kind === "face").length,
    plan: null,
  };
}

const hasKeyNow = () => !!apiKeyNow();

// ---------- pictures Kerf's icon set has no match for ----------

const svg = (size: number, children: ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

/** a part with a size handle on each side */
export function HandlesIcon({ size = 16 }: { size?: number }) {
  return svg(
    size,
    <>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
      <circle cx="12" cy="3.2" r="1.6" fill="currentColor" />
      <circle cx="20.8" cy="12" r="1.6" fill="currentColor" />
      <path d="M12 6V4.8M18 12h1.2" />
    </>,
  );
}

/** two parts brought face to face */
export function MateIcon({ size = 16 }: { size?: number }) {
  return svg(
    size,
    <>
      <rect x="3" y="7" width="7" height="10" rx="1" />
      <rect x="14" y="7" width="7" height="10" rx="1" />
      <path d="M10 12h4M12.5 10.5 14 12l-1.5 1.5" />
    </>,
  );
}

/** a profile pulled up into a solid */
export function ExtrudeIcon({ size = 16 }: { size?: number }) {
  return svg(
    size,
    <>
      <path d="M4 19l4-3h12l-4 3z" />
      <path d="M8 16V9h12v7M8 9l4-3M20 9l-4 3H4V19M12 6h0" opacity={0.9} />
      <path d="M14 3.5v4M12.5 5 14 3.5 15.5 5" />
    </>,
  );
}

/** a resistor and a line: the circuit drawn */
export function SchematicIcon({ size = 16 }: { size?: number }) {
  return svg(
    size,
    <>
      <path d="M2.5 12h4l1.5-3 2 6 2-6 2 6 1.5-3h6" />
      <circle cx="2.5" cy="12" r="0.8" fill="currentColor" />
      <circle cx="21.5" cy="12" r="0.8" fill="currentColor" />
    </>,
  );
}
