// Where the toolbar beside the selection goes (src/app/selectionBar.ts): centred over the selection, below it when
// there is no room above, inside its top when it fills the view; always inside the view and clear of the view's own
// toolbar; and when a selection counts as moving on screen.

import { describe, expect, it } from "vitest";
import { barSpot, boxAround, boxMoved, boxOnScreen } from "../src/app/selectionBar";

const view = { w: 1000, h: 700 };
const bar = { w: 300, h: 40 };
const keep = { top: 60, bottom: 40 };

describe("the toolbar beside the selection", () => {
  it("sits centred above the selection when there is room", () => {
    expect(barSpot({ x0: 400, y0: 300, x1: 600, y1: 450 }, bar, view, keep)).toEqual({ x: 350, y: 248, side: "above" });
  });

  it("goes below the selection when the view's toolbar is in the way above", () => {
    expect(barSpot({ x0: 400, y0: 90, x1: 600, y1: 450 }, bar, view, keep)).toEqual({ x: 350, y: 462, side: "below" });
  });

  it("goes just inside the selection's top when it fills the view", () => {
    const s = barSpot({ x0: -200, y0: -100, x1: 1300, y1: 900 }, bar, view, keep);
    expect(s.side).toBe("inside");
    expect(s.y).toBe(68);
    expect(s.x).toBe(350);
  });

  it("stays inside the view at the sides", () => {
    expect(barSpot({ x0: -50, y0: 300, x1: 60, y1: 400 }, bar, view, keep).x).toBe(8);
    expect(barSpot({ x0: 950, y0: 300, x1: 1100, y1: 400 }, bar, view, keep).x).toBe(692);
  });

  it("keeps clear of the selection's card", () => {
    const card = { x0: 700, y0: 60, x1: 1000, y1: 400 };
    // centred over a selection on the right it would sit on the card: it slides left of it
    const s = barSpot({ x0: 600, y0: 300, x1: 900, y1: 500 }, bar, view, keep, 12, 8, [card]);
    expect(s).toEqual({ x: 392, y: 248, side: "above" });
    // where nothing is in the way it stays centred
    expect(barSpot({ x0: 100, y0: 300, x1: 300, y1: 500 }, bar, view, keep, 12, 8, [card]).x).toBe(50);
  });

  it("keeps clear of the selection's handles where they reach past it", () => {
    // a small part's gizmo reaches up past it: the bar goes above the arrow's tip, not over it
    const sel = { x0: 480, y0: 300, x1: 540, y1: 340 };
    const around = boxAround(sel, { x0: 412, y0: 222, x1: 608, y1: 418 })!;
    expect(around).toEqual({ x0: 412, y0: 222, x1: 608, y1: 418 });
    expect(barSpot(around, bar, view, keep)).toEqual({ x: 360, y: 170, side: "above" });
    // no handles: the selection's own box; the selection off the view: none
    expect(boxAround(sel, null)).toBe(sel);
    expect(boxAround(null, { x0: 0, y0: 0, x1: 10, y1: 10 })).toBeNull();
  });

  it("counts the selection as moving only when it moves on screen", () => {
    const a = { x0: 10, y0: 10, x1: 100, y1: 100 };
    expect(boxMoved(a, { ...a, x0: 10.8 })).toBe(false);
    expect(boxMoved(a, { ...a, y1: 104 })).toBe(true);
    expect(boxMoved(null, a)).toBe(true);
    expect(boxMoved(null, null)).toBe(false);
  });

  it("knows a selection turned out of the view", () => {
    expect(boxOnScreen({ x0: -300, y0: 10, x1: -20, y1: 100 }, view)).toBe(false);
    expect(boxOnScreen({ x0: -300, y0: 10, x1: 20, y1: 100 }, view)).toBe(true);
    expect(boxOnScreen(null, view)).toBe(false);
  });
});
