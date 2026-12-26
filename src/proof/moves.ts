// Can what moves really move, and does it stay on what carries it? Three things a drawing hides:
// - a slide whose travel takes it off the end of its guide;
// - a slide drawn with less play than its parts vary by when they are made;
// - a bearing with both its rings gripped by one washer or face, so it cannot turn.

import { sourceOf, type Source } from "../analysis/fits/scatter";
import type { CheckItem } from "../core/checks";
import type { EvalPart, Motion } from "../core/model";
import type { V3 } from "../kernel/recipe";
import { fmtNum } from "../lang/values";
import type { Bodies, Body } from "./bodies";
import { nameOf, toward } from "./loose";
import { across, behind, touching, travel, type Solid } from "./travel";

const add = (a: V3, b: V3, k = 1): V3 => [
  a[0] + b[0] * k,
  a[1] + b[1] * k,
  a[2] + b[2] * k,
];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** How far apart two faces may be drawn and still guide each other, mm. */
const GUIDES = 0.6;
/** Ways round the axis that a guide is looked for. */
const ROUND = 8;

/** Which way round an axis: ROUND directions, the first two pairs along the frame. */
function around(axis: V3): V3[] {
  const [u, v] = across(axis);
  return Array.from({ length: ROUND }, (_, i) => {
    const a = (2 * Math.PI * i) / ROUND;
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [u[0] * c + v[0] * s, u[1] * c + v[1] * s, u[2] * c + v[2] * s];
  });
}

/** How a flat width comes out against its drawing: how much a slot closes or a tongue grows, and the spread, mm. */
function widthOf(src: Source): { grows: number; sigma: number } {
  switch (src.how) {
    case "fdm":
      return { grows: 0.1, sigma: 0.07 };
    case "sls":
    case "metal_print":
      return { grows: 0.06, sigma: 0.08 };
    case "sla":
      return { grows: 0.04, sigma: 0.04 };
    case "cnc_mill":
    case "cnc_lathe":
      return { grows: 0, sigma: 0.02 };
    case "laser_cut":
    case "sheet_metal":
      return { grows: 0, sigma: 0.06 };
    case "sand_cast":
    case "investment_cast":
    case "die_cast":
      return { grows: 0.1, sigma: 0.15 };
    case "bought":
      return { grows: 0, sigma: 0.02 };
    default:
      return { grows: 0.03, sigma: 0.05 };
  }
}

/** The chance that a normal variable is below x. */
const below = (x: number) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const q =
    0.3989423 *
    Math.exp((-x * x) / 2) *
    t *
    (0.3193815 +
      t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - q : q;
};

const slideOf = (b: Body): Motion | undefined => {
  const m = b.parts.find(
    (p) => p.motion?.kind === "slide" && !p.motion.link,
  )?.motion;
  return m;
};
const same = (a: Motion | undefined, b: Motion | undefined) =>
  !!a &&
  !!b &&
  a.kind === b.kind &&
  Math.abs(dot(a.axis, b.axis)) > 0.999 &&
  (a.travel ?? 0) === (b.travel ?? 0) &&
  (a.perTurn ?? 0) === (b.perTurn ?? 0);
const rolls = (b: Body) =>
  b.parts.some(
    (p) =>
      p.motion && (Math.abs(p.motion.ratio) > 1e-9 || p.motion.kind === "roll"),
  );

export function slideItems(
  bodies: Bodies,
  solids: Map<string, Solid>,
): CheckItem[] {
  const out: CheckItem[] = [];
  const of = (b: Body) => b.parts.flatMap((p) => solids.get(p.id) ?? []);
  for (const body of bodies.list) {
    const m = slideOf(body);
    if (!m) continue;
    const others = bodies.list.filter(
      (b) => b !== body && !same(slideOf(b), m) && !rolls(b),
    );
    const mine = of(body);
    const theirs = others.flatMap(of);
    const name = nameOf(body);
    const ways = around(m.axis);
    const grip = ways.map((d) => ({
      d,
      on: touching(mine, theirs, d, GUIDES),
    }));
    const points = grip.flatMap((g) => g.on.map((x) => ({ ...x, d: g.d })));
    if (points.length < 8) continue;
    const carriers = [...new Set(points.map((x) => bodies.of.get(x.by.id)!))];
    const on = carriers.map(nameOf).join(" and ");

    // off the end: how much of what guides it as drawn still does when it has gone its whole way
    if (m.travel) {
      const left =
        points.filter((x) =>
          behind(x.by, add(x.p, m.axis, m.travel), x.d, GUIDES),
        ).length / points.length;
      if (left < 0.5) {
        const off = left < 0.05;
        out.push({
          id: `slide:end:${body.parts[0].id}`,
          category: "motion",
          status: left < 0.25 ? "fail" : "warn",
          title: off
            ? `${name} runs off the end of ${on}`
            : `${name} hangs off the end of ${on}`,
          detail: `${name} travels ${fmtNum(Math.abs(m.travel), 1)} mm along ${toward(m.travel < 0 ? [-m.axis[0], -m.axis[1], -m.axis[2]] : m.axis)}. At the end of that ${off ? `nothing of ${on} is left under or beside it` : `only ${Math.round(left * 100)}% of what guided it still does`}, so it ${off ? "falls off" : "tips and jams"}.`,
          fix: `Shorten its travel:, start it further back, or make ${on} longer, so that at both ends at least half of ${name} is still guided, and put a stop there.`,
          parts: [...body.parts, ...carriers.flatMap((b) => b.parts)]
            .map((p) => p.id)
            .slice(0, 12),
          at: points[0].p,
          figure: `${Math.round(left * 100)}% still guided`,
          basis: "geometry",
        });
      }
    }

    // too tight: the play across it, against how much the two parts vary
    let tight: {
      play: number;
      jam: number;
      a: EvalPart;
      b: EvalPart;
      d: V3;
    } | null = null;
    for (const d of ways.slice(0, ROUND / 2)) {
      const there = travel(mine, theirs, d, 2 * GUIDES);
      const back = travel(mine, theirs, [-d[0], -d[1], -d[2]], 2 * GUIDES);
      if (!there.by || !back.by) continue;
      const a = body.parts.find((p) => !p.bearing) ?? body.parts[0];
      const b = bodies.of
        .get(there.by.id)!
        .parts.find((p) => p.id === there.by!.id)!;
      // (a bought slide comes with the play it needs)
      if (a.kind === "component" && b.kind === "component") continue;
      const wa = widthOf(sourceOf(a));
      const wb = widthOf(sourceOf(b));
      const play = there.free + back.free;
      const jam = below(
        -(play - wa.grows - wb.grows - 0.02) / Math.hypot(wa.sigma, wb.sigma),
      );
      if (!tight || jam > tight.jam) tight = { play, jam, a, b, d };
    }
    if (tight && tight.jam > 0.02) {
      const { play, jam, a, b, d } = tight;
      const wa = widthOf(sourceOf(a));
      const wb = widthOf(sourceOf(b));
      const need =
        Math.ceil(
          (wa.grows + wb.grows + 0.02 + 2.3 * Math.hypot(wa.sigma, wb.sigma)) *
            20,
        ) / 20;
      out.push({
        id: `slide:tight:${a.id}:${b.id}`,
        category: "fit",
        status: jam > 0.2 ? "fail" : "warn",
        title: `${a.name} is too tight in ${b.name} to slide`,
        detail: `It is drawn with ${fmtNum(play, 2)} mm of play in all across ${toward(d)}. Made as they are (${sourceOf(a).label}, ${sourceOf(b).label}), the two together come out up to ${fmtNum(wa.grows + wb.grows + 2 * Math.hypot(wa.sigma, wb.sigma), 2)} mm tighter than drawn, so about ${Math.round(jam * 100)} in 100 would jam.`,
        fix: `Leave about ${fmtNum(need / 2, 2)} mm on each side (${fmtNum(need, 2)} mm in all).`,
        parts: [a.id, b.id],
        at: points[0].p,
        figure: `${fmtNum(play, 2)} mm play, ${fmtNum(need, 2)} needed`,
        basis: "calculation",
      });
    }
  }
  return out;
}

/** Bearings that something presses on both rings of, on one side. */
export function bearingItems(
  bodies: Bodies,
  solids: Map<string, Solid>,
): CheckItem[] {
  const out: CheckItem[] = [];
  const all = bodies.list.flatMap((b) => b.parts);
  for (const p of all) {
    const b = p.bearing;
    if (!b || !solids.has(p.id)) continue;
    const wall = (b.od - b.bore) / 2;
    // inside the inner ring, and inside the outer one: a ring is about a quarter of the wall
    const radii = [b.bore / 2 + 0.12 * wall, b.od / 2 - 0.12 * wall];
    const [u, v] = across(b.axis);
    for (const side of [1, -1]) {
      const d: V3 = [b.axis[0] * side, b.axis[1] * side, b.axis[2] * side];
      const face = add(b.center, d, b.width / 2);
      for (const q of all) {
        const s = q !== p && !q.bearing ? solids.get(q.id) : undefined;
        if (
          !s ||
          [0, 1, 2].some(
            (k) => s.box[0][k] > face[k] + b.od || s.box[1][k] < face[k] - b.od,
          )
        )
          continue;
        const on = radii.map((r) => {
          let n = 0;
          for (let i = 0; i < 12; i++) {
            const a = 0.21 + (2 * Math.PI * i) / 12;
            const at = add(add(face, u, r * Math.cos(a)), v, r * Math.sin(a));
            if (behind(s, at, d, 0.05)) n++;
          }
          return n;
        });
        if (on[0] < 4 || on[1] < 4) continue;
        out.push({
          id: `bearing:locked:${p.id}:${q.id}`,
          category: "motion",
          status: "fail",
          title: `${q.name} locks ${p.name}`,
          detail: `${q.name} lies flat on both rings of the ${b.code} bearing. When it is pressed there the inner ring cannot turn against the outer one, so the bearing drags or does not turn at all.`,
          fix: `Let it touch one ring only: under ${fmtNum(b.bore + 0.5 * wall, 1)} mm across if it is to hold the inner ring, or relieved inside ${fmtNum(b.od - 0.5 * wall, 1)} mm if it is to hold the outer one. A thin shim washer between them does it too.`,
          parts: [q.id, p.id],
          at: face,
          figure: "both rings touched",
          basis: "geometry",
        });
      }
    }
  }
  return out;
}
