// How deep two parts may be drawn into each other before the report says so, given how each is made.
//
// The kernel reports every overlap deeper than a film (kernel/protocol.ts TOUCH_DEPTH), with how deep it is. What that
// depth means depends on the parts: a tenth of a millimetre is nothing between two FDM prints, whose faces are out by
// more, and a press fit between two turned parts.

import { TOUCH_DEPTH } from "../kernel/protocol";
import { optNum, type ResolvedOptions } from "./options";
import type { EvalPart } from "./model";

/**
 * How far a part's faces may be from where they are drawn, mm: the general tolerance of the way it is made (options
 * tol.<process>), a bought part's (tol.bought, 0.05: a screw, a bearing, a circuit board), or a made part's that names
 * no way of making it (tol.unsaid, 0.1).
 */
function holdsTo(p: EvalPart | undefined, o: ResolvedOptions | undefined): number {
  if (!p || p.kind === "component" || p.processNone || p.imported) return optNum(o, "tol.bought");
  return p.process ? optNum(o, `tol.${p.process.id}`) : optNum(o, "tol.unsaid");
}

/**
 * How deep two parts may be drawn into each other. Up to `touch` they only touch: it is under half of what the
 * looser of the two is made to (0.12 mm where one is an FDM print, 0.04 mm between milled parts, 0.02 mm between
 * bought ones), so nothing can be read into it. Past `clash` they do not go together. Between the two is a tight spot.
 * The share (limits.touch_share, 40 %) and the clash depth (limits.clash_depth: a little over a tenth, so parts drawn
 * a round 0.1 mm into each other fall on one side of it) are the options'.
 */
export function overlapLimits(a: EvalPart | undefined, b: EvalPart | undefined, o?: ResolvedOptions): { touch: number; clash: number } {
  const touch = Math.max(TOUCH_DEPTH, (optNum(o, "limits.touch_share") / 100) * Math.max(holdsTo(a, o), holdsTo(b, o)));
  return { touch, clash: Math.max(optNum(o, "limits.clash_depth"), touch) };
}
