// Straight-line insertion, sampled in both directions so even a narrow peg
// can obstruct a wide moving plate. No claim of continuous solid clearance.
import { Box3, Matrix4, Vector3 } from "three";
import type { MeshData } from "../kernel/build";
import { xformMatrix } from "../kernel/recipe";
import { bvhOf, type MeshLookup } from "../core/holds";
import type { Model } from "../core/model";
import type { GuideStep } from "./buildGuide";

interface Solid {
  id: string;
  data: MeshData;
  box: Box3;
  world: Matrix4;
  local: Matrix4;
}
export interface Approach {
  travel: number;
  stop: number;
  blockers: string[];
  incomplete: boolean;
}
const boxes = new WeakMap<MeshData, Box3>();
const EPS = 0.05; // Exclude final seating contact.
function extent(b: Box3, d: Vector3, far: boolean) {
  return d.x * (d.x > 0 === far ? b.max.x : b.min.x) + d.y * (d.y > 0 === far ? b.max.y : b.min.y) + d.z * (d.z > 0 === far ? b.max.z : b.min.z);
}
function cast(a: Solid, b: Solid, d: Vector3, travel: number) {
  const bv = bvhOf(b.data),
    frame = b.local.clone().multiply(a.world);
  const out = d.clone().transformDirection(b.local),
    ray = out.clone().negate();
  const { positions, indices } = a.data;
  const total = Math.floor(indices.length / 3),
    samples = Math.min(384, total);
  const x = new Vector3(),
    y = new Vector3(),
    z = new Vector3(),
    start = new Vector3();
  let first = travel - EPS;
  for (let i = 0; i < samples; i++) {
    const t = 3 * Math.floor((i * total) / samples);
    x.fromArray(positions, indices[t] * 3);
    y.fromArray(positions, indices[t + 1] * 3);
    z.fromArray(positions, indices[t + 2] * 3);
    const centre = x
      .clone()
      .add(y)
      .add(z)
      .multiplyScalar(1 / 3);
    for (const point of total <= 96 ? [centre, x, y, z] : [centre]) {
      start.copy(point).lerp(centre, 0.08).applyMatrix4(frame).addScaledVector(out, travel);
      const hit = bv.raycast(start.x, start.y, start.z, ray.x, ray.y, ray.z, 0, first);
      if (hit) first = hit.t;
    }
  }
  return first < travel - EPS ? travel - first : 0;
}
export function approachFor(model: Model, steps: GuideStep[], index: number, mesh: MeshLookup): Approach | null {
  const step = steps[index],
    move = step?.move;
  if (step?.phase !== "Assemble" || !move || move.via === "base" || !(move.dist > 0)) return null;
  const d = new Vector3(...move.dir).normalize();
  if (!d.lengthSq()) return null;
  const installed = new Set(steps.slice(0, index).flatMap((s) => s.parts)),
    active = new Set(step.parts);
  const moving: Solid[] = [],
    fixed: Solid[] = [];
  let incomplete = false;
  for (const p of model.parts) {
    if (!installed.has(p.id) && !active.has(p.id)) continue;
    const data = mesh(p.hash);
    if (!data?.indices.length) {
      incomplete = true;
      continue;
    }
    let box = boxes.get(data);
    if (!box) {
      box = new Box3().setFromArray(data.positions);
      boxes.set(data, box);
    }
    const world = new Matrix4().fromArray(xformMatrix(p.xf));
    (active.has(p.id) ? moving : fixed).push({ id: p.id, data, world, local: world.clone().invert(), box: box.clone().applyMatrix4(world) });
  }
  let travel = move.dist,
    stop = 0;
  const pairs: [Solid, Solid][] = [];
  for (const a of moving)
    for (const b of fixed) {
      const reach = extent(b.box, d, true) - extent(a.box, d, false);
      if (reach <= EPS || !a.box.clone().translate(d.clone().multiplyScalar(reach)).union(a.box).intersectsBox(b.box)) continue;
      travel = Math.max(travel, reach + 2);
      if (pairs.length < 120 && Math.max(a.data.indices.length, b.data.indices.length) <= 750000) pairs.push([a, b]);
      else incomplete = true;
    }
  const blockers = new Set<string>();
  for (const [a, b] of pairs) {
    const hit = Math.max(cast(a, b, d, travel), cast(b, a, d.clone().negate(), travel));
    if (hit > 0) {
      stop = Math.max(stop, hit);
      blockers.add(b.id);
    }
  }
  return { travel, stop, blockers: [...blockers], incomplete: incomplete || moving.length !== active.size };
}
