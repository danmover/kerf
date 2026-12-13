import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fullCheck } from "./helpers/fullcheck";
import { findHolds } from "../src/core/holds";
import { evaluate } from "../src/lang/evaluator";
import { makeChoice, samples, screwChoices, substitute } from "../src/core/buildChoices";
import { catalogPart } from "../src/machine/catalog";
const shelf = readFileSync("src/demos/shelf.kerf", "utf8"),
  ship = readFileSync("src/demos/pirate-ship.kerf", "utf8");
it("samples physical values within range and keeps the original as the single baseline", () => {
  const p = evaluate(shelf).params.find((p) => p.name === "t")!;
  const batch = samples(shelf, p, 6, 10, 3);
  expect(batch.map((x) => evaluate(x.source).params.find((p) => p.name === "t")!.value)).toEqual([6, 10]);
  expect(samples(shelf, p, 0, 10, 3)).toEqual([]);
  expect(samples(shelf, { ...p, locked: true }, 6, 10, 3)).toEqual([]);
  const converted = shelf.replace("150mm", "15cm"),
    cm = evaluate(converted).params[0];
  expect(samples(converted, cm, 10, 20, 3).map((x) => evaluate(x.source).params[0].value)).toEqual([100, 200]);
});
it("changes material without discarding print orientation or infill and refuses an incompatible process", () => {
  const p = evaluate(shelf).parts[0],
    edit = makeChoice(shelf, p, "fdm", "PLA");
  if (typeof edit === "string") throw new Error(edit);
  expect(edit.source).toContain("infill: 60%");
  expect(evaluate(edit.source).parts[0].material).toEqual("PLA");
  expect(typeof makeChoice(shelf, p, "fdm", "Steel")).toBe("string");
  const buy = makeChoice(shelf, p, "buy", "");
  if (typeof buy === "string") throw new Error(buy);
  expect(evaluate(buy.source).parts[0].processNone).toBe(true);
});
it("selects an actual stock length for every instance without overwriting an expression", () => {
  const p = evaluate(shelf).parts[1],
    options = screwChoices(shelf, p);
  expect(options.length).toBeGreaterThan(1);
  const changed = evaluate(options[0].source).parts.slice(1);
  expect(changed).toHaveLength(2);
  expect(changed[0].fastener!.length).not.toBe(30);
  expect(changed[0].fastener!.length).toBe(changed[1].fastener!.length);
  expect(screwChoices(shelf.replace("screw, 30", "screw, t + 22"), p)).toEqual([]);
});
it("filters stock screws that stop in the plate and reports the measured reach", async () => {
  const { model, core } = await fullCheck(shelf);
  const stacks = findHolds(model, (h) => (core.get(h) ? core.mesh(h, "preview") : undefined)).stacks;
  const choices = screwChoices(shelf, model.parts[1], stacks);
  expect(choices[0].reach).toBeCloseTo(8, 1);
  expect(choices.every((c) => c.length > 8)).toBe(true);
}, 60000);
it("checks part substitutions against the connected pins, evaluated wiring and new electrical failures", () => {
  const m = evaluate(ship),
    lamp = m.machine!.components.find((c) => c.name === "lantern")!;
  const next = catalogPart("neopixel_ring_12")!;
  const candidate = substitute(ship, m, lamp, next, evaluate);
  if (typeof candidate === "string") throw new Error(candidate);
  expect(evaluate(candidate.source).machine!.components.find((c) => c.name === "lantern")!.catalogId).toBe(next.id);
  expect(substitute(ship, m, lamp, { ...next, pins: [] }, evaluate)).toMatch(/Incompatible/);
  expect(substitute(ship, m, { ...lamp, measured: { mass: 1 } }, next, evaluate)).toMatch(/measurements/);
  expect(
    substitute(ship, m, lamp, next, (src) => {
      const result = evaluate(src);
      result.machine!.wires.pop();
      return result;
    }),
  ).toMatch(/wiring/);
});
