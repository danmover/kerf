// How a verification case's answers stand against its published ones and its bands, and what CI holds it to.

import type { VerifyCase } from "./cases";

/** within the stage's tighter target, within the plan's band, outside it, or not run on today's solvers */
export type Standing = "target" | "plan" | "outside" | "pending";

/** The answers last recorded on today's solvers (recorded.json), which CI holds each case to. */
export interface Recorded {
  /** the day they were recorded (the file's history says on what) */
  at: string;
  cases: Record<string, { values: number[]; size: string; seconds: number }>;
}

/** each answer's error: its share off the reference, or its difference from it for absolute quantities */
export function errors(c: VerifyCase, values: number[]): number[] {
  return c.quantities.map((q, i) => (q.absolute ? Math.abs(values[i] - q.reference) : Math.abs(values[i] - q.reference) / Math.abs(q.reference)));
}

export const bandsOf = (c: VerifyCase, i: number) => ({ plan: c.quantities[i].plan ?? c.plan, target: c.quantities[i].target ?? c.target });

/** where a case stands: every answer within the stage's target, every one within the plan's band, or some outside it */
export function standing(c: VerifyCase, values: number[] | undefined): Standing {
  if (!c.run || !values) return "pending";
  const e = errors(c, values);
  if (e.every((x, i) => x <= bandsOf(c, i).target)) return "target";
  if (e.every((x, i) => x <= bandsOf(c, i).plan)) return "plan";
  return "outside";
}

/**
 * The most an answer's error may grow from what was recorded before CI fails: no worse than recorded, but for what
 * floating point differs by between machines. Better answers are recorded again (VERIFY_RECORD=1), which tightens it.
 */
export const allowedError = (recorded: number) => recorded * 1.02 + 0.001;

/** an error in words: "2.4%", or the difference itself for an absolute quantity */
export function errorText(c: VerifyCase, i: number, e: number): string {
  if (c.quantities[i].absolute) return `${(e * 100).toFixed(e < 0.001 ? 3 : 2)}%`;
  return `${(e * 100).toFixed(e < 0.01 ? 2 : 1)}%`;
}
