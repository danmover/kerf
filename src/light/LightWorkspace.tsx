// Kerf Light's screen: the model fills the window, one of three rooms lies over it, and one line asks for anything.

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useDesign } from "../core/engine";
import { useProject } from "../app/project";
import { useView } from "../app/view";
import { viewport, whenViewport, type Insets } from "../app/viewportApi";
import { useDrawings } from "../drawing/engine";
import { Thumbnails } from "../screens/Workspace";
import { AppView } from "../ui/apps/AppView";
import { useApps } from "../apps/session";
import { Coach } from "../ui/learn/Coach";
import { DrawingSwitch, DrawingView } from "../ui/drawing/DrawingView";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { StepDropOverlay, useStepDrop } from "../ui/ImportsPanel";
import { panelDefs } from "../ui/panelDefs";
import { PreviewBanner } from "../ui/PreviewBanner";
import { RefViewer } from "../ui/RefViewer";
import { useMarkup } from "../ui/Markup";
import { SketchPad } from "../ui/SketchPad";
import { Viewport } from "../ui/Viewport";
import { useWindowSize } from "../app/layout";
import { setOnlyPanel } from "../app/panels";
import { Ask } from "./Ask";
import { BuildRoom } from "./Build";
import { DesignRoom, useMaking } from "./Design";
import { partLines } from "./parts";
import { Side, sideWidth } from "./Side";
import { openSide, useLight } from "./state";
import { TestRoom } from "./Test";
import { Top } from "./Top";
import "../styles/layout.css";
import "../styles/light.css";

/** the gap round the panels, px */
const EDGE = 16;
const TOP = 52;

const NARROW = "(max-width: 1180px)";
const subscribe = (cb: () => void) => {
  const mq = matchMedia(NARROW);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};
const useNarrow = () => useSyncExternalStore(subscribe, () => matchMedia(NARROW).matches);

/**
 * Other parts of Kerf bring a panel up by naming its tab (a check opened from a notice, the C key's code, the find
 * palette). Here it opens at the side; asked for again, the design's text goes away as the C key has it do.
 */
function useTabsAtTheSide() {
  const side = useLight((s) => s.side);
  useEffect(() => setOnlyPanel(side), [side]);
  useEffect(() => {
    useView.setState({ dockOpen: false });
    const off = useView.subscribe((s, was) => {
      if (s.dockOpen) {
        useView.setState({ dockOpen: false });
        openSide(s.dockTab === "code" && useLight.getState().side === "code" ? null : s.dockTab);
      } else if (s.leftTab !== was.leftTab || s.decisionFocus !== was.decisionFocus) {
        if (s.leftTab === "structure") return;
        openSide(s.leftTab);
        useView.setState({ leftTab: "structure" });
      }
    });
    return () => {
      off();
      setOnlyPanel(undefined);
      useView.setState({ dockOpen: true });
    };
  }, []);
}

/**
 * Escape puts the panel at the side away, once nothing else wants the key: a menu or a window open, something typed
 * in, a part picked (let go of first), the pen.
 */
function useEscapeSide() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !useLight.getState().side || useView.getState().selected.length || useMarkup.getState().on) return;
      const at = e.target as HTMLElement | null;
      if (at?.closest?.("input, textarea, select, .cm-editor, [role=dialog], [role=menu]") || document.querySelector("[role=dialog], [role=menu]")) return;
      openSide(null);
    };
    // (before the keys the rest of Kerf hears, while what is picked is still picked)
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
}

export function LightWorkspace() {
  const project = useProject((s) => s.current);
  const model = useDesign((s) => s.model);
  const room = useLight((s) => s.room);
  const side = useLight((s) => s.side);
  const picked = useView((s) => s.selected.length > 0);
  const win = useWindowSize();
  const narrow = useNarrow();
  const drop = useStepDrop();
  const sheet = useDrawings((s) => s.open);
  const app = useApps((s) => !!s.open);
  panelDefs();
  useTabsAtTheSide();
  useEscapeSide();

  const lines = useMemo(() => (model ? partLines(model) : []), [model]);
  const empty = !model?.parts.length;
  const left = room === "design" ? lines.length > 1 : !empty;
  const right = !side && !empty && (room === "test" || (room === "design" && (picked || !!model?.params.length)));
  const L = left ? EDGE + (narrow ? 236 : 268) : 0;
  const wide = sideWidth(side, win.w);
  const R = side ? wide + EDGE : right ? EDGE + (narrow ? 290 : 324) : 0;
  const making = useMaking();
  const story = room === "design" && lines.length > 1 && !making;

  // the model sits in what the panels leave free
  useEffect(() => {
    const to: Insets = { l: L, r: R, t: TOP, b: story ? 150 : 96 };
    whenViewport(() => viewport()?.insets(to));
  }, [L, R, story]);

  if (!project) return null;
  // the ask line keeps its place while a card comes and goes; a panel at the side moves it over
  const askR = side ? R : Math.max(R, empty ? 0 : EDGE + (narrow ? 290 : 324));
  const askL = empty ? 0 : Math.max(L, EDGE + (narrow ? 236 : 268));
  return (
    <div className="kl" data-room={room} data-empty={empty || undefined} data-story={story || undefined} data-sheet={sheet || app || undefined} style={{ "--l": `${side ? L : askL}px`, "--r": `${askR}px` } as React.CSSProperties} {...drop.handlers}>
      <StepDropOverlay show={drop.over} />
      <div className="kl-stage">
        <ErrorBoundary label="3D view">
          <Viewport light />
        </ErrorBoundary>
      </div>
      {/* a drawing sheet or one of the design's apps takes the middle of the window; the switch brings the model back */}
      {(sheet || app) && (
        <div className="kl-sheet">
          <ErrorBoundary label="Drawings">
            <DrawingView />
          </ErrorBoundary>
          <ErrorBoundary label="App">
            <AppView />
          </ErrorBoundary>
          <DrawingSwitch />
        </div>
      )}
      <Top />
      <PreviewBanner />
      {!sheet && !app && (
        <div className="kl-room" key={`${project.id}:${room}`}>
          <ErrorBoundary label="Panels">
            {model && !empty && room === "design" && <DesignRoom lines={lines} model={model} />}
            {model && !empty && room === "test" && <TestRoom />}
            {model && !empty && room === "build" && <BuildRoom model={model} />}
          </ErrorBoundary>
        </div>
      )}
      {side && !sheet && !app && <Side id={side} width={wide} />}
      {/* (the whole conversation has a line to write on of its own) */}
      {!sheet && !app && side !== "chat" && (
        <ErrorBoundary label="Ask">
          <Ask lines={lines} empty={empty} />
        </ErrorBoundary>
      )}
      <Coach bottom={96} />
      <Thumbnails />
      <RefViewer />
      <SketchPad />
    </div>
  );
}
