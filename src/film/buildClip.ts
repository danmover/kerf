// A clip of a build (app/buildFilm.ts): the 3D view is recorded as the steps replay at 1×, with Claude's words for
// each step over it the way the film maker captions a film, then an end card, then the Kerf outro. Frames are taken
// from the view straight after it draws each one, 60 a second; while a step is still building the clip's clock
// waits, so the clip has no dead time. The outro is decoded from the bundled clip (assets/) with WebCodecs.

import outroUrl from "./assets/kerf-outro.mp4?url";
import { showFilmStep, STEP_MS, takeFilm, whenFilmStepBuilt, type BuildFilm } from "../app/buildFilm";
import { select, useView } from "../app/view";
import { viewport } from "../app/viewportApi";
import { chooseCodecs, FilmEncoder } from "./encode";
import { drawChrome, drawLayerGraphics, drawPicture, FILM_FONTS, type FilmStyle } from "./graphics";
import { readMp4Video } from "./mp4read";
import { DEFAULT_ACCENT } from "./spec";
import { smooth, type FrameLayer, type Graphic } from "./timeline";

const FPS = 60;
const FRAME_MS = 1000 / FPS;
/** the design as the reply found it, with what Claude was asked */
const OPEN_MS = 2400;
/** the end card over the finished design */
const END_MS = 2800;
/** a step still building after this long stops the clip's clock until it is in */
const WAIT_GRACE_MS = 600;
const BADGE = "Built in Kerf";

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function canvas(w: number, h: number): Canvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}
const ctx2d = (c: Canvas) => c.getContext("2d") as Ctx;
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export class FilmCancelled extends Error {
  constructor() {
    super("The clip was stopped");
    this.name = "FilmCancelled";
  }
}

/** The clip's size: 16:9 from the middle of the view, 1080p when the view has the pixels for it, else 720p, else what it has. */
export function clipSize(w: number, h: number): { width: number; height: number; crop: { x: number; y: number; w: number; h: number } } {
  const aspect = 16 / 9;
  let cw = w;
  let ch = Math.round(w / aspect);
  if (ch > h) {
    ch = h;
    cw = Math.round(h * aspect);
  }
  const width = cw >= 1700 ? 1920 : cw >= 1100 ? 1280 : Math.max(640, 2 * Math.round(cw / 2));
  return { width, height: 2 * Math.round(width / aspect / 2), crop: { x: Math.round((w - cw) / 2), y: Math.round((h - ch) / 2), w: cw, h: ch } };
}

const oneLine = (s: string, max = 150) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** What the clip says over a step: Claude's words for it, and where it is in the build with its checks. */
export function stepCaption(film: BuildFilm, i: number): { title: string; text: string } {
  const n = film.steps.length - 1;
  if (i <= 0) return film.ask ? { title: `“${oneLine(film.ask)}”`, text: "What Claude was asked" } : { title: "The design before", text: `${n} step${n === 1 ? "" : "s"} to come` };
  const s = film.steps[i];
  const c = s.checks;
  const checks = !c || c.pass + c.fail === 0 ? "" : c.fail ? `${c.pass} checks pass, ${c.fail} to fix` : `all ${c.pass} checks pass`;
  return { title: oneLine(s.title || `Step ${i}`, 110), text: [`Step ${i} of ${n}`, checks].filter(Boolean).join(" · ") };
}

/** The end card's words. */
export function endWords(film: BuildFilm, name: string): { title: string; line: string } {
  const n = film.steps.length - 1;
  return { title: name || "Built with Claude", line: `Built by Claude in Kerf, ${n} step${n === 1 ? "" : "s"}` };
}

async function loadFonts() {
  if (typeof document === "undefined" || !document.fonts) return;
  await Promise.all(FILM_FONTS.map((f) => document.fonts.load(f).catch(() => null)));
}

/**
 * Record the film that is open as an MP4 (1080p or 720p at 60 frames a second, no sound). `progress` hears what it
 * is doing; closing the film stops it (FilmCancelled).
 */
export async function recordBuildFilm(film: BuildFilm, name: string, progress: (what: string, k: number) => void): Promise<Blob> {
  const vp = viewport();
  if (!vp) throw new Error("The 3D view isn't open");
  const src = vp.canvas();
  const { width: W, height: H } = clipSize(src.width, src.height);
  const choice = await chooseCodecs(W, H, FPS, false);
  await loadFonts();
  const wanted = takeFilm();
  const check = () => {
    if (!wanted()) throw new FilmCancelled();
  };
  const style: FilmStyle = { accent: DEFAULT_ACCENT, light: false, width: W, height: H };
  const pic = canvas(W, H);
  const pctx = ctx2d(pic);
  const out = canvas(W, H);
  const octx = ctx2d(out);
  const n = film.steps.length - 1;
  const total = OPEN_MS + n * STEP_MS + END_MS;
  const ends = endWords(film, name);
  const enc = new FilmEncoder(choice, W, H, FPS);
  const selected = useView.getState().selected;
  let off: (() => void) | null = null;
  let stop = false;
  let pump: Promise<void> | null = null;
  try {
    // the picture each frame: the middle of the view as it was just drawn (the canvas holds it only until then)
    off = vp.onRendered(() => {
      const { crop } = clipSize(src.width, src.height);
      pctx.drawImage(src, crop.x, crop.y, crop.w, crop.h, 0, 0, W, H);
    });
    // the design as the reply found it, settled, with nothing picked
    select([]);
    progress("Getting ready", 0);
    showFilmStep(0);
    await whenFilmStepBuilt(0, wanted);
    check();
    vp.skipEffects();
    for (let i = 0; i < 4; i++) await nextFrame();
    check();

    // the clip's clock runs with the wall clock, but not while a step is held up building
    const marks: { at: number; step: number }[] = [{ at: 0, step: 0 }];
    let emitted = 0;
    let clock = 0;
    let held = false;
    let last = performance.now();
    const now = () => emitted * FRAME_MS;
    const compose = (t: number) => {
      const m = [...marks].reverse().find((x) => x.at <= t) ?? marks[0];
      const since = t - m.at;
      const graphics: Graphic[] = [];
      let dim = 0;
      let blur = 0;
      if (m.step < 0) {
        const a = smooth(since / 700);
        dim = 0.58 * a;
        blur = 10 * a;
        graphics.push({ g: "endCard", title: ends.title, line: ends.line, badge: "", a: smooth(since / 900), k: since / END_MS });
      } else {
        const hold = m.step === 0 ? OPEN_MS : STEP_MS;
        const a = smooth(since / 380) * (1 - smooth((since - (hold - 300)) / 300));
        const c = stepCaption(film, m.step);
        graphics.push({ g: "caption", title: c.title, text: c.text, a });
        if (m.step > 0) graphics.push({ g: "chapter", n: m.step, label: name, a: smooth(since / 380) });
      }
      drawPicture(octx, style, pic, { dim, blur });
      drawLayerGraphics(octx, style, { graphics, weight: 1 } as unknown as FrameLayer, BADGE);
      // in from black, and out to black before the outro's own flash
      const fade = Math.max(1 - smooth(t / 350), m.step < 0 ? smooth((since - (END_MS - 450)) / 450) : 0);
      drawChrome(octx, style, { t: t / 1000, layers: [], badge: m.step < 0 ? 1 - smooth(since / 500) : 1, fade, progress: Math.min(1, t / total) }, BADGE, true);
    };
    pump = (async () => {
      while (!stop) {
        await nextFrame();
        const t = performance.now();
        // a long stall makes no burst of copies: the picture simply moves on
        if (!held) clock += Math.min(t - last, 100);
        last = t;
        while (emitted * FRAME_MS < clock && !stop) {
          compose(now());
          await enc.addFrame(out);
          emitted++;
        }
      }
    })();
    const until = async (t: number) => {
      while (now() < t) {
        await nextFrame();
        check();
      }
    };

    await until(OPEN_MS);
    for (let i = 1; i <= n; i++) {
      progress(`Recording step ${i} of ${n}`, (0.9 * now()) / total);
      showFilmStep(i);
      const t0 = performance.now();
      let built = false;
      void whenFilmStepBuilt(i, wanted).then(() => (built = true));
      while (!built) {
        await nextFrame();
        check();
        if (performance.now() - t0 > WAIT_GRACE_MS) held = true;
      }
      held = false;
      marks.push({ at: now(), step: i });
      await until(now() + STEP_MS);
    }
    progress("Recording the end card", (0.9 * now()) / total);
    marks.push({ at: now(), step: -1 });
    await until(now() + END_MS);
    stop = true;
    await pump;
    pump = null;
    off();
    off = null;

    progress("Adding the Kerf outro", 0.93);
    let outroFrames = 0;
    try {
      for await (const f of outroVideo()) {
        try {
          octx.drawImage(f as unknown as CanvasImageSource, 0, 0, W, H);
        } finally {
          f.close();
        }
        // the outro is 30 frames a second: each of its frames shows for two of the clip's
        await enc.addFrame(out);
        await enc.addFrame(out);
        outroFrames++;
        check();
      }
    } catch (e) {
      if (e instanceof FilmCancelled) throw e;
      outroFrames = 0;
    }
    // without a decoder the outro is drawn instead
    if (!outroFrames)
      for (let i = 0; i < 2.6 * FPS; i++) {
        drawnOutro(octx, style, i / FPS);
        await enc.addFrame(out);
      }
    progress("Saving", 0.99);
    return await enc.finish();
  } finally {
    stop = true;
    if (pump) await pump.catch(() => undefined);
    off?.();
    enc.close();
    if (useView.getState().selected.length === 0 && selected.length) select(selected);
  }
}

/** The Kerf outro's frames, decoded one at a time (none when this app can't decode it). Close each one. */
async function* outroVideo(): AsyncGenerator<VideoFrame> {
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return;
  const buf = await (await fetch(outroUrl)).arrayBuffer();
  const v = readMp4Video(buf);
  const config: VideoDecoderConfig = { codec: v.codec, description: v.description, codedWidth: v.width, codedHeight: v.height, optimizeForLatency: true };
  const ok = await VideoDecoder.isConfigSupported(config).catch(() => null);
  if (!ok?.supported) return;
  const ready: VideoFrame[] = [];
  let failed: unknown = null;
  let done = false;
  let wake: (() => void) | null = null;
  const dec = new VideoDecoder({
    output: (f) => {
      ready.push(f);
      wake?.();
    },
    error: (e) => {
      failed = e;
      wake?.();
    },
  });
  dec.configure(config);
  const bytes = new Uint8Array(buf);
  let next = 0;
  let flushing = false;
  try {
    for (;;) {
      while (next < v.frames.length && dec.decodeQueueSize < 4 && ready.length < 4) {
        const f = v.frames[next++];
        dec.decode(new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: Math.round((f.cts * 1e6) / v.timescale), duration: Math.round((f.duration * 1e6) / v.timescale), data: bytes.subarray(f.offset, f.offset + f.size) }));
      }
      if (next >= v.frames.length && !flushing) {
        flushing = true;
        dec.flush().then(
          () => {
            done = true;
            wake?.();
          },
          (e) => {
            failed = e;
            wake?.();
          },
        );
      }
      const f = ready.shift();
      if (f) {
        yield f;
        continue;
      }
      if (failed) throw failed instanceof Error ? failed : new Error(String(failed));
      if (done) return;
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 30);
      });
      wake = null;
    }
  } finally {
    for (const f of ready) f.close();
    if (dec.state !== "closed") dec.close();
  }
}

/** The outro drawn, for when the app can't decode the bundled one: the wordmark and the line, over black. */
function drawnOutro(ctx: Ctx, s: FilmStyle, t: number) {
  const u = Math.min(s.width, s.height) / 1080;
  ctx.save();
  ctx.fillStyle = "#050608";
  ctx.fillRect(0, 0, s.width, s.height);
  const a = smooth(t / 0.5) * (1 - smooth((t - 2.1) / 0.5));
  ctx.globalAlpha = a;
  ctx.textBaseline = "alphabetic";
  ctx.font = `600 ${132 * u}px 'IBM Plex Mono', ui-monospace, monospace`;
  const word = "kerf";
  const ww = ctx.measureText(word + "/").width;
  const x = (s.width - ww) / 2;
  const y = s.height * 0.5;
  ctx.fillStyle = "#ffffff";
  ctx.fillText(word, x, y);
  ctx.fillStyle = s.accent;
  ctx.fillText("/", x + ctx.measureText(word).width, y);
  ctx.font = `400 ${40 * u}px 'IBM Plex Sans', system-ui, sans-serif`;
  ctx.fillStyle = "rgba(255,255,255,0.74)";
  const line = "Build anything.";
  ctx.fillText(line, (s.width - ctx.measureText(line).width) / 2, y + 90 * u);
  ctx.restore();
}
