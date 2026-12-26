// The pen in hand: the marks on the model now, what each can do, and sending them to Claude.

import { create } from "zustand";
import { noteQuick, sendMessage } from "../ai/chat";
import { evaluateOnly, meshes, useDesign, whenChecked } from "../core/engine";
import type { EvalPart } from "../core/model";
import { selectorFor } from "../app/picks";
import { commitSource, onProjectOpen, realSource } from "../app/project";
import { directPicked, roundPicked, runQuickCommand } from "../app/quickRun";
import { useView } from "../app/view";
import { viewport } from "../app/viewportApi";
import { toggleMarkup, useMarkup } from "../ui/Markup";
import { marksNote, readMark, type Act, type Mark } from "./marks";
import { addNote } from "./notes";
import { partLines } from "./parts";
import { trimmed } from "./shapeSource";
import type { P2 } from "./strokes";

export interface LiveMark extends Mark {
  id: number;
  /** when it landed, and when it began to fade (performance.now) */
  born: number;
  gone?: number;
}

interface PenState {
  marks: LiveMark[];
  /** the mark whose bubble is open */
  open: number | null;
  /** the note waiting for its words on the ask line */
  noting: string | null;
  /** a word to the person about the last stroke */
  say: string;
}
const EMPTY: PenState = { marks: [], open: null, noting: null, say: "" };
export const usePen = create<PenState>(() => ({ ...EMPTY }));

/** how long a mark takes to fade, ms */
export const FADE_MS = 350;
/** how long a scribble shows before what is under it goes */
const RUB_MS = 420;

let next = 0;
const live = () => usePen.getState().marks.filter((m) => !m.gone);
/** the marks on the model, not counting ones on their way out */
export const liveMarks = (s: PenState) => s.marks.filter((m) => !m.gone);

/** Let a mark go, or all of them. */
export function fadeMark(id?: number) {
  const now = performance.now();
  usePen.setState((s) => ({ marks: s.marks.map((m) => (!m.gone && (id === undefined || m.id === id) ? { ...m, gone: now } : m)), open: id === undefined || s.open === id ? null : s.open }));
  setTimeout(() => usePen.setState((s) => ({ marks: s.marks.filter((m) => !m.gone || performance.now() - m.gone < FADE_MS) })), FADE_MS + 40);
}

const meshOf = (p: EvalPart) => {
  const e = meshes.get(p.hash);
  return e?.display ?? e?.final ?? e?.preview;
};

/** A stroke has been drawn, in page pixels. Returns whether it landed on anything. */
export function drew(raw: P2[]): boolean {
  const eye = viewport();
  const { model, report } = useDesign.getState();
  usePen.setState({ say: "", noting: null });
  if (!eye || !model) return false;
  const findings = [...(report?.items ?? [])].filter((i) => i.status === "fail" || i.status === "warn").sort((a, b) => (a.status === b.status ? 0 : a.status === "fail" ? -1 : 1));
  const m = readMark(raw, eye, { model, lines: partLines(model), meshOf, findings });
  if (!m) {
    usePen.setState({ open: null, say: "There's nothing under that. Draw right on the model." });
    return false;
  }
  const mark: LiveMark = { ...m, id: ++next, born: performance.now() };
  usePen.setState((s) => ({ marks: [...s.marks, mark], open: mark.now ? null : mark.id }));
  if (mark.now) {
    const act = mark.now;
    setTimeout(() => {
      fadeMark(mark.id);
      doAct(act, mark);
    }, RUB_MS);
  }
  return true;
}

const DID: Record<Mark["kind"], string> = { circle: "Circled", arrow: "Drew an arrow on", edge: "Drew a new edge on", scribble: "Scribbled over" };

/** Do what a mark offers. What it did shows over the ask line, with its undo. */
export function doAct(act: Act, mark: LiveMark) {
  const said = `${DID[mark.kind]} ${mark.name}`;
  if (act.k === "claude") {
    void sendMarks(act.text, [mark]);
    return;
  }
  const res = run(act, mark);
  if (!res.ok) {
    usePen.setState({ open: null, say: res.why });
    fadeMark(mark.id);
    return;
  }
  fadeMark(mark.id);
  noteQuick(said, res, mark.spot);
}

type Done = { ok: true; title: string; detail?: string; before: string; after: string; built: Promise<string | null> } | { ok: false; why: string };

function run(act: Exclude<Act, { k: "claude" }>, mark: LiveMark): Done {
  const model = useDesign.getState().model;
  const block = (id: string) => model?.parts.find((p) => p.id === id)?.name ?? id;
  switch (act.k) {
    case "command":
      return runQuickCommand(act.command, act.spot ? mark.spot : null, act.ids);
    case "faces":
      return directPicked(act.ask, [{ block: block(act.picks[0].partId), faces: selectorFor(act.picks), count: act.picks.length }]);
    case "round":
      return roundPicked("fillet", act.r, [{ block: block(act.picks[0].partId), edges: act.picks.map((p) => p.at) }]);
    case "trim": {
      const before = realSource();
      const label = model?.parts.find((p) => p.name === act.block)?.label ?? act.block;
      try {
        const after = trimmed(before, evaluateOnly, act);
        const broke = evaluateOnly(after).diagnostics.find((d) => d.severity === "error");
        if (broke) return { ok: false, why: `That cut would break the design: ${broke.message}` };
        const title = `Cut ${label} back to the line`;
        commitSource(after, "you", title);
        return { ok: true, title, before, after, built: whyNot(act.block) };
      } catch (e) {
        return { ok: false, why: (e as Error).message };
      }
    }
  }
}

/** Why a part no longer builds once the build has run, or null. */
async function whyNot(name: string): Promise<string | null> {
  const s = await whenChecked();
  const p = s.model?.parts.find((q) => q.name === name);
  return (p && s.buildErrors.get(p.hash)) ?? null;
}

/** "Something's wrong": the mark goes on the Test room's list, and the ask line takes the words for it. */
export function noteMark(mark: LiveMark) {
  const n = addNote({ name: mark.name, partId: mark.partId, ids: mark.ids, line: mark.neat, says: mark.says });
  usePen.setState({ noting: n.id, open: null, say: "" });
  fadeMark(mark.id);
}

/** Words with nothing typed, by what was drawn. */
const DRAWN = "Make the change I drew.";
const LOOK = "Look at what I marked and say what is wrong with it.";

/** Send the marks to Claude: a picture of the view with them on it, what each is on, and what the person says. */
export async function sendMarks(text: string, marks: LiveMark[] = live()) {
  const vp = viewport();
  if (!vp || !marks.length) return;
  const url = await pictureOf(marks);
  const words = text.trim() || (marks.some((m) => m.kind !== "circle") ? DRAWN : LOOK);
  toggleMarkup(false);
  void sendMessage(words, { image: { url, note: marksNote(marks) }, design: true });
}

/** The view as it is, with the marks drawn on it. */
async function pictureOf(marks: LiveMark[]): Promise<string> {
  const vp = viewport()!;
  const r = vp.canvas().getBoundingClientRect();
  const img = new Image();
  img.src = vp.snapshot();
  await img.decode();
  const k = Math.min(1, 1280 / r.width);
  const c = document.createElement("canvas");
  c.width = Math.round(r.width * k);
  c.height = Math.round(r.height * k);
  const x = c.getContext("2d")!;
  // (the view is clear where there is nothing: the stage's own colour goes under it)
  x.fillStyle = "#0d1016";
  x.fillRect(0, 0, c.width, c.height);
  x.drawImage(img, 0, 0, c.width, c.height);
  x.setTransform(k, 0, 0, k, -r.left * k, -r.top * k);
  marks.forEach((m, i) => {
    const line = vp.onPage(m.neat, m.partId).filter((p): p is P2 => !!p);
    inkLine(x, line, { head: m.kind === "arrow" });
    if (marks.length > 1) inkNumber(x, line, i + 1);
  });
  return c.toDataURL("image/jpeg", 0.86);
}

// ---------------------------------------------------------------------------
// Ink

/** the pen's own colours, the same on a light stage and a dark one: a dark edge under them keeps them readable */
const INK = "#ffe7a3";
const NOTED = "#f5b84b";
const EDGE = "rgba(4, 6, 11, 0.72)";

export function inkLine(x: CanvasRenderingContext2D, p: readonly P2[], o: { alpha?: number; noted?: boolean; head?: boolean; glow?: number } = {}) {
  if (p.length < 2 || (o.alpha ?? 1) <= 0.01) return;
  const color = o.noted ? NOTED : INK;
  const path = new Path2D();
  p.forEach((q, i) => (i ? path.lineTo(q[0], q[1]) : path.moveTo(q[0], q[1])));
  if (o.head) {
    const [bx, by] = p[p.length - 1];
    const [ax, ay] = p[Math.max(0, p.length - 9)];
    const t = Math.atan2(by - ay, bx - ax);
    for (const s of [2.6, -2.6]) {
      path.moveTo(bx, by);
      path.lineTo(bx + 15 * Math.cos(t + s), by + 15 * Math.sin(t + s));
    }
  }
  x.save();
  x.globalAlpha = o.alpha ?? 1;
  x.lineCap = x.lineJoin = "round";
  x.strokeStyle = EDGE;
  x.lineWidth = 6.8;
  x.stroke(path);
  x.shadowColor = color;
  x.shadowBlur = o.glow ?? 14;
  x.strokeStyle = color;
  x.lineWidth = 2.8;
  x.stroke(path);
  x.restore();
}

/** A mark's number, on the upper right of it. */
export function inkNumber(x: CanvasRenderingContext2D, p: readonly P2[], no: number, alpha = 1) {
  if (!p.length || alpha <= 0.01) return;
  let [bx, by] = p[0];
  for (const [px, py] of p) if (px - py > bx - by) [bx, by] = [px, py];
  x.save();
  x.globalAlpha = alpha;
  x.beginPath();
  x.arc(bx, by, 11, 0, Math.PI * 2);
  x.fillStyle = NOTED;
  x.fill();
  x.strokeStyle = EDGE;
  x.lineWidth = 2;
  x.stroke();
  x.fillStyle = "#141005";
  x.font = '600 13px "IBM Plex Mono", monospace';
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.fillText(String(no), bx, by + 0.5);
  x.restore();
}

// put down, the pen leaves nothing behind; picked up, the model holds still
useMarkup.subscribe((s, was) => {
  if (s.on === was.on) return;
  if (s.on) {
    usePen.setState({ ...EMPTY });
    useView.setState({ turntable: false, playing: false });
  } else {
    fadeMark();
    usePen.setState({ open: null, noting: null, say: "" });
  }
});
onProjectOpen(() => usePen.setState({ ...EMPTY }));
