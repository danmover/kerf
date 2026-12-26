// Where each panel is: a tab in the left column, in the dock under the 3D view
// or beside the chat; floating over the view; or in a window of its own (on a
// second monitor). Each task (modelling, simulation, wiring, making) keeps its
// own arrangement, saved on this device: switching task moves the panels to
// where that task had them, with the panel each area showed and its sizes.
//
// The view store's leftTab, dockTab and dockOpen stay what the rest of Kerf
// sets to open a panel. A panel asked for in an area it is not in is shown
// where it is instead: its own area's tab, its floating window brought to the
// front, or its window focused.

import { create } from "zustand";
import { DEFAULT_BAR, cleanBar, type BarSetup } from "./toolbar";
import { useView } from "./view";

export type Area = "left" | "bottom" | "right";
export type Place = Area | "float" | "window";
export type TaskId = "model" | "simulate" | "wire" | "make";

/** A floating panel's place over the workspace, in pixels from its top left. */
export interface Spot {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TaskLayout {
  /** panels away from their usual area, and where they are now */
  moved: Record<string, Place>;
  /** where each panel last floated, kept after it docks for the next time it floats */
  spots: Record<string, Spot>;
  /** the panel each area shows */
  shown: Record<Area, string>;
  /** whether the dock under the 3D view is open */
  dockOpen: boolean;
  /** the side columns' widths and the dock's height */
  sizes: { left: number; right: number; dock: number };
  /** floating panels, back to front */
  stack: string[];
  /** the bar over the 3D view as the person set it out for this task (app/toolbar.ts) */
  bar: BarSetup;
}

export const TASKS: { id: TaskId; label: string; detail: string }[] = [
  { id: "model", label: "Modelling", detail: "Parts and features on the left, the overview and design.kerf below" },
  { id: "simulate", label: "Simulation", detail: "Sizes on the left, analyses below, the checks floating beside the model" },
  { id: "wire", label: "Wiring", detail: "The wiring below, the electronics beside the chat" },
  { id: "make", label: "Making", detail: "How each part is made below, the parts list floating beside the model" },
];

export const SIZE_LIMITS = { left: [220, 460], right: [320, 620], dock: [140, 900] } as const;
const DEFAULT_SIZES = { left: 300, right: 384, dock: 300 };

/** Every panel's usual area, in the order its tabs show. Kept by the panels themselves (ui/panelDefs). */
let homes: { id: string; home: Area }[] = [];
export function setPanelHomes(list: { id: string; home: Area }[]) {
  homes = list;
}
export const homeOf = (id: string): Area | null => homes.find((h) => h.id === id)?.home ?? null;

/** Where a panel is in a layout. */
export function placeOf(l: TaskLayout, id: string): Place | null {
  return l.moved[id] ?? homeOf(id);
}

/** The panels docked in an area: its own in their usual order, then the ones moved there. */
export function panelsIn(l: Pick<TaskLayout, "moved">, area: Area): string[] {
  const own = homes.filter((h) => h.home === area && !l.moved[h.id]).map((h) => h.id);
  const came = Object.keys(l.moved).filter((id) => l.moved[id] === area && homeOf(id));
  return [...own, ...came];
}

/** The panels floating, back to front. */
export function floating(l: TaskLayout): string[] {
  const out = l.stack.filter((id) => l.moved[id] === "float");
  for (const id of Object.keys(l.moved)) if (l.moved[id] === "float" && !out.includes(id)) out.push(id);
  return out;
}

export function preset(task: TaskId): TaskLayout {
  const base: TaskLayout = { moved: {}, spots: {}, shown: { left: "structure", bottom: "overview", right: "chat" }, dockOpen: true, sizes: { ...DEFAULT_SIZES }, stack: [], bar: cleanBar(DEFAULT_BAR) };
  switch (task) {
    case "model":
      return base;
    case "simulate":
      // the simulate tab shows instead where the design has scenarios to run (Dock falls back when it isn't shown)
      return { ...base, shown: { ...base.shown, left: "params", bottom: "analysis" }, sizes: { ...base.sizes, dock: 380 }, moved: { checks: "float" }, stack: ["checks"] };
    case "wire":
      return { ...base, shown: { ...base.shown, bottom: "wiring" }, sizes: { ...base.sizes, dock: 360 }, moved: { build: "right" } };
    case "make":
      return { ...base, shown: { ...base.shown, bottom: "make" }, sizes: { ...base.sizes, dock: 360 }, moved: { bom: "float" }, stack: ["bom"] };
  }
}

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.round(Math.min(hi, Math.max(lo, v)));

/** A stored layout made safe to use: unknown values dropped, a panel in its own area not counted as moved, windows floating (they don't reopen by themselves). */
export function cleanLayout(raw: unknown, task: TaskId): TaskLayout {
  const p = preset(task);
  if (!raw || typeof raw !== "object") return p;
  const r = raw as Partial<TaskLayout>;
  const moved: Record<string, Place> = {};
  for (const [id, place] of Object.entries(r.moved ?? {})) {
    const at = place === "window" ? "float" : place;
    if (at === "left" || at === "bottom" || at === "right" || at === "float") if (homeOf(id) && homeOf(id) !== at) moved[id] = at;
  }
  const spots: Record<string, Spot> = {};
  for (const [id, s] of Object.entries(r.spots ?? {})) if (s && [s.x, s.y, s.w, s.h].every((n) => Number.isFinite(n))) spots[id] = { x: Math.round(s.x), y: Math.round(s.y), w: Math.round(s.w), h: Math.round(s.h) };
  const shown = { ...p.shown };
  for (const a of ["left", "bottom", "right"] as const) if (typeof r.shown?.[a] === "string") shown[a] = r.shown[a];
  const sz = r.sizes ?? p.sizes;
  return {
    moved,
    spots,
    shown,
    dockOpen: typeof r.dockOpen === "boolean" ? r.dockOpen : p.dockOpen,
    sizes: {
      left: clamp(Number(sz.left) || p.sizes.left, SIZE_LIMITS.left),
      right: clamp(Number(sz.right) || p.sizes.right, SIZE_LIMITS.right),
      dock: clamp(Number(sz.dock) || p.sizes.dock, SIZE_LIMITS.dock),
    },
    stack: Array.isArray(r.stack) ? r.stack.filter((id): id is string => typeof id === "string" && moved[id] === "float") : [],
    bar: cleanBar(r.bar),
  };
}

const KEY = "kerf.panels.v1";
const TASK_IDS = TASKS.map((t) => t.id);

interface PanelsState {
  task: TaskId;
  layouts: Record<TaskId, TaskLayout>;
  /** the panel a request just brought forward (a floating one flashes) */
  raised: { id: string; nonce: number } | null;
}

/** The sizes the workspace kept before layouts were per task, so the first one opens as it was. */
function oldSizes(): Partial<TaskLayout["sizes"]> {
  const read = (k: string) => {
    try {
      const v = Number(localStorage.getItem(k));
      return Number.isFinite(v) && v > 0 ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const out: Partial<TaskLayout["sizes"]> = {};
  const left = read("kerf.layout.left");
  const right = read("kerf.layout.right");
  const dock = read("kerf.layout.dock");
  if (left) out.left = left;
  if (right) out.right = right;
  if (dock) out.dock = dock;
  return out;
}

function load(): Pick<PanelsState, "task" | "layouts"> {
  let saved: { task?: string; layouts?: Record<string, unknown> } | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    /* storage blocked, or not ours */
  }
  const layouts = {} as Record<TaskId, TaskLayout>;
  for (const id of TASK_IDS) layouts[id] = cleanLayout(saved?.layouts?.[id], id);
  if (!saved) {
    const old = oldSizes();
    for (const id of TASK_IDS) layouts[id] = cleanLayout({ ...layouts[id], sizes: { ...layouts[id].sizes, ...old, ...(id === "model" ? {} : { dock: layouts[id].sizes.dock }) } }, id);
  }
  const task = TASK_IDS.includes(saved?.task as TaskId) ? (saved!.task as TaskId) : "model";
  return { task, layouts };
}

export const usePanels = create<PanelsState>(() => ({ ...load(), raised: null }));

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { task, layouts } = usePanels.getState();
    try {
      localStorage.setItem(KEY, JSON.stringify({ task, layouts }));
    } catch {
      /* storage blocked: the layout lasts this session */
    }
  }, 300);
}

/** Re-reads the saved layouts (the panels' areas are known only once the panels list is set), and shows what they show. */
export function reloadLayouts() {
  usePanels.setState(load());
  const l = layoutNow();
  syncing = true;
  useView.setState({ leftTab: l.shown.left, dockTab: l.shown.bottom, dockOpen: l.dockOpen });
  syncing = false;
}

/** Whether panels go where the layouts put them: on in the desktop and tablet workspace, off on a phone (one panel at a time, each in its place). */
let active = false;
export function setPanelsActive(on: boolean) {
  active = on;
}

export const layoutNow = () => {
  const s = usePanels.getState();
  return s.layouts[s.task];
};

function change(fn: (l: TaskLayout) => TaskLayout) {
  const s = usePanels.getState();
  usePanels.setState({ layouts: { ...s.layouts, [s.task]: fn(s.layouts[s.task]) } });
  save();
}

/** Sets out the bar over the 3D view for the task on now. */
export function setBar(fn: (b: BarSetup) => BarSetup) {
  change((l) => ({ ...l, bar: cleanBar(fn(l.bar)) }));
}

/** Puts a panel somewhere: an area (as its shown tab), floating, or a window of its own. */
export function movePanel(id: string, to: Place, spot?: Spot) {
  const home = homeOf(id);
  if (!home) return;
  const from = placeOf(layoutNow(), id);
  if (from === to && !spot) return;
  change((l) => {
    const moved = { ...l.moved };
    if (to === home) delete moved[id];
    else moved[id] = to;
    const shown = { ...l.shown };
    if (to === "left" || to === "bottom" || to === "right") shown[to] = id;
    const stack = [...l.stack.filter((x) => x !== id), ...(to === "float" ? [id] : [])];
    return { ...l, moved, shown, stack, spots: spot ? { ...l.spots, [id]: spot } : l.spots, dockOpen: to === "bottom" ? true : l.dockOpen };
  });
  syncing = true;
  // the area it left shows its first panel, if it was showing this one
  const v = useView.getState();
  const after = layoutNow();
  if (from === "left" && v.leftTab === id) useView.setState({ leftTab: panelsIn(after, "left")[0] ?? v.leftTab });
  if (from === "bottom" && v.dockTab === id) useView.setState({ dockTab: panelsIn(after, "bottom")[0] ?? v.dockTab });
  if (to === "left") useView.setState({ leftTab: id });
  else if (to === "bottom") useView.setState({ dockTab: id, dockOpen: true });
  syncing = false;
  const now = useView.getState();
  change((x) => ({ ...x, shown: { ...x.shown, left: now.leftTab, bottom: now.dockTab }, dockOpen: now.dockOpen }));
}

/** Back where it usually is. */
export const dockHome = (id: string) => {
  const home = homeOf(id);
  if (home) movePanel(id, home);
};

export function setSpot(id: string, spot: Spot) {
  change((l) => ({ ...l, spots: { ...l.spots, [id]: spot } }));
}

export function setSize(which: keyof TaskLayout["sizes"], px: number) {
  change((l) => ({ ...l, sizes: { ...l.sizes, [which]: clamp(px, SIZE_LIMITS[which]) } }));
}

export function showInArea(area: Area, id: string) {
  change((l) => ({ ...l, shown: { ...l.shown, [area]: id } }));
}

/** Brings a floating panel to the front. */
export function raise(id: string, flash = false) {
  const l = layoutNow();
  if (l.stack[l.stack.length - 1] !== id) change((x) => ({ ...x, stack: [...x.stack.filter((y) => y !== id), id] }));
  if (flash) usePanels.setState({ raised: { id, nonce: Date.now() } });
}

/** Switches to a task's layout, keeping the one it leaves as it was. */
export function setTask(task: TaskId) {
  const s = usePanels.getState();
  if (s.task === task) return;
  const v = useView.getState();
  const leaving = { ...s.layouts[s.task], shown: { ...s.layouts[s.task].shown, left: v.leftTab, bottom: v.dockTab }, dockOpen: v.dockOpen };
  usePanels.setState({ task, layouts: { ...s.layouts, [s.task]: leaving } });
  const next = usePanels.getState().layouts[task];
  syncing = true;
  useView.setState({ leftTab: next.shown.left, dockTab: next.shown.bottom, dockOpen: next.dockOpen });
  syncing = false;
  save();
}

/** Puts a task's layout back the way Kerf sets it out. */
export function resetTask(task: TaskId = usePanels.getState().task) {
  const s = usePanels.getState();
  const fresh = preset(task);
  usePanels.setState({ layouts: { ...s.layouts, [task]: fresh } });
  if (task === s.task) {
    syncing = true;
    useView.setState({ leftTab: fresh.shown.left, dockTab: fresh.shown.bottom, dockOpen: fresh.dockOpen });
    syncing = false;
  }
  save();
}

/**
 * A screen without the panel areas (Kerf Light) shows one panel at a time, or none (null). Undefined: the areas are up
 * and the layouts say.
 */
const useOnly = create<{ id: string | null | undefined }>(() => ({ id: undefined }));
export const setOnlyPanel = (id: string | null | undefined) => useOnly.setState({ id });

/** Whether a panel can be seen now: the shown tab of an open area, floating, or in its own window. */
export function panelVisible(id: string): boolean {
  const only = useOnly.getState().id;
  if (only !== undefined) return only === id;
  const l = layoutNow();
  const v = useView.getState();
  switch (placeOf(l, id)) {
    case "left":
      return v.leftTab === id;
    case "bottom":
      return v.dockOpen && v.dockTab === id;
    case "right":
      return l.shown.right === id;
    case "float":
    case "window":
      return true;
    default:
      return false;
  }
}

/** The same, kept current for a component. */
export function usePanelVisible(id: string): boolean {
  const only = useOnly((s) => (s.id === undefined ? undefined : s.id === id));
  const place = usePanels((s) => placeOf(s.layouts[s.task], id));
  const right = usePanels((s) => s.layouts[s.task].shown.right === id);
  const shown = useView((s) => (place === "left" ? s.leftTab === id : place === "bottom" ? s.dockOpen && s.dockTab === id : false));
  if (only !== undefined) return only;
  return place === "float" || place === "window" ? true : place === "right" ? right : shown;
}

/** Focuses a panel's own window (set by the windows layer). */
let focusWindow: (id: string) => void = () => {};
export function onFocusWindow(fn: (id: string) => void) {
  focusWindow = fn;
}

// A panel asked for where it isn't (by Find, a button, a check) shows where it is instead;
// the area that was asked keeps the tab it had. Changes to the shown tabs and the dock are kept in the task's layout.
let syncing = false;
useView.subscribe((s, prev) => {
  if (syncing || !homes.length || !active) return;
  const l = layoutNow();
  const route = (id: string, asked: Area): boolean => {
    const at = placeOf(l, id);
    if (!at || at === asked) return false;
    syncing = true;
    useView.setState(asked === "left" ? { leftTab: prev.leftTab } : { dockTab: prev.dockTab, dockOpen: prev.dockOpen });
    if (at === "left") useView.setState({ leftTab: id });
    else if (at === "bottom") useView.setState({ dockTab: id, dockOpen: true });
    syncing = false;
    if (at === "right") showInArea("right", id);
    else if (at === "float") raise(id, true);
    else if (at === "window") focusWindow(id);
    return true;
  };
  if (s.dockTab !== prev.dockTab && route(s.dockTab, "bottom")) return;
  if (s.leftTab !== prev.leftTab && route(s.leftTab, "left")) return;
  if (s.leftTab !== l.shown.left || s.dockTab !== l.shown.bottom || s.dockOpen !== l.dockOpen) change((x) => ({ ...x, shown: { ...x.shown, left: s.leftTab, bottom: s.dockTab }, dockOpen: s.dockOpen }));
});
