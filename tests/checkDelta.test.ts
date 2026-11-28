// What a change did to the checks (core/checkDelta.ts): each of Claude's steps lists the kinds of check it ran and
// the hard checks it fixed or broke, and a change waiting to land says the same against the design as it was.

import { describe, expect, it } from "vitest";
import { checkShift, checksOf, stepChecks } from "../src/core/checkDelta";
import type { CheckItem, CheckReport, CheckStatus } from "../src/core/checks";

const item = (id: string, category: string, status: CheckStatus): CheckItem => ({ id, category, status, title: `${id} title`, detail: "", basis: "geometry" }) as CheckItem;

function report(items: CheckItem[]): CheckReport {
  const counts: Record<CheckStatus, number> = { pass: 0, fail: 0, warn: 0, pending: 0, info: 0 };
  for (const i of items) counts[i.status]++;
  return { items, counts, ms: 1 };
}

describe("check delta", () => {
  const before = report([item("a", "interference", "fail"), item("b", "fit", "pass"), item("c", "fit", "fail"), item("n", "info", "info")]);
  const after = report([item("a", "interference", "pass"), item("b", "fit", "fail"), item("c", "fit", "fail"), item("d", "process", "warn"), item("p", "analysis", "pending")]);

  it("names the hard checks a change fixed and the ones it broke", () => {
    expect(checkShift(checksOf(before), checksOf(after))).toEqual({ fixed: ["a title"], broke: ["b title"] });
    // unknown on either side: nothing to compare
    expect(checkShift(null, checksOf(after))).toEqual({ fixed: [], broke: [] });
    expect(checkShift(checksOf(before), null)).toEqual({ fixed: [], broke: [] });
  });

  it("lists the kinds of check a step ran, failing kinds first, without notes or checks still running", () => {
    const s = stepChecks(after, checksOf(before));
    expect(s.pass).toBe(1);
    expect(s.fail).toBe(2);
    expect(s.warn).toBe(1);
    expect(s.kinds).toEqual([
      { kind: "fit", n: 2, fail: 2 },
      { kind: "interference", n: 1, fail: 0 },
      { kind: "process", n: 1, fail: 0 },
    ]);
    expect(s.fixed).toEqual(["a title"]);
    expect(s.broke).toEqual(["b title"]);
    // the first check of a reply with nothing known before it
    expect(stepChecks(after, null).fixed).toEqual([]);
  });

  it("keeps the counts it was given, not the report's later state", () => {
    const r = report([item("a", "fit", "pass")]);
    const then = checksOf(r);
    r.counts.pass = 99;
    expect(then.counts.pass).toBe(1);
  });
});
