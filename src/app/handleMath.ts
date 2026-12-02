// The arithmetic of the handles in the 3D view (ui/viewport/handleOverlay.ts): which handle a ray from the pointer is
// over, where along an axis, on a plane or round a ring the pointer is, the steps a drag snaps to, and values typed
// while dragging. Nothing here draws, so it is tested without a screen.

import * as THREE from "three";
import type { QuickCommand, Vec3 } from "../core/quickCommands";

export { DRAG_STEPS, TURN_STEPS } from "./dragSteps";

/** Arrows slide along an axis, squares slide on a plane, rings turn about an axis, the ball moves the pivot. */
export type HandleKind = "arrow" | "plane" | "ring" | "ball" | "size";

/** Where a handle sits, in pixels on screen from the gizmo's centre (arrows, squares, rings) or its foot (sizes). */
export const LAYOUT = {
  /** an arrow's shaft starts this far out, its head ends at `arrowTip` */
  arrowFrom: 20,
  arrowTip: 92,
  headLength: 15,
  headRadius: 5.5,
  shaftRadius: 1.4,
  /** a plane's square, from its inner corner to its outer one along both of its sides */
  planeFrom: 26,
  planeTo: 46,
  ringRadius: 70,
  ringTube: 1.5,
  ballRadius: 6,
  /** a size arrow's length, foot to tip */
  sizeLength: 46,
  /** how near the pointer has to be to a handle, pixels */
  reach: 7,
} as const;

/** Axis colours, as the rest of Kerf draws X, Y and Z. */
export const AXIS_COLOR = [0xf0555b, 0x3fc27c, 0x5a7dff] as const;
export const SIZE_COLOR = 0x37c6e0;
export const PIVOT_COLOR = 0xf2f2f2;

/** Millimetres per pixel at a point, for a perspective camera and a canvas `height` pixels tall. */
export function mmPerPx(camera: THREE.Camera, height: number, at: THREE.Vector3): number {
  const cam = camera as THREE.PerspectiveCamera;
  if (cam.isPerspectiveCamera) {
    const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const look = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
    // the distance along the view, so a handle at the side of the screen keeps the size it has in the middle
    const depth = Math.max(cam.near, at.clone().sub(eye).dot(look));
    return Math.max(1e-6, (depth * 2 * Math.tan(((cam.fov / cam.zoom) * Math.PI) / 360)) / Math.max(1, height));
  }
  const o = camera as THREE.OrthographicCamera;
  return Math.max(1e-6, (o.top - o.bottom) / o.zoom / Math.max(1, height));
}

/** How close a ray comes to a segment: the distance, where along the segment (0 to 1) and along the ray. */
export function raySegment(ray: THREE.Ray, a: THREE.Vector3, b: THREE.Vector3) {
  const onRay = new THREE.Vector3();
  const onSeg = new THREE.Vector3();
  const d2 = ray.distanceSqToSegment(a, b, onRay, onSeg);
  const ab = b.clone().sub(a);
  const t = ab.lengthSq() > 0 ? THREE.MathUtils.clamp(onSeg.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1) : 0;
  return { dist: Math.sqrt(d2), t, along: onRay.distanceTo(ray.origin), point: onSeg };
}

/** Two directions across `n`, square to it and to each other, so a ring or a square can be laid out round it. */
export function basisOf(n: THREE.Vector3): { u: THREE.Vector3; v: THREE.Vector3 } {
  const a = Math.abs(n.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const u = a.clone().cross(n).normalize();
  const v = n.clone().cross(u).normalize();
  return { u, v };
}

/**
 * How close a ray comes to a ring (centre, axis, radius), tested at `n` points round it: the distance, the angle
 * there (from `u` towards `v`), the point, and whether it is on the near side of the centre as seen from `eye`.
 */
export function rayRing(ray: THREE.Ray, center: THREE.Vector3, axis: THREE.Vector3, radius: number, eye: THREE.Vector3, n = 96) {
  const { u, v } = basisOf(axis);
  const p = new THREE.Vector3();
  const toEye = eye.clone().sub(center);
  let best = { dist: Infinity, angle: 0, point: new THREE.Vector3(), front: true };
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    p.copy(center).addScaledVector(u, radius * Math.cos(a)).addScaledVector(v, radius * Math.sin(a));
    const front = p.clone().sub(center).dot(toEye) >= -1e-9;
    // the far half counts for a little less, so where the two halves cross on screen the near one is taken
    const d = Math.sqrt(ray.distanceSqToPoint(p)) * (front ? 1 : 1.25);
    if (d < best.dist) best = { dist: d, angle: a, point: p.clone(), front };
  }
  if (!best.front) best.dist /= 1.25;
  return best;
}

/**
 * The point of a line (through O along unit D) nearest a ray, as how far along the line it is; null when the two run
 * together.
 */
export function axisParam(ray: THREE.Ray, O: THREE.Vector3, D: THREE.Vector3): number | null {
  const rd = ray.direction;
  const w0 = O.clone().sub(ray.origin);
  const b = D.dot(rd);
  const den = 1 - b * b;
  if (den < 1e-4) return null;
  return (b * rd.dot(w0) - D.dot(w0)) / den;
}

/** Where a ray meets a plane through O square to unit n; null when it runs along it or away from it. */
export function planePoint(ray: THREE.Ray, O: THREE.Vector3, n: THREE.Vector3): THREE.Vector3 | null {
  const den = n.dot(ray.direction);
  if (Math.abs(den) < 1e-6) return null;
  const t = O.clone().sub(ray.origin).dot(n) / den;
  return t < 0 ? null : ray.origin.clone().addScaledVector(ray.direction, t);
}

/**
 * The angle (radians, from u towards v) of where a ray meets the plane of a ring; null when the ring is seen edge on.
 */
export function ringAngle(ray: THREE.Ray, center: THREE.Vector3, axis: THREE.Vector3, u: THREE.Vector3, v: THREE.Vector3): number | null {
  // seen nearly edge on, the angle would jump about with each pixel the pointer moves
  if (Math.abs(axis.dot(ray.direction)) < 0.12) return null;
  const p = planePoint(ray, center, axis);
  if (!p) return null;
  const d = p.sub(center);
  if (d.lengthSq() < 1e-12) return null;
  return Math.atan2(d.dot(v), d.dot(u));
}

/** An angle brought within half a turn either way, so a drag that passes the start goes on smoothly. */
export function wrapAngle(a: number): number {
  let x = a % (Math.PI * 2);
  if (x > Math.PI) x -= Math.PI * 2;
  if (x < -Math.PI) x += Math.PI * 2;
  return x;
}

/** How a drag snaps: to the steps that suit the zoom, to tenths of them (Shift), or not at all (Ctrl). */
export type SnapMode = "step" | "fine" | "free";
export const snapModeOf = (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): SnapMode => (e.ctrlKey || e.metaKey ? "free" : e.shiftKey ? "fine" : "step");

/** A value something else in the design lines up at, along the way a handle moves, with what it is. */
export interface Catch {
  value: number;
  /** in words, for the pill: "top of the base plate" */
  what: string;
  /** where it is in the world, for the flash */
  at?: [number, number, number];
}

/** The value a drag gives: a catch within `reach` of it first, else the step it is nearest, counted from `origin`. */
export function snapValue(raw: number, step: number, mode: SnapMode, catches: readonly Catch[] = [], reach = 0, origin = 0): { value: number; caught: Catch | null } {
  if (mode === "free") return { value: Math.round(raw * 1000) / 1000, caught: null };
  if (mode === "step" && reach > 0) {
    let best: Catch | null = null;
    for (const c of catches) if (Math.abs(c.value - raw) <= reach && (!best || Math.abs(c.value - raw) < Math.abs(best.value - raw))) best = c;
    if (best) return { value: Math.round(best.value * 1e6) / 1e6, caught: best };
  }
  const s = mode === "fine" ? step / 10 : step;
  // (rounded again, so 0.1 steps give 0.3 and not 0.30000000000000004)
  return { value: Math.round((origin + Math.round((raw - origin) / s) * s) * 1e6) / 1e6, caught: null };
}

/** A turn snaps to its steps (15° unless set otherwise), 1° with Shift (a tenth with steps of 1°), a tenth of a degree with Ctrl. */
export function snapAngle(deg: number, mode: SnapMode, step = 15): number {
  const s = mode === "free" ? 0.1 : mode === "fine" ? (step > 1 ? 1 : 0.1) : step;
  return Math.round(Math.round(deg / s) * s * 1000) / 1000;
}

/** A drag's step: the one set (mm), or where none is (0), the one that suits the zoom (stepFor). */
export function dragStepFor(mmPerPixel: number, set: number): number {
  return set > 0 ? set : stepFor(mmPerPixel);
}

/** The step after `now` in `steps`, coarser (1) or finer (-1); the end one where there is none further. */
export function nextStep(steps: readonly number[], now: number, dir: 1 | -1): number {
  if (dir > 0) return steps.find((s) => s > now + 1e-9) ?? steps[steps.length - 1];
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i] < now - 1e-9) return steps[i];
  return steps[0];
}

/** The key that makes a drag's steps finer ([, -1) or coarser (], 1), or null. */
export const stepKey = (key: string): 1 | -1 | null => (key === "]" ? 1 : key === "[" ? -1 : null);

/** A step for dragging that suits the zoom: about 8 pixels of it on screen, at least a tenth of a millimetre. */
export function stepFor(mmPerPixel: number): number {
  const raw = (mmPerPixel * 8) / 2;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return Math.max(0.1, (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e);
}

/** Tick marks along an axis from lo to hi, every `step` (every fifth one long), at most `max` of them. */
export function ticksAlong(lo: number, hi: number, step: number, max = 60): { at: number; major: boolean }[] {
  if (!(step > 0) || !(hi > lo)) return [];
  let s = step;
  while ((hi - lo) / s > max) s *= 5;
  const out: { at: number; major: boolean }[] = [];
  for (let i = Math.ceil(lo / s); i * s <= hi + 1e-9; i++) out.push({ at: Math.round(i * s * 1e6) / 1e6, major: i % 5 === 0 });
  return out;
}

/**
 * A value typed while dragging, or into a field: a number or sums of them (12.5, -3, 40/2 + 3, 2*(5+1)), with named
 * values (w/2 + 3) when `names` are given. Null when it isn't one.
 */
export function evalTyped(text: string, names: Record<string, number> = {}): number | null {
  const s = text.replace(/\s*mm\s*$/i, "").replace(/°\s*$/, "").trim();
  if (!s) return null;
  let i = 0;
  const peek = () => s[i];
  const skip = () => {
    while (s[i] === " ") i++;
  };
  const num = (): number | null => {
    skip();
    const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(s.slice(i));
    if (m) {
      i += m[0].length;
      return Number(m[0]);
    }
    const id = /^[A-Za-z_]\w*/.exec(s.slice(i));
    if (id && Object.prototype.hasOwnProperty.call(names, id[0])) {
      i += id[0].length;
      return names[id[0]];
    }
    if (peek() === "(") {
      i++;
      const v = sum();
      skip();
      if (v === null || peek() !== ")") return null;
      i++;
      return v;
    }
    return null;
  };
  const unary = (): number | null => {
    skip();
    if (peek() === "-" || peek() === "+") {
      const neg = s[i++] === "-";
      const v = unary();
      return v === null ? null : neg ? -v : v;
    }
    return num();
  };
  const product = (): number | null => {
    let v = unary();
    for (;;) {
      if (v === null) return null;
      skip();
      const op = peek();
      if (op !== "*" && op !== "/" && op !== "×") return v;
      i++;
      const w = unary();
      if (w === null) return null;
      v = op === "/" ? v / w : v * w;
    }
  };
  function sum(): number | null {
    let v = product();
    for (;;) {
      if (v === null) return null;
      skip();
      const op = peek();
      if (op !== "+" && op !== "-") return v;
      i++;
      const w = product();
      if (w === null) return null;
      v = op === "-" ? v - w : v + w;
    }
  }
  const v = sum();
  skip();
  return v !== null && i === s.length && Number.isFinite(v) ? v : null;
}

/**
 * The keys a drag listens for while it is held: digits and the rest of a sum build up a typed value, Backspace takes
 * one back, Tab goes on to the next axis. Returns the new typed text, or null when the key is not one of these.
 */
export function typedKey(typed: string, key: string): string | null {
  if (key === "Backspace") return typed.slice(0, -1);
  if (key.length === 1 && /[0-9.+\-*/()×]/.test(key)) return typed + key;
  return null;
}

const round = (v: THREE.Vector3, k: number): Vec3 => [Math.round(v.x * k) / k, Math.round(v.y * k) / k, Math.round(v.z * k) / k];

/**
 * Turns one after the other (each `deg` degrees about unit `W`, through P) as one turn for the quick commands: about
 * X, Y or Z when that is what they come to, else about the way they come to. Null when they come to no turn.
 */
export function turnCommand(turns: readonly { W: THREE.Vector3; deg: number }[], P: THREE.Vector3): QuickCommand | null {
  const q = new THREE.Quaternion();
  for (const t of turns) if (Math.abs(t.deg) > 1e-9) q.premultiply(new THREE.Quaternion().setFromAxisAngle(t.W.clone().normalize(), THREE.MathUtils.degToRad(t.deg)));
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const half = Math.acos(Math.min(1, q.w));
  const deg = Math.round(THREE.MathUtils.radToDeg(2 * half) * 1000) / 1000;
  if (deg < 1e-6) return null;
  const s = Math.sin(half);
  const W = new THREE.Vector3(q.x / s, q.y / s, q.z / s).normalize();
  const pivot = round(P, 1000);
  for (let i = 0; i < 3; i++)
    if (Math.abs(W.getComponent(i)) > 1 - 1e-9) return { k: "rotate", angle: W.getComponent(i) > 0 ? deg : -deg, axis: i as 0 | 1 | 2, pivot };
  return { k: "rotate", angle: deg, axis: 2, dir: round(W, 1e6), pivot };
}
