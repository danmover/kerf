// Only a point-to-point pair between one bridge and one motor has an
// unambiguous series resistance. Shared paths need a network solution.
import { buildNetlist } from "../erc";
import { awgOhmsPerMetre } from "../calcs";
import { cutLength } from "../wiring";
import type { MachineData } from "../types";
import type { Harness } from "./harness";

export function motorLeads(machine: MachineData, h: Harness, runs: Map<string, number>): Record<string, number> | undefined {
  if (!runs.size) return;
  const { netOf } = buildNetlist(machine);
  const pairs: [string, number][] = [];
  function lead(name: string, pin: string) {
    const net = netOf.get(name + "[0]." + pin);
    if (!net || net.pins.length !== 2 || net.segs.length !== 1) return;
    const driver = net.pins.find((x) => x.pin.type === "motor_out");
    if (!driver || driver.mc.count !== 1) return;
    const matches = h.wires.filter((w) => w.ends.some((e) => e.comp === name && e.pin === pin));
    if (matches.length !== 1) return;
    const w = matches[0],
      r = w.row,
      run = runs.get(w.id);
    if (!run || !Number.isFinite(run) || run <= 0 || r.gauge === undefined || r.gaugeSuggested || w.wires.length !== 1 || w.ends.some((e) => e.splice)) return;
    if (!w.ends.some((e) => e.comp === driver.comp && e.pin === driver.pin.id)) return;
    const ohms = awgOhmsPerMetre(r.gauge),
      mm = r.fixedMm ?? cutLength(run);
    if (!ohms || !Number.isFinite(mm) || mm < run) return;
    return { driver: driver.comp, channel: driver.pin.channel, r: (ohms * mm) / 1000 };
  }
  for (const mc of machine.components) {
    if (mc.kind !== "gearmotor" || mc.count !== 1) continue;
    const a = lead(mc.name, "M_PLUS"),
      b = lead(mc.name, "M_MINUS");
    if (a && b && a.driver === b.driver && a.channel === b.channel) pairs.push([mc.name, a.r + b.r]);
  }
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}
