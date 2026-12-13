// Named snapshots contain one task's arrangement and display choices only.
// Provider settings, shortcuts, project contents and the path tracer stay independent.
import { ACCENTS, cleanPins, LIGHTING_IDS, updateSettings, useSettings, type LabTool, type Settings } from "./settings";
import { cleanLayout, replaceLayout, setTask, TASKS, usePanels, type TaskId, type TaskLayout } from "./panels";
import { cleanLook, LOOK_DEFAULTS } from "./lighting";

type Display = Pick<
  Settings,
  | "theme"
  | "accent"
  | "labPins"
  | "grid"
  | "edges"
  | "focusBlur"
  | "floorGloss"
  | "lighting"
  | "lightAngle"
  | "look"
  | "quality"
  | "cablesInModel"
  | "wiringLook"
  | "wiringSolid"
>;
export type Workspace = { name: string; task: TaskId; focus: boolean; layout: TaskLayout; display: Display };
export const WORKSPACE_KEY = "kerf.workspaces.v1";
export const MAX_WORKSPACES = 8;

export function workspaceName(text: string) {
  return text
    .replace(/[\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

function displayOf(s: Display): Display {
  return {
    theme: s.theme === "light" || s.theme === "system" ? s.theme : "dark",
    accent: ACCENTS.includes(s.accent) ? s.accent : "Blue",
    labPins: cleanPins(s.labPins),
    grid: s.grid === true,
    edges: s.edges === true,
    focusBlur: s.focusBlur === true,
    floorGloss: s.floorGloss === true,
    lighting: LIGHTING_IDS.includes(s.lighting) ? s.lighting : "product",
    lightAngle: Number.isFinite(s.lightAngle) ? ((Math.round(s.lightAngle) % 360) + 360) % 360 : 0,
    look: cleanLook(s.look),
    quality: s.quality === "draft" || s.quality === "high" ? s.quality : "balanced",
    cablesInModel: s.cablesInModel === true,
    wiringLook: s.wiringLook === "see" || s.wiringLook === "solid" ? s.wiringLook : "ghost",
    wiringSolid: s.wiringSolid === true,
  };
}

export function captureWorkspace(name: string): Workspace {
  const { task, layouts } = usePanels.getState();
  return {
    name: workspaceName(name),
    task,
    focus: usePanels.getState().focusView,
    layout: cleanLayout(layouts[task], task),
    display: displayOf(useSettings.getState()),
  };
}

export function readWorkspaces(raw: string | null): Workspace[] {
  const list: Workspace[] = [];
  try {
    const values: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(values)) return [];
    for (const item of values) {
      if (typeof item?.name !== "string" || !TASKS.some((t) => t.id === item.task) || !item.layout || !item.display) continue;
      const name = workspaceName(item.name);
      if (!name || list.some((w) => w.name.toLowerCase() === name.toLowerCase())) continue;
      list.push({
        name,
        task: item.task,
        focus: item.focus === true,
        layout: cleanLayout(item.layout, item.task),
        display: displayOf(item.display),
      });
      if (list.length === MAX_WORKSPACES) break;
    }
  } catch {
    // Leave a corrupt store alone until the user explicitly saves.
  }
  return list;
}

type Starter = { name: string; note: string; task: TaskId; lighting: string; pins: LabTool[] };
export const STARTERS: Starter[] = [
  { name: "Design", note: "Grid and outlined edges", task: "model", lighting: "studio", pins: ["planner", "sweep"] },
  { name: "Wire", note: "Visible cables and pins", task: "wire", lighting: "inspection", pins: ["connections", "guide"] },
  { name: "Build", note: "Parts list and assembly", task: "make", lighting: "workshop", pins: ["guide", "planner"] },
  { name: "Present", note: "Clean view and reflections", task: "model", lighting: "product", pins: [] },
];

// A starter respects existing panel positions. The saved version recalls the exact task layout.
export function startWorkspace(starter: Starter): Workspace {
  const present = starter.name === "Present";
  const current = usePanels.getState().layouts[starter.task];
  const layout = cleanLayout(current, starter.task);
  if (!present) layout.dockOpen = true;
  if (starter.task === "wire" || starter.task === "make") {
    const tab = starter.task === "wire" ? "wiring" : "make";
    const area = layout.moved[tab] ?? "bottom";
    if (area !== "float" && area !== "window") layout.shown[area] = tab;
  }
  return {
    name: starter.name,
    focus: present,
    task: starter.task,
    layout,
    display: {
      ...displayOf(useSettings.getState()),
      labPins: [...starter.pins],
      lighting: starter.lighting,
      lightAngle: 0,
      look: cleanLook(LOOK_DEFAULTS),
      grid: starter.name === "Design",
      edges: !present,
      floorGloss: present,
      focusBlur: present,
      cablesInModel: starter.task !== "model",
      wiringLook: "ghost",
      wiringSolid: false,
    },
  };
}

/** Undo must also recover the target task's layout when it was not the active task. */
export function applyWorkspace(snapshot: Workspace) {
  const { task, layouts } = usePanels.getState();
  const focusView = usePanels.getState().focusView;
  const previous = displayOf(useSettings.getState());
  setTask(snapshot.task);
  replaceLayout(snapshot.task, cleanLayout(snapshot.layout, snapshot.task));
  usePanels.setState({ focusView: snapshot.focus });
  updateSettings(displayOf(snapshot.display));
  return () => {
    replaceLayout(snapshot.task, layouts[snapshot.task]);
    setTask(task);
    usePanels.setState({ focusView });
    updateSettings(previous);
  };
}
