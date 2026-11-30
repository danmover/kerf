// The photoreal view's pace (TilePace) against a card simulated frame by frame: the robot dog on an RX 7800 XT as
// round 7 on dan's PC timed it (a whole sample 215 ms of the card's time, and 1.4 ms more for each tile: in 12 by 12
// tiles it took 417 ms), frames at the screen's 180 a second.
import { describe, expect, it } from "vitest";
import { TilePace } from "../src/ui/viewport/render/tilePace";

interface Frame {
  /** ms to the next frame */
  gap: number;
  /** ms the page's own work took before the tracer's turn */
  held: number;
  /** ms of the card's time the page's own drawing takes before the tiles (the live view's sample) */
  card?: number;
}

function simulate(o: { ms: number; sampleMs: (t: number) => number; tileMs?: number; frame?: (t: number) => Frame; px?: number }) {
  const pace = new TilePace();
  pace.start(o.px ?? 2560 * 1440);
  let clock = 0;
  let cardFree = 0;
  let samples = 0;
  let most = 0;
  /** the most of the card's time a frame's tiles took, past the first 3 s (ms) */
  let longest = 0;
  const tiles: [number, number][] = [];
  for (let t = 0; t < o.ms; ) {
    const f = o.frame?.(t) ?? { gap: 5.5, held: 0.5 };
    const now = t + f.held;
    clock = now;
    if (f.card) cardFree = Math.max(cardFree, now) + f.card;
    if (pace.frame(now, f.held, now < 2000)) {
      const tile = o.sampleMs(now) / (pace.tiles * pace.tiles) + (o.tileMs ?? 1.4);
      const done = Math.max(now, cardFree) + pace.perFrame * tile;
      if (now > 3000) longest = Math.max(longest, pace.perFrame * tile);
      cardFree = done;
      samples += pace.perFrame / (pace.tiles * pace.tiles);
      pace.sent(now, { traced: () => clock >= done, drop: () => {} });
    }
    most = Math.max(most, pace.tiles);
    if (!tiles.length || tiles[tiles.length - 1][1] !== pace.tiles) tiles.push([Math.round(t), pace.tiles]);
    t += f.gap;
  }
  return { pace, samples, most, longest, tiles };
}

/** frames of 100 ms from 6.1 s to 7.7 s after switching on, as the robot dog's cables were built (round 7) */
const stall = (held: number) => (t: number): Frame => (t >= 6100 && t < 7700 ? { gap: 100, held, card: 20 } : { gap: 5.5, held: 0.5 });

describe("the photoreal view's pace", () => {
  it("keeps its tiles when the page holds frames up itself", () => {
    const quiet = simulate({ ms: 60_000, sampleMs: () => 215 });
    const built = simulate({ ms: 60_000, sampleMs: () => 215, frame: stall(90) });
    expect(quiet.most).toBe(3);
    expect(built.most).toBe(3);
    // about a sample in 0.23 s, as round 6 traced it
    expect(quiet.samples).toBeGreaterThan(240);
    expect(built.samples).toBeGreaterThan(quiet.samples * 0.97);
    // a tile a frame (25 ms of the card's), never two
    expect(quiet.longest).toBeLessThan(30);
    expect(built.longest).toBeLessThan(30);
  });

  it("sends a frame's tiles by the card's time for them, at 60 frames a second too", () => {
    // seen at the frames' pace, a tile of 25 ms can look like one of 17 (or 33): not room for two
    const slow = simulate({ ms: 60_000, sampleMs: () => 215, frame: () => ({ gap: 16.7, held: 1 }) });
    expect(slow.longest).toBeLessThan(30);
    expect(slow.most).toBe(3);
    // the robot arm, about 60 ms a sample: a frame's tiles within 20 ms
    const arm = simulate({ ms: 30_000, sampleMs: () => 60 });
    expect(arm.longest).toBeLessThanOrEqual(20);
    expect(arm.samples).toBeGreaterThan(400);
  });

  it("makes tiles bigger again after a slow moment", () => {
    // frames held up by something else than the page's own work: taken for the card's
    const r = simulate({ ms: 60_000, sampleMs: () => 215, frame: stall(0) });
    expect(r.most).toBe(12);
    expect(r.pace.tiles).toBeLessThanOrEqual(4);
    // back within a few seconds
    const back = r.tiles.find(([t, n]) => t > 7700 && n <= 4);
    expect(back && back[0]).toBeLessThan(15_000);
    const quiet = simulate({ ms: 60_000, sampleMs: () => 215 });
    expect(r.samples).toBeGreaterThan(quiet.samples * 0.9);
  });

  it("makes tiles smaller while the card is slow, and bigger once it is not", () => {
    // another program on the card for 3 s
    const r = simulate({ ms: 40_000, sampleMs: (t) => (t > 5000 && t < 8000 ? 215 * 8 : 215) });
    expect(r.most).toBeGreaterThan(3);
    expect(r.pace.tiles).toBeLessThanOrEqual(4);
  });

  it("keeps small tiles on a card too slow for bigger ones", () => {
    // a whole sample 3 s of the card's time: a tile in 3 by 3 a third of a second
    const r = simulate({ ms: 60_000, sampleMs: () => 3000, tileMs: 0 });
    expect(r.pace.tiles).toBeGreaterThanOrEqual(9);
    // and frames no longer than 40 ms of the card's
    expect(3000 / (r.pace.tiles * r.pace.tiles)).toBeLessThan(40);
  });

  it("traces a small design in one tile, several samples a frame", () => {
    const r = simulate({ ms: 20_000, sampleMs: () => 2, tileMs: 0.05 });
    expect(r.pace.tiles).toBe(1);
    expect(r.pace.perFrame).toBeGreaterThan(1);
  });
});
