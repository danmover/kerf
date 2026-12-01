// Pulling a sketch's closed regions out into a solid without leaving the sketch (ui/sketch/SketchOverlay.tsx does the
// pointer and keys): the arrow on the region, the 3D view's own size handle, and the solid it would make drawn
// see-through on the model. Seen straight on, the view first turns to an angle so the arrow and the solid show, and
// it slides when the arrow would be under a panel.

import * as THREE from "three";
import { SIZE_COLOR, axisParam, stepFor } from "../../app/handleMath";
import type { V2, V3 } from "../../kernel/recipe";
import type { Frame } from "../../sketch/types";
import { toWorld } from "../../sketch/planes";
import { Decor } from "../viewport/decor";
import { HandleOverlay } from "../viewport/handleOverlay";
import type { SceneController } from "../viewport/scene";

/** A closed region as the sketch fills it: its outline, its holes, and the curves along its outline. */
export interface Fill {
  outer: V2[];
  holes: V2[][];
  curves?: string[];
}

function inside(p: V2, poly: readonly V2[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

const area = (poly: readonly V2[]) => poly.reduce((s, p, i) => s + (p[0] * poly[(i + 1) % poly.length][1] - poly[(i + 1) % poly.length][0] * p[1]) / 2, 0);

/** The region a point is in: inside its outline and outside its holes; the smallest one when regions sit in holes. */
export function fillAt(fills: readonly Fill[], p: V2): number {
  let best = -1;
  let bestArea = Infinity;
  fills.forEach((f, i) => {
    if (!inside(p, f.outer) || f.holes.some((h) => inside(p, h))) return;
    const a = Math.abs(area(f.outer));
    if (a < bestArea) {
      best = i;
      bestArea = a;
    }
  });
  return best;
}

/** The region with this curve along its outline. */
export const fillOf = (fills: readonly Fill[], curve: string) => fills.findIndex((f) => f.curves?.includes(curve));

/** Every closed face of a profile: its regions, then the faces in their holes, which are named and picked alike. */
export const facesOf = (p: { fills: readonly Fill[]; holeFills?: readonly Fill[] }): Fill[] => [...p.fills, ...(p.holeFills ?? [])];

/**
 * Where a region's arrow stands: the middle of its area when that is inside it, else `fallback` (where it was
 * clicked).
 */
export function regionMiddle(f: Fill, fallback: V2): V2 {
  let A = 0;
  let cx = 0;
  let cy = 0;
  for (const loop of [f.outer, ...f.holes]) {
    const sign = loop === f.outer ? 1 : -1;
    const a0 = area(loop);
    const k = sign * Math.sign(a0 || 1);
    for (let i = 0; i < loop.length; i++) {
      const [x0, y0] = loop[i];
      const [x1, y1] = loop[(i + 1) % loop.length];
      const c = x0 * y1 - x1 * y0;
      A += (k * c) / 2;
      cx += (k * (x0 + x1) * c) / 6;
      cy += (k * (y0 + y1) * c) / 6;
    }
  }
  if (Math.abs(A) < 1e-12) return fallback;
  const m: V2 = [cx / A, cy / A];
  return fillAt([f], m) === 0 ? m : fallback;
}

/** A first depth for a region: about half its size, on a round number. */
export function firstDepth(f: Fill): number {
  const xs = f.outer.map((p) => p[0]);
  const ys = f.outer.map((p) => p[1]);
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const raw = Math.max(1, size * 0.4);
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
}

const vec = (p: readonly number[]) => new THREE.Vector3(p[0], p[1], p[2]);

/** The arrow and the see-through solid, as scene overlays. */
export class RegionPull {
  readonly handles: HandleOverlay;
  private ghost = new Decor("sketch region pull");

  constructor(private ctl: SceneController) {
    this.handles = new HandleOverlay({ camera: ctl.camera, canvas: ctl.renderer.domElement, invalidate: () => ctl.invalidate() });
    ctl.addOverlay(this.ghost);
    ctl.addOverlay(this.handles);
    this.handles.set([]);
  }

  /**
   * The regions pulled `h` along the sketch's normal (back from it when negative), the arrow at `at` on the plane.
   */
  show(f: Frame, fills: readonly Fill[], at: V2, h: number) {
    const n = vec(f.n);
    const base = vec(toWorld(f, at[0], at[1]));
    this.handles.set([{ id: "pull", kind: "size", at: base.clone().addScaledVector(n, h), dir: h < 0 ? n.clone().negate() : n, color: SIZE_COLOR }]);
    if (Math.abs(h) < 1e-6) return this.ghost.show(null);
    const geos = fills.map((fl) => {
      const shape = new THREE.Shape(fl.outer.map((p) => new THREE.Vector2(p[0], p[1])));
      for (const hole of fl.holes) shape.holes.push(new THREE.Path(hole.map((p) => new THREE.Vector2(p[0], p[1]))));
      return new THREE.ExtrudeGeometry(shape, { depth: Math.abs(h), bevelEnabled: false, curveSegments: 1 });
    });
    const geo = geos.length === 1 ? geos[0] : mergeAll(geos);
    // the sketch's own sides and normal, from its origin, starting on the plane or h back from it
    const m = new THREE.Matrix4().makeBasis(vec(f.u), vec(f.v), n).setPosition(vec(f.o).addScaledVector(n, Math.min(0, h)));
    this.ghost.show(geo, m, new THREE.EdgesGeometry(geo, 30));
  }

  clear() {
    this.handles.set([]);
    this.ghost.show(null);
  }

  /** Is the arrow under this pixel of the view? */
  hit(x: number, y: number): boolean {
    const { o, d } = this.ctl.rayAt(x, y);
    return !!this.handles.hitHandle(new THREE.Ray(vec(o), vec(d)));
  }

  /** How far along the sketch's normal from `from` the pointer's ray passes closest (for a drag). */
  along(x: number, y: number, from: V3, n: V3): number | null {
    const { o, d } = this.ctl.rayAt(x, y);
    return axisParam(new THREE.Ray(vec(o), vec(d)), vec(from), vec(n));
  }

  /** The step a drag snaps to here, for the zoom. */
  step(at: V3): number {
    return stepFor(this.handles.pxAt(vec(at)));
  }

  /** The handle drawn as held (or not). */
  hold(on: boolean) {
    this.handles.setActive(on ? "pull" : null);
  }

  dispose() {
    this.ctl.removeOverlay(this.ghost);
    this.ctl.removeOverlay(this.handles);
    this.ghost.dispose();
    this.handles.dispose();
  }
}

function mergeAll(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  // ExtrudeGeometry is not indexed: join the positions (and normals) end to end
  const pos: number[] = [];
  const nor: number[] = [];
  for (const g of geos) {
    pos.push(...(g.getAttribute("position").array as Float32Array));
    nor.push(...(g.getAttribute("normal").array as Float32Array));
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  return out;
}

/**
 * The view's free space, in its pixels: below the bar and the sketch header, above the hint, left of the side panel.
 */
export interface Room {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Turn or slide the view so a region about to be pulled shows, its arrow clear of the panels. Seen straight on
 * (within 25°), it turns to look at the sketch at an angle, from above and to the side, the same distance away. And
 * when the arrow (`depth` out of `at`) would sit under a panel or off the view, it slides till the arrow is in the
 * middle of the free space. What it did, or null when the view was fine as it was.
 */
export function frameToPull(ctl: SceneController, f: Frame, at: V3, depth: number, room: Room): "turned" | "moved" | null {
  const cam = ctl.camera as THREE.PerspectiveCamera;
  const st = ctl.cameraState();
  const target = vec(st.target);
  let dir = vec(st.pos).sub(target);
  const dist = dir.length();
  dir.normalize();
  const n = vec(f.n);
  const facing = dir.dot(n);
  const turn = Math.abs(facing) >= Math.cos((25 * Math.PI) / 180);
  if (turn) {
    // up in the world, as it lies in the sketch's plane: the view rises that way (or comes round from the front)
    const up = new THREE.Vector3(0, 0, 1);
    const w = up.clone().addScaledVector(n, -up.dot(n));
    if (w.length() < 0.2) w.copy(vec(f.v)).negate();
    w.normalize();
    const side = new THREE.Vector3().crossVectors(w, n).normalize();
    const t = (35 * Math.PI) / 180;
    dir = n
      .clone()
      .multiplyScalar(Math.sign(facing) * Math.cos(t))
      .addScaledVector(w, 0.8 * Math.sin(t))
      .addScaledVector(side, 0.6 * Math.sin(t))
      .normalize();
    target.copy(vec(at));
  }
  // the view as it will be, to see where the arrow lands in it
  const c = cam.clone();
  c.position.copy(target).addScaledVector(dir, dist);
  c.lookAt(target);
  c.updateMatrixWorld();
  const W = ctl.renderer.domElement.clientWidth;
  const H = ctl.renderer.domElement.clientHeight;
  const px = (p: THREE.Vector3) => {
    const q = p.clone().project(c);
    return new THREE.Vector2(((q.x + 1) / 2) * W, ((1 - q.y) / 2) * H);
  };
  const base = vec(at);
  const tip = base.clone().addScaledVector(n, depth);
  const b = px(base);
  const e = px(tip);
  const way = e.clone().sub(b);
  // the arrow is drawn on past the tip, the same length on screen however far away
  const head = e.clone().add(way.lengthSq() > 1 ? way.normalize().multiplyScalar(62) : new THREE.Vector2(0, -62));
  const r = room.y1 - room.y0 > 120 && room.x1 - room.x0 > 160 ? room : { x0: 0, y0: 0, x1: W, y1: H };
  const fits = (p: THREE.Vector2) => p.x > r.x0 + 12 && p.x < r.x1 - 12 && p.y > r.y0 + 12 && p.y < r.y1 - 12;
  const clear = [b, e, head].every(fits);
  if (!turn && clear) return null;
  if (!clear || turn) {
    // the arrow's middle on screen to the middle of the free space: the point of the solid that shows there now, at
    // the depth of its middle, slides to it
    const mid = base.clone().addScaledVector(n, depth / 2);
    const want = px(mid).add(new THREE.Vector2((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2).sub(b.clone().add(head).multiplyScalar(0.5)));
    const ray = new THREE.Vector3((want.x / W) * 2 - 1, 1 - (want.y / H) * 2, 0.5).unproject(c).sub(c.position).normalize();
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(dir, mid);
    const q = new THREE.Ray(c.position.clone(), ray).intersectPlane(plane, new THREE.Vector3());
    if (q) target.add(mid.clone().sub(q));
  }
  const fov = (cam.fov * Math.PI) / 180;
  const radius = (dist / 1.1) * Math.sin(Math.min(fov, fov * cam.aspect) / 2);
  ctl.viewPlane([dir.x, dir.y, dir.z], [f.v[0], f.v[1], f.v[2]], [target.x, target.y, target.z], radius);
  return turn ? "turned" : "moved";
}
