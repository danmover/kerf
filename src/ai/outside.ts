// Claude Code's work as the person sees it in Kerf, on a par with Kerf's own chat. While it works, Kerf's chat shows
// each step it takes, a message typed in the chat reaches it with its next tool answer (as a mid-run message reaches
// Kerf's own Claude), and Pause and Stop hold or end its calls. Once it has finished, its change is shown first, to
// keep or discard, and can be replayed as a film, as a reply's can.
//
// Kerf never sees Claude Code's turns begin or end: a stretch of work starts with a call after a quiet spell, and
// ends when no call has come for IDLE_MS (at once, after Stop).

import { create } from "zustand";
import { useDesign } from "../core/engine";
import { noteChecksSeen, type ChecksThen } from "../core/checkDelta";
import type { Model } from "../core/model";
import { useProject } from "../app/project";
import { checksNow } from "../app/proposal";
import { shotOf, type Shot } from "../app/changeShots";
import { TOOL_TITLES, type ToolOutcome } from "./tools";
import { mainActivityEnd, mainActivityStart, settleActivity, takeMainSteering, takePauseHit } from "./plan";
import { outsideItem, outsidePatch, outsideTurn } from "./chat";
import { isBuilding, stopRun } from "../agents/orchestrator";

/** No call for this long, and Claude Code has finished: its change is shown to keep or discard. */
export const IDLE_MS = 60_000;
/** A paused call waits this long for the person, then Claude Code is told to stop there. */
export const PAUSE_MS = 10 * 60_000;
/** After Stop, calls are refused until Claude Code has been quiet this long (the rest of the response it was in). */
export const STOP_QUIET_MS = 10_000;

export interface OutsideState {
  /** the program working on the design now ("Claude Code"), or null */
  client: string | null;
  since: number;
  /** its calls in this stretch of work, and what it is doing now ("" between calls) */
  steps: number;
  now: string;
  paused: boolean;
  /** why its calls are refused until it has stopped: the person pressed Stop, or asked to pause after a step */
  stopped: string | null;
}

const IDLE: OutsideState = { client: null, since: 0, steps: 0, now: "", paused: false, stopped: null };
export const useOutside = create<OutsideState>(() => ({ ...IDLE }));
const set = useOutside.setState;
const get = useOutside.getState;

/** Claude Code is working on the design: a message typed in Kerf's chat goes to it, not to Kerf's own Claude. */
export const outsideWorking = () => !!get().client;

interface Stretch {
  project: string;
  client: string;
  /** its line in the chat */
  header: string;
  /** the design and its checks as it found them, and a picture of it for the change card */
  before: string;
  beforeModel: Model | null;
  was: ChecksThen | null;
  shot: Promise<Shot | null>;
  /** calls that changed the design */
  edits: number;
  /** calls running or waiting for the person */
  running: number;
  idle: ReturnType<typeof setTimeout> | null;
  /** calls held while the person has paused Claude Code */
  held: (() => void)[];
}
let stretch: Stretch | null = null;
let n = 0;
let refuseUntil = 0;

/** A call of Claude Code's under way: its step in the chat (none for reading the guide) and the design it found. */
export interface OutsideCall {
  name: string;
  /** the chat item showing it, and the tool-use id it is known by (a build's card finds its run by it) */
  item: string | null;
  toolUseId: string;
  source: string;
  ran: number;
}

const STOPPED = "The person stopped you in Kerf. Stop now: make no more tool calls, and tell them what you did and what is left.";
const PAUSED_TOO_LONG =
  "The person paused you in Kerf and has not resumed. Stop here: make no more tool calls, and tell them where you got to; they will tell you when to go on.";

/**
 * A call from Claude Code begins: opens a stretch of work when none is open, and waits while the person has paused
 * Claude Code. `item`: show it as a step in the chat. Returns a refusal instead when the person stopped it.
 */
export async function callStarts(client: string, name: string, o: { item: boolean; title?: string; change?: boolean }): Promise<OutsideCall | { refuse: string }> {
  const project = useProject.getState().current?.id;
  if (!project) return { refuse: "No project is open in Kerf." };
  if (stretch && stretch.project !== project) endStretch();
  const st = get();
  if (st.stopped || Date.now() < refuseUntil) {
    refuseUntil = Date.now() + STOP_QUIET_MS;
    return { refuse: st.stopped ?? STOPPED };
  }
  const s = stretch ?? open(client, project);
  s.running++;
  if (s.idle) clearTimeout(s.idle);
  s.idle = null;
  const title = o.title ?? TOOL_TITLES[name] ?? name;
  set((x) => ({ steps: x.steps + 1, now: title }));
  if (get().paused) {
    const resumed = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), PAUSE_MS);
      s.held.push(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
    const why = get().stopped ?? (resumed ? null : PAUSED_TOO_LONG);
    if (why || stretch !== s) {
      if (!resumed) stopOutside(PAUSED_TOO_LONG);
      settle(s);
      return { refuse: why ?? STOPPED };
    }
  }
  // the change card's "before" picture is taken before the first change lands
  if (o.change && !s.edits) await Promise.race([s.shot, new Promise((r) => setTimeout(r, 4000))]);
  const toolUseId = `outside-${++n}`;
  const item = o.item ? `${toolUseId}-item` : null;
  const ran = Date.now();
  if (item) {
    outsideItem(project, { kind: "tool", id: item, toolUseId, name, status: "running", title, ran });
    mainActivityStart(item, title);
  }
  return { name, item, toolUseId, source: useDesign.getState().source, ran };
}

/**
 * A call has been answered: its step in the chat is filled in, and the person's messages and plan changes since
 * Claude Code's last call are returned, for the answer to carry (`steer`: a call of the lead's, not a subagent's).
 */
export function callEnds(c: OutsideCall, out: { isError?: boolean; card?: ToolOutcome["card"] }, o: { steer: boolean; change: boolean }): string | null {
  const s = stretch;
  const after = useDesign.getState().source;
  const changed = o.change && !out.isError && after !== c.source;
  if (s && c.item) {
    const card = out.card;
    const status = card?.status ?? (out.isError ? "error" : "done");
    outsidePatch(s.project, c.item, (it) =>
      it.kind === "tool"
        ? {
            ...it,
            status,
            title: card?.title ?? it.title,
            detail: card?.detail,
            diff: card?.diff ?? (changed ? { before: c.source, after } : undefined),
            image: card?.image,
            checks: card?.checks,
            ms: Date.now() - c.ran,
          }
        : it,
    );
    mainActivityEnd(c.item, status === "error" ? "error" : "done", card?.title);
  }
  if (s && changed) s.edits++;
  // the person asked in the plan to pause for review once this step was done
  const hit = c.name === "update_plan" ? takePauseHit() : null;
  if (hit) stopOutside(`The person asked to pause for review after “${hit}”, which is done. Stop here: make no more tool calls, and tell them what you did.`);
  if (s) settle(s);
  return o.steer ? takeMainSteering() : null;
}

/** A call is over: with none left, the stretch ends after a quiet spell, or at once when the person stopped it. */
function settle(s: Stretch) {
  s.running = Math.max(0, s.running - 1);
  if (stretch !== s || s.running) return;
  set({ now: "" });
  if (get().stopped) {
    endStretch();
    return;
  }
  s.idle = setTimeout(() => {
    if (stretch === s && !s.running) endStretch();
  }, IDLE_MS);
  (s.idle as { unref?: () => void }).unref?.();
}

function open(client: string, project: string): Stretch {
  const d = useDesign.getState();
  const was = checksNow();
  // each step's checks are told against the design as Claude Code found it
  noteChecksSeen(was);
  const header = `outside-${++n}`;
  const s: Stretch = { project, client, header, before: d.source, beforeModel: d.model, was, shot: shotOf(d.source), edits: 0, running: 0, idle: null, held: [] };
  stretch = s;
  const since = Date.now();
  set({ client, since, steps: 0, now: "", paused: false, stopped: null });
  outsideItem(project, { kind: "outside", id: header, client, started: since });
  return s;
}

/** The stretch of work is over: its line in the chat says so, and its change is shown to keep or discard. */
function endStretch() {
  const s = stretch;
  if (!s) return;
  stretch = null;
  if (s.idle) clearTimeout(s.idle);
  for (const go of s.held.splice(0)) go();
  settleActivity();
  const { steps, stopped } = get();
  outsidePatch(s.project, s.header, (it) => (it.kind === "outside" ? { ...it, ended: Date.now(), steps, stopped: stopped ? true : undefined } : it));
  const after = useDesign.getState().source;
  if (s.edits && after !== s.before && useProject.getState().current?.id === s.project)
    outsideTurn(s.project, { before: s.before, after, edits: s.edits, beforeModel: s.beforeModel, was: s.was, shot: s.shot, by: s.client });
  set({ ...IDLE });
}

/** Hold Claude Code's next calls until the person resumes (a call already running finishes). */
export function pauseOutside(on: boolean) {
  if (!stretch) return;
  set({ paused: on });
  if (!on) for (const go of stretch.held.splice(0)) go();
}

/**
 * Refuse Claude Code's calls from now until it stops, telling it why. Its work so far stays: a parallel build of its
 * subagents is merged as far as they got.
 */
export function stopOutside(why = STOPPED) {
  const s = stretch;
  if (!s) return;
  refuseUntil = Date.now() + STOP_QUIET_MS;
  set({ stopped: why, paused: false, now: "" });
  for (const go of s.held.splice(0)) go();
  if (isBuilding()) stopRun();
  if (!s.running) endStretch();
}

/** For tests: end any stretch at once, as a quiet spell would. */
export function endOutsideNow() {
  refuseUntil = 0;
  endStretch();
}
