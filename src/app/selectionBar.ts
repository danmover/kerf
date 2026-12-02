// Where the toolbar beside the selection goes (ui/SelectionBar.tsx): centred over the selection as it shows in the 3D
// view, below it when there is no room above, else just inside its top; always inside the view and clear of the
// view's own toolbar at the top and its controls at the bottom. Kept free of React and three.js.

export interface ScreenBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface BarSpot {
  /** left and top of the bar, px in the view */
  x: number;
  y: number;
  side: "above" | "below" | "inside";
}

/**
 * The bar's place for a selection box (px in the view), the bar's size, the view's size, the bands to keep clear at
 * the top and bottom of the view, and boxes it must not cover (the selection's card). Above the selection, else below,
 * else inside its top; each centred on it first, then slid sideways clear of what it must not cover.
 */
export function barSpot(box: ScreenBox, bar: { w: number; h: number }, view: { w: number; h: number }, keep: { top: number; bottom: number } = { top: 0, bottom: 0 }, gap = 12, margin = 8, avoid: ScreenBox[] = []): BarSpot {
  const top = keep.top + margin;
  const bottom = view.h - keep.bottom - margin;
  const mid = (Math.max(box.x0, 0) + Math.min(box.x1, view.w)) / 2;
  const x = Math.round(Math.min(Math.max(mid - bar.w / 2, margin), Math.max(margin, view.w - margin - bar.w)));
  const places: BarSpot[] = [];
  if (box.y0 - gap - bar.h >= top) places.push({ x, y: Math.round(box.y0 - gap - bar.h), side: "above" });
  if (box.y1 + gap + bar.h <= bottom) places.push({ x, y: Math.round(box.y1 + gap), side: "below" });
  // the selection fills the view top to bottom: just inside its top, kept in the view
  places.push({ x, y: Math.round(Math.min(Math.max(box.y0 + gap, top), Math.max(top, bottom - bar.h))), side: "inside" });
  const covers = (s: BarSpot) => avoid.some((a) => s.x < a.x1 && s.x + bar.w > a.x0 && s.y < a.y1 && s.y + bar.h > a.y0);
  for (const s of places) {
    if (!covers(s)) return s;
    for (const a of avoid) {
      const left = { ...s, x: Math.round(a.x0 - margin - bar.w) };
      if (left.x >= margin && !covers(left)) return left;
      const right = { ...s, x: Math.round(a.x1 + margin) };
      if (right.x + bar.w <= view.w - margin && !covers(right)) return right;
    }
  }
  return places[0];
}

/**
 * The selection's box taken out round its handles where they show (a small part's gizmo reaches well past it), so the
 * bar keeps clear of them; null while the selection itself does not show.
 */
export function boxAround(sel: ScreenBox | null, handles: ScreenBox | null): ScreenBox | null {
  if (!sel || !handles) return sel;
  return { x0: Math.min(sel.x0, handles.x0), y0: Math.min(sel.y0, handles.y0), x1: Math.max(sel.x1, handles.x1), y1: Math.max(sel.y1, handles.y1) };
}

/** Whether a selection box moved enough on screen to count as the view moving (camera, explode, motion). */
export function boxMoved(a: ScreenBox | null, b: ScreenBox | null, px = 1.5): boolean {
  if (!a || !b) return a !== b;
  return Math.abs(a.x0 - b.x0) > px || Math.abs(a.y0 - b.y0) > px || Math.abs(a.x1 - b.x1) > px || Math.abs(a.y1 - b.y1) > px;
}

/** Whether any of a selection box shows in the view. */
export function boxOnScreen(b: ScreenBox | null, view: { w: number; h: number }): boolean {
  return !!b && b.x1 > 0 && b.y1 > 0 && b.x0 < view.w && b.y0 < view.h;
}
