// Touchpads: two fingers turn the view (or slide it, as Settings → Mouse and keys says) and a pinch zooms, the way a
// laptop's touchpad works everywhere else; a mouse wheel still zooms. A wheel event does not say what made it, so it
// is read from the events: a touchpad moves both ways at once in fine steps (and on a Mac its old-style delta is
// exactly -3 times the new one), a wheel turns in whole notches, straight up and down. Once a touchpad has shown
// itself, gestures that do not look like a notch are taken as the touchpad's for the rest of the session.

export type TouchpadMode = "turn" | "pan" | "off";

export interface WheelLike {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  timeStamp: number;
  /** Chromium's older delta: on a Mac a touchpad's is exactly -3 times deltaY, a wheel's is not */
  wheelDeltaY?: number;
}

/** A gesture's events come closer together than this; a longer gap starts a new one. */
export const GAP_MS = 160;

/** Turning with two fingers, in the view's drag units: a little under half what a drag of the same length turns. */
export const TOUCHPAD_TURN = 0.45;

/** Signs only a touchpad gives. */
export function touchpadSign(e: WheelLike): boolean {
  if (e.deltaMode !== 0 || e.ctrlKey) return false;
  if (e.deltaX !== 0 && e.deltaY !== 0) return true;
  return e.wheelDeltaY !== undefined && e.wheelDeltaY !== 0 && e.wheelDeltaY === -3 * e.deltaY;
}

/** What a wheel's notch looks like: lines or pages, a whole number of pixels from 50 up, or a Mac wheel's 4.000244 steps. */
export function looksLikeNotch(e: WheelLike): boolean {
  if (e.deltaMode !== 0) return true;
  if (e.deltaX !== 0 || e.deltaY === 0) return false;
  const d = Math.abs(e.deltaY);
  if (Number.isInteger(d) && d >= 50) return true;
  const steps = d / 4.000244140625;
  return Math.abs(steps - Math.round(steps)) < 1e-6;
}

/** Reads what made each wheel event, a gesture at a time. */
export class WheelReader {
  private kind: "mouse" | "touchpad" | null = null;
  private last = -Infinity;
  /** a touchpad has shown itself this session */
  touchpadSeen = false;

  read(e: WheelLike): "mouse" | "touchpad" {
    if (e.timeStamp - this.last > GAP_MS) this.kind = null;
    this.last = e.timeStamp;
    if (touchpadSign(e)) {
      this.touchpadSeen = true;
      this.kind = "touchpad";
    } else if (!this.kind) this.kind = this.touchpadSeen && !looksLikeNotch(e) && !e.ctrlKey ? "touchpad" : "mouse";
    return this.kind;
  }
}

/**
 * What two fingers do with the touchpad set to `mode`: turn the view or slide it (Shift swaps them), as a drag of
 * these pixels would; null leaves the event to the wheel's zoom (a pinch, a mouse, or touchpad gestures turned off).
 * The view follows the fingers, the way the page does when they scroll it.
 */
export function touchpadMove(e: WheelLike & { shiftKey: boolean }, kind: "mouse" | "touchpad", mode: TouchpadMode): { turn: boolean; dx: number; dy: number } | null {
  if (kind !== "touchpad" || mode === "off" || e.ctrlKey) return null;
  const turn = (mode === "turn") !== e.shiftKey;
  // Shift on a touchpad can come as sideways scrolling: put it back the way the fingers went
  const [x, y] = e.shiftKey && e.deltaY === 0 ? [0, e.deltaX] : [e.deltaX, e.deltaY];
  return { turn, dx: -x, dy: -y };
}
