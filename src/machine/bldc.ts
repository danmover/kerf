// What brushless motors on speed controllers draw. A brushless motor's rating (i_max) is the battery current at full
// throttle with its maker's test prop or fan; the speed controller passes that on to its battery. A test rig, a fan or
// a vehicle can hold full throttle. A multirotor hovers on a small share of it and only goes to full throttle in a
// punch-out lasting a few seconds, so its battery, plugs and wires work at the hover current and take full throttle as
// a burst. A cap on the throttle in the firmware (thrust_cap: the share of the full thrust it allows) lowers both.

import { catalogPart } from "./catalog";
import type { CatalogPart, MachineData } from "./types";

/** How long a multirotor holds full throttle in a punch-out, s: what its wires must take as a burst. */
export const PUNCH_S = 5;
/** Each phase lead carries the motor current two thirds of the time (six-step drive): this share of it, RMS. */
export const PHASE_RMS = Math.sqrt(2 / 3);
/** A multirotor's bought parts are about this share of what it weighs: the rest is the frame and the wiring. */
const BOUGHT_SHARE = 0.8;

export interface Brushless {
  comp: string;
  index: number;
  part: CatalogPart;
  /** battery current at full throttle (the firmware's cap applied), A */
  full: number;
  /** battery current while it works: hovering for a multirotor, full throttle otherwise, A */
  run: number;
  /** the throttle (share of full speed) at full and at work: the motor current is the battery current over it */
  uFull: number;
  uRun: number;
  /** how a multirotor's hover current was worked out, to follow "hovering" in words ("on 153 g of thrust from each motor, …") */
  basis?: string;
}

export interface Propulsion {
  /** three or more brushless motors with propellers: it flies, hovering on part of its thrust */
  multirotor: boolean;
  /** the share of full thrust the firmware allows (1: none) */
  cap: number;
  /** what a multirotor is taken to weigh, g */
  massG?: number;
  motors: Brushless[];
  of: (comp: string, index: number) => Brushless | undefined;
}

const nums = (v: unknown): number[] => (typeof v === "string" ? v.split(",").map((x) => Number(x.trim())) : []);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The battery current that gives a thrust, from the maker's test (thrust and current at a few throttles) or its full
 * thrust: between test points it follows the points, and below the first it goes as thrust to the 1.5 (the power an
 * ideal rotor needs). Undefined when the motor has no thrust figures.
 */
export function currentForThrust(part: CatalogPart, g: number): number | undefined {
  const s = part.specs;
  const tg = nums(s.test_g);
  const ta = nums(s.test_a);
  if (tg.length && tg.length === ta.length && tg.every((x) => x > 0) && ta.every((x) => x >= 0)) {
    if (g <= tg[0]) return ta[0] * (g / tg[0]) ** 1.5;
    for (let k = 1; k < tg.length; k++) if (g <= tg[k]) return ta[k - 1] + ((ta[k] - ta[k - 1]) * (g - tg[k - 1])) / (tg[k] - tg[k - 1]);
    return undefined;
  }
  const full = num(s.thrust_g);
  const imax = num(s.i_max);
  if (!full || imax === undefined || g > full) return undefined;
  const i0 = num(s.i_free) ?? 0;
  return i0 + (imax - i0) * (g / full) ** 1.5;
}

/** The brushless motors of a design, what each draws, and whether the design is a multirotor. */
export function propulsion(m: MachineData): Propulsion {
  const motors: Brushless[] = [];
  let props = 0;
  let bought = 0;
  for (const c of m.components) {
    const p = catalogPart(c.catalogId);
    if (!p) continue;
    const g = num(p.specs.mass_g);
    if (g) bought += g * c.count;
    if (p.kind === "propeller") props += c.count;
  }
  // the firmware's cap on thrust: the throttle never passes its square root, and the current goes as its cube
  const caps = m.firmware.map((f) => Number(f.settings.thrust_cap)).filter((x) => x > 0 && x <= 1);
  const cap = caps.length ? Math.max(...caps) : 1;
  const uFull = Math.sqrt(cap);
  const bldc = m.components.filter((c) => catalogPart(c.catalogId)?.kind === "bldc");
  const n = bldc.reduce((a, c) => a + c.count, 0);
  const multirotor = n >= 3 && props >= 3;
  const massG = multirotor && bought > 0 ? bought / BOUGHT_SHARE : undefined;
  for (const c of bldc) {
    const part = catalogPart(c.catalogId)!;
    const imax = num(part.specs.i_max);
    if (imax === undefined) continue;
    const full = imax * uFull ** 3;
    let run = full;
    let uRun = uFull;
    let basis: string | undefined;
    if (multirotor && massG) {
      const hover = currentForThrust(part, massG / n);
      // hovering on more than the full thrust the cap allows: it works at full throttle
      if (hover !== undefined && hover < full) {
        run = Math.max(hover, num(part.specs.i_free) ?? 0);
        uRun = Math.cbrt(run / imax);
        basis = `on ${Math.round(massG / n)} g of thrust from each motor, for about ${Math.round(massG)} g all up (its bought parts weigh ${Math.round(bought)} g, with a quarter more allowed for the frame and wiring)`;
      } else if (hover === undefined && !part.specs.test_g && !part.specs.thrust_g) {
        run = full * 0.3;
        uRun = Math.cbrt(run / imax);
        basis = "on about 30 % of the full-throttle current (the motor's catalog entry gives no thrust figures)";
      }
    }
    for (let i = 0; i < c.count; i++) motors.push({ comp: c.name, index: i, part, full, run, uFull, uRun, basis });
  }
  const byKey = new Map(motors.map((b) => [`${b.comp}[${b.index}]`, b]));
  return { multirotor, cap, massG, motors, of: (comp, index) => byKey.get(`${comp}[${index}]`) };
}

/** The current in each of a brushless motor's phase leads, RMS, A: the motor current is the battery current over the throttle. */
export function phaseAmps(b: Brushless, at: "run" | "full"): number {
  return at === "full" ? (PHASE_RMS * b.full) / b.uFull : (PHASE_RMS * b.run) / b.uRun;
}
