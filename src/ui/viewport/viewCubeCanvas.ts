// The view cube drawn on a canvas. Built of turned page elements (CSS 3D), it had the browser lay the whole page out
// in layers again on every frame the view turned, about 2 ms a frame on a large design; a canvas costs next to
// nothing. It looks as that cube did: faces with strips round their edges and squares at their corners, each face's
// name and the axis it faces, and X, Y and Z along the edges from the corner nearest the origin.

import * as THREE from "three";
import { reduceMotionNow } from "../../app/motion";
import { CUBE_FACES, behindCube, cellAt, cellDir, dirKey, facesOnScreen, onScreen, type FaceOnScreen, type FaceName, type V3 } from "./viewCubeMath";

/** the box the cube is drawn in, px (.vp-cube in app.css), and half the cube's side */
export const BOX = 100;
const H = 25;
/** a face's border, the strips inside it that look from its edges and corners, and its corners' rounding, px */
const BORDER = 1;
const STRIP = 10;
const RADIUS = 3;
/** the axes sit this far off the faces, run this far past the cube, and have their letters this far past that */
const OFF = 1.5;
const EXT = 9;
const TIP = 7;
/** where a face's name and its axis sit, down from its centre, px */
const NAME_Y = -4.2;
const AXIS_Y = 4.6;
/** a hovered cell lights up over this long, ms */
const FADE_MS = 120;

const AXES: { name: string; start: V3; end: V3; tip: V3; faces: FaceName[] }[] = [
  { name: "X", start: [-H, -H - OFF, -H - OFF], end: [H + EXT, -H - OFF, -H - OFF], tip: [H + EXT + TIP, -H - OFF, -H - OFF], faces: ["front", "bottom"] },
  { name: "Y", start: [-H - OFF, -H, -H - OFF], end: [-H - OFF, H + EXT, -H - OFF], tip: [-H - OFF, H + EXT + TIP, -H - OFF], faces: ["left", "bottom"] },
  { name: "Z", start: [-H - OFF, -H - OFF, -H], end: [-H - OFF, -H - OFF, H + EXT], tip: [-H - OFF, -H - OFF, H + EXT + TIP], faces: ["left", "front"] },
];

/** each face's cells by row and column, as the direction each looks from (its key) */
const KEYS = new Map(CUBE_FACES.map((f) => [f.name, [-1, 0, 1].map((j) => [-1, 0, 1].map((i) => dirKey(cellDir(f, i, j))))]));

interface Look {
  face: string;
  line: string;
  edge: string;
  corner: string;
  hot: string;
  name: string;
  axis: string;
  axes: string[];
  sans: string;
  mono: string;
}

/** The colours and fonts, from the tokens the page uses (the theme, high contrast, and the backdrop for the axes). */
function readLook(el: Element): Look {
  const css = getComputedStyle(el);
  const v = (k: string) => css.getPropertyValue(k).trim();
  const ink = v("--text-2-rgb");
  // Windows' contrast themes: the system's colours, as the rest of the interface takes them
  const forced = typeof matchMedia !== "undefined" && matchMedia("(forced-colors: active)").matches;
  return {
    face: forced ? "Canvas" : v("--bg-3"),
    line: forced ? "CanvasText" : `rgb(${ink} / 0.34)`,
    edge: forced ? "transparent" : `rgb(${ink} / 0.07)`,
    corner: forced ? "transparent" : `rgb(${ink} / 0.12)`,
    hot: forced ? "Highlight" : `rgb(${v("--accent-rgb")} / 0.55)`,
    name: forced ? "CanvasText" : v("--text-2"),
    axis: forced ? "CanvasText" : v("--text-3"),
    axes: [v("--vc-x"), v("--vc-y"), v("--vc-z")],
    sans: v("--sans") || "sans-serif",
    mono: v("--mono") || "monospace",
  };
}

export class CubeCanvas {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly q = new THREE.Quaternion();
  private readonly toViewer = new THREE.Vector3(0, 0, 1);
  private faces: FaceOnScreen[] = [];
  private look: Look;
  private dpr = 1;
  /** the direction under the pointer, lit, and the one before it fading out */
  private hot: string | null = null;
  private was: string | null = null;
  private litAt = -Infinity;
  private raf = 0;
  private readonly undo: (() => void)[] = [];

  constructor(private readonly el: HTMLCanvasElement) {
    this.ctx = el.getContext("2d")!;
    this.look = readLook(el);
    this.size();
    // the colours follow the theme, high contrast and the backdrop
    const restyle = () => {
      this.look = readLook(el);
      this.draw();
    };
    const watch = new MutationObserver(restyle);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-contrast"] });
    const view = el.closest(".viewport");
    if (view) watch.observe(view, { attributes: true, attributeFilter: ["data-backdrop"] });
    this.undo.push(() => watch.disconnect());
    if (typeof matchMedia !== "undefined") {
      const forced = matchMedia("(forced-colors: active)");
      forced.addEventListener?.("change", restyle);
      this.undo.push(() => forced.removeEventListener?.("change", restyle));
      // sharp at every interface size and on every screen
      let dpr: MediaQueryList | null = null;
      const resize = () => {
        this.size();
        this.draw();
        follow();
      };
      const follow = () => {
        dpr?.removeEventListener?.("change", resize);
        dpr = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        dpr.addEventListener?.("change", resize);
      };
      follow();
      this.undo.push(() => dpr?.removeEventListener?.("change", resize));
    }
    // the letters drawn again once their fonts have come (a canvas does not wait for them)
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    if (fonts?.load) {
      let live = true;
      const { sans, mono } = this.look;
      void Promise.all([`600 7.5px ${sans}`, `500 7px ${mono}`, `600 9.5px ${mono}`].map((f) => fonts.load(f).catch(() => []))).then(() => live && this.draw());
      this.undo.push(() => (live = false));
    }
  }

  private size() {
    this.dpr = Math.min(4, Math.max(1, window.devicePixelRatio || 1));
    const px = Math.round(BOX * this.dpr);
    if (this.el.width !== px) this.el.width = this.el.height = px;
  }

  /** Turn to the camera's orientation. */
  turn(q: THREE.Quaternion) {
    this.q.copy(q);
    this.toViewer.set(0, 0, 1).applyQuaternion(q);
    this.faces = facesOnScreen(q, H);
    this.draw();
  }

  /** The direction the cell under a point of the box looks from (px from its top left), or null off the cube. */
  dirAt(x: number, y: number): V3 | null {
    const c = cellAt(this.faces, x - BOX / 2, y - BOX / 2, H, BORDER + STRIP);
    return c ? cellDir(c.face, c.i, c.j) : null;
  }

  /** Light the cells that look from a direction (its key), or none. */
  setHot(key: string | null) {
    if (key === this.hot) return;
    this.was = this.hot;
    this.hot = key;
    this.litAt = reduceMotionNow() ? -Infinity : performance.now();
    if (this.raf) return;
    const tick = () => {
      this.raf = 0;
      this.draw();
      if (performance.now() - this.litAt < FADE_MS) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  draw() {
    const { ctx, el } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, el.width, el.height);
    if (!this.faces.length) return;
    const shown = this.faces.filter((f) => f.facing > 0);
    // an axis runs along an edge just off the cube: the cube hides it when neither face beside it shows; a letter
    // when the cube stands between it and the viewer. Those go first, under the cube; the rest over it.
    const lineHidden = AXES.map((a) => !shown.some((f) => a.faces.includes(f.face.name)));
    const tipHidden = AXES.map((a) => behindCube(a.tip, this.toViewer, H));
    this.axes(lineHidden, tipHidden, true);
    const lit = Math.min(1, (performance.now() - this.litAt) / FADE_MS);
    for (const f of shown) this.face(f, lit);
    this.axes(lineHidden, tipHidden, false);
  }

  private face({ face, m }: FaceOnScreen, lit: number) {
    const { ctx, dpr, look } = this;
    const [a, b, c, d, e, f] = m;
    ctx.setTransform(dpr * a, dpr * b, dpr * c, dpr * d, dpr * (BOX / 2 + e), dpr * (BOX / 2 + f));
    ctx.fillStyle = look.face;
    ctx.beginPath();
    ctx.roundRect(-H, -H, 2 * H, 2 * H, RADIUS);
    ctx.fill();
    // the strips along its edges and the squares at its corners, inside the border
    const inner = H - BORDER,
      mid = inner - STRIP;
    const spans: [number, number][] = [
      [-inner, STRIP],
      [-mid, 2 * mid],
      [mid, STRIP],
    ];
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(-inner, -inner, 2 * inner, 2 * inner, RADIUS - BORDER);
    ctx.clip();
    const keys = KEYS.get(face.name)!;
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        const key = keys[j + 1][i + 1];
        const on = key === this.hot ? lit : key === this.was ? 1 - lit : 0;
        const [x, w] = spans[i + 1],
          [y, h] = spans[j + 1];
        if (i || j) {
          ctx.globalAlpha = 1 - on;
          ctx.fillStyle = i && j ? look.corner : look.edge;
          ctx.fillRect(x, y, w, h);
        }
        if (on > 0) {
          ctx.globalAlpha = on;
          ctx.fillStyle = look.hot;
          ctx.fillRect(x, y, w, h);
        }
      }
    ctx.restore();
    ctx.strokeStyle = look.line;
    ctx.lineWidth = BORDER;
    ctx.beginPath();
    ctx.roundRect(BORDER / 2 - H, BORDER / 2 - H, 2 * H - BORDER, 2 * H - BORDER, RADIUS - BORDER / 2);
    ctx.stroke();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.letterSpacing = "0.3px";
    ctx.font = `600 7.5px ${look.sans}`;
    ctx.fillStyle = look.name;
    ctx.fillText(face.label, 0, NAME_Y);
    ctx.font = `500 7px ${look.mono}`;
    ctx.fillStyle = look.axis;
    ctx.fillText(face.axis, 0, AXIS_Y);
  }

  private axes(lineHidden: boolean[], tipHidden: boolean[], hidden: boolean) {
    const { ctx, dpr, look, q } = this;
    ctx.setTransform(dpr, 0, 0, dpr, (dpr * BOX) / 2, (dpr * BOX) / 2);
    ctx.lineWidth = 1.8;
    ctx.lineCap = "round";
    AXES.forEach((a, k) => {
      if (lineHidden[k] !== hidden) return;
      const [x0, y0] = onScreen(a.start, q),
        [x1, y1] = onScreen(a.end, q);
      ctx.strokeStyle = look.axes[k];
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    });
    // the letters face the screen
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.letterSpacing = "0px";
    ctx.font = `600 9.5px ${look.mono}`;
    AXES.forEach((a, k) => {
      if (tipHidden[k] !== hidden) return;
      const [x, y] = onScreen(a.tip, q);
      ctx.fillStyle = look.axes[k];
      ctx.fillText(a.name, x, y);
    });
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    for (const u of this.undo) u();
  }
}
