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
  /** the tracer not given this frame (the model settling) */
  skip?: boolean;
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
  /** when each of the first whole samples was traced (ms) */
  const whole: number[] = [];
  for (let t = 0; t < o.ms; ) {
    const f = o.frame?.(t) ?? { gap: 5.5, held: 0.5 };
    const now = t + f.held;
    clock = now;
    if (f.card) cardFree = Math.max(cardFree, now) + f.card;
    if (!f.skip && pace.frame(now, f.held, now < 2000)) {
      const all = pace.tiles * pace.tiles;
      // (the first samples end a frame's tiles, as PhotoRenderer.render has them)
      const left = Math.round((Math.floor(samples + 1e-9) + 1 - samples) * all);
      const n = samples < 4 - 1e-9 ? Math.min(pace.perFrame, left) : pace.perFrame;
      const tile = o.sampleMs(now) / all + (o.tileMs ?? 1.4);
      const done = Math.max(now, cardFree) + n * tile;
      if (now > 3000) longest = Math.max(longest, n * tile);
      cardFree = done;
      const before = Math.floor(samples + 1e-9);
      samples += n / all;
      if (Math.floor(samples + 1e-9) > before && whole.length < 8) whole.push(done);
      pace.sent(now, { traced: () => clock >= done, drop: () => {} }, n);
    }
    most = Math.max(most, pace.tiles);
    if (!tiles.length || tiles[tiles.length - 1][1] !== pace.tiles) tiles.push([Math.round(t), pace.tiles]);
    t += f.gap;
  }
  return { pace, samples, most, longest, tiles, whole };
}

/** frames of 100 ms from 6.1 s to 7.7 s after switching on, as the robot dog's cables were built (round 7), the page's own
 * drawing taking so long of the card's time before the tracer's turn */
const stall = (held: number, card = 20) => (t: number): Frame => (t >= 6100 && t < 7700 ? { gap: 100, held, card } : { gap: 5.5, held: 0.5 });

describe("the photoreal view's pace", () => {
  it("keeps its tiles when the page holds frames up itself, works between them or skips the tracer", () => {
    const quiet = simulate({ ms: 60_000, sampleMs: () => 215 });
    expect(quiet.most).toBe(3);
    // about a sample in 0.23 s, as round 6 traced it
    expect(quiet.samples).toBeGreaterThan(240);
    // a tile a frame (25 ms of the card's), never two
    expect(quiet.longest).toBeLessThan(30);
    const ways: ((t: number) => Frame)[] = [
      // its own work before the tracer's turn
      stall(90),
      // and as long on the card (round 9: the live view drawing its samples again under the photoreal picture as the
      // cables came in, 0.1 s a frame; the tiles went 3, 5, 6 and 4 across)
      stall(90, 95),
      // work between frames (round 8: frames of 100 ms from 4.3 s to 5.9 s, cables being built)
      stall(0),
      (t) => (t >= 4300 && t < 5900 ? { gap: 100, held: 0.5 } : { gap: 5.5, held: 0.5 }),
      // the tracer given one frame in six for 1.6 s
      (t) => ({ gap: 5.5, held: 0.5, skip: t >= 4300 && t < 5900 && Math.round(t / 5.5) % 6 !== 0 }),
    ];
    for (const frame of ways) {
      const built = simulate({ ms: 60_000, sampleMs: () => 215, frame });
      expect(built.most).toBe(3);
      expect(built.samples).toBeGreaterThan(quiet.samples * 0.97);
      expect(built.longest).toBeLessThan(30);
    }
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

  it("gets the first samples out soon while the page's first frames are slow", () => {
    // the robot arm (60 ms a sample): the page's frames 25 ms apart for its first 0.5 s, with 5 ms of its own on the
    // card each, as the live view takes its first samples. Taken for the card's, the frames left one tile a frame:
    // its first sample at 0.22 s, the fourth at 0.64 (round 8 on dan's PC: 0.25 to 0.32 s, and 0.61 to 0.72)
    for (const held of [3, 20]) {
      const r = simulate({ ms: 10_000, sampleMs: () => 60, frame: (t) => (t < 500 ? { gap: 25, held, card: 5 } : { gap: 5.5, held: 0.5 }) });
      expect(r.whole[0]).toBeLessThan(140);
      expect(r.whole[3]).toBeLessThan(400);
    }
  });

  it("makes tiles smaller while the card is slow, and bigger again soon after", () => {
    // another program on the card for 3 s
    const slow = (t: number) => (t > 5000 && t < 8000 ? 8 : 1);
    const r = simulate({ ms: 60_000, sampleMs: (t) => 215 * slow(t) });
    expect(r.most).toBeGreaterThan(3);
    // back to the first guess (a tile of 25 ms: over a frame's time, but well short of too slow)
    expect(r.pace.tiles).toBe(3);
    const back = r.tiles.find(([t, n]) => t > 8000 && n === 3);
    expect(back && back[0]).toBeLessThan(10_000);
    const quiet = simulate({ ms: 60_000, sampleMs: () => 215 });
    expect(r.samples).toBeGreaterThan(quiet.samples * 0.95);
    // on a screen of 60 a second the robot arm's tiles, done within a frame, say little of the card's time: still as
    // much traced as the card can, near enough (taken at the most, they stayed 5 by 5, one a frame: a quarter of it)
    const sixty = (): Frame => ({ gap: 16.7, held: 1 });
    const arm = simulate({ ms: 60_000, sampleMs: (t) => 60 * slow(t), frame: sixty });
    const card = 57_000 / (60 + 9 * 1.4);
    expect(arm.pace.tiles).toBe(3);
    expect(arm.samples).toBeGreaterThan(card * 0.9);
  });

  it("keeps small tiles on a card too slow for bigger ones", () => {
    // a whole sample 3 s of the card's time: a tile in 3 by 3 a third of a second
    const r = simulate({ ms: 60_000, sampleMs: () => 3000, tileMs: 0 });
    expect(r.pace.tiles).toBeGreaterThanOrEqual(9);
    // and frames no longer than 40 ms of the card's
    expect(3000 / (r.pace.tiles * r.pace.tiles)).toBeLessThan(40);
    // the same while the page holds every frame up with work of its own (taken off what the tiles seem to take)
    const held = simulate({ ms: 60_000, sampleMs: () => 3000, tileMs: 0, frame: () => ({ gap: 16.7, held: 10, card: 2 }) });
    expect(held.pace.tiles).toBeGreaterThanOrEqual(9);
    expect(3000 / (held.pace.tiles * held.pace.tiles)).toBeLessThan(40);
  });

  it("traces a small design in one tile, several samples a frame", () => {
    const r = simulate({ ms: 20_000, sampleMs: () => 2, tileMs: 0.05 });
    expect(r.pace.tiles).toBe(1);
    expect(r.pace.perFrame).toBeGreaterThan(1);
  });
});
