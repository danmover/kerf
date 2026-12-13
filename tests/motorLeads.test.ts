import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { evaluate } from "../src/lang/evaluator";
import { catalogPart } from "../src/machine/catalog";
import { buildHarness } from "../src/machine/harness/harness";
import { motorLeads } from "../src/machine/harness/motorLeads";
import { cutLength } from "../src/machine/wiring";
import { runSpec } from "../src/sim/build";
import { SIM_TEMPLATES, templateSource } from "../src/sim/templates";
import { DCMotor } from "../src/sim/engine/devices";

it("sums both direct bridge leads and declines incomplete, guessed or short wiring", () => {
  const model = evaluate(readFileSync("src/demos/pirate-ship.kerf", "utf8")),
    m = model.machine!;
  const h = buildHarness(model),
    pair = h.wires.filter((w) => w.ends.some((e) => e.comp === "m_ship" && e.pin.startsWith("M_")));
  expect(pair).toHaveLength(2);
  const lengths = new Map([[pair[0].id, 320]]);
  expect(motorLeads(m, h, lengths)).toBeUndefined();
  lengths.set(pair[1].id, 590);
  expect(motorLeads(m, h, lengths)?.m_ship).toBeCloseTo((0.053 * (cutLength(320) + cutLength(590))) / 1000, 9);
  pair[1].row.fixedMm = 500;
  expect(motorLeads(m, h, lengths)).toBeUndefined();
  pair[1].row.fixedMm = 600;
  pair[1].row.gauge = 26;
  expect(motorLeads(m, h, lengths)?.m_ship).toBeCloseTo((0.053 * cutLength(320) + 0.1339 * 600) / 1000, 9);
  pair[1].row.gaugeSuggested = true;
  expect(motorLeads(m, h, lengths)).toBeUndefined();
});

it("matches series resistance at stall while only winding dissipation heats the motor", () => {
  const motor = new DCMotor("motor", catalogPart("jga25_370_12v_enc_78")!, 20, 0.4);
  const current = 12 / (motor.r20 + 0.4),
    dt = 0.001;
  motor.follow(12, 99, 0, dt, 20, 1);
  expect(motor.current).toBeCloseTo(current, 9);
  expect(motor.volts).toBeCloseTo(12 - 0.4 * current, 9);
  expect(((motor.temp - 20) * motor.cth) / dt).toBeCloseTo(current * current * motor.r20, 7);
  expect(motor.volts * current + motor.wireWatts).toBeCloseTo(12 * current, 8);
  motor.follow(null, 99, 1, dt, 20, 1);
  expect(motor.current).toBe(0);
  expect(motor.wireWatts).toBe(0);
});
it("reduces starting torque and handles reverse current and driver limits", () => {
  const part = catalogPart("jga25_370_12v_enc_78")!;
  const a = new DCMotor("a", part, 20),
    b = new DCMotor("b", part, 20, 1);
  for (const motor of [a, b]) motor.step(12, 99, { coulomb: 0, viscous: 0, inertia: 0, external: 0 }, 0.001, 20, 1);
  expect(b.omega).toBeLessThan(a.omega);
  expect(b.volts).toBeCloseTo(12 - b.current, 9);
  b.follow(-12, 0.5, 0, 0.001, 20, 1);
  expect(b.current).toBeCloseTo(-0.5);
  expect(b.volts).toBeLessThan(0);
  expect(b.wireWatts).toBeCloseTo(0.25);
});

it("the firmware bench run uses both lead resistances, reports power loss and reduces the current peak", () => {
  const src = readFileSync("src/demos/sand-tunneller.kerf", "utf8");
  const template = templateSource(
    SIM_TEMPLATES.find((t) => t.id === "power_up")!,
    evaluate(src),
  ).source!;
  const m = evaluate(src + "\n" + template),
    spec = m.scenarios!.at(-1)!.spec;
  const run = (ohms?: number) =>
    runSpec({ ...spec, motorLeads: ohms ? { m_front: ohms } : undefined }, m.machine!, m.name, { variants: ["expected"] }).variants[0];
  const ideal = run(),
    withCable = run(0.35);
  expect(withCable.assumptions.some((a) => a.includes("350.0 mΩ"))).toBe(true);
  expect(Math.max(...withCable.frames.series["m_front.wire_w"])).toBeGreaterThan(0);
  expect(withCable.frames.series["m_rear.wire_w"]).toBeUndefined();
  const peak = (v: typeof ideal) => v.summary.motors.find((m) => m.name === "m_front")!.peakAmps;
  expect(peak(withCable)).toBeLessThan(peak(ideal));
}, 60000);
