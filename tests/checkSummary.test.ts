import { expect, it } from "vitest";
import { checkSummary } from "../src/app/checkSummary";

type State = Parameters<typeof checkSummary>[0];
function fixture(counts: Partial<NonNullable<State["report"]>["counts"]> = {}): State {
  return {
    report: { counts: { pass: 16, fail: 0, warn: 0, pending: 0, info: 0, ...counts } } as State["report"],
    model: { diagnostics: [], parts: [{}] } as unknown as State["model"],
    stage: "done",
    rev: 2,
    reportRev: 2,
    kernelStatus: "ready",
    checksError: "",
  };
}

it("does not show a pass while there are warnings, pending checks or no tests", () => {
  expect(checkSummary(fixture())).toEqual({ label: "all checks pass", tone: "pass" });
  expect(checkSummary(fixture({ warn: 2 }))).toEqual({ label: "2 warnings", tone: "warn" });
  expect(checkSummary(fixture({ warn: 2, fail: 1 })).tone).toBe("fail");
  expect(checkSummary(fixture({ pending: 1 })).label).toBe("1 pending");
  expect(checkSummary(fixture({ pass: 0 })).label).toBe("no checks");
});

it("never presents an old green result as a current one", () => {
  for (const patch of [{ report: null }, { stage: "building" as const }, { reportRev: 1 }]) {
    expect(checkSummary({ ...fixture(), ...patch }).tone).toBe("work");
  }
  expect(checkSummary({ ...fixture(), kernelStatus: "error" }).tone).toBe("fail");
  expect(checkSummary({ ...fixture(), checksError: "Checks stopped" }).tone).toBe("fail");
});
