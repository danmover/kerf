// What the two halves of the 3D view share while two takes on a design sit side by side (app/compare.ts): the results
// each draws, so a probe over one half can read the other at the same point of the parts, and a mark each half can
// show where the probe over the other one is.

import type * as THREE from "three";
import type { ResultsOverlay } from "./resultsOverlay";

export const compareLink: {
  /** the results drawn on the left half (the main view) and on the right */
  a: ResultsOverlay | null;
  b: ResultsOverlay | null;
  /** show (a point of the parts, as drawn there) or clear the mark on each half */
  markA: ((p: THREE.Vector3 | null) => void) | null;
  markB: ((p: THREE.Vector3 | null) => void) | null;
} = { a: null, b: null, markA: null, markB: null };

/** The value on the right half's results at the point of the parts a probe over the left half found, and where it is drawn there. */
export function otherSide(hitPoint: THREE.Vector3, part: string): { value: number | null; at: THREE.Vector3 | null } {
  const { a, b } = compareLink;
  if (!a || !b) return { value: null, at: null };
  const rest = a.restPoint(hitPoint);
  const value = b.hasPart(part.replace(/, inside$/, "")) ? b.valueAtRest(rest) : null;
  return { value, at: value === null ? null : b.drawnPoint(rest) };
}
