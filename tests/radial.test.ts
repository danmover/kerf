// The radial menu's geometry (src/app/radial.ts): a flick's direction picks one of eight places, north first and
// clockwise; a shaky hand near the press picks nothing; a flick at an empty place goes to a neighbour it leans toward;
// the ring moves in from the edges of the view so every place shows.

import { describe, expect, it } from "vitest";
import { flickPick, nextPlace, onRelease, ringCentre, wedgeAt, wedgeSpot } from "../src/app/radial";

describe("the radial menu", () => {
  it("reads a flick's direction as one of eight places, north first and clockwise", () => {
    expect(wedgeAt(0, -50)).toBe(0);
    expect(wedgeAt(40, -40)).toBe(1);
    expect(wedgeAt(50, 0)).toBe(2);
    expect(wedgeAt(40, 40)).toBe(3);
    expect(wedgeAt(0, 50)).toBe(4);
    expect(wedgeAt(-40, 40)).toBe(5);
    expect(wedgeAt(-50, 0)).toBe(6);
    expect(wedgeAt(-40, -40)).toBe(7);
    // just either side of north is still north
    expect(wedgeAt(-15, -60)).toBe(0);
    expect(wedgeAt(15, -60)).toBe(0);
  });

  it("picks nothing inside the dead zone", () => {
    expect(wedgeAt(0, 0)).toBeNull();
    expect(wedgeAt(10, -12)).toBeNull();
    expect(wedgeAt(NaN, 3)).toBeNull();
  });

  it("puts each place's button around the press", () => {
    expect(wedgeSpot(0, 100)).toEqual({ x: 0, y: -100 });
    expect(wedgeSpot(2, 100)).toEqual({ x: 100, y: 0 });
    expect(wedgeSpot(4, 100).y).toBeCloseTo(100, 6);
    expect(wedgeSpot(6, 100).x).toBeCloseTo(-100, 6);
  });

  it("sends a flick at an empty place to the neighbour it leans toward, and only when it leans", () => {
    const on = [true, false, true, true, true, true, true, true];
    // north-east is empty: a flick leaning east goes east, one leaning north goes north
    expect(flickPick(50, -30, on)).toBe(2);
    expect(flickPick(30, -50, on)).toBe(0);
    // straight at the empty place picks nothing
    expect(flickPick(40, -40, on)).toBeNull();
    expect(flickPick(0, -50, on)).toBe(0);
  });

  it("runs the picked place when let go, and stays open to click when nothing was picked", () => {
    expect(onRelease(3)).toBe("run");
    expect(onRelease(0)).toBe("run");
    expect(onRelease(null)).toBe("stay");
  });

  it("moves the ring in from the view's edges so every place shows", () => {
    const area = { left: 0, top: 0, right: 1000, bottom: 600 };
    expect(ringCentre(500, 300, area)).toEqual({ x: 500, y: 300 });
    const c = ringCentre(10, 590, area, 140);
    expect(c).toEqual({ x: 140, y: 460 });
    // an area too small for the ring centres it
    expect(ringCentre(10, 10, { left: 0, top: 0, right: 200, bottom: 200 }, 140)).toEqual({ x: 100, y: 100 });
  });
});

describe("the arrow keys round the ring", () => {
  const on = [true, true, false, false, true, true, true, false];
  it("steps to the next place with an action, either way, round and round", () => {
    expect(nextPlace(on, null, 1)).toBe(0);
    expect(nextPlace(on, null, -1)).toBe(6);
    expect(nextPlace(on, 1, 1)).toBe(4);
    expect(nextPlace(on, 6, 1)).toBe(0);
    expect(nextPlace(on, 0, -1)).toBe(6);
    expect(nextPlace(on.map(() => false), 0, 1)).toBeNull();
  });
});
