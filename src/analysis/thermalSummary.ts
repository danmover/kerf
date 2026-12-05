// Verdicts and plain words for heat, thermal stress, buckling and the
// accuracy check. Shared by the check report, the assistant's summaries and
// the analysis tab, so all three judge a result the same way.

import { fmtNum } from "../lang/values";
import type { StructuralResult, ThermalResult } from "./fe/structural";
import type { StructuralSpec } from "./spec";

type Verdict = "pass" | "warn" | "fail";
const p3 = (p: number[]) => `(${p.map((v) => fmtNum(v, 1)).join(", ")})`;
export const degC = (t: number) => `${fmtNum(t, Math.abs(t) < 100 ? 1 : 0)} °C`;
const pct = (x: number) => `${fmtNum(x * 100, x < 0.1 ? 1 : 0)} %`;
/** Three significant figures, without trailing zeros past the point. */
const sig = (x: number) => (x === 0 ? "0" : String(Number(x.toPrecision(3))));
/** Resistance, current, voltage and power in the units that read best at their size. */
export const ohms = (r: number) => (r < 1e-4 ? `${sig(r * 1e6)} µΩ` : r < 1 ? `${sig(r * 1000)} mΩ` : r < 1000 ? `${sig(r)} Ω` : `${sig(r / 1000)} kΩ`);
export const amps = (a: number) => (a < 1 ? `${sig(a * 1000)} mA` : `${sig(a)} A`);
export const volts = (v: number) => (v < 1 ? `${sig(v * 1000)} mV` : `${sig(v)} V`);
export const watts = (w: number) => (w < 0.1 ? `${sig(w * 1000)} mW` : `${sig(w)} W`);
/** Current density, A/mm². */
export const density = (j: number) => `${sig(j)} A/mm²`;

/** How long, in words. */
export function duration(s: number): string {
  if (s < 90) return `${fmtNum(s, s < 10 ? 1 : 0)} s`;
  if (s < 5400) return `${fmtNum(s / 60, s < 600 ? 1 : 0)} min`;
  return `${fmtNum(s / 3600, 1)} h`;
}

/** Temperatures only: a heat analysis with nothing holding the parts. */
export const heatOnlySpec = (spec: StructuralSpec) => !!spec.thermal && !spec.supports.length;

export type PartTemp = ThermalResult["parts"][number];

/**
 * The part closest to (or furthest past) its temperature limit. Past the limit fails; within the last tenth of
 * the headroom above the surroundings warns, and so do assumed properties that would otherwise pass.
 */
export function temperatureVerdict(r: StructuralResult): { status: Verdict; worst: PartTemp; margin: number } | null {
  const t = r.thermal;
  if (!t?.parts.length) return null;
  let worst = t.parts[0];
  for (const p of t.parts) if (p.limit - p.max < worst.limit - worst.max) worst = p;
  const margin = worst.limit - worst.max;
  const headroom = Math.max(worst.limit - t.ambient, 1);
  let status: Verdict = margin < 0 ? "fail" : margin < 0.1 * headroom ? "warn" : "pass";
  if (status === "pass" && t.parts.some((p) => p.assumed && p.max > t.ambient + 5)) status = "warn";
  if (!t.solve.converged && status === "pass") status = "warn";
  return { status, worst, margin };
}

/** The temperature check in words: the hottest point, each part, where the heat comes from and where it goes. */
export function temperatureText(r: StructuralResult): { detail: string; fix?: string } | null {
  const t = r.thermal;
  const v = temperatureVerdict(r);
  if (!t || !v) return null;
  let detail: string;
  if (t.transient) {
    const tr = t.transient;
    const end = tr.max.at(-1) ?? t.maxTemp.value;
    detail = `After ${duration(tr.time)} from ${degC(tr.start)}, the hottest point is ${degC(end)} on ${t.maxTemp.part} near ${p3(t.maxTemp.at)}.`;
    detail +=
      tr.settles !== null
        ? ` Left running it would settle at about ${degC(tr.settles)}.`
        : tr.runsAway
          ? " Left running it would never settle: its current's heat grows faster as it warms than the cooling can take it away, so it heats until it fuses."
          : " Nothing takes the heat away, so it keeps heating for as long as it runs.";
    if (tr.overLimit) detail += ` ${tr.overLimit.part} passes its limit after ${duration(tr.overLimit.time)}.`;
  } else detail = `Hottest point ${degC(t.maxTemp.value)} on ${t.maxTemp.part} near ${p3(t.maxTemp.at)}.`;
  detail += ` Closest to its limit: ${v.worst.name} at ${degC(v.worst.max)}, limit ${degC(v.worst.limit)} (${v.worst.limitWhy}).`;
  if (t.parts.length > 1)
    detail +=
      " Each part: " +
      t.parts
        .slice(0, 8)
        .map((p) => `${p.name} ${degC(p.max)}`)
        .join(", ") +
      (t.parts.length > 8 ? ` and ${t.parts.length - 8} more` : "") +
      ".";
  const made = t.sources.reduce((a, s) => a + s.watts, 0);
  if (t.sources.length)
    detail +=
      ` Heat made: ${fmtNum(made, 2)} W (` +
      t.sources
        .slice(0, 6)
        .map((s) => `${s.label} ${fmtNum(s.watts, 2)} W${s.why ? `, ${s.why}` : ""}`)
        .join("; ") +
      (t.sources.length > 6 ? `; ${t.sources.length - 6} more` : "") +
      ").";
  detail += ` Surroundings ${degC(t.ambient)}${t.ambientWhy ? ` (${t.ambientWhy})` : ""}${t.cooling ? `, ${t.cooling}` : ""}.`;
  if (t.balance && t.balance.made > 1e-6) {
    const b = t.balance;
    const share = (x: number) => fmtNum(Math.max(0, (100 * x) / b.made), 0);
    detail += ` Where it goes: ${share(b.film)} % into the air${b.radiation > 1e-6 ? `, ${share(b.radiation)} % radiated` : ""}${Math.abs(b.held) > 0.01 * b.made ? `, ${share(b.held)} % into held surfaces` : ""}.`;
  }
  detail += currentText(r);
  let fix: string | undefined;
  if (v.status !== "pass") {
    const soft = t.parts.find((p) => p.name === v.worst.name && /softens/.test(p.limitWhy));
    const carries = t.currents?.find((c) => c.parts.some((p) => p.name === v.worst.name && p.share > 0.2));
    fix = soft
      ? `Keep the heat away from ${v.worst.name}: more cooling (cooling: "fan" or vents), a metal plate or heatsink between it and the source, standoffs, or a plastic rated hotter (PETG, ASA, PC or PA-CF).`
      : carries
        ? `Give the current through ${v.worst.name} more metal: its heat goes with the square of the current over the cross-section, so twice the section halves it (and a narrow neck heats most); or a better conductor (copper, then aluminium), or more cooling (cooling: "fan").`
        : `Give ${v.worst.name} more cooling: airflow (cooling: "fan"), a heatsink or a metal plate to spread the heat into, or less power through it.`;
  }
  return { detail, fix };
}

/**
 * Each current() through the parts in words: what it meets, the voltage across it, the heat it makes once warm and
 * cold, the parts that heat, and where it runs densest. Empty when nothing carries current.
 */
export function currentText(r: StructuralResult): string {
  const t = r.thermal;
  const cs = t?.currents;
  if (!t || !cs?.length) return "";
  const each = cs.slice(0, 4).map((c) => {
    const head = c.driven === "amps" ? `${amps(c.amps)} from ${c.from} to ${c.to} through ${ohms(c.ohms)} drops ${volts(c.volts)}` : `${volts(c.volts)} from ${c.from} to ${c.to} across ${ohms(c.ohms)} drives ${amps(c.amps)}`;
    const warmed = Math.abs(c.ohms - c.cold.ohms) > 0.005 * c.cold.ohms;
    const parts = c.parts.length > 1 ? `, ${c.parts.slice(0, 4).map((p) => `${pct(p.share)} of it in ${p.name}`).join(", ")}` : "";
    return `${c.label}: ${head} and makes ${watts(c.watts)}${warmed ? ` (${ohms(c.cold.ohms)} and ${watts(c.cold.watts)} at 20 °C, before it warms)` : ""}${parts}`;
  });
  let out = ` Current: ${each.join("; ")}${cs.length > 4 ? `; ${cs.length - 4} more` : ""}.`;
  const pk = t.currentPeak;
  if (pk) {
    const crowd = pk.typical > 0 ? pk.value / pk.typical : 1;
    out += crowd < 1.2 ? ` It runs about evenly, at ${density(pk.typical)}.` : ` It runs densest in ${pk.part} near ${p3(pk.at)}: ${density(pk.value)}, ${fmtNum(crowd, 1)}× its typical ${density(pk.typical)}, so it crowds there and heats most.`;
  }
  return out;
}

/**
 * The lowest buckling factor against the target: under 1 the loads as given buckle the parts. Where the part was also
 * drawn a little off true and followed past its buckling load (nonlinear buckling), what that part carries (its
 * collapse load, or the load that first brings its stress to the allowable, whichever comes first) under 1 fails too,
 * and under the strength target warns.
 */
export function bucklingVerdict(spec: StructuralSpec, r: StructuralResult): { status: Verdict; factor: number | null; margin: number } | null {
  if (!r.buckling || !spec.buckling) return null;
  const f = r.buckling.factors[0];
  if (f === undefined) return { status: "pass", factor: null, margin: Infinity };
  let status: Verdict = f < 1 ? "fail" : f < spec.buckling.safety ? "warn" : "pass";
  if (!r.buckling.converged && status === "pass") status = "warn";
  const carries = imperfectCarries(r);
  if (carries !== null && carries < 1) status = "fail";
  else if (carries !== null && carries < spec.safety && status === "pass") status = "warn";
  return { status, factor: f, margin: f - spec.buckling.safety };
}

/** What the part drawn a little off true carries (nonlinear buckling): its collapse load or the load that first yields it, whichever is lower; null where it was not followed, or neither is on its path. */
export function imperfectCarries(r: StructuralResult): number | null {
  const lg = r.buckling?.large;
  if (!lg) return null;
  const c = Math.min(lg.end === "collapsed" ? lg.top : Infinity, lg.firstYield ?? Infinity);
  return Number.isFinite(c) ? c : null;
}

/** A load as a share of the buckling load, in percent: to a tenth near all of it (99.8 %), else whole (87 %). */
export const ofBuckling = (x: number) => `${fmtNum(100 * x, x > 0.995 && x < 1.005 ? 1 : 0)} % of its buckling load`;

/** The part drawn a little off true and loaded on past its buckling load (nonlinear buckling), in words. */
export function largeBucklingWords(r: StructuralResult): string {
  const b = r.buckling!;
  const lg = b.large!;
  const lcr = b.factors[0];
  const last = lg.path[lg.path.length - 1];
  const off = `${fmtNum(lg.imperfection, lg.imperfection < 1 ? 2 : 1)} mm`;
  let s = `Drawn ${off} off true in its first buckled shape (${lg.given ? "as asked" : "a thousandth of its longest side"}) and loaded on past its buckling load, `;
  if (lg.end === "collapsed") s += `it collapses at ${fmtNum(lg.top, 2)}× the loads, ${ofBuckling(lg.top / lcr)}: past that it carries less the further it bends.`;
  else if (lg.end === "far") s += `it bends on without snapping: by ${fmtNum(last.lam, 2)}× the loads (${ofBuckling(last.lam / lcr)}) it has bowed ${fmtNum(last.along, 1)} mm near ${p3(lg.at)}, far past any use, and carries little more.`;
  else if (lg.end === "reached") s += `it carries twice its buckling load without collapsing, bowed ${fmtNum(last.along, 1)} mm near ${p3(lg.at)}: it stiffens as it bends, as a plate does once its middle ripples.`;
  else s += `it was followed up to ${fmtNum(last.lam, 2)}× the loads (bowed ${fmtNum(last.along, 1)} mm), short of a collapse.`;
  const sf = r.minSafety.nearBoundary && r.minSafety.away ? r.minSafety.away.value : r.minSafety.value;
  if (lg.firstYield !== null) {
    s += ` Its stress first reaches the allowable at ${fmtNum(lg.firstYield, 2)}× the loads${lg.firstYield < lcr ? ", short of its buckling load" : ""}`;
    s += lg.firstYield < 0.98 * sf ? `, as the bow bends it (drawn true, not until ${fmtNum(sf, 2)}×).` : ".";
  }
  else s += " Its stress stays under the allowable along the way.";
  if (lg.growth !== null && lg.growth >= 0.005) s += ` Under the loads as given, the bow raises its peak stress ${pct(lg.growth)}.`;
  if (lg.southwell !== null) s += ` Southwell's estimate of its buckling load from how it bows on the way up, ${fmtNum(lg.southwell, 2)}×, ${Math.abs(lg.southwell / lcr - 1) < 0.03 ? "agrees with" : "differs from"} the buckling search's.`;
  // (thin walls: read off as a plate's bow grows, which Southwell's line does not follow as the plate stiffens)
  if (lg.readOff != null) s += ` Its buckling load read off how it bows on the way up, ${fmtNum(lg.readOff, 2)}×, ${Math.abs(lg.readOff / lcr - 1) < 0.03 ? "agrees with" : "differs from"} the buckling search's.`;
  return s;
}

export function bucklingText(spec: StructuralSpec, r: StructuralResult): { detail: string; fix?: string } | null {
  const v = bucklingVerdict(spec, r);
  const b = r.buckling;
  if (!v || !b) return null;
  if (v.factor === null)
    return {
      detail:
        b.reversed !== null
          ? `Nothing buckles under these loads: they stretch the slender parts rather than press them. Reversed, they would buckle at ${fmtNum(b.reversed, 2)}× their size.`
          : "Nothing buckles under these loads: they stretch the parts rather than press them.",
    };
  const target = spec.buckling!.safety;
  let detail = `The loads would have to be ${fmtNum(v.factor, 2)}× as large to buckle the parts (target ${fmtNum(target, 1)}×); the first buckled shape moves most near ${p3(b.peaks[0])}.`;
  if (b.factors.length > 1) detail += ` The next shapes need ${b.factors.slice(1).map((x) => `${fmtNum(x, 2)}×`).join(", ")}.`;
  const carries = imperfectCarries(r);
  if (b.large) detail += ` ${largeBucklingWords(r)}`;
  else detail += ` This assumes a perfect shape and straight loads; real parts with small dents, print lines or off-centre loads buckle sooner, which is why the target is above 1.`;
  if (v.factor < 1) detail += " Under the loads as given, it buckles.";
  else if (carries !== null && carries < 1) detail += " Drawn a little off true, it fails under the loads as given.";
  return {
    detail,
    fix: v.status === "pass" ? undefined : "Make the slender walls or struts thicker, add ribs or a flange, shorten the unsupported length or brace it partway, or use a stiffer material.",
  };
}

/** The accuracy check: how far the answers moved when the elements shrank, and whether to trust them. */
export function accuracyText(r: StructuralResult): { status: Verdict; detail: string } | null {
  const c = r.convergence;
  if (!c) return null;
  const moves: string[] = [];
  if (!r.heatOnly) moves.push(`deflection ${pct(c.change.disp)}`, `stress ${pct(c.change.stress)}`, `safety factor ${pct(c.change.safety)}`);
  if (c.change.temp !== undefined) moves.push(`temperature rise ${pct(c.change.temp)}`);
  if (c.change.buckling !== undefined) moves.push(`buckling factor ${pct(c.change.buckling)}`);
  let detail = `Solved with ${fmtNum(c.coarse.h, 2)} mm elements and again with ${fmtNum(c.fine.h, 2)} mm (${c.coarse.elements.toLocaleString("en")} then ${c.fine.elements.toLocaleString("en")} elements): ${moves.join(", ")} moved.`;
  detail +=
    c.verdict === "converged"
      ? " The answers have settled, so the element size is not what limits them."
      : c.verdict === "close"
        ? " Close to settled: expect the true values within about the change shown."
        : " Not settled yet: the elements are too large for these answers; use a smaller resolution: before relying on them.";
  if (c.singular) detail += ` The peak stress at a support or load keeps rising (${fmtNum(c.coarse.peak, 1)} → ${fmtNum(c.fine.peak, 1)} MPa): it is a singularity of the idealised fixing, so judge the part by the stress a short way off.`;
  if (c.limited) detail += " The second solve could not use much smaller elements, so this check is weak.";
  return { status: c.verdict === "converged" ? "pass" : "warn", detail };
}
