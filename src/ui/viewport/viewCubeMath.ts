// The view cube's geometry: the way each face, edge and corner looks from, how the cube turns with the camera, and
// which face is square on (for the arrows that step to the next face). Z is up; the front looks from -Y.

import * as THREE from "three";
import type { ViewPreset } from "../../app/view";

export type V3 = [number, number, number];
export type FaceName = Exclude<ViewPreset, "iso">;

export interface CubeFace {
  name: FaceName;
  label: string;
  /** the axis it faces, as the design language writes it */
  axis: string;
  /** outward normal, and the face's own right and down directions as it is read, in the model's axes */
  n: V3;
  u: V3;
  v: V3;
}

export const CUBE_FACES: CubeFace[] = [
  { name: "front", label: "FRONT", axis: "−Y", n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, -1] },
  { name: "right", label: "RIGHT", axis: "+X", n: [1, 0, 0], u: [0, 1, 0], v: [0, 0, -1] },
  { name: "back", label: "BACK", axis: "+Y", n: [0, 1, 0], u: [-1, 0, 0], v: [0, 0, -1] },
  { name: "left", label: "LEFT", axis: "−X", n: [-1, 0, 0], u: [0, -1, 0], v: [0, 0, -1] },
  { name: "top", label: "TOP", axis: "+Z", n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] },
  { name: "bottom", label: "BOTTOM", axis: "−Z", n: [0, 0, -1], u: [1, 0, 0], v: [0, 1, 0] },
];

/** The direction looked from at cell (i, j) of a face: i across (-1 left, 0 middle, 1 right), j down (-1 top, 1 bottom). */
export function cellDir(f: CubeFace, i: number, j: number): V3 {
  return [0, 1, 2].map((k) => f.n[k] + i * f.u[k] + j * f.v[k]) as V3;
}

/** The key every cell looking from the same direction shares: an edge's two strips, a corner's three squares. */
export const dirKey = (d: V3) => d.join(",");

/** The face looking from straight along an axis, else null (an edge or a corner). */
export function faceFor(d: V3): FaceName | null {
  const nz = d.filter((x) => x !== 0).length;
  if (nz !== 1) return null;
  return CUBE_FACES.find((f) => f.n.every((x, k) => Math.sign(x) === Math.sign(d[k])))!.name;
}

/** How a direction is said: "front", "top front right". */
export function dirName(d: V3): string {
  const words: string[] = [];
  if (d[2]) words.push(d[2] > 0 ? "top" : "bottom");
  if (d[1]) words.push(d[1] > 0 ? "back" : "front");
  if (d[0]) words.push(d[0] > 0 ? "right" : "left");
  return words.join(" ");
}

/** A face as it lands on the screen: the 2D transform (a, b, c, d, e, f, as a canvas takes it) from the face's own
 * coordinates (across and down from its centre, half a side each way) to the screen about the cube's centre, y down,
 * and how squarely it faces the screen (it shows above 0). */
export interface FaceOnScreen {
  face: CubeFace;
  m: [number, number, number, number, number, number];
  facing: number;
}

const toView = new THREE.Quaternion();
const w = new THREE.Vector3();

/** Where each face lands for a camera orientation, the cube drawn flat (no perspective) with half a side `half`. */
export function facesOnScreen(q: THREE.Quaternion, half: number): FaceOnScreen[] {
  toView.copy(q).invert();
  return CUBE_FACES.map((face) => {
    const u = w.set(...face.u).applyQuaternion(toView);
    const [a, b] = [u.x, -u.y];
    const v = w.set(...face.v).applyQuaternion(toView);
    const [c, d] = [v.x, -v.y];
    const n = w.set(...face.n).applyQuaternion(toView);
    return { face, m: [a, b, c, d, half * n.x, -half * n.y], facing: n.z };
  });
}

/** A point of the model about the cube's centre as the camera sees it: right, down the screen, and towards the viewer. */
export function onScreen(p: V3, q: THREE.Quaternion): V3 {
  const v = w.set(...p).applyQuaternion(toView.copy(q).invert());
  return [v.x, -v.y, v.z];
}

/** The cell of the face showing under a point (about the cube's centre, y down): across and down as cellDir() takes
 * them, the strips round the edge `rim` wide. Null off the cube. */
export function cellAt(faces: FaceOnScreen[], x: number, y: number, half: number, rim: number): { face: CubeFace; i: number; j: number } | null {
  for (const { face, m, facing } of faces) {
    if (facing <= 0.01) continue;
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-6) continue;
    const s = (d * (x - e) - c * (y - f)) / det,
      t = (a * (y - f) - b * (x - e)) / det;
    if (Math.abs(s) > half || Math.abs(t) > half) continue;
    const k = (r: number) => (r < rim - half ? -1 : r > half - rim ? 1 : 0);
    return { face, i: k(s), j: k(t) };
  }
  return null;
}

/** Whether the cube hides a point of the model (about its centre), looked at from `toViewer`: what lies between it and
 * the viewer. */
export function behindCube(p: V3, toViewer: THREE.Vector3, half: number): boolean {
  let near = 0,
    far = Infinity;
  for (let k = 0; k < 3; k++) {
    const o = p[k],
      dk = toViewer.getComponent(k);
    if (Math.abs(dk) < 1e-9) {
      if (o < -half || o > half) return false;
      continue;
    }
    const t1 = (-half - o) / dk,
      t2 = (half - o) / dk;
    near = Math.max(near, Math.min(t1, t2));
    far = Math.min(far, Math.max(t1, t2));
    if (near > far) return false;
  }
  return true;
}

function snap(v: THREE.Vector3): V3 {
  const a = [Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)];
  const k = a[0] >= a[1] && a[0] >= a[2] ? 0 : a[1] >= a[2] ? 1 : 2;
  const out: V3 = [0, 0, 0];
  out[k] = Math.sign(v.getComponent(k)) || 1;
  return out;
}

export interface SquareOn {
  face: FaceName;
  /** the faces the arrows beside the cube step to: the one now to the right comes round to the front, and so on */
  right: FaceName;
  left: FaceName;
  up: FaceName;
  down: FaceName;
}

/** When the camera looks square at a face (within about 2 degrees): that face and the faces to either side of it on screen. */
export function squareOn(q: THREE.Quaternion): SquareOn | null {
  const back = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  if (Math.max(Math.abs(back.x), Math.abs(back.y), Math.abs(back.z)) < 0.9995) return null;
  const right = snap(new THREE.Vector3(1, 0, 0).applyQuaternion(q));
  const up = snap(new THREE.Vector3(0, 1, 0).applyQuaternion(q));
  const neg = (d: V3): V3 => [-d[0], -d[1], -d[2]];
  return { face: faceFor(snap(back))!, right: faceFor(right)!, left: faceFor(neg(right))!, up: faceFor(up)!, down: faceFor(neg(up))! };
}
