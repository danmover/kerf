// The values Kerf builds and checks by that a person may want to change: the hole each screw size gets, the play in a
// modelled thread and the gaps a print keeps open, which screws to prefer, how closely each way of making holds its
// sizes, and the margins the checks judge by.
//
// Each has a built-in value. A person can set their own (Settings, kept on this device), and a design can set its own
// in an options block, read before anything else in it, so every hole and check in the design sees the same values in
// the app and in a headless check alike:
//
//   options {
//     holes.M3.clearance: 3.5
//     screws.head: "button"
//     tol.fdm: 0.2
//   }
//
// The design's value wins, then the person's, then the built-in one. Whatever reads a value takes it from the model's
// options (model.options), and a cache whose answer a value can change keys on `key`.

import { THREADS, type ThreadSpec } from "../library/standards";
import { PROCESSES, PROCESS_IDS } from "../mfg/profiles";

export type OptionValue = number | string;
export type OptionValues = Record<string, OptionValue>;

export type OptionGroup = "holes" | "fits" | "screws" | "tolerances" | "limits";

export interface OptionDef {
  id: string;
  group: OptionGroup;
  /** a heading inside the group */
  section: string;
  label: string;
  /** what it means and what changing it does, in a sentence or two */
  help: string;
  kind: "number" | "choice";
  /** shown after the value: "mm", "± mm", "× d", "%", "°", "×" */
  unit?: string;
  default: OptionValue;
  /** the default in words when it is worked out rather than fixed ("from the nozzle") */
  defaultText?: string;
  min?: number;
  max?: number;
  step?: number;
  choices?: { value: string; label: string }[];
  /** what reads it, in words */
  usedBy: string[];
  /** the findings whose verdict this value decides, so a finding can open its row: id prefixes, with * for one segment ("mfg:*:clearance") */
  findings?: string[];
}

export const GROUPS: { id: OptionGroup; label: string; blurb: string }[] = [
  { id: "holes", label: "Hole sizes", blurb: "The hole each screw size gets: hole(M3), hole(M3, fit: \"tap\"), screw bosses, mounting holes and what calc.fastener() asks for. Bought parts keep their own." },
  { id: "fits", label: "Gaps and fits", blurb: "The play Kerf leaves in a thread it models, and the narrowest gap each kind of print keeps open." },
  { id: "screws", label: "Screws", blurb: "Which screws Kerf and the AI prefer when they choose one, the safety factor on a joint's loads, and how much thread a screw needs in what it goes into." },
  { id: "tolerances", label: "Tolerances", blurb: "How closely each way of making holds its sizes, ± mm. They decide how deep two parts may be drawn into each other before it counts, the general tolerance on drawings, and how the make panel weighs precision." },
  { id: "limits", label: "Check limits", blurb: "The margins the checks judge by." },
];

const FITS = [
  { fit: "clearance", label: "Clearance", what: (n: string) => `The hole an ${n} screw passes through: hole(${n}) and hole(${n}, through: true), mounting holes, and the clearance calc.fastener() gives.` },
  { fit: "close", label: "Close", what: (n: string) => `A close-fit hole that locates an ${n} screw: hole(${n}, fit: "close").` },
  { fit: "tap", label: "Tap drill", what: (n: string) => `The drill for an ${n} thread tapped into the part: hole(${n}, fit: "tap"), and the pilot calc.fastener() gives for a tapped hole.` },
  { fit: "insert", label: "Insert hole", what: (n: string) => `The hole a heat-set ${n} insert is pressed into: hole(${n}, fit: "insert") and screw_boss(${n}).` },
] as const;

export type HoleFit = (typeof FITS)[number]["fit"];

const THREAD_FIELD: Record<HoleFit, "clearance" | "close" | "tap" | "insert_d"> = { clearance: "clearance", close: "close", tap: "tap", insert: "insert_d" };

const r2 = (x: number) => Math.round(x * 100) / 100;

function holeDefs(): OptionDef[] {
  const out: OptionDef[] = [];
  for (const [key, t] of Object.entries(THREADS)) {
    for (const f of FITS) {
      const v = t[THREAD_FIELD[f.fit]];
      if (!v) continue;
      // a clearance or insert hole is wider than the screw; a tap drill is between the thread's root and its outside
      const [min, max] = f.fit === "tap" ? [r2(0.6 * t.d), r2(t.d - 0.05)] : [r2(t.d + 0.05), r2(f.fit === "insert" ? 2.5 * t.d : 1.5 * t.d + 1)];
      out.push({
        id: `holes.${key}.${f.fit}`,
        group: "holes",
        section: "Metric screws",
        label: `${t.name} ${f.label.toLowerCase()}`,
        help: f.what(t.name),
        kind: "number",
        unit: "mm",
        default: v,
        min,
        max,
        step: 0.05,
        usedBy: f.fit === "insert" ? ["hole(fit: \"insert\")", "screw_boss()", "mount_holes()"] : f.fit === "tap" ? ["hole(fit: \"tap\")", "screw_boss(fit: \"tap\")", "mount_holes()", "calc.fastener()"] : ["hole()", "mount_holes()", "brackets", "calc.fastener()"],
      });
    }
  }
  return out;
}

/** Print-in-place gaps by printing process: what the process rules call `fuse`. FDM's follows the nozzle unless set. */
const PRINT_GAPS: { id: "fdm" | "sla" | "sls" | "metal_print"; v: number; text?: string }[] = [
  { id: "fdm", v: 0.3, text: "¾ of the nozzle, at least 0.3" },
  { id: "sla", v: 0.4 },
  { id: "sls", v: 0.5 },
  { id: "metal_print", v: 0.4 },
];

function fitDefs(): OptionDef[] {
  return [
    {
      id: "fits.thread_play",
      group: "fits",
      section: "Threads",
      label: "Thread play",
      help: "Radial play per side in a thread Kerf models (thread(), hole(M8, fit: \"thread\")) when the call does not give clearance:. 0 suits machined threads; printed ones want 0.15 to 0.25. It is held to a quarter of the pitch.",
      kind: "number",
      unit: "mm",
      default: 0.1,
      min: 0,
      max: 0.5,
      step: 0.05,
      usedBy: ["thread()", "hole(fit: \"thread\")"],
    },
    ...PRINT_GAPS.map(
      (g): OptionDef => ({
        id: `fits.gap.${g.id}`,
        group: "fits",
        section: "Print-in-place gaps",
        label: PROCESSES[g.id].label,
        help: `The narrowest gap between faces that a ${PROCESSES[g.id].label.replace(/^3D printing \((.*)\)$/, "$1")} print keeps open (print-in-place clearances, slots): narrower ones fuse shut and are flagged.${g.text ? " Left unset it is three quarters of the nozzle, and at least 0.3 mm." : ""}`,
        kind: "number",
        unit: "mm",
        default: g.v,
        ...(g.text ? { defaultText: g.text } : {}),
        min: 0.05,
        max: 2,
        step: 0.05,
        usedBy: ["making checks"],
        findings: ["mfg:*:clearance"],
      }),
    ),
  ];
}

const HEAD_CHOICES = [
  { value: "any", label: "Any (cheapest that passes)" },
  { value: "socket", label: "Socket head" },
  { value: "button", label: "Button head" },
  { value: "flat", label: "Countersunk" },
  { value: "low", label: "Low head" },
  { value: "pan", label: "Pan head" },
  { value: "hex", label: "Hex head" },
];

const GRADE_CHOICES = [
  { value: "any", label: "Any (cheapest that passes)" },
  { value: "A2-70", label: "Stainless A2-70 (304)" },
  { value: "A4-80", label: "Stainless A4-80 (316)" },
  { value: "8.8", label: "Steel 8.8, zinc plated" },
  { value: "10.9", label: "Steel 10.9, black" },
  { value: "12.9", label: "Steel 12.9, black oxide" },
];

function screwDefs(): OptionDef[] {
  const chooser = ["calc.fastener()", "automatic fastening"];
  return [
    { id: "screws.head", group: "screws", section: "What to prefer", label: "Head", help: "The head Kerf and the AI prefer when a joint does not name one. Another is still used where this one does not fit or pass, or where a joint asks for flush or countersunk screws.", kind: "choice", default: "any", choices: HEAD_CHOICES, usedBy: chooser },
    { id: "screws.grade", group: "screws", section: "What to prefer", label: "Grade", help: "The material and grade preferred when a joint does not name one. Outdoor and marine joints still get stainless.", kind: "choice", default: "any", choices: GRADE_CHOICES, usedBy: chooser },
    { id: "screws.factor", group: "screws", section: "Strength", label: "Safety factor", help: "What a joint's stated loads are multiplied by before a screw is chosen to carry them, when the joint does not give factor:. A screw given a load: is warned about when it carries less than this many times it.", kind: "number", unit: "×", default: 2, min: 1, max: 6, step: 0.25, usedBy: ["calc.fastener()", "screw strength checks"], findings: ["fasten:load:"] },
    { id: "screws.engage_strong", group: "screws", section: "Thread engaged", label: "In strong metal", help: "Thread a screw needs in a tapped hole in steel, titanium and other metals of 350 MPa or more, as a multiple of its diameter.", kind: "number", unit: "× d", default: 1, min: 0.5, max: 3, step: 0.1, usedBy: [...chooser, "screw checks"], findings: ["fasten:short:"] },
    { id: "screws.engage_soft", group: "screws", section: "Thread engaged", label: "In aluminium and brass", help: "Thread a screw needs in a tapped hole in aluminium, brass and other metals under 350 MPa, as a multiple of its diameter.", kind: "number", unit: "× d", default: 1.5, min: 0.5, max: 4, step: 0.1, usedBy: [...chooser, "screw checks"], findings: ["fasten:short:"] },
    { id: "screws.engage_plastic", group: "screws", section: "Thread engaged", label: "In tapped plastic", help: "Thread a screw needs in a hole tapped in plastic or composite, as a multiple of its diameter.", kind: "number", unit: "× d", default: 2, min: 1, max: 5, step: 0.1, usedBy: [...chooser, "screw checks"], findings: ["fasten:short:"] },
  ];
}

function toleranceDefs(): OptionDef[] {
  const used = ["overlap checks", "drawings", "the make panel", "mfg.*().tolerance"];
  return [
    ...PROCESS_IDS.map(
      (id): OptionDef => ({
        id: `tol.${id}`,
        group: "tolerances",
        section: "Made parts",
        label: PROCESSES[id].label,
        help: "How far a part made this way may be from its drawing. Two parts may be drawn a share of the looser one's tolerance into each other and only touch (see Check limits). A drawing states it as the general tolerance unless the process has an ISO class.",
        kind: "number",
        unit: "± mm",
        default: PROCESSES[id].tolerance,
        min: 0.005,
        max: 3,
        step: 0.005,
        usedBy: used,
        findings: ["int:"],
      }),
    ),
    { id: "tol.bought", group: "tolerances", section: "Other parts", label: "Bought parts", help: "How far a bought part's faces may be from its model: screws, bearings, circuit boards, imported parts.", kind: "number", unit: "± mm", default: 0.05, min: 0.005, max: 1, step: 0.005, usedBy: ["overlap checks"], findings: ["int:"] },
    { id: "tol.unsaid", group: "tolerances", section: "Other parts", label: "Made, no process named", help: "The same for a made part that does not say how it is made.", kind: "number", unit: "± mm", default: 0.1, min: 0.005, max: 2, step: 0.005, usedBy: ["overlap checks"], findings: ["int:"] },
  ];
}

function limitDefs(): OptionDef[] {
  return [
    { id: "limits.clash_depth", group: "limits", section: "Parts that overlap", label: "Clash depth", help: "Two parts drawn deeper into each other than this do not go together however they are made.", kind: "number", unit: "mm", default: 0.12, min: 0.02, max: 2, step: 0.01, usedBy: ["overlap checks", "motion sweep"], findings: ["int:"] },
    { id: "limits.touch_share", group: "limits", section: "Parts that overlap", label: "Touching", help: "An overlap shallower than this share of the looser part's tolerance only touches: nothing is read into it. Deeper, up to the clash depth, is a tight spot.", kind: "number", unit: "%", default: 40, min: 5, max: 100, step: 5, usedBy: ["overlap checks", "motion sweep"], findings: ["int:"] },
    { id: "limits.supply_draw", group: "limits", section: "Power", label: "Supply or regulator", help: "A supply or regulator is warned about past this share of its rated current: near its limit it runs hot and sags.", kind: "number", unit: "%", default: 80, min: 30, max: 100, step: 5, usedBy: ["power budget"], findings: ["erc:budget:"] },
    { id: "limits.battery_draw", group: "limits", section: "Power", label: "Battery", help: "A battery (or its plug) is warned about past this share of its continuous rating.", kind: "number", unit: "%", default: 90, min: 30, max: 100, step: 5, usedBy: ["power budget"], findings: ["erc:budget:"] },
    { id: "limits.fuse_load", group: "limits", section: "Power", label: "Fuse in normal use", help: "A fuse is warned about when what flows through it in normal running passes this share of its rating: in a warm box it may blow on a long run.", kind: "number", unit: "%", default: 90, min: 50, max: 100, step: 5, usedBy: ["fuse checks"], findings: ["erc:fuse-load:"] },
    { id: "limits.safety", group: "limits", section: "Strength", label: "Safety factor", help: "The lowest safety factor a strength analysis (and a drivetrain's) wants when it does not give safety:. Drops and shaking keep 1.5.", kind: "number", unit: "×", default: 2, min: 1, max: 10, step: 0.1, usedBy: ["strength analyses", "studies"] },
    { id: "limits.buckling_safety", group: "limits", section: "Strength", label: "Buckling factor", help: "The lowest buckling factor a buckling analysis wants when it does not give buckling_safety:. Buckling is sensitive to small imperfections, so it is larger than a strength factor.", kind: "number", unit: "×", default: 3, min: 1, max: 20, step: 0.5, usedBy: ["buckling analyses"] },
    { id: "limits.tip_tilt", group: "limits", section: "Standing", label: "Tilt it takes", help: "Something that stands on its own should not tip over when tilted this far, or pushed as hard.", kind: "number", unit: "°", default: 10, min: 1, max: 45, step: 1, usedBy: ["tip-over check"], findings: ["tip:"] },
  ];
}

let defs: OptionDef[] | null = null;
let byId: Map<string, OptionDef> | null = null;

/** Every option, in the order the window shows them. Built on first use: the process table it reads imports a lot. */
export function optionDefs(): OptionDef[] {
  if (!defs) {
    defs = [...holeDefs(), ...fitDefs(), ...screwDefs(), ...toleranceDefs(), ...limitDefs()];
    byId = new Map(defs.map((d) => [d.id, d]));
  }
  return defs;
}

export function optionDef(id: string): OptionDef | undefined {
  if (!byId) optionDefs();
  return byId!.get(id);
}

/** A value with its unit, the way the window and replies show it: "3.4 mm", "±0.1 mm", "1.5 × d", "90 %", "Button head". */
export function formatOption(d: OptionDef, v: OptionValue): string {
  if (d.kind === "choice") return d.choices?.find((c) => c.value === v)?.label ?? String(v);
  const n = typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : String(v);
  switch (d.unit) {
    case "± mm":
      return `±${n} mm`;
    case "×":
      return `${n}×`;
    case "°":
      return `${n}°`;
    case undefined:
      return n;
    default:
      return `${n} ${d.unit}`;
  }
}

/** Why a value cannot be set (an unknown name, a word where a number goes, out of range), or null when it can. */
export function optionProblem(id: string, value: unknown): string | null {
  const d = optionDef(id);
  if (!d) {
    const near = nearestOption(id);
    return `${id} is not an option Kerf has${near ? ` (did you mean ${near}?)` : ""}`;
  }
  if (d.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${id} is a number${d.unit ? ` in ${d.unit}` : ""}, like ${id}: ${d.default}`;
    if (d.min !== undefined && value < d.min - 1e-9) return `${id} must be at least ${formatOption(d, d.min)}`;
    if (d.max !== undefined && value > d.max + 1e-9) return `${id} must be at most ${formatOption(d, d.max)}`;
    return null;
  }
  if (typeof value !== "string" || !d.choices!.some((c) => c.value === value)) return `${id} is one of ${d.choices!.map((c) => `"${c.value}"`).join(", ")}`;
  return null;
}

/** The option whose name is closest to a mistyped one: same group and field with a different size, or one letter out. */
function nearestOption(id: string): string | undefined {
  const all = optionDefs();
  const lower = id.toLowerCase();
  const same = all.find((d) => d.id.toLowerCase() === lower);
  if (same) return same.id;
  const dist = (a: string, b: string) => {
    const m = a.length;
    const n = b.length;
    if (Math.abs(m - n) > 2) return 3;
    const row = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= n; j++) {
        const cur = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return row[n];
  };
  let best: string | undefined;
  let bestD = 3;
  for (const d of all) {
    const k = dist(lower, d.id.toLowerCase());
    if (k < bestD) {
      bestD = k;
      best = d.id;
    }
  }
  return best;
}

/** The options in force for one design: the design's own and the person's, over the built-in values. */
export interface ResolvedOptions {
  /** every value that is set, by id (the design's over the person's): what readers look up */
  values: OptionValues;
  /** set by the design's options block */
  design: OptionValues;
  /** the person's own defaults that the design does not override */
  user: OptionValues;
  /** the values set, as text, for cache keys: "" when everything is built-in */
  key: string;
}

export const NO_OPTIONS: ResolvedOptions = { values: {}, design: {}, user: {}, key: "" };

/** Keeps the valid entries of a table of values (a person's saved defaults, a message from another thread). */
export function cleanOptionValues(v: unknown): OptionValues {
  const out: OptionValues = {};
  if (!v || typeof v !== "object") return out;
  for (const [id, x] of Object.entries(v as Record<string, unknown>)) if (!optionProblem(id, x)) out[id] = x as OptionValue;
  return out;
}

export function resolveOptions(design: OptionValues = {}, user: OptionValues = {}): ResolvedOptions {
  const values: OptionValues = { ...user, ...design };
  const ids = Object.keys(values).sort();
  if (!ids.length) return NO_OPTIONS;
  const mine: OptionValues = {};
  for (const id of Object.keys(user)) if (!(id in design)) mine[id] = user[id];
  return { values, design, user: mine, key: ids.map((id) => `${id}=${values[id]}`).join(";") };
}

/** The value in force: the design's, the person's, else the built-in one. */
export function optionValue(o: ResolvedOptions | null | undefined, id: string): OptionValue {
  const v = o?.values[id];
  if (v !== undefined) return v;
  const d = optionDef(id);
  if (!d) throw new Error(`unknown option ${id}`);
  return d.default;
}

export function optNum(o: ResolvedOptions | null | undefined, id: string): number {
  const v = optionValue(o, id);
  return typeof v === "number" ? v : Number(v);
}

export function optStr(o: ResolvedOptions | null | undefined, id: string): string {
  return String(optionValue(o, id));
}

/** Whether a value is set by the design or the person (an option whose built-in value is worked out, like FDM's gap). */
export function optionSet(o: ResolvedOptions | null | undefined, id: string): boolean {
  return !!o && id in o.values;
}

/** Where the value in force comes from. */
export function optionSource(o: ResolvedOptions | null | undefined, id: string): "design" | "user" | "built-in" {
  if (o && id in o.design) return "design";
  if (o && id in o.user) return "user";
  return "built-in";
}

/** The options whose values decide a finding's verdict (an overlap's, a power budget's), most specific first. */
export function optionsForFinding(findingId: string): OptionDef[] {
  const out: OptionDef[] = [];
  for (const d of optionDefs()) {
    if (d.findings?.some((pat) => matchesPattern(findingId, pat))) out.push(d);
  }
  return out;
}

function matchesPattern(id: string, pat: string): boolean {
  if (!pat.includes("*")) return id.startsWith(pat);
  const re = new RegExp(`^${pat.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^:]+")}`);
  return re.test(id);
}

// ---- the person's own defaults, for evaluations that are not handed them ----

let userTable: OptionValues = {};

/** The person's own defaults (Settings): every evaluation in this thread that is not given its own reads them. */
export function setUserOptions(table: OptionValues) {
  userTable = table;
}

export function userOptions(): OptionValues {
  return userTable;
}

// ---- hole sizes ----

const KEY_OF = new Map(Object.entries(THREADS).map(([k, t]) => [t.name, k]));

/** The thread with the holes it gets in this design: clearance, close, tap drill and insert hole as the options set them. */
export function holeSizes(t: ThreadSpec, o: ResolvedOptions | null | undefined): ThreadSpec {
  if (!o || o === NO_OPTIONS || !Object.keys(o.values).length) return t;
  const key = KEY_OF.get(t.name);
  if (!key) return t;
  let out: ThreadSpec | null = null;
  for (const f of FITS) {
    const v = o.values[`holes.${key}.${f.fit}`];
    if (typeof v !== "number") continue;
    out ??= { ...t };
    out[THREAD_FIELD[f.fit]] = v;
  }
  return out ?? t;
}

/** The play a modelled thread gets when its call gives none, held to a quarter of the pitch. */
export function threadPlay(o: ResolvedOptions | null | undefined, pitch: number): number {
  const v = optNum(o, "fits.thread_play");
  return Math.min(v, Math.floor(pitch * 0.25 * 1000) / 1000);
}
