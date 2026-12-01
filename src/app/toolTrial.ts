// A modelling tool's result before it is made (ui/viewport/ToolLayer.tsx). The design is read with the tool's command
// in it, as the tool would write it, and compared part by part with the design as it is: a part the command reshapes
// is built in the design's own kernel a step on from the last step the two share (kernel/stages.ts), the faces it
// made marked; a part it adds is drawn from a part already built when it is a copy of one, else built whole; a part
// it moves is drawn where it goes; a part it takes away is marked. A try is kept by its recipe (app/roundTrial.ts),
// so a size seen before comes back at once.

import { create } from "zustand";
import { evaluateOnly, meshes, useDesign } from "../core/engine";
import type { EvalPart, Model } from "../core/model";
import type { QuickCommand } from "../core/quickCommands";
import type { MeshData } from "../kernel/build";
import { recipeHash, stableStringify, xformMatrix, type PartRecipe, type V3 } from "../kernel/recipe";
import { realSource } from "./project";
import { planQuickCommand } from "./quickRun";
import { meshVolume } from "../analysis/fe/voxel";
import { largestSize, stageTry, type Live } from "./roundTrial";
import type { SpotRef } from "./spot";

/** What a tool does to one part. */
export type ToolChange = "reshaped" | "added" | "moved" | "gone";

/** One part a tool changes. */
export interface ToolPart {
  id: string;
  label: string;
  change: ToolChange;
  /** the part as the tool leaves it (gone: as it is now) */
  part: EvalPart;
  /** reshaped: how many of its steps it shares with the part as it is, −1 when not even its body (the others: −1) */
  at: number;
  /** reshaped: it is moved as well */
  moved?: boolean;
}

/** What a tool's command would do to the design. */
export interface ToolPlan {
  /** the design as it is, and with the command */
  src: string;
  after: string;
  title: string;
  model: Model;
  parts: ToolPart[];
}

/** How many of two recipes' steps are the same from the start, or −1 when anything besides the steps differs. */
export function sharedSteps(a: PartRecipe, b: PartRecipe): number {
  if (stableStringify({ ...a, ops: [] }) !== stableStringify({ ...b, ops: [] })) return -1;
  let i = 0;
  while (i < a.ops.length && i < b.ops.length && stableStringify(a.ops[i]) === stableStringify(b.ops[i])) i++;
  return i;
}

/** The parts that differ between two readings of a design, and how. */
export function partsChanged(was: Model, now: Model): ToolPart[] {
  const before = new Map(was.parts.map((p) => [p.id, p]));
  const placed = (a: EvalPart, b: EvalPart) => stableStringify(a.xf) !== stableStringify(b.xf);
  const out: ToolPart[] = [];
  for (const p of now.parts) {
    const o = before.get(p.id);
    before.delete(p.id);
    if (!o) out.push({ id: p.id, label: p.label, change: "added", part: p, at: -1 });
    else if (o.hash !== p.hash) out.push({ id: p.id, label: p.label, change: "reshaped", part: p, at: sharedSteps(o.recipe, p.recipe), moved: placed(o, p) || undefined });
    else if (placed(o, p)) out.push({ id: p.id, label: p.label, change: "moved", part: p, at: -1 });
  }
  for (const o of before.values()) out.push({ id: o.id, label: o.label, change: "gone", part: o, at: -1 });
  return out;
}

/** What the command would do, without doing it, or why it can't be done. */
export function toolPlan(cmd: QuickCommand, spot: SpotRef | null): ToolPlan | { why: string } {
  const p = planQuickCommand(cmd, spot);
  if (!p.ok) return { why: p.why };
  return { src: p.before, after: p.after, title: p.title, model: p.nextModel, parts: partsChanged(p.model, p.nextModel) };
}

/** What the design would be with its source changed to `after` (a change a button would make), part by part. */
export function sourcePlan(after: string): ToolPlan | { why: string } {
  const src = realSource();
  const s = useDesign.getState();
  const model = src === s.source && s.model ? s.model : evaluateOnly(src);
  const next = evaluateOnly(after);
  const broke = next.diagnostics.find((d) => d.severity === "error" && !model.diagnostics.some((o) => o.message === d.message));
  if (broke) return { why: broke.message };
  return { src, after, title: "", model: next, parts: partsChanged(model, next) };
}

/**
 * What a button under the pointer would do, shown on the model until the pointer leaves it: the design as it would be
 * (a mate's choices), or the plane a sketch would start on (its middle and way out, in the world, and a size, mm).
 */
export const usePeek = create<{ src: string | null; plane: { point: V3; normal: V3; size: number } | null }>(() => ({ src: null, plane: null }));

/**
 * Where the open tool's result stands, for its panel: being worked out, shown on the model, why the command can't be
 * made as it is (cant), or why what it makes doesn't build (failed). Resting: it was just applied, and nothing more
 * is shown until the tool, its form, its spot or the selection changes (else the same change would show again).
 * Handles: how many it has on the model. Most: the largest size that builds (a shell's wall, a fillet's radius), once
 * found; null when none does.
 */
export const useToolShown = create<{ state: "off" | "trying" | "shown" | "cant" | "failed"; why?: string; resting?: boolean; handles?: number; most?: number | null }>(() => ({ state: "off" }));

/** The open tool was applied: its result is in the design, so it rests until it is changed. */
export function restToolPreview() {
  useToolShown.setState({ resting: true });
}

/** The open tool's panel, for the 3D view: apply the tool as its button does (Enter on the model). */
export const toolActions: { apply?: () => void } = {};

/** One part as the tool would leave it, ready to draw. */
export interface ToolShown {
  id: string;
  change: ToolChange;
  mesh: MeshData;
  /** where the faces the tool made begin in mesh.indices (0: the whole part is new or moved) */
  changedFrom: number;
  /** where it sits, column-major (as xformMatrix gives it) */
  matrix: number[];
  color: string;
  /** reshaped and moved as well: drawn where it goes, not in place of the part */
  moved?: boolean;
}

export type ToolTried = { ok: true; parts: ToolShown[] } | { ok: false; why: string; id: string };

/** the most parts a try builds: a change that reaches further shows on these, the rest stay as they are */
export const MOST_PARTS = 24;

const built = (hash: string) => {
  const m = meshes.get(hash);
  return m?.display ?? m?.preview ?? null;
};

/** Build what the plan changes, a part at a time. Null when cancelled (a newer try came). */
export async function tryPlan(plan: ToolPlan, live: Live = {}): Promise<ToolTried | null> {
  const out: ToolShown[] = [];
  for (const p of plan.parts.slice(0, MOST_PARTS)) {
    const matrix = xformMatrix(p.part.xf);
    const color = p.part.color;
    if (p.change !== "reshaped") {
      // a copy, a part moved or taken away: drawn from the part already built
      const mesh = built(p.part.hash);
      if (mesh) {
        out.push({ id: p.id, change: p.change, mesh, changedFrom: 0, matrix, color });
        continue;
      }
      if (p.change !== "added") continue;
    }
    const recipe = p.part.recipe;
    // carried on from the steps it shares with the part as it is (its body alone, at least), so its new faces show
    const prev = p.change === "reshaped" && p.at >= 0 ? { key: recipeHash({ ...recipe, ops: recipe.ops.slice(0, p.at) }), ops: p.at } : null;
    const res = await stageTry(recipe, prev, live);
    if (!res) return null;
    if ("why" in res) return { ok: false, why: res.why, id: p.id };
    out.push({ id: p.id, change: p.change, mesh: res.mesh, changedFrom: p.change === "reshaped" ? res.changedFrom : 0, matrix, color, moved: p.moved });
  }
  return { ok: true, parts: out };
}

/** The steps whose size largestStep changes. */
export type SizedStep = "shell" | "fillet" | "chamfer";

/** The volume of a part as the view draws it now (of its mesh, so like for like with a try's), if it is drawn. */
function volumeAsIs(id: string): number | null {
  const part = useDesign.getState().model?.parts.find((q) => q.id === id);
  const m = part && meshes.get(part.hash);
  const d = m?.display ?? m?.preview;
  return d ? meshVolume(d) : null;
}

/**
 * The largest size the step a plan adds builds with, up to `hi`: a shell's wall, a fillet's or chamfer's size. The
 * part's recipe is tried with that step's size changed, halving between one that builds and one that doesn't (the
 * design isn't read again for each); tries are kept as any are, so going back to one is at once. Null when none does,
 * or `wanted` turns false first.
 */
export function largestStep(plan: ToolPlan, op: SizedStep, hi: number, wanted: () => boolean, live: Live = {}): Promise<number | null> {
  const p = plan.parts.find((x) => x.change === "reshaped" && x.part.recipe.ops.slice(Math.max(0, x.at)).some((o) => o.op === op));
  if (!p) return Promise.resolve(null);
  const recipe = p.part.recipe;
  const from = Math.max(0, p.at);
  const prev = p.at >= 0 ? { key: recipeHash({ ...recipe, ops: recipe.ops.slice(0, p.at) }), ops: p.at } : null;
  // a wall as thick as the part leaves nothing hollow: a shell counts only when it takes some of the part away
  const was = op === "shell" ? volumeAsIs(p.id) : null;
  return largestSize(
    async (v) => {
      const ops = recipe.ops.map((o, k) => (k < from || o.op !== op ? o : o.op === "shell" ? { ...o, t: v } : o.op === "fillet" || o.op === "chamfer" ? { ...o, r: v } : o));
      const res = await stageTry({ ...recipe, ops }, prev, live);
      if (!res || "why" in res) return res && false;
      if (!was) return true;
      const now = meshVolume(res.mesh);
      return now < was * 0.99 && now > was * 0.02;
    },
    hi,
    wanted,
  );
}
