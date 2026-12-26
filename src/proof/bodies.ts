// A design as bodies: the parts that nothing lets move against each other, taken together, and the joints between them.
//
// What a tightened screw clamps is one body, and so is what is pressed, threaded, soldered or strapped together, and a
// part with what the design says holds it (held: "glued") where they touch. A shaft in its bearing is two bodies: the
// bearing keeps the shaft in line and lets it turn, and does not say what keeps it from sliding out.

import { findFits } from "../analysis/fits/detect";
import {
  axialOverlap,
  cylEnd,
  cylMid,
  lineDistance,
} from "../analysis/fits/geometry";
import { cylsOf, isFastener, type Holds } from "../core/holds";
import { turns, type EvalPart, type Model } from "../core/model";
import type { ChecksResult } from "../kernel/protocol";
import type { V3 } from "../kernel/recipe";

/** A round part of one body in a hole of another. */
export interface Guide {
  hole: EvalPart;
  shaft: EvalPart;
  axis: V3;
  /** the hole's two ends and the shaft's, along the axis */
  holeSpan: [number, number];
  shaftSpan: [number, number];
  /** drawn clearance across the diameter, mm */
  clearance: number;
  kind: string;
  at: V3;
}

export interface Body {
  parts: EvalPart[];
  /** what the rest is held to: the heaviest body that does not move */
  ground: boolean;
  guides: Guide[];
}

export interface Bodies {
  list: Body[];
  of: Map<string, Body>;
  /** the pairs that nothing lets move against each other */
  links: [EvalPart, EvalPart][];
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const instanceOf = (p: EvalPart) => p.id.split(".")[0];

/** A part that is held by what it touches: a clip, a spring, a belt, an o-ring. */
const clings = (p: EvalPart) =>
  !!p.flex?.length ||
  !!p.spring ||
  !!p.oring ||
  !!p.band ||
  p.libKind === "belt" ||
  p.libKind === "rope" ||
  p.libKind === "round_belt";

/** `grams`: what a part weighs. */
export function bodiesOf(
  model: Model,
  holds: Holds,
  kernel: Pick<ChecksResult, "contacts">,
  grams: (p: EvalPart) => number,
): Bodies {
  const parts = model.parts.filter(
    (p) => !p.hidden && !(p.imported && p.imported.kind !== "solid"),
  );
  const index = new Map(parts.map((p, i) => [p.id, i]));
  const root = parts.map((_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) i = root[i] = root[root[i]];
    return i;
  };
  const links: [EvalPart, EvalPart][] = [];
  const link = (a: EvalPart | undefined, b: EvalPart | undefined) => {
    const i = a && index.get(a.id);
    const j = b && index.get(b.id);
    if (i === undefined || j === undefined || i === j) return;
    links.push([a!, b!]);
    root[find(i)] = find(j);
  };
  const byId = new Map(parts.map((p) => [p.id, p]));

  for (const j of holds.joins)
    if (j.kind !== "fit" && j.kind !== "pivot") link(j.a, j.b);
  // the nuts and washers round a tight screw
  for (const st of holds.stacks)
    if (st.tight)
      for (const p of st.clamped) if (!st.pivots.includes(p)) link(st.screw, p);
  const touching = kernel.contacts ?? [];
  for (const c of touching) {
    const a = byId.get(c.a);
    const b = byId.get(c.b);
    if (a && b && (a.held || b.held || clings(a) || clings(b))) link(a, b);
  }
  // a nut on a stud: a bought motor's shaft is drawn plain where it is threaded for the propeller's nut
  for (const nut of parts) {
    if (nut.libKind !== "nut") continue;
    const own = cylsOf(nut).filter((c) => c.side === "hole");
    for (const p of parts) {
      if (p === nut || isFastener(p)) continue;
      const stud = cylsOf(p).some(
        (c) =>
          c.side === "shaft" &&
          own.some(
            (h) =>
              Math.abs(c.d - h.d) < 0.25 * h.d &&
              Math.abs(dot(c.axis, h.axis)) > 0.995 &&
              lineDistance(cylMid(h), c.at, c.axis) < 0.3 &&
              axialOverlap(c, h) > 0.5,
          ),
      );
      if (stud) link(nut, p);
    }
  }
  const guides: Guide[] = [];
  for (const f of findFits(model).fits) {
    if (f.kind === "screw" || f.kind === "head") continue;
    for (const { hole, shaft, at } of f.instances) {
      if (instanceOf(hole.part) === instanceOf(shaft.part)) continue;
      // pressed in: it stays
      if (f.nominal < -0.002) {
        link(hole.part, shaft.part);
        continue;
      }
      const ends = (a: V3, b: V3): [number, number] => {
        const s = dot(a, hole.axis);
        const e = dot(b, hole.axis);
        return s < e ? [s, e] : [e, s];
      };
      guides.push({
        hole: hole.part,
        shaft: shaft.part,
        axis: hole.axis,
        holeSpan: ends(hole.at, cylEnd(hole)),
        shaftSpan: ends(shaft.at, cylEnd(shaft)),
        clearance: f.nominal,
        kind: f.kind,
        at,
      });
    }
  }

  const groups = new Map<number, EvalPart[]>();
  for (const p of parts) {
    const r = find(index.get(p.id)!);
    const g = groups.get(r);
    if (g) g.push(p);
    else groups.set(r, [p]);
  }
  const list: Body[] = [];
  const of = new Map<string, Body>();
  for (const g of groups.values()) {
    const body: Body = { parts: g, ground: false, guides: [] };
    list.push(body);
    for (const p of g) of.set(p.id, body);
  }
  const weight = (b: Body) => b.parts.reduce((n, p) => n + grams(p), 0);
  const still = list.filter((b) => !b.parts.some((p) => turns(p.motion)));
  const ground = (still.length ? still : list).reduce<Body | null>(
    (a, b) => (!a || weight(b) > weight(a) ? b : a),
    null,
  );
  if (ground) ground.ground = true;
  for (const g of guides) {
    const a = of.get(g.hole.id)!;
    const b = of.get(g.shaft.id)!;
    if (a === b) continue;
    a.guides.push(g);
    b.guides.push(g);
  }
  return { list, of, links };
}
