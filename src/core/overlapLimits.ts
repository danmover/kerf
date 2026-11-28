// How deep two parts may be drawn into each other before the report says so, given how each is made.
//
// The kernel reports every overlap deeper than a film (kernel/protocol.ts TOUCH_DEPTH), with how deep it is. What that
// depth means depends on the parts: a tenth of a millimetre is nothing between two FDM prints, whose faces are out by
// more, and a press fit between two turned parts.

import { TOUCH_DEPTH } from "../kernel/protocol";
import { PROCESSES } from "../mfg/profiles";
import type { EvalPart } from "./model";

/** How far a bought part's faces are from its drawing, mm: a screw, a bearing, a circuit board. */
const BOUGHT_TOLERANCE = 0.05;
/** The same for a made part that names no way of making it. */
const UNSAID_TOLERANCE = 0.1;
/** Deeper than this and two parts clash however they are made, mm (a little over a tenth, so parts drawn a round 0.1 mm into each other fall on one side of it). */
const CLASH_DEPTH = 0.12;

/** How far a part's faces may be from where they are drawn, mm: the general tolerance of the way it is made. */
function holdsTo(p: EvalPart | undefined): number {
  if (!p || p.kind === "component" || p.processNone || p.imported) return BOUGHT_TOLERANCE;
  return p.process ? PROCESSES[p.process.id].tolerance : UNSAID_TOLERANCE;
}

/**
 * How deep two parts may be drawn into each other. Up to `touch` they only touch: it is under half of what the
 * looser of the two is made to (0.12 mm where one is an FDM print, 0.04 mm between milled parts, 0.02 mm between
 * bought ones), so nothing can be read into it. Past `clash` they do not go together. Between the two is a tight spot.
 */
export function overlapLimits(a: EvalPart | undefined, b: EvalPart | undefined): { touch: number; clash: number } {
  const touch = Math.max(TOUCH_DEPTH, 0.4 * Math.max(holdsTo(a), holdsTo(b)));
  return { touch, clash: Math.max(CLASH_DEPTH, touch) };
}
