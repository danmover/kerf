// Moving panels by hand. Pull a tab out of its row to float it, drag a floating
// panel by its title onto an area to dock it there (the area lights up first),
// or use the menu on any tab: float, its own window, or any area.

import { create } from "zustand";
import type { PointerEvent as ReactPointerEvent } from "react";
import { dockHome, homeOf, layoutNow, movePanel, placeOf, setSpot, type Area, type Place, type Spot } from "../app/panels";
import { openContextMenu, type CtxEntry } from "./ContextMenu";
import { panelDef } from "./panelDefs";
import { Icon } from "./icons";

export interface PanelDrag {
  id: string;
  /** where the panel was when the drag began */
  from: Place;
  /** the floating window's place while it moves, in workspace pixels */
  spot: Spot;
  /** the area under the pointer: let go there and the panel docks in it */
  over: Area | null;
}

export const usePanelDrag = create<{ drag: PanelDrag | null }>(() => ({ drag: null }));

export const AREA_NAMES: Record<Area, string> = { left: "left panel", bottom: "dock below the view", right: "column beside the chat" };

const AREAS: Area[] = ["left", "bottom", "right"];
const EDGE = 56;

const workspace = () => document.querySelector<HTMLElement>(".workspace");

/** Where each area takes a panel, in client pixels: its own box, or a strip along the edge it opens at when it has none. */
export function dropTargets(): { area: Area; r: DOMRect }[] {
  const ws = workspace()?.getBoundingClientRect();
  if (!ws) return [];
  const out: { area: Area; r: DOMRect }[] = [];
  for (const area of AREAS) {
    const r = document.querySelector<HTMLElement>(`[data-area="${area}"]`)?.getBoundingClientRect();
    if (r && r.width > 24 && r.height > 24) out.push({ area, r });
    else if (area === "left") out.push({ area, r: new DOMRect(ws.left, ws.top, EDGE, ws.height) });
    else if (area === "right") out.push({ area, r: new DOMRect(ws.right - EDGE, ws.top, EDGE, ws.height) });
    else {
      const c = document.querySelector<HTMLElement>(".ws-center")?.getBoundingClientRect();
      if (c) out.push({ area, r: new DOMRect(c.left, c.bottom - EDGE, c.width, EDGE) });
    }
  }
  return out;
}

const areaAt = (x: number, y: number): Area | null => dropTargets().find(({ r }) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)?.area ?? null;

/** The workspace's size, and the 3D view's box in it: a panel floats beside the view's right edge, below its toolbar. */
function room() {
  const ws = workspace()?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  const c = document.querySelector<HTMLElement>(".center-stage")?.getBoundingClientRect() ?? ws;
  return { ws, view: new DOMRect(c.left - ws.left, c.top - ws.top, c.width, c.height) };
}

/** Keeps a floating panel on the workspace, big enough to use and with its title in reach. */
export function clampSpot(s: Spot): Spot {
  const { ws } = room();
  const w = Math.round(Math.min(Math.max(260, s.w), ws.width));
  const h = Math.round(Math.min(Math.max(160, s.h), ws.height));
  return { w, h, x: Math.round(Math.min(Math.max(-w + 120, s.x), ws.width - 120)), y: Math.round(Math.min(Math.max(0, s.y), ws.height - 36)) };
}

/** Where a panel floats when it has no place of its own yet: the view's right side, a step down for each one already there. */
export function defaultSpot(index: number): Spot {
  const { ws, view } = room();
  const w = Math.round(Math.min(400, Math.max(280, view.width * 0.36)));
  const h = Math.round(Math.min(560, Math.max(240, view.height * 0.78)));
  return clampSpot({ x: view.x + view.width - w - 16 - index * 28, y: view.y + 58 + index * 28, w, h: Math.min(h, ws.height - view.y - 74) });
}

/** Floats a panel where it last floated, or beside the view. */
export function floatPanel(id: string) {
  const l = layoutNow();
  const n = Object.values(l.moved).filter((p) => p === "float").length;
  movePanel(id, "float", l.spots[id] ? clampSpot(l.spots[id]) : defaultSpot(n));
}

/** Follows the pointer until it lets go: the panel docks in the area under it, or floats where it was dropped. */
function follow(id: string, from: Place, start: PointerEvent | ReactPointerEvent, spot0: Spot, grab: { x: number; y: number }, started = false) {
  const ws = workspace()?.getBoundingClientRect();
  if (!ws) return;
  const x0 = start.clientX;
  const y0 = start.clientY;
  let moving = started;
  const at = (e: PointerEvent): PanelDrag => ({ id, from, over: areaAt(e.clientX, e.clientY), spot: { ...spot0, x: Math.round(e.clientX - ws.left - grab.x), y: Math.round(e.clientY - ws.top - grab.y) } });
  const move = (e: PointerEvent) => {
    if (!moving) {
      if (Math.hypot(e.clientX - x0, e.clientY - y0) < 6) return;
      moving = true;
      document.body.classList.add("panel-dragging");
    }
    usePanelDrag.setState({ drag: at(e) });
  };
  const stop = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key, true);
    document.body.classList.remove("panel-dragging");
    usePanelDrag.setState({ drag: null });
  };
  const up = (e: PointerEvent) => {
    const d = moving ? at(e) : null;
    stop();
    if (!d) return;
    if (d.over) {
      if (d.over !== from) movePanel(id, d.over);
    } else if (from === "float") setSpot(id, clampSpot(d.spot));
    else movePanel(id, "float", clampSpot(d.spot));
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    stop();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("keydown", key, true);
  if (started) {
    document.body.classList.add("panel-dragging");
    usePanelDrag.setState({ drag: at(start as PointerEvent) });
  }
}

/**
 * A tab pressed: a click if it doesn't move, a drag once it is pulled out of its row (sliding along the row
 * does nothing, so a tab row that scrolls still scrolls).
 */
export function tabPointerDown(e: ReactPointerEvent<HTMLElement>, id: string) {
  if (e.button !== 0 || e.pointerType === "touch") return;
  const row = e.currentTarget.closest<HTMLElement>("[role=tablist]")?.getBoundingClientRect();
  const x0 = e.clientX;
  const y0 = e.clientY;
  const l = layoutNow();
  const from = placeOf(l, id);
  if (!from) return;
  const pending = (ev: PointerEvent) => {
    const out = !row || ev.clientY < row.top - 14 || ev.clientY > row.bottom + 14 || ev.clientX < row.left - 14 || ev.clientX > row.right + 14;
    if (!out || Math.hypot(ev.clientX - x0, ev.clientY - y0) < 8) return;
    done();
    const s = l.spots[id] ? clampSpot(l.spots[id]) : defaultSpot(0);
    // held by its title, a little in from the left
    follow(id, from, ev, s, { x: 48, y: 16 }, true);
  };
  const done = () => {
    window.removeEventListener("pointermove", pending);
    window.removeEventListener("pointerup", done);
  };
  window.addEventListener("pointermove", pending);
  window.addEventListener("pointerup", done);
}

/** A floating panel's title pressed: moves the panel (onto an area, docks it). */
export function floatPointerDown(e: ReactPointerEvent<HTMLElement>, id: string, spot: Spot) {
  if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, select")) return;
  const ws = workspace()?.getBoundingClientRect();
  if (!ws) return;
  e.preventDefault();
  follow(id, "float", e, spot, { x: e.clientX - ws.left - spot.x, y: e.clientY - ws.top - spot.y });
}

/** A floating panel's edge pressed: sizes it. */
export function resizePointerDown(e: ReactPointerEvent<HTMLElement>, id: string, spot: Spot, edges: { r?: boolean; b?: boolean; l?: boolean }) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const x0 = e.clientX;
  const y0 = e.clientY;
  let last = spot;
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - x0;
    const dy = ev.clientY - y0;
    const w = edges.r ? spot.w + dx : edges.l ? spot.w - dx : spot.w;
    const next = clampSpot({ x: edges.l ? spot.x + spot.w - Math.max(260, w) : spot.x, y: spot.y, w, h: edges.b ? spot.h + dy : spot.h });
    last = next;
    usePanelDrag.setState({ drag: { id, from: "float", over: null, spot: next } });
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    document.body.classList.remove("panel-sizing");
    usePanelDrag.setState({ drag: null });
    setSpot(id, last);
  };
  document.body.classList.add("panel-sizing");
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** The menu on a panel's tab or title: float it, give it a window of its own, or dock it in any area. */
export function openPanelMenu(at: { x: number; y: number }, id: string) {
  const def = panelDef(id);
  const home = homeOf(id);
  if (!def || !home) return;
  const place = placeOf(layoutNow(), id);
  const entries: CtxEntry[] = [
    { heading: def.label },
    { label: "Float over the view", icon: <Icon.Float size={14} />, run: () => floatPanel(id), disabled: place === "float" },
    { label: "Open in its own window", icon: <Icon.PopOut size={14} />, run: () => movePanel(id, "window"), disabled: place === "window" },
    "sep",
    ...AREAS.map((a): CtxEntry => ({ label: `Dock in the ${AREA_NAMES[a]}`, icon: <Icon.PanelLeft size={14} />, run: () => movePanel(id, a), disabled: place === a })),
  ];
  if (place !== home) entries.push("sep", { label: `Back to the ${AREA_NAMES[home]}`, icon: <Icon.Undo size={14} />, run: () => dockHome(id) });
  openContextMenu(at, entries);
}
