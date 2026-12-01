// Checks that other modules add to the report after the core checks: the
// manufacturing process findings, and analysis results that arrive while the
// design sits still. The engine keeps the core report and composes every
// pass over it here, in one place, so a pass never rewrites another's output
// and late results re-compose the report instead of chasing it with setState.

import { finishReport, type CheckItem, type CheckReport } from "./checks";
import type { Model } from "./model";
import { processItems } from "../mfg/report";
import type { MachineContext } from "../mfg/machines";
import { fitItems } from "../analysis/fits/report";
import { springItems } from "../analysis/springs/report";
import { bandItems } from "../analysis/bands";
import { hotSoakItems } from "../analysis/hotSoak";
import { splitItems } from "./splitChecks";
import { configItems } from "./configs";
import type { ProcessResult } from "../mfg/types";
import { during } from "../app/stalls";
import { runSteps } from "./slices";

export interface ReportContext {
  /** the model the core report was built from */
  model: Model;
  /** the design engine's own report; false for a sub-agent's isolated build */
  live: boolean;
  /** engine revision of the report (0 when not live) */
  rev: number;
  buildErrors: Map<string, string>;
  /** manufacturing-process results by part id; null when they were not worked out (isolated builds) */
  process: Record<string, ProcessResult> | null;
  /** the user's machines the process checks ran against */
  machines?: MachineContext;
  /** the source the model was read from, for passes that read it again (each configuration) */
  src?: string;
  /** compose the report again soon: for a pass that has more to add than it had time for */
  refresh?: () => void;
}

/** Takes the items so far and returns them with this pass's items added (or some removed). */
export type ReportPass = (items: CheckItem[], ctx: ReportContext) => CheckItem[];

const passes: { id: string; order: number; run: ReportPass }[] = [
  // stateless passes live here; modules with state of their own (the analysis runtime) register theirs
  { id: "process", order: 10, run: (items, ctx) => [...items, ...processItems(ctx.model, ctx.process, ctx.buildErrors, ctx.machines)] },
  { id: "split", order: 11, run: (items, ctx) => [...items, ...splitItems(ctx.model)] },
  { id: "configs", order: 11.5, run: (items, ctx) => [...items, ...configItems(ctx.model, ctx.src, ctx.refresh)] },
  { id: "fits", order: 12, run: fitItems },
  { id: "springs", order: 13, run: springItems },
  { id: "bands", order: 13.5, run: bandItems },
  { id: "hot-soak", order: 14, run: hotSoakItems },
  // after every other pass, the registered ones too
  { id: "repeats", order: 1000, run: (items, ctx) => groupSame(items, ctx.model) },
];

/** Add (or replace) a pass. Lower `order` runs first. Returns the way to remove it. */
export function registerReportPass(id: string, run: ReportPass, order = 0): () => void {
  const at = passes.findIndex((p) => p.id === id);
  if (at >= 0) passes.splice(at, 1);
  passes.push({ id, order, run });
  passes.sort((a, b) => a.order - b.order);
  return () => {
    const i = passes.findIndex((p) => p.run === run);
    if (i >= 0) passes.splice(i, 1);
  };
}

/** The core report with every pass applied. Fields other than the items and counts are kept. */
export function composeReport(base: CheckReport, ctx: ReportContext): CheckReport {
  return runSteps(composeSteps(base, ctx));
}

/** composeReport a pass at a time, for a page that draws between them (the robot dog's: 18 ms in one go). */
export function* composeSteps(base: CheckReport, ctx: ReportContext): Generator<void, CheckReport> {
  let items = [...base.items];
  // each pass under its name, so a freeze of the page says which check it was
  for (const p of passes) {
    items = during(`checks: ${p.id}`, () => p.run(items, ctx));
    yield;
  }
  return { ...base, ...finishReport(items, base.ms) };
}

const andList = (a: string[]) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
/** "Screw #3" and "screw#3" are copies of "Screw" and "screw" in a pattern */
const unnumbered = (s: string) => s.replace(/ ?#\d+\b/g, "");
/** findings about parts that the same thing can be found on more than once; the others are looked up by their ids */
const GROUPED = new Set<CheckItem["category"]>(["interference", "access", "motion", "gears", "process", "assembly", "build", "fit", "knocks", "springs", "electrical", "engineering", "vibration"]);

/**
 * The same finding on matching parts (a screw too long in each of four holes, each arm's cap with the same thin wall,
 * the same two parts that could be one in each arm) as one: one thing to read and fix, not one for each copy. It is
 * the same when it reads the same, but for the copies' numbers. The first keeps its id and lists the others' in
 * `also`, and its parts are all of theirs. Only warnings and failures about parts, and never one with a one-click
 * fix, which is for its own part. The items are not changed: a late result composes the report again from them.
 */
export function groupSame(items: CheckItem[], model?: Model): CheckItem[] {
  const groups = new Map<string, CheckItem[]>();
  for (const it of items) {
    if ((it.status !== "warn" && it.status !== "fail") || !GROUPED.has(it.category) || it.action || !it.parts?.length) continue;
    const key = [it.status, it.category, it.title, it.detail, it.fix ?? ""].map(unnumbered).join("\n");
    const g = groups.get(key);
    if (g) g.push(it);
    else groups.set(key, [it]);
  }
  const byId = new Map((model?.parts ?? []).map((p) => [p.id, p]));
  // where a finding is: the group its parts are in, when they are all in one
  const groupOf = (it: CheckItem) => {
    const gs = new Set(it.parts!.map((id) => byId.get(id)?.group ?? ""));
    return gs.size === 1 ? [...gs][0] : "";
  };
  const merged = new Map<CheckItem, CheckItem | null>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const [first, ...rest] = g;
    const parts = [...new Set(g.flatMap((it) => it.parts!))];
    const also = [...(first.also ?? []), ...rest.flatMap((it) => [it.id, ...(it.also ?? [])])];
    for (const it of rest) merged.set(it, null);
    // the very same finding twice over (two passes saying one thing) is just the one
    if (parts.length === first.parts!.length) {
      merged.set(first, { ...first, also });
      continue;
    }
    // where they are: by group when that tells them apart (Arm L, Arm R), the copies of one part, or by name
    const where = g.map(groupOf);
    const count = new Map<string, number>();
    for (const w of where) count.set(w, (count.get(w) ?? 0) + 1);
    const copies = g.every((it) => it.parts!.some((id) => /#\d+\b/.test(id)));
    const named = g.map((it) => it.parts!.join(" with "));
    const at =
      where.every((w) => w) && count.size > 1
        ? `in ${andList([...count].map(([w, n]) => (n > 1 ? `${w} (${n})` : w)))}`
        : copies && new Set(g.map((it) => it.parts!.map(unnumbered).join("|"))).size === 1
          ? `at each of the ${g.length} copies`
          : `on ${andList(named.length > 4 ? [...named.slice(0, 3), `${named.length - 3} more`] : named)}`;
    const one = g.every((it) => it.parts!.length === 1);
    merged.set(first, {
      ...first,
      title: `${unnumbered(first.title)} (${g.length} ${one ? "parts" : "places"})`,
      detail: `${unnumbered(first.detail)} The same ${at}.`,
      ...(first.fix ? { fix: unnumbered(first.fix) } : {}),
      parts,
      also,
    });
  }
  if (!merged.size) return items;
  const out: CheckItem[] = [];
  for (const it of items) {
    const m = merged.get(it);
    if (m === undefined) out.push(it);
    else if (m) out.push(m);
  }
  return out;
}
