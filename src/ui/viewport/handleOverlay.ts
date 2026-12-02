// The handles in the 3D view as real 3D objects: arrows with cone heads, squares to slide on a plane, rings to turn
// about an axis, a ball for the pivot, and size arrows on a part's faces. They are drawn over the model, crisp and
// softly glowing, and keep their size on screen however near or far they are. The one under the pointer thickens and
// glows in the frame the pointer reaches it, and the others dim. A drag shows a faint copy where the parts were, a
// line along the axis with ticks at the steps it snaps to, or the arc a turn sweeps with ticks every 15°, and a
// flash where it catches on something. A scene overlay (scene.ts): drawn over the model's picture, which carries on
// refining underneath.

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { LAYOUT, basisOf, mmPerPx, rayRing, raySegment, ticksAlong, type HandleKind } from "../../app/handleMath";
import type { OverlayHit, SceneOverlay } from "./scene";
import { cssSize } from "./cssSize";

export interface HandleSpec {
  /** stable while the handle stays: "move:x", "turn:z", "size:body:h" */
  id: string;
  kind: HandleKind;
  /** the gizmo's centre (arrow, plane, ring, ball), or where a size arrow starts */
  at: THREE.Vector3;
  /** arrow and size: the way it points; ring: its axis; plane: its normal (unit) */
  dir: THREE.Vector3;
  color: number;
  /** shown, but it can't be dragged (faint, and the pointer passes through it) */
  off?: boolean;
  /** a plane's two sides (unit), the square sits between them (on the sides that face the viewer) */
  u?: THREE.Vector3;
  v?: THREE.Vector3;
  /** where it is now, asked each frame (it follows parts that move): null hides it for the frame */
  place?: () => { at: THREE.Vector3; dir?: THREE.Vector3 } | null;
}

/** A handle under the pointer. */
export interface HandleHit extends OverlayHit {
  id: string;
  kind: HandleKind;
  /** the nearest point of the handle to the pointer's ray */
  point: THREE.Vector3;
}

/** Where a handle's pill sits on screen, in the viewport's own pixels. */
export interface Anchor {
  x: number;
  y: number;
  on: boolean;
}

// ---------- shapes, in pixels (scaled each frame to millimetres) ----------

function arrowGeometry(from: number, tip: number, shaft: number, head: number, headLength: number): THREE.BufferGeometry {
  const len = tip - headLength - from;
  const s = new THREE.CylinderGeometry(shaft, shaft, len, 12, 1, false).translate(0, from + len / 2, 0);
  const c = new THREE.ConeGeometry(head, headLength, 20, 1, false).translate(0, tip - headLength / 2, 0);
  const g = mergeGeometries([s, c]);
  s.dispose();
  c.dispose();
  return g;
}

function planeGeometry(): THREE.BufferGeometry {
  const a = LAYOUT.planeFrom;
  const b = LAYOUT.planeTo;
  // a thin slab, so it has a side to catch the light seen nearly edge on
  return new THREE.BoxGeometry(b - a, b - a, 0.8).translate((a + b) / 2, (a + b) / 2, 0);
}

interface Shapes {
  core: THREE.BufferGeometry;
  thick: THREE.BufferGeometry;
  halo: THREE.BufferGeometry;
}

let shapes: Record<HandleKind, Shapes> | null = null;

function shapesOf(kind: HandleKind): Shapes {
  if (!shapes) {
    const L = LAYOUT;
    shapes = {
      arrow: {
        core: arrowGeometry(L.arrowFrom, L.arrowTip, L.shaftRadius, L.headRadius, L.headLength),
        thick: arrowGeometry(L.arrowFrom, L.arrowTip + 3, L.shaftRadius * 1.9, L.headRadius * 1.25, L.headLength + 2),
        halo: arrowGeometry(L.arrowFrom - 2, L.arrowTip + 4, L.shaftRadius * 4.5, L.headRadius * 2.2, L.headLength + 5),
      },
      size: {
        core: arrowGeometry(0, L.sizeLength, L.shaftRadius, L.headRadius, L.headLength),
        thick: arrowGeometry(0, L.sizeLength + 3, L.shaftRadius * 1.9, L.headRadius * 1.25, L.headLength + 2),
        halo: arrowGeometry(-2, L.sizeLength + 4, L.shaftRadius * 4.5, L.headRadius * 2.2, L.headLength + 5),
      },
      ring: {
        core: new THREE.TorusGeometry(L.ringRadius, L.ringTube, 8, 128),
        thick: new THREE.TorusGeometry(L.ringRadius, L.ringTube * 1.9, 8, 128),
        halo: new THREE.TorusGeometry(L.ringRadius, L.ringTube * 5, 8, 128),
      },
      plane: { core: planeGeometry(), thick: planeGeometry().scale(1.08, 1.08, 1.5), halo: planeGeometry().scale(1.25, 1.25, 4) },
      ball: { core: new THREE.SphereGeometry(L.ballRadius, 20, 14), thick: new THREE.SphereGeometry(L.ballRadius * 1.35, 20, 14), halo: new THREE.SphereGeometry(L.ballRadius * 2.6, 20, 14) },
    };
  }
  return shapes[kind];
}

// ---------- the look ----------

const VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vW;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

/** Unlit, rounded by how square each spot faces the eye; the far half of a ring is drawn fainter. */
const CORE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
uniform float uLit;
uniform vec3 uCenter;
uniform float uBack;
varying vec3 vN;
varying vec3 vW;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  float ndv = abs(dot(normalize(vN), V));
  vec3 col = uColor * (0.58 + 0.42 * ndv) + vec3(0.22) * uLit * pow(ndv, 6.0);
  float back = dot(vW - uCenter, cameraPosition - uCenter) < 0.0 ? uBack : 1.0;
  gl_FragColor = vec4(mix(col, vec3(1.0), 0.18 * uLit), uAlpha * back);
}`;

/** A soft glow round the handle: strongest at its outline, nothing where it faces the eye. */
const HALO_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
varying vec3 vN;
varying vec3 vW;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  float ndv = abs(dot(normalize(vN), V));
  float a = pow(1.0 - ndv, 2.2) * uAlpha;
  gl_FragColor = vec4(uColor * a, a);
}`;

/** A faint copy of a part where it was: see-through, its outline a little stronger. */
const GHOST_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
varying vec3 vN;
varying vec3 vW;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  float ndv = abs(dot(normalize(vN), V));
  gl_FragColor = vec4(uColor, uAlpha * (0.45 + 0.55 * pow(1.0 - ndv, 2.0)));
}`;

function coreMaterial(color: number) {
  return new THREE.ShaderMaterial({
    name: "handle",
    vertexShader: VERT,
    fragmentShader: CORE_FRAG,
    uniforms: { uColor: { value: new THREE.Color(color) }, uAlpha: { value: 1 }, uLit: { value: 0 }, uCenter: { value: new THREE.Vector3() }, uBack: { value: 1 } },
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
}

function haloMaterial(color: number) {
  return new THREE.ShaderMaterial({
    name: "handle glow",
    vertexShader: VERT,
    fragmentShader: HALO_FRAG,
    uniforms: { uColor: { value: new THREE.Color(color) }, uAlpha: { value: 0 } },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

export function ghostMaterial(color = 0x9fb4ff, alpha = 0.22) {
  return new THREE.ShaderMaterial({
    name: "handle ghost",
    vertexShader: VERT,
    fragmentShader: GHOST_FRAG,
    uniforms: { uColor: { value: new THREE.Color(color) }, uAlpha: { value: alpha } },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    // both sides in one draw (one colour: any order looks the same), where three.js would draw each side on its own
    // and look the shader up afresh for each, every frame of a drag
    forceSinglePass: true,
  });
}

/** the least strength a handle's glow is drawn at (added to what is under it: under it, a few levels of 255 at most) */
const HALO_SHOWS = 0.02;

/**
 * The clash's pulse steps at most this often (ms). Each step is a frame of the picture put together and shown again,
 * and stepped at every frame of a 240 Hz screen those frames came between a drag's own, four to one (round s45).
 * Its slow swell (a second round) looks the same at 30 steps a second.
 */
const PULSE_STEP_MS = 33;

/** Drawn after the model, rings first, then squares, arrows and the ball, so the small ones stay on top. */
const ORDER: Record<HandleKind, number> = { ring: 900, plane: 902, size: 904, arrow: 904, ball: 906 };

interface Item {
  spec: HandleSpec;
  group: THREE.Group;
  core: THREE.Mesh;
  halo: THREE.Mesh;
  coreMat: THREE.ShaderMaterial;
  haloMat: THREE.ShaderMaterial;
  /** 0 to 1: how far it has thickened and lit up for the pointer */
  lit: number;
  /** 0 to 1: how far it has dimmed for another one */
  dim: number;
  /** 0 to 1: how far it has grown in */
  grow: number;
  /** a plane's sides as drawn this frame: turned to face the viewer */
  u: THREE.Vector3;
  v: THREE.Vector3;
}

const UP = new THREE.Vector3(0, 1, 0);
const OUT = new THREE.Vector3(0, 0, 1);
/** how long hover and dimming take, handles growing in and shrinking away, ms */
/** How far each kind of handle reaches from where it stands, on screen (px): a size arrow with its value's pill. */
const REACH_PX: Record<HandleKind, number> = {
  arrow: LAYOUT.arrowTip + LAYOUT.headRadius,
  size: LAYOUT.sizeLength + 30,
  ring: LAYOUT.ringRadius + LAYOUT.ringTube + 2,
  plane: LAYOUT.planeTo * Math.SQRT2,
  ball: LAYOUT.ballRadius + 2,
};

const FADE_MS = 110;
const GROW_MS = 160;
const SHRINK_MS = 100;
const FLASH_MS = 380;

export class HandleOverlay implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces: ReadonlySet<string> = new Set();
  private items = new Map<string, Item>();
  /** handles no longer asked for, shrinking away (they can't be picked): how far each had grown, its look then */
  private leaving: { it: Item; t0: number; from: number; core: number; halo: number }[] = [];
  private hovered: string | null = null;
  private active: string | null = null;
  private eye = new THREE.Vector3();
  private moving = true;
  private extras = new THREE.Group();
  private axisLine: THREE.LineSegments | null = null;
  private axisDrag: { origin: THREE.Vector3; dir: THREE.Vector3; value: number; step: number; color: number } | null = null;
  /** a mark across the axis at a value it should not go past (the largest fillet that builds), and its colour */
  private limit: { value: number; color: number; line: THREE.LineSegments } | null = null;
  private arc: { mesh: THREE.Mesh; ticks: THREE.LineSegments; center: THREE.Vector3; axis: THREE.Vector3; u: THREE.Vector3; v: THREE.Vector3; from: number; to: number; color: number } | null = null;
  /** dimension lines, each from an edge to a spot measured from it, with ticks every `step` (a hole slid on a face) */
  private dims: { line: THREE.LineSegments; ends: [THREE.Vector3, THREE.Vector3][]; step: number } | null = null;
  private ghostMeshes: THREE.Object3D[] = [];
  private ghostMat = ghostMaterial(0xc9d6ff, 0.26);
  private ghostLines = new THREE.LineBasicMaterial({ color: 0xe6ecff, transparent: true, opacity: 0.6, depthWrite: false });
  private clashMat = ghostMaterial(0xff3b4a, 0.55);
  /** the parts run into: fainter than the ones moved */
  private clashOtherMat = ghostMaterial(0xff3b4a, 0.3);
  private clashes = new Map<THREE.Mesh, THREE.Mesh>();
  /** when the clash's pulse last stepped (see PULSE_STEP_MS) */
  private pulsedAt = -Infinity;
  private flashes: { mesh: THREE.Mesh; t0: number; at: THREE.Vector3 }[] = [];
  private flashGeo = new THREE.RingGeometry(0.72, 1, 40);
  private flashMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthTest: false, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
  private anchorsFor = new Map<string, THREE.Vector3 | (() => THREE.Vector3 | null)>();
  /** the pill positions, after each frame drawn (in the viewport's own pixels) */
  onAnchors: ((a: Map<string, Anchor>) => void) | null = null;
  /** the pointer moved onto a handle or off it */
  onHover: ((id: string | null) => void) | null = null;

  constructor(private view: { camera: THREE.Camera; canvas: HTMLCanvasElement; invalidate(): void }) {
    this.object.name = "handles";
    this.extras.name = "handle drag";
    this.object.add(this.extras);
  }

  /** The handles to show (none: hidden). Handles that stay keep their state; new ones grow in. */
  set(specs: readonly HandleSpec[]) {
    const keep = new Set(specs.map((s) => s.id));
    const now = performance.now();
    for (const [id, it] of this.items)
      if (!keep.has(id) || it.spec.kind !== specs.find((s) => s.id === id)!.kind) {
        // it shrinks away from the size and look it has now
        const from = 1 - Math.pow(1 - it.grow, 3);
        this.leaving.push({ it, t0: now, from, core: it.coreMat.uniforms.uAlpha.value, halo: it.haloMat.uniforms.uAlpha.value });
        this.items.delete(id);
      }
    for (const s of specs) {
      const it = this.items.get(s.id);
      if (it) {
        it.spec = s;
        it.coreMat.uniforms.uColor.value.set(s.color);
        it.haloMat.uniforms.uColor.value.set(s.color);
        continue;
      }
      const sh = shapesOf(s.kind);
      const coreMat = coreMaterial(s.color);
      const haloMat = haloMaterial(s.color);
      const core = new THREE.Mesh(sh.core, coreMat);
      const halo = new THREE.Mesh(sh.halo, haloMat);
      core.renderOrder = ORDER[s.kind];
      halo.renderOrder = ORDER[s.kind] - 1;
      core.frustumCulled = halo.frustumCulled = false;
      const group = new THREE.Group();
      group.add(halo, core);
      this.object.add(group);
      this.items.set(s.id, { spec: s, group, core, halo, coreMat, haloMat, lit: 0, dim: 0, grow: 0, u: s.u?.clone() ?? new THREE.Vector3(1, 0, 0), v: s.v?.clone() ?? new THREE.Vector3(0, 1, 0) });
    }
    if (this.hovered && !keep.has(this.hovered)) this.hovered = null;
    if (this.active && !keep.has(this.active)) this.active = null;
    this.object.visible = specs.length > 0 || this.extras.children.length > 0 || this.leaving.length > 0;
    this.moving = true;
    this.view.invalidate();
  }

  private drop(it: Item) {
    this.object.remove(it.group);
    it.coreMat.dispose();
    it.haloMat.dispose();
  }

  /** For a still image: handles on their way out are gone. */
  still() {
    for (const l of this.leaving) this.drop(l.it);
    this.leaving = [];
    this.object.visible = this.items.size > 0 || this.extras.children.length > 0;
  }

  /** a clash showing pulses: the view keeps its frames coming between the pulse's steps (see tick) */
  busy(): boolean {
    return this.object.visible && this.clashes.size > 0;
  }

  /** Where pills go: at a handle's tip (by its id) or at a point that may move. */
  anchor(id: string, at: THREE.Vector3 | (() => THREE.Vector3 | null) | null) {
    if (at) this.anchorsFor.set(id, at);
    else this.anchorsFor.delete(id);
    this.view.invalidate();
  }

  /** The handle being dragged: it stays lit, and the others step back. */
  setActive(id: string | null) {
    this.active = id;
    this.moving = true;
    this.view.invalidate();
  }

  get hoveredId(): string | null {
    return this.hovered;
  }

  /** The pointer is over a handle (or none): it lights up in the next frame drawn, which is this one. */
  setHovered(id: string | null) {
    if (id === this.hovered) return;
    this.hovered = id;
    this.moving = true;
    this.onHover?.(id);
    this.view.invalidate();
  }

  private height() {
    return cssSize(this.view.canvas).h || this.view.canvas.height || 1;
  }

  /** mm per pixel at a point now. */
  pxAt(at: THREE.Vector3): number {
    return mmPerPx(this.view.camera, this.height(), at);
  }

  // ---------- picking ----------

  /** The handle a ray passes over, if any: small ones before big ones, the nearest of a kind. */
  hitHandle(ray: THREE.Ray): HandleHit | null {
    if (!this.object.visible) return null;
    this.eye.setFromMatrixPosition(this.view.camera.matrixWorld);
    let best: { hit: HandleHit; score: number } | null = null;
    const PRIORITY: Record<HandleKind, number> = { ball: 0, size: 0.1, arrow: 0.1, plane: 0.3, ring: 0.5 };
    for (const it of this.items.values()) {
      const s = it.spec;
      if (!it.group.visible || it.grow < 0.5) continue;
      if (this.active && this.active !== s.id) continue;
      const k = this.pxAt(s.at);
      const reach = LAYOUT.reach * k;
      let d = Infinity;
      let point = s.at;
      if (s.kind === "arrow" || s.kind === "size") {
        const from = s.kind === "size" ? 0 : LAYOUT.arrowFrom;
        const tip = s.kind === "size" ? LAYOUT.sizeLength : LAYOUT.arrowTip;
        const r = raySegment(ray, s.at.clone().addScaledVector(s.dir, from * k), s.at.clone().addScaledVector(s.dir, tip * k));
        // the head is wider than the shaft
        const extra = r.t > 1 - LAYOUT.headLength / (tip - from) ? LAYOUT.headRadius * k : LAYOUT.shaftRadius * k;
        d = r.dist - extra;
        point = r.point;
      } else if (s.kind === "ring") {
        const r = rayRing(ray, s.at, s.dir, LAYOUT.ringRadius * k, this.eye);
        d = r.dist - LAYOUT.ringTube * k;
        point = r.point;
      } else if (s.kind === "ball") {
        d = Math.sqrt(ray.distanceSqToPoint(s.at)) - LAYOUT.ballRadius * k;
      } else if (s.kind === "plane") {
        const den = s.dir.dot(ray.direction);
        if (Math.abs(den) > 1e-6) {
          const t = s.at.clone().sub(ray.origin).dot(s.dir) / den;
          if (t > 0) {
            const p = ray.origin.clone().addScaledVector(ray.direction, t);
            const q = p.clone().sub(s.at);
            const a = q.dot(it.u) / k;
            const b = q.dot(it.v) / k;
            const lo = LAYOUT.planeFrom - 3;
            const hi = LAYOUT.planeTo + 3;
            if (a >= lo && a <= hi && b >= lo && b <= hi) {
              d = 0;
              point = p;
            }
          }
        }
      }
      if (d > reach) continue;
      const score = Math.max(0, d) / reach + PRIORITY[s.kind];
      if (!best || score < best.score) best = { hit: { distance: 0, id: s.id, kind: s.kind, point: point.clone() }, score };
    }
    return best?.hit ?? null;
  }

  hitTest(ray: THREE.Raycaster): OverlayHit | null {
    return this.hitHandle(ray.ray);
  }

  hover(hit: OverlayHit | null) {
    this.setHovered(hit ? (hit as HandleHit).id : null);
  }

  // ---------- what a drag shows ----------

  /** Faint copies of meshes where they are now, until the drag ends. */
  showGhosts(meshes: readonly THREE.Mesh[]) {
    this.clearGhosts();
    for (const m of meshes.slice(0, 200)) {
      m.updateWorldMatrix(true, false);
      // the faint fill, and the part's own outline (drawn beside its mesh in the view) to say where it was
      const lines = m.parent?.children.find((c): c is THREE.LineSegments => c !== m && (c as THREE.LineSegments).isLineSegments);
      lines?.updateWorldMatrix(true, false);
      const fill = new THREE.Mesh(m.geometry, this.ghostMat);
      const copies: [THREE.Object3D, THREE.Matrix4][] = [[fill, m.matrixWorld]];
      if (lines) copies.push([new THREE.LineSegments(lines.geometry, this.ghostLines), lines.matrixWorld]);
      for (const [g, at] of copies) {
        g.matrixAutoUpdate = false;
        g.matrix.copy(at);
        g.matrixWorld.copy(at);
        g.renderOrder = 880;
        g.frustumCulled = false;
        this.extras.add(g);
        this.ghostMeshes.push(g);
      }
    }
    this.object.visible = true;
    this.view.invalidate();
  }

  clearGhosts() {
    for (const g of this.ghostMeshes) this.extras.remove(g);
    this.ghostMeshes = [];
  }

  /** A line along the axis being dragged, through where the drag began, with ticks every `step` near `value`. */
  showAxis(origin: THREE.Vector3, dir: THREE.Vector3, value: number, step: number, color: number) {
    this.axisDrag = { origin: origin.clone(), dir: dir.clone().normalize(), value, step, color };
    if (!this.axisLine) {
      const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false });
      this.axisLine = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
      this.axisLine.renderOrder = 890;
      this.axisLine.frustumCulled = false;
      this.extras.add(this.axisLine);
    }
    (this.axisLine.material as THREE.LineBasicMaterial).color.set(color);
    this.object.visible = true;
    this.moving = true;
    this.view.invalidate();
  }

  /** A mark across the axis shown (showAxis) at `value` along it, in `color`: a size not to go past. Null: none. */
  showLimit(value: number | null, color = 0xffb547) {
    if (value === null) {
      if (this.limit) {
        this.extras.remove(this.limit.line);
        this.limit.line.geometry.dispose();
        (this.limit.line.material as THREE.Material).dispose();
        this.limit = null;
        this.view.invalidate();
      }
      return;
    }
    if (!this.limit) {
      const line = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false }));
      line.renderOrder = 893;
      line.frustumCulled = false;
      this.extras.add(line);
      this.limit = { value, color, line };
    }
    this.limit.value = value;
    (this.limit.line.material as THREE.LineBasicMaterial).color.set(color);
    this.moving = true;
    this.view.invalidate();
  }

  /**
   * The arc a turn has swept so far, from `from` to `to` (radians from u towards v), with 15° ticks round the ring.
   */
  showArc(center: THREE.Vector3, axis: THREE.Vector3, u: THREE.Vector3, v: THREE.Vector3, from: number, to: number, color: number) {
    if (!this.arc) {
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.2, depthTest: false, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true }));
      const ticks = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }));
      mesh.renderOrder = 891;
      ticks.renderOrder = 892;
      mesh.frustumCulled = ticks.frustumCulled = false;
      this.extras.add(mesh, ticks);
      this.arc = { mesh, ticks, center, axis, u, v, from, to, color };
    }
    Object.assign(this.arc, { center: center.clone(), axis: axis.clone(), u: u.clone(), v: v.clone(), from, to, color });
    (this.arc.mesh.material as THREE.MeshBasicMaterial).color.set(color);
    (this.arc.ticks.material as THREE.LineBasicMaterial).color.set(color);
    this.object.visible = true;
    this.moving = true;
    this.view.invalidate();
  }

  /**
   * Dimension lines from where a spot is measured from to where it is (a hole slid on its face): a bar across at the
   * edge, ticks every `step` along it. None or null: they go.
   */
  showDims(ends: readonly (readonly [THREE.Vector3, THREE.Vector3])[] | null, step: number, color = 0xf2f2f2) {
    if (!ends?.length) {
      if (this.dims) {
        this.extras.remove(this.dims.line);
        this.dims.line.geometry.dispose();
        (this.dims.line.material as THREE.Material).dispose();
        this.dims = null;
        this.view.invalidate();
      }
      return;
    }
    if (!this.dims) {
      const line = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }));
      line.renderOrder = 894;
      line.frustumCulled = false;
      this.extras.add(line);
      this.dims = { line, ends: [], step };
    }
    this.dims.ends = ends.map(([a, b]) => [a.clone(), b.clone()]);
    this.dims.step = step;
    (this.dims.line.material as THREE.LineBasicMaterial).color.set(color);
    this.object.visible = true;
    this.moving = true;
    this.view.invalidate();
  }

  /** Red copies over the meshes that run into each other now (they follow the meshes as they move). */
  showClash(meshes: ReadonlySet<THREE.Mesh>, moved: ReadonlySet<THREE.Mesh> = meshes) {
    for (const [src, copy] of this.clashes)
      if (!meshes.has(src)) {
        this.extras.remove(copy);
        this.clashes.delete(src);
      }
    for (const m of meshes) {
      if (this.clashes.has(m)) continue;
      const c = new THREE.Mesh(m.geometry, moved.has(m) ? this.clashMat : this.clashOtherMat);
      c.matrixAutoUpdate = false;
      c.renderOrder = 885;
      c.frustumCulled = false;
      this.extras.add(c);
      this.clashes.set(m, c);
    }
    if (meshes.size) this.object.visible = true;
    this.moving = true;
    this.view.invalidate();
  }

  /** A short flash where a drag caught on something. */
  flash(at: THREE.Vector3) {
    const mesh = new THREE.Mesh(this.flashGeo, this.flashMat.clone());
    mesh.renderOrder = 910;
    mesh.frustumCulled = false;
    this.extras.add(mesh);
    this.flashes.push({ mesh, t0: performance.now(), at: at.clone() });
    this.object.visible = true;
    this.moving = true;
    this.view.invalidate();
  }

  /** The drag is over: its line, arc, copies and flashes go. */
  clearDrag() {
    this.clearGhosts();
    this.showClash(new Set());
    this.showLimit(null);
    this.showDims(null, 0);
    this.axisDrag = null;
    if (this.axisLine) {
      this.extras.remove(this.axisLine);
      this.axisLine.geometry.dispose();
      (this.axisLine.material as THREE.Material).dispose();
      this.axisLine = null;
    }
    if (this.arc) {
      this.extras.remove(this.arc.mesh, this.arc.ticks);
      this.arc.mesh.geometry.dispose();
      this.arc.ticks.geometry.dispose();
      (this.arc.mesh.material as THREE.Material).dispose();
      (this.arc.ticks.material as THREE.Material).dispose();
      this.arc = null;
    }
    for (const f of this.flashes) {
      this.extras.remove(f.mesh);
      (f.mesh.material as THREE.Material).dispose();
    }
    this.flashes = [];
    this.object.visible = this.items.size > 0 || this.leaving.length > 0;
    this.view.invalidate();
  }

  // ---------- each frame ----------

  tick(now: number, dt: number): boolean {
    if (!this.object.visible) return false;
    const cam = this.view.camera;
    this.eye.setFromMatrixPosition(cam.matrixWorld);
    const step = Math.min(1, (dt * 1000) / FADE_MS);
    let busy = false;
    const any = this.active ?? this.hovered;
    for (const it of this.items.values()) {
      const s = it.spec;
      if (s.place) {
        const p = s.place();
        it.group.visible = !!p;
        if (!p) continue;
        s.at.copy(p.at);
        if (p.dir) s.dir.copy(p.dir);
      }
      const k = this.pxAt(s.at);
      // place it, the size it is on screen
      it.group.position.copy(s.at);
      if (s.kind === "arrow" || s.kind === "size") it.group.quaternion.setFromUnitVectors(UP, s.dir);
      else if (s.kind === "ring") it.group.quaternion.setFromUnitVectors(OUT, s.dir);
      else if (s.kind === "plane" && s.u && s.v) {
        // the square sits on the sides of its plane that face the viewer
        const toEye = this.eye.clone().sub(s.at);
        it.u.copy(s.u).multiplyScalar(s.u.dot(toEye) < 0 ? -1 : 1);
        it.v.copy(s.v).multiplyScalar(s.v.dot(toEye) < 0 ? -1 : 1);
        const n = it.u.clone().cross(it.v);
        it.group.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(it.u, it.v, n));
      }
      // grown in, and lit for the pointer at once (its glow fades in), the rest dimmed
      const g0 = it.grow;
      it.grow = Math.min(1, it.grow + (dt * 1000) / GROW_MS);
      const ease = 1 - Math.pow(1 - it.grow, 3);
      it.group.scale.setScalar(k * (0.55 + 0.45 * ease));
      const lit = s.id === this.active || (!this.active && s.id === this.hovered) ? 1 : 0;
      const dim = any && s.id !== any ? 1 : 0;
      const l0 = it.lit;
      const d0 = it.dim;
      it.lit += Math.sign(lit - it.lit) * Math.min(Math.abs(lit - it.lit), step);
      it.dim += Math.sign(dim - it.dim) * Math.min(Math.abs(dim - it.dim), step);
      if (it.grow !== g0 || it.lit !== l0 || it.dim !== d0) busy = true;
      const sh = shapesOf(s.kind);
      it.core.geometry = lit ? sh.thick : sh.core;
      // while a drag holds one handle, the rest step right back
      const hide = this.active && s.id !== this.active ? 0.12 : 1;
      it.coreMat.uniforms.uAlpha.value = (s.off ? 0.35 : 1) * (1 - 0.5 * it.dim) * ease * hide;
      it.coreMat.uniforms.uLit.value = it.lit;
      it.coreMat.uniforms.uCenter.value.copy(s.at);
      it.coreMat.uniforms.uBack.value = s.kind === "ring" ? 0.32 : 1;
      it.haloMat.uniforms.uAlpha.value = (0.28 + 0.72 * it.lit) * (s.off ? 0 : 1) * (1 - 0.7 * it.dim) * ease * hide;
      // a glow too faint to show is not drawn (the handles a drag does not hold: a dozen draws a frame of the drag)
      it.halo.visible = it.haloMat.uniforms.uAlpha.value > HALO_SHOWS;
    }
    for (const [src, copy] of this.clashes) {
      src.updateWorldMatrix(true, false);
      copy.matrix.copy(src.matrixWorld);
      copy.matrixWorld.copy(src.matrixWorld);
    }
    // the clash pulses gently, a step every PULSE_STEP_MS (a frame between them shows nothing new: the picture is
    // not put together again for it)
    let pulsed = false;
    if (this.clashes.size && !(now - this.pulsedAt < PULSE_STEP_MS)) {
      this.pulsedAt = now;
      const pulse = Math.sin(now / 160);
      this.clashMat.uniforms.uAlpha.value = 0.42 + 0.2 * pulse;
      this.clashOtherMat.uniforms.uAlpha.value = 0.24 + 0.1 * pulse;
      pulsed = true;
    }
    this.drawAxis(cam);
    this.drawArc();
    this.drawDims(cam);
    for (const f of [...this.flashes]) {
      const k = (now - f.t0) / FLASH_MS;
      if (k >= 1) {
        this.extras.remove(f.mesh);
        (f.mesh.material as THREE.Material).dispose();
        this.flashes.splice(this.flashes.indexOf(f), 1);
        continue;
      }
      const px = this.pxAt(f.at);
      f.mesh.position.copy(f.at);
      f.mesh.quaternion.copy(cam.quaternion);
      f.mesh.scale.setScalar(px * (5 + 16 * Math.sqrt(k)));
      (f.mesh.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - k);
      busy = true;
    }
    // handles no longer asked for shrink away, faster as they go, and are dropped
    for (const l of [...this.leaving]) {
      const k = Math.max(0, (now - l.t0) / SHRINK_MS);
      if (k >= 1) {
        this.drop(l.it);
        this.leaving.splice(this.leaving.indexOf(l), 1);
        continue;
      }
      const f = 1 - k * k;
      l.it.group.scale.setScalar(this.pxAt(l.it.group.position) * (0.55 + 0.45 * l.from * f));
      l.it.coreMat.uniforms.uAlpha.value = l.core * f;
      l.it.haloMat.uniforms.uAlpha.value = l.halo * f;
      busy = true;
    }
    if (!this.items.size && !this.leaving.length && !this.extras.children.length) this.object.visible = false;
    this.placeAnchors();
    const was = this.moving;
    this.moving = busy;
    return busy || was || pulsed;
  }

  private drawAxis(cam: THREE.Camera) {
    const a = this.axisDrag;
    if (!a || !this.axisLine) return;
    const here = a.origin.clone().addScaledVector(a.dir, a.value);
    const k = this.pxAt(here);
    const look = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
    let across = a.dir.clone().cross(look);
    if (across.lengthSq() < 1e-8) across = basisOf(a.dir).u;
    across.normalize();
    const pts: number[] = [];
    const far = 2400 * k;
    const p0 = a.origin.clone().addScaledVector(a.dir, -far);
    const p1 = a.origin.clone().addScaledVector(a.dir, far);
    pts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
    const range = 160 * k;
    for (const t of ticksAlong(a.value - range, a.value + range, a.step, 64)) {
      const c = a.origin.clone().addScaledVector(a.dir, t.at);
      const h = (t.major ? 6 : 3) * k;
      pts.push(c.x - across.x * h, c.y - across.y * h, c.z - across.z * h, c.x + across.x * h, c.y + across.y * h, c.z + across.z * h);
    }
    // where the drag began, a longer mark
    const h = 9 * k;
    pts.push(a.origin.x - across.x * h, a.origin.y - across.y * h, a.origin.z - across.z * h, a.origin.x + across.x * h, a.origin.y + across.y * h, a.origin.z + across.z * h);
    putPoints(this.axisLine.geometry, pts);
    // the limit: a bar across the axis with short wings pointing back, like a stop
    const lim = this.limit;
    if (lim) {
      const c = a.origin.clone().addScaledVector(a.dir, lim.value);
      const kl = this.pxAt(c);
      const w = 11 * kl;
      const back = 5 * kl;
      const q: number[] = [];
      for (const s of [-1, 1]) {
        const e = c.clone().addScaledVector(across, s * w);
        q.push(c.x, c.y, c.z, e.x, e.y, e.z);
        const b = e.clone().addScaledVector(a.dir, -back);
        q.push(e.x, e.y, e.z, b.x, b.y, b.z);
      }
      putPoints(lim.line.geometry, q);
    }
  }

  private drawDims(cam: THREE.Camera) {
    const d = this.dims;
    if (!d) return;
    const look = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
    const pts: number[] = [];
    const bar = (c: THREE.Vector3, across: THREE.Vector3, h: number) => pts.push(c.x - across.x * h, c.y - across.y * h, c.z - across.z * h, c.x + across.x * h, c.y + across.y * h, c.z + across.z * h);
    for (const [a, b] of d.ends) {
      const len = a.distanceTo(b);
      if (len < 1e-6) continue;
      const dir = b.clone().sub(a).divideScalar(len);
      let across = dir.clone().cross(look);
      if (across.lengthSq() < 1e-8) across = basisOf(dir).u;
      across.normalize();
      pts.push(a.x, a.y, a.z, b.x, b.y, b.z);
      const k = this.pxAt(a);
      bar(a, across, 7 * k);
      // ticks every step from the edge, where they are far enough apart to read
      if (d.step > 0 && d.step / this.pxAt(b) >= 4)
        for (const t of ticksAlong(0, len, d.step, 80)) if (t.at > 1e-6 && t.at < len - 1e-6) bar(a.clone().addScaledVector(dir, t.at), across, (t.major ? 4 : 2.5) * this.pxAt(a.clone().addScaledVector(dir, t.at)));
    }
    putPoints(d.line.geometry, pts);
  }

  private drawArc() {
    const a = this.arc;
    if (!a) return;
    const k = this.pxAt(a.center);
    const R = LAYOUT.ringRadius * k;
    const n = Math.max(2, Math.min(128, Math.ceil((Math.abs(a.to - a.from) / (Math.PI * 2)) * 128)));
    const pos: number[] = [a.center.x, a.center.y, a.center.z];
    const p = new THREE.Vector3();
    for (let i = 0; i <= n; i++) {
      const t = a.from + ((a.to - a.from) * i) / n;
      p.copy(a.center).addScaledVector(a.u, R * Math.cos(t)).addScaledVector(a.v, R * Math.sin(t));
      pos.push(p.x, p.y, p.z);
    }
    const g = a.mesh.geometry;
    putPoints(g, pos);
    if (g.index?.count !== 3 * n) {
      const idx: number[] = [];
      for (let i = 1; i <= n; i++) idx.push(0, i, i + 1);
      g.setIndex(idx);
    }
    // ticks every 15°, longer every 45°, counted from where the turn began
    const tk: number[] = [];
    for (let i = 0; i < 24; i++) {
      const t = a.from + (i * Math.PI) / 12;
      const long = i % 3 === 0;
      const r0 = R + 2 * k;
      const r1 = R + (long ? 10 : 6) * k;
      const c = Math.cos(t);
      const s = Math.sin(t);
      const q0 = a.center.clone().addScaledVector(a.u, r0 * c).addScaledVector(a.v, r0 * s);
      const q1 = a.center.clone().addScaledVector(a.u, r1 * c).addScaledVector(a.v, r1 * s);
      tk.push(q0.x, q0.y, q0.z, q1.x, q1.y, q1.z);
    }
    putPoints(a.ticks.geometry, tk);
  }

  /** The tip of a handle, where its pill goes. */
  tipOf(id: string): THREE.Vector3 | null {
    const it = this.items.get(id);
    if (!it || !it.group.visible) return null;
    const s = it.spec;
    const k = this.pxAt(s.at);
    if (s.kind === "arrow") return s.at.clone().addScaledVector(s.dir, (LAYOUT.arrowTip + 16) * k);
    if (s.kind === "size") return s.at.clone().addScaledVector(s.dir, (LAYOUT.sizeLength + 16) * k);
    if (s.kind === "ring") {
      const { u } = basisOf(s.dir);
      return s.at.clone().addScaledVector(u, (LAYOUT.ringRadius + 18) * k);
    }
    return s.at.clone();
  }

  /**
   * Where its handles show, as a box in the viewport's own pixels: round each as far as it reaches on screen (a ring's
   * radius, an arrow's tip), so what floats on the view (the bar beside the selection) keeps clear. Null: none shows.
   */
  screenExtent(): { x0: number; y0: number; x1: number; y1: number } | null {
    if (!this.object.visible) return null;
    const { w, h } = cssSize(this.view.canvas);
    const p = new THREE.Vector3();
    let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
    for (const it of this.items.values()) {
      if (!it.group.visible) continue;
      p.copy(it.spec.at).project(this.view.camera);
      if (p.z <= -1 || p.z >= 1) continue;
      const x = (p.x * 0.5 + 0.5) * w;
      const y = (-p.y * 0.5 + 0.5) * h;
      const r = REACH_PX[it.spec.kind];
      box = box ? { x0: Math.min(box.x0, x - r), y0: Math.min(box.y0, y - r), x1: Math.max(box.x1, x + r), y1: Math.max(box.y1, y + r) } : { x0: x - r, y0: y - r, x1: x + r, y1: y + r };
    }
    return box;
  }

  /** Where the value of the drag going on is shown: by the tip of the handle held, in the viewport's own pixels. */
  liveAnchor(): { x: number; y: number } | null {
    const id = this.active;
    const p = id && this.tipOf(id);
    if (!p) return null;
    const c = cssSize(this.view.canvas);
    p.project(this.view.camera);
    if (p.z <= -1 || p.z >= 1) return null;
    return { x: (p.x * 0.5 + 0.5) * c.w, y: (-p.y * 0.5 + 0.5) * c.h };
  }

  private placeAnchors() {
    if (!this.onAnchors || !this.anchorsFor.size) return;
    const cam = this.view.camera;
    const { w, h } = cssSize(this.view.canvas);
    const out = new Map<string, Anchor>();
    const p = new THREE.Vector3();
    for (const [id, at] of this.anchorsFor) {
      const q = typeof at === "function" ? at() : at;
      if (!q) {
        out.set(id, { x: 0, y: 0, on: false });
        continue;
      }
      p.copy(q).project(cam);
      out.set(id, { x: (p.x * 0.5 + 0.5) * w, y: (-p.y * 0.5 + 0.5) * h, on: p.z > -1 && p.z < 1 });
    }
    // (where none moved from where it was put, the page's pills are left as they are: every frame of a drag, most
    // with nothing moved)
    const was = this.anchorsShown;
    if (was && was.size === out.size && [...out].every(([id, a]) => { const b = was.get(id); return !!b && b.on === a.on && Math.abs(b.x - a.x) < 0.05 && Math.abs(b.y - a.y) < 0.05; })) return;
    this.anchorsShown = out;
    this.onAnchors(out);
  }
  /** where the pills were put last (placeAnchors) */
  private anchorsShown: Map<string, Anchor> | null = null;

  /**
   * One of each thing the handles draw with, never drawn itself: the view has the card build their shaders while it
   * rests, so the handles show at once when a part is first picked (each shader built then held that picture up 30 to
   * 40 ms on dan's PC). Kept as long as the overlay, so the shaders built are kept too.
   */
  ahead(): THREE.Object3D {
    if (this.aheadGroup) return this.aheadGroup;
    const g = new THREE.Group();
    const tri = new THREE.BufferGeometry();
    tri.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    tri.setAttribute("normal", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    const fill = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.2, depthTest: false, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
    const line = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.9, depthTest: false, depthWrite: false });
    for (const m of [coreMaterial(0xffffff), haloMaterial(0xffffff), this.ghostMat, this.flashMat, fill]) g.add(new THREE.Mesh(tri, m));
    for (const m of [this.ghostLines, line]) g.add(new THREE.LineSegments(tri, m));
    g.updateMatrixWorld(true);
    this.aheadGroup = g;
    return g;
  }
  private aheadGroup: THREE.Group | null = null;

  dispose() {
    this.set([]);
    this.still();
    this.clearDrag();
    if (this.aheadGroup) {
      const mats = new Set<THREE.Material>();
      this.aheadGroup.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.Material | undefined;
        if (m) mats.add(m);
      });
      for (const m of mats) if (m !== this.ghostMat && m !== this.flashMat && m !== this.ghostLines) m.dispose();
      (this.aheadGroup.children[0] as THREE.Mesh).geometry.dispose();
      this.aheadGroup = null;
    }
    this.ghostMat.dispose();
    this.clashMat.dispose();
    this.clashOtherMat.dispose();
    this.ghostLines.dispose();
    this.flashGeo.dispose();
    this.flashMat.dispose();
  }
}

/**
 * The points as the geometry's positions, into the buffer it has while they are as many: a new buffer each frame of
 * a drag (the axis, its ticks and the turn's arc) was made, sent to the card and dropped.
 */
function putPoints(g: THREE.BufferGeometry, pts: number[]) {
  const a = g.getAttribute("position");
  if (a instanceof THREE.BufferAttribute && a.array.length === pts.length) {
    (a.array as Float32Array).set(pts);
    a.needsUpdate = true;
  } else g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  g.computeBoundingSphere();
}
