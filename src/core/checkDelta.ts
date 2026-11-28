// What a change did to the checks: the hard checks it fixed and the ones it broke, and for each step of Claude's
// the kinds of check that ran on it (chat.ts tool steps, ui/ChatPanel.tsx), and for a change waiting to land the
// same against the design as it was (app/proposal.ts).

import type { CheckReport, CheckStatus } from "./checks";

/** The checks as they stood: the counts, and the hard checks failing (title by id). */
export interface ChecksThen {
  counts: Record<CheckStatus, number>;
  failing: Record<string, string>;
}

/** The checks one of Claude's steps ran, as its row in the chat lists them. */
export interface StepChecks {
  pass: number;
  fail: number;
  warn: number;
  /** each kind of check that ran (the report's categories), how many, and how many of them failed; failing kinds first */
  kinds: { kind: string; n: number; fail: number }[];
  /** the hard checks the step fixed, and the ones it broke (their titles) */
  fixed: string[];
  broke: string[];
}

export function checksOf(r: CheckReport): ChecksThen {
  const failing: Record<string, string> = {};
  for (const i of r.items) if (i.status === "fail") failing[i.id] = i.title;
  return { counts: { ...r.counts }, failing };
}

/** The hard checks failing in `was` that pass in `now` (fixed) and the ones failing in `now` that did not (broke). */
export function checkShift(was: ChecksThen | null, now: ChecksThen | null): { fixed: string[]; broke: string[] } {
  if (!was || !now) return { fixed: [], broke: [] };
  return {
    fixed: Object.keys(was.failing)
      .filter((id) => !(id in now.failing))
      .map((id) => was.failing[id]),
    broke: Object.keys(now.failing)
      .filter((id) => !(id in was.failing))
      .map((id) => now.failing[id]),
  };
}

/** The checks as Claude last saw them, which each step's checks are told against: set when a reply starts. */
let seen: ChecksThen | null = null;

export function noteChecksSeen(c: ChecksThen | null) {
  seen = c;
}

/** A step's checks against the ones Claude saw before it; the step's become the ones the next step is told against. */
export function stepChecksNow(r: CheckReport): StepChecks {
  const out = stepChecks(r, seen);
  seen = checksOf(r);
  return out;
}

/** A step's checks: the report it left, against the checks as they stood before it (null when not known). */
export function stepChecks(r: CheckReport, was: ChecksThen | null): StepChecks {
  const kinds = new Map<string, { n: number; fail: number }>();
  for (const i of r.items) {
    if (i.status !== "pass" && i.status !== "fail" && i.status !== "warn") continue;
    const k = kinds.get(i.category) ?? { n: 0, fail: 0 };
    k.n++;
    if (i.status === "fail") k.fail++;
    kinds.set(i.category, k);
  }
  const shift = checkShift(was, checksOf(r));
  return {
    pass: r.counts.pass,
    fail: r.counts.fail,
    warn: r.counts.warn,
    kinds: [...kinds].map(([kind, v]) => ({ kind, ...v })).sort((a, b) => b.fail - a.fail || b.n - a.n || a.kind.localeCompare(b.kind)),
    fixed: shift.fixed,
    broke: shift.broke,
  };
}
