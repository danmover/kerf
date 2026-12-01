// The slimmer prompt (Settings → AI → "Slimmer prompt", off by default): the
// language reference without its specialist sections (machines, simulations,
// analyses, drawings, imported STEP files), which are about half of it. Each
// one is left as a short note, and Claude reads the whole section with
// read_reference when the design needs it. Every request rereads the prompt,
// so a design with no electronics, simulations or analyses carries less.
// Whether it does as well is for the bench to say, so it ships switched off.

import { z } from "zod";
import { languageReference } from "./reference";

/** The sections left out, by the start of their heading. */
export const DEFERRED = [
  { id: "machines", heading: "## Machines", when: "a machine, purchasable parts (motors, boards, drivers, batteries, sensors), wiring, power, calculations, firmware or physical tests" },
  { id: "simulations", heading: "## Simulations", when: "a scenario block (a simulated run of the machine and its firmware)" },
  { id: "apps", heading: "## Apps", when: "an app block (a live control program for the machine: panels, telemetry, controls)" },
  { id: "analysis", heading: "## Analysis blocks", when: "an analysis block (strength, stiffness, heat, vibration, airflow)" },
  { id: "drawings", heading: "## Drawings", when: "a drawing block" },
  { id: "step", heading: "## Imported STEP files", when: "an imported STEP part (step() components, inspect_import)" },
] as const;

export type DeferredId = (typeof DEFERRED)[number]["id"];

/** The reference cut at its "## " headings. */
function sections(): string[] {
  return languageReference().split(/\n(?=## )/);
}

const deferredOf = (sec: string) => DEFERRED.find((d) => sec.startsWith(d.heading));

/** The first sentences of a section, as the note that stands in for it. */
function opening(sec: string): string {
  const body = sec.split("\n").slice(1).find((l) => l.trim() && !l.startsWith("#")) ?? "";
  const cut = body.match(/^(.{0,320}?[.:])(\s|$)/);
  return (cut ? cut[1] : body.slice(0, 320)).replace(/:$/, ".");
}

let cache: { full: string; lean: string } | null = null;

/** The language reference with the specialist sections reduced to a note each. */
export function leanReference(): string {
  const full = languageReference();
  if (cache?.full === full) return cache.lean;
  const kept = sections().map((sec) => {
    const d = deferredOf(sec);
    if (!d) return sec;
    return `${sec.split("\n")[0]}\n${opening(sec)} The syntax is not in this prompt: before you write, change or explain ${d.when}, call read_reference with section "${d.id}" and follow it exactly.\n`;
  });
  cache = { full, lean: kept.join("\n") };
  return cache.lean;
}

export const REFERENCE_TOOL = {
  name: "read_reference",
  description: `Read one section of the Kerf language reference that this prompt leaves out, before you write or change what it covers. ${DEFERRED.map((d) => `${d.id}: ${d.when}`).join("; ")}. Ask once per conversation: the section stays in it.`,
  input_schema: {
    type: "object" as const,
    properties: { section: { type: "string", enum: DEFERRED.map((d) => d.id) } },
    required: ["section"],
    additionalProperties: false,
  },
};

export const ReferenceInput = z.object({ section: z.enum(DEFERRED.map((d) => d.id) as [DeferredId, ...DeferredId[]]) });

/** One left-out section, whole. */
export function referenceText(id: DeferredId): string {
  const d = DEFERRED.find((x) => x.id === id)!;
  return sections().find((s) => s.startsWith(d.heading)) ?? `The reference has no section "${id}".`;
}

const CUTS = [/\n(?=## )/g, /\n(?=### )/g, /\n\n/g, /\n/g];

/**
 * `text` cut into pieces of at most `limit` characters that give it back whole when put together: at its "## "
 * headings where they will do, then at "### " headings, blank lines and line ends, and through a line only when one
 * line is longer than `limit` (or at `cuts`, in their order). As much goes into each piece as fits.
 */
export function pieces(text: string, limit: number, level = 0, cuts: RegExp[] = CUTS): string[] {
  if (text.length <= limit) return [text];
  if (level >= cuts.length) return Array.from({ length: Math.ceil(text.length / limit) }, (_, i) => text.slice(i * limit, (i + 1) * limit));
  // the runs between cuts, each ending with its cut
  const runs: string[] = [];
  let from = 0;
  for (const m of text.matchAll(cuts[level])) {
    const at = m.index + m[0].length;
    runs.push(text.slice(from, at));
    from = at;
  }
  runs.push(text.slice(from));
  const out: string[] = [];
  let piece = "";
  for (const run of runs) {
    if (piece.length + run.length <= limit) {
      piece += run;
      continue;
    }
    if (piece) out.push(piece);
    piece = run;
    if (run.length > limit) {
      const finer = pieces(run, limit, level + 1, cuts);
      out.push(...finer.slice(0, -1));
      piece = finer[finer.length - 1];
    }
  }
  if (piece) out.push(piece);
  return out;
}

/** The "## " headings in `piece`, which starts at `at` in `text`: the one it goes on with first, if it starts inside one. */
export function headingsIn(text: string, piece: string, at: number): string[] {
  const name = (h: string) => h.slice(3).split(/[:(]/)[0].trim();
  const own = [...piece.matchAll(/^## .+$/gm)].map((m) => name(m[0]));
  if (piece.startsWith("## ")) return own;
  const before = text.slice(0, at).match(/^## .+$/gm);
  return before ? [`${name(before[before.length - 1])} (on from the part before)`, ...own] : own;
}
