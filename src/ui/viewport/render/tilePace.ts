// How the photoreal view's tracing is cut up and paced (PhotoRenderer.render): the frame in tiles, so many each way,
// how many of them each frame sends the card, and when a frame sends none.

/** the frame is split into at most this many tiles each way */
export const MAX_TILES = 12;
/** how long a frame's tiles may take the card while the view is traced (ms), and for a while after a start */
export const TRACE_FRAME_MS = 20;
export const BURST_FRAME_MS = 34;
/** how many frames' tiles may wait on the card at once (the next is sent while it traces the last) */
export const CARD_QUEUE = 2;
/** how long a frame's tiles are waited for before they are taken as traced (ms): a card that never says */
export const FENCE_MAX_MS = 1000;
/** times running the card was seen fast enough for bigger tiles before they are made bigger again */
const BIGGER_AFTER = 20;

/** What the card was sent in a frame, as the page can tell it has traced it (a fence after the frame's tiles). */
export interface CardFence {
  traced(): boolean;
  /** let go of it */
  drop(): void;
}

/**
 * At the card's own pace. Each frame's tiles have a fence after them, and no more are sent while it is still tracing
 * the last CARD_QUEUE frames' (the screen is drawn between them); the time it took for them sizes the next. Sent at
 * the pace frames came, which says little of the card's while it runs behind, a large model's tiles queued up on it
 * for seconds and the page stopped while it caught up (the robot dog on an RX 7800 XT: a frame of 2 s, one in twenty
 * over 0.2 s).
 *
 * Each draw traces one tile of the frame, so that no single draw holds the card for long, and a frame sends as many
 * tiles as the card traces within its time: about a frame and a quarter of the screen's refresh, or up to 34 ms for a
 * while after a start, so the first samples come soon. Only when one tile is still too slow are the tiles made
 * smaller, and they are made bigger again, back to the first guess, once a tile one size up would fit in a frame's
 * time by the time these take: smaller ones were for a slow moment (another program on the card), and small tiles
 * trace slower (each draw costs the same on top of its pixels: the robot dog took 417 ms a sample in 12 by 12 tiles,
 * 225 in 3 by 3). Past the first guess they are made bigger only while a whole sample or more is traced each frame.
 */
export class TilePace {
  /** tiles each way; 0 before the first guess (start) */
  tiles = 0;
  /** tiles traced each frame */
  perFrame = 1;
  /** the screen's refresh (ms): the shortest gap between frames lately */
  vsync = 16.7;
  /** frames that sent no tiles, the card still tracing the ones before (diagnostics) */
  waits = 0;
  /** the first guess, from the pixel count */
  private first = 0;
  private slow = 0;
  private fast = 0;
  /** the card's time lately (ms) and the tiles it traced in it, both fading: a tile's time */
  private spent = 0;
  private traced = 0;
  /**
   * what was sent and is not yet traced, oldest first: when each was sent, when it was last seen still tracing it (0
   * when it never was), and its tiles (so many, of so many each way)
   */
  private fences: { fence: CardFence; at: number; busy: number; count: number; tiles: number }[] = [];
  /** when the card was last seen to have traced all it was sent, and when frame() was last called (ms) */
  private doneAt = 0;
  private calledAt = 0;

  /** The first guess, from the pixels traced. */
  start(px: number) {
    this.tiles = this.first = Math.max(1, Math.min(4, Math.round(Math.sqrt(px / 350_000))));
    this.resize(this.tiles, 1);
  }

  /**
   * At a frame: what the card has traced of what it was sent, and the tiles sized from the time it took. True when
   * this frame sends tiles (perFrame of them, then sent()); false while the card is still busy with the frames'
   * before. `held`: how long the page's own work held this frame up before the tracer's turn (ms). `burst`: while
   * frames may run longer after a start.
   */
  frame(now: number, held: number, burst: boolean): boolean {
    const gap = now - this.calledAt;
    this.calledAt = now;
    // (let drift up slowly, to 30 frames a second at the slowest: not the card's time, which would let each frame's
    // tiles take longer and longer)
    this.vsync = Math.min(Math.max(gap, 4), this.vsync + 0.05, 1000 / 30);
    let seen = 0;
    let count = 0;
    let from = 0;
    let busy = 0;
    let same = true;
    while (this.fences.length) {
      const f = this.fences[0];
      if (!f.fence.traced() && now - f.at < FENCE_MAX_MS) {
        f.busy = now;
        break;
      }
      f.fence.drop();
      this.fences.shift();
      // the card started on these once they were sent and it had traced those before them
      if (!seen++) from = Math.max(f.at, this.doneAt);
      count += f.count;
      busy = Math.max(busy, f.busy);
      same &&= f.tiles === this.tiles;
      this.doneAt = now;
    }
    if (this.fences.length >= CARD_QUEUE) {
      this.waits++;
      return false;
    }
    // (tiles of another size, sent before the last change, say little of these)
    if (count && same) {
      // The card took at most until now for those tiles, and at least until it was last seen tracing them. A frame
      // the page held up itself (its own work before the tracer's turn: the live view's sample of a change, cables
      // being built) says nothing of the card after that: it may have been done long before. Taken for the card's,
      // the robot dog's cables being built left its tiles four times smaller for the rest of its picture, which then
      // took 209 s where it had taken 115.
      const page = held > gap / 2;
      const high = (now - from) / count;
      const low = page ? Math.max(0, busy - from) / count : high;
      if (!page) {
        this.spent = this.spent * 0.9 + (now - from);
        this.traced = this.traced * 0.9 + count;
      }
      this.adapt(low, high, burst);
    }
    return true;
  }

  /** The tiles a frame sent (perFrame, or fewer when the picture was done first), and what tells they are traced. */
  sent(now: number, fence: CardFence, count = this.perFrame) {
    this.fences.push({ fence, at: now, busy: 0, count, tiles: this.tiles });
  }

  /** Let go of everything sent. */
  clear() {
    for (const f of this.fences) f.fence.drop();
    this.fences = [];
  }

  /**
   * After the card traced tiles of this size: `low` the least it can have taken for each, `high` the most, ms. A
   * frame's time at the least decides when it is too slow, at once; a tile's time lately how many fit in a frame, and
   * when bigger ones would (a frame's time at the most, seen at the frames' pace, can be most of a frame more than
   * the card's).
   */
  private adapt(low: number, high: number, burst: boolean) {
    const budget = burst ? BURST_FRAME_MS : Math.max(TRACE_FRAME_MS, this.vsync * 1.25);
    const most = this.tiles * this.tiles * 4;
    const frameMs = low * this.perFrame;
    const each = this.traced ? this.spent / this.traced : high;
    if (frameMs > Math.max(40, budget * 1.5)) {
      this.fast = 0;
      if (this.perFrame > 1) this.perFrame = Math.max(1, Math.floor(this.perFrame * 0.6));
      else if (++this.slow >= 2 && this.tiles < MAX_TILES) this.resize(Math.min(MAX_TILES, Math.ceil(this.tiles * Math.min(2, Math.sqrt(frameMs / 25)))), 1);
      return;
    }
    this.slow = 0;
    // (a tile one size up is this many of these, or less: each draw's own cost is not more for more pixels)
    const up = this.tiles > 1 ? (this.tiles / (this.tiles - 1)) ** 2 : Infinity;
    if (this.tiles > 1 && (this.perFrame >= most || (this.tiles > this.first && each * up <= budget))) {
      // the same work a frame
      if (++this.fast >= BIGGER_AFTER) this.resize(this.tiles - 1, Math.max(1, Math.round((this.perFrame * (this.tiles - 1) ** 2) / this.tiles ** 2)));
      return;
    }
    this.fast = 0;
    // as many as fit in a frame's time, half as many again at most each time
    const fits = Math.max(1, Math.min(most, Math.floor(budget / each)));
    this.perFrame = fits > this.perFrame ? Math.min(fits, this.perFrame + Math.max(1, this.perFrame >> 1)) : fits;
  }

  /** Tiles so many each way, so many a frame; what was seen of the size before is let go. */
  private resize(tiles: number, perFrame: number) {
    this.tiles = tiles;
    this.perFrame = perFrame;
    this.slow = this.fast = this.spent = this.traced = 0;
  }
}
