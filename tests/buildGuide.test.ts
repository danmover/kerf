import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { evaluate } from "../src/lang/evaluator";
import { guideSteps, guideKey, readProgress, stepText } from "../src/machine/buildGuide";
import { componentBodies, componentPositions, wireList } from "../src/machine/wiring";
import { readiness, testPlan } from "../src/machine/pack";
import { partChanges } from "../src/core/changes";
const demo = (s: string) => readFileSync("src/demos/" + s + ".kerf", "utf8");

it("seats the bracket before its screws and records the fastening tool", () => {
  const model = evaluate(demo("shelf"));
  const steps = guideSteps(model);
  expect(steps[0].parts).toContain("bracket");
  expect(steps.flatMap((s) => s.parts)).toHaveLength(3);
  expect(steps[1].tool).toBeTruthy();
  expect(steps[1].move!.dist).toBeGreaterThan(0);
  expect(stepText(steps[0], 0, steps.length)).toContain("1/3");
});
it.each(["pirate-ship", "sand-tunneller"])("covers %s connections exactly once, then lists its physical tests", (name) => {
  const model = evaluate(demo(name)),
    m = model.machine!;
  const steps = guideSteps(model);
  const wires = wireList(m, componentPositions(model), undefined, componentBodies(model));
  expect(wires.length).toBeGreaterThan(0);
  const ids = steps.flatMap((s) => s.wires).map((w) => w.id);
  expect(ids.sort()).toEqual(wires.map((w) => w.id).sort());
  expect(steps.filter((s) => s.phase === "Test").length).toBe(testPlan(m).length);
  const phases = steps.map((s) => ["Assemble", "Wire", "Test"].indexOf(s.phase));
  expect(phases).toEqual([...phases].sort());
});
it("separates revisions, discards corrupt progress and detects a print-only change", () => {
  const a = demo("shelf"),
    b = a.replace("infill: 60%", "infill: 70%");
  const before = evaluate(a),
    after = evaluate(b),
    steps = guideSteps(before);
  expect(partChanges(before, after).map((p) => p.id)).toContain("bracket");
  expect(guideKey("a", a, steps)).not.toBe(guideKey("a", b, steps));
  expect(guideKey("a", a, steps)).not.toBe(guideKey("b", a, steps));
  expect(readProgress('{"at":9,"done":[0,1,1,-1,99],"issues":[0]}', 3)).toEqual({ at: 0, done: [1], issues: [0] });
  expect(readProgress("!", 3).done).toEqual([]);
  const ready = readiness(before, [{ category: "requirement", status: "pending", basis: "needs analysis", id: "pending", title: "Pending", detail: "" }], []);
  expect(ready.level).toBe("review");
});
