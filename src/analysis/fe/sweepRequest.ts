import type { StructuralInput } from "./structural";
import type { StructuralSpec } from "../spec";
import type { pendulumTrial } from "../verify/pendulum";

export interface SweepStudy {
  input: StructuralInput;
  spec: StructuralSpec;
  low: number;
  high: number;
  count: number;
}
export type SweepRequest = { sweep: SweepStudy; mode: "compare" | "sweep" | "check" };
export interface SweepRow {
  force: number;
  displacement: number;
  stress: number;
  safety: number;
  verdict: string;
  iterations: number;
  residual: number;
  threads: number;
  rust: boolean;
  reused: boolean;
  warnings: string[];
}
export interface SweepSeries {
  ms: number;
  rows: SweepRow[];
}
type Motion = ReturnType<typeof pendulumTrial> & { ms: number };
export interface Comparison {
  motion?: { before: Motion; after: Motion };
  reference?: SweepSeries;
  result: SweepSeries;
}
export type SweepResponse = { type: "step"; stage: string; frac: number } | { type: "finished"; report: Comparison } | { type: "error"; message: string };

export function sweepForce(i: StructuralInput) {
  if (
    i.parts.length !== 1 ||
    !(i.printed || i.parts[0].print) ||
    i.loads.length !== 1 ||
    i.loads[0].t !== "force" ||
    i.parts[0].beam ||
    i.parts[0].shell ||
    i.elements ||
    i.large ||
    i.preload?.length ||
    i.touching ||
    i.fatigue ||
    i.thermal ||
    i.uniformTemp !== undefined ||
    i.modes ||
    i.buckling ||
    i.drop ||
    i.shake ||
    i.random ||
    i.topology ||
    i.converge ||
    i.supports.some((s) => s.pin || s.move)
  )
    return 0;
  const f = Math.hypot(...i.loads[0].f);
  return Number.isFinite(f) ? f : 0;
}
