// The home screen's live previews: each card's design drawn in 3D, turning slowly, from the small mesh kept for it
// (app/previewPack.ts). One hidden WebGL view draws them all, a card at a time, and each card copies its picture onto
// a canvas of its own, so a page of cards costs one drawing context, and only the cards in sight are drawn. A card
// turns faster under the pointer and can be turned by dragging it; with reduced motion they stand still at a
// three-quarter view and turn only when dragged. A card is live only once its canvas holds a picture, so it never goes
// blank. Cards near the view are drawn before they scroll in; one far from it lets go of its picture and of the view's
// copy of its mesh, and meshes are drawn straight from the kept pack (placed and coloured on the GPU), so a long page
// of cards stays light. Without WebGL, or once its context is lost, the cards keep their pictures.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { decodePack, type PreviewPack } from "../../app/previewPack";
import { getPack, onPackChange } from "../../persist/previews";
import { reduceMotionNow } from "../../app/motion";
import { useSettings } from "../../app/settings";
import { currentTheme } from "../../app/theme";

export interface LiveCard {
  el: HTMLCanvasElement;
  key: string;
  /** makes the mesh when none is kept (a starting point's, built the first time it is wanted); "later" when it was
   *  put off because the card was no longer wanted by the time its turn came */
  make?: (wanted: () => boolean) => Promise<ArrayBuffer | null | "later">;
  /** the card has (true) or has lost (false) its live view */
  onLive: (live: boolean) => void;
}

interface Card extends LiveCard {
  ctx: CanvasRenderingContext2D | null;
  mesh: THREE.Mesh | null;
  /** where the pack's corners map to: its box's low corner and size */
  min: THREE.Vector3;
  size: THREE.Vector3;
  center: THREE.Vector3;
  radius: number;
  floor: number;
  yaw: number;
  pitch: number;
  /** degrees a second it turns now, eased toward what it should */
  speed: number;
  hovered: boolean;
  drag: { x: number; y: number; moved: number } | null;
  /** in sight, or about to be: drawn, and turning */
  visible: boolean;
  /** within a screen or so of the view: its picture kept, drawn once ready for when it scrolls in */
  nearby: boolean;
  state: "idle" | "loading" | "ready" | "none";
  /** its preview changed while it was being read: read it again after */
  again: boolean;
  /** its preview is being made by its own card (the change that brings is its own) */
  making: boolean;
  /** its canvas holds a picture, and the card has been told it is live */
  shown: boolean;
  drawnAt: number;
  dirty: boolean;
  off: () => void;
}

/** degrees a second: at rest, and under the pointer */
const IDLE_SPEED = 7;
/** cards near the view but out of sight drawn in one frame, at most */
const NEARBY_PER_FRAME = 2;
const HOVER_SPEED = 26;
/** a card at rest is drawn this often (ms); one under the pointer every frame */
const IDLE_FRAME = 50;
const FOV = 28;

class Previews {
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(FOV, 1.6, 0.1, 1e6);
  private material: THREE.MeshStandardMaterial | null = null;
  /** the box the drawn card's pack maps its corners into, set before each card is drawn */
  private box = { uMin: { value: new THREE.Vector3() }, uSize: { value: new THREE.Vector3(1, 1, 1) } };
  private cards = new Set<Card>();
  private byEl = new Map<Element, Card>();
  /** watching the cards against the box they scroll in (the window when none): in sight, and near */
  private watch = new Map<Element | null, { near: IntersectionObserver; far: IntersectionObserver }>();
  private raf = 0;
  private last = 0;
  private broken = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private size = { w: 0, h: 0 };

  constructor() {
    // back from another tab, or motion allowed again: the cards carry on turning
    document.addEventListener("visibilitychange", () => this.wake());
    useSettings.subscribe((s, p) => {
      if (s.reduceMotion !== p.reduceMotion) this.wake();
    });
    if (typeof matchMedia !== "undefined") matchMedia("(prefers-reduced-motion: reduce)").addEventListener?.("change", () => this.wake());
    // a design saved, copied or forgotten while its card is showing: the card shows it as it is now
    onPackChange((key) => {
      for (const c of this.cards) {
        if (c.key !== key) continue;
        if (c.state === "loading") c.again ||= !c.making;
        else if (c.state !== "idle") this.reload(c);
      }
    });
  }

  /** Read a card's preview again (it changed): it keeps showing the old one until the new one is ready. */
  private reload(card: Card) {
    card.state = "idle";
    if (card.visible) void this.load(card);
  }

  add(c: LiveCard): () => void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const card: Card = {
      ...c,
      ctx: c.el.getContext("2d"),
      mesh: null,
      min: new THREE.Vector3(),
      size: new THREE.Vector3(1, 1, 1),
      center: new THREE.Vector3(),
      radius: 1,
      floor: 0,
      yaw: -Math.PI / 4,
      pitch: THREE.MathUtils.degToRad(26),
      speed: 0,
      hovered: false,
      drag: null,
      visible: false,
      nearby: false,
      state: "idle",
      again: false,
      making: false,
      shown: false,
      drawnAt: 0,
      dirty: true,
      off: () => {},
    };
    this.cards.add(card);
    this.byEl.set(c.el, card);
    card.off = this.listen(card);
    const w = this.watcher(scrollBox(c.el));
    w?.near.observe(c.el);
    w?.far.observe(c.el);
    return () => this.remove(card);
  }

  private remove(card: Card) {
    this.cards.delete(card);
    this.byEl.delete(card.el);
    for (const w of this.watch.values()) {
      w.near.unobserve(card.el);
      w.far.unobserve(card.el);
    }
    card.off();
    if (card.mesh) card.mesh.geometry.dispose();
    card.mesh = null;
    // the last card gone (the home screen closed): the view goes a little later, in case it comes straight back
    if (!this.cards.size) this.idleTimer = setTimeout(() => this.dispose(), 8000);
  }

  /** The two watchers for cards scrolling in one box: in sight (with a little margin) and near (a screen or so). */
  private watcher(root: Element | null) {
    if (typeof IntersectionObserver === "undefined") return null;
    let w = this.watch.get(root);
    if (w) return w;
    const near = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const card = this.byEl.get(e.target);
          if (!card) continue;
          card.visible = e.isIntersecting;
          if (card.visible && card.state === "idle") void this.load(card);
          card.dirty = true;
        }
        this.wake();
      },
      { root, rootMargin: "120px 0px" },
    );
    const far = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const card = this.byEl.get(e.target);
          if (!card) continue;
          card.nearby = e.isIntersecting;
          if (!card.nearby) this.rest(card);
          card.dirty = true;
        }
        this.wake();
      },
      { root, rootMargin: "1500px 0px" },
    );
    w = { near, far };
    this.watch.set(root, w);
    return w;
  }

  private listen(card: Card): () => void {
    const el = card.el;
    const enter = () => {
      card.hovered = true;
      this.wake();
    };
    const leave = () => {
      card.hovered = false;
      this.wake();
    };
    const down = (e: PointerEvent) => {
      if (!card.shown || e.button !== 0) return;
      card.drag = { x: e.clientX, y: e.clientY, moved: 0 };
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      const d = card.drag;
      if (!d) return;
      const dx = e.clientX - d.x,
        dy = e.clientY - d.y;
      d.x = e.clientX;
      d.y = e.clientY;
      d.moved += Math.abs(dx) + Math.abs(dy);
      card.yaw -= dx * 0.011;
      card.pitch = THREE.MathUtils.clamp(card.pitch + dy * 0.008, THREE.MathUtils.degToRad(-8), THREE.MathUtils.degToRad(80));
      card.dirty = true;
      this.wake();
    };
    const up = (e: PointerEvent) => {
      const d = card.drag;
      if (!d) return;
      card.drag = null;
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      // a turn of the model is not a click on the card
      if (d.moved > 4) {
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        el.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener("click", swallow, { capture: true }), 0);
      }
    };
    el.addEventListener("pointerenter", enter);
    el.addEventListener("pointerleave", leave);
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    return () => {
      el.removeEventListener("pointerenter", enter);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
  }

  /** Far from the view: its copy of the picture and the view's copy of its mesh go, made again when it is near. */
  private rest(card: Card) {
    if (card.el.width || card.el.height) {
      card.el.width = 0;
      card.el.height = 0;
    }
    card.mesh?.geometry.dispose();
    if (card.shown) {
      card.shown = false;
      card.onLive(false);
    }
  }

  /** Back to its picture for good (no preview, or no view to draw it in). */
  private none(card: Card) {
    card.mesh?.geometry.dispose();
    card.mesh = null;
    card.state = "none";
    if (card.shown) {
      card.shown = false;
      card.onLive(false);
    }
  }

  private async load(card: Card) {
    card.state = "loading";
    card.again = false;
    // anything going wrong leaves the card its picture, never a card stuck waiting
    await this.fill(card).catch(() => this.none(card));
    if (card.again && this.cards.has(card)) this.reload(card);
  }

  private async fill(card: Card) {
    let buf: ArrayBuffer | null | "later" = await getPack(card.key);
    if (!buf && card.make) {
      card.making = true;
      buf = await card.make(() => this.cards.has(card) && card.visible).catch(() => null);
      card.making = false;
    }
    if (!this.cards.has(card)) return;
    if (buf === "later") {
      // put off while it was out of sight: made when it is back
      card.state = "idle";
      if (card.visible) void this.load(card);
      return;
    }
    const pack = buf ? decodePack(buf) : null;
    if (!pack || !pack.index.length || !this.ensure()) {
      // a preview forgotten: back to its picture
      this.none(card);
      return;
    }
    // a newer preview in place of the one shown
    card.mesh?.geometry.dispose();
    card.mesh = new THREE.Mesh(geometryOf(pack), this.material!);
    // its corners are placed in the shader, so its own box is not where it is drawn
    card.mesh.frustumCulled = false;
    card.min.fromArray(pack.min);
    card.size.fromArray(pack.size);
    card.center.set(pack.min[0] + pack.size[0] / 2, pack.min[1] + pack.size[1] / 2, pack.min[2] + pack.size[2] / 2);
    card.radius = Math.max(Math.hypot(...pack.size) / 2, 1e-3);
    card.floor = pack.min[2];
    card.state = "ready";
    // live once it is drawn
    card.dirty = true;
    this.wake();
  }

  /** The hidden view, made the first time a card has something to draw; false without WebGL. */
  private ensure(): boolean {
    if (this.renderer) return true;
    if (this.broken) return false;
    try {
      const canvas = document.createElement("canvas");
      const r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "low-power" });
      r.setPixelRatio(1);
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 1.05;
      r.outputColorSpace = THREE.SRGBColorSpace;
      r.setClearColor(0x000000, 0);
      canvas.addEventListener("webglcontextlost", (e) => {
        // the view put away on purpose (the home screen closed) is not one lost
        if (this.renderer?.domElement !== canvas) return;
        e.preventDefault();
        this.broken = true;
        for (const c of this.cards) this.none(c);
        this.dispose();
      });
      const pmrem = new THREE.PMREMGenerator(r);
      const room = new RoomEnvironment();
      this.scene.environment = pmrem.fromScene(room, 0.04).texture;
      room.dispose();
      pmrem.dispose();
      this.scene.environmentIntensity = 0.85;
      const key = new THREE.DirectionalLight(0xffffff, 1.6);
      key.position.set(-0.6, -1, 1.4);
      const rim = new THREE.DirectionalLight(0xbfd2ff, 0.7);
      rim.position.set(1, 1.2, 0.6);
      this.scene.add(key, rim, new THREE.HemisphereLight(0xeef2ff, 0x30343c, 0.35));
      this.camera.up.set(0, 0, 1);
      this.material = previewMaterial(this.box);
      this.renderer = r;
      return true;
    } catch {
      this.broken = true;
      return false;
    }
  }

  /** what each card is doing (checks in development) */
  debug() {
    return [...this.cards].map((c) => ({ key: c.key, state: c.state, visible: c.visible, nearby: c.nearby, shown: c.shown, w: c.el.width, h: c.el.height, drawnAt: Math.round(c.drawnAt), mesh: !!c.mesh, broken: this.broken, renderer: !!this.renderer }));
  }

  private wake() {
    if (!this.raf && this.cards.size && !this.broken) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private frame(now: number) {
    this.raf = 0;
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    if (document.hidden) {
      this.last = 0;
      return;
    }
    const still = reduceMotionNow();
    let more = false;
    let early = 0;
    for (const c of this.cards) {
      // a card with a mesh is drawn even while a newer preview is read for it: it keeps the one it has till then
      if (!c.mesh) continue;
      if (!c.visible) {
        // near but out of sight: a picture ready for when it scrolls in, a couple a frame
        if (c.nearby && c.dirty) {
          if (early++ < NEARBY_PER_FRAME) this.draw(c, now);
          else more = true;
        }
        continue;
      }
      const want = still || c.drag ? 0 : c.hovered ? HOVER_SPEED : IDLE_SPEED;
      // eased in and out, except that reduced motion stops it at once
      c.speed = still ? 0 : c.speed + (want - c.speed) * Math.min(1, dt * 4);
      if (Math.abs(c.speed) > 0.01) {
        c.yaw += THREE.MathUtils.degToRad(c.speed) * dt;
        c.dirty = true;
      }
      const due = c.hovered || c.drag ? 0 : IDLE_FRAME;
      if (c.dirty && (now - c.drawnAt >= due || !c.shown)) this.draw(c, now);
      if (c.dirty || Math.abs(c.speed - want) > 0.01 || want) more = true;
    }
    if (more) this.wake();
    else this.last = 0;
  }

  private draw(c: Card, now: number) {
    c.drawnAt = now;
    c.dirty = false;
    const r = this.renderer;
    if (!r || !c.mesh || !c.ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(c.el.clientWidth * dpr));
    const h = Math.max(1, Math.round(c.el.clientHeight * dpr));
    if (c.el.width !== w || c.el.height !== h) {
      c.el.width = w;
      c.el.height = h;
    }
    if (w > this.size.w || h > this.size.h) {
      this.size = { w: Math.max(w, this.size.w), h: Math.max(h, this.size.h) };
      r.setSize(this.size.w, this.size.h, false);
    }
    // the camera on a sphere round the design, as near as lets all of it be seen at every turn
    const cam = this.camera;
    cam.aspect = w / h;
    const dist = fitDistance(Math.hypot(c.size.x, c.size.y) / 2, c.size.z / 2, c.pitch, cam.aspect) * 1.08;
    const cp = Math.cos(c.pitch);
    cam.position.set(c.center.x + dist * cp * Math.cos(c.yaw), c.center.y + dist * cp * Math.sin(c.yaw), c.center.z + dist * Math.sin(c.pitch));
    cam.near = dist / 100;
    cam.far = dist * 4;
    cam.lookAt(c.center);
    cam.updateProjectionMatrix();
    r.setViewport(0, 0, w, h);
    r.setScissor(0, 0, w, h);
    r.setScissorTest(true);
    this.box.uMin.value.copy(c.min);
    this.box.uSize.value.copy(c.size);
    this.scene.add(c.mesh);
    r.clear();
    r.render(this.scene, cam);
    this.scene.remove(c.mesh);
    const ctx = c.ctx;
    ctx.clearRect(0, 0, w, h);
    // a soft shadow where it stands, under the copy of the picture
    const base = new THREE.Vector3(c.center.x, c.center.y, c.floor).project(cam);
    const edge = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).setZ(0).normalize().multiplyScalar(c.radius * 0.7).add(new THREE.Vector3(c.center.x, c.center.y, c.floor)).project(cam);
    const sx = ((base.x + 1) / 2) * w,
      sy = ((1 - base.y) / 2) * h;
    const rx = Math.max(4, Math.abs(((edge.x - base.x) / 2) * w));
    const ry = rx * Math.max(0.12, Math.sin(c.pitch));
    const dark = currentTheme() !== "light";
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, `rgba(0,0,0,${dark ? 0.42 : 0.2})`);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.save();
    ctx.translate(sx, sy);
    ctx.scale(1, ry / rx);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.drawImage(r.domElement, 0, this.size.h - h, w, h, 0, 0, w, h);
    if (!c.shown) {
      c.shown = true;
      c.onLive(true);
    }
  }

  private dispose() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const w of this.watch.values()) {
      w.near.disconnect();
      w.far.disconnect();
    }
    this.watch.clear();
    this.scene.environment?.dispose();
    this.scene.environment = null;
    this.scene.clear();
    this.material?.dispose();
    this.material = null;
    // let go of first, so the context lost on purpose below is not taken for one lost
    const r = this.renderer;
    this.renderer = null;
    r?.dispose();
    r?.forceContextLoss();
    this.size = { w: 0, h: 0 };
  }
}

/** The nearest box a card scrolls in, or null for the window. */
function scrollBox(el: Element): Element | null {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll" || o === "overlay") return p;
  }
  return null;
}

/**
 * How far the camera stands from a design's centre to see all of it whichever way it has turned: the design as the
 * upright cylinder its box sweeps as it turns (radius r, half-height hz), seen from `pitch` above level. Each point on
 * the cylinder's rims must fall inside the view: its sideways and upward offsets within the view's half-angles at its
 * depth. The rims are tried every 15°; by symmetry the turn does not matter, so the framing does not breathe.
 */
export function fitDistance(r: number, hz: number, pitch: number, aspect: number, fov = FOV): number {
  const ty = Math.tan(THREE.MathUtils.degToRad(fov / 2));
  const tx = ty * aspect;
  const cp = Math.cos(pitch),
    sp = Math.sin(pitch);
  let d = 1e-6;
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * Math.PI * 2;
    const px = r * Math.cos(a),
      py = r * Math.sin(a);
    for (const pz of [-hz, hz]) {
      // the camera looks from (cp, 0, sp) toward the centre: across is y, up is (-sp, 0, cp), nearer by (cp, 0, sp)
      const near = cp * px + sp * pz;
      const up = -sp * px + cp * pz;
      d = Math.max(d, Math.abs(py) / tx + near, Math.abs(up) / ty + near);
    }
  }
  return d;
}

/** The pack as a mesh, using its own arrays as they are: corners as small whole numbers (placed by the shader), normals
 *  in a byte each, and a colour with how metal it is in four bytes (made linear by the shader). */
export function geometryOf(p: PreviewPack): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(p.positions, 3, true));
  g.setAttribute("normal", new THREE.BufferAttribute(p.normals, 3, true));
  const rgbm = new THREE.InterleavedBuffer(p.colors, 4);
  g.setAttribute("color", new THREE.InterleavedBufferAttribute(rgbm, 3, 0, true));
  g.setAttribute("aMetal", new THREE.InterleavedBufferAttribute(rgbm, 1, 3, true));
  g.setIndex(new THREE.BufferAttribute(p.index, 1));
  return g;
}

/** a satin plastic, or a brighter, smoother metal where the corners say so; the corners placed in the given box */
export function previewMaterial(box: { uMin: { value: THREE.Vector3 }; uSize: { value: THREE.Vector3 } }): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.52, metalness: 0 });
  m.onBeforeCompile = (s) => {
    s.uniforms.uMin = box.uMin;
    s.uniforms.uSize = box.uSize;
    s.vertexShader = s.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aMetal;\nvarying float vMetal;\nuniform vec3 uMin;\nuniform vec3 uSize;")
      // a corner from -1..1 across the box (the pack's numbers read as fractions) back where it is in the design
      .replace("#include <begin_vertex>", "#include <begin_vertex>\ntransformed = uMin + (transformed + 1.0) * 0.5 * uSize;\nvMetal = aMetal;")
      // the pack keeps colours as they are written (sRGB); lighting wants them linear
      .replace("#include <color_vertex>", "#include <color_vertex>\nvColor.rgb = mix(vColor.rgb / 12.92, pow((vColor.rgb + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), vColor.rgb));");
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vMetal;")
      .replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\nmetalnessFactor = max(metalnessFactor, vMetal * 0.9);\nroughnessFactor = mix(roughnessFactor, 0.3, vMetal);");
  };
  return m;
}

let shared: Previews | null = null;

/** Show a design live on a card's canvas; returns how to stop. */
export function addLiveCard(card: LiveCard): () => void {
  if (!shared) {
    shared = new Previews();
    if (import.meta.env?.DEV) (window as unknown as { __kerfPreviews?: Previews }).__kerfPreviews = shared;
  }
  return shared.add(card);
}
