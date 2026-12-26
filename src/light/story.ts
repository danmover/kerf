// The story strip: a design going together, group by group, in the order it is written. The strip hides what comes
// after the point it is at, and the parts of each step arrive the way new ones do (a cut part fills in, a bought one
// drops in, a screw spins down).

import type { EvalPart, Model } from "../core/model";
import { isFastener } from "../core/holds";

export interface Story {
  /** the solids in the order they go on */
  order: string[];
  marks: { name: string; at: number }[];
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
  const names = [...new Set(shown.map((p) => p.group || "Parts"))];
  const steps = new Map<string, EvalPart[]>();
  for (const p of shown) {
    const s = shared(p.group || "Parts", names);
    const list = steps.get(s);
    if (list) list.push(p);
    else steps.set(s, [p]);
  }
  const order: string[] = [];
  const marks: Story["marks"] = [];
  const total = Math.max(1, shown.length);
  for (const [name, parts] of steps) {
    marks.push({ name, at: order.length / total });
    // a group's parts first, then the screws that hold them
    for (const p of parts) if (!isFastener(p)) order.push(p.id);
    for (const p of parts) if (isFastener(p)) order.push(p.id);
  }
  return { order, marks };
}

/** Marks far enough apart to read (`gap` as a share of the strip); the last is always "Now". */
export function readableMarks(marks: Story["marks"], gap = 0.13): Story["marks"] {
  const out: Story["marks"] = [];
  for (const m of marks) if ((!out.length || m.at - out[out.length - 1].at >= gap) && m.at <= 1 - gap) out.push(m);
  return [...out, { name: "Now", at: 1 }];
}

export const hiddenAt = (s: Story, f: number): string[] => (f >= 1 ? [] : s.order.slice(Math.max(1, Math.round(s.order.length * f))));
