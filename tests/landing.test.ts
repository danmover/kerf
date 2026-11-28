// A result arriving in the 3D view (src/ui/viewport/landing.ts): the colours' front runs over the parts along its
// direction and the streamlines grow, counted in frames drawn so a frame held up (a shader compile) slows it down
// instead of skipping it; a still picture shows the finished look without ending it; Esc finishes it.

import { describe, expect, it } from "vitest";
import { Landing } from "../src/ui/viewport/landing";

describe("a result landing", () => {
  it("runs its front over the parts' extent along its direction", () => {
    const l = new Landing();
    l.measure([0, 0, 2], [new Float32Array([0, 0, 5, 1, 1, 25]), [3, 3, 15]]);
    expect(l.dir.value.toArray()).toEqual([0, 0, 1]);
    l.start(1000);
    const [lo, span, front, on] = l.reveal.value.toArray();
    // a little either side of 5 to 25, so the first and last of it come in too
    expect(lo).toBeLessThan(5);
    expect(lo + span).toBeGreaterThan(25);
    expect(front).toBe(0);
    expect(on).toBe(1);
    expect(l.grow.value.y).toBe(1);
  });

  it("goes by frames drawn: a long frame counts as at most 50 ms", () => {
    const l = new Landing();
    l.longest = 100;
    l.start(1000);
    // one frame that took two seconds (a shader compile) moves it on only 50 ms
    l.step(2);
    expect(l.landing).toBe(true);
    const k = 1 - Math.pow(1 - 0.05, 3);
    expect(l.grow.value.x).toBeCloseTo(k * 101, 6);
    // 19 more frames at 50 ms reach the end
    for (let i = 0; i < 18; i++) expect(l.step(0.05)).toBe(true);
    expect(l.landing).toBe(true);
    l.step(0.05);
    expect(l.landing).toBe(false);
    expect(l.reveal.value.w).toBe(0);
    expect(l.grow.value.y).toBe(0);
    expect(l.step(0.016)).toBe(false);
  });

  it("shows the finished look for a still picture, then carries on", () => {
    const l = new Landing();
    l.start(1000);
    l.step(0.05);
    l.hold();
    expect([l.reveal.value.w, l.grow.value.y]).toEqual([0, 0]);
    expect(l.landing).toBe(true);
    l.step(0.016);
    expect([l.reveal.value.w, l.grow.value.y]).toEqual([1, 1]);
  });

  it("finishes at once when asked (Esc)", () => {
    const l = new Landing();
    l.start(1000);
    l.step(0.016);
    l.finish();
    expect(l.landing).toBe(false);
    expect([l.reveal.value.w, l.grow.value.y]).toEqual([0, 0]);
  });
});
