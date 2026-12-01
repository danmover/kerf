// Engineering checks: turns a Model plus kernel results into a check report.
// Some checks run in the kernel (solid booleans, distances, tool access,
// swept envelopes); gear meshing is checked here with exact 2D tooth outlines.

import { absRate, massVolume, type Model, type EvalPart, type ReqStatus } from "./model";
import { weigher } from "./weights";
import type { Span } from "../lang/ast";
import type { ChecksRequest, ChecksResult, Interference, PlacedItem } from "../kernel/protocol";
import { applyXforms, frameFor, vcross, vdot, vscale, vsub, vlen, type V2, type V3 } from "../kernel/recipe";
import { preloadOverlap } from "./preload";
import { isSoft, rollSqueeze, squeezeAllowed } from "./rolling";
import { overlapLimits } from "./overlapLimits";
import { centerDistance, densify, gearOutline, maxPenetration, tipDiameter } from "../library/gears";
import { materialDensity, threadSpec } from "../library/standards";
import { HEAD_TYPES, stockLengths, type HeadType } from "../library/fasteners";
import { isPrinted } from "../library/materials";
import { fmtNum } from "../lang/values";
import { briefChecks, type GeomLookup } from "./briefChecks";
import { machineChecks, machineSteps } from "../machine/checks";
import { fastenerSteps } from "./fastenerChecks";
import { carriedGroups, findHolds, type MeshLookup } from "./holds";
import { completeSteps } from "./completeChecks";
import { holdChecks } from "./holdChecks";
import { linkChecks } from "./linkChecks";
import { stashSweep, sweepChecks, type SweepInputs } from "./sweepChecks";
import { stabilityChecks } from "./stability";
import { gravityChecks, gravityHolds, gravityLoads } from "./gravityChecks";
import { roundBeltChecks } from "./roundBeltChecks";
import { oringChecks, oringSqueeze } from "./oringChecks";
import { ropeChecks, ropeTie } from "./ropeChecks";
import { sheetChecks } from "./sheetChecks";
import { chainChecks } from "./chainChecks";
import { uciChecks } from "./uciChecks";
import type { SettingValue } from "../mfg/types";
import { hexBody, hexPockets, type Hexagon } from "../mfg/dfa";
import { moveOutIdeas } from "./fixIdeas";
import { cylEnd, cylMid, lineDistance, partCylinders } from "../analysis/fits/geometry";
import { runSteps } from "./slices";

export type CheckCategory =
  | "brief"
  | "requirement"
  | "interference"
  | "access"
  | "motion"
  | "gears"
  | "process"
  | "assembly"
  | "build"
  | "analysis"
  | "simulation"
  | "electrical"
  | "engineering"
  | "testing"
  | "fit"
  | "vibration"
  | "knocks"
  | "springs"
  | "info";
export type CheckStatus = "pass" | "fail" | "warn" | "pending" | "info";

export interface CheckItem {
  id: string;
  category: CheckCategory;
  status: CheckStatus;
  title: string;
  detail: string;
  parts?: string[];
  span?: Span;
  level?: "hard" | "soft";
  margin?: number;
  /** brief uses this check serves */
  uses?: string[];
  /** how the result was established: simulation is the finite-element or circuit solver, calculation a textbook formula, electrical rules the wiring check, physical test a test still to do */
  basis: "geometry" | "parameters" | "needs analysis" | "simulation" | "virtual test" | "calculation" | "electrical rules" | "physical test";
  /** what to change, in plain words */
  fix?: string;
  /** a change the app can make in one click */
  action?: CheckAction;
  /** the ids of the same finding on the other parts it was found on, made one item (reportPasses.ts groupSame) */
  also?: string[];
  /** where it is: a point in the assembly as drawn, or as posed at `deg` for a motion finding (the 3D view pins it) */
  at?: V3;
  /** a motion finding: the drive's angle it happens at (as motionPose takes it), where the 3D view poses the mechanism */
  deg?: number;
  /** the number that matters, short, against its limit where it has one: "0.8 mm in", "0.83 mm wall, 1.2 needed" */
  figure?: string;
  /** changes that should cure it, tried on a copy of the design before one is offered (fixTrials.ts), best first */
  tryFix?: FixIdea[];
}

/**
 * A change a finding expects to cure it, made to the design's source and checked before it is offered: a screw (every
 * copy its block places) at a length; a hex outline in a part (the one `af` across the flats) turned more by its rot:;
 * a part's block moved.
 */
export type FixIdea =
  | { k: "screw-length"; block: string; length: number }
  | { k: "turn-hex"; block: string; af: number; deg: number }
  | { k: "move"; block: string; by: V3; grown?: number };

/** One-click fixes: for now, a setting of a part's manufacturing process (print upside down, add a setup). */
export type CheckAction = { kind: "process-setting"; label: string; part: string; setting: string; value: SettingValue };

export interface CheckReport {
  items: CheckItem[];
  counts: Record<CheckStatus, number>;
  ms: number;
}

export function buildChecksRequest(model: Model, builtHashes: Set<string>): ChecksRequest {
  const visible = model.parts.filter((p) => builtHashes.has(p.hash));
  const placed: PlacedItem[] = visible.map((p) => ({
    id: p.id,
    name: p.name,
    label: p.label,
    hash: p.hash,
    xf: p.xf,
    removable: p.removable,
    moving: !!p.motion,
    density: materialDensity(p.material),
    noInterference: !!p.gear || (!!p.imported && p.imported.kind !== "solid"),
    // a piece answers to its part's name, and what a placed design brought to the design's (min_distance(mount, base))
    ...(p.split?.piece ? { of: p.split.part } : p.insert ? { of: p.insert.block } : {}),
  }));
  const access = visible
    .filter((p) => p.fastener)
    .map((p) => ({ id: p.id, headTop: p.fastener!.headTop, outward: p.fastener!.outward, diameter: p.fastener!.toolD ?? p.fastener!.key + 1.5, length: 35 }));
  const envelopes = visible
    .filter((p) => p.gear && p.motion)
    .map((p) => {
      const g = p.gear!;
      const partners = visible.filter((q) => q.gear && (q.gear.meshWith === p.name || g.meshWith === q.name)).map((q) => q.id);
      return { id: p.id, at: g.center, axis: g.axis, d: tipDiameter(g.m, g.z) + 0.2, length: g.width, ...(g.bore ? { bore: g.bore } : {}), exclude: partners };
    });
  return { placed, queries: model.geoQueries, access, envelopes, ignorePairs: contactPairs(model, visible) };
}

/** Pairs of parts that press into each other by design, so overlap checks leave them alone. */
export function contactPairs(model: Model, visible: EvalPart[] = model.parts): [string, string][] {
  // leads of parts soldered to a Kerf circuit board pass through its (undrawn) holes
  const ignorePairs: [string, string][] = [];
  const onBoard = new Map((model.machine?.components ?? []).filter((c) => c.pcb).map((c) => [c.name, c.pcb!.board]));
  for (const p of visible) {
    const board = onBoard.get(p.name);
    if (board && /\.(leads|pins|legs|headerpins)$/.test(p.id)) ignorePairs.push([p.id, board]);
    // a band presses on the tube it wraps and sits on its hooks
    if (p.band) for (const other of [...p.band.around, ...(p.band.holds ? [p.band.holds] : []), ...(p.band.hookedOn ?? [])]) for (const q of visible) if (q.name === other) ignorePairs.push([p.id, q.id]);
    // a chain's rollers sit in its sprockets' tooth gaps (the chain checks look after the fit)
    if (p.chain) for (const n of p.chain.nodes) for (const q of visible) if (q.name === n.name) ignorePairs.push([p.id, q.id]);
  }
  return ignorePairs;
}

/** Pure-JS gear checks: module match, centre distance, face overlap, tooth clearance through a rotation. */
export function gearChecks(model: Model): CheckItem[] {
  const out: CheckItem[] = [];
  const gears = model.parts.filter((p) => p.gear);
  for (const g of gears) {
    const gi = g.gear!;
    if (!gi.meshWith) continue;
    const other = gears.find((q) => q.name === gi.meshWith);
    if (!other) continue;
    const go = other.gear!;
    const pair = `${other.name} → ${g.name}`;
    const base = { category: "gears" as const, parts: [g.id, other.id], span: g.span, basis: "geometry" as const };
    if (Math.abs(go.m - gi.m) > 1e-9) {
      out.push({ ...base, id: `gear-module:${g.id}`, status: "fail", title: `Gear modules match (${pair})`, detail: `m${fmtNum(go.m)} cannot mesh with m${fmtNum(gi.m)}. Meshing gears need the same module.` });
      continue;
    }
    const { u, v } = frameFor(gi.axis);
    const d = vsub(gi.center, go.center);
    const axial = vdot(d, gi.axis);
    const radial: V3 = [d[0] - gi.axis[0] * axial, d[1] - gi.axis[1] * axial, d[2] - gi.axis[2] * axial];
    const cd = vlen(radial);
    const ideal = centerDistance(gi.m, go.z, gi.z);
    const err = cd - ideal;
    const cdStatus = Math.abs(err) <= 0.05 ? "pass" : Math.abs(err) <= 0.15 ? "warn" : "fail";
    out.push({
      ...base,
      id: `gear-cd:${g.id}`,
      status: cdStatus,
      margin: -Math.abs(err),
      title: `Centre distance ${pair}`,
      detail: `${fmtNum(cd, 3)} mm, ideal ${fmtNum(ideal, 3)} mm for m${fmtNum(gi.m)} z${go.z}/z${gi.z}${cdStatus === "pass" ? "" : ` (off by ${fmtNum(err, 3)} mm)`}`,
    });
    // face width overlap along the axis
    const s1 = 0;
    const e1 = go.width;
    const s2 = axial;
    const e2 = axial + gi.width;
    const overlap = Math.min(e1, e2) - Math.max(s1, s2);
    const need = 0.5 * Math.min(go.width, gi.width);
    out.push({
      ...base,
      id: `gear-face:${g.id}`,
      status: overlap >= need - 1e-6 ? "pass" : overlap > 0 ? "warn" : "fail",
      margin: overlap - need,
      title: `Face overlap ${pair}`,
      detail: overlap > 0 ? `${fmtNum(overlap)} mm of ${fmtNum(Math.min(go.width, gi.width))} mm face width engaged` : "The gears do not overlap along their axis",
    });
    // tooth clearance through one tooth pitch of rotation
    if (cdStatus !== "fail" && overlap > 0) {
      const c2: V2 = [vdot(d, u), vdot(d, v)];
      // turning rates in the frame of the carrier both ride on (a planet and its sun), about this gear's axis
      const carrier = g.motion?.parent ?? other.motion?.parent;
      const rel = (p: EvalPart) => absRate(p.motion, gi.axis) - absRate(carrier, gi.axis);
      const r1 = other.motion || carrier ? rel(other) : 1;
      const r2 = g.motion ? rel(g) : (-r1 * go.z) / gi.z;
      let worst = 0;
      const steps = 10;
      const pitchDeg = 360 / go.z;
      for (let k = 0; k < steps; k++) {
        const a = (pitchDeg * k) / steps / (Math.abs(r1) || 1);
        const p1 = densify(gearOutline({ m: go.m, z: go.z, pa: go.pa, backlash: go.backlash, phase: go.phase + r1 * a }), 0.06 * go.m + 0.02);
        const p2 = densify(gearOutline({ m: gi.m, z: gi.z, pa: gi.pa, backlash: gi.backlash, phase: gi.phase + r2 * a }), 0.06 * gi.m + 0.02).map(([x, y]) => [x + c2[0], y + c2[1]] as V2);
        worst = Math.max(worst, maxPenetration(p1, p2), maxPenetration(p2, p1));
      }
      out.push({
        ...base,
        id: `gear-teeth:${g.id}`,
        status: worst < 0.01 ? "pass" : worst < 0.05 ? "warn" : "fail",
        margin: -worst,
        title: `Teeth clear through rotation ${pair}`,
        detail: worst < 0.01 ? `No tooth interference across ${steps} positions` : `Teeth overlap by up to ${fmtNum(worst, 3)} mm`,
      });
    }
  }
  // gears that should move but are not driven
  for (const g of gears) {
    // a fixed centre gear that planets ride round is meant to stay still
    const sun = gears.some((q) => q.gear?.meshWith === g.name && q.motion?.parent);
    if (!g.motion && !sun) {
      out.push({ category: "motion", id: `gear-driven:${g.id}`, status: "warn", title: `${g.label} is driven`, detail: `${g.name} has no spin:, mesh: or turns_with:, so nothing turns it`, parts: [g.id], span: g.span, basis: "parameters" });
    }
  }
  // overall ratio (info)
  const moving = gears.filter((g) => g.motion && Math.abs(g.motion.ratio) > 1e-9);
  if (moving.length >= 2) {
    const speeds = moving.map((g) => Math.abs(g.motion!.ratio));
    const fast = Math.max(...speeds);
    const slow = Math.min(...speeds);
    out.push({ category: "info", id: "gear-ratio", status: "info", title: "Gear train ratio", detail: `${fmtNum(fast / slow, 2)} : 1 between the fastest and slowest gear`, basis: "parameters" });
  }
  return out;
}

/** What the core checks are worked out from, besides the model. */
export interface ReportInputs {
  /** the model evaluated again with the kernel's geometric query results */
  geoModel?: Model | null;
  kernel?: ChecksResult | null;
  buildErrors?: Map<string, string>;
  /** defaults to the model's parts */
  partsById?: Map<string, EvalPart>;
  /** meshes by geometry hash, for the brief's size checks */
  geom?: GeomLookup;
  /** part meshes by geometry hash, to measure what each screw clamps */
  mesh?: MeshLookup;
  /**
   * leave the motion sweep to the live sweep pass (sweepRuntime), which works through it a slice at a time; or hand
   * its inputs to the caller, which does the same for a design it is trying (engine.ts trialReport)
   */
  sweepLater?: boolean | ((s: SweepInputs) => void);
}

/**
 * The checks that read the design alone: no geometry, and nothing the kernel answers. A report waits for the kernel
 * either way, so whoever is about to ask for one can have these worked out meanwhile (reportAhead), and the report
 * takes them from here. Each answer is handed out once, so no two reports share an item, and a report with none
 * waiting for it works them out as it always has.
 */
const ALONE = {
  gears: gearChecks,
  fasteners: (model: Model) => runSteps(fastenerSteps(model)),
  links: linkChecks,
  sheets: sheetChecks,
  chains: chainChecks,
  machine: (model: Model) => (model.machine ? machineChecks(model.machine, model.options) : []),
};
type Alone = keyof typeof ALONE;
/**
 * Families worked out a piece at a time: in one go each was a stop on a large assembly (the robot dog's fasteners,
 * 20 to 40 ms after every drag let go on dan's PC).
 */
const STEPPED: Partial<Record<Alone, (model: Model) => Generator<void, CheckItem[]>>> = {
  fasteners: fastenerSteps,
  machine: function* (model) {
    return model.machine ? yield* machineSteps(model.machine, model.options) : [];
  },
};
const ahead = new WeakMap<Model, Partial<Record<Alone, CheckItem[]>>>();

function* alone(model: Model, family: Alone): Generator<void, CheckItem[]> {
  const kept = ahead.get(model);
  const items = kept?.[family];
  if (kept && items) {
    delete kept[family];
    return items;
  }
  const stepped = STEPPED[family];
  return stepped ? yield* stepped(model) : ALONE[family](model);
}

/**
 * Works out the checks of `model` that read the design alone, one family a step, for the report that is asked for
 * once the kernel has answered. Stops when that report has been put together meanwhile.
 */
export function* reportAhead(model: Model): Generator<void, void> {
  const kept: Partial<Record<Alone, CheckItem[]>> = {};
  ahead.set(model, kept);
  for (const family of Object.keys(ALONE) as Alone[]) {
    if (ahead.get(model) !== kept) return;
    try {
      const stepped = STEPPED[family];
      if (!stepped) kept[family] = ALONE[family](model);
      else
        for (const work = stepped(model); ; ) {
          const step = work.next();
          if (step.done) {
            kept[family] = step.value;
            break;
          }
          yield;
          // (the report was put together meanwhile: it worked this family out itself)
          if (ahead.get(model) !== kept) return;
        }
    } catch {
      // the report meets the same failure where it always did
    }
    yield;
  }
}

const pt = (p: V3) => `(${p.map((x) => fmtNum(x, 1)).join(", ")})`;

/**
 * The core checks. Checks from other modules (manufacturing processes,
 * analyses) are added afterwards by the passes in reportPasses.
 */
export function assembleReport(model: Model, inputs: ReportInputs = {}): CheckReport {
  const steps = reportSteps(model, inputs);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/**
 * assembleReport a family of checks at a time, for a page that draws between them: on the robot dog the whole of it
 * was 65 to 74 ms in one go on dan's PC, a stop felt after every drag let go.
 */
export function* reportSteps(model: Model, inputs: ReportInputs = {}): Generator<void, CheckReport> {
  const { geoModel = null, kernel = null, buildErrors = new Map<string, string>(), geom = () => undefined } = inputs;
  const partsById = inputs.partsById ?? new Map(model.parts.map((p) => [p.id, p]));
  // the time spent on the checks, not on what the page did between them
  let spent = 0;
  let at = performance.now();
  const breath = function* () {
    spent += performance.now() - at;
    yield;
    at = performance.now();
  };
  /** a family of checks that comes a piece at a time, the page's turns between the pieces not counted as its */
  const paced = function* <T>(work: Generator<void, T>): Generator<void, T> {
    for (;;) {
      const step = work.next();
      if (step.done) return step.value;
      yield* breath();
    }
  };
  const items: CheckItem[] = [];
  const label = (id: string) => partsById.get(id)?.label ?? id;

  // source errors: a statement that fails to evaluate drops out of the model, so say so loudly
  model.diagnostics.forEach((d, i) => {
    if (d.severity === "error") items.push({ id: `diag:${i}`, category: "build", status: "fail", title: "Design source error", detail: d.message, span: { start: d.start, end: d.end }, basis: "parameters" });
    // design-rule warnings from evaluation (a snap hook bent past its material's limit)
    else if (d.severity === "warning" && d.rule) items.push({ id: `diag:${i}`, category: "build", status: "warn", title: d.rule, detail: d.message, span: { start: d.start, end: d.end }, basis: "parameters" });
  });

  // build errors
  for (const p of model.parts) {
    const err = buildErrors.get(p.hash);
    if (err) items.push({ id: `build:${p.id}`, category: "build", status: "fail", title: `${p.label} builds`, detail: err, parts: [p.id], span: p.span, basis: "geometry" });
  }

  // requirements (use the geometry-resolved evaluation when available)
  const reqs = (geoModel ?? model).requirements;
  for (const r of reqs) {
    const status: CheckStatus = mapReq(r.status, r.level);
    let detail = r.detail;
    if (r.status === "pending" && kernel) {
      const errs = r.geo.map((q) => kernel.geoErrors[keyOf(q)]).filter(Boolean);
      if (errs.length) detail = errs.join("; ");
    }
    items.push({ id: `req:${r.label}`, category: "requirement", status, title: r.label, detail, span: r.span, level: r.level, margin: r.margin, uses: r.uses.length ? r.uses : undefined, basis: r.geo.length ? "geometry" : "parameters" });
  }
  items.push(...briefChecks(model, items.filter((i) => i.category === "requirement"), geom));
  yield* breath();

  const holds = findHolds(model, inputs.mesh);
  const carried = carriedGroups(model, holds);
  yield* breath();
  if (kernel) {
    let clashes = 0;
    const pocketCache = new Map<string, Hexagon[]>();
    const pocketsOf = (p: EvalPart): Hexagon[] => {
      let v = pocketCache.get(p.id);
      if (!v) pocketCache.set(p.id, (v = hexPockets([p])));
      return v;
    };
    for (const i of kernel.interferences) {
      // a sprung blade drawn unbent, pressing on its mate by its preload
      const pre = preloadOverlap(i, (id) => partsById.get(id));
      if (pre) {
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: "pass",
          title: `${label(pre.host.id)} presses on ${label(pre.mate.id)} with its spring`,
          detail: `They are drawn ${fmtNum(i.volume, 1)} mm³ into each other, nowhere deeper than ${fmtNum(pre.depth, 2)} mm along the way ${pre.flex.name} bends: the ${fmtNum(pre.flex.preload!, 2)} mm it stays bent pressing on ${label(pre.mate.id)}, not a clash`,
          parts: [i.a, i.b],
          span: pre.flex.span,
          basis: "geometry",
        });
        continue;
      }
      // a rope's end drawn into the part it is tied to
      const tie = inputs.mesh ? ropeTie(i, model, inputs.mesh) : null;
      if (tie) {
        items.push({ id: `int:${i.a}|${i.b}`, category: "interference", status: "pass", title: `${tie.rope.name} is tied to ${tie.on.name}`, detail: `The end of ${tie.rope.name} is drawn ${fmtNum(i.volume, 1)} mm³ into ${label(tie.on.id)} where it is tied: an eye, a hole or a clamp takes it there, not a clash`, parts: [i.a, i.b], span: tie.rope.span, basis: "geometry" });
        continue;
      }
      // an O-ring drawn at its own size in the gland that squeezes it
      const ring = inputs.mesh ? oringSqueeze(i, model, inputs.mesh) : null;
      if (ring) {
        items.push({ id: `int:${i.a}|${i.b}`, category: "interference", status: "pass", title: `${ring.ring.name} is squeezed by ${ring.on.name}`, detail: `${label(ring.ring.id)} is drawn at its own size, ${fmtNum(i.volume, 1)} mm³ into ${label(ring.on.id)}: the squeeze that makes it seal, not a clash. Its own checks say whether the squeeze is right`, parts: [i.a, i.b], span: ring.ring.span, basis: "geometry" });
        continue;
      }
      // a rubber tyre drawn pressed onto what it runs on (rolls_on:), by no more than rubber gives
      const sq = rollSqueeze(i, (id) => partsById.get(id));
      if (sq && sq.allowed > 0 && sq.depth > 0 && sq.depth <= sq.allowed + 0.1) {
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: "pass",
          title: `${label(sq.wheel.id)} is pressed onto ${label(sq.track.id)}`,
          detail: `They are drawn ${fmtNum(sq.depth, 1)} mm into each other where ${label(sq.wheel.id)} runs on ${label(sq.track.id)}: the squeeze that gives a rubber tyre its grip (rubber of this size gives about ${fmtNum(sq.allowed, 1)} mm), not a clash`,
          parts: [i.a, i.b],
          span: sq.wheel.span,
          basis: "geometry",
        });
        continue;
      }
      // no deeper than the looser of the two parts is made to: they touch
      if (i.depth <= overlapLimits(partsById.get(i.a), partsById.get(i.b), model.options).touch) continue;
      // something soft pressed against what it sits on, no deeper than rubber or foam of its size gives: a grommet in its
      // hole, a gasket under a lid, a pad under a board
      const soft = softSqueeze(partsById.get(i.a), partsById.get(i.b), geom);
      if (!sq && soft && i.depth <= soft.allowed) {
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: "pass",
          title: `${label(soft.soft.id)} is squeezed by ${label(soft.on.id)}`,
          detail: `${label(soft.soft.id)} is drawn ${fmtNum(i.depth, 2)} mm into ${label(soft.on.id)} (${fmtNum(i.volume, 1)} mm³): ${soft.soft.material ?? "its material"} gives that much (up to about ${fmtNum(soft.allowed, 1)} mm for a part its size), so it is a squeeze, not a clash`,
          parts: [i.a, i.b],
          span: soft.soft.span,
          basis: "geometry",
        });
        continue;
      }
      clashes++;
      if (sq) {
        const deep = Number.isFinite(sq.depth) ? `${fmtNum(sq.depth, 1)} mm` : `${fmtNum(i.volume, 1)} mm³`;
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: "fail",
          title: `${label(sq.wheel.id)} is drawn ${deep} into ${label(sq.track.id)}`,
          detail: sq.allowed > 0 ? `${label(sq.wheel.id)} runs on ${label(sq.track.id)}, and rubber of this size gives about ${fmtNum(sq.allowed, 1)} mm: drawn ${deep} in, it jams or tears` : `${label(sq.wheel.id)} runs on ${label(sq.track.id)}, but neither is rubber, so nothing gives: drawn ${deep} into each other they jam`,
          fix:
            sq.allowed > 0
              ? `Move ${sq.wheel.name} at least ${fmtNum(Math.max(0.1, sq.depth - sq.allowed), 1)} mm away from ${sq.track.name} (a tyre pressed in 0.5 to ${fmtNum(Math.max(0.5, sq.allowed), 1)} mm grips well).`
              : `Place ${sq.wheel.name} so its rim just touches ${sq.track.name} (move it ${Number.isFinite(sq.depth) ? fmtNum(sq.depth, 1) : "the overlap's depth in"} mm away), or give it a rubber tyre (material: "TPU" or "Natural rubber") to be pressed in.`,
          parts: [i.a, i.b],
          span: sq.wheel.span,
          margin: -i.volume,
          basis: "geometry",
        });
        continue;
      }
      const deep = Number.isFinite(i.depth) ? `${fmtNum(i.depth, 2)} mm deep at its thickest` : undefined;
      const amount = `${fmtNum(i.volume, i.volume < 1 ? 2 : 1)} mm³ of solid overlap`;
      const limits = overlapLimits(partsById.get(i.a), partsById.get(i.b), model.options);
      // a nut the right size for its hex pocket, but turned in it: its corners against the pocket's flats
      const turned = turnedInPocket(partsById.get(i.a), partsById.get(i.b), pocketsOf);
      if (turned) {
        const deg = fmtNum(turned.turn, 0);
        const what = turned.nut.libKind === "nut" ? "the nut" : label(turned.nut.id);
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: i.depth > limits.clash ? "fail" : "warn",
          title: `${label(turned.nut.id)} is turned ${deg}° in its hex pocket in ${label(turned.in.id)}`,
          detail: `The pocket fits ${what} across the flats, but it is turned ${deg}° from it, so ${what}'s corners stand ${fmtNum(turned.by, 2)} mm into the pocket's walls (${amount}): ${what} will not go in.`,
          fix: `Turn the pocket ${deg}° about its axis (${turned.rot > -29.5 && turned.rot < 0 ? `take ${deg} off` : `add ${deg} to`} the rot: of its hexagon) so its flats line up with ${what}'s, or turn ${what} ${deg}° instead. Moving either one does not help.`,
          parts: [i.a, i.b],
          span: turned.in.span ?? turned.nut.span,
          margin: -i.depth,
          at: i.center,
          figure: `turned ${deg}°, corners ${fmtNum(turned.by, 2)} mm in`,
          // the pocket's hexagon turned by that much (the other way too, should its sketch be drawn mirrored: 30° is
          // the same either way)
          ...(turned.in.kind === "part" ? { tryFix: turnIdeas(turned.in.name, turned.af, turned.rot) } : {}),
          basis: "geometry",
        });
        continue;
      }
      // a screw longer than its hole is deep: its tip in the bottom of the hole
      const tip = screwBottoms(i, partsById.get(i.a), partsById.get(i.b), kernel);
      if (tip) {
        const by = fmtNum(tip.by, 2);
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: i.depth > limits.clash ? "fail" : "warn",
          title: `${label(tip.screw.id)} bottoms out in ${label(tip.in.id)}`,
          detail: `It is ${by} mm longer than its hole is deep: the tip meets the bottom of the hole before the head is down, so it cannot clamp what it holds (${amount}).`,
          fix: bottomsFix(tip),
          parts: [i.a, i.b],
          span: tip.screw.span,
          margin: -i.depth,
          at: i.center,
          figure: `${by} mm too long`,
          ...screwIdea(tip),
          basis: "geometry",
        });
        continue;
      }
      // too shallow to stop the parts going together, deep enough that parts made to these sizes are tight there
      if (i.depth <= limits.clash) {
        items.push({
          id: `int:${i.a}|${i.b}`,
          category: "interference",
          status: "warn",
          title: `${label(i.a)} is drawn ${fmtNum(i.depth, 2)} mm into ${label(i.b)}`,
          detail: `${amount}, ${deep}. That is more than parts that only touch come out at (under ${fmtNum(limits.touch, 2)} mm for parts made this way) and less than would stop them going together: made to these sizes they are tight there, or one sits ${fmtNum(i.depth, 2)} mm proud.`,
          fix: `${overlapFix(i, partsById.get(i.a), partsById.get(i.b), kernel, geom) ?? "Place them from the same numbers as the faces they meet, so they touch without overlapping."} If they are meant to be pressed together, draw them touching and say how they are held with held:.`,
          parts: [i.a, i.b],
          span: partsById.get(i.a)?.span,
          margin: -i.depth,
          at: i.center,
          figure: `${fmtNum(i.depth, 2)} mm in, touching is under ${fmtNum(limits.touch, 2)}`,
          ...ideas(moveOutIdeas(i.mesh, i.depth, partsById.get(i.a), partsById.get(i.b), geom)),
          basis: "geometry",
        });
        continue;
      }
      items.push({
        id: `int:${i.a}|${i.b}`,
        category: "interference",
        status: "fail",
        title: `${label(i.a)} overlaps ${label(i.b)}`,
        detail: deep ? `${amount}, ${deep}` : amount,
        fix: overlapFix(i, partsById.get(i.a), partsById.get(i.b), kernel, geom),
        parts: [i.a, i.b],
        span: partsById.get(i.a)?.span,
        margin: Number.isFinite(i.depth) ? -i.depth : undefined,
        at: i.center,
        ...(Number.isFinite(i.depth) ? { figure: `${fmtNum(i.depth, 2)} mm in, ${fmtNum(limits.clash, 2)} at most` } : {}),
        ...ideas(moveOutIdeas(i.mesh, i.depth, partsById.get(i.a), partsById.get(i.b), geom)),
        basis: "geometry",
      });
    }
    // a made part in several solids that do not touch: a feature that misses the body, or two parts in one
    // (not bought or stand-in parts, such as a printed number's separate digits)
    const split = new Set<string>();
    for (const p of model.parts) {
      const pc = kernel.pieces?.[p.hash];
      if (!pc || p.kind !== "part" || p.imported || p.processNone || split.has(p.hash)) continue;
      split.add(p.hash);
      const same = model.parts.filter((q) => q.hash === p.hash);
      const where = pc.others.map((o) => `${fmtNum(o.volume, 1)} mm³ at ${pt(applyXforms(o.at, p.xf))}`).join("; ");
      items.push({
        id: `pieces:${p.name}`,
        category: "build",
        status: "warn",
        title: `${p.label} is ${pc.count} separate pieces`,
        detail: `It is made of ${pc.count} solids that do not touch. Besides the main body: ${where}${pc.count - 1 > pc.others.length ? " and more" : ""}${same.length > 1 ? ` (in each of its ${same.length} copies)` : ""}. A feature placed where it misses the body floats in the air and would fall off when made.`,
        fix: "Move or extend the loose feature so it overlaps the body slightly, or make it a part of its own if it really is separate.",
        parts: same.map((q) => q.id),
        span: p.span,
        basis: "geometry",
      });
    }
    yield* breath();
    const solids = model.parts.length;
    if (!clashes) {
      items.push({ id: "int:none", category: "interference", status: "pass", title: "No solid interference", detail: `${solids} solids. Of the ${kernel.pairsTested} pairs close enough to meet, none is drawn into the other deeper than parts that only touch.`, basis: "geometry" });
    }
    // a hex head sitting in a hex pocket is held by it: it needs no tool, the nut at the other end is turned
    const pockets = hexPockets(model.parts.filter((p) => p.kind === "part"));
    const captiveHead = (p: EvalPart | undefined): boolean => {
      const f = p?.fastener;
      if (!f || f.head !== "hex") return false;
      // headD is across the corners; a spanner fits across the flats
      const af = (f.headD * Math.sqrt(3)) / 2;
      const h = Math.max(1, af * 0.4);
      const c: V3 = [f.headTop[0] - f.outward[0] * (h / 2), f.headTop[1] - f.outward[1] * (h / 2), f.headTop[2] - f.outward[2] * (h / 2)];
      return pockets.some((pk) => pk.af >= af - 0.2 && pk.af <= af + 1.2 && vlen(vsub(pk.center, c)) <= pk.depth / 2 + h / 2 + 1);
    };
    for (const k of kernel.access) {
      const p = partsById.get(k.id);
      if (k.blockedBy.length && captiveHead(p)) {
        items.push({
          id: `access:${k.id}`,
          category: "access",
          status: "pass",
          title: `Tool access: ${p?.label ?? k.id}`,
          detail: "Its head sits in a hex pocket that stops it turning, so it needs no tool; the nut at the other end is the one turned",
          parts: [k.id],
          span: p?.span,
          basis: "geometry",
        });
        continue;
      }
      // a part that slides with an axis (or a screw that does) is moved out of the way by hand to reach the screw
      const slid = k.blockedBy.filter((b) => (carried.has(b) || carried.has(k.id)) && carried.get(b) !== carried.get(k.id));
      const a = slid.length ? { ...k, blockedBy: k.blockedBy.filter((b) => !slid.includes(b)) } : k;
      items.push({
        id: `access:${a.id}`,
        category: "access",
        status: a.blockedBy.length ? "fail" : "pass",
        title: `Tool access: ${p?.label ?? a.id}`,
        detail: a.blockedBy.length
          ? `A ${p?.fastener ? (p.fastener.tool ?? fmtNum(p.fastener.key) + " mm hex key") : "tool"} is blocked by ${a.blockedBy.map(label).join(", ")}`
          : `${p?.fastener ? (p.fastener.tool ?? fmtNum(p.fastener.key) + " mm hex key").replace(/^./, (c) => c.toUpperCase()) : "Tool"} reaches the head (${slid.length ? `with ${[...new Set(slid.map(label))].join(", ")} slid along ${slid.length === 1 ? "its" : "their"} axis out of the way` : "removable covers off"})`,
        ...(a.blockedBy.length && p?.fastener
          ? { fix: `The tool needs a straight path of ${fmtNum(p.fastener.toolD ?? p.fastener.key + 1.5, 1)} mm across and 35 mm long out from the head along ${dirName(p.fastener.outward)}. Cut an access hole of at least ${fmtNum((p.fastener.toolD ?? p.fastener.key + 1.5) + 1, 1)} mm through ${a.blockedBy.map(label).join(", ")} in line with the screw, move the screw clear of ${a.blockedBy.length === 1 ? "it" : "them"}, put it in from the other side with the nut here, or mark the part in the way removable if it comes off to assemble.` }
          : {}),
        parts: [a.id, ...a.blockedBy],
        span: p?.span,
        ...(a.blockedBy.length && p?.fastener ? { at: p.fastener.headTop, figure: "no room for the tool" } : {}),
        basis: "geometry",
      });
    }
    yield* breath();
    for (const env of kernel.envelopes) {
      const p = partsById.get(env.id);
      items.push({
        id: `env:${env.id}`,
        category: "motion",
        status: env.hits.length ? "fail" : "pass",
        title: `${p?.label ?? env.id} turns freely`,
        detail: env.hits.length ? `Its swept tip circle cuts into ${env.hits.map(label).join(", ")}` : "Swept tip circle clears all static parts",
        ...(env.hits.length && p?.gear ? { fix: `Keep ${env.hits.map(label).join(", ")} out of the ${fmtNum(tipDiameter(p.gear.m, p.gear.z), 1)} mm circle the teeth sweep about the axis through ${pt(p.gear.center)}: at least ${fmtNum(tipDiameter(p.gear.m, p.gear.z) / 2 + 1, 1)} mm from the axis over the gear's ${fmtNum(p.gear.width, 1)} mm face, or recess ${env.hits.length === 1 ? "it" : "them"} there.` } : {}),
        parts: [env.id, ...env.hits],
        span: p?.span,
        basis: "geometry",
      });
    }
  }
  yield* breath();
  items.push(...(yield* paced(alone(model, "gears"))));
  yield* breath();
  items.push(...(yield* paced(alone(model, "fasteners"))));
  yield* breath();
  // a part given its real mass (a hollow frame modelled solid) weighs that, wherever weight matters
  const volumeOf = (p: EvalPart) => massVolume(p, geom(p.hash)?.volume, materialDensity(p.material));
  items.push(...holdChecks(model, holds, kernel, volumeOf));
  yield* breath();
  items.push(...(yield* paced(completeSteps(model, holds, kernel, inputs.mesh))));
  yield* breath();
  items.push(...(yield* paced(alone(model, "links"))));
  if (kernel && inputs.mesh) {
    const sweep = { model, holds, kernel, mesh: inputs.mesh, ignore: contactPairs(model) };
    if (typeof inputs.sweepLater === "function") inputs.sweepLater(sweep);
    else if (inputs.sweepLater) stashSweep(sweep);
    else items.push(...sweepChecks(sweep.model, sweep.holds, sweep.kernel, sweep.mesh, sweep.ignore));
    yield* breath();
    items.push(...stabilityChecks(model, holds, kernel, inputs.mesh, volumeOf));
    yield* breath();
    items.push(...gravityChecks(model, holds, kernel, inputs.mesh, volumeOf));
    yield* breath();
    items.push(...ropeChecks(model, holds, kernel, inputs.mesh, volumeOf, gravityLoads(model, holds, kernel, inputs.mesh, volumeOf)));
    yield* breath();
  }
  if (inputs.mesh && model.parts.some((p) => p.oring)) items.push(...oringChecks(model, holds, inputs.mesh));
  if (model.machine?.roundBelts?.length) items.push(...roundBeltChecks(model, holds, kernel && inputs.mesh ? gravityHolds(model, holds, kernel, inputs.mesh, volumeOf).pulls : []));
  items.push(...(yield* paced(alone(model, "sheets"))));
  items.push(...(yield* paced(alone(model, "chains"))));
  yield* breath();
  items.push(
    ...uciChecks(
      model,
      inputs.mesh,
      weigher(model.parts, (p) => {
        const g = geom(p.hash);
        return g && { volume: g.volume, mesh: inputs.mesh?.(p.hash) };
      }),
    ),
  );
  yield* breath();
  items.push(...(yield* paced(alone(model, "machine"))));
  yield* breath();
  // (what was worked out ahead and not asked for is not kept for a second report)
  ahead.delete(model);

  // things geometry cannot prove
  if (model.parts.some((p) => p.motion)) {
    items.push({ id: "analysis:loads", category: "info", status: "info", title: "Torque, tooth strength and wear", detail: "Not verified yet. Add an analysis block with drive:, torque: and speed: (or ask Claude to) to check tooth bending, bearing life and shaft torsion, then test a printed prototype.", basis: "needs analysis" });
  }
  if (model.parts.some((p) => p.kind === "part" && isPrinted(p.material))) {
    items.push({ id: "analysis:print", category: "info", status: "info", title: "Print tolerances", detail: "Hole and boss fits assume a calibrated printer (±0.15 mm). Print a fit test before a full build.", basis: "needs analysis" });
  }

  spent += performance.now() - at;
  return finishReport(items, spent + (kernel?.ms ?? 0));
}

/** Order items by status and count them (also used when analysis results are merged in later). */
export function finishReport(items: CheckItem[], ms: number): CheckReport {
  const order: Record<CheckStatus, number> = { fail: 0, warn: 1, pending: 2, pass: 3, info: 4 };
  items.sort((a, b) => order[a.status] - order[b.status]);
  const counts: Record<CheckStatus, number> = { pass: 0, fail: 0, warn: 0, pending: 0, info: 0 };
  for (const i of items) counts[i.status]++;
  return { items, counts, ms };
}

const dirName = (d: V3) => {
  const k = [0, 1, 2].reduce((a, b) => (Math.abs(d[b]) > Math.abs(d[a]) ? b : a), 0);
  return Math.abs(d[k]) > 0.97 ? `${d[k] > 0 ? "+" : "-"}${"XYZ"[k]}` : pt(d);
};

/** What to do about a screw that bottoms out: the length that fits, and a deeper hole where the hole is ours to make. */
/** The longest a screw that bottoms out could be (half a millimetre left past its tip, as a blind hole wants), and the longest sold for its head and thread that is no longer. */
function bottomsLength(tip: { screw: EvalPart; by: number }): { fits: number; best?: number } {
  const f = tip.screw.fastener;
  const fits = f?.length ? Math.floor((f.length - tip.by - 0.5) * 10 + 1e-6) / 10 : 0;
  const t = threadSpec(f?.size);
  const head = HEAD_TYPES.find((h) => h === f?.head);
  const sold = t && head && fits > 0 ? stockLengths(head as HeadType, t).filter((L) => L <= fits + 1e-6) : [];
  return { fits, best: sold.length ? sold[sold.length - 1] : undefined };
}

function bottomsFix(tip: { screw: EvalPart; in: EvalPart; by: number }): string {
  const f = tip.screw.fastener;
  const size = f?.size ?? "screw";
  const { fits, best } = bottomsLength(tip);
  const shorter = best
    ? `Use an ${size}×${fmtNum(best, 1)} here (this one is ${fmtNum(f!.length!, 1)} mm long, and ${fmtNum(fits, 1)} mm is the most that fits)`
    : fits > 0
      ? `Use an ${size} screw no longer than ${fmtNum(fits, 1)} mm here (it is ${fmtNum(f!.length!, 1)} mm)`
      : `Use a shorter ${size} screw`;
  const bought = tip.in.kind === "component" || tip.in.processNone || tip.in.imported;
  if (bought) return `${shorter}, or put more under its head: the thread in ${tip.in.label || tip.in.name} is as deep as it comes.`;
  return `${shorter}, or make the hole in ${tip.in.name} at least ${fmtNum(tip.by + 0.5, 1)} mm deeper: a blind hole wants half a millimetre or more past the screw's tip.`;
}

const ideas = (list: FixIdea[]): { tryFix?: FixIdea[] } => (list.length ? { tryFix: list } : {});

/** A screw that bottoms out, the longest sold that fits: every copy its block places changes, and the trial checks them all. */
function screwIdea(tip: { screw: EvalPart; by: number }): { tryFix?: FixIdea[] } {
  const { best } = bottomsLength(tip);
  return best && tip.screw.libKind === "screw" ? { tryFix: [{ k: "screw-length", block: tip.screw.name, length: best }] } : {};
}

function turnIdeas(block: string, af: number, rot: number): FixIdea[] {
  // a hexagon turned 30° one way is turned 30° the other
  const deg = Math.abs(Math.abs(rot) - 30) < 0.01 ? 30 : Math.round(rot * 100) / 100;
  const ideas: FixIdea[] = [{ k: "turn-hex", block, af, deg }];
  if (Math.abs(Math.abs(deg) - 30) > 0.5) ideas.push({ k: "turn-hex", block, af, deg: -deg });
  return ideas;
}

/**
 * When an overlap is a nut (or another hex-bodied part) in a hex pocket that fits it across the flats but is turned
 * from it, so its corners stand into the pocket's walls: the nut, the part with the pocket, the least turn that lines
 * them up (degrees, at most 30; `rot` the same turn of the pocket about its axis, with its sign) and how far its
 * corners stand in.
 */
function turnedInPocket(a: EvalPart | undefined, b: EvalPart | undefined, pocketsOf: (p: EvalPart) => Hexagon[]): { nut: EvalPart; in: EvalPart; turn: number; rot: number; by: number; af: number } | null {
  for (const [nut, host] of [
    [a, b],
    [b, a],
  ] as const) {
    if (!nut || !host || host.kind !== "part") continue;
    const hex = hexBody(nut);
    if (!hex) continue;
    for (const pk of pocketsOf(host)) {
      if (Math.abs(vdot(pk.axis, hex.axis)) < 0.995 || pk.af < hex.af - 0.05 || pk.af > hex.af + 1.5) continue;
      // in the pocket: on its axis, and overlapping it along the axis
      const d = vsub(hex.center, pk.center);
      const along = vdot(d, pk.axis);
      if (vlen(vsub(d, vscale(pk.axis, along))) > 0.3 || Math.abs(along) >= (pk.depth + hex.depth) / 2) continue;
      // the angle from a corner of the pocket to one of the nut's, about the axis, then to the nearest pocket corner
      const flat = (v: V3): V3 => vsub(v, vscale(pk.axis, vdot(v, pk.axis)));
      const c1 = flat(pk.corner);
      const c2 = flat(hex.corner);
      const ang = (((Math.atan2(vdot(vcross(c1, c2), pk.axis), vdot(c1, c2)) * 180) / Math.PI) % 60 + 60) % 60;
      const turn = Math.min(ang, 60 - ang);
      // a corner of the nut against the pocket's wall there (the pocket's flats are 30° from its corners)
      const by = hex.af / Math.sqrt(3) - pk.af / 2 / Math.cos(((30 - turn) * Math.PI) / 180);
      if (by > 0.02) return { nut, in: host, turn, rot: ang <= 30 ? ang : ang - 60, by, af: pk.af };
    }
  }
  return null;
}

/**
 * When an overlap is the tip of a screw in the bottom of its hole: the screw, what it is in and how much too long it is.
 * The overlap starts at the screw's tip and is short beside the screw.
 */
function screwBottoms(i: Interference, a: EvalPart | undefined, b: EvalPart | undefined, kernel: NonNullable<ReportInputs["kernel"]>): { screw: EvalPart; in: EvalPart; by: number } | null {
  const P = i.mesh?.positions;
  if (!a || !b || !P || P.length < 9) return null;
  for (const [screw, other] of [
    [a, b],
    [b, a],
  ] as const) {
    const f = screw.fastener;
    const box = kernel.boxes?.[screw.id];
    if (!f || !box || other.fastener) continue;
    const u = f.outward;
    // the screw's tip: the end of it furthest from where its head faces
    let tip = Infinity;
    for (let c = 0; c < 8; c++) tip = Math.min(tip, box[c & 1][0] * u[0] + box[(c >> 1) & 1][1] * u[1] + box[(c >> 2) & 1][2] * u[2]);
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < P.length; k += 3) {
      const h = P[k] * u[0] + P[k + 1] * u[1] + P[k + 2] * u[2];
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
    }
    const along = hi - lo;
    if (lo > tip + 0.05 || along <= 0) continue;
    // short beside the screw, or (however long) ending at the bottom of the hole the screw is in: it ran out of hole
    if ((along <= Math.max(0.5, 0.4 * (f.length ?? 0)) && along <= 1.5 * i.depth + 0.05) || holeEndsAt(other, screw, u, hi)) return { screw, in: other, by: along };
  }
  return null;
}

/** Whether `host` has a hole on the screw's line whose bottom is at `top` along u (where the overlap stops). */
function holeEndsAt(host: EvalPart, screw: EvalPart, u: V3, top: number): boolean {
  const shank = partCylinders(screw).find((c) => c.role === "screw");
  if (!shank) return false;
  for (const h of partCylinders(host)) {
    if (h.side !== "hole" || Math.abs(vdot(h.axis, shank.axis)) < 0.995) continue;
    if (lineDistance(cylMid(h), shank.at, shank.axis) > Math.max(0.3, 0.03 * h.d)) continue;
    if (Math.abs(Math.min(vdot(h.at, u), vdot(cylEnd(h), u)) - top) < 0.3) return true;
  }
  return false;
}

/**
 * When one of two overlapping parts is rubber or foam and the other is not: which, and how deep it may be pressed
 * (a quarter of its own smallest side, as a gasket or a grommet is, and never more than rubber gives anywhere).
 */
function softSqueeze(a: EvalPart | undefined, b: EvalPart | undefined, geom: GeomLookup): { soft: EvalPart; on: EvalPart; allowed: number } | null {
  if (!a || !b || isSoft(a) === isSoft(b)) return null;
  const [soft, on] = isSoft(a) ? [a, b] : [b, a];
  const box = geom(soft.hash)?.bbox;
  if (!box) return null;
  const least = Math.min(box[1][0] - box[0][0], box[1][1] - box[0][1], box[1][2] - box[0][2]);
  return { soft, on, allowed: Math.min(squeezeAllowed(a, b, undefined), 0.25 * least) };
}

/**
 * What to do about an overlap, worked out from where the parts overlap: the same part twice, one part sunk
 * wholly in another (a pocket or bore not cut), or a slab of overlap whose thinnest side says how far to move.
 */
function overlapFix(i: Interference, a: EvalPart | undefined, b: EvalPart | undefined, kernel: NonNullable<ReportInputs["kernel"]>, geom: GeomLookup): string | undefined {
  if (!a || !b) return undefined;
  const va = geom(a.hash)?.volume;
  const vb = geom(b.hash)?.volume;
  if (a.hash === b.hash && va && i.volume > 0.9 * va) return `${a.name} and ${b.name} are the same shape in the same place: one is a copy left behind. Delete it, or move it to where the second one belongs.`;
  const small = va !== undefined && vb !== undefined ? (va <= vb ? a : b) : undefined;
  const big = small === a ? b : a;
  const vs = small === a ? va : vb;
  if (small && vs && i.volume > 0.85 * vs) return `${small.name} sits wholly inside ${big.name}. If it fits into ${big.name}, cut its seat: cut ${small.libKind ? "a pocket or bore the size of " + small.name : small.name} from ${big.name} (with running or press clearance); otherwise move ${small.name} out to where it mounts.`;
  // the overlap's thinnest side is how far apart to move them, along that axis (its depth, the widest ball inside it,
  // is in the item's detail: "thick" here, so the two numbers are not both called deep)
  let lo: V3 = [i.center[0], i.center[1], i.center[2]];
  let hi: V3 = [...lo];
  const P = i.mesh?.positions;
  if (P && P.length >= 9) {
    lo = [Infinity, Infinity, Infinity];
    hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < P.length; k += 3)
      for (let d = 0; d < 3; d++) {
        lo[d] = Math.min(lo[d], P[k + d]);
        hi[d] = Math.max(hi[d], P[k + d]);
      }
  } else {
    const r = Math.cbrt(i.volume) / 2;
    lo = lo.map((x) => x - r) as V3;
    hi = hi.map((x) => x + r) as V3;
  }
  const ext = [0, 1, 2].map((d) => hi[d] - lo[d]);
  const axis = [0, 1, 2].reduce((m, d) => (ext[d] < ext[m] ? d : m), 0);
  const ba = kernel.boxes?.[i.a];
  const bb = kernel.boxes?.[i.b];
  const ca = ba ? (ba[0][axis] + ba[1][axis]) / 2 : 0;
  const cb = bb ? (bb[0][axis] + bb[1][axis]) / 2 : 0;
  const sign = ca >= cb ? "+" : "-";
  const other = sign === "+" ? "-" : "+";
  const by = fmtNum(ext[axis] + 0.1, 2);
  return `They overlap in a ${ext.map((x) => fmtNum(x, 1)).join(" × ")} mm region around ${pt([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2])}, ${fmtNum(ext[axis], 2)} mm thick along ${"XYZ"[axis]}. Move ${a.name} ${by} mm along ${sign}${"XYZ"[axis]} (or ${b.name} along ${other}${"XYZ"[axis]}), or trim the one that should give way. Place them from the same numbers as the faces they meet, so they touch without overlapping.`;
}

function mapReq(s: ReqStatus, level: "hard" | "soft"): CheckStatus {
  if (s === "pass") return "pass";
  if (s === "pending") return "pending";
  if (s === "error") return "fail";
  return level === "soft" ? "warn" : "fail";
}

import { geoKey } from "../lang/values";
const keyOf = geoKey;
