// Fixes tried before they are offered. A finding that expects a change to cure it carries the change
// (CheckItem.tryFix: a screw the length that fits its hole, a hex pocket turned to its nut's flats, a part moved out of
// what it is drawn into or out of a moving part's way). Each change is made to a copy of the design's source and the
// copy is checked as the design itself would be (engine.ts trialReport). A fix is offered only when the finding is
// gone and no other check fails or warns that did not before; what each attempt did is kept, to say why none was.

import { parseShared } from "../lang/parser";
import { fmtNum } from "../lang/values";
import type { CheckItem, CheckStatus, FixIdea } from "./checks";
import type { Model } from "./model";
import { applyQuick } from "./quickCommands";

export interface FixTried {
  idea: FixIdea;
  /** what the change is, to show and to apply: "Use M3×6 instead of M3×8 for motor_screws" */
  title: string;
  /** the design's source with the change made */
  src: string;
  /** the finding is gone, and nothing else fails or warns that did not */
  ok: boolean;
  /** the finding as it stands after the change, when it is still there */
  left?: CheckItem;
  /** findings the change brings, or makes worse */
  added: CheckItem[];
  /**
   * warnings about the finding's own parts that it hid and the change brings out (a bracket drawn into its base, moved
   * up onto it: nothing fastens it there): told, but they do not stop the fix being offered
   */
  shows: CheckItem[];
  /** other findings it clears as well */
  cleared: CheckItem[];
  ms: number;
  /** what the trial's time went on, ms (engine.ts trialReport) */
  steps?: Record<string, number>;
}

// ---------- the changes ----------

/** The source with an idea's change made, and what it is in words; null when the design does not have it that way. */
export function ideaEdit(idea: FixIdea, src: string, model: Model): { src: string; title: string } | null {
  switch (idea.k) {
    case "move": {
      const r = applyQuick({ k: "move", by: idea.by, target: idea.block }, { src, model, target: idea.block });
      return r.ok ? { src: r.src, title: r.title.replace(/^Moved /, "Move ") } : null;
    }
    case "screw-length":
      return screwLength(src, idea.block, idea.length);
    case "turn-hex":
      return turnHex(src, idea.block, idea.af, idea.deg);
  }
}

/** lib.screw(size, length, …): the length written as a number, changed (or given, where the default was used). */
function screwLength(src: string, block: string, length: number): { src: string; title: string } | null {
  const stmt = parseShared(src).program.stmts.find((s) => s.k === "component" && s.name === block);
  if (!stmt || stmt.k !== "component") return null;
  const callee = src.slice(stmt.call.callee.span.start, stmt.call.callee.span.end).replace(/\s+/g, "");
  if (callee !== "lib.screw") return null;
  const plain = stmt.call.args.filter((a) => !a.name);
  const size = plain[0];
  const arg = stmt.call.args.find((a) => a.name === "length") ?? plain[1];
  const L = fmtNum(length, 1);
  const sizeText = size ? src.slice(size.value.span.start, size.value.span.end).replace(/^"|"$/g, "") : "";
  let next: string;
  let was = "";
  if (arg) {
    // a length worked out from other values is the designer's to change
    if (arg.value.k !== "num" || (arg.value.unit && arg.value.unit !== "mm")) return null;
    was = fmtNum(arg.value.v, 1);
    next = src.slice(0, arg.value.span.start) + L + src.slice(arg.value.span.end);
  } else if (size && stmt.call.args[0] === size) {
    next = src.slice(0, size.span.end) + `, ${L}` + src.slice(size.span.end);
  } else return null;
  return { src: next, title: `Use ${sizeText}×${L}${was ? ` instead of ${sizeText}×${was}` : ""} for ${block}` };
}

/** A sum of plain numbers (5.5 + 0.3), or NaN. */
function plainSum(text: string): number {
  const t = text.replace(/\s+/g, "");
  if (!/^[+-]?\d*\.?\d+([+-]\d*\.?\d+)*$/.test(t)) return NaN;
  return (t.match(/[+-]?\d*\.?\d+/g) ?? []).reduce((s, x) => s + Number(x), 0);
}

const angle = (d: number) => {
  const a = ((((d + 180) % 360) + 360) % 360) - 180;
  return fmtNum(a, 2);
};

/** The ngon(6, …) in a part (the one `af` across the flats, where it has several) turned `deg` more by its rot:. */
function turnHex(src: string, block: string, af: number, deg: number): { src: string; title: string } | null {
  const stmt = parseShared(src).program.stmts.find((s) => s.k === "part" && s.name === block);
  if (!stmt) return null;
  const from = stmt.span.start;
  const text = src.slice(from, stmt.span.end);
  const calls: { open: number; close: number; inner: string }[] = [];
  const re = /\bngon\s*\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let k = m.index + m[0].length;
    for (; k < text.length && depth; k++) {
      if (text[k] === "(") depth++;
      else if (text[k] === ")") depth--;
    }
    if (depth) continue;
    const open = m.index + m[0].length;
    const inner = text.slice(open, k - 1);
    if (/^\s*6\s*(,|$)/.test(inner)) calls.push({ open: from + open, close: from + k - 1, inner });
  }
  const afOf = (inner: string) => plainSum(/\baf\s*:\s*([^,)]+)/.exec(inner)?.[1] ?? "");
  const pick = calls.length === 1 ? calls : calls.filter((c) => Math.abs(afOf(c.inner) - af) < 0.05);
  if (pick.length !== 1) return null;
  const c = pick[0];
  const rot = /(\brot\s*:\s*)([^,)]+)/.exec(c.inner);
  let inner: string;
  if (!rot) inner = `${c.inner.replace(/\s*$/, "")}, rot: ${angle(deg)}`;
  else {
    const old = plainSum(rot[2]);
    const value = Number.isFinite(old) ? angle(old + deg) : `${rot[2].trim()} ${deg < 0 ? "-" : "+"} ${fmtNum(Math.abs(deg), 2)}`;
    inner = c.inner.slice(0, rot.index) + rot[1] + value + c.inner.slice(rot.index + rot[0].length);
  }
  return { src: src.slice(0, c.open) + inner + src.slice(c.close), title: `Turn the hex pocket in ${block} ${fmtNum(Math.abs(deg), 1)}°` };
}

// ---------- what a change did ----------

/** Categories a trial works out as the design's own report does: not wiring, simulations or analyses, which follow the open design as it runs. */
const COMPARED = new Set<CheckItem["category"]>(["requirement", "brief", "interference", "access", "motion", "gears", "process", "assembly", "fit", "knocks", "springs"]);
const bad = (s: CheckStatus | undefined) => s === "fail" || s === "warn";
// the contacts between parts the assembly checks measure for the open design only
const compared = (i: CheckItem) => COMPARED.has(i.category) && !i.id.startsWith("dfa:");

/** Every finding's status by its id and the ids of the copies it stands for (reportPasses.ts groupSame). */
function statuses(items: CheckItem[]): Map<string, CheckItem> {
  const out = new Map<string, CheckItem>();
  for (const i of items) for (const id of [i.id, ...(i.also ?? [])]) if (!out.has(id) || bad(i.status)) out.set(id, i);
  return out;
}

/** What a change did to a finding and to the rest of the report. */
export function judgeTrial(item: CheckItem, before: CheckItem[], after: CheckItem[]): Pick<FixTried, "ok" | "left" | "added" | "shows" | "cleared"> {
  const ids = [item.id, ...(item.also ?? [])];
  const was = statuses(before);
  const now = statuses(after);
  const left = ids.map((id) => now.get(id)).find((i) => !!i && bad(i.status));
  const mine = (i: CheckItem) => [i.id, ...(i.also ?? [])].some((id) => ids.includes(id));
  const worse = (i: CheckItem) => {
    const olds = [i.id, ...(i.also ?? [])].map((id) => was.get(id)?.status);
    if (!olds.some(bad)) return true;
    return i.status === "fail" && !olds.includes("fail");
  };
  const brought = after.filter((i) => bad(i.status) && compared(i) && !mine(i) && worse(i));
  let cleared = before.filter((i) => bad(i.status) && compared(i) && !mine(i) && ![i.id, ...(i.also ?? [])].some((id) => bad(now.get(id)?.status)));
  // the same trouble with the same parts, told in other words (a bracket "not held up" while drawn into its base
  // "only rests on" it once moved onto it): no worse, so not brought by the change
  const sameParts = (x: CheckItem, y: CheckItem) => !!x.parts?.length && x.parts.length === y.parts?.length && x.parts.every((p) => y.parts!.includes(p));
  const reworded = (i: CheckItem) => cleared.find((j) => j.category === i.category && sameParts(i, j) && (i.status === "warn" || j.status === "fail"));
  // a warning about only the finding's own parts was hidden by it (two parts drawn into each other are not told they
  // merely rest on each other)
  const own = new Set(item.parts ?? []);
  const hidden = (i: CheckItem) => i.status === "warn" && !!i.parts?.length && own.size > 0 && i.parts.every((p) => own.has(p));
  const shows = brought.filter((i) => hidden(i) || reworded(i));
  const rewordedFrom = new Set(shows.map(reworded).filter((j): j is CheckItem => !!j));
  cleared = cleared.filter((j) => !rewordedFrom.has(j));
  const added = brought.filter((i) => !shows.includes(i));
  return { ok: !left && !added.length, left, added, shows, cleared };
}

/** Why a change was not offered, in words: "it still stands 0.3 mm in", "then: rear_pod floats (and 2 more)". */
export function whyNot(t: FixTried): string {
  if (t.left) return t.left.figure ? `it then still reads ${t.left.figure}` : "the check still fails";
  const first = t.added[0];
  return first ? `then ${first.status === "fail" ? "fails" : "warns"}: ${first.title}${t.added.length > 1 ? ` (and ${t.added.length - 1} more)` : ""}` : "";
}

/**
 * Try a finding's fixes in turn, each on a copy of the design (`check` gives the copy's report: engine.ts trialReport),
 * until one works. Null when the trials were stopped (the design changed meanwhile, or `wanted` turned false).
 */
export async function tryFixes(
  item: CheckItem,
  live: { src: string; model: Model; items: CheckItem[] },
  check: (src: string) => Promise<{ report: { items: CheckItem[] }; steps?: Record<string, number> } | null>,
  wanted: () => boolean,
  onTry?: (title: string) => void,
): Promise<FixTried[] | null> {
  const out: FixTried[] = [];
  const seen = new Set<string>();
  const ideas = [...(item.tryFix ?? [])];
  for (let n = 0; n < ideas.length; n++) {
    const idea = ideas[n];
    const edit = ideaEdit(idea, live.src, live.model);
    if (!edit || edit.src === live.src || seen.has(edit.src)) continue;
    seen.add(edit.src);
    onTry?.(edit.title);
    const t0 = performance.now();
    const trial = await check(edit.src);
    if (!wanted()) return null;
    // a change that does not read, build or check is not offered
    if (!trial) continue;
    const tried: FixTried = { idea, title: edit.title, src: edit.src, ...judgeTrial(item, live.items, trial.report.items), ms: performance.now() - t0, ...(trial.steps ? { steps: trial.steps } : {}) };
    out.push(tried);
    if (tried.ok) break;
    // a move that went the right way but not far enough (a standoff through a board drawn too low): as much again as
    // is left, tried next, twice at most
    const more = grown(idea, tried, item);
    if (more && (idea.k !== "move" || (idea.grown ?? 0) < 2)) ideas.splice(n + 1, 0, more);
  }
  return out;
}

/** The move again, longer by what the trial left of the finding, when nothing else got worse and less is left. */
function grown(idea: FixIdea, tried: FixTried, item: CheckItem): FixIdea | null {
  if (idea.k !== "move" || tried.added.length || !tried.left || tried.left.margin === undefined || item.margin === undefined) return null;
  const left = -tried.left.margin;
  if (!(left > 0) || left >= -item.margin - 1e-6) return null;
  const len = Math.hypot(...idea.by);
  if (!(len > 0)) return null;
  const k = (len + left + 0.02) / len;
  return { ...idea, by: idea.by.map((v) => Math.round(v * k * 100) / 100) as [number, number, number], grown: (idea.grown ?? 0) + 1 };
}
