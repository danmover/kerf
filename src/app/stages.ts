// The feature tree's pictures and scrubbing through a part's build (ui/left/FeaturesTab.tsx, ui/left/StepScrub.tsx).
// The part open in the tree is built in the kernel a step at a time (kernel/stages.ts), in the background behind
// every build and check, each stage kept here by the hash of the part's recipe up to its step: a step changed
// further down leaves the pictures above it as they are, and a part opened again is not built again. Scrubbing
// shows the part as it was after a step in the 3D view, through the view's own change transition, which lights
// what each step changed (ui/Viewport.tsx reads stagedParts).

import { create } from "zustand";
import { kernel, KernelCrashed } from "../kernel/client";
import { hasDetail, recipeHash, type PartRecipe, type V3 } from "../kernel/recipe";
import type { MeshData } from "../kernel/build";
import type { StageResult } from "../kernel/stages";
import type { EvalPart } from "../core/model";
import type { MeshEntry } from "../core/engine";
import type { Step } from "../core/features";

export interface Stage {
  /** the step this stage is after (its index among the part block's items) */
  step: number;
  /** how many of the part's ops it is built from */
  ops: number;
  key: string;
  recipe: PartRecipe;
}

export interface PartPlan {
  block: string;
  /** the part's geometry hash the plan was made for */
  hash: string;
  detail: boolean;
  stages: Stage[];
}

/**
 * A part's stages: the body, then each step that changes its solid, the last holding every op (what Kerf adds
 * after the steps, such as the holes for screws the design fastens with, is the last step's). Null for a part
 * built some other way (an imported body, a piece of a split part, a part of another design).
 */
export function planStages(part: EvalPart, steps: Step[]): PartPlan | null {
  const marks = part.stepOps;
  const r = part.recipe;
  if (!marks || !r.base || part.split || part.insert || part.imported || part.kind !== "part") return null;
  const body = steps.find((s) => s.kind === "body" && !s.suppressed);
  if (!body) return null;
  const detail = hasDetail(r);
  const out: Stage[] = [];
  const add = (step: number, ops: number) => {
    const recipe: PartRecipe = { ...r, ops: r.ops.slice(0, ops) };
    out.push({ step, ops, key: `${recipeHash(recipe)}${detail ? ":d" : ""}`, recipe });
  };
  add(body.index, marks[body.index] ?? 0);
  for (const s of steps) {
    if (s.index <= body.index || s.suppressed) continue;
    const ops = marks[s.index];
    if (ops !== undefined && ops > out[out.length - 1].ops) add(s.index, ops);
  }
  const last = out[out.length - 1];
  if (last.ops < r.ops.length) {
    out.pop();
    add(last.step, r.ops.length);
  }
  return { block: part.name, hash: part.hash, detail, stages: out };
}

// ---------------------------------------------------------------------------
// Building the stages, in the background

const results = new Map<string, StageResult>();
const failed = new Map<string, string>();
/** stages kept: a few long parts' worth */
const KEEP = 160;

function remember(key: string, r: StageResult) {
  results.delete(key);
  results.set(key, r);
  while (results.size > KEEP) results.delete(results.keys().next().value!);
}

export const useStages = create<{ v: number }>(() => ({ v: 0 }));
const bump = () => useStages.setState((s) => ({ v: s.v + 1 }));

export const stageResult = (key: string): StageResult | undefined => results.get(key);
export const stageError = (key: string): string | undefined => failed.get(key);

let wanted: PartPlan[] = [];
let pumping = false;
let cancelNow: (() => void) | null = null;

const same = (a: PartPlan[], b: PartPlan[]) => a.length === b.length && a.every((p, i) => p.block === b[i].block && p.hash === b[i].hash);

/** Build these parts' stages, in order (the parts open in the feature tree); none stops after the stage being built. */
export function wantStages(plans: PartPlan[]) {
  if (same(plans, wanted)) return;
  const kept = plans.some((p) => wanted.some((w) => w.block === p.block && w.hash === p.hash));
  wanted = plans;
  // the stage being built is for a part no longer open: drop it if the kernel has not started it
  if (!kept) cancelNow?.();
  if (plans.length && !pumping) void pump();
}

/** The next stage to build: the first part's first missing stage (none after one that failed: it would fail too). */
function next(): { plan: PartPlan; i: number } | null {
  for (const plan of wanted) {
    const i = plan.stages.findIndex((s) => !results.has(s.key) && !failed.has(s.key));
    if (i < 0) continue;
    if (i > 0 && failed.has(plan.stages[i - 1].key)) continue;
    return { plan, i };
  }
  return null;
}

async function pump() {
  pumping = true;
  try {
    for (let n = next(); n; n = next()) {
      const { plan, i } = n;
      const s = plan.stages[i];
      const prev = i > 0 ? plan.stages[i - 1] : null;
      try {
        await kernel.ready();
        const job = kernel.stage({ key: s.key, recipe: s.recipe, prev: prev ? { key: prev.key, ops: prev.ops } : null, detail: plan.detail });
        cancelNow = job.cancel;
        remember(s.key, await job.promise);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // dropped because the part was let go, or the kernel restarted: tried again when it is wanted
        if (msg === "cancelled" || e instanceof KernelCrashed) continue;
        failed.set(s.key, msg);
      } finally {
        cancelNow = null;
      }
      bump();
    }
  } finally {
    pumping = false;
  }
}

/** Forget what failed (the kernel was restarted), so it is tried again. */
export function retryStages() {
  failed.clear();
  if (wanted.length && !pumping) void pump();
}

kernel.onReset(() => retryStages());

// ---------------------------------------------------------------------------
// Scrubbing in the 3D view

export interface ScrubState {
  plan: PartPlan | null;
  /** the stage shown */
  at: number;
  playing: boolean;
}

export const useScrub = create<ScrubState>(() => ({ plan: null, at: 0, playing: false }));

let playTimer: ReturnType<typeof setTimeout> | null = null;

/** Show the part as it is after stage `at` (scrubbing starts if it had not). */
export function scrubTo(plan: PartPlan, at: number) {
  stopPlaying();
  useScrub.setState({ plan, at: Math.max(0, Math.min(plan.stages.length - 1, at)), playing: false });
}

/** Back to the part as it is. */
export function endScrub() {
  stopPlaying();
  if (useScrub.getState().plan) useScrub.setState({ plan: null, at: 0, playing: false });
}

function stopPlaying() {
  if (playTimer) clearTimeout(playTimer);
  playTimer = null;
}

/** How long each step shows when the build plays, ms. */
export const PLAY_STEP_MS = 750;

/**
 * Play the build from the start (or from where the scrub is, unless it is at the end): each step in turn, waiting
 * for a stage still being built, and back to the part as it is at the end.
 */
export function playBuild(plan: PartPlan) {
  const cur = useScrub.getState();
  const from = cur.plan?.block === plan.block && cur.at < plan.stages.length - 1 ? cur.at : 0;
  stopPlaying();
  useScrub.setState({ plan, at: from, playing: true });
  const next = () => {
    const s = useScrub.getState();
    if (!s.playing || s.plan !== plan) return;
    if (s.at >= plan.stages.length - 1) {
      playTimer = setTimeout(() => useScrub.getState().playing && endScrub(), PLAY_STEP_MS * 1.6);
      return;
    }
    // wait for the next stage to be built
    if (!results.has(plan.stages[s.at + 1].key)) {
      if (failed.has(plan.stages[s.at + 1].key)) return useScrub.setState({ playing: false });
      playTimer = setTimeout(next, 120);
      return;
    }
    useScrub.setState({ at: s.at + 1 });
    playTimer = setTimeout(next, PLAY_STEP_MS);
  };
  playTimer = setTimeout(next, from === 0 ? PLAY_STEP_MS : 0);
}

export function pauseBuild() {
  stopPlaying();
  useScrub.setState({ playing: false });
}

/** Where the scrub is: the plan, the stage index and its key, while the stage it shows has been built. */
export function scrubbing(): { plan: PartPlan; at: number; stage: Stage; result: StageResult } | null {
  const { plan, at } = useScrub.getState();
  if (!plan) return null;
  // the nearest built stage at or before the one asked for
  for (let i = at; i >= 0; i--) {
    const r = results.get(plan.stages[i].key);
    if (r) return { plan, at: i, stage: plan.stages[i], result: r };
  }
  return null;
}

/**
 * The parts and meshes the 3D view draws while scrubbing: the scrubbed part's copies built only up to the stage,
 * under the stage's own key, so the view's change transition lights what changed from the stage it showed before.
 */
export function stagedParts(parts: EvalPart[], meshes: Map<string, MeshEntry>): { parts: EvalPart[]; meshes: Map<string, MeshEntry> } {
  const s = scrubbing();
  if (!s) return { parts, meshes };
  const key = `stage:${s.stage.key}`;
  let hit = false;
  const out = parts.map((p) => {
    if (p.name !== s.plan.block || p.hash !== s.plan.hash) return p;
    hit = true;
    return { ...p, hash: key, recipe: s.stage.recipe };
  });
  if (!hit) return { parts, meshes };
  const m = new Map(meshes);
  m.set(key, { preview: stageMesh(s.result), volume: 0, bbox: s.result.bbox, rev: 0 });
  return { parts: out, meshes: m };
}

/** A stage's mesh as the 3D view takes it (the face groups say which face each triangle is, for picking). */
function stageMesh(r: StageResult): MeshData {
  return r.mesh;
}

/** The box every picture of a part fits: the part as it is and each stage built so far. */
export function stagesBox(plan: PartPlan, partBox?: [V3, V3]): [V3, V3] | null {
  let lo: V3 | null = partBox ? [...partBox[0]] : null;
  let hi: V3 | null = partBox ? [...partBox[1]] : null;
  for (const s of plan.stages) {
    const r = results.get(s.key);
    if (!r) continue;
    if (!lo || !hi) {
      lo = [...r.bbox[0]];
      hi = [...r.bbox[1]];
      continue;
    }
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], r.bbox[0][k]);
      hi[k] = Math.max(hi[k], r.bbox[1][k]);
    }
  }
  return lo && hi ? [lo, hi] : null;
}
