// The evaluated design model: what the viewer, checks, AI and UI consume.

import type { SplitQuery } from "../lang/split";
import type { BandLayout } from "../library/bands";
import type { Span } from "../lang/ast";
import type { Diagnostic } from "../lang/parser";
import type { PartRecipe, V3, Xform } from "../kernel/recipe";
import type { GeoQuery } from "../lang/values";
import type { MachineData } from "../machine/types";
import type { ScenarioDef } from "../sim/scenario";
import type { AppSpec } from "../apps/spec";
import type { EvalSketch } from "../sketch/types";
import type { AnalysisSpec } from "../analysis/spec";
import type { ProcessSpec } from "../mfg/types";
import type { DrawingSpec } from "../drawing/spec";
import type { SheetInfo } from "../lang/sheet";
import type { BeamSection } from "../lang/frames";
import type { ChainInfo } from "../machine/chains";
import type { AeroTube } from "../lang/aero";
import type { BodyFreedom, BodyMove, MateBody, MateKind, MateSpec } from "./mates";
import type { ResolvedOptions } from "./options";
import { printedShare, type PrintMesh } from "../mfg/printedShare";

export interface Motion {
  origin: V3;
  axis: V3;
  /** rotation = ratio × driver angle (relative to `parent` when it rides on one) */
  ratio: number;
  /** the moving part this one rides on (`rides:`): its own turn is about an axis carried round by the parent's motion */
  parent?: Motion;
  /**
   * not a turn at a fixed rate. Moved by a connecting rod (`link` says how): a part that slides along `axis` (a
   * piston), one that swings about `axis` through `origin` (a rocker, a pirate ship), or the rod itself. Or moving
   * on its own: a "slide" with `travel` (a lift, a carriage, a gate), or a "roll" whose turn about `axis` through
   * `origin` comes from the surface it runs on (`roll` says which and where).
   */
  kind?: "slide" | "swing" | "rod" | "roll";
  link?: Link;
  /** a slide that moves on its own (`travel:`): how far it goes along `axis` from where it is drawn (mm, signed) */
  travel?: number;
  /** mm a self-moving slide travels per turn of the drive, as written (`per_turn:`); left out, its whole travel takes the drive's whole run */
  perTurn?: number;
  /** mm a self-moving slide travels along `axis` per degree of the drive: filled in once the whole design is known */
  rate?: number;
  /**
   * A design with travel that ends (a lift's top, a carriage's end stop) runs its drive this many degrees and then
   * back, as its motor would: every motion in the design carries the same figure, and motionPose folds the driver
   * angle into it.
   */
  range?: number;
  roll?: Roll;
}

/**
 * Rolling without slipping (`rolls_on:` with `touch:`): a wheel on a track, a roller on a cam or a tower, a disc
 * turned by a tyre pressed on its rim. The part turns about its own axis by whatever keeps its surface from sliding
 * on the other's where they touch, however either of them is carried or turns.
 */
export interface Roll {
  /** the motion of the part it runs on; left out when that part stays still */
  on?: Motion;
  onName: string;
  /** where the two surfaces meet, as drawn (world) */
  at: V3;
  /** the rolling radius: from the axis to `at` */
  r: number;
}

/** A connecting rod: a pin on a moving part (the driver) and a pin on a part that slides or swings (the follower). */
export interface Link {
  /** the rod's part id and name */
  id: string;
  name: string;
  /** the driver's motion and the pins where they are drawn (world): p0 on the driver, w0 on the follower */
  driver: Motion;
  p0: V3;
  w0: V3;
  length: number;
  /** the follower: slides along `axis`, or swings about `axis` through `at` */
  follower: { name: string; kind: "slide" | "swing"; axis: V3; at: V3 };
}

/**
 * A part's mass in grams: as given, else its volume (mm³) times its material's density (g/cm³). With its mesh, a
 * printed (FDM) part weighs what its walls, skins and infill do, not its solid.
 */
export function partMass(p: EvalPart, volume: number | undefined, density: number, mesh?: PrintMesh): number | undefined {
  if (p.mass !== undefined) return p.mass;
  return volume === undefined ? undefined : (volume / 1000) * density * printedShare(p.process, mesh);
}

/** The volume that gives a part its mass: its solid's, or the one that matches a given mass:. */
export function massVolume(p: EvalPart, volume: number | undefined, density: number): number | undefined {
  if (p.mass !== undefined && density > 0) return (p.mass / density) * 1000;
  return volume;
}

/** How fast a motion turns about `axis` (a unit vector) per unit of driver angle, counting what it rides on. */
export function absRate(m: Motion | undefined, axis: V3): number {
  let r = 0;
  for (let x = m; x; x = x.parent) {
    const a = x.axis;
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    r += (x.ratio * (a[0] * axis[0] + a[1] * axis[1] + a[2] * axis[2])) / l;
  }
  return r;
}

/** Whether a motion turns at all, itself or by what it rides on. */
export const turns = (m: Motion | undefined): boolean => !!m && (Math.abs(m.ratio) > 1e-12 || !!m.link || !!m.travel || turns(m.parent) || turns(m.roll?.on));

export interface GearInfo {
  m: number;
  z: number;
  width: number;
  pa: number;
  backlash: number;
  center: V3; // global position of the face centre (`at`)
  axis: V3;
  phase: number; // degrees, in frameFor(axis)
  meshWith?: string; // component name of the gear it meshes with
  bore?: number; // shaft hole diameter (0 or missing: none)
}

export interface BearingInfo {
  code: string;
  bore: number;
  od: number;
  width: number;
  /** basic dynamic load rating C, N */
  dynamicLoadN: number;
  /** global centre and axis */
  center: V3;
  axis: V3;
}

/** A part of a part that is meant to bend: a snap hook's arm or a flexure blade (in the part's own frame). */
export interface FlexInfo {
  kind: "snap" | "flexure";
  /** feature name (`as` name, or snap_hook#1) */
  name: string;
  /** centre of the root, along which the arm rises */
  at: V3;
  dir: V3;
  /** the way the catch (or the blade's thickness) faces */
  facing: V3;
  length: number;
  t: number;
  w: number;
  /** snap: catch depth (how far the arm bends to pass); flexure: tip travel, mm */
  deflection: number;
  /** flexure: bend angle of a living hinge, degrees (instead of travel) */
  angle?: number;
  /** snap: lead-in slope from the arm's axis, degrees */
  leadIn?: number;
  /** snap: slope of the catch face, degrees (90: square, does not let go) */
  retain?: number;
  /** snap: how far the arm stays bent once latched, mm (0: it just touches); flexure: how far the blade stays bent pressing on `against` */
  preload?: number;
  /** snap: the hook is one leg of a C-shaped clip: it rises from a spine this long (mm), which bends with it, joining it to a rigid part such as a head or a pin */
  frame?: number;
  /** snap: that spine's thickness, mm (it is as wide as the hook) */
  frameT?: number;
  /** snap: a C-shaped clip is pulled by a tab, this far from the hook's axis on the side away from the head (mm), rather than by its head */
  grip?: number;
  /** flexure: the part the blade presses on with its preload (drawn overlapping it by that much along facing) */
  against?: string;
  /** times it bends in its life */
  cycles?: number;
  /** snap: a round peg catch of this diameter that drops into a hole; flexure: a locking pin of this diameter */
  peg?: number;
  /** flexure: how far the locking pin stands out of the blade's face, mm */
  reach?: number;
  /** flexure: the locking pin's distance from the blade's root, mm */
  pinAt?: number;
  /** flexure: how far the locking pin sits off the blade's middle, across it (along facing × dir), mm */
  pinOff?: number;
  span: Span;
}

/** An O-ring or rubber band (lib.band), laid out in world space. */
export interface BandInfo {
  /** key into RUBBERS */
  rubber: string;
  shore: number;
  cs: number;
  id: number;
  /** the parts it wraps, and the part it holds there (its hooks are on it) */
  around: string[];
  holds?: string;
  /** parts its hooks are on when they are not the holds part itself (arms that swing on it); they come and go with it */
  hookedOn?: string[];
  layout: BandLayout;
  /** mass it holds on, g, and the bumps it rides, g */
  carries?: number;
  shock?: number;
  /** friction of the holding part's seat on the tube */
  saddleMu: number;
}

/** An O-ring that seals (lib.oring), in world space: the checks measure the gland it is drawn in. */
export interface OringInfo {
  /** the rubber, as its label and material name */
  rubber: string;
  material: string;
  shore: number;
  /** inside diameter and cord diameter as bought, mm */
  id: number;
  cs: number;
  /** the temperatures the rubber works at, °C */
  temp: [number, number];
  /** "static" or "moving" when the design says which; otherwise the checks see whether the two sides move apart */
  duty?: "static" | "moving";
  /** a face seal: which side of the ring the pressure is on */
  pressure?: "inside" | "outside";
  /** the middle of the ring, and its axis */
  center: V3;
  axis: V3;
}

/** A coil spring's design (lib.spring), in world space. */
export interface SpringInfo {
  /** wire diameter, outside diameter, free length, installed length and shortest working length, mm */
  d: number;
  od: number;
  free: number;
  installed: number;
  working: number;
  /** active coils */
  coils: number;
  ends: "closed-ground" | "closed" | "plain";
  /** compressions in its life */
  cycles: number;
  center: V3;
  axis: V3;
}

export interface FastenerInfo {
  headTop: V3;
  outward: V3;
  key: number;
  headD: number;
  size: string;
  /** what turns it ("2.5 mm hex key", "Torx T10", "13 mm spanner") and how wide that tool is */
  tool?: string;
  toolD?: number;
  head?: string;
  length?: number;
  grade?: string;
  /** tension and shear it carries in use, N each */
  load?: number;
  shear?: number;
}

export interface EvalPart {
  id: string;
  name: string; // block name in source (component or part)
  label: string;
  kind: "part" | "component";
  libKind?: string;
  /** how a component's at:, axis:, facing: and rotate: place it (on a board: by the board) */
  placement?: "axis" | "facing" | "free" | "board";
  group: string;
  color: string;
  material: string;
  /** how the part is made (custom parts only; library components are bought) */
  process?: ProcessSpec;
  /** span of the part's process: property, for edits */
  processSpan?: Span;
  /** the process came from a design-wide default (applyDefaultProcess), not from the part */
  processInherited?: boolean;
  /** process: false: bought or made by hand, so the brief's process does not apply */
  processNone?: boolean;
  /** process settings filled in from design-wide defaults; left out when the process is written back */
  processDefaults?: string[];
  /** span of the part's material: property, when it names one */
  materialSpan?: Span;
  /** surface finish; undefined means the material's default (see library/materials) */
  finish?: string;
  recipe: PartRecipe;
  hash: string;
  /** how many of the recipe's ops the part has after each item of its block (by item index), for the feature tree's step-by-step pictures */
  stepOps?: number[];
  xf: Xform[];
  /** set on a part a drawing shows squared up (src/drawing/square.ts): where it really sits */
  worldXf?: Xform[];
  locked: boolean;
  hidden: boolean;
  /** removable covers (lids) are ignored by the tool-access check */
  removable: boolean;
  span: Span;
  deps: string[];
  motion?: Motion;
  /**
   * The parts this one is meant to run on (`rolls_on:`): a wheel on its track, a tyre on the disc it drives. The
   * checks hold that contact to what rolling needs (it stays on the surface, it does not dig in) instead of
   * reading it as a collision. `touch` is where they meet as drawn, when given.
   */
  rollsOn?: { names: string[]; touch?: V3 };
  gear?: GearInfo;
  bearing?: BearingInfo;
  fastener?: FastenerInfo;
  /** the part's real mass in grams, given because its solid is not what is made (a hollow carbon frame modelled solid) */
  mass?: number;
  /** how the part is held where the model cannot show it (`held: "glued"`, a catalog part's `held: "strap"`) */
  held?: string;
  /** which way it comes off in an exploded view (world), or false to keep it on what it sits on (core/explode.ts) */
  explode?: V3 | false;
  /** snap hooks and flexures in this part */
  flex?: FlexInfo[];
  /** a sheet() part: its bends and flanges, and the recipe of its flat pattern */
  sheet?: SheetPart;
  spring?: SpringInfo;
  oring?: OringInfo;
  band?: BandInfo;
  /** aero_tube()s the part is built from, in its own coordinates */
  tubes?: AeroTube[];
  /** a lib.chain: its sprockets, where its rollers sit and how fast it runs */
  chain?: ChainInfo;
  bom?: { description: string; standard?: string; catalogId?: string; length?: number; price?: number; priceNote?: string; search?: string; key?: string };
  /** named features (`add ... as name`), for selectors and inspection */
  features?: { name: string; kind: string; cosmetic: boolean }[];
  /** detailed builds differ from fast ones (threads, knurls, cosmetic steps) */
  detail?: boolean;
  /** set for bodies of an imported STEP file */
  imported?: ImportedBody;
  /** the frame block this member belongs to: edits to it go to that block */
  frame?: string;
  /** a frame member as a beam, for analysing the frame with beam elements */
  beam?: BeamInfo;
  /** a piece of a part made in pieces (split:), or that part's pins (no piece): edits go to that part's block */
  split?: { part: string; piece?: number; of: number };
  /** made by another design placed in this one (component mount = design("Motor mount")): the component, the design, and the part's name there; edits go to that design */
  insert?: { block: string; design: string; part: string };
  /** printing on its surface (decal:), drawn in the 3D view and renders; not in the solid */
  decals?: DecalSpec[];
}

/**
 * A decal: lettering or a project image printed or stuck on a part, in the
 * part's own coordinates (mm). It is projected along -dir onto the faces that
 * face dir within a width × height × depth box centred on at.
 */
export interface DecalSpec {
  text?: string;
  /** a project image (asset id, "ast_...") */
  image?: string;
  at: V3;
  /** the way the printed side faces (unit) */
  dir: V3;
  /** the decal's up, square to dir (unit) */
  up: V3;
  width: number;
  /** left out for an image: from the image's shape */
  height?: number;
  /** how far the projection reaches each side of at, along dir */
  depth: number;
  /** lettering colour */
  color: string;
  /** a sticker's colour behind the lettering (none: just the print) */
  background?: string;
  bold?: boolean;
  /** an image colour left unprinted, for a logo on white */
  clear?: string;
}

/** A frame member as a beam: the line it was drawn on (through the joints), its section's own axes across it, the section. */
export interface BeamInfo {
  frame: string;
  a: V3;
  b: V3;
  /** the section's own x (its width w) and y (its height h) across the member */
  u: V3;
  v: V3;
  section: BeamSection;
  /** where the piece's material runs along its line, mm from a: its end cuts' crossings of the centre line (a member
   * stopped against another's face starts there; one that runs through a joint, past it) */
  span?: [number, number];
}

/** A sheet-metal part's data: flanges, bends and regions (part coordinates), and its flat pattern as a part of its own. */
export interface SheetPart extends Omit<SheetInfo, "unfold"> {
  flat: PartRecipe;
  flatHash: string;
}

export interface ImportedBody {
  /** content hash of the file */
  asset: string;
  /** the import's name in the project */
  file: string;
  /** body index in the file */
  body: number;
  bodyName: string;
  /** surfaces ("shell", "faces") have no volume and are left out of interference checks */
  kind: "solid" | "shell" | "faces";
  /** the body's faces carry their own colours (and no color: override is set) */
  faceColors: boolean;
}

export interface EvalParam {
  name: string;
  value: number | string | boolean;
  text: string;
  min?: number;
  max?: number;
  desc?: string;
  locked: boolean;
  span: Span;
  /** where the value is written: the parameter's own, or the configuration row that sets it (edits go there) */
  valueSpan: Span;
  usedBy: string[];
  /** the configuration whose row gives this value (the design is read as it) */
  config?: string;
  /** with config: the value the parameter's own line gives (what every configuration that leaves it gets) */
  asWritten?: number | string | boolean;
}

/** One configuration: a variant of the design, as the parameter values it changes. */
export interface ConfigRow {
  label: string;
  note?: string;
  sets: { param: string; value: number | string | boolean; text: string; span: Span; valueSpan: Span }[];
  span: Span;
  /** offset just after the row's opening brace, where new values go */
  setsStart: number;
}

/** configs { }: the design's variants in one file. */
/** The schematic block: where each part's symbol sits on the sheet (mm from the sheet's top-left corner) and its turn. */
export interface SchematicLayout {
  places: Record<string, { x: number; y: number; rot: 0 | 90 | 180 | 270 }>;
  entries: { name: string; span: Span }[];
  span: Span;
  bodyStart: number;
}

export interface ConfigTable {
  title: string;
  rows: ConfigRow[];
  /** show: the configuration the file is read as (none: the parameters as written) */
  shown?: string;
  showSpan?: { span: Span; valueSpan: Span };
  /** the configuration this reading used: show:, or the one asked for (exports and checks read each in turn) */
  active?: string;
  span: Span;
  /** offset just after the block's opening brace */
  bodyStart: number;
}

export type ReqStatus = "pass" | "fail" | "pending" | "error";

export interface EvalRequirement {
  label: string;
  level: "hard" | "soft";
  /** brief uses this requirement checks */
  uses: string[];
  status: ReqStatus;
  margin?: number;
  detail: string;
  span: Span;
  deps: string[];
  geo: GeoQuery[];
}

export interface DecisionSet {
  param: string;
  value: number | string | boolean;
  /** source span of `param: value` inside the option */
  span: Span;
  valueSpan: Span;
}

export interface DecisionOption {
  label: string;
  /** what happens if chosen */
  note?: string;
  /** parameter values this option means; empty for a structural choice */
  sets: DecisionSet[];
  span: Span;
}

/** A recorded design decision: the question, the alternatives and what was chosen, by whom and why. */
export interface EvalDecision {
  name: string;
  title: string;
  ask?: string;
  chose?: string;
  /** "you" for the user, "claude" for the assistant */
  by?: string;
  why?: string;
  options: DecisionOption[];
  span: Span;
  /** offset just after the opening brace, where new fields go */
  bodyStart: number;
  /** spans of the fields (ask, chose, by, why) and their values, for targeted edits */
  props: Record<string, { span: Span; valueSpan: Span }>;
}

export interface DepNode {
  id: string;
  kind: "param" | "given" | "let" | "fn" | "feature" | "interface" | "sketch" | "component" | "part" | "frame" | "require" | "analysis";
  label: string;
}

// ---------- the brief ----------

/** Something the design must do or survive. Each use should be covered by requirements (`require ... for <id>`). */
export interface BriefUse {
  id: string;
  text: string;
  /** recorded by Claude without the user saying so */
  assumed: boolean;
  /** force in newtons */
  load?: number;
  /** unit vector the load acts along */
  dir?: V3;
  /** part or component the load acts on */
  on?: string;
  /** how many times it happens over the design's life */
  cycles?: number;
  note?: string;
  span: Span;
}

/** A fact about the world the design has to fit, such as the tube diameter. Available to the design as a fixed name. */
export interface BriefGiven {
  name: string;
  value: number | string | boolean;
  /** value expression as written */
  text: string;
  desc?: string;
  assumed: boolean;
  span: Span;
  valueSpan: Span;
  usedBy: string[];
}

export interface BriefRef {
  id: string;
  title: string;
  /** stored file (image or PDF) in this project's assets */
  file?: string;
  url?: string;
  notes?: string;
  span: Span;
}

export interface BriefAssumption {
  text: string;
  confirmed: boolean;
  span: Span;
}

export interface Brief {
  span: Span;
  purpose?: string;
  setting?: string;
  look?: string;
  priorities: string[];
  /** service temperature range in °C */
  temp?: [number, number];
  outdoor?: boolean;
  exposure: string[];
  /** as written: text, or process source like mfg.fdm(layer: 0.2) */
  process?: string;
  /** the process parts default to, when Kerf has rules for it */
  processSpec?: ProcessSpec;
  material?: string;
  quantity?: number;
  buildVolume?: V3;
  /** processes the user has themselves, as written; replaces Settings for this project */
  workshop?: string[];
  /** processes the user can order, as written; replaces Settings for this project */
  canOrder?: string[];
  maxSize?: V3;
  /** grams */
  maxMass?: number;
  /** source names of fields Claude assumed */
  assumed: string[];
  uses: BriefUse[];
  givens: BriefGiven[];
  refs: BriefRef[];
  assumptions: BriefAssumption[];
  /** fields this version of Kerf does not know, kept as written */
  extra: { name: string; text: string; span: Span }[];
}

export interface Model {
  name: string;
  notes: string[];
  /** what the design is for; null when the source has no brief block */
  brief: Brief | null;
  params: EvalParam[];
  parts: EvalPart[];
  requirements: EvalRequirement[];
  decisions: EvalDecision[];
  /** 2D constrained sketches, solved, with what the sketch editor needs */
  sketches: EvalSketch[];
  /** stress and drivetrain analyses declared with analysis blocks */
  analyses: AnalysisSpec[];
  diagnostics: Diagnostic[];
  /** dependency graph: edges from a definition to what reads it */
  graph: { nodes: DepNode[]; edges: { from: string; to: string }[] };
  /** names of top-level blocks with their source spans (for editing and locks) */
  blocks: {
    name: string;
    kind: string;
    span: Span;
    locked: boolean;
    /** the design's own functions and features: their parameters as written ("at, d: 8") and what they are for */
    sig?: string;
    doc?: string;
  }[];
  /** geometric queries requested by requirements */
  geoQueries: GeoQuery[];
  /** engineering drawings defined in the source */
  drawings: DrawingSpec[];
  /** degrees the drive runs before it turns back, when a part's travel ends (see Motion.range) */
  driveRange?: number;
  evalMs: number;
  /** purchased parts, wiring, calculations, firmware and tests (designs that use catalog parts) */
  machine?: MachineData;
  /** simulated tests: a world, the machine in it, its firmware and what has to come true */
  scenarios?: ScenarioDef[];
  /** control rooms and live views for the machine (app blocks) */
  apps?: AppSpec[];
  /** frames of structural members (frame blocks), with their cut lists */
  frames?: FrameInfo[];
  /** how parts meet (mate statements), solved: what each holds, how each mated part moved and what it can still do */
  mates?: {
    list: { name: string; kind: MateKind; a: string; b: string; bodies: [string, string]; span: Span; status: "ok" | "conflict" | "limit" | "waiting"; message?: string }[];
    /** what each mate holds by, where the parts are drawn (for dragging) */
    specs: MateSpec[];
    bodies: MateBody[];
    /** each mated part's move from where it is drawn */
    moves: [string, BodyMove][];
    free: BodyFreedom[];
    /** turning joints' turns from where drawn (radians, counted round), by mate name: drags carry them on */
    coords?: [string, number][];
  };
  /** geometry hashes of the solids mates pick faces from (the engine has the kernel list any it has not, then evaluates again) */
  mateQueries?: string[];
  /** configurations: variants of the design in one file */
  configs?: ConfigTable;
  /** parts made in pieces (split:): where they were cut and how the pieces join */
  splits?: SplitRecord[];
  /** split parts waiting for their cuts and pins, worked out from the part as built (the engine does, then evaluates again) */
  splitQueries?: SplitQuery[];
  /** other designs placed in this one (component mount = design("Motor mount")) */
  inserts?: InsertInfo[];
  /** the schematic sheet's layout (schematic { ctrl: (40, 60) }) */
  schematic?: SchematicLayout;
  /** hole sizes, tolerances, screw preferences and check limits set by the design's options block or the person (core/options.ts); none when all are built-in */
  options?: ResolvedOptions;
}

/** Another design placed in this one: what it was read with, and what it brought. */
export interface InsertInfo {
  /** the component's name here */
  name: string;
  /** the design's project name, and the project */
  design: string;
  projectId: string;
  label: string;
  config?: string;
  /** its parameters as read: the ones this design sets, and the rest at their own values */
  params: { name: string; value: number | string | boolean; set: boolean }[];
  /** where it is placed: at:, and rotate: (degrees about X, then Y, then Z) */
  at: V3;
  rotate: V3;
  /** the parts it brought, by their names here */
  parts: string[];
  /** what stays in the design itself: its firmware, tests, analyses and drawings */
  left: string[];
  span: Span;
}

/** A part made in pieces: its pieces (parts of the same name), the cuts and the pins in each joint. */
export interface SplitRecord {
  name: string;
  label: string;
  span: Span;
  /** the split as asked for, in words ("across x to fit the printer") */
  asked: string;
  /** "whole" while the cuts are being worked out, or when it fits whole; "error" when it could not be cut */
  status: "split" | "whole" | "waiting" | "error";
  /** piece ids, in order */
  pieces: string[];
  /** cut heights per direction, with the direction in words */
  cuts: { axis: string; at: number[] }[];
  join: "dowel" | "printed" | "glue" | "none";
  /** pin diameter and length, mm, and the name of the pins' component or part */
  pin?: { d: number; length: number; name: string; count: number; hole: number };
  joints: { axis: string; at: number; pins: number; area: number; room: number }[];
  /** each piece's extent, mm (x, y, z of the part) */
  sizes: V3[];
  bed?: { size: V3; what: string };
  warnings: string[];
  error?: string;
}

/** One member of a frame: the part or component it became, and how its piece is cut. */
export interface FrameMemberInfo {
  /** the part or component name, e.g. stand_3 */
  name: string;
  label: string;
  role: "post" | "rail" | "brace";
  /** the line it was drawn on, and where its piece's centre line starts and ends */
  from: V3;
  to: V3;
  start: V3;
  end: V3;
  /** cut length, long point to long point, mm */
  length: number;
  /** each end in words: "square", "45° mitre", "30° slant", "coped" */
  ends: [string, string];
  /** what each end does: runs through a corner, butts against a member, stops on a member's face, a mitre, a splice or free */
  joints: [string, string];
}

/** A frame block: its members and the cut list for them. */
export interface FrameInfo {
  name: string;
  label: string;
  /** the profile as written ("2020", "box 40x40x3") and in words */
  profile: string;
  section: string;
  /** a bought catalog profile, cut square */
  catalogId?: string;
  material: string;
  ends: "butt" | "miter";
  members: FrameMemberInfo[];
  /** identical pieces together, longest first */
  cuts: { length: number; qty: number; ends: [string, string]; members: string[] }[];
  /** total length of stock, mm, and the bars to buy if you cut them yourself */
  total: number;
  stock: { length: number; bars: number };
  /** grams, from the section's area and the material */
  mass: number;
  span: Span;
}
