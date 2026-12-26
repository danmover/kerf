// A part on one screw turns about it. What one screw alone joins is turned a few degrees each way about that screw, to
// see whether a peg, a wall or a step stops it.

import type { CheckItem } from "../core/checks";
import { isFastener, type Holds, type Stack } from "../core/holds";
import type { EvalPart } from "../core/model";
import type { V3 } from "../kernel/recipe";
import { fmtNum } from "../lang/values";
import type { Bodies } from "./bodies";
import { facing, inside, type Solid } from "./travel";

/** How far it is turned, and how deep a corner must dig in to stop it. */
const TURN = (6 * Math.PI) / 180;
const BITES = 0.25;

const WAYS: V3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export interface OnOneScrew {
  stack: Stack;
  /** the lighter side: what turns */
  parts: EvalPart[];
}

/** The pieces of a design that one screw, and nothing else, joins to the rest. */
export function onOneScrew(bodies: Bodies, holds: Holds, grams: (p: EvalPart) => number): OnOneScrew[] {
  const out: OnOneScrew[] = [];
  for (const body of bodies.list) {
    const mine = new Set(body.parts);
    const stacks = holds.stacks.filter((s) => s.tight && !s.set && mine.has(s.screw));
    if (!stacks.length) continue;
    const next = new Map<EvalPart, EvalPart[]>(body.parts.map((p) => [p, []]));
    for (const [a, b] of bodies.links) if (mine.has(a) && mine.has(b)) next.get(a)!.push(b), next.get(b)!.push(a);
    for (const stack of stacks) {
      const own = new Set<EvalPart>([stack.screw, ...stack.clamped.filter((p) => isFastener(p))]);
      const held = stack.clamped.filter((p) => !own.has(p) && mine.has(p));
      if (stack.pocket && !held.includes(stack.pocket)) held.push(stack.pocket);
      const sides: EvalPart[][] = [];
      const seen = new Set<EvalPart>(own);
      for (const p of held) {
        if (seen.has(p)) continue;
        const side: EvalPart[] = [p];
        seen.add(p);
        for (let i = 0; i < side.length; i++)
          for (const q of next.get(side[i])!)
            if (!seen.has(q)) {
              seen.add(q);
              side.push(q);
            }
        sides.push(side);
      }
      if (sides.length < 2) continue;
      const weight = (s: EvalPart[]) => s.reduce((n, p) => n + grams(p), 0);
      sides.sort((a, b) => weight(a) - weight(b));
      for (const parts of sides.slice(0, -1)) out.push({ stack, parts });
    }
  }
  return out;
}

/** Whether a piece can turn about its screw, one way at least. */
export function turnsOn(one: OnOneScrew, solids: Map<string, Solid>): boolean {
  const mine = new Set(one.parts.map((p) => p.id));
  const own = new Set([one.stack.screw, ...one.stack.clamped].filter(isFastener).map((p) => p.id));
  const { seat: o, axis: k } = one.stack;
  const turned = (p: V3, a: number): V3 => {
    const v: V3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    const c = Math.cos(a);
    const s = Math.sin(a);
    const d = (k[0] * v[0] + k[1] * v[1] + k[2] * v[2]) * (1 - c);
    return [o[0] + v[0] * c + (k[1] * v[2] - k[2] * v[1]) * s + k[0] * d, o[1] + v[1] * c + (k[2] * v[0] - k[0] * v[2]) * s + k[1] * d, o[2] + v[2] * c + (k[0] * v[1] - k[1] * v[0]) * s + k[2] * d];
  };
  const body = [...mine].flatMap((id) => solids.get(id) ?? []);
  const rest = [...solids].filter(([id]) => !mine.has(id) && !own.has(id)).map(([, s]) => s);
  const reach = 12;
  const near = rest.filter((r) => body.some((b) => [0, 1, 2].every((i) => r.box[0][i] < b.box[1][i] + reach && r.box[1][i] > b.box[0][i] - reach)));
  const points = (list: Solid[]) => list.map((s) => WAYS.flatMap((d) => facing(s, d, () => true)));
  const a = points(body);
  const b = points(near);
  return [TURN, -TURN].some((t) => {
    if (a.some((ps) => ps.some((p) => near.some((s) => inside(s, turned(p, t), BITES))))) return false;
    return !b.some((ps) => ps.some((p) => body.some((s) => inside(s, turned(p, -t), BITES))));
  });
}

export function turnItems(bodies: Bodies, holds: Holds, solids: Map<string, Solid>, grams: (p: EvalPart) => number): CheckItem[] {
  const out: CheckItem[] = [];
  for (const one of onOneScrew(bodies, holds, grams)) {
    const shown = one.parts.filter((p) => !isFastener(p));
    if (!shown.length || shown.every((p) => p.held)) continue;
    // round about its screw, it is the same whichever way it is turned
    const { seat, axis, screw } = one.stack;
    const boxes = shown.flatMap((p) => solids.get(p.id) ?? []);
    const off = boxes.reduce((m, s) => {
      const c = [0, 1, 2].map((i) => (s.box[0][i] + s.box[1][i]) / 2 - seat[i]);
      const along = c[0] * axis[0] + c[1] * axis[1] + c[2] * axis[2];
      return Math.max(m, Math.hypot(...c.map((x, i) => x - axis[i] * along)));
    }, 0);
    if (off < 1 && shown.length === 1) continue;
    if (!turnsOn(one, solids)) continue;
    const name = shown.length > 2 ? `${shown[0].name} and ${shown.length - 1} more` : shown.map((p) => p.name).join(" and ");
    out.push({
      id: `turns:${shown[0].id}`,
      category: "assembly",
      status: "warn",
      title: `${name} can turn on its one screw`,
      detail: `${screw.name} is all that holds ${name}, and nothing beside it stops it turning. Only friction under one screw keeps it straight, and shaking or a knock ${fmtNum(off, 0)} mm out works that loose.`,
      fix: `Add a second screw, or a peg, a rib or a step that ${name} sits against.`,
      parts: [...shown.map((p) => p.id), screw.id].slice(0, 12),
      at: seat,
      figure: "one screw",
      basis: "geometry",
    });
  }
  return out;
}
