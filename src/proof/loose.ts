// Does it stay together? Each body that a round fit keeps in line is moved along that fit's axis, both ways, to see
// whether anything stops it before it is out: a shoulder, a circlip, a collar, the end of a blind hole. What it runs into
// goes with it unless that is held itself, so a shaft that would take its bearing along is found as well.

import type { CheckItem } from "../core/checks";
import { isFastener } from "../core/holds";
import type { EvalPart } from "../core/model";
import type { V3 } from "../kernel/recipe";
import { fmtNum } from "../lang/values";
import type { Bodies, Body, Guide } from "./bodies";
import { travel, volumeOf, type Solid } from "./travel";

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];

/** More clearance than this and nothing about a fit holds a part along it, mm. */
const SLIPS = 0.002;

export interface Way {
  body: Body;
  /** which way it goes, and how far until it is out of the first of its guides */
  d: V3;
  out: number;
  guide: Guide;
  /** what goes with it */
  takes: Body[];
}

/** How far a body moves along `d` before it leaves a guide. */
function leaves(g: Guide, body: Body, d: V3): number {
  const inHole = body.parts.includes(g.shaft);
  const [mine, theirs] = inHole
    ? [g.shaftSpan, g.holeSpan]
    : [g.holeSpan, g.shaftSpan];
  return dot(g.axis, d) > 0 ? theirs[1] - mine[0] : mine[1] - theirs[0];
}

const other = (g: Guide, body: Body, bodies: Bodies) => {
  const h = bodies.of.get(g.hole.id)!;
  return h === body ? bodies.of.get(g.shaft.id)! : h;
};

/** The gaps between the bodies of a design along the directions they are pushed in, each measured once. */
export class Pushes {
  private readonly gaps = new Map<string, number>();
  private readonly solids: Solid[][];
  private readonly boxes: [V3, V3][];
  /** the lowest point of the design: what stands there stands on something */
  readonly floor: number;
  constructor(
    readonly bodies: Bodies,
    solids: Map<string, Solid>,
  ) {
    this.solids = bodies.list.map((b) =>
      b.parts.flatMap((p) => solids.get(p.id) ?? []),
    );
    this.boxes = this.solids.map((list) => [
      [0, 1, 2].map((k) =>
        list.reduce((m, s) => Math.min(m, s.box[0][k]), Infinity),
      ) as V3,
      [0, 1, 2].map((k) =>
        list.reduce((m, s) => Math.max(m, s.box[1][k]), -Infinity),
      ) as V3,
    ]);
    this.floor = Math.min(...this.boxes.map((b) => b[0][2]));
  }

  /** How far body i goes along d before it meets body j, looked for up to `tmax`. */
  gap(i: number, j: number, d: V3, tmax: number): number {
    const A = this.boxes[i];
    const B = this.boxes[j];
    for (let k = 0; k < 3; k++) {
      const lo = A[0][k] + Math.min(0, d[k] * tmax);
      const hi = A[1][k] + Math.max(0, d[k] * tmax);
      if (B[0][k] > hi || B[1][k] < lo) return Infinity;
    }
    const key = `${i}:${j}:${d.map((x) => Math.round(x * 1e4)).join(",")}`;
    const known = this.gaps.get(key);
    // (a gap that was not found is known to be past the reach it was looked for in)
    if (known !== undefined && (known >= 0 || -known >= tmax))
      return known >= 0 ? known : Infinity;
    const run = travel(this.solids[i], this.solids[j], d, tmax);
    this.gaps.set(key, run.by ? run.free : -tmax);
    return run.by ? run.free : Infinity;
  }

  /**
   * Whether a body can leave along `d`. What it runs into goes along from there on, and pushes in its turn, unless it is
   * the ground, or stands on the floor and is pushed down. It leaves its guide only if that is not pushed along too.
   */
  wayOut(body: Body, d: V3): Way | null {
    const { bodies } = this;
    const guides = body.guides
      .map((g) => ({ g, out: leaves(g, body, d) }))
      .sort((a, b) => a.out - b.out);
    if (!guides.length) return null;
    const { g, out } = guides[0];
    const from = bodies.list.indexOf(other(g, body, bodies));
    const start = bodies.list.indexOf(body);
    // how far the body has gone when each of the others begins to move
    const at = new Map<number, number>([[start, 0]]);
    const done = new Set<number>();
    for (;;) {
      let i = -1;
      for (const [k, t] of at)
        if (!done.has(k) && (i < 0 || t < at.get(i)!)) i = k;
      if (i < 0) break;
      const t = at.get(i)!;
      if (i !== start && (i === from || bodies.list[i].ground)) return null;
      done.add(i);
      if (
        i !== start &&
        d[2] < -0.5 &&
        t + (this.boxes[i][0][2] - this.floor) / -d[2] < out - 0.5
      )
        return null;
      for (let j = 0; j < bodies.list.length; j++) {
        if (done.has(j)) continue;
        const u = t + this.gap(i, j, d, out - t);
        if (u < out - 1e-6 && u < (at.get(j) ?? Infinity)) at.set(j, u);
      }
    }
    return {
      body,
      d,
      out,
      guide: g,
      takes: [...done].filter((k) => k !== start).map((k) => bodies.list[k]),
    };
  }
}

export const nameOf = (b: Body) => {
  const shown = b.parts.filter((p) => !isFastener(p));
  const of = shown.length ? shown : b.parts;
  const names = [...new Set(of.map((p) => p.name))];
  return names.length <= 2
    ? names.join(" and ")
    : `${names[0]} and ${names.length - 1} more`;
};

export const toward = (d: V3) => {
  const k = [0, 1, 2].reduce((a, b) =>
    Math.abs(d[b]) > Math.abs(d[a]) ? b : a,
  );
  return Math.abs(d[k]) > 0.99
    ? `${d[k] > 0 ? "+" : "-"}${"XYZ"[k]}`
    : `(${d.map((x) => fmtNum(x, 2)).join(", ")})`;
};

const turnsOrSlides = (p: EvalPart) =>
  !!p.motion &&
  (Math.abs(p.motion.ratio) > 1e-9 || p.motion.kind !== undefined);

/** What is sold with its own lock on a shaft: a set screw, a clamp, a spline. */
const LOCKS = new Set([
  "knob",
  "pulley",
  "sheave",
  "sprocket",
  "coupler",
  "servo",
  "hotend",
]);

/** Whether two parts turn as one: a knob on its pot, and not an idler pulley on its pin. */
const turnsLike = (a: EvalPart, b: EvalPart) =>
  (a.motion?.ratio ?? 0) === (b.motion?.ratio ?? 0) &&
  (a.motion?.kind ?? "") === (b.motion?.kind ?? "") &&
  a.bearing === undefined;

interface Loose {
  body: Body;
  w: Way;
  both: boolean;
  falls: boolean;
  /** up is its only way out, so its weight keeps it on */
  sits: boolean;
  slips: boolean;
  from: EvalPart;
  status: "fail" | "warn";
}

const listed = (names: string[]) =>
  names.length <= 3
    ? names.join(names.length === 2 ? " and " : ", ")
    : `${names[0]} and ${names.length - 1} more`;
const HOW_MANY = [
  "",
  "",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

export function looseItems(
  bodies: Bodies,
  solids: Map<string, Solid>,
): CheckItem[] {
  const pushes = new Pushes(bodies, solids);
  const found: Loose[] = [];
  const told = new Set<string>();
  // the smaller body of a joint first: "the pin drops out of the post", and the post out of the pin is not news
  const size = (b: Body) =>
    b.parts.reduce(
      (n, p) => n + (solids.get(p.id) ? volumeOf(solids.get(p.id)!) : 0),
      0,
    );
  const order = bodies.list
    .map((b) => ({ b, v: size(b) }))
    .sort((x, y) => x.v - y.v);
  for (const { b: body } of order) {
    if (
      body.ground ||
      !body.guides.length ||
      body.parts.every((p) => isFastener(p) || p.removable)
    )
      continue;
    const axis = body.guides[0].axis;
    // held by fits on different lines, it cannot slide along any one of them
    if (body.guides.some((g) => Math.abs(dot(g.axis, axis)) < 0.99)) continue;
    if (
      body.guides.some(
        (g) => LOCKS.has(g.hole.libKind ?? "") && turnsLike(g.hole, g.shaft),
      )
    )
      continue;
    const ways = [axis, neg(axis)].flatMap((d) => pushes.wayOut(body, d) ?? []);
    if (!ways.length) continue;
    const falls = ways.find((w) => -w.d[2] > 0.5);
    const slips = body.guides.every((g) => g.clearance > SLIPS);
    // a fit drawn size for size grips a little: that is told where the part's own weight pulls on it, or where nothing
    // holds the part either way
    if (!slips && !falls && ways.length < 2) continue;
    const w = falls ?? ways[0];
    const joint = [
      bodies.list.indexOf(body),
      bodies.list.indexOf(other(w.guide, body, bodies)),
    ]
      .sort()
      .join(":");
    if (told.has(joint)) continue;
    told.add(joint);
    const works = body.parts.some(turnsOrSlides);
    const sits = ways.length === 1 && ways[0].d[2] > 0.5;
    if (sits && !works) continue;
    const from = body.parts.includes(w.guide.shaft)
      ? w.guide.hole
      : w.guide.shaft;
    found.push({
      body,
      w,
      both: ways.length > 1,
      falls: !!falls,
      sits,
      slips,
      from,
      status: slips && !sits && (falls || works) ? "fail" : "warn",
    });
  }
  // the same thing many times over is told once
  const groups = new Map<string, Loose[]>();
  for (const l of found) {
    const key = [
      l.status,
      l.falls,
      l.sits,
      l.both,
      l.slips,
      l.w.out.toFixed(1),
      l.w.guide.clearance.toFixed(3),
      l.w.guide.kind,
      l.body.parts.length,
      toward(l.w.d),
    ].join("|");
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  return [...groups.values()].map((group): CheckItem => {
    const { body, w, both, falls, sits, slips, status, from } = group[0];
    const n = group.length;
    const names = [...new Set(group.map((l) => nameOf(l.body)))];
    const name =
      names.length === n ? listed(names) : `${HOW_MANY[n] ?? n} of ${names[0]}`;
    const froms = listed([...new Set(group.map((l) => l.from.name))]);
    const many = n > 1;
    const own =
      from.kind === "component" && from.libKind === "part"
        ? ` If ${froms} has its own set screw or clamp, say so with held:.`
        : "";
    return {
      id: `loose:${body.parts[0].id}`,
      category: "assembly",
      status,
      title: sits
        ? `Only ${many ? "their weight keeps" : "its weight keeps"} ${name} on ${froms}`
        : falls && slips
          ? `${name} ${many ? "drop" : "drops"} out of ${froms}`
          : `Nothing stops ${name} sliding out of ${froms}`,
      detail: sits
        ? `Lifted (${toward(w.d)}) ${many ? "they meet" : `${name} meets`} nothing that holds ${many ? "them" : "it"}, and after ${fmtNum(w.out, 1)} mm ${many ? "they are" : "it is"} off. Turned over, shaken or pulled up, ${many ? "they come" : "it comes"} away.`
        : `Moved along ${many ? "their axes" : "its axis"} (${toward(w.d)})${both ? ", either way," : ""} ${many ? "they meet nothing that holds them" : `${name} meets nothing that holds it`}, and after ${fmtNum(w.out, 1)} mm ${many ? "they are" : "it is"} out${w.takes.length ? `, taking ${listed(w.takes.map(nameOf))} along` : ""}. ${slips ? `The fit is drawn ${fmtNum(w.guide.clearance, 2)} mm loose, so it does not grip.` : "Only the grip of a fit drawn size for size holds it, and that comes out loose about as often as tight."}${own}`,
      fix: `Give ${many ? "each" : name} a stop on ${both ? "both sides" : "that side"}: a head or shoulder, a circlip in a groove, a collar with a set screw, or a blind hole or cover over the end. If it is glued or pressed in, say so with held:, or draw the interference.`,
      parts: [
        ...new Set(
          group.flatMap((l) => [
            ...l.body.parts.filter((p) => !isFastener(p)).map((p) => p.id),
            l.from.id,
          ]),
        ),
      ].slice(0, 12),
      at: w.guide.at,
      figure: `out after ${fmtNum(w.out, 1)} mm`,
      basis: "geometry",
    };
  });
}
