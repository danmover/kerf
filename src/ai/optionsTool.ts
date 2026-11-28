// get_options and set_option: Claude reads the hole sizes, gaps, screw preferences, tolerances and check limits the
// design is built and checked by, with where each value comes from, and sets one for the design (its options block)
// or, when the person asks, as their own default.

import { z } from "zod";
import { GROUPS, formatOption, optionDef, optionDefs, optionProblem, optionSource, optionValue, type OptionDef, type OptionGroup, type OptionValue, type ResolvedOptions } from "../core/options";
import { optionChangeText, setDesignOption } from "../core/optionsEdit";
import { THREADS } from "../library/standards";

const GROUP_IDS = GROUPS.map((g) => g.id) as [OptionGroup, ...OptionGroup[]];

export const OPTIONS_TOOLS = [
  {
    name: "get_options",
    description:
      "List the options Kerf builds and checks by, with the value in force for the open design and where it comes from (the design's options block, the person's own default, or built in): the hole each metric screw size gets (clearance, close, tap drill, insert hole), thread play and print-in-place gaps, the screw head and grade to prefer, the screw safety factor and thread engagement, each process's tolerance, and the check margins (overlap clash depth, power budget, fuse, analysis safety factors, tip-over tilt). Give group or find to narrow it and see what each means. Read it when a hole size or a check's margin is the question, before changing one.",
    input_schema: {
      type: "object" as const,
      properties: {
        group: { type: "string", enum: GROUP_IDS, description: "holes, fits, screws, tolerances or limits." },
        find: { type: "string", description: "Words to look for in the options' names and help, e.g. 'M3 tap' or 'fuse'." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_option",
    description:
      'Set one option by its id (from get_options), or put it back with value null. scope "design" (the default) writes it into the design\'s options block, so it travels with the file and every check of the design uses it; scope "default" sets the person\'s own default on this device, for every design that does not set its own: use it only when they ask for that. Change an option when the person asks, or when a value is wrong for how they make things (their printed holes come out small, their shop holds tighter); never to make a check pass that reports a real problem.',
    input_schema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "The option, e.g. holes.M3.clearance, screws.head, tol.fdm, limits.clash_depth." },
        value: { type: ["number", "string", "null"], description: "A number in the option's unit, one of its words (screws.head: \"button\"), or null to put it back." },
        scope: { type: "string", enum: ["design", "default"], description: "design (default): this design's options block. default: the person's own, for every design." },
      },
      required: ["id", "value"],
      additionalProperties: false,
    },
  },
];

export const OPTIONS_TOOL_TITLES: Record<string, string> = { get_options: "Reading the options", set_option: "Setting an option" };

export const GetOptionsInput = z.object({ group: z.enum(GROUP_IDS).optional(), find: z.string().max(200).optional() });
export const SetOptionInput = z.object({ id: z.string().min(1).max(80), value: z.union([z.number(), z.string().max(40), z.null()]), scope: z.enum(["design", "default"]).optional() });

const SOURCE_WORD = { design: "this design", user: "your default", "built-in": "built in" } as const;

/** One option as Claude reads it: "screws.head = Any (built in)", with what it means when asked for a group. */
function line(d: OptionDef, o: ResolvedOptions | undefined, help: boolean): string {
  const v = optionValue(o, d.id);
  const from = optionSource(o, d.id);
  const value = d.defaultText && from === "built-in" ? d.defaultText : formatOption(d, v);
  const range = d.kind === "number" ? ` [${d.min}–${d.max}]` : ` [${d.choices!.map((c) => `"${c.value}"`).join(", ")}]`;
  return `- ${d.id} = ${value} (${SOURCE_WORD[from]})${help ? `${range}: ${d.label}. ${d.help}` : `: ${d.label}`}`;
}

/** The hole table, one size a line: what is in force, and which entries the design or the person set. */
function holeLines(o: ResolvedOptions | undefined): string[] {
  const out: string[] = [];
  for (const [key, t] of Object.entries(THREADS)) {
    const cells = (["clearance", "close", "tap", "insert"] as const)
      .map((fit) => optionDef(`holes.${key}.${fit}`))
      .filter((d): d is OptionDef => !!d)
      .map((d) => {
        const from = optionSource(o, d.id);
        return `${d.id.split(".")[2]} ${formatOption(d, optionValue(o, d.id)).replace(" mm", "")}${from === "built-in" ? "" : ` (${SOURCE_WORD[from]})`}`;
      });
    out.push(`- ${t.name} (holes.${key}.*): ${cells.join(", ")}`);
  }
  return out;
}

export function optionsText(o: ResolvedOptions | undefined, group?: OptionGroup, find?: string): string {
  const words = (find ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (d: OptionDef) => {
    const hay = `${d.id} ${d.label} ${d.section} ${d.help} ${d.usedBy.join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  };
  const parts: string[] = [];
  for (const g of GROUPS) {
    if (group && g.id !== group) continue;
    const defs = optionDefs().filter((d) => d.group === g.id && (!words.length || hit(d)));
    if (!defs.length) continue;
    const body = g.id === "holes" && !words.length ? holeLines(o) : defs.map((d) => line(d, o, !!group || words.length > 0));
    parts.push(`## ${g.label}\n${g.blurb}\n${body.join("\n")}`);
  }
  if (!parts.length) return `No option matches "${find}". Groups: ${GROUPS.map((g) => g.id).join(", ")}.`;
  const set = o ? Object.keys(o.design).length : 0;
  const mine = o ? Object.keys(o.user).length : 0;
  return `Options for the open design: ${set} set in its options block, ${mine} of the person's own defaults in force, the rest built in. Set one with set_option (scope "design" by default).\n\n${parts.join("\n\n")}`;
}

export type SetOptionPlan = { error: string } | { scope: "design"; next: string; summary: string } | { scope: "default"; table: Record<string, OptionValue>; summary: string };

/** Checks a set_option call and works out what it changes: the design's source, or the person's defaults. */
export function planSetOption(input: z.infer<typeof SetOptionInput>, source: string, user: Record<string, OptionValue>, hasDesign: boolean): SetOptionPlan {
  const { id, value } = input;
  const scope = input.scope ?? "design";
  if (value !== null) {
    const problem = optionProblem(id, value);
    if (problem) return { error: `${problem}. Read the options with get_options.` };
  } else if (!optionDef(id)) return { error: `${optionProblem(id, 0)}. Read the options with get_options.` };
  const summary = `Options: ${optionChangeText(id, value)}${scope === "default" ? " (your default)" : ""}`;
  if (scope === "default") {
    const table = { ...user };
    if (value === null) delete table[id];
    else table[id] = value;
    return { scope, table, summary };
  }
  if (!hasDesign) return { error: 'No design is open: set it as the person\'s default with scope "default", or open a design first.' };
  const next = setDesignOption(source, id, value);
  if (next === source) return { error: value === null ? `The design does not set ${id}: nothing to put back.` : `The design's options block already sets ${id} to that.` };
  return { scope, next, summary };
}
