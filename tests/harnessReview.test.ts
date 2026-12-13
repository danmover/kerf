import { it, expect } from "vitest";
import { betterRoute, shortLeads } from "../src/machine/harness/wiringRun";
import type { TravelPlan } from "../src/machine/harness/travel";
import { buildHarness } from "../src/machine/harness/harness";
import { evaluate } from "../src/lang/evaluator";
import { wireLoss } from "../src/machine/harness/loss";
import type { RouteResult } from "../src/machine/harness/route";

it("compares feasible routes without sacrificing reach, pivot crossings or keep-outs", () => {
  const q = { missed: 0, vias: 0, cut: 0, trapped: 0, fan: 0, short: 0, outside: 0, pressure: 0, crossing: 1, loose: 20, length: 500 };
  const better = { ...q, crossing: 0, length: 510 };
  expect(betterRoute(better, q)).toBeTruthy();
  for (const key of ["missed", "vias", "cut", "trapped", "fan", "short", "outside", "pressure", "loose"])
    expect(betterRoute({ ...better, [key]: 50 }, q)).toBeFalsy();
  expect(betterRoute({ ...better, length: 800 }, q)).toBeFalsy();
});
it("includes the moving loop in fixed lead reach", () => {
  const m = evaluate(
    'component hub = lib.motor_driver("pca9685_servo_16") { at: (40, 50, 5), axis: Z }\ncomponent servo_1 = lib.servo("mg90d") { at: (110, 70, 20), axis: Z }\nwire servo_1.LEAD -> hub.CH0\n',
  );
  const h = buildHarness(m),
    w = h.wires[0];
  const route: RouteResult = { cell: 1, ms: 1, wires: [{ id: w.id, points: [], length: 30, r: 1, straight: false, through: 0 }] };
  expect(shortLeads(h, route)).toHaveLength(0);
  const plan = { links: [{ wires: [w.id], L: 200 }], pieces: {} } as unknown as TravelPlan;
  expect(shortLeads(h, route, plan)[0].need).toBeGreaterThan(230);
});
it("reports nominal loss for one known conductor only", () => {
  const loss = wireLoss(22, 2000, 2, 5)!;
  expect(loss.resistance).toBeCloseTo(0.106);
  expect(loss.drop).toBeCloseTo(0.212);
  expect(loss.watts).toBeCloseTo(0.424);
  expect(loss.pct).toBeCloseTo(4.24);
  expect(wireLoss(22, 2000, undefined, 5)).toBeUndefined();
  expect(wireLoss(22, undefined, 1, 5)).toBeUndefined();
  expect(wireLoss(22, 1000, 1, 0)?.pct).toBeUndefined();
  expect(wireLoss(21, 1000, 1, 5)).toBeUndefined();
});
