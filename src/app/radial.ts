// The radial menu's geometry (ui/RadialMenu.tsx): eight places around the press, north first and clockwise. A flick's
// direction picks a place the same way every time, so the hand learns where each action is and stops looking (a
// marking menu). Kept free of React and three.js.

/** places around the ring */
export const WEDGES = 8;
/** px from the press before a direction counts: a shaky hand inside it picks nothing */
export const DEAD = 22;
/** px from the press to the middle of each place's button */
export const RING = 96;
/** a right press held this still (STILL px) this long opens the radial instead of panning or turning the view */
export const HOLD_MS = 320;
export const STILL = 4;

/** The place a pointer offset points at: 0 north, 1 north-east … 7 north-west; null inside the dead zone. */
export function wedgeAt(dx: number, dy: number, dead = DEAD): number | null {
  if (!(Math.hypot(dx, dy) >= dead)) return null;
  // screen y grows downward, so north is -y; the angle grows clockwise from north
  const a = Math.atan2(dx, -dy);
  return (((Math.round(a / ((2 * Math.PI) / WEDGES)) % WEDGES) + WEDGES) % WEDGES);
}

/** Where a place's button sits, from the ring's centre, on a circle or (with ry) an ellipse. */
export function wedgeSpot(i: number, r = RING, ry = r): { x: number; y: number } {
  const a = (i * 2 * Math.PI) / WEDGES;
  // `|| 0` turns -0 into 0
  return { x: Math.round(Math.sin(a) * r * 100) / 100 || 0, y: Math.round(-Math.cos(a) * ry * 100) / 100 || 0 };
}

/**
 * The place a flick picks: the one it points at, or when that one is empty or off, the nearest one either side that
 * is on, when the flick points closer to it than halfway (so a gap in the ring does not swallow a flick meant for its
 * neighbour). Null when nothing is near enough.
 */
export function flickPick(dx: number, dy: number, on: readonly boolean[], dead = DEAD): number | null {
  const w = wedgeAt(dx, dy, dead);
  if (w === null) return null;
  if (on[w]) return w;
  const a = Math.atan2(dx, -dy);
  const step = (2 * Math.PI) / WEDGES;
  const off = a / step - Math.round(a / step);
  const side = off >= 0 ? 1 : -1;
  const n = (w + side + WEDGES) % WEDGES;
  return Math.abs(off) > 0.25 && on[n] ? n : null;
}

/** What letting go does: run the place the flick picked, or, with none, stay open to be clicked. */
export function onRelease(hot: number | null): "run" | "stay" {
  return hot === null ? "stay" : "run";
}

/** The ring's centre: at the press, moved in just far enough that every place shows inside the area. */
export function ringCentre(x: number, y: number, area: { left: number; top: number; right: number; bottom: number }, reach = RING + 46): { x: number; y: number } {
  const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));
  return { x: clamp(x, area.left + reach, area.right - reach), y: clamp(y, area.top + reach, area.bottom - reach) };
}

/** The next place with an action, clockwise (1) or back (-1), from `i` (from the top when nothing is hot): the arrow keys. */
export function nextPlace(on: readonly boolean[], i: number | null, dir: 1 | -1): number | null {
  const n = on.length;
  for (let k = 1; k <= n; k++) {
    const j = ((i ?? (dir > 0 ? -1 : 0)) + dir * k + n * 2) % n;
    if (on[j]) return j;
  }
  return null;
}
