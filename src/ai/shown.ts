// What one reader (a chat conversation, or Claude Code on a project) was last shown of the design summary and the
// checks, so that the next edit's answer gives only what changed. On the robot dog an edit's answer was about 34,000
// characters, nearly all of it the same as the last one: every machining plan, print warning and passing check again.
// Each answer stays in the conversation and is read again at every later step, so a build paid for them many times.

import type { CheckItem, CheckReport, CheckStatus } from "../core/checks";

/** One entry of the design summary: what it is about, its text, and the things it lists, each by its name. */
export interface SummaryEntry {
  key: string;
  text: string;
  items?: { name: string; text: string }[];
  /** its items are lines of their own under the key */
  block?: boolean;
  /** given in full in every answer (the design's size, source errors) */
  always?: boolean;
}

interface ShownCheck {
  status: CheckStatus;
  line: string;
  title: string;
}

export interface Shown {
  /** the summary's entries by key, as last shown */
  summary: Map<string, SummaryEntry> | null;
  /** every check as last shown, by key (see checkKeys) */
  checks: Map<string, ShownCheck> | null;
  /** the first answer they build on: once it has left the conversation, the chat starts again from a full answer */
  ref?: string;
  /**
   * Answers are numbered, each saying which one it follows, for a reader that may not be alone: Claude Code's
   * subagents call the same tools, so its main conversation can tell when it missed some and ask for every check.
   */
  numbered?: boolean;
  n: number;
  /** whether the answer being made gives only some of what changed */
  partial?: boolean;
}

export const newShown = (numbered?: boolean): Shown => ({ summary: null, checks: null, numbered, n: 0 });

export function forget(shown: Shown) {
  shown.summary = shown.checks = null;
  shown.ref = undefined;
}

/**
 * "changes": what changed since the reader's last results, which this answer then becomes. "full": everything, which
 * becomes its last results. "peek": what changed, leaving its last results as they were (for a note that may be
 * taken back).
 */
export type ShowHow = "changes" | "full" | "peek";

/** One check as Claude reads it in a list. */
export function checkLine(i: CheckItem): string {
  // machine checks say how they were established: rules, calculation or a physical test still to do
  const basis = i.basis === "electrical rules" || i.basis === "calculation" || i.basis === "physical test" || i.basis === "virtual test" ? `; ${i.basis}` : "";
  const fix = i.fix ? ` Fix: ${i.fix}` : "";
  const action = i.action ? ` One-click option: ${i.action.label} (${i.action.setting} on the part's process).` : "";
  return `  - [${i.status}] (${i.category}${basis}) ${i.title}: ${i.detail}${fix}${action}${i.parts?.length ? ` [parts: ${i.parts.join(", ")}]` : ""}`;
}

/** The design summary as an answer gives it: whole the first time, then the entries that changed. */
export function summaryChanges(entries: SummaryEntry[], shown: Shown, how: ShowHow = "changes"): string {
  const before = shown.summary;
  if (how !== "peek") shown.summary = new Map(entries.map((e) => [e.key, e]));
  if (!before || how === "full") return entries.map((e) => e.text).join("\n");
  const out: string[] = [];
  let same = 0;
  let cut = false;
  for (const e of entries) {
    const b = before.get(e.key);
    if (e.always || !b) out.push(e.text);
    else if (b.text === e.text) same++;
    else {
      const t = entryChange(e, b);
      cut ||= t !== e.text;
      out.push(t);
    }
  }
  const keys = new Set(entries.map((e) => e.key));
  for (const key of before.keys()) if (!keys.has(key)) out.push(`${key}: none now.`);
  if (same) out.push("The rest of the design summary is as in your last results.");
  if ((same || cut) && how === "changes") shown.partial = true;
  return out.join("\n");
}

/** An entry that changed: what in it is new or different and what is gone, or all of it when that is shorter. */
function entryChange(e: SummaryEntry, b: SummaryEntry): string {
  if (!e.items || !b.items) return e.text;
  const had = new Set(b.items.map((i) => i.text));
  const names = new Set(e.items.map((i) => i.name));
  const changed = e.items.filter((i) => !had.has(i.text)).map((i) => i.text);
  const gone = b.items.filter((i) => !names.has(i.name)).map((i) => i.name);
  if (!changed.length && !gone.length) return e.text;
  const head = `${e.key}, what changed (the rest as before):`;
  const text = e.block
    ? [head, ...changed, gone.length ? `  gone: ${gone.join(", ")}` : ""].filter(Boolean).join("\n")
    : `${head} ${[...changed, gone.length ? `gone: ${gone.join(", ")}` : ""].filter(Boolean).join("; ")}`;
  return text.length < e.text.length ? text : e.text;
}

/** Each check by a key that holds from one report to the next: its id, and its place among the checks sharing one. */
function checkKeys(r: CheckReport): [string, CheckItem][] {
  const seen = new Map<string, number>();
  return r.items.map((i) => {
    const n = seen.get(i.id) ?? 0;
    seen.set(i.id, n + 1);
    return [n ? `${i.id}#${n}` : i.id, i];
  });
}

/**
 * The checks as an answer gives them: all of them the first time (`full`, the usual list), then every failing one,
 * the others that are new or changed, the ones that now pass and the ones gone, with a count of the rest.
 */
export function reportChanges(r: CheckReport, shown: Shown, full: (r: CheckReport) => string, how: ShowHow = "changes", limit = 60): string {
  const before = shown.checks;
  const now = new Map(checkKeys(r).map(([k, i]): [string, ShownCheck] => [k, { status: i.status, line: checkLine(i), title: i.title }]));
  if (how !== "peek") shown.checks = now;
  if (!before || how === "full") return full(r);
  const c = r.counts;
  const lines = [`Checks: ${c.pass} pass, ${c.fail} fail, ${c.warn} warn, ${c.pending} pending, ${c.info} info.`];
  const listed: string[] = [];
  const passing: string[] = [];
  const same = new Map<CheckStatus, number>();
  for (const [k, x] of now) {
    const b = before.get(k);
    if (x.status === "pass") {
      if (b?.status !== "pass") passing.push(x.title);
    } else if (x.status !== "fail" && b?.line === x.line) same.set(x.status, (same.get(x.status) ?? 0) + 1);
    else listed.push(b && b.status !== x.status ? `${x.line} (was ${b.status})` : x.line);
  }
  const gone = [...before].filter(([k, b]) => !now.has(k) && b.status !== "pass").map(([, b]) => `${b.title} (was ${b.status})`);
  if (listed.length) {
    lines.push("Failing, new or changed since your last results:", ...listed.slice(0, limit));
    if (listed.length > limit) lines.push(`  - … and ${listed.length - limit} more not shown (fix the ones above, then check again)`);
  }
  if (passing.length) lines.push(`Now passing: ${passing.slice(0, 60).join("; ")}${passing.length > 60 ? `; … (${passing.length - 60} more)` : ""}`);
  if (gone.length) lines.push(`No longer reported: ${gone.slice(0, 40).join("; ")}${gone.length > 40 ? `; … (${gone.length - 40} more)` : ""}`);
  const rest = [...same].map(([s, n]) => `${n} ${s}`).join(", ");
  const changed = listed.length || passing.length || gone.length;
  if (rest) {
    lines.push(`${changed ? "The others are" : "Nothing changed: the checks are"} as in your last results, not repeated here: ${rest} (run_checks lists every check).`);
    if (how === "changes") shown.partial = true;
  } else if (!changed) lines.push("Nothing changed since your last results.");
  return lines.join("\n");
}

/** For a numbered reader: the line an answer that changed its last results starts with. */
export function resultsLabel(shown: Shown): string {
  shown.n++;
  const partial = shown.partial;
  shown.partial = false;
  if (!shown.numbered) return "";
  return partial
    ? `Results ${shown.n}: what changed since results ${shown.n - 1}. If results ${shown.n - 1} are not the last you read (another agent ` +
        "may have made changes since), call run_checks for every check before you rely on what is unchanged."
    : `Results ${shown.n}.`;
}
