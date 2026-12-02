// Where a hole sits on the face it is cut into, while its dot is dragged (ui/viewport/ToolLayer.tsx): measured in from
// the face's edges along two ways across it, the part's own directions as far as the face allows. Each distance steps
// from its edge (the nearer one), and catches on the face's middle and on what lines up with it seen along the face's
// normal: the rims of holes and bosses, its own part's and those of the parts round it, and those parts' middles; or
// is typed. Nothing here draws, so it is tested without a screen.

import * as THREE from "three";
import { snapValue, type Catch, type SnapMode } from "./handleMath";

/**
 * Something a spot may line up with, seen along the face's normal: a round edge's centre (world) and radius, with the
 * way its axis runs (one that runs across the face is left out), or a part's middle (radius 0, any way); and what it is
 * in words ("Base plate's Ø6 rim").
 */
export interface LineUp {
  c: THREE.Vector3;
  r: number;
  n?: THREE.Vector3;
  what: string;
}

/** The face a spot slides on, as the drag measures it. */
export interface SlideFace {
  /** where the spot was when the drag began (world), on the face's plane, and the way the face faces */
  origin: THREE.Vector3;
  normal: THREE.Vector3;
  /** the two ways across the face it is measured along (unit, world, square to each other), and the part's own axes
   * they come from ("X", "Y") */
  axes: [THREE.Vector3, THREE.Vector3];
  names: [string, string];
  /** where the face's edges are along each, from origin: [low side, high side] */
  edges: [[number, number], [number, number]];
  /** where something lines up along each, from origin: the face's middle and what is in line (see LineUp) */
  catches: [Catch[], Catch[]];
}

/** What a catch on the face's middle along one way says. */
const HALF_WAY = "half way across";
const AXIS_NAMES = ["X", "Y", "Z"];

/**
 * The face a spot at `at` slides on, from its outline (the sides of its triangles no other shares, as pairs of points,
 * world), the way it faces, the part's own X, Y and Z in the world (the face is measured along the two of them it
 * lies along most, made square to it), and what may line up with a spot on it. Null when the outline is empty.
 */
export function slideFace(outline: ArrayLike<number>, normal: THREE.Vector3, at: THREE.Vector3, partAxes: readonly THREE.Vector3[], lineUps: readonly LineUp[] = []): SlideFace | null {
  if (outline.length < 6) return null;
  const n = normal.clone().normalize();
  const order = partAxes.map((_, i) => i).sort((a, b) => Math.abs(partAxes[a].clone().normalize().dot(n)) - Math.abs(partAxes[b].clone().normalize().dot(n)));
  const along = order.map((i) => partAxes[i].clone().normalize());
  const u = along[0].clone().addScaledVector(n, -along[0].dot(n));
  if (u.lengthSq() < 1e-9) return null;
  u.normalize();
  const v = n.clone().cross(u).normalize();
  if (along[1] && v.dot(along[1]) < 0) v.negate();
  const lo = [Infinity, Infinity];
  const hi = [-Infinity, -Infinity];
  const q = new THREE.Vector3();
  for (let i = 0; i + 2 < outline.length; i += 3) {
    q.set(outline[i], outline[i + 1], outline[i + 2]).sub(at);
    const a = q.dot(u);
    const b = q.dot(v);
    lo[0] = Math.min(lo[0], a);
    hi[0] = Math.max(hi[0], a);
    lo[1] = Math.min(lo[1], b);
    hi[1] = Math.max(hi[1], b);
  }
  const axes: [THREE.Vector3, THREE.Vector3] = [u, v];
  const catches: [Catch[], Catch[]] = [[], []];
  for (const i of [0, 1] as const) {
    const mid = (lo[i] + hi[i]) / 2;
    const p = at.clone().addScaledVector(axes[i], mid);
    catches[i].push({ value: mid, what: HALF_WAY, at: [p.x, p.y, p.z] });
  }
  // in line: over the face (or just off it, by its radius and a millimetre), seen along the face's normal
  const kept: [number, number][] = [];
  for (const r of lineUps) {
    if (r.n && Math.abs(r.n.dot(n)) < 0.999) continue;
    const d = r.c.clone().sub(at);
    const a = d.dot(u);
    const b = d.dot(v);
    const margin = r.r + 1;
    if (a < lo[0] - margin || a > hi[0] + margin || b < lo[1] - margin || b > hi[1] + margin) continue;
    // one thing at a place, the first given (a hole right through has a rim at each end; a hole in a part's middle
    // is the hole)
    if (kept.some(([x, y]) => Math.abs(x - a) < 0.01 && Math.abs(y - b) < 0.01)) continue;
    kept.push([a, b]);
    const c: [number, number, number] = [r.c.x, r.c.y, r.c.z];
    catches[0].push({ value: a, what: `in line with ${r.what}`, at: c });
    catches[1].push({ value: b, what: `in line with ${r.what}`, at: c });
  }
  const names: [string, string] = [AXIS_NAMES[order[0]] ?? "", AXIS_NAMES[order[1]] ?? ""];
  return { origin: at.clone(), normal: n, axes, names, edges: [[lo[0], hi[0]], [lo[1], hi[1]]], catches };
}

/** Where a slid spot lands, how far in from an edge it is along each way, from which edge, and what it caught on. */
export interface Slid {
  at: THREE.Vector3;
  /** the part's own axes the two ways come from (SlideFace.names) */
  names: [string, string];
  /** the distance in from the edge measured from, along each way */
  ins: [number, number];
  /** where on that edge each is measured from (world): the far end of its dimension line */
  from: [THREE.Vector3, THREE.Vector3];
  caught: [Catch | null, Catch | null];
}

/**
 * Where a point `p` on the face's plane lands: along each way, its distance in from the nearer edge in whole `step`s
 * (tenths with Shift, as it is with Ctrl), or at a catch within `reach` of it, kept between the face's edges; or as
 * `typed` (that way's distance in, as it is).
 */
export function slideOn(f: SlideFace, p: THREE.Vector3, step: number, mode: SnapMode, reach: number, typed: readonly [number | null, number | null] = [null, null]): Slid {
  const d = p.clone().sub(f.origin);
  const pos = [0, 0];
  const ins: [number, number] = [0, 0];
  const edge = [0, 0];
  const caught: [Catch | null, Catch | null] = [null, null];
  for (const i of [0, 1] as const) {
    const [lo, hi] = f.edges[i];
    const a = d.dot(f.axes[i]);
    const fromLo = a - lo <= hi - a;
    const inOf = (x: number) => (fromLo ? x - lo : hi - x);
    let t: number;
    const want = typed[i];
    if (want !== null) t = want;
    else {
      const r = snapValue(
        inOf(a),
        step,
        mode,
        f.catches[i].map((c) => ({ ...c, value: inOf(c.value) })),
        reach,
      );
      t = Math.min(Math.max(r.value, 0), hi - lo);
      caught[i] = r.caught && (f.catches[i].find((c) => c.what === r.caught!.what && c.at === r.caught!.at) ?? r.caught);
    }
    ins[i] = t;
    edge[i] = fromLo ? lo : hi;
    pos[i] = fromLo ? lo + t : hi - t;
  }
  const at = f.origin.clone().addScaledVector(f.axes[0], pos[0]).addScaledVector(f.axes[1], pos[1]);
  const from: [THREE.Vector3, THREE.Vector3] = [
    f.origin.clone().addScaledVector(f.axes[0], edge[0]).addScaledVector(f.axes[1], pos[1]),
    f.origin.clone().addScaledVector(f.axes[0], pos[0]).addScaledVector(f.axes[1], edge[1]),
  ];
  return { at, names: f.names, ins, from, caught };
}

/**
 * What a hole's pill says of where it is: its distances in from the edges along the part's own axes, and what it lines
 * up with (both ways on one thing: in the face's middle, on a rim's axis, in line with a part's middle).
 */
export function slidWords(s: Slid): string {
  const fmt = (x: number) => String(Math.round(x * 100) / 100);
  const [a, b] = s.caught;
  let lined: string;
  if (a && b && a.what === b.what && (a.what === HALF_WAY || a.at === b.at))
    lined = a.what === HALF_WAY ? " · in the face's middle" : / rim$/.test(a.what) ? ` · ${a.what.replace(/^in line with /, "on the axis of ")}` : ` · ${a.what}`;
  else lined = [a, b].map((c) => (c ? ` · ${c.what}` : "")).join("");
  return `${s.names[0]} ${fmt(s.ins[0])} mm, ${s.names[1]} ${fmt(s.ins[1])} mm in from the edges${lined}`;
}
