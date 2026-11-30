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
/** frames further apart than this, and two and a half refreshes of the screen, are taken as late (ms) */
const LATE_MS = 20;
/** log entries kept: the first ones, so many before and after each change of the tiles' size, and at most */
const LOG_FIRST = 64;
const LOG_AROUND = 12;
const LOG_MOST = 160;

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
 * time, or take well under the time that is too slow, by the time these take: smaller ones were for a slow moment
 * (another program on the card), and small tiles trace slower (each draw costs the same on top of its pixels: the
 * robot dog took 417 ms a sample in 12 by 12 tiles, 225 in 3 by 3). Past the first guess they are made bigger only
 * while a whole sample or more is traced each frame.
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
  /**
   * The first times the card was seen to have traced tiles, after the first guess, and those around each change of
   * their size (diagnostics): when (ms), since the frame before, the page's own work before the tracer's turn, whether
   * the frame was watched (1) or not (0), the tiles, their ms as seen, the page's own work taken off it; then tiles a
   * frame and tiles each way.
   */
  readonly log: number[][] = [];
  private recent: number[][] = [];
  private logAfter = 0;
  /** the first guess, from the pixel count */
  private first = 0;
  private slow = 0;
  private fast = 0;
  /** the card's time lately (ms) and the tiles it traced in it, both fading: a tile's time */
  private spent = 0;
  private traced = 0;
  /**
   * what was sent and is not yet traced, oldest first: when each was sent, when it was last seen still tracing it (0
   * when it never was), its tiles (so many, of so many each way), and the page's own work before the tracer's turn in
   * a frame it held up (ms; 0 in one it didn't): its own drawing went to the card before them
   */
  private fences: { fence: CardFence; at: number; busy: number; count: number; tiles: number; own: number }[] = [];
  /** when the card was last seen to have traced all it was sent, and the last it was seen still tracing it (ms) */
  private doneAt = 0;
  private doneFrom = 0;
  /** when frame() was last called (ms), and the page's own work before the tracer's turn if it held that frame up */
  private calledAt = 0;
  private own = 0;

  /** The first guess, from the pixels traced. */
  start(px: number) {
    this.tiles = this.first = Math.max(1, Math.min(4, Math.round(Math.sqrt(px / 350_000))));
    this.resize(this.tiles, 1);
    this.log.length = 0;
    this.recent = [];
    this.logAfter = 0;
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
    this.own = held > gap / 2 ? held : 0;
    // (frames further apart than the screen's refresh: the page's own work between them, or frames the tracer was not
    // given, the model settling)
    const late = gap > Math.max(2.5 * this.vsync, LATE_MS);
    // (let drift up slowly, to 30 frames a second at the slowest: not the card's time, which would let each frame's
    // tiles take longer and longer)
    this.vsync = Math.min(Math.max(gap, 4), this.vsync + 0.05, 1000 / 30);
    let seen = 0;
    let count = 0;
    let from = 0;
    let start = 0;
    let busy = 0;
    let same = true;
    let own = 0;
    while (this.fences.length) {
      const f = this.fences[0];
      if (!f.fence.traced() && now - f.at < FENCE_MAX_MS) {
        f.busy = now;
        break;
      }
      f.fence.drop();
      this.fences.shift();
      if (!seen++) {
        // the card started on these once they were sent and it had traced those before them: at the latest when those
        // were seen traced, and likely halfway from when it was last seen tracing them
        from = Math.max(f.at, this.doneAt);
        start = f.at >= this.doneAt ? f.at : (Math.max(f.at, this.doneFrom) + this.doneAt) / 2;
      }
      count += f.count;
      busy = Math.max(busy, f.busy);
      same &&= f.tiles === this.tiles;
      own += f.own;
      this.doneFrom = Math.max(f.at, f.busy);
      this.doneAt = now;
    }
    if (this.fences.length >= CARD_QUEUE) {
      this.waits++;
      return false;
    }
    // (tiles of another size, sent before the last change, say little of these)
    if (count && same) {
      // The card took at most until now for those tiles, and at least until it was last seen tracing them: seen at the
      // frames' pace, anywhere between, so halfway is taken (taken at the most, tiles done within a frame look as long
      // as a frame: on a screen of 60 a second, after a slow moment the robot arm's tiles stayed 5 by 5, one a frame,
      // a quarter of what the card could trace). But a frame the page held up itself (its own work before the tracer's
      // turn: the live view's sample of a change, cables being built) or one long after the last (its work between
      // frames, frames the tracer was not given while the model settled) says nothing of the card after it was last
      // seen tracing: only that least is taken. Taken for the card's, the robot dog's cables being built left its tiles
      // four times smaller (209 s for its picture where it had taken 115), and then twice as small (125 s). And tiles
      // sent in a frame the page held up came after its own drawing on the card: of what they seem to take, as long as
      // its work before the tracer's turn is taken as the page's (round 9: the live view drawing its samples again
      // under the photoreal picture as the robot dog's cables came in, 0.1 s a frame and as long on the card, left the
      // tiles twice as small for a while).
      const watched = !late && !this.own && !own;
      const ms = watched ? (Math.max(busy, start) + now) / 2 - start : Math.max(0, busy - from - own);
      if (watched) {
        this.spent = this.spent * 0.9 + ms;
        this.traced = this.traced * 0.9 + count;
      }
      const tiles = this.tiles;
      this.adapt(ms / count, burst);
      const row = [now, gap, held, watched ? 1 : 0, count, ms, own, this.perFrame, this.tiles];
      if (this.tiles !== tiles && this.log.length < LOG_MOST) {
        this.log.push(...this.recent);
        this.recent = [];
        this.logAfter = LOG_AROUND;
      }
      if ((this.log.length < LOG_FIRST || this.logAfter-- > 0) && this.log.length < LOG_MOST) this.log.push(row);
      else if (this.recent.push(row) > LOG_AROUND) this.recent.shift();
    }
    return true;
  }

  /** The tiles a frame sent (perFrame, or fewer when the picture was done first), and what tells they are traced. */
  sent(now: number, fence: CardFence, count = this.perFrame) {
    this.fences.push({ fence, at: now, busy: 0, count, tiles: this.tiles, own: this.own });
  }

  /** Let go of everything sent. */
  clear() {
    for (const f of this.fences) f.fence.drop();
    this.fences = [];
  }

  /**
   * After the card traced tiles of this size, `tile` ms each as seen (see frame). A frame's time as seen decides when it
   * is too slow, at once; a tile's time lately how many fit in a frame, and when bigger ones would.
   */
  private adapt(tile: number, burst: boolean) {
    const budget = burst ? BURST_FRAME_MS : Math.max(TRACE_FRAME_MS, this.vsync * 1.25);
    const most = this.tiles * this.tiles * 4;
    const frameMs = tile * this.perFrame;
    const slowMs = Math.max(40, budget * 1.5);
    if (frameMs > slowMs) {
      this.fast = 0;
      if (this.perFrame > 1) this.perFrame = Math.max(1, Math.floor(this.perFrame * 0.6));
      else if (++this.slow >= 2 && this.tiles < MAX_TILES) this.resize(Math.min(MAX_TILES, Math.ceil(this.tiles * Math.min(2, Math.sqrt(frameMs / 25)))), 1);
      return;
    }
    this.slow = 0;
    if (!this.traced) {
      // Nothing seen yet of a tile's time: just after a start, the page still busy with the live view's own first
      // samples, half as many again each frame while a frame's are not seen to take half its time (one a frame, the
      // robot arm's first sample took 0.25 s where it had taken 0.17).
      if (burst && frameMs <= budget / 2) this.perFrame = Math.min(most, this.perFrame + Math.max(1, this.perFrame >> 1));
      return;
    }
    const each = this.spent / this.traced;
    // (a tile one size up is this many of these, or less: each draw's own cost is not more for more pixels; and back to
    // the first guess while one is well short of too slow, though over a frame's time: the robot dog's are 25 ms)
    const up = this.tiles > 1 ? (this.tiles / (this.tiles - 1)) ** 2 : Infinity;
    if (this.tiles > 1 && (this.perFrame >= most || (this.tiles > this.first && each * up <= Math.max(budget, slowMs * 0.75)))) {
      // the same work a frame
      if (++this.fast >= BIGGER_AFTER) this.resize(this.tiles - 1, Math.max(1, Math.round((this.perFrame * (this.tiles - 1) ** 2) / this.tiles ** 2)));
      return;
    }
    this.fast = 0;
    // as many as fit in a frame's time, more only with a tenth to spare (a tile's time as seen is a little out either
    // way), half as many again at most each time
    const fits = Math.max(1, Math.min(most, Math.floor(budget / each)));
    const room = Math.max(1, Math.min(most, Math.floor(budget / (each * 1.1))));
    if (fits < this.perFrame) this.perFrame = fits;
    else if (room > this.perFrame) this.perFrame = Math.min(room, this.perFrame + Math.max(1, this.perFrame >> 1));
  }

  /** Tiles so many each way, so many a frame; what was seen of the size before is let go. */
  private resize(tiles: number, perFrame: number) {
    this.tiles = tiles;
    this.perFrame = perFrame;
    this.slow = this.fast = this.spent = this.traced = 0;
  }
}
