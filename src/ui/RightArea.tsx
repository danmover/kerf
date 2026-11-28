// The column beside the 3D view on the right: the chat, as it always was, or
// the chat with other panels docked beside it as tabs (the wiring layout puts
// the build panel there). The chat stays mounted behind another tab, so a
// reply keeps streaming and the feed keeps its place.

import { showInArea, usePanels } from "../app/panels";
import { ChatPanel } from "./ChatPanel";
import { ErrorBoundary } from "./ErrorBoundary";
import { PanelFrame } from "./FloatPanels";
import { panelDef, useAreaIds } from "./panelDefs";
import { TabButton } from "./Dock";

export function RightArea() {
  const ids = useAreaIds("right");
  const want = usePanels((s) => s.layouts[s.task].shown.right);
  const active = ids.includes(want) ? want : ids[0];
  if (!ids.length) return null;
  if (ids.length === 1 && ids[0] === "chat")
    return (
      <ErrorBoundary label="Chat">
        <ChatPanel />
      </ErrorBoundary>
    );
  const def = active ? panelDef(active) : undefined;
  return (
    <div className="panel panel-right area-right">
      <div className="dock-head">
        <div className="tabs" role="tablist" aria-label="Beside the chat">
          {ids.map((id) => (
            <TabButton key={id} id={id} active={id === active} onClick={() => showInArea("right", id)} layoutId="right-tab" />
          ))}
        </div>
      </div>
      <div className="area-body">
        {ids.includes("chat") && (
          <div className="area-pane" hidden={active !== "chat"}>
            <ErrorBoundary label="Chat">
              <ChatPanel />
            </ErrorBoundary>
          </div>
        )}
        {def && active !== "chat" && (
          <div key={active} className="area-pane">
            <PanelFrame def={def} />
          </div>
        )}
      </div>
    </div>
  );
}
