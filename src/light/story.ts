// The story strip: a design going together, group by group, in the order it is written. The strip hides what comes
// after the point it is at, and the parts of each step arrive the way new ones do (a cut part fills in, a bought one
// drops in, a screw spins down).

import type { EvalPart, Model } from "../core/model";
import { isFastener } from "../core/holds";

export interface Story {
  /** the solids in the order they go on */
  order: string[];
  /** the steps, each from this one of `order` on */
  steps: { name: string; from: number }[];
}

/** Several legs are one step of the story: "Leg front left" and "Leg rear left", or "Left leg" and "Right leg", are "Legs". */
function shared(name: string, all: readonly string[]): string {
  const words = (g: string) => g.trim().toLowerCase().split(/\s+/);
  const own = words(name);
  if (own.length < 2) return name;
  const ends = [own[0], own[own.length - 1]].map((w, end) => ({ w, n: all.filter((g) => words(g).length > 1 && words(g)[end ? words(g).length - 1 : 0] === w).length }));
  const best = ends[0].n >= ends[1].n ? ends[0] : ends[1];
  if (best.n < 2) return name;
  const w = best.w[0].toUpperCase() + best.w.slice(1);
  return /s$/.test(w) ? w : `${w}s`;
}

export function storyOf(model: Pick<Model, "parts">): Story {
  const shown = model.parts.filter((p) => !p.hidden);
  // (the evaluator's name for parts in no group is "Parts")
  const loose = (p: EvalPart) => !p.group || p.group === "Parts";
  const groupOf = (p: EvalPart) => (loose(p) ? (loose(shown[0]) ? "Start" : "Other parts") : p.group);
  const names = [...new Set(shown.map(groupOf))];
  const steps = new Map<string, EvalPart[]>();
  for (const p of shown) {
    const s = shared(groupOf(p), names);
    const list = steps.get(s);
    if (list) list.push(p);
    else steps.set(s, [p]);
  }
  const order: string[] = [];
  const out: Story["steps"] = [];
  for (const [name, parts] of steps) {
    out.push({ name, from: order.length });
    // a group's parts first, then the screws that hold them
    for (const p of parts) if (!isFastener(p)) order.push(p.id);
    for (const p of parts) if (isFastener(p)) order.push(p.id);
  }
  return { order, steps: out };
}

/** Where a step starts on the strip, 0 to 1. */
export interface Mark {
  name: string;
  at: number;
  /** its name fits on the strip */
  named: boolean;
}

/** the name at the strip's end, for the finished design */
export const NOW = "Now";

/**
 * Lay the steps along the strip: each as wide as its name needs, and the rest shared by how many parts it has, so a
 * leg of ninety parts does not leave the head's four no room. `room` is how many letters the strip is wide. Where the
 * names do not all fit, the smallest steps lose theirs first.
 */
export function layMarks(s: Story, room: number): Mark[] {
  const count = (i: number) => (s.steps[i + 1]?.from ?? s.order.length) - s.steps[i].from;
  const total = Math.max(1, s.order.length);
  const last = (NOW.length + 2) / room;
  const need = s.steps.map((x) => (x.name.length + 2) / room);
  const named = s.steps.map(() => true);
  const bySize = s.steps.map((_, i) => i).sort((a, b) => count(a) - count(b));
  const sum = () => last + need.reduce((t, w, i) => t + (named[i] ? w : 0), 0);
  for (const i of bySize) {
    if (sum() <= 1) break;
    named[i] = false;
  }
  const spare = Math.max(0, 1 - sum());
  let at = 0;
  return s.steps.map((x, i) => {
    const m = { name: x.name, at, named: named[i] };
    at += (named[i] ? need[i] : 0) + (count(i) / total) * spare;
    return m;
  });
}

/** The parts not on yet with the strip at `f`: at least one is on. */
export function hiddenAt(s: Story, marks: readonly Mark[], f: number): string[] {
  if (f >= 1 || !s.steps.length) return [];
  let i = 0;
  while (i + 1 < marks.length && marks[i + 1].at <= f + 1e-6) i++;
  const from = s.steps[i].from;
  const to = s.steps[i + 1]?.from ?? s.order.length;
  const a = marks[i].at;
  const b = marks[i + 1]?.at ?? 1;
  const n = from + Math.round((to - from) * (b > a ? Math.max(0, Math.min(1, (f - a) / (b - a))) : 0));
  return s.order.slice(Math.max(1, n));
}
