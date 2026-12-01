// The 3D viewport: mounts the three.js scene and overlays its controls.

import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SceneController, type PhotoStatus, type RopeDraw } from "./viewport/scene";
import { ProcessOverlay } from "./viewport/processOverlay";
import { useMfgView } from "./mfgView";
import { meshes, meshOf, useDesign } from "../core/engine";
import { stagedParts, useScrub, useStages } from "../app/stages";
import { keepProposal, proposedParts, useProposal } from "../app/proposal";
import { turns, type Motion } from "../core/model";
import { findHolds, prepareHolds } from "../core/holds";
import { ropeParts } from "../core/ropeChecks";
import { planExplode } from "../core/explode";
import { useView, requestCamera, revealSpan, select, type ViewPreset } from "../app/view";
import { useSettings, updateSettings } from "../app/settings";
import { useReduceMotion } from "../app/motion";
import { useChat } from "../ai/chat";
import { useTheme } from "../app/theme";
import { lightingPreset, lookPreset } from "./viewport/render/studio";
import { buildsYieldTo } from "./viewport/render/shaderQueue";
import { registerViewport, viewport } from "../app/viewportApi";
import { openFind } from "../app/ui";
import { Icon } from "./icons";
import { desktop } from "../app/desktop";
import { Menu, MenuItem } from "./common";
import { fmtNum } from "../lang/values";
import { weigher } from "../core/weights";
import { useChatDraft } from "./chatDraft";
import { LightingMenu } from "./LightingMenu";
import { MaterialButton } from "./MaterialPicker";
import { MaterialCompareHost } from "./materials/CompareOverlay";
import { SpotChat } from "./SpotChat";
import { ModelTools, useModelTool } from "./ModelTools";
import { FrameDialog } from "./FrameDialog";
import { CamLayer } from "./CamPanel";
import { SheetLayer } from "./SheetPanel";
import { Markup, toggleMarkup, useMarkup } from "./Markup";
import { openSpot, closeSpot, useSpot } from "../app/spot";
import { useGap, type Gap } from "./useGap";
import { ImportFacts } from "./ImportsPanel";
import { SketchLayer } from "./sketch/SketchPanels";
import { enterSketch, exitSketch, startPicking, useSketch } from "./sketch/session";
import { T } from "./sketch/glyphs";
import { ResultsLayer } from "./ResultsLayer";
import { afterReset } from "./viewport/resetGuard";
import { showResults, useAnalysis } from "../analysis/runtime";
import { showAirflow, useAirflow } from "../analysis/aeroRuntime";
import { showFlow, useFlow } from "../analysis/flowRuntime";
import { AirflowLayer } from "./AirflowLayer";
import { FlowLayer } from "./FlowLayer";
import { MeasureButton, MeasureTool, measuring } from "./viewport/MeasureTool";
import { PickFilterMenu, PickLayer } from "./viewport/PickLayer";
import { HandlesLayer } from "./viewport/HandlesLayer";
import { RoundLayer } from "./viewport/RoundLayer";
import { ToolLayer } from "./viewport/ToolLayer";
import { FacePush } from "./viewport/FacePush";
import { DragLayer } from "./viewport/DragLayer";
import { FindingPin } from "./viewport/FindingPin";
import { usePicks } from "../app/picks";
import { SimLayer } from "./sim/SimLayer";
import { WiringLayer } from "./WiringLayer";
import { FitLayer, playFitting, useFitView } from "./FitLayer";
import { ProposalLayer } from "./ProposalLayer";
import { BuildFilmBar } from "./BuildFilmBar";
import { OutsideStrip } from "./OutsideWork";
import { SelectionBar } from "./SelectionBar";
import { attachViewKeys } from "./viewport/viewKeys";
import { startSpaceMouse } from "./viewport/spaceMouseLink";
import { RadialMenuHost, useRadial } from "./RadialMenu";
import { commandOf } from "../app/shortcuts";
import { useBuildFilm } from "../app/buildFilm";
import { PmiButton, PmiLayer } from "./PmiLayer";
import { hasFitting } from "../analysis/fitting";
import { toggleWiring, useWiringView } from "./wiringView";
import { LetGoCard, LetGoLayer } from "./LetGoLayer";
import { toggleLetGo, useLetGo } from "./letGoView";
import { BoardDecorator } from "./viewport/boards/decorate";
import { Decorators, PartDetailDecorator } from "./viewport/parts/decorate";
import { DecalDecorator } from "./viewport/parts/decals";
import { useProject } from "../app/project";
import { soloHidden } from "../app/partGroups";
import { GroupButton, GroupsKey, GroupsMenu } from "./ViewGroups";
import { LayerBoundary } from "./ErrorBoundary";
import { kernel } from "../kernel/client";
import { during } from "../app/stalls";
import { ViewCube } from "./viewport/ViewCube";
import { ComparePane } from "./ComparePane";
import { useCompare } from "../app/compare";
import { openViewportMenu, openViewportRadial } from "./viewport/contextMenus";

// While the kernel is starting, or the design is being built or checked, the graphics card is given fewer shader
// builds at once: with more, its builds take the processor from that work (see shaderQueue.ts).
buildsYieldTo(() => {
  const { stage, kernelStatus } = useDesign.getState();
  return kernelStatus === "loading" || (stage !== "idle" && stage !== "done");
});

/** Waits (ms) before each retry of a 3D view that failed to start. */
const GL_RETRIES = [400, 1200, 3000];
/**
 * How long the browser gets to give the 3D view its drawing context back after the graphics card reset (Windows
 * resets a card that stalls, and Chromium restarts its GPU process) before Kerf starts a new view in its place.
 */
const RESTORE_WAIT_MS = 5000;
/** a 3D view started again this many times within RESTART_WINDOW_MS is not getting better: say so instead */
const RESTARTS_ALLOWED = 3;
/** long enough that a view which takes a while to break each time (a slow shader compile) still counts as a loop */
const RESTART_WINDOW_MS = 10 * 60_000;

export function Viewport() {
  const mount = useRef<HTMLDivElement>(null);
  const ctl = useRef<SceneController | null>(null);
  const mfgOverlay = useRef<ProcessOverlay | null>(null);
  const boardDecor = useRef<BoardDecorator | null>(null);
  const decor = useRef<Decorators | null>(null);
  const processResults = useDesign((s) => s.process);
  const showProcessIssues = useMfgView((s) => s.overlay);
  const processPreview = useMfgView((s) => s.preview);
  const model = useDesign((s) => s.model);
  const meshVersion = useDesign((s) => s.meshVersion);
  // scrubbing through a part's build (the feature tree): the part as it was after the step scrubbed to
  const scrubAt = useScrub((s) => (s.plan ? `${s.plan.block}:${s.plan.hash}:${s.at}` : ""));
  const stagesV = useStages((s) => s.v);
  // a change of Claude's waiting to be kept (app/proposal.ts): the parts as they were, the change over them as glass
  // a replay of Claude's build shows its own steps: a change waiting to be kept waits behind it
  const filmOn = useBuildFilm((s) => !!s.film);
  const proposingTurn = useProposal((s) => s.p?.turn ?? "");
  const proposing = filmOn ? "" : proposingTurn;
  const proposedFor = useRef("");
  // a part picked in the 3D view, not from a list (only a list's pick brings the camera to it)
  const pickedInView = useRef(false);
  const interferences = useDesign((s) => s.interferences);
  const kernelStatus = useDesign((s) => s.kernelStatus);
  const kernelError = useDesign((s) => s.kernelError);
  const kernelStarted = useDesign((s) => s.kernelStarted);
  const stage = useDesign((s) => s.stage);
  const view = useView();
  const settings = useSettings();
  // the setting, or the system's: either turns the 3D effects off
  const reduceMotion = useReduceMotion();
  const claudeBusy = useChat((s) => s.busy);
  const report = useDesign((s) => s.report);
  const projectId = useProject((s) => s.current?.id);
  const theme = useTheme();
  const [webglError, setWebglError] = useState("");
  // the 3D view's start-up attempt; a failed start is retried a few times before the error card
  const [glTry, setGlTry] = useState(0);
  // a new 3D view in place of one that broke: its drawing context didn't come back, or its frames kept failing
  const [glGen, setGlGen] = useState(0);
  const restarts = useRef<number[]>([]);
  // when the graphics card reset (each time the view lost its drawing context), and what Kerf took away because of it
  const losses = useRef<number[]>([]);
  const [glNote, setGlNote] = useState("");
  // the view stopped itself: the card kept resetting while it drew (the error card says so)
  const [glStopped, setGlStopped] = useState(false);
  // the camera of the view being replaced, so the new one looks from the same place
  const lastCamera = useRef<{ pos: [number, number, number]; target: [number, number, number] } | null>(null);
  // the graphics card reset and the view is waiting for its drawing context
  const [glLost, setGlLost] = useState(false);
  // the graphics card is building shaders the view needs: the picture waits for them, and says so
  const [shaders, setShaders] = useState(false);
  const [scene, setScene] = useState<SceneController | null>(null);
  // a ring that fills while a finger is held on the model, to open the spot chat
  const [hold, setHold] = useState<{ x: number; y: number; n: number } | null>(null);
  const sketching = useSketch((s) => !!s.active || s.picking);
  const inSketch = useSketch((s) => !!s.active);
  // two takes on the design side by side (not while sketching, which needs the whole view)
  const comparing = useCompare((s) => !!s.with) && !inSketch;
  const split = useCompare((s) => s.split);
  const measureHost = useCallback(() => (ctl.current ? { canvas: ctl.current.renderer.domElement, camera: ctl.current.camera, scene: ctl.current.scene, controls: ctl.current.controls, hit: (x: number, y: number) => ctl.current?.hitAt(x, y) ?? null } : null), []);
  const pickHost = useCallback(() => {
    const h = measureHost();
    return h && ctl.current ? { ...h, orbit: ctl.current.controls } : null;
  }, [measureHost]);
  const picking = usePicks((s) => s.picks.length > 0);
  const [photo, setPhoto] = useState<PhotoStatus>({ state: "off", samples: 0, max: 0 });
  const wiring = useWiringView((s) => s.on);
  const hasWires = !!model?.machine && model.machine.wires.length + model.machine.nets.length > 0;

  useEffect(() => {
    if (!mount.current || glStopped) return;
    let c: SceneController;
    const host = mount.current;
    const had = new Set(Array.from(host.children));
    try {
      c = new SceneController(host);
    } catch (e) {
      // a start that failed part-way may have added its canvas already
      for (const el of Array.from(host.children)) if (!had.has(el)) el.remove();
      const msg = e instanceof Error ? e.message : String(e);
      // WebGL can fail for a moment, e.g. while Chromium restarts its GPU
      // process after the card reset: try again before giving up
      if (glTry < GL_RETRIES.length) {
        console.warn(`The 3D view couldn't start (${msg}); trying again`);
        const t = setTimeout(() => setGlTry(glTry + 1), GL_RETRIES[glTry]);
        return () => clearTimeout(t);
      }
      console.error("The 3D view couldn't start:", e);
      setWebglError(msg || "Unknown error");
      return;
    }
    setWebglError("");
    ctl.current = c;
    if (lastCamera.current) c.adoptCamera(lastCamera.current);
    lastCamera.current = null;
    // Start a new view in place of this one, unless it keeps breaking
    const replace = (why: string) => {
      const now = Date.now();
      restarts.current = restarts.current.filter((t) => now - t < RESTART_WINDOW_MS);
      if (restarts.current.length >= RESTARTS_ALLOWED) {
        console.error(`The 3D view keeps failing (${why}); not starting it again`);
        setWebglError(`The 3D view kept failing: ${why}`);
        return;
      }
      restarts.current.push(now);
      console.warn(`Starting the 3D view again: ${why}`);
      if (c.framed) lastCamera.current = c.cameraState();
      setGlGen((g) => g + 1);
    };
    c.onShaders = setShaders;
    let lostTimer = 0;
    c.onContextChange = (lost) => {
      window.clearTimeout(lostTimer);
      setGlLost(lost);
      if (!lost) return;
      // the card resetting again and again over the same picture: take the results off, then stop (see resetGuard)
      const next = afterReset(losses.current, Date.now(), resultsShown() !== "");
      losses.current = next.times;
      if (next.step === "hide-results") {
        const hidden = hideResults();
        console.warn(`The graphics card reset again while the ${hidden} were on screen; hiding them`);
        setGlNote(`The graphics card reset while drawing the ${hidden}, so Kerf hid them. Your design is fine.`);
      } else if (next.step === "stop") {
        console.error(`The graphics card reset ${next.times.length} times in a few minutes while drawing the 3D view; stopping it`);
        setWebglError("The graphics card kept resetting while drawing the 3D view");
        setGlStopped(true);
        return;
      }
      lostTimer = window.setTimeout(() => replace("the graphics card reset and the view did not get its drawing context back"), RESTORE_WAIT_MS);
    };
    c.onBroken = (e) => replace(e.message || "its frames kept failing to draw");
    // circuit boards drawn in full: mask, copper, silkscreen and the parts on them
    const boards = new BoardDecorator(() => c.redecorate());
    boardDecor.current = boards;
    boards.setModel(useDesign.getState().model);
    // and bought electronics drawn as they look: printed labels, leads, moulded lettering
    const detail = new PartDetailDecorator();
    // and the decals written on parts: lettering and the project's pictures
    const decals = new DecalDecorator(() => useProject.getState().current?.id, () => c.redecorate());
    decor.current = new Decorators([boards, detail, decals]);
    c.setDecorator(decor.current);
    mfgOverlay.current = new ProcessOverlay(c);
    // with the selection filter on faces, edges or corners, a click picks those (the pick layer does), not the part
    c.onHover = (id) => {
      const hovered = usePicks.getState().filter === "part" ? id : null;
      // shown at once, in the frame drawn next; the view's state follows
      c.showHover(hovered);
      useView.setState({ hovered });
    };
    c.onPick = (id, additive) => {
      if (measuring() || usePicks.getState().filter !== "part") return;
      const s = useView.getState();
      if (!id) {
        closeSpot();
        return select([]);
      }
      // picked here: the camera stays (a pick from a list brings the part into view)
      pickedInView.current = true;
      if (additive) select(s.selected.includes(id) ? s.selected.filter((x) => x !== id) : [...s.selected, id]);
      else select([id]);
      const part = useDesign.getState().model?.parts.find((p) => p.id === id);
      if (part) revealSpan(part.span);
    };
    c.onDoublePick = (id) => {
      if (id) c.focusOn([id]);
      else c.fit("current");
    };
    if (import.meta.env.DEV) (window as unknown as { __kerfViewport?: SceneController }).__kerfViewport = c;
    c.onLightAngle = (deg) => updateSettings({ lightAngle: deg });
    c.onTurntableStop = () => useView.setState({ turntable: false });
    c.onPhotoStatus = setPhoto;
    c.onHold = (at) => {
      const r = mount.current?.getBoundingClientRect();
      setHold(at && r ? { x: at.x - r.left, y: at.y - r.top, n: Date.now() } : null);
    };
    c.onContext = (hit, x, y) => {
      // the right button pans in a sketch; the menu waits until it is closed
      const sk = useSketch.getState();
      if (sk.active || sk.picking) return;
      closeSpot();
      openViewportMenu(hit, x, y);
    };
    c.onRadial = (hit, x, y) => {
      const sk = useSketch.getState();
      if (sk.active || sk.picking) return;
      closeSpot();
      openViewportRadial(hit, x, y, "mouse");
    };
    registerViewport({
      capture: (o) => c.capture(o),
      captureBetweenFrames: (o) => c.captureBetweenFrames(o),
      swatch: (m, f, col, size) => c.swatch(m, f, col, size),
      preview: (ids, look) => c.setOverride(ids, look),
      materialMode: (on) => c.setMaterialMode(on),
      bounds: () => c.modelBounds(),
      viewDir: () => c.viewDir(),
      anchor: (id, local) => c.anchor(id, local),
      snapshot: () => c.snapshot(),
      hitAt: (x, y) => c.hitAt(x, y),
      photoStatus: () => c.photoStatus,
      photoBlocker: () => c.photoBlocker(),
      photoFloor: (q) => c.setPhotoFloor(q),
      photoSnapshot: () => c.photoSnapshot(),
      focus: (ids) => c.focusOn(ids),
      sectionThrough: (point, normal) => c.sectionThrough(point, normal),
      film: (o) => c.beginFilm(o),
      skipEffects: () => c.skipEffects(),
      canvas: () => c.renderer.domElement,
      onRendered: (fn) => c.onRendered(fn),
      screenBox: (ids) => c.screenBox(ids),
      turnBy: (yaw, pitch) => c.turnBy(yaw, pitch),
      slideBy: (fx, fy) => c.slideBy(fx, fy),
      zoomStep: (steps) => c.zoomStep(steps),
      drive: (d) => c.drive(d),
    });
    setScene(c);
    // the keyboard reaches and drives the view (ui/viewport/viewKeys.ts)
    const stopKeys = attachViewKeys(c.renderer.domElement);
    return () => {
      stopKeys();
      // a view closed on purpose gives its context back: that is not a reset
      c.onContextChange = () => undefined;
      c.onShaders = () => undefined;
      c.onBroken = () => undefined;
      window.clearTimeout(lostTimer);
      setGlLost(false);
      setShaders(false);
      setScene(null);
      registerViewport(null);
      mfgOverlay.current?.destroy();
      mfgOverlay.current = null;
      c.dispose();
      boards.dispose();
      detail.dispose();
      decals.dispose();
      boardDecor.current = null;
      decor.current = null;
      ctl.current = null;
    };
  }, [glTry, glGen, glStopped]);

  // a note on what the view took away after a graphics card reset fades after a while
  useEffect(() => {
    if (!glNote) return;
    const t = window.setTimeout(() => setGlNote(""), 12_000);
    return () => window.clearTimeout(t);
  }, [glNote]);

  useEffect(() => {
    ctl.current?.setRenderSettings({ lighting: settings.lighting, lightAngle: settings.lightAngle, look: settings.look, quality: settings.quality, photoreal: settings.photoreal, theme, focusBlur: settings.focusBlur, floorGloss: settings.floorGloss });
  }, [settings.lighting, settings.lightAngle, settings.look, settings.quality, settings.photoreal, theme, settings.focusBlur, settings.floorGloss, scene]);

  useEffect(() => {
    ctl.current?.setMouse(settings.mouseScheme, settings.wheelReverse);
  }, [settings.mouseScheme, settings.wheelReverse, scene]);

  const building = stage === "building";
  useEffect(() => {
    boardDecor.current?.setModel(model);
    if (!model) return;
    const shown = scrubAt ? stagedParts(model.parts, meshes) : { parts: proposing ? proposedParts(model.parts) : model.parts, meshes };
    // going over to the parts as they were is quiet: the change shows as glass, and lands with its transition if kept
    const quiet = !!proposing && !scrubAt && proposedFor.current !== proposing;
    proposedFor.current = scrubAt ? "" : proposing;
    during("3D view: taking in the parts", () => ctl.current?.setParts(shown.parts, shown.meshes, { building, quiet }));
  }, [model, meshVersion, scene, building, scrubAt, scrubAt ? stagesV : 0, proposing]);
  // a part picked from a list (the parts tree, the checks, find) comes into view if it is off screen or too small
  const selectedKey = view.selected.join("|");
  useEffect(() => {
    const here = pickedInView.current;
    pickedInView.current = false;
    if (!here && selectedKey) ctl.current?.showPicked(selectedKey.split("|"));
  }, [selectedKey]);
  // scrubbing a part's build shows the design as it is, with the change: that keeps it
  useEffect(() => {
    if (scrubAt && proposing) keepProposal();
  }, [scrubAt, proposing]);

  // the exploded view: which way each part comes off and in what order, worked out when first needed
  const [explodeSteps, setExplodeSteps] = useState(0);
  const exploding = view.explode > 0;
  useEffect(() => {
    const c = ctl.current;
    if (!c) return;
    c.setExplodePlanner(model ? () => planExplode(model, { holds: findHolds(model, meshOf), mesh: meshOf }) : null);
    if (exploding) setExplodeSteps(c.explodePlan()?.stages ?? 0);
  }, [model, meshVersion, exploding, scene]);

  // what moving parts carry with them (their screws, nuts and the parts bolted on), measured once the meshes settle
  useEffect(() => {
    if (!model?.parts.some((p) => turns(p.motion))) {
      ctl.current?.setHolds(null);
      return;
    }
    // (between frames: a large assembly has hundreds of screws to measure)
    let wanted = true;
    const t = window.setTimeout(() => void prepareHolds(model, meshOf, () => wanted).then((h) => h && wanted && ctl.current?.setHolds(h)), 400);
    return () => {
      wanted = false;
      window.clearTimeout(t);
    };
  }, [model, meshVersion, scene]);

  // ropes are drawn moving with what they run on: which part each drum, sheave and tied end is
  useEffect(() => {
    const ropes = model?.machine?.ropes ?? [];
    if (!model || !ropes.length) {
      ctl.current?.setRopes(null);
      return;
    }
    const t = window.setTimeout(() => {
      const out = new Map<string, RopeDraw>();
      for (const r of ropes) {
        const part = model.parts.find((p) => p.libKind === "rope" && p.name === r.name);
        if (part) out.set(part.id, { nodes: r.nodes, d: r.rope.d, length: r.length, on: ropeParts(r, model, meshOf).map((p) => p?.id) });
      }
      ctl.current?.setRopes(out);
    }, 400);
    return () => window.clearTimeout(t);
  }, [model, meshVersion, scene]);

  useEffect(() => {
    if (stage === "refining" || stage === "done") ctl.current?.settle();
    ctl.current?.setModelSettling(stage !== "idle" && stage !== "done");
  }, [stage, scene]);

  // groups shown on their own: every other part hidden
  const soloIds = useMemo(() => (model ? soloHidden(model.parts, view.soloGroups) : []), [model, view.soloGroups]);

  useEffect(() => {
    ctl.current?.setDisplay({
      hidden: new Set([...view.hiddenIds, ...soloIds]),
      selected: new Set(view.selected),
      hovered: view.hovered,
      focus: new Set(view.focusParts),
      isolate: view.isolate,
      xray: view.xray,
      edges: settings.edges,
      grid: settings.grid,
      reduceMotion,
    });
  }, [view.hiddenIds, soloIds, view.selected, view.hovered, view.focusParts, view.isolate, view.xray, settings.edges, settings.grid, reduceMotion, model, meshVersion, scene]);

  // while Claude builds, the camera goes to see a change out of view and comes back
  useEffect(() => ctl.current?.setFollowChanges(claudeBusy || filmOn), [claudeBusy, filmOn, scene]);
  useEffect(() => ctl.current?.setRadialHold(settings.radialHold), [settings.radialHold, scene]);
  useEffect(() => ctl.current?.setTouchpad(settings.touchpad), [settings.touchpad, scene]);
  // a SpaceMouse flies the view while there is one (ui/viewport/spaceMouseLink.ts)
  useEffect(() => (scene ? startSpaceMouse() : undefined), [scene]);
  // the radial menu's key (Z): held over the 3D view, it rings the likely next actions around the pointer
  useEffect(() => {
    if (!scene) return;
    let at: { x: number; y: number } | null = null;
    const move = (e: PointerEvent) => void (at = { x: e.clientX, y: e.clientY });
    const key = (e: KeyboardEvent) => {
      if (e.repeat || !at || useRadial.getState().open || commandOf(e) !== "radial") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const sk = useSketch.getState();
      if (sk.active || sk.picking) return;
      const api = viewport();
      const over = document.elementFromPoint(at.x, at.y);
      // over the 3D view itself (its drawing, or labels drawn on it), not over a panel, bar or button on it
      if (!api || !over || !api.canvas().closest(".viewport")?.contains(over)) return;
      if (over.closest("button, input, textarea, select, [role='dialog'], [role='menu'], [role='toolbar'], .vp-float, .vp-toolbar")) return;
      e.preventDefault();
      closeSpot();
      openViewportRadial(api.hitAt(at.x, at.y), at.x, at.y, "key", e.key);
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("keydown", key);
    };
  }, [scene]);

  // a check's result lands on its parts: a new failure pulses red, one put right green (not the first report of a design)
  const lastFails = useRef<{ project: string | undefined; fails: Map<string, string[]> } | null>(null);
  useEffect(() => {
    const c = ctl.current;
    if (!c || !report) return;
    const last = lastFails.current;
    const prev = last && last.project === projectId ? last.fails : null;
    const fails = new Map<string, string[]>();
    const status = new Map(report.items.map((i) => [i.id, i.status]));
    for (const i of report.items) if (i.status === "fail" && i.parts?.length) fails.set(i.id, i.parts);
    // a check running again still counts as failing until it says otherwise
    if (prev) for (const [id, parts] of prev) if (status.get(id) === "pending") fails.set(id, parts);
    lastFails.current = { project: projectId, fails };
    if (!prev) return;
    const failing = new Set<string>();
    const fixed = new Set<string>();
    for (const [id, parts] of fails) if (!prev.has(id)) for (const p of parts) failing.add(p);
    for (const [id, parts] of prev) if (!fails.has(id)) for (const p of parts) if (!failing.has(p)) fixed.add(p);
    if (failing.size) c.pulseParts(failing, "fail");
    if (fixed.size) c.pulseParts(fixed, "fixed");
  }, [report, projectId, scene]);

  useEffect(() => ctl.current?.setSection(view.section), [view.section, model, scene]);
  useEffect(() => ctl.current?.setExplode(view.explode), [view.explode, scene]);
  useEffect(() => ctl.current?.setMotion(view.playing, view.speed), [view.playing, view.speed, scene]);
  useEffect(() => ctl.current?.setTurntable(view.turntable), [view.turntable, scene]);
  useEffect(() => {
    if (view.assemblyRequest) ctl.current?.playAssembly();
  }, [view.assemblyRequest]);
  // the focused check, and the same finding at the other copies it stands for (checks.ts groupRepeats, reportPasses.ts)
  const focusIds = useMemo(() => {
    const id = view.focusCheck;
    if (!id) return null;
    return [id, ...(report?.items.find((i) => i.id === id)?.also ?? [])];
  }, [view.focusCheck, report]);
  useEffect(() => ctl.current?.setInterferences(interferences, focusIds), [interferences, focusIds, scene]);
  // after setParts above, so overlays attach to the current part groups
  useEffect(() => {
    // a route hovered in the make tab shows only that process's issues on its part
    if (model) mfgOverlay.current?.update(model.parts, processPreview ?? processResults, focusIds, showProcessIssues || !!processPreview, reduceMotion);
    ctl.current?.setProcessMarks(!!mfgOverlay.current?.size);
  }, [model, meshVersion, processResults, processPreview, focusIds, showProcessIssues, reduceMotion, scene]);
  const gap = useGap(view.selected);
  useEffect(() => ctl.current?.setMeasure(gap ? { a: gap.a, b: gap.b } : null), [gap, scene]);
  useEffect(() => {
    const r = view.cameraRequest;
    if (!r) return;
    if (r.dir) ctl.current?.lookFrom(r.dir);
    else ctl.current?.fit(r.preset === "fit" ? "current" : r.preset);
  }, [view.cameraRequest]);

  const hasMotion = !!model?.parts.some((p) => turns(p.motion));
  const lettingGo = useLetGo((s) => s.on);
  const canFit = useMemo(() => !!model && hasFitting(model), [model]);
  const fitting = useFitView((f) => f.on);
  // the photoreal look hides the grid and CAD edges while it runs
  const photoLook = photo.state !== "off" && photo.state !== "paused";
  const visibleParts = model?.parts.length ?? 0;
  const selectedParts = useMemo(() => (model ? model.parts.filter((p) => view.selected.includes(p.id)) : []), [model, view.selected]);
  const empty = model && model.parts.length === 0 && kernelStatus === "ready";
  const spotOpen = useSpot((s) => s.spot !== null);
  const toolOpen = useModelTool((s) => !!s.tool) && settings.advanced;
  const marking = useMarkup((s) => s.on);
  // a sketch takes the pointer, so the spot chat and view markup close while it lasts
  useEffect(() => {
    if (!sketching) return;
    closeSpot();
    toggleMarkup(false);
  }, [sketching]);

  return (
    <div className={`viewport ${inSketch ? "sketching" : ""}`} data-backdrop={lookPreset(lightingPreset(settings.lighting, theme), settings.look).light ? "light" : "dark"}>
      {/* two takes side by side: the design as it is keeps the left part, the other one gets the rest (ComparePane) */}
      <div className="vp-mount" ref={mount} style={comparing ? { right: `${(1 - split) * 100}%` } : undefined} />
      {hold && <div key={hold.n} className="vp-hold" style={{ left: hold.x, top: hold.y }} aria-hidden="true" />}
      {scene && <ViewCube scene={scene} />}

      <div className="vp-toolbar" role="toolbar" aria-label="View controls">
        {/* modelling it yourself comes first and is labelled, so it isn't lost among the view switches */}
        <div className="vp-make">
          <button className={`vp-lbtn ${settings.advanced ? "active" : ""}`} onClick={() => updateSettings({ advanced: !settings.advanced })} data-tip="Modelling tools: box, cylinder, hole, fillet, chamfer, shell, move, pattern, mirror, cut out. Model it yourself; Claude is optional" aria-label="Modelling tools" aria-pressed={settings.advanced}>
            <Icon.Tools size={15} />
            <span>Tools</span>
          </button>
          <button className={`vp-lbtn ${sketching ? "active" : ""}`} onClick={() => (sketching ? exitSketch() : startPicking())} data-tip={sketching ? "Leave the sketch" : "New sketch: draw a profile on a face or plane, then extrude or revolve it"} aria-label="Sketch" aria-pressed={sketching}>
            <T.Sketch size={15} />
            <span>Sketch</span>
          </button>
          <button className={`icon-btn ${marking ? "active" : ""}`} disabled={sketching} onClick={() => toggleMarkup()} data-tip={sketching ? "Leave the sketch to draw on the view" : "Draw on the view for Claude (M)"} aria-label="Draw on the view for Claude">
            <Icon.Edit />
          </button>
        </div>
        <div className="sep" />
        <Menu
          className="vp-cam"
          trigger={(open, toggle) => (
            <button className={`icon-btn ${open ? "active" : ""}`} onClick={toggle} data-tip="Camera view" aria-label="Camera view">
              <Icon.Cube />
            </button>
          )}
          width={190}
        >
          {(close) => (
            <>
              <div className="menu-label">Camera</div>
              {(["iso", "front", "back", "left", "right", "top", "bottom"] as ViewPreset[]).map((p) => (
                <MenuItem
                  key={p}
                  onClick={() => {
                    requestCamera(p);
                    close();
                  }}
                  hint={{ iso: "1", front: "2", back: "⇧2", left: "⇧3", right: "3", top: "4", bottom: "⇧4" }[p]}
                >
                  {p[0].toUpperCase() + p.slice(1)}
                </MenuItem>
              ))}
            </>
          )}
        </Menu>
        <button className="icon-btn vp-cam" onClick={() => requestCamera("fit")} data-tip="Fit to view (F)" aria-label="Fit to view">
          <Icon.Fit />
        </button>
        <div className="sep" />
        <button className={`icon-btn ${view.section.on ? "active" : ""}`} onClick={() => useView.setState({ section: { ...view.section, on: !view.section.on } })} data-tip="Section view (S)" aria-label="Section view">
          <Icon.Scissors />
        </button>
        <button className={`icon-btn ${view.explode > 0 ? "active" : ""}`} onClick={() => useView.setState({ explode: view.explode > 0 ? 0 : 1 })} data-tip="Exploded view (E)" aria-label="Exploded view">
          <Icon.Explode />
        </button>
        <button className={`icon-btn ${view.xray ? "active" : ""}`} onClick={() => useView.setState({ xray: !view.xray })} data-tip="X-ray (X)" aria-label="X-ray">
          <Icon.Xray />
        </button>
        <button className={`icon-btn ${view.isolate ? "active" : ""}`} disabled={!view.selected.length && !view.isolate} onClick={() => useView.setState({ isolate: !view.isolate })} data-tip="Isolate selection (I)" aria-label="Isolate selection">
          <Icon.Target />
        </button>
        <GroupsMenu />
        <PickFilterMenu />
        <MeasureButton />
        <PmiButton />
        {hasWires && (
          <button className={`icon-btn ${wiring ? "active" : ""}`} onClick={() => toggleWiring()} data-tip="Wiring: every cable and plug (W)" aria-label="Wiring" aria-pressed={wiring}>
            <Icon.Plug />
          </button>
        )}
        {canFit && (
          <button className={`icon-btn ${fitting ? "active" : ""}`} onClick={() => (fitting ? useFitView.setState({ on: false }) : playFitting())} data-tip="How it goes on and what keeps it there" aria-label="How it goes on" aria-pressed={fitting}>
            <Icon.Assemble />
          </button>
        )}
        <div className="sep" />
        <button className={`icon-btn ${view.playing ? "active" : ""}`} disabled={!hasMotion} onClick={() => useView.setState({ playing: !view.playing })} data-tip={hasMotion ? "Run the mechanism (Space)" : "Nothing in this design moves"} aria-label="Run the mechanism">
          {view.playing ? <Icon.Pause /> : <Icon.Play />}
        </button>
        <button className={`icon-btn ${lettingGo ? "active" : ""}`} disabled={!visibleParts} onClick={() => toggleLetGo()} data-tip="Let go: gravity on, hands off. Whatever is not held falls (Shift+Space)" aria-label="Let go" aria-pressed={lettingGo}>
          <Icon.Drop />
        </button>
        <div className="sep" />
        <div className="vp-look">
          <LightingMenu photoLook={photoLook} />
          <button className={`icon-btn vp-photo-btn ${settings.photoreal ? "active" : ""}`} onClick={() => updateSettings({ photoreal: !settings.photoreal })} data-tip="Photoreal view (P)" aria-label="Photoreal view" aria-pressed={settings.photoreal}>
            <Icon.Aperture />
          </button>
        </div>
        <button className={`icon-btn ${view.turntable ? "active" : ""}`} disabled={!visibleParts} onClick={() => useView.setState({ turntable: !view.turntable })} data-tip="Turntable (T)" aria-label="Turntable">
          <Icon.Orbit />
        </button>
      </div>

      <AnimatePresence>
        {(view.section.on || view.explode > 0 || view.playing) && (
          <motion.div className="vp-float" style={{ left: "50%", top: 54, x: "-50%", width: 300 }} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
            <div className="col" style={{ gap: 10 }}>
              {view.section.on && (
                <div>
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <span className="field-label" style={{ margin: 0 }}>
                      Section
                    </span>
                    <div className="row" style={{ gap: 4 }}>
                      {(["x", "y", "z"] as const).map((a) => (
                        <button key={a} className={`btn sm ${view.section.axis === a ? "primary" : "ghost"}`} style={{ minWidth: 28 }} onClick={() => useView.setState({ section: { ...view.section, axis: a } })}>
                          {a.toUpperCase()}
                        </button>
                      ))}
                      <button className="btn sm ghost" onClick={() => useView.setState({ section: { ...view.section, flip: !view.section.flip } })} data-tip="Flip side">
                        ⇄
                      </button>
                    </div>
                  </div>
                  <Range value={view.section.t} onChange={(t) => useView.setState({ section: { ...view.section, t } })} label="Section position" />
                </div>
              )}
              {view.explode > 0 && (
                <div>
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <span className="field-label" style={{ margin: 0 }} data-tip="Screws back out along their axes, then each part comes off the way it is fastened or fitted, after what is on it. Drag to step through.">
                      Explode{explodeSteps > 1 ? ` · ${explodeSteps} steps` : ""}
                    </span>
                    <button className="btn sm ghost" onClick={() => useView.setState((s) => ({ explode: 0, assemblyRequest: s.assemblyRequest + 1 }))} data-tip="Watch the parts go together in the order they fit (A)">
                      <Icon.Assemble size={13} /> Play assembly
                    </button>
                  </div>
                  <Range value={view.explode} onChange={(explode) => useView.setState({ explode: Math.max(0.001, explode) })} label="Explode: step through taking it apart" />
                </div>
              )}
              {view.playing && (
                <div>
                  <span className="field-label">Motion speed · input shaft {fmtNum(15 * view.speed, 0)} rpm</span>
                  <Range value={view.speed / 4} onChange={(v) => useView.setState({ speed: Math.max(0.05, v * 4) })} label="Motion speed" />
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* the "How it goes on" card sits where this line is; the status bar still shows the same counts */}
      {/* each layer over the view fails on its own: the 3D view under it carries on (see LayerBoundary) */}
      <LayerBoundary label="Build status" retry={model}>
        {!fitting && <Hud stage={stage} parts={visibleParts} />}
      </LayerBoundary>
      <LayerBoundary label="Measuring" retry={model}>
        <MeasureTool host={measureHost} />
      </LayerBoundary>
      <LayerBoundary label="Picking" retry={model}>
        <PickLayer host={pickHost} scene={scene} />
      </LayerBoundary>
      <LayerBoundary label="Handles" retry={model}>
        {scene && <HandlesLayer host={pickHost} scene={scene} />}
        {scene && <FacePush host={pickHost} scene={scene} />}
        {scene && <RoundLayer host={pickHost} scene={scene} />}
        {scene && <ToolLayer host={pickHost} scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Dragging" retry={model}>
        {scene && !inSketch && <DragLayer host={pickHost} scene={scene} />}
      </LayerBoundary>
      <AnimatePresence>{photo.state !== "off" && <PhotoPill key="photo" s={photo} />}</AnimatePresence>
      <ViewNotice glLost={glLost} kernelRestarting={kernelStatus === "loading" && kernelStarted} shaders={shaders} note={glNote} />

      <LayerBoundary label="Analysis results" retry={model}>
        {scene && !inSketch && <ResultsLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Side by side" retry={model}>
        {scene && !inSketch && <ComparePane scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Airflow" retry={model}>
        {scene && !inSketch && <AirflowLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Flow" retry={model}>
        {scene && !inSketch && <FlowLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Simulation" retry={model}>
        {scene && !inSketch && <SimLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Wiring" retry={model}>
        {scene && !inSketch && hasWires && <WiringLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Finding" retry={model}>
        {scene && !inSketch && <FindingPin scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Let go" retry={model}>
        {scene && !inSketch && <LetGoLayer scene={scene} />}
        {!inSketch && <LetGoCard />}
      </LayerBoundary>
      <LayerBoundary label="Fits" retry={model}>
        {scene && !inSketch && canFit && <FitLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Claude's change" retry={model}>
        {scene && !inSketch && <ProposalLayer scene={scene} />}
        {scene && !inSketch && <BuildFilmBar />}
        {!inSketch && <OutsideStrip />}
      </LayerBoundary>
      <LayerBoundary label="Selection toolbar" retry={model}>
        {scene && !inSketch && <SelectionBar />}
        {scene && !inSketch && <RadialMenuHost />}
      </LayerBoundary>
      <LayerBoundary label="Dimensions" retry={model}>
        {scene && !inSketch && <PmiLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Machining" retry={model}>
        {scene && !inSketch && <CamLayer scene={scene} />}
      </LayerBoundary>
      <LayerBoundary label="Sheet metal" retry={model}>
        {!inSketch && <SheetLayer />}
      </LayerBoundary>
      <LayerBoundary label="Groups" retry={model}>
        {!inSketch && <GroupsKey />}
      </LayerBoundary>

      <LayerBoundary label="Selection" retry={model}>
        {/* a modelling tool's panel says what it works on, and its handles want the view clear */}
        <AnimatePresence>{selectedParts.length > 0 && !spotOpen && !sketching && !picking && !toolOpen && <SelectionCard key="sel" ids={view.selected} gap={gap} />}</AnimatePresence>
      </LayerBoundary>

      <LayerBoundary label="Modelling tools" retry={model}>
        {settings.advanced && !inSketch && <ModelTools host={mount} />}
      </LayerBoundary>
      <FrameDialog />
      <SpotChat />
      <Markup />
      <MaterialCompareHost />

      <LayerBoundary label="Sketch" retry={model}>
        {scene && <SketchLayer ctl={scene} />}
      </LayerBoundary>

      {empty && !sketching && (
        <div className="vp-empty">
          <motion.div className="card" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
            <div style={{ display: "grid", placeItems: "center", marginBottom: 12, color: "var(--accent-2)" }}>
              <Icon.Cube size={34} />
            </div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>Nothing to show yet</div>
            <div className="muted" style={{ marginTop: 6 }}>
              Describe what you want to make to Claude in the chat, or model it yourself.
            </div>
            <div className="vp-empty-actions">
              <button className="btn sm primary" onClick={() => document.getElementById("chat-input")?.focus()}>
                <Icon.Sparkle size={13} /> Describe it
              </button>
              <button className="btn sm" onClick={() => startPicking()}>
                <T.Sketch size={13} /> Sketch
              </button>
              <button className="btn sm" onClick={() => updateSettings({ advanced: true })}>
                <Icon.Tools size={13} /> Tools
              </button>
              <button className="btn sm ghost" onClick={openFind}>
                <Icon.Search size={13} /> Find
              </button>
            </div>
          </motion.div>
        </div>
      )}

      <AnimatePresence>
        {/* a kernel that restarts after it ran leaves the model on screen (ViewNotice says so); only its first start covers the view */}
        {((kernelStatus === "loading" && !kernelStarted) || kernelStatus === "error" || webglError) && (
          <motion.div className="vp-loading" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.4 } }}>
            {webglError ? (
              <div className="card" style={{ padding: 24, maxWidth: 420, textAlign: "center" }}>
                <div style={{ color: "var(--fail)", marginBottom: 8 }}>
                  <Icon.Alert size={26} />
                </div>
                <div style={{ fontWeight: 600 }}>3D graphics are unavailable</div>
                {desktop() ? (
                  <>
                    <div className="muted" style={{ marginTop: 6 }}>
                      Kerf couldn't start 3D on this PC's graphics card. Restart Kerf, and if it happens again, update the graphics driver or pick another option in Settings → Display → Graphics.
                    </div>
                    <button className="btn primary sm" style={{ marginTop: 14 }} onClick={() => void desktop()?.relaunch()}>
                      <Icon.Refresh size={13} /> Restart Kerf
                    </button>
                  </>
                ) : (
                  <div className="muted" style={{ marginTop: 6 }}>
                    Kerf needs WebGL 2. Turn on hardware acceleration in your browser settings, or try a current version of Chrome, Edge, Firefox or Safari.
                  </div>
                )}
                {webglError && (
                  <div className="muted mono" style={{ marginTop: 10, fontSize: 11, opacity: 0.7, userSelect: "text" }}>
                    {webglError}
                  </div>
                )}
                <button
                  className="btn sm"
                  style={{ marginTop: 10 }}
                  onClick={() => {
                    restarts.current = [];
                    losses.current = [];
                    setGlStopped(false);
                    setWebglError("");
                    setGlTry(0);
                    setGlGen((g) => g + 1);
                  }}
                >
                  Try the 3D view again
                </button>
              </div>
            ) : kernelStatus === "error" ? (
              <div className="card" style={{ padding: 24, maxWidth: 440, textAlign: "center" }}>
                <div style={{ color: "var(--fail)", marginBottom: 8 }}>
                  <Icon.Alert size={26} />
                </div>
                <div style={{ fontWeight: 600 }}>{kernelStarted ? "The geometry kernel stopped" : "The geometry kernel could not start"}</div>
                <div className="muted" style={{ marginTop: 6 }}>{kernelError}</div>
                {kernelStarted && <div className="muted" style={{ marginTop: 6 }}>Your design is saved. Starting the kernel again builds the model afresh.</div>}
                <div className="row" style={{ justifyContent: "center", marginTop: 14 }}>
                  {kernelStarted && (
                    <button className="btn primary" onClick={() => kernel.recover()}>
                      <Icon.Refresh size={13} /> Start the kernel again
                    </button>
                  )}
                  <button className={`btn ${kernelStarted ? "" : "primary"}`} onClick={() => location.reload()}>
                    Reload Kerf
                  </button>
                </div>
              </div>
            ) : (
              <KernelBoot />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Range({ value, onChange, label }: { value: number; onChange: (v: number) => void; label: string }) {
  return <input className="slider" type="range" min={0} max={1} step={0.001} value={value} aria-label={label} style={{ ["--p" as string]: `${value * 100}%` }} onChange={(e) => onChange(Number(e.target.value))} />;
}

/**
 * What the 3D view is waiting on, while the model stays on screen: the graphics card reset and the view is getting
 * its drawing context back, the geometry kernel is restarting and building the parts again, or the graphics card is
 * building the shaders for something it has not drawn since the last update.
 */
function ViewNotice({ glLost, kernelRestarting, shaders, note }: { glLost: boolean; kernelRestarting: boolean; shaders: boolean; note: string }) {
  const text = glLost
    ? "The graphics card reset. Bringing the 3D view back…"
    : kernelRestarting
      ? "Restarting the geometry kernel. The model stays as it is while its parts are built again…"
      : shaders
        ? "The graphics card is getting this view ready. It does this once after an update…"
        : note;
  return (
    <AnimatePresence>
      {text && (
        <motion.div key={text} className="vp-notice" role="status" data-shaders-building={shaders && !glLost && !kernelRestarting ? "" : undefined} style={{ x: "-50%" }} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
          {text === note ? <Icon.Alert size={13} /> : <span className="spinner sm" />}
          {text}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** The analysis results drawn over the model (with shaders and textures of their own), in words, or "" when none are. */
function resultsShown(): string {
  const on = [useAnalysis.getState().shown && "strength results", useAirflow.getState().shown && "airflow results", useFlow.getState().shown && "flow results"];
  return on.filter(Boolean).join(" and ");
}

/** Take the analysis results off the model; what went, in words. */
function hideResults(): string {
  const words = resultsShown();
  if (useAnalysis.getState().shown) showResults(null);
  if (useAirflow.getState().shown) showAirflow(null);
  if (useFlow.getState().shown) showFlow(null);
  return words;
}

function KernelBoot() {
  const lines = ["loading OpenCASCADE 7.x (WebAssembly)", "allocating B-rep kernel", "warming tessellator"];
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((x) => Math.min(lines.length, x + 1)), 650);
    return () => clearInterval(t);
  }, [lines.length]);
  return (
    <div className="card" style={{ padding: "22px 26px", width: 380 }}>
      <div className="row" style={{ marginBottom: 12 }}>
        <div className="spinner" />
        <span style={{ fontWeight: 600 }}>Starting the geometry kernel</span>
      </div>
      <div className="mono" style={{ fontSize: 11.5, color: "var(--text-3)", lineHeight: 1.8 }}>
        {lines.slice(0, n + 1).map((l, i) => (
          <motion.div key={l} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }}>
            <span style={{ color: i < n ? "var(--pass)" : "var(--accent-2)" }}>{i < n ? "✓" : "›"}</span> {l}
          </motion.div>
        ))}
      </div>
    </div>
  );
}

function Hud({ stage, parts }: { stage: string; parts: number }) {
  const progress = useDesign((s) => s.progress);
  const timings = useDesign((s) => s.timings);
  const busy = stage === "building" || stage === "checking";
  return (
    <div className="vp-hud" style={{ top: "auto", bottom: 104, left: 14 }}>
      <AnimatePresence mode="wait">
        {busy ? (
          <motion.div key="busy" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            <span className="shimmer-text">{stage === "building" ? `building solids ${progress.done}/${progress.total}` : "running checks"}</span>
          </motion.div>
        ) : (
          <motion.div key="idle" className="vp-hud-rest" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <b>{parts}</b> solids · eval {fmtNum(timings.evalMs, 0)} ms · build {fmtNum(timings.buildMs, 0)} ms
            {timings.reused > 0 && (
              <>
                {" "}
                · <b>{timings.reused}</b> reused
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const PHOTO_LABEL: Record<PhotoStatus["state"], string> = {
  off: "",
  paused: "Photoreal is paused",
  waiting: "Photoreal",
  preparing: "Preparing the photoreal view",
  rendering: "Photoreal",
  done: "Photoreal",
};
/** read after the label, so a screen reader hears each change of state (the sample count is not read) */
const PHOTO_SPOKEN: Partial<Record<PhotoStatus["state"], string>> = {
  waiting: ", waiting for the view to hold still",
  rendering: ", rendering",
  done: ", finished",
};

/** Progress of the path traced view, bottom right of the viewport (the plan pill has the centre). */
function PhotoPill({ s }: { s: PhotoStatus }) {
  const p = s.max ? Math.min(1, s.samples / s.max) : 0;
  const label = s.reason || PHOTO_LABEL[s.state];
  return (
    <motion.div className={`vp-photo ${s.state}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }}>
      {s.state === "preparing" ? <span className="spinner sm" aria-hidden /> : <Icon.Aperture size={13} />}
      <span role="status">
        {label}
        {!s.reason && PHOTO_SPOKEN[s.state] && <span className="sr-only">{PHOTO_SPOKEN[s.state]}</span>}
      </span>
      {!s.reason && (s.state === "rendering" || s.state === "waiting" || s.state === "done") && (
        <span className="vp-photo-count" aria-hidden>
          <span className="vp-photo-bar">
            <span style={{ transform: `scaleX(${p})` }} />
          </span>
          <span className="mono">
            {s.state === "done" ? (
              <>
                {s.max} <Icon.Check size={11} />
              </>
            ) : (
              <>
                {s.samples}/{s.max}
              </>
            )}
          </span>
        </span>
      )}
    </motion.div>
  );
}

/** How a moving part moves, in a line: a lift by its travel, a wheel by what it rolls on, the rest by their rate. */
function motionLine(m: Motion): string {
  if (m.kind === "slide" && m.travel) return `travels ${fmtNum(Math.abs(m.travel), 1)} mm and back${m.perTurn ? `, ${fmtNum(m.perTurn, 2)} mm per turn of the drive` : ""}`;
  if (m.kind === "roll" && m.roll) return `rolls on ${m.roll.onName} without slipping (rolling radius ${fmtNum(m.roll.r, 1)} mm)`;
  if (m.link && m.kind) return m.kind === "rod" ? "a connecting rod" : `${m.kind === "slide" ? "slides" : "swings"}, driven by ${m.link.name}`;
  return `turns at ${fmtNum(Math.abs(m.ratio), 3)}× the input`;
}

function SelectionCard({ ids, gap }: { ids: string[]; gap: Gap | null }) {
  const model = useDesign((s) => s.model);
  const report = useDesign((s) => s.report);
  const parts = model?.parts.filter((p) => ids.includes(p.id)) ?? [];
  const setDraft = useChatDraft((s) => s.set);
  if (!parts.length) return null;
  const p = parts[0];
  const entry = meshes.get(p.hash);
  const vol = parts.reduce((s, q) => s + (meshes.get(q.hash)?.volume ?? 0), 0);
  const weigh = weigher(model?.parts ?? parts, (q) => {
    const e = meshes.get(q.hash);
    return e && { volume: e.volume, mesh: e.preview };
  });
  const mass = parts.reduce((s, q) => s + (weigh(q) ?? 0), 0);
  // an imported part has no material until the design gives it one
  const massKnown = parts.every((q) => q.material);
  const issues = report?.items.filter((i) => (i.status === "fail" || i.status === "warn") && i.parts?.some((x) => ids.includes(x))) ?? [];
  const size = entry ? entry.bbox[1].map((v, i) => v - entry.bbox[0][i]) : null;
  return (
    <motion.div className="vp-float vp-selection" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ type: "spring", stiffness: 420, damping: 36 }}>
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="swatch" style={{ width: 10, height: 10, borderRadius: 3, background: p.color, display: "inline-block" }} />
        <div className="grow" style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{parts.length > 1 ? `${parts.length} selected` : p.label}</div>
        <button className="icon-btn sm" onClick={() => select([])} aria-label="Clear selection">
          <Icon.X size={14} />
        </button>
      </div>
      <div className="mono" style={{ fontSize: 11, color: "var(--text-3)", lineHeight: 1.75 }}>
        {parts.length === 1 && (
          <>
            <div>
              id <span style={{ color: "var(--text-2)" }}>{p.id}</span> · {p.imported ? `step("${p.imported.file}")` : p.kind === "component" ? `lib.${p.libKind}` : "part"}
            </div>
            {p.imported && <ImportFacts part={p} />}
            <div>
              {p.group}
              {p.locked ? " · locked" : ""}
              {p.removable ? " · removable" : ""}
            </div>
            {size && (
              <div>
                {size.map((v) => fmtNum(v, 1)).join(" × ")} mm (local)
              </div>
            )}
          </>
        )}
        <div>
          {fmtNum(vol / 1000, 2)} cm³{massKnown ? ` · ${fmtNum(mass, 1)} g` : ""}
        </div>
        {gap && (
          <div className="gap-readout" data-tip="Smallest distance between the two, from the exact geometry">
            gap <b>{gap.distance < 1e-4 ? "0" : fmtNum(gap.distance, 3)} mm</b>
            {gap.distance < 1e-4 ? " · touching or overlapping" : ` · Δ ${gap.b.map((v, k) => fmtNum(Math.abs(v - gap.a[k]), 2)).join(", ")}`}
          </div>
        )}
        {p.motion && parts.length === 1 && <div>{motionLine(p.motion)}</div>}
      </div>
      <MaterialButton parts={parts} />
      {issues.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {issues.slice(0, 3).map((i) => (
            <div key={i.id} className="row" style={{ fontSize: 11.5, color: i.status === "fail" ? "var(--fail-ink)" : "var(--warn-ink)", alignItems: "flex-start", marginTop: 3 }}>
              <span className={`dot ${i.status}`} style={{ marginTop: 5 }} />
              <span>{i.title}</span>
            </div>
          ))}
        </div>
      )}
      <div className="row" style={{ marginTop: 10, gap: 6, flexWrap: "wrap" }}>
        <button className="btn sm" onClick={() => revealSpan(p.span)}>
          <Icon.Code size={13} /> Source
        </button>
        <button className="btn sm" onClick={() => useView.setState((s) => ({ hiddenIds: [...new Set([...s.hiddenIds, ...ids])], selected: [] }))}>
          <Icon.EyeOff size={13} /> Hide
        </button>
        <GroupButton key={ids.join(",")} ids={ids} />
        <button
          className="btn sm"
          onClick={() => (parts.length === 1 ? openSpot({ partId: p.id, label: p.label }) : setDraft(`About ${parts.map((q) => q.id).join(", ")}${gap ? ` (gap ${fmtNum(gap.distance, 2)} mm)` : ""}: `))}
          data-tip={parts.length === 1 ? "Ask Claude about this part, right here" : "Ask Claude about these parts"}
        >
          <Icon.Sparkle size={13} /> Ask
        </button>
        {parts.length === 1 &&
          model?.sketches
            .filter((sk) => sk.usedBy.includes(p.name))
            .map((sk) => (
              <button key={sk.name} className="btn sm" onClick={() => enterSketch(sk.name)} data-tip={`Edit the sketch ${p.name} is built from`}>
                <T.Sketch size={13} /> {sk.name}
              </button>
            ))}
      </div>
      <div className="dim" style={{ fontSize: 10.5, marginTop: 8 }}>
        Right-click a spot on the model to ask about it or work on it there
      </div>
    </motion.div>
  );
}
