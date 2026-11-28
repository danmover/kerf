// Panels floating over the workspace, and the frame that draws any panel
// outside its own area: its filter or tools and its body, in the container
// its styles expect. A floating panel moves by its title (onto an area, it
// docks there), sizes from its edges, and comes forward when used.

import { useEffect, useState, type FC } from "react";
import { dockHome, floating, homeOf, movePanel, raise, usePanels, type Area, type Spot } from "../app/panels";
import { panelDef, useShownPanels, type PanelDef } from "./panelDefs";
import { AREA_NAMES, clampSpot, defaultSpot, dropTargets, floatPointerDown, openPanelMenu, resizePointerDown, usePanelDrag } from "./panelDrag";
import { FilterField } from "./LeftPanel";
import { ErrorBoundary } from "./ErrorBoundary";
import { Icon } from "./icons";
import "../styles/panels.css";

/** A panel's count or badge after its label, in the model panel's style (lp) or the dock's. */
export function PanelCount({ def, look = "dock" }: { def: PanelDef; look?: "lp" | "dock" }) {
  const cls = look === "lp" ? "lp-tab-count" : "count";
  return def.Count ? (
    <span className={cls}>
      <def.Count />
    </span>
  ) : def.useBadge ? (
    <Badge use={def.useBadge} cls={cls} />
  ) : null;
}
function Badge({ use, cls }: { use: NonNullable<PanelDef["useBadge"]>; cls: string }) {
  const b = use();
  if (b?.count === undefined) return null;
  return (
    <span key={b.count} className={`${cls} ${b.tone ?? ""}`}>
      {b.count}
    </span>
  );
}

/**
 * A panel drawn away from its own area: a model-panel tab gets its filter (or tools) and a scrolling page, a
 * dock tab fills the space as it does in the dock.
 */
export const PanelFrame: FC<{ def: PanelDef }> = ({ def }) => {
  const [filter, setFilter] = useState("");
  const body = (
    <ErrorBoundary label={def.label}>
      <def.Body filter={filter.trim().toLowerCase()} />
    </ErrorBoundary>
  );
  if (def.home === "left")
    return (
      <div className="lp panel-frame">
        {(def.filter || def.Tools) && <div className="lp-tools">{def.Tools ? <def.Tools /> : <FilterField value={filter} onChange={setFilter} placeholder={def.filter!} />}</div>}
        <div className="lp-body">
          <div className="lp-page">{body}</div>
        </div>
      </div>
    );
  if (def.home === "bottom")
    return (
      <div className="dock-body panel-frame">
        <div className="dock-pane">{body}</div>
      </div>
    );
  return <div className="panel-frame">{body}</div>;
};

/** Every floating panel, the one being dragged in, and the area a drop would dock it in. */
export function FloatLayer() {
  const layout = usePanels((s) => s.layouts[s.task]);
  const drag = usePanelDrag((s) => s.drag);
  const shown = useShownPanels();
  const ids = floating(layout).filter((id) => shown[id] !== false && panelDef(id));
  // the window's size changes where a panel without a place of its own floats
  const [, resized] = useState(0);
  useEffect(() => {
    const on = () => resized((n) => n + 1);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const incoming = drag && drag.from !== "float" && !ids.includes(drag.id) ? drag : null;
  return (
    <div className="float-layer">
      {ids.map((id, i) => (
        <FloatPanel key={id} id={id} z={i} spot={drag?.id === id ? drag.spot : layout.spots[id] ? clampSpot(layout.spots[id]) : defaultSpot(i)} moving={drag?.id === id} />
      ))}
      {incoming && <Ghost id={incoming.id} spot={incoming.spot} />}
      {drag?.over && <DockTarget area={drag.over} />}
    </div>
  );
}

function FloatPanel({ id, spot, z, moving }: { id: string; spot: Spot; z: number; moving: boolean }) {
  const def = panelDef(id)!;
  const home = homeOf(id)!;
  const over = usePanelDrag((s) => (s.drag?.id === id ? s.drag.over : null));
  const flash = usePanels((s) => (s.raised?.id === id ? s.raised.nonce : 0));
  return (
    <section
      className={`float-panel ${moving ? "moving" : ""} ${over ? "docking" : ""}`}
      style={{ left: spot.x, top: spot.y, width: spot.w, height: spot.h, zIndex: 20 + z }}
      onPointerDownCapture={() => raise(id)}
      aria-label={`${def.label} panel`}
      data-panel={id}
    >
      <header className="fp-head" onPointerDown={(e) => floatPointerDown(e, id, spot)} onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && dockHome(id)} onContextMenu={(e) => (e.preventDefault(), openPanelMenu({ x: e.clientX, y: e.clientY }, id))}>
        <span className="fp-icon">{def.icon}</span>
        <span className="fp-title">{def.label}</span>
        <PanelCount def={def} />
        <span className="grow" />
        <button className="icon-btn sm" onClick={() => movePanel(id, "window")} aria-label="Open in its own window" data-tip="Open in its own window">
          <Icon.PopOut size={13} />
        </button>
        <button className="icon-btn sm" onClick={() => dockHome(id)} aria-label={`Dock in the ${AREA_NAMES[home]}`} data-tip={`Dock in the ${AREA_NAMES[home]} (or drag it onto any panel area)`}>
          <Icon.DockIn size={13} />
        </button>
        <button className="icon-btn sm" onClick={(e) => openPanelMenu({ x: e.clientX, y: e.clientY }, id)} aria-label="More places for this panel" data-tip="More places">
          <Icon.More size={13} />
        </button>
      </header>
      <div className="fp-body">
        <PanelFrame def={def} />
      </div>
      <span className="fp-edge r" onPointerDown={(e) => resizePointerDown(e, id, spot, { r: true })} />
      <span className="fp-edge l" onPointerDown={(e) => resizePointerDown(e, id, spot, { l: true })} />
      <span className="fp-edge b" onPointerDown={(e) => resizePointerDown(e, id, spot, { b: true })} />
      <span className="fp-edge rb" onPointerDown={(e) => resizePointerDown(e, id, spot, { r: true, b: true })} />
      {flash ? <span key={flash} className="fp-flash" aria-hidden="true" /> : null}
    </section>
  );
}

/** A panel being pulled out of an area: its title and an empty body, where it would float. */
function Ghost({ id, spot }: { id: string; spot: Spot }) {
  const def = panelDef(id);
  const over = usePanelDrag((s) => s.drag?.over);
  if (!def) return null;
  return (
    <div className={`float-panel ghost ${over ? "docking" : ""}`} style={{ left: spot.x, top: spot.y, width: spot.w, height: spot.h, zIndex: 60 }} aria-hidden="true">
      <div className="fp-head">
        <span className="fp-icon">{def.icon}</span>
        <span className="fp-title">{def.label}</span>
      </div>
      <div className="fp-ghost-body">{over ? `Let go to dock it in the ${AREA_NAMES[over]}` : "Let go to float it here"}</div>
    </div>
  );
}

/** The area a panel would dock in, lit up. */
function DockTarget({ area }: { area: Area }) {
  const ws = document.querySelector<HTMLElement>(".workspace")?.getBoundingClientRect();
  const t = dropTargets().find((x) => x.area === area);
  if (!ws || !t) return null;
  return (
    <div className="dock-target" style={{ left: t.r.left - ws.left, top: t.r.top - ws.top, width: t.r.width, height: t.r.height }}>
      <span>Dock in the {AREA_NAMES[area]}</span>
    </div>
  );
}
