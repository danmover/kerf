// Trying a fillet or chamfer on picked edges without making it: what it would look like, whether a size builds, the
// largest size that does, and which of the edges stop a size that fails. The design is read once with the fillet in
// it, to find each part's recipe with it and where the fillet is in the part's steps. Every size after that is that
// recipe with another size, built in the design's own kernel a step on from the part as it was (kernel/stages.ts), so
// a try costs about one fillet; what a try gave is kept here by its recipe, so a size tried once comes back at once.

import { create } from "zustand";
import { evaluateOnly, useDesign } from "../core/engine";
import { applyQuick, type Vec3 } from "../core/quickCommands";
import type { Model } from "../core/model";
import { kernel } from "../kernel/client";
import type { StageResult } from "../kernel/stages";
import { recipeHash, stableStringify, type PartOp, type PartRecipe, type Sel } from "../kernel/recipe";
import { realSource } from "./project";

export type RoundKind = "fillet" | "chamfer";

/** Picked edges on one part (its block), as the anchors the fillet's `near` selectors are written from. */
export interface RoundGroup {
  block: string;
  edges: Vec3[];
}

/**
 * One part a fillet or chamfer goes on: its recipe with it, where it is in its steps, and the key of the part before.
 */
export interface RoundPart {
  block: string;
  label: string;
  recipe: PartRecipe;
  at: number;
  before: string;
}

/** A fillet or chamfer set up for trying, on the design as it was (`src`). */
export interface RoundTrial {
  src: string;
  parts: RoundPart[];
}

type RoundOp = Extract<PartOp, { op: "fillet" | "chamfer" }>;

/** The source with the fillet or chamfer added on each group's edges (as the pick card writes it), or why not. */
export function roundSource(src: string, model: Model, kind: RoundKind, r: number, groups: readonly RoundGroup[]): { src: string; model: Model } | { why: string } {
  let next = src;
  let m = model;
  for (const g of groups) {
    if (!g.edges.length) continue;
    const res = applyQuick({ k: kind, r }, { src: next, model: m, target: g.block, spot: { local: g.edges[0], edges: g.edges } });
    if (!res.ok) return { why: res.why };
    next = res.src;
    m = evaluateOnly(next);
  }
  if (next === src) return { why: "Pick an edge first." };
  const err = m.diagnostics.find((d) => d.severity === "error" && !model.diagnostics.some((o) => o.message === d.message));
  return err ? { why: err.message } : { src: next, model: m };
}

/** Set up trials on the design as it is: read once with a fillet on the groups' edges (any size that writes). */
export function roundTrial(groups: readonly RoundGroup[]): RoundTrial | { why: string } {
  const src = realSource();
  const s = useDesign.getState();
  const model = src === s.source && s.model ? s.model : evaluateOnly(src);
  const made = roundSource(src, model, "fillet", 1, groups);
  if ("why" in made) return made;
  const parts: RoundPart[] = [];
  for (const g of groups) {
    const was = model.parts.find((p) => p.name === g.block);
    const now = made.model.parts.find((p) => p.name === g.block);
    if (!was || !now) continue;
    const old = new Set(was.recipe.ops.map((o) => stableStringify(o)));
    const at = now.recipe.ops.findIndex((o) => o.op === "fillet" && !old.has(stableStringify(o)));
    if (at < 0) return { why: `The fillet could not be found in ${now.label}'s steps` };
    const recipe = { ...now.recipe, ops: now.recipe.ops.slice(0, at + 1) };
    parts.push({ block: g.block, label: now.label, recipe, at, before: recipeHash({ ...recipe, ops: recipe.ops.slice(0, at) }) });
  }
  return parts.length ? { src, parts } : { why: "Pick an edge first." };
}

/** A part's recipe with its fillet (the last step) made a chamfer or fillet of size `r`, on only `edges` if given. */
function withSize(p: RoundPart, kind: RoundKind, r: number, edges?: Sel): PartRecipe {
  const ops = p.recipe.ops.slice();
  const op = ops[p.at] as RoundOp;
  ops[p.at] = { op: kind, r, edges: edges ?? op.edges } as RoundOp;
  return { ...p.recipe, ops };
}

/** What a try gave: each part as it would be (its new faces' triangles last), or why it doesn't build. */
export type Tried = { ok: true; parts: { block: string; stage: StageResult }[] } | { ok: false; why: string; block: string };

/** Tries kept by their recipes, newest last. */
const tried = new Map<string, StageResult | { why: string }>();
const KEEP = 32;

/** The live try, which a newer one cancels. */
export interface Live {
  cancel?: () => void;
}

/** One part tried: kept, or built a step on from the part before. Null when cancelled. */
function tryPart(p: RoundPart, recipe: PartRecipe, live: Live): Promise<StageResult | { why: string } | null> {
  return stageTry(recipe, { key: p.before, ops: p.at }, live);
}

/** A try's key: its recipe, and the stage it carried on from (what it marks as made depends on that). */
const tryKey = (recipe: PartRecipe, prev: { ops: number } | null) => `${recipeHash(recipe)}|${prev ? prev.ops : "whole"}`;

/**
 * A part's recipe tried in the kernel a step on from the part before (`prev`: its key and how many of the steps it
 * has; null: built whole), or what an earlier try of it gave. Null when cancelled.
 */
export async function stageTry(recipe: PartRecipe, prev: { key: string; ops: number } | null, live: Live): Promise<StageResult | { why: string } | null> {
  const key = recipeHash(recipe);
  const kept = tryKey(recipe, prev);
  const was = tried.get(kept);
  if (was) {
    tried.delete(kept);
    tried.set(kept, was);
    return was;
  }
  const job = kernel.stage({ key, recipe, prev, detail: false, views: false });
  let stopped = false;
  live.cancel = () => {
    stopped = true;
    job.cancel();
  };
  let out: StageResult | { why: string };
  try {
    out = await job.promise;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (stopped || why === "cancelled") return null;
    out = { why };
  } finally {
    live.cancel = undefined;
  }
  if (stopped) return null;
  tried.set(kept, out);
  while (tried.size > KEEP) tried.delete(tried.keys().next().value!);
  return out;
}

/**
 * Try the fillet or chamfer at size `r` on every part, or on only some edges of one part (`only`). Null when it was
 * cancelled (a newer try came, or `live.cancel` was called).
 */
export async function tryRound(t: RoundTrial, kind: RoundKind, r: number, live: Live = {}, only?: { block: string; edges: Sel }): Promise<Tried | null> {
  const parts: { block: string; stage: StageResult }[] = [];
  for (const p of t.parts) {
    if (only && p.block !== only.block) continue;
    const res = await tryPart(p, withSize(p, kind, r, only?.edges), live);
    if (!res) return null;
    if ("why" in res) return { ok: false, why: res.why, block: p.block };
    parts.push({ block: p.block, stage: res });
  }
  return { ok: true, parts };
}

/** A size already tried, without trying it: undefined when it has not been. */
export function triedAlready(t: RoundTrial, kind: RoundKind, r: number): Tried | undefined {
  const parts: { block: string; stage: StageResult }[] = [];
  for (const p of t.parts) {
    const res = tried.get(tryKey(withSize(p, kind, r), { ops: p.at }));
    if (!res) return undefined;
    if ("why" in res) return { ok: false, why: res.why, block: p.block };
    parts.push({ block: p.block, stage: res });
  }
  return { ok: true, parts };
}

/**
 * The largest size that builds, by halving between one that builds and one that doesn't: `hi` itself when it builds,
 * null when not even a small one does (or `wanted` turns false first). Eight halvings: to within about a 250th of
 * `hi`, rounded down to a tenth of a millimetre (a hundredth under one).
 */
export async function largestSize(builds: (r: number) => Promise<boolean | null>, hi: number, wanted: () => boolean): Promise<number | null> {
  const first = await builds(hi);
  if (first === null || !wanted()) return null;
  if (first) return hi;
  let lo = 0;
  let top = hi;
  let good: number | null = null;
  for (let i = 0; i < 8 && wanted(); i++) {
    const mid = (lo + top) / 2;
    const ok = await builds(mid);
    if (ok === null || !wanted()) return null;
    if (ok) {
      lo = mid;
      good = mid;
    } else top = mid;
  }
  if (good === null) return null;
  const unit = good < 1 ? 100 : 10;
  return Math.max(Math.floor(good * unit) / unit, 1 / unit);
}

/** The largest size of the fillet or chamfer that builds on all the parts, up to `hi`. */
export function largestRound(t: RoundTrial, kind: RoundKind, hi: number, wanted: () => boolean, live: Live = {}): Promise<number | null> {
  return largestSize(async (r) => {
    const res = await tryRound(t, kind, r, live);
    return res && res.ok;
  }, hi, wanted);
}

/** The anchors of a fillet op's `near` selectors, one each, in order (a single edge or a list of them). */
export function nearList(sel: Sel): { p: Vec3; sel: Sel }[] {
  if (typeof sel === "object" && "s" in sel) {
    if (sel.s === "near") return [{ p: sel.p as Vec3, sel }];
    if (sel.s === "or") return sel.a.flatMap(nearList);
  }
  return [];
}

/**
 * Which edges stop the fillet or chamfer at size `r`, each tried alone: their anchors (in their parts' frames), and
 * whether they fail alone. When none fails alone it is the edges together that do (the rounds run into each other),
 * and every edge of the part that fails is given. One part's single edge is the one without trying. At most `max`
 * tries.
 */
export async function faultyEdges(t: RoundTrial, kind: RoundKind, r: number, wanted: () => boolean, max = 16, live: Live = {}): Promise<{ block: string; edges: Vec3[]; alone: boolean }[] | null> {
  const whole = await tryRound(t, kind, r, live);
  if (!whole || whole.ok) return whole ? [] : null;
  const out: { block: string; edges: Vec3[]; alone: boolean }[] = [];
  let tries = 0;
  // the parts before the one that failed built; those after it were not tried
  const from = t.parts.findIndex((p) => p.block === whole.block);
  for (const p of t.parts.slice(from)) {
    const all = (p.recipe.ops[p.at] as RoundOp).edges;
    if (p.block !== whole.block) {
      const res = await tryRound(t, kind, r, live, { block: p.block, edges: all });
      if (!res) return null;
      if (res.ok) continue;
    }
    const each = nearList(all);
    if (each.length <= 1) {
      out.push({ block: p.block, edges: each.map((x) => x.p), alone: true });
      continue;
    }
    const bad: Vec3[] = [];
    for (const x of each) {
      if (!wanted() || tries++ >= max) break;
      const res = await tryRound(t, kind, r, live, { block: p.block, edges: x.sel });
      if (!res) return null;
      if (!res.ok) bad.push(x.p);
    }
    if (!wanted()) return null;
    out.push(bad.length ? { block: p.block, edges: bad, alone: true } : { block: p.block, edges: each.map((x) => x.p), alone: false });
  }
  return out;
}

/**
 * The fillet or chamfer being chosen for the picked edges, shared by the pick card, the radius arrow on the model and
 * the preview: the size as typed, the kind last pointed at, what is known of the sizes that build, and the edges
 * stopping one that doesn't.
 */
export interface RoundState {
  size: string;
  kind: RoundKind;
  /** the result wanted on the model now: a button pointed at, the size being typed, the arrow held */
  preview: { kind: RoundKind; r: number } | null;
  /** which picks what follows is for (the picks' key) */
  key: string;
  /** the largest size that builds, for each kind looked at: undefined while being found, null when none does */
  max: Partial<Record<RoundKind, number | null>>;
  /** a size found not to build, why, and the picks (by key) of the edges that stop it */
  failed: { kind: RoundKind; r: number; why: string; picks: string[]; alone: boolean } | null;
  /** the size the preview is showing, or trying */
  shown: { kind: RoundKind; r: number; state: "trying" | "shown" | "failed" } | null;
  /** the parts (by id) the preview stands in for: their picked edges are not there in it */
  covered: string[];
}

export const useRound = create<RoundState>(() => ({ size: "1", kind: "fillet", preview: null, key: "", max: {}, failed: null, shown: null, covered: [] }));

/** Making the fillet or chamfer on the picked edges, once it has been tried: set by the 3D view while it is open. */
export const roundActions: { make?: (kind: RoundKind, r: number) => Promise<void> } = {};

/** Why a size doesn't build, in a few words, from what the kernel said and whether an edge fails alone. */
export function shortWhy(why: string, alone: boolean | undefined): string {
  if (/matched no edges/.test(why)) return "the picked edges are not on the part any more";
  if (/more than the \d+ Kerf rounds/.test(why)) return "too many edges in one go";
  if (alone === false) return "the rounds on edges next to each other run into each other";
  return "too big for the faces beside the edge";
}
