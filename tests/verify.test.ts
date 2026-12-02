// The verification suite (src/analysis/verify): every benchmark today's solvers can set up is solved again, and a
// case whose answer gets worse than recorded fails the build. Record again after a solver improves:
//   VERIFY_RECORD=1 npx vitest run tests/verify.test.ts
// which writes src/analysis/verify/recorded.json from this run's answers.

import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useFeCore } from "../src/analysis/fe/solver";
import { useTetMesh } from "../src/analysis/fe/structural";
import { CASES } from "../src/analysis/verify/cases";
import { allowedError, errors, type Recorded } from "../src/analysis/verify/score";
import recordedJson from "../src/analysis/verify/recorded.json";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const recorded = recordedJson as Recorded;
const RECORD = process.env.VERIFY_RECORD === "1";
const runnable = CASES.filter((c) => c.run);
const fresh: Recorded = { at: new Date().toISOString().slice(0, 10), cases: {} };

// as the app solves them: the finite element core on threads, a single solid part's strength study in tetrahedra
beforeAll(async () => {
  await startHelpers(3);
  useFeCore(threadedCore(4));
  useTetMesh(true);
});
afterAll(() => {
  useTetMesh(false);
  useFeCore(null);
  return stopHelpers();
});

describe("verification cases", () => {
  it("names each case once, with a reference for each answer and bands the plan's are not looser than", () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(c.quantities.length).toBeGreaterThan(0);
      for (const q of c.quantities) expect(Number.isFinite(q.reference)).toBe(true);
      expect(c.target).toBeLessThanOrEqual(c.plan);
      expect(!!c.run !== !!c.pending, `${c.id}: a case either runs or says what brings it`).toBe(true);
    }
  });

  it.skipIf(RECORD)("has an answer recorded for every case that runs, and none for cases that are gone", () => {
    expect(Object.keys(recorded.cases).sort()).toEqual(runnable.map((c) => c.id).sort());
  });

  for (const c of runnable)
    it(`${c.title} is no further from the published answer than recorded`, { timeout: 300_000 }, () => {
      const t0 = performance.now();
      const run = c.run!();
      expect(run.values.length).toBe(c.quantities.length);
      for (const v of run.values) expect(Number.isFinite(v)).toBe(true);
      if (RECORD) {
        fresh.cases[c.id] = { values: run.values, size: run.size, seconds: Math.round((performance.now() - t0) / 100) / 10 };
        return;
      }
      const was = recorded.cases[c.id];
      expect(was, `${c.id} has no recorded answer: record with VERIFY_RECORD=1`).toBeDefined();
      const now = errors(c, run.values),
        then = errors(c, was.values);
      c.quantities.forEach((q, i) => expect(now[i], `${c.id}, ${q.name}: ${run.values[i]} against ${q.reference} (recorded ${was.values[i]})`).toBeLessThanOrEqual(allowedError(then[i])));
    });

  afterAll(() => {
    if (!RECORD) return;
    const order = runnable.map((c) => c.id).filter((id) => fresh.cases[id]);
    writeFileSync(new URL("../src/analysis/verify/recorded.json", import.meta.url), JSON.stringify({ ...fresh, cases: Object.fromEntries(order.map((id) => [id, fresh.cases[id]])) }, null, 2) + "\n");
  });
});
