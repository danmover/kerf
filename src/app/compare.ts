// Two takes on a design side by side in the 3D view. The view splits in two: on the left the design as it is, with the
// study shown on it; on the right another study of it, an earlier version of it, or one of the alternatives Claude
// compared. The halves keep one camera, a probe over either half reads both, and the parts that differ stand out
// (ui/ComparePane.tsx draws the right half).

import { create } from "zustand";
import type { VersionRecord } from "../persist/db";
import type { StructuralResult } from "../analysis/fe/structural";

/** What the right half shows. */
export type CompareWith =
  /** another study of the design as it is, by its label */
  | { kind: "study"; label: string }
  /** another version of the design: an earlier one (its id), or an alternative Claude tried */
  | { kind: "design"; label: string; source: string; version?: string };

export interface CompareState {
  with: CompareWith | null;
  /** the share of the view's width the left half takes */
  split: number;
  /** the study result drawn on the right half, so the left half draws its own on the same colour scale */
  result: StructuralResult | null;
}

export const SPLIT_MIN = 0.25;
export const SPLIT_MAX = 0.75;

export const useCompare = create<CompareState>(() => ({ with: null, split: 0.5, result: null }));

/** Put something beside the design, or (null) go back to one view. */
export function compareWith(w: CompareWith | null) {
  useCompare.setState(w ? { with: w } : { with: null, result: null });
}

export const stopComparing = () => compareWith(null);

/** Move the line between the halves, as a share of the view's width. */
export function setSplit(f: number) {
  useCompare.setState({ split: Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, Number.isFinite(f) ? f : 0.5)) });
}

/** Whether two picks show the same thing. */
export function sameWith(a: CompareWith | null, b: CompareWith | null): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "study" || b.kind === "study") return a.kind === b.kind && a.label === b.label;
  return a.source === b.source;
}

/** A version to compare with: what it is called beside the design. */
export function versionWith(v: VersionRecord): CompareWith {
  return { kind: "design", label: v.message || "An earlier version", source: v.source, version: v.id };
}

/** The newest saved version that differs from the design as it is, to set beside it; null when there is none. */
export function previousVersion(versions: VersionRecord[], source: string): VersionRecord | null {
  const sorted = [...versions].sort((a, b) => b.ts - a.ts);
  return sorted.find((v) => v.source !== source) ?? null;
}

/**
 * What to set beside the design when asked to compare without saying what: another study when one is shown and the
 * design has more, else the version before this one.
 */
export function defaultWith(studies: string[], shown: string | null, versions: VersionRecord[], source: string): CompareWith | null {
  const other = studies.find((s) => s !== shown);
  if (shown && other) return { kind: "study", label: other };
  const v = previousVersion(versions, source);
  return v ? versionWith(v) : other ? { kind: "study", label: other } : null;
}

/**
 * The study the left half shows when w is set beside the design: the one named, else the one shown (when it is not the
 * study on the right), else, for two studies, the first that is not the right half's; null shows none.
 */
export function leftStudy(w: CompareWith, studies: string[], shown: string | null, left?: string | null): string | null {
  if (left) return left;
  if (w.kind !== "study") return shown;
  if (shown && shown !== w.label) return shown;
  return studies.find((s) => s !== w.label) ?? null;
}

/**
 * How two values compare, in words: "28% lower", "about the same". Given the colour scale's span, a value near nothing
 * on it is "much higher" or "much lower" than another, not a share of a near-zero.
 */
export function differenceWords(a: number, b: number, span?: number): string {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return "";
  const big = Math.max(Math.abs(a), Math.abs(b));
  if (big < 1e-12 || Math.abs(b - a) <= big * 0.02) return "about the same";
  if (span && span > 0 && Math.min(Math.abs(a), Math.abs(b)) < span * 0.02) {
    const d = Math.abs(b - a) / span;
    return d < 0.02 ? "about the same" : `${d < 0.1 ? "a little" : "much"} ${b > a ? "higher" : "lower"}`;
  }
  if (Math.abs(a) < 1e-12) return b > a ? "higher" : "lower";
  const pct = Math.round((Math.abs(b - a) / Math.abs(a)) * 100);
  if (pct >= 1000) return `${fmtTimes(b / a)} ${Math.abs(b) > Math.abs(a) ? "higher" : "lower"}`;
  return `${pct}% ${b > a ? "higher" : "lower"}`;
}

/** The same, said of the right half against the left: "28% higher than the left", "about the same as the left". */
export function besideWords(left: number, right: number, span?: number): string {
  const w = differenceWords(left, right, span);
  if (!w) return "";
  const s = w === "about the same" ? `${w} as the left` : `${w} than the left`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const fmtTimes = (k: number) => `${Math.abs(k) >= 10 ? Math.round(Math.abs(k)) : Math.abs(k).toFixed(1)}×`;
