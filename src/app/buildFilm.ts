// The build as a film: a reply of Claude's that changed the design keeps its steps in the chat (each tool step's card
// holds the source it left and the checks it ran), so the build can be scrubbed, replayed at any speed, or exported
// as a clip that ends with the Kerf outro (film/buildClip.ts). A step is shown as a preview of its own, with the
// film's bar in place of the preview banner: the design is untouched, and a change of Claude's waiting to be kept
// still waits when the film closes.

import { create } from "zustand";
import type { ChatItem } from "../ai/chat";
import type { StepChecks } from "../core/checkDelta";
import { useDesign } from "../core/engine";
import { download, safeFileName } from "../persist/files";
import { endPreview, previewSource, useProject } from "./project";
import { errorText, toast } from "./ui";
import { viewport } from "./viewportApi";

export const FILM_KEY = "build-film";
export const FILM_SPEEDS = [0.5, 1, 2, 4] as const;
/** how long a step holds at 1×, once it has built */
export const STEP_MS = 1900;

export interface FilmStep {
  source: string;
  /** what Claude said the step did (empty for the design as the reply found it) */
  title: string;
  /** the checks the step ran */
  checks?: StepChecks;
  /** the step left errors in the source */
  error?: boolean;
}

export interface BuildFilm {
  turn: string;
  /** the message that started the reply */
  ask: string;
  steps: FilmStep[];
}

interface FilmState {
  film: BuildFilm | null;
  /** the step shown */
  at: number;
  playing: boolean;
  speed: number;
  /** the step shown is still building */
  building: boolean;
  /** a clip being made: what it is doing and how far through (0 to 1) */
  exporting: { what: string; k: number } | null;
}

export const useBuildFilm = create<FilmState>(() => ({ film: null, at: 0, playing: false, speed: 1, building: false, exporting: null }));
const set = useBuildFilm.setState;
const get = useBuildFilm.getState;

type Tool = Extract<ChatItem, { kind: "tool" }>;

/**
 * A reply's steps, read from the chat: the design as the reply found it, then the design as each of Claude's steps
 * left it (steps that changed something else, such as firmware, are left out), ending with the design as the reply
 * left it. Null when the item is not a change of Claude's.
 */
export function filmSteps(items: ChatItem[], turnId: string): BuildFilm | null {
  const at = items.findIndex((i) => i.id === turnId);
  const t = items[at];
  if (!t || t.kind !== "turn") return null;
  let ask = "";
  const tools: Tool[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "turn") break;
    // Claude Code's stretch of work starts at its line in the chat
    if (it.kind === "outside") {
      ask = `${it.client}'s work`;
      break;
    }
    if (it.kind === "user") {
      // a message sent while Claude worked steers the same reply
      if (it.midRun) continue;
      ask = it.text;
      break;
    }
    if (it.kind === "tool" && it.diff && it.diff.after !== it.diff.before && !/firmware/.test(it.name)) tools.unshift(it);
  }
  const steps: FilmStep[] = [{ source: t.before, title: "" }];
  for (const s of tools) {
    if (s.diff!.after === steps[steps.length - 1].source) continue;
    steps.push({ source: s.diff!.after, title: s.title, ...(s.checks ? { checks: s.checks } : {}), ...(s.status === "error" ? { error: true } : {}) });
  }
  if (steps[steps.length - 1].source !== t.after) steps.push({ source: t.after, title: "Finished" });
  return { turn: turnId, ask, steps };
}

// every play, pause, step or close starts a new generation: a replay still waiting from before stops there
let gen = 0;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Show step i of the film that is open (a preview of the film's own). */
export function showFilmStep(i: number) {
  const f = get().film;
  if (!f) return;
  const k = Math.max(0, Math.min(f.steps.length - 1, Math.round(i)));
  set({ at: k });
  const src = f.steps[k].source;
  if (useProject.getState().preview?.key === FILM_KEY && useDesign.getState().source === src) return;
  previewSource({ key: FILM_KEY, label: "Build film", own: true }, src);
}

/** Resolves once the design shown is built (its parts are in the 3D view), or the wait is cut short. */
export function whenFilmStepBuilt(i: number, stillWanted: () => boolean = () => true, timeoutMs = 90_000): Promise<void> {
  const src = get().film?.steps[i]?.source;
  return new Promise((resolve) => {
    const t0 = performance.now();
    const done = () => {
      const s = useDesign.getState();
      return !src || !stillWanted() || s.source !== src || (s.stage !== "evaluating" && s.stage !== "building") || performance.now() - t0 > timeoutMs;
    };
    if (done()) return resolve();
    const finish = () => {
      clearInterval(poll);
      off();
      resolve();
    };
    const off = useDesign.subscribe(() => done() && finish());
    const poll = setInterval(() => done() && finish(), 250);
  });
}

async function run(from: number, g: number) {
  const f = get().film;
  if (!f) return;
  const live = () => g === gen;
  for (let i = from; i < f.steps.length && live(); i++) {
    // at speed, what the last step set going finishes before the next starts, so the change stays readable
    if (i > from && get().speed > 1) viewport()?.skipEffects();
    showFilmStep(i);
    set({ building: true });
    await whenFilmStepBuilt(i, live);
    if (!live()) return;
    set({ building: false });
    if (i === f.steps.length - 1) break;
    // the hold is cut into short waits so a change of speed takes hold at once
    const t0 = performance.now();
    while (live() && performance.now() - t0 < STEP_MS / get().speed) await sleep(40);
  }
  if (live()) set({ playing: false, building: false });
}

/** Open a reply's film and play it from the start. False when it has nothing to show. */
export function openBuildFilm(items: ChatItem[], turnId: string): boolean {
  const film = filmSteps(items, turnId);
  if (!film || film.steps.length < 2) return false;
  gen++;
  set({ film, at: 0, playing: true, building: false });
  void run(0, gen);
  return true;
}

export function playFilm() {
  const s = get();
  if (!s.film) return;
  const g = ++gen;
  const from = s.at >= s.film.steps.length - 1 ? 0 : s.at;
  set({ playing: true });
  void run(from, g);
}

export function pauseFilm() {
  gen++;
  if (get().playing) set({ playing: false, building: false });
}

export function toggleFilm() {
  if (get().playing) pauseFilm();
  else playFilm();
}

/** Go to a step by hand (scrubbing, the arrow keys): the replay stops there. */
export function goToFilmStep(i: number) {
  if (!get().film) return;
  gen++;
  set({ playing: false, building: false });
  showFilmStep(i);
}

export function setFilmSpeed(speed: number) {
  set({ speed });
}

export function closeBuildFilm() {
  gen++;
  if (!get().film) return;
  set({ film: null, playing: false, building: false, exporting: null });
  if (useProject.getState().preview?.key === FILM_KEY) endPreview(FILM_KEY);
}

/** For the clip maker: hold the replay while it drives the steps itself. */
export function takeFilm(): () => boolean {
  const g = ++gen;
  set({ playing: false, building: false });
  return () => g === gen && !!get().film;
}

/** Make the film that is open into a clip (MP4, ending with the Kerf outro) and save it. */
export async function exportBuildFilm() {
  const f = get().film;
  if (!f || get().exporting) return;
  const name = useDesign.getState().model?.name?.trim() || useProject.getState().current?.name || "Design";
  set({ exporting: { what: "Getting ready", k: 0 } });
  try {
    const { recordBuildFilm } = await import("../film/buildClip");
    const blob = await recordBuildFilm(f, name, (what, k) => {
      if (get().film === f) set({ exporting: { what, k } });
    });
    download(blob, safeFileName(`${name} build`, "mp4"), "video/mp4");
    toast({ kind: "success", title: "Saved the build as a clip", detail: `${(blob.size / 1e6).toFixed(1)} MB, ending with the Kerf outro` });
  } catch (e) {
    // closing the film or pressing play stops a clip on purpose
    if (!(e instanceof Error && e.name === "FilmCancelled"))
      toast({ kind: "error", title: "Could not make the clip", detail: errorText(e) }, 9000);
  } finally {
    if (get().film === f || !get().film) set({ exporting: null });
  }
}

// another preview, another design or an edit took the view: the film is over
useProject.subscribe((s, prev) => {
  if (get().film && prev.preview?.key === FILM_KEY && s.preview?.key !== FILM_KEY) {
    gen++;
    set({ film: null, playing: false, building: false, exporting: null });
  }
});
