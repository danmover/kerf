// The vitest suite for one kind of case in tests/corpus: each case must come out right, and each case marked
// "known:" must still come out wrong (when the checks get one right, its known: line comes out, so the score moves).

import { describe, expect, it } from "vitest";
import { explain, loadCorpus, runCase } from "./corpus";

export function corpusSuite(kind: string) {
  const cases = loadCorpus(kind);
  describe(`known-good and known-bad designs: ${kind}`, () => {
    it("has cases", () => expect(cases.length).toBeGreaterThan(0));
    for (const c of cases) {
      it(`${c.truth}: ${c.about}${c.known ? " (known wrong)" : ""}`, async () => {
        const r = await runCase(c);
        expect(r.broken, `${c.file} does not build`).toBeUndefined();
        if (c.known) expect(r.right, `${c.file} comes out right now: take out its "known:" line`).toBe(false);
        else expect(explain(c, r)).toEqual([]);
      }, 120_000);
    }
  });
}
