// Saved settings for the modelling tools: a fillet of 2 mm on all edges, an M3 insert hole, a 2 mm shell open at the
// top. Each tool keeps its own list (the sizes it uses, and what it is called), saved in this browser for every
// design.

import { create } from "zustand";
import type { ToolForm, ToolId } from "./modelTool";

/** The parts of a tool's form a preset keeps (a tool with none has no presets). */
export const PRESET_KEYS: Partial<Record<ToolId, readonly (keyof ToolForm)[]>> = {
  box: ["w", "d", "h", "newPart"],
  cylinder: ["cd", "ch", "newPart"],
  hole: ["size", "holeD", "fit", "through", "depth"],
  fillet: ["r", "edges", "roundKind", "r2"],
  chamfer: ["r", "edges"],
  shell: ["t", "open"],
  move: ["dx", "dy", "dz"],
  rotate: ["angle", "axis"],
  copy: ["dx", "dy", "dz"],
  pattern: ["patKind", "count", "gap", "patAxis", "spread", "cx", "cy", "cz"],
  mirror: ["mAxis", "mAt"],
};

export interface ToolPreset {
  name: string;
  form: Partial<ToolForm>;
}

/** At most this many presets per tool: the newest are kept. */
export const MAX_PRESETS = 12;
const KEY = "kerf.toolPresets.v1";

type Presets = Partial<Record<ToolId, ToolPreset[]>>;

/** The part of a form a preset of this tool keeps. */
export function presetOf(tool: ToolId, form: ToolForm): Partial<ToolForm> {
  const out: Partial<ToolForm> = {};
  for (const k of PRESET_KEYS[tool] ?? []) (out as Record<string, unknown>)[k] = form[k];
  return out;
}

const same = (a: Partial<ToolForm>, b: Partial<ToolForm>) => JSON.stringify(a) === JSON.stringify(b);

/** A tool's list with a preset added (one with the same settings moves to the front, renamed), newest first. */
export function withPreset(list: readonly ToolPreset[], p: ToolPreset): ToolPreset[] {
  return [p, ...list.filter((q) => !same(q.form, p.form))].slice(0, MAX_PRESETS);
}

/** A stored list made safe: known tools, a name and settings of the kinds the tool's form has. */
export function cleanPresets(raw: unknown): Presets {
  const out: Presets = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [tool, list] of Object.entries(raw as Record<string, unknown>)) {
    const keys = PRESET_KEYS[tool as ToolId];
    if (!keys || !Array.isArray(list)) continue;
    const good: ToolPreset[] = [];
    for (const p of list) {
      if (!p || typeof p !== "object" || typeof (p as ToolPreset).name !== "string") continue;
      const form: Partial<ToolForm> = {};
      for (const k of keys) {
        const v = ((p as ToolPreset).form as Record<string, unknown> | undefined)?.[k];
        if (typeof v === "number" ? Number.isFinite(v) : typeof v === "string" || typeof v === "boolean") (form as Record<string, unknown>)[k] = v;
      }
      if (Object.keys(form).length) good.push({ name: (p as ToolPreset).name.slice(0, 80), form });
    }
    if (good.length) out[tool as ToolId] = good.slice(0, MAX_PRESETS);
  }
  return out;
}

function load(): Presets {
  try {
    return cleanPresets(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return {};
  }
}

export const useToolPresets = create<{ presets: Presets }>(() => ({ presets: typeof localStorage === "undefined" ? {} : load() }));

function store(presets: Presets) {
  useToolPresets.setState({ presets });
  try {
    localStorage.setItem(KEY, JSON.stringify(presets));
  } catch {
    // a browser keeping nothing keeps them until Kerf closes
  }
}

/** Keeps the tool's settings now as a preset with this name. */
export function savePreset(tool: ToolId, form: ToolForm, name: string) {
  if (!PRESET_KEYS[tool]) return;
  const all = useToolPresets.getState().presets;
  store({ ...all, [tool]: withPreset(all[tool] ?? [], { name, form: presetOf(tool, form) }) });
}

export function removePreset(tool: ToolId, index: number) {
  const all = useToolPresets.getState().presets;
  const list = (all[tool] ?? []).filter((_, i) => i !== index);
  store({ ...all, [tool]: list });
}
