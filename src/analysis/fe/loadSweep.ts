import { runStructural } from "./structural";
import { structuralVerdict } from "../summary";
import { pendulumTrial } from "../verify/pendulum";
import { sweepForce, type SweepStudy, type SweepRequest, type SweepSeries, type SweepRow, type Comparison } from "./sweepRequest";
import type { V3 } from "../spec";

// Only the magnitude changes. The endpoint fields include the constant
// gravity load. PCG verifies the actual residual at every sample.
export function loadSweep(study: SweepStudy, reuse: boolean, progress: (frac: number) => void = () => {}): SweepSeries {
  const { input, spec, low, high, count } = study;
  const original = sweepForce(input),
    load = input.loads[0];
  if (!original || load.t !== "force") throw Error("Choose a static study on one printed part with one applied force and fixed supports.");
  if (!Number.isInteger(count) || count < 1 || count > 40 || !Number.isFinite(high) || !Number.isFinite(low) || low <= 0 || (count > 1 && low >= high))
    throw Error("Check the force range and choose up to 40 loads.");
  const start = performance.now();
  const rows: SweepRow[] = [];
  const fields: Float64Array[] = [];
  const order = count === 1 ? [0] : [0, count - 1, ...Array.from({ length: count - 2 }, (_, i) => i + 1)];
  for (const [step, index] of order.entries()) {
    const t = count === 1 ? 0 : index / (count - 1),
      force = low + t * (high - low);
    const f = load.f.map((x) => x * (force / original)) as V3;
    if (!f.every(Number.isFinite)) throw Error("The requested force is out of range.");
    const target = { ...input, loads: [{ ...load, f }] };
    let guess: Float64Array | undefined;
    const [a, b] = fields;
    if (reuse && a && b && a.length === b.length) {
      guess = new Float64Array(a.length);
      for (let i = 0; i < a.length; i++) guess[i] = a[i] + t * (b[i] - a[i]);
    }
    const capture =
      reuse && step < 2
        ? (u: Float64Array) => {
            fields[step] = u.slice();
          }
        : undefined;
    let r = runStructural(target, undefined, { guess, capture });
    const close = (v: number, limit?: number) => limit != null && Math.abs(v - limit) < 1e-4 * Math.max(1, Math.abs(limit));
    if (guess && (r.large || !r.solve.converged || close(r.minSafety.value, input.safety) || close(r.maxDisp.value, input.maxDeflection))) {
      guess = undefined;
      r = runStructural(target);
    }
    if (r.large) {
      reuse = false;
      fields.length = 0;
    }
    if (!r.solve.converged || ![r.maxDisp.value, r.maxStress.value, r.solve.residual].every(Number.isFinite) || Number.isNaN(r.minSafety.value))
      throw Error(`No converged answer at ${force.toFixed(2)} N. Check the ordinary analysis first.`);
    rows[index] = {
      force,
      displacement: r.maxDisp.value,
      stress: r.maxStress.value,
      safety: r.minSafety.value,
      verdict: structuralVerdict(spec, r),
      iterations: r.solve.iterations,
      residual: r.solve.residual,
      threads: r.solve.threads ?? 1,
      rust: !!r.solve.core,
      reused: !!guess,
      warnings: r.warnings,
    };
    progress((step + 1) / count);
  }
  return { ms: performance.now() - start, rows };
}

export function runSweepRequest({ sweep, mode }: SweepRequest, progress: (stage: string, frac: number) => void): Comparison {
  if (mode !== "compare")
    return { result: loadSweep(sweep, mode === "sweep", (f) => progress(mode === "check" ? "Independent check" : "Solving loads", f)) };
  const trial = (fast: boolean) => {
    const t = performance.now();
    const data = pendulumTrial(fast);
    return { ...data, ms: performance.now() - t };
  };
  progress("Measuring hinge motion", 0.02);
  for (const fast of [false, true]) pendulumTrial(fast, { seconds: 3 });
  const motion = { before: trial(false), after: trial(true) };
  progress("Warming the structural solver", 0.1);
  loadSweep({ ...sweep, count: 1 }, false);
  const reference = loadSweep(sweep, false, (f) => progress("Independent solves", 0.15 + 0.425 * f));
  const result = loadSweep(sweep, true, (f) => progress("Reusing end loads", 0.575 + 0.425 * f));
  return { motion, reference, result };
}
