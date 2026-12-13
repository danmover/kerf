import { expect, it } from "vitest";
import { referenceChecks } from "../src/ui/lab/referenceChecks";

it("passes each startup reference and the cable keeps the outside of its insulation clear", () => {
  const checks = referenceChecks();
  expect(checks).toHaveLength(6);
  expect(checks.filter((c) => !c.pass)).toEqual([]);
  expect(checks.find((c) => c.minimum)?.value).toBeGreaterThan(0);
});
