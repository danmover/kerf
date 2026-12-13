import type { DesignState } from "../core/engine";

type State = Pick<DesignState, "report" | "model" | "rev" | "reportRev" | "stage" | "kernelStatus" | "checksError">;
type Tone = "pass" | "fail" | "warn" | "work" | "";

/** A green verdict requires a current result with no warnings, errors or outstanding checks. */
export function checkSummary(s: State): { label: string; tone: Tone; source?: boolean } {
  if (s.kernelStatus === "loading") return { label: "starting kernel", tone: "work" };
  if (s.kernelStatus === "error") return { label: "kernel error", tone: "fail" };
  const errors = s.model?.diagnostics.reduce((n, d) => n + Number(d.severity === "error"), 0) ?? 0;
  if (errors) return { label: errors + " source error" + (errors === 1 ? "" : "s"), tone: "fail", source: true };
  if (s.checksError) return { label: "checks unavailable", tone: "fail" };
  if (s.stage !== "done" && s.stage !== "refining") return { label: "working", tone: "work" };
  if (!s.model?.parts.length) return { label: "empty design", tone: "" };
  if (!s.report || s.reportRev < s.rev) return { label: "checking", tone: "work" };
  const { fail, warn, pass, pending } = s.report.counts;
  if (fail) return { label: fail + " check" + (fail === 1 ? "" : "s") + " failing", tone: "fail" };
  if (warn) return { label: warn + " warning" + (warn === 1 ? "" : "s"), tone: "warn" };
  if (pending) return { label: pending + " pending", tone: "work" };
  return pass ? { label: "all checks pass", tone: "pass" } : { label: "no checks", tone: "" };
}
