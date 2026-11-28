// A pen on the view: in markup it draws lines that swell with pressure, its eraser end (or its barrel button) rubs
// marks out, and a palm resting on the screen while it draws is ignored.

export interface PenEventLike {
  pointerType: string;
  button: number;
  buttons: number;
  pressure: number;
  timeStamp: number;
}

/** A hand touching the screen within this long of the pen is the palm resting on it. */
export const PALM_MS = 600;

/** What a press does on the markup layer: draw, erase, or nothing (a palm, or a button that is not for drawing). */
export function penAction(e: PenEventLike, lastPenAt: number): "draw" | "erase" | "ignore" {
  if (e.pointerType === "touch" && e.timeStamp - lastPenAt < PALM_MS) return "ignore";
  if (e.pointerType === "pen") {
    // the eraser end is button 5; the barrel button is button 2 (the right button), and rubs out as well
    if (e.button === 5 || e.buttons & 32 || e.button === 2) return "erase";
    return e.button === 0 ? "draw" : "ignore";
  }
  return e.button === 0 ? "draw" : "ignore";
}

/** A line's width at a point, as a share of its usual width: a pen's light touch draws thin, a firm one wider; anything else draws even. */
export function pressureWidth(e: Pick<PenEventLike, "pointerType" | "pressure">): number {
  if (e.pointerType !== "pen" || !(e.pressure > 0)) return 1;
  return 0.45 + 1.1 * Math.pow(Math.min(1, e.pressure), 0.8);
}

/** Whether a point is within `r` of a line through these points (rubbing out a mark). */
export function nearLine(pts: readonly (readonly [number, number, ...(number | undefined)[]])[], x: number, y: number, r: number): boolean {
  if (!pts.length) return false;
  if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] - y) <= r;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const vx = bx - ax;
    const vy = by - ay;
    const len2 = vx * vx + vy * vy;
    const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / len2)) : 0;
    if (Math.hypot(ax + t * vx - x, ay + t * vy - y) <= r) return true;
  }
  return false;
}
