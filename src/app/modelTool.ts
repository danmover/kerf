// The modelling tools' state, shared by their panel beside the 3D view (ui/ModelTools.tsx) and the handles and
// preview on the model (ui/viewport/ToolLayer.tsx): which tool is open, the spot on the model it works at, its form,
// and the plain command (core/quickCommands) the form makes.

import { create } from "zustand";
import type { Model } from "../core/model";
import type { EdgePreset, QuickCommand } from "../core/quickCommands";
import { setMode } from "./toolbar";
import type { SpotRef } from "./spot";

export type ToolId = "box" | "cylinder" | "hole" | "fillet" | "chamfer" | "shell" | "move" | "rotate" | "copy" | "pattern" | "mirror" | "subtract" | "delete";

/** The modelling tools, in the toolbar's order: what each is called and what it does. */
export const TOOLS: readonly { id: ToolId; label: string; hint: string }[] = [
  { id: "box", label: "Box", hint: "Add a box: on the face you click, or as a new part" },
  { id: "cylinder", label: "Cylinder", hint: "Add a cylinder: on the face you click, or as a new part" },
  { id: "hole", label: "Hole", hint: "Drill a hole where you click" },
  { id: "fillet", label: "Fillet", hint: "Round edges: the one you click, or a set" },
  { id: "chamfer", label: "Chamfer", hint: "Bevel edges: the one you click, or a set" },
  { id: "shell", label: "Shell", hint: "Hollow a part out, leaving a face open" },
  { id: "move", label: "Move", hint: "Move the selected parts" },
  { id: "rotate", label: "Turn", hint: "Turn the selected parts where they are" },
  { id: "copy", label: "Copy", hint: "Copy the selected parts" },
  { id: "pattern", label: "Pattern", hint: "Pattern: copies of the selected parts in a row or round an axis (to pattern a hole or boss inside a part, use the features tab)" },
  { id: "mirror", label: "Mirror", hint: "Mirror: the other hand of the selected part, linked so it follows every change" },
  { id: "subtract", label: "Cut out", hint: "Cut out: cut another part out of the selected one, where it sits (a pocket for a magnet, a hole for a connector)" },
  { id: "delete", label: "Delete", hint: "Delete the selected parts" },
];

export interface ToolForm {
  w: number;
  d: number;
  h: number;
  cd: number;
  ch: number;
  size: string;
  holeD: number;
  through: boolean;
  depth: number;
  fit: "clearance" | "tap" | "insert" | "thread";
  r: number;
  edges: "picked" | EdgePreset;
  /** fillet: one radius all along, one changing to r2 from the end clicked, or the face clicked rounded over */
  roundKind: "even" | "grow" | "full";
  r2: number;
  t: number;
  open: "picked" | "Z" | "-Z" | "-Y" | "Y" | "-X" | "X" | "closed";
  dx: number;
  dy: number;
  dz: number;
  angle: number;
  axis: 0 | 1 | 2;
  newPart: boolean;
  patKind: "line" | "round";
  count: number;
  gap: number;
  patAxis: 0 | 1 | 2;
  spread: number;
  cx: number;
  cy: number;
  cz: number;
  mAxis: 0 | 1 | 2;
  mAt: number;
  cutTool: string;
}

export const TOOL_START: ToolForm = {
  w: 40, d: 30, h: 10, cd: 20, ch: 20,
  size: "M3", holeD: 5, through: true, depth: 8, fit: "clearance",
  r: 1, edges: "picked", roundKind: "even", r2: 3, t: 2, open: "picked",
  dx: 0, dy: 0, dz: 10, angle: 90, axis: 2, newPart: false,
  patKind: "line", count: 3, gap: 30, patAxis: 0, spread: 360, cx: 0, cy: 0, cz: 0,
  mAxis: 0, mAt: 0, cutTool: "",
};

export interface ModelToolState {
  tool: ToolId | null;
  /** the spot on the model the tool works at (a click with the tool open, or the spot a menu opened it at) */
  spot: SpotRef | null;
  form: ToolForm;
}

/**
 * The open modelling tool, so other places (the find palette, right-click menus, the 3D view) can open one or follow
 * it.
 */
export const useModelTool = create<ModelToolState>(() => ({ tool: null, spot: null, form: TOOL_START }));

/** Open one of the modelling tools, working at a spot when one is given; the bar over the view shows it in Design. */
export function openModelTool(tool: ToolId, spot: SpotRef | null = null) {
  setMode("design");
  useModelTool.setState({ tool, spot });
}

/** Change some of the open tool's form. */
export function setToolForm(patch: Partial<ToolForm>) {
  useModelTool.setState((s) => ({ form: { ...s.form, ...patch } }));
}

/**
 * Cut out: the part to cut from is the first one selected; the part cut out of it is the second one selected, else
 * the one the form names, else the first other part. `others` are the parts it could be, by block and label.
 */
export function cutFor(model: Model | null, selected: readonly string[], f: ToolForm): { target: string; tool: string; others: [string, string][] } {
  const blocks = [...new Set(selected.map((id) => model?.parts.find((p) => p.id === id)?.name).filter((n): n is string => !!n))];
  const others = [...new Map((model?.parts ?? []).filter((p) => p.name !== blocks[0]).map((p) => [p.name, p.label])).entries()];
  const tool = f.cutTool && others.some(([n]) => n === f.cutTool) ? f.cutTool : (blocks[1] ?? others[0]?.[0] ?? "");
  return { target: blocks[0] ?? "", tool, others };
}

/** Tools that work on a spot you click (the others work on the selection). */
export const PICKS: Partial<Record<ToolId, "needs" | "may">> = { hole: "needs", box: "may", cylinder: "may", fillet: "may", chamfer: "may", shell: "may" };

/** Tools with handles on the model for their sizes (ui/viewport/ToolLayer.tsx). */
export const HANDLED: ReadonlySet<ToolId> = new Set<ToolId>(["box", "cylinder", "hole", "fillet", "chamfer", "shell", "move", "rotate", "copy", "pattern", "mirror"]);

/** The command a tool's form describes, or null when it is not complete. */
export function commandFor(tool: ToolId, f: ToolForm, spot: SpotRef | null, cut?: { tool: string; target: string }): QuickCommand | null {
  const pos = (v: number) => Number.isFinite(v) && v > 0;
  switch (tool) {
    case "box":
      return [f.w, f.d, f.h].every(pos) ? { k: "new", shape: "box", size: [f.w, f.d, f.h], join: spot ? !f.newPart : undefined } : null;
    case "cylinder":
      return [f.cd, f.ch].every(pos) ? { k: "new", shape: "cylinder", size: [f.cd, f.ch], join: spot ? !f.newPart : undefined } : null;
    case "hole": {
      const custom = f.size === "custom";
      if (custom ? !pos(f.holeD) : false) return null;
      const depth = f.through || !pos(f.depth) ? undefined : f.depth;
      const fit = custom || f.fit === "clearance" ? undefined : f.fit;
      return { k: "hole", size: custom ? undefined : f.size, d: custom ? f.holeD : undefined, through: depth === undefined, depth, fit };
    }
    case "fillet":
    case "chamfer":
      if (tool === "fillet" && f.roundKind === "full") return { k: "full_round" };
      if (tool === "fillet" && f.roundKind === "grow") return pos(f.r) && pos(f.r2) ? { k: "fillet", r: f.r, to: f.r2, edges: f.edges === "picked" ? (spot ? undefined : "all") : f.edges } : null;
      return pos(f.r) ? { k: tool, r: f.r, edges: f.edges === "picked" ? (spot ? undefined : "all") : f.edges } : null;
    case "shell":
      return pos(f.t) ? { k: "shell", t: f.t, open: f.open === "picked" ? (spot ? "here" : "Z") : f.open === "closed" ? null : f.open } : null;
    case "move":
      return [f.dx, f.dy, f.dz].some((v) => Number.isFinite(v) && v !== 0) ? { k: "move", by: [f.dx || 0, f.dy || 0, f.dz || 0] } : null;
    case "rotate":
      return Number.isFinite(f.angle) && f.angle !== 0 ? { k: "rotate", angle: f.angle, axis: f.axis } : null;
    case "copy":
      return { k: "copy", by: [f.dx, f.dy, f.dz].some((v) => Number.isFinite(v) && v !== 0) ? [f.dx || 0, f.dy || 0, f.dz || 0] : undefined };
    case "pattern": {
      const count = Math.round(f.count);
      if (!(count >= 2)) return null;
      if (f.patKind === "line") {
        if (!Number.isFinite(f.gap) || f.gap === 0) return null;
        const step: [number, number, number] = [0, 0, 0];
        step[f.patAxis] = f.gap;
        return { k: "pattern", count, step };
      }
      return Number.isFinite(f.spread) && f.spread !== 0 ? { k: "pattern", count, angle: f.spread, axis: f.patAxis, center: [f.cx || 0, f.cy || 0, f.cz || 0] } : null;
    }
    case "mirror":
      return { k: "mirror", axis: f.mAxis, at: Number.isFinite(f.mAt) ? f.mAt : 0 };
    case "subtract":
      return cut?.tool && cut.target ? { k: "subtract", tool: cut.tool, target: cut.target } : null;
    case "delete":
      return { k: "delete" };
  }
}
