// The bar over the 3D view: the tools for what you are doing, in modes (Design, Sketch, Assemble, Wire, Inspect,
// Simulate, Make), each named, with its key. This file is what the bar holds and how it lays it out; the bar itself
// is ui/toolbar/ToolBar.tsx and what each tool does is ui/toolbar/barTools.tsx. The person's own bar (tools taken
// off and put back, moved, pinned, its size) is kept with each task layout (app/panels.ts).
//
// Every tool is reached in two clicks or one key: its mode, then the tool; or its key. A tool that shares a button
// with others (a flyout, which shows the one used last) has a key of its own, as the sketch tools do.

import { create } from "zustand";

export type Mode = "design" | "sketch" | "assemble" | "wire" | "inspect" | "simulate" | "make";

export const MODES: readonly { id: Mode; label: string; hint: string }[] = [
  { id: "design", label: "Design", hint: "Make and change parts: boxes, holes, fillets, shells, moving and copying" },
  { id: "sketch", label: "Sketch", hint: "Draw a profile on a face or a plane, then extrude or revolve it" },
  { id: "assemble", label: "Assemble", hint: "Fit parts together: mates, how each goes on, the exploded view and the assembly" },
  { id: "wire", label: "Wire", hint: "Cables, plugs, the schematic and the electronics" },
  { id: "inspect", label: "Inspect", hint: "Look inside and measure: section, x-ray, isolate, measure, dimensions" },
  { id: "simulate", label: "Simulate", hint: "Try it out: the mechanism, gravity, simulations, analyses and checks" },
  { id: "make", label: "Make", hint: "Drawings, machining, print plates, how each part is made, the parts list" },
];
export const MODE_IDS = MODES.map((m) => m.id);

/** Where a tool can be used: only outside a sketch, only inside one, or anywhere. */
export type Where = "model" | "sketch" | "any";

export interface BarToolDef {
  id: string;
  label: string;
  /** one line: what it does */
  hint: string;
  /** the modes whose bar it is on, its own first */
  modes: readonly Mode[];
  /** a run of tools on a mode's bar, between dividers */
  section: string;
  /** tools of one group share a button, which shows the one used last; the others are in its flyout */
  group?: string;
  /** the key command (app/keymap.ts) that runs it */
  key?: string;
  /** the key a sketch takes for it (the sketch reads its own keys) */
  sketchKey?: string;
  where: Where;
  /** it asks Claude */
  ai?: boolean;
  /** one of the view's own controls, at the end of every mode's bar */
  view?: boolean;
}

const D = (id: string, label: string, hint: string, modes: readonly Mode[], section: string, more: Partial<BarToolDef> = {}): BarToolDef => ({ id, label, hint, modes, section, where: "any", ...more });
const SK = (id: string, label: string, hint: string, sketchKey: string, section: string, group?: string): BarToolDef => ({ id, label, hint, modes: ["sketch"], section, sketchKey, where: "sketch", group });

export const BAR_TOOLS: readonly BarToolDef[] = [
  // ---- design ----
  D("sketch.new", "Sketch", "New sketch: click a face or a plane to draw a profile on, then extrude or revolve it", ["design", "sketch"], "make", { key: "tool.sketch", where: "model" }),
  D("box", "Box", "Add a box: on the face you click, or as a new part", ["design"], "make", { group: "solid", key: "tool.box", where: "model" }),
  D("cylinder", "Cylinder", "Add a cylinder: on the face you click, or as a new part", ["design"], "make", { group: "solid", key: "tool.cylinder", where: "model" }),
  D("hole", "Hole", "Drill a hole where you click: screw sizes, clearance, tapped or for an insert", ["design"], "make", { key: "tool.hole", where: "model" }),
  D("fillet", "Fillet", "Round edges: the one you click, or a set", ["design"], "edges", { group: "edge", key: "tool.fillet", where: "model" }),
  D("chamfer", "Chamfer", "Bevel edges: the one you click, or a set", ["design"], "edges", { group: "edge", key: "tool.chamfer", where: "model" }),
  D("shell", "Shell", "Hollow a part out, leaving a face open", ["design"], "edges", { key: "tool.shell", where: "model" }),
  D("move", "Move", "Move the selected parts", ["design"], "arrange", { group: "place", key: "tool.move", where: "model" }),
  D("rotate", "Turn", "Turn the selected parts where they are", ["design"], "arrange", { group: "place", key: "tool.rotate", where: "model" }),
  D("copy", "Copy", "Copy the selected parts", ["design"], "arrange", { group: "copies", key: "tool.copy", where: "model" }),
  D("pattern", "Pattern", "Copies of the selected parts in a row or round an axis", ["design"], "arrange", { group: "copies", key: "tool.pattern", where: "model" }),
  D("mirror", "Mirror", "The other hand of the selected part, linked so it follows every change", ["design"], "arrange", { group: "copies", key: "tool.mirror", where: "model" }),
  D("handles", "Handles", "Handles on a selected part: pull its sizes, slide it along X, Y or Z, turn it", ["design"], "arrange", { key: "handles", where: "model" }),
  D("subtract", "Cut out", "Cut another part out of the selected one where it sits: a pocket for a magnet, a hole for a plug", ["design"], "remove", { key: "tool.subtract", where: "model" }),
  D("delete", "Delete", "Delete the selected parts", ["design"], "remove", { key: "tool.delete", where: "model" }),
  D("fixup", "Fix it up", "Claude makes what you modelled fit, hold together and pass the checks, keeping your shapes", ["design"], "claude", { ai: true, where: "model" }),
  D("buildable", "Buildable", "Claude makes it a real product: fasteners and fits, processes you have, wiring, assembly and a parts list", ["design"], "claude", { ai: true, where: "model" }),

  // ---- sketch: drawing, then changing what is drawn, then the solid ----
  SK("sk.select", "Select", "Click or box-select geometry; drag points and curves and the constraints keep holding", "V", "draw"),
  SK("sk.line", "Line", "Click points for connected lines; type a length, Tab, then an angle", "L", "draw"),
  SK("sk.rect", "Rectangle", "Click two corners; type the width, Tab, then the height", "R", "draw", "rect"),
  SK("sk.crect", "Centre rect", "Click the centre, then a corner", "R", "draw", "rect"),
  SK("sk.rect3", "3-point rect", "Click two corners along one side at any angle, then a point for the width", "R", "draw", "rect"),
  SK("sk.circle", "Circle", "Click the centre, then the radius; type a diameter for an exact size", "C", "draw", "round"),
  SK("sk.ellipse", "Ellipse", "Click the centre, the end of one axis, then a point for the other", "C", "draw", "round"),
  SK("sk.arc", "Arc", "Click the start, the end, then a point it passes through", "A", "draw", "curve"),
  SK("sk.spline", "Spline", "Click the points a smooth curve passes through", "S", "draw", "curve"),
  SK("sk.slot", "Slot", "Click the two centres, then the width", "O", "draw", "shape"),
  SK("sk.polygon", "Polygon", "Click the centre, then a corner; type the number of sides first", "H", "draw", "shape"),
  SK("sk.point", "Point", "Click to place a reference point", "P", "draw", "shape"),
  SK("sk.text", "Text", "Click where the words go and type them: letters you can extrude or cut", "X", "draw", "shape"),
  SK("sk.dimension", "Dimension", "Size one item, or two against each other; type a value or a formula like w / 2", "D", "draw"),
  SK("sk.trim", "Trim", "Click the piece of a curve to cut away, back to where others cross it", "T", "modify", "cut"),
  SK("sk.extend", "Extend", "Click near a loose end to run it on to the next curve", "E", "modify", "cut"),
  SK("sk.fillet", "Fillet", "Click corners to round them; drag one to size it, or type the radius first", "B", "modify", "corner"),
  SK("sk.chamfer", "Chamfer", "Click corners to cut them off; drag one to size it, or type the distance first", "B", "modify", "corner"),
  SK("sk.offset", "Offset", "A copy of a chain a set distance to one side, that keeps its distance", "F", "modify"),
  SK("sk.mirror", "Mirror", "Mirror what is selected across a line or an axis", "M", "modify", "repeat"),
  SK("sk.pattern", "Pattern", "Repeat what is selected in a row or a ring", "K", "modify", "repeat"),
  SK("sk.project", "Project", "Bring a part's face edges into the sketch, to draw from", "J", "modify", "bring"),
  SK("sk.insert", "DXF", "Insert a DXF drawing: its lines, arcs and curves, joined and fixed where they were drawn", "I", "modify", "bring"),
  SK("sk.construction", "Construction", "Draw construction geometry: lines to measure from that make no solid", "G", "finish"),
  D("sk.extrude", "Extrude", "Extrude or revolve the closed outline into a solid", ["sketch"], "finish", { where: "sketch" }),
  D("sketch.finish", "Finish", "Finish the sketch and go back to the model", ["sketch"], "finish", { where: "sketch", sketchKey: "Enter" }),

  // ---- assemble ----
  D("mate", "Mate", "Click a face, hole or corner on the part that moves, then one on the part it meets", ["assemble"], "fit", { key: "tool.mate", where: "model" }),
  D("fitting", "How it fits", "How each part goes on and what keeps it there, played on the model", ["assemble"], "fit", { where: "model" }),
  D("groups", "Groups", "Show one group of parts on its own", ["assemble", "inspect"], "fit", { where: "model" }),
  D("explode", "Explode", "Take it apart along the way each part comes off", ["assemble", "inspect"], "motion", { key: "explode", where: "model" }),
  D("assembly", "Assembly", "Watch the parts go together in the order they fit", ["assemble"], "motion", { key: "assembly", where: "model" }),
  D("play", "Run", "Run the mechanism", ["assemble", "simulate"], "motion", { key: "play", where: "model" }),
  D("letgo", "Let go", "Gravity on, hands off: whatever is not held falls", ["assemble", "simulate"], "motion", { key: "letgo", where: "model" }),

  // ---- wire ----
  D("wiring", "Wiring", "Every cable and plug on the model", ["wire"], "wires", { key: "wiring", where: "model" }),
  D("wires", "Wire list", "The wiring tab: each cable, its ends, lengths and what to buy", ["wire"], "wires"),
  D("schematic", "Schematic", "The circuit drawn as a schematic", ["wire"], "wires"),
  D("electronics", "Electronics", "The electronics: boards, power, what each pin does", ["wire"], "wires"),

  // ---- inspect ----
  D("section", "Section", "Cut through the model on a plane; drag its arrow to slide it", ["inspect"], "cut", { key: "section", where: "model" }),
  D("xray", "X-ray", "See through the parts to what is inside", ["inspect"], "cut", { key: "xray", where: "model" }),
  D("isolate", "Isolate", "Show only the selected parts", ["inspect"], "cut", { key: "isolate", where: "model" }),
  D("measure", "Measure", "Measure faces, edges and corners", ["inspect"], "measure", { key: "measure", where: "model" }),
  D("pmi", "Dimensions", "Drawing dimensions, fits and tolerances on the 3D model", ["inspect"], "measure", { where: "model" }),
  D("filter", "Pick", "What a click picks: parts, faces, edges or corners, and saved sets", ["inspect"], "pick", { key: "filter.next", where: "model" }),
  D("boxselect", "Box select", "Dragging draws a box that picks what it covers", ["inspect"], "pick", { key: "box", where: "model" }),
  D("markup", "Draw", "Draw on the view for Claude", ["inspect"], "pick", { key: "markup", where: "model" }),

  // ---- simulate ----
  D("sims", "Simulations", "Scenarios run in time: the motion, forces and power over a run", ["simulate"], "study"),
  D("analyses", "Analyses", "Strength, heat, airflow, vibration and the other analyses", ["simulate"], "study"),
  D("analysis.add", "Add analysis", "Claude sets one up from how the design is used: strength, fatigue, drop, heat, airflow and more", ["simulate"], "study", { ai: true }),
  D("checks", "Checks", "Every check on the design: what passes, what fails and why", ["simulate"], "study"),

  // ---- make ----
  D("drawings", "Drawings", "Dimensioned drawings of each part and the assembly", ["make"], "docs", { key: "drawings" }),
  D("made", "How it's made", "How each part is made: printing, machining, cutting, bending", ["make"], "make"),
  D("cam", "Machining", "Toolpaths for milling a part, with the time and the code", ["make"], "make", { where: "model" }),
  D("plates", "Print plates", "Every printed part laid out on plates for your printer", ["make"], "make"),
  D("bom", "Parts list", "Every part to make and to buy, with prices and where to buy", ["make"], "make"),
  D("film", "Film", "A film of the design: turntables, the build, exploded views", ["make"], "docs"),
  D("export", "Export", "STEP, STL, 3MF, drawings, the parts list and the whole project", ["make"], "docs"),

  // ---- the view, on every bar ----
  D("camera", "View", "Look from the front, top, side or at an angle (1 to 4)", MODE_IDS, "view", { view: true }),
  D("fit", "Fit", "Fit the model in view", MODE_IDS, "view", { key: "fit", view: true }),
  D("look", "Look", "Lighting, sun, your own lights, quality, grid and edges", MODE_IDS, "view", { key: "lighting.next", view: true }),
  D("photoreal", "Photoreal", "The photoreal view", MODE_IDS, "view", { key: "photoreal", view: true }),
  D("turntable", "Turntable", "Turn the model slowly round", MODE_IDS, "view", { key: "turntable", view: true }),
];

export const BAR_BY_ID = new Map(BAR_TOOLS.map((t) => [t.id, t]));

// ---------- the person's own bar ----------

export type BarSize = "compact" | "normal" | "touch";

/** How a task's bar is set out: tools taken off it, each mode's order, the ones pinned to every mode, its size. */
export interface BarSetup {
  size: BarSize;
  hidden: string[];
  pinned: string[];
  order: Partial<Record<Mode, string[]>>;
}

export const DEFAULT_BAR: BarSetup = { size: "normal", hidden: [], pinned: [], order: {} };

/** A stored bar made safe: known tools only, each once, at most 12 pinned. */
export function cleanBar(raw: unknown): BarSetup {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_BAR, order: {} };
  const r = raw as Partial<BarSetup>;
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && BAR_BY_ID.has(x)))] : []);
  const order: Partial<Record<Mode, string[]>> = {};
  for (const m of MODE_IDS) {
    const o = ids((r.order as Record<string, unknown> | undefined)?.[m]).filter((id) => BAR_BY_ID.get(id)!.modes.includes(m));
    if (o.length) order[m] = o;
  }
  return { size: r.size === "compact" || r.size === "touch" ? r.size : "normal", hidden: ids(r.hidden), pinned: ids(r.pinned).slice(0, 12), order };
}

// ---------- laying a bar out ----------

export interface BarContext {
  /** a sketch is open */
  inSketch: boolean;
  /** parts selected */
  parts: number;
  /** edges picked (the selection filter on edges) */
  edges: number;
}

export type BarItem = { kind: "tool"; id: string } | { kind: "group"; group: string; ids: string[]; top: string } | { kind: "sep"; section: string };

/** A mode's tools in the person's order: their own order first, then the rest as Kerf sets them out. */
export function modeTools(mode: Mode, setup: BarSetup = DEFAULT_BAR): BarToolDef[] {
  const own = BAR_TOOLS.filter((t) => t.modes.includes(mode) && !t.view);
  const first = (setup.order[mode] ?? []).map((id) => own.find((t) => t.id === id)).filter((t): t is BarToolDef => !!t);
  return [...first, ...own.filter((t) => !first.includes(t))];
}

const usable = (t: BarToolDef, ctx: BarContext) => t.where === "any" || (t.where === "sketch") === ctx.inSketch;

/**
 * What a mode's bar shows, start to end: the pinned tools, then the mode's sections in turn (the ones about what is
 * picked first: parts selected bring moving and copying forward, edges picked bring fillets), a group's tools on one
 * button with the one used last on top. The view's own controls come after (viewTools).
 */
export function barItems(mode: Mode, ctx: BarContext, setup: BarSetup = DEFAULT_BAR, last: Record<string, string> = {}): BarItem[] {
  const hidden = new Set(setup.hidden);
  const pinned = setup.pinned.map((id) => BAR_BY_ID.get(id)).filter((t): t is BarToolDef => !!t && !t.view && usable(t, ctx) && !hidden.has(t.id));
  const tools = modeTools(mode, setup).filter((t) => usable(t, ctx) && !hidden.has(t.id) && !pinned.includes(t));
  // the sections in the order the tools come, with what the selection is about first
  const sections: string[] = [];
  for (const t of tools) if (!sections.includes(t.section)) sections.push(t.section);
  const forward = mode === "design" && !ctx.inSketch ? (ctx.edges > 0 ? ["edges"] : ctx.parts > 0 ? ["arrange", "remove"] : []) : [];
  const order = [...forward.filter((s) => sections.includes(s)), ...sections.filter((s) => !forward.includes(s))];
  const out: BarItem[] = [];
  const put = (list: BarToolDef[], section: string) => {
    const seen = new Set<string>();
    for (const t of list) {
      if (!t.group) {
        out.push({ kind: "tool", id: t.id });
        continue;
      }
      if (seen.has(t.group)) continue;
      seen.add(t.group);
      const ids = list.filter((x) => x.group === t.group).map((x) => x.id);
      if (ids.length === 1) out.push({ kind: "tool", id: ids[0] });
      else out.push({ kind: "group", group: t.group, ids, top: ids.includes(last[t.group]) ? last[t.group] : ids[0] });
    }
    if (list.length && out.length && out[out.length - 1].kind !== "sep") out.push({ kind: "sep", section });
  };
  if (pinned.length) put(pinned, "pinned");
  for (const s of order) put(tools.filter((t) => t.section === s), s);
  if (out.length && out[out.length - 1].kind === "sep") out.pop();
  return out;
}

/** The view's controls, at the end of every bar. */
export function viewTools(setup: BarSetup = DEFAULT_BAR): string[] {
  return BAR_TOOLS.filter((t) => t.view && !setup.hidden.includes(t.id)).map((t) => t.id);
}

/**
 * How a tool is reached on Kerf's own bar: the fewest clicks from any mode (its mode, then the tool; or the tool
 * alone when the view's controls or a pin put it on every bar), and whether a key runs it. A tool in a flyout counts
 * three clicks (mode, flyout, tool), since which one shows on its button depends on the last used.
 */
export function reachOf(id: string, keyed: (command: string) => boolean, setup: BarSetup = DEFAULT_BAR): { clicks: number; key: boolean } {
  const t = BAR_BY_ID.get(id);
  if (!t) return { clicks: Infinity, key: false };
  const key = !!t.sketchKey || (!!t.key && keyed(t.key));
  if (t.view || setup.pinned.includes(id)) return { clicks: 1, key };
  const ctx: BarContext = { inSketch: t.where === "sketch", parts: 0, edges: 0 };
  let clicks = Infinity;
  for (const m of t.modes) {
    const items = barItems(m, ctx, setup);
    if (items.some((i) => i.kind === "tool" && i.id === id)) clicks = Math.min(clicks, 2);
    else if (items.some((i) => i.kind === "group" && i.ids.includes(id))) clicks = Math.min(clicks, 3);
  }
  return { clicks, key };
}

// ---------- the next step ----------

export interface NextContext extends BarContext {
  /** the sketch has a closed outline to extrude */
  closedOutline: boolean;
  /** the extrude panel is open */
  extruding: boolean;
  /** faces picked */
  faces: number;
  /** the tool used last */
  last: string | null;
  /** the tool the next step of Claude's plan names (toolFromText), if any */
  plan?: string | null;
}

/** What usually comes after each tool, until the person's own habits say otherwise. */
const AFTER: Record<string, string> = {
  box: "fillet",
  cylinder: "hole",
  hole: "pattern",
  fillet: "shell",
  chamfer: "shell",
  shell: "hole",
  move: "mate",
  copy: "move",
  pattern: "fillet",
  mirror: "move",
  subtract: "fillet",
  "sketch.new": "sk.line",
  "sk.extrude": "fillet",
  mate: "fitting",
  section: "measure",
  measure: "pmi",
  drawings: "export",
};

/** Habits: how often each tool came after each other one (counts kept small). */
export type Habits = Record<string, Record<string, number>>;

/**
 * The tool that usually comes next, for the slot at the end of the bar: what the picks call for first (a closed
 * sketch outline: Extrude; edges: Fillet; a face: a hole or a sketch on it; parts: move them), then what the person
 * most often used after the last tool, then what usually follows it. Null when there is nothing to offer.
 */
export function nextStep(ctx: NextContext, habits: Habits = {}): string | null {
  const ok = (id: string | undefined | null) => {
    const t = id ? BAR_BY_ID.get(id) : undefined;
    return t && usable(t, ctx) && id !== ctx.last ? id! : null;
  };
  if (ctx.inSketch) {
    if (ctx.closedOutline && !ctx.extruding) return "sk.extrude";
  } else {
    if (ctx.edges > 0) return ok(habitAfter(habits, "edges", ["fillet", "chamfer"]) ?? "fillet");
    if (ctx.faces > 0) return ok(habitAfter(habits, "face", ["hole", "sketch.new", "box", "cylinder"]) ?? "hole");
    if (ctx.parts > 1) return ok(habitAfter(habits, "parts2", ["mate", "subtract", "move"]) ?? "mate");
  }
  if (ok(ctx.plan)) return ctx.plan!;
  if (ctx.last) {
    const h = habitAfter(habits, ctx.last);
    if (ok(h)) return h;
    if (ok(AFTER[ctx.last])) return AFTER[ctx.last];
  }
  if (!ctx.inSketch && ctx.parts === 1) return ok(habitAfter(habits, "parts1", ["move", "copy", "fillet", "hole"]) ?? "move");
  return null;
}

/** Words in a step of Claude's plan, and the tool that does it (the first that matches). */
const PLAN_WORDS: [RegExp, string][] = [
  [/\bfillet|\bround (off |over )?(the |its )?(edges|corners)/i, "fillet"],
  [/\bchamfer|\bbevel/i, "chamfer"],
  [/\bshell\b|\bhollow/i, "shell"],
  [/\bholes?\b|\bdrill|\bcounterbore|\bcountersink/i, "hole"],
  [/\bpattern|\barray\b/i, "pattern"],
  [/\bmirror/i, "mirror"],
  [/\bcut (it )?out|\bsubtract|\bpocket/i, "subtract"],
  [/\bsketch|\bprofile\b/i, "sketch.new"],
  [/\bmate\b|\bmates\b|\bfasten|\bjoin (the )?parts/i, "mate"],
  [/\bwir(e|es|ing)\b|\bcables?\b/i, "wiring"],
  [/\bsimulat/i, "sims"],
  [/\banaly[sz]/i, "analyses"],
  [/\bsection\b/i, "section"],
  [/\bmeasure/i, "measure"],
  [/\bdrawings?\b/i, "drawings"],
  [/\btoolpaths?|\bmachin(e|ing)\b|\bcnc\b|\bmill(ing)?\b/i, "cam"],
  [/\bprint plates?|\bslice\b/i, "plates"],
  [/\bparts list|\bbom\b|\bwhere to buy/i, "bom"],
  [/\bexport/i, "export"],
  [/\bmove\b|\bposition\b/i, "move"],
];

/** The tool a step of Claude's plan is about, from its words ("Fillet the lid's edges": fillet), or null. */
export function toolFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const [re, id] of PLAN_WORDS) if (re.test(text)) return id;
  return null;
}

/** The mode a task layout (app/panels.ts) works in. */
export function modeForTask(task: string): Mode {
  return task === "simulate" ? "simulate" : task === "wire" ? "wire" : task === "make" ? "make" : "design";
}

/** The tool most often used after `from` (among `among`, if given), from at least two uses. */
function habitAfter(habits: Habits, from: string, among?: string[]): string | null {
  const row = habits[from];
  if (!row) return null;
  let best: string | null = null;
  for (const [id, n] of Object.entries(row)) if (n >= 2 && (!among || among.includes(id)) && (!best || n > row[best])) best = id;
  return best;
}

/** Counts a use of `id` after `from`, keeping at most 40 rows of 12 tools, oldest dropped. */
export function addHabit(habits: Habits, from: string, id: string): Habits {
  if (from === id) return habits;
  const row = { ...(habits[from] ?? {}) };
  row[id] = Math.min(999, (row[id] ?? 0) + 1);
  const ids = Object.keys(row);
  if (ids.length > 12) delete row[ids.reduce((a, b) => (row[a] <= row[b] ? a : b))];
  const next: Habits = { ...habits, [from]: row };
  const rows = Object.keys(next);
  if (rows.length > 40) delete next[rows[0]];
  return next;
}

// ---------- the bar's own state ----------

interface BarState {
  mode: Mode;
  /** the mode to go back to when a sketch closes */
  before: Mode | null;
  /** the tool each group shows, the one used last */
  last: Record<string, string>;
  habits: Habits;
  /** the tool used last, and what was picked then (for the next step) */
  lastTool: string | null;
  /** the bar is being set out (tools taken off, moved, pinned) */
  editing: boolean;
}

const KEY = "kerf.bar.v1";

function load(): Pick<BarState, "last" | "habits"> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<BarState> | null;
    const last: Record<string, string> = {};
    for (const [g, id] of Object.entries(raw?.last ?? {})) if (typeof id === "string" && BAR_BY_ID.get(id)?.group === g) last[g] = id;
    const habits: Habits = {};
    for (const [from, row] of Object.entries(raw?.habits ?? {}))
      if (row && typeof row === "object") {
        const r: Record<string, number> = {};
        for (const [id, n] of Object.entries(row)) if (BAR_BY_ID.has(id) && Number.isFinite(n) && n > 0) r[id] = Math.min(999, Math.round(n));
        habits[from] = r;
      }
    return { last, habits };
  } catch {
    return { last: {}, habits: {} };
  }
}

export const useBar = create<BarState>(() => ({ mode: "design", before: null, lastTool: null, editing: false, ...load() }));

function save() {
  try {
    const { last, habits } = useBar.getState();
    localStorage.setItem(KEY, JSON.stringify({ last, habits }));
  } catch {
    // a browser keeping nothing keeps the bar as Kerf sets it out
  }
}

export function setMode(mode: Mode) {
  if (useBar.getState().mode !== mode) useBar.setState({ mode, before: null });
}

/**
 * Notes that a tool was used: its group shows it from now on, and the habit of using it after the last one (or after
 * picking edges, a face or parts) is counted for the next-step slot.
 */
export function noteUse(id: string, picked: "edges" | "face" | "parts1" | "parts2" | null = null) {
  const t = BAR_BY_ID.get(id);
  if (!t) return;
  const s = useBar.getState();
  let habits = s.habits;
  if (picked) habits = addHabit(habits, picked, id);
  else if (s.lastTool) habits = addHabit(habits, s.lastTool, id);
  useBar.setState({ last: t.group ? { ...s.last, [t.group]: id } : s.last, habits, lastTool: id });
  save();
}

/** What the bar's buttons and keys run (ui/toolbar/barTools.tsx sets it). */
export const barActions: { run?: (id: string) => void } = {};

/** Runs a tool as its button does (a key, the find palette). */
export function runBarTool(id: string): boolean {
  if (!BAR_BY_ID.has(id) || !barActions.run) return false;
  barActions.run(id);
  return true;
}
