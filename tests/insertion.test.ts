import { it, expect } from "vitest";
import { BoxGeometry } from "three";
import { evaluate } from "../src/lang/evaluator";
import { approachFor } from "../src/machine/insertion";
import { guideSteps, type GuideStep } from "../src/machine/buildGuide";
import { readFileSync } from "node:fs";
const cube = new BoxGeometry(2, 2, 2);
const mesh = () => ({
  positions: new Float32Array(cube.getAttribute("position").array),
  indices: new Uint32Array(cube.getIndex()!.array),
  normals: new Float32Array(),
  edges: new Float32Array(),
});
it("checks the whole insertion against fitted parts, skipping future parts and final seating", () => {
  const model = evaluate("part base { body box(2,2,2) }\npart peg { body box(2,2,2) }\npart lid { body box(2,2,2) }");
  model.parts[0].xf = [{ op: "translate", v: [0, 0, -2] }];
  model.parts[2].xf = [{ op: "translate", v: [0, 0, 6] }];
  const steps: GuideStep[] = model.parts.map((p, i) => ({
    phase: "Assemble",
    title: p.id,
    parts: [p.id],
    wires: [],
    instructions: [],
    move: { via: i ? "fit" : "base", id: p.id, dir: [0, 0, 1], dist: 3, stage: i },
  }));
  expect(approachFor(model, steps, 1, mesh)?.blockers).toEqual([]);
  const trial = approachFor(model, [steps[0], steps[2], steps[1]], 2, mesh)!;
  expect(trial.blockers).toEqual(["lid"]);
  expect(trial.stop).toBeCloseTo(8);
  expect(trial.travel).toBeGreaterThan(8);
  expect(approachFor(model, steps, 1, () => undefined)?.incomplete).toBe(true);
});
it("reads real fastener tools and retention details", () => {
  const steps = guideSteps(evaluate(readFileSync("src/demos/shelf.kerf", "utf8")));
  expect(steps[1].tool).toBe("3 mm hex key");
  expect(steps[0].instructions.join(" ")).toContain("PETG");
});
