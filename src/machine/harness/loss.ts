// Estimate one conductor at a time. Return wiring may have a different gauge,
// current or length. Never double the outbound figure to invent a loop.
import { awgOhmsPerMetre } from "../calcs";
import { cutLength } from "../wiring";
import type { MachineData } from "../types";
import type { CheckItem } from "../../core/checks";
import { cableLoads } from "./details";
import type { Harness } from "./harness";

export function wireLoss(awg?: number, lengthMm?: number, amps?: number, volts?: number) {
  const ohms = awg === undefined ? undefined : awgOhmsPerMetre(awg);
  if (!ohms || !lengthMm || lengthMm < 0 || !Number.isFinite(lengthMm) || amps === undefined || !Number.isFinite(amps)) return;
  const resistance = (ohms * lengthMm) / 1000;
  const drop = resistance * Math.abs(amps);
  const pct = volts && volts > 0 ? (100 * drop) / volts : undefined;
  return { resistance, drop, watts: amps * amps * resistance, pct };
}
export function lossChecks(m: MachineData, h: Harness, runs?: Map<string, number>): CheckItem[] {
  if (!runs?.size) return [];
  const loads = cableLoads(m, h);
  const items: CheckItem[] = [];
  for (const w of h.wires) {
    const run = runs.get(w.id),
      load = loads.get(w.id);
    if (!run || !load || w.wires.length !== 1 || w.row.kind !== "power") continue;
    const length = w.row.fixedMm ?? cutLength(run);
    if (length < run) continue;
    const loss = wireLoss(w.row.gauge, length, load.amps, load.volts);
    if (loss?.pct === undefined || loss.pct <= 3) continue;
    items.push({
      id: "copper-drop:" + w.id,
      category: "electrical",
      status: "warn",
      basis: "calculation",
      title: w.id + " · Review supply drop (" + loss.pct.toFixed(1) + "%)",
      detail:
        length +
        " mm of " +
        w.row.gauge +
        " AWG" +
        (w.row.gaugeSuggested ? " (suggested)" : "") +
        " at " +
        load.amps!.toFixed(2) +
        " A loses about " +
        loss.drop.toFixed(3) +
        " V and dissipates " +
        loss.watts.toFixed(3) +
        " W in this conductor alone. The estimate uses nominal copper and the planned cut length. Check return wiring, contacts and load voltage separately.",
      fix: "Review the route, gauge and actual supply margin. This exceeds the 3% planning threshold.",
      parts: [...new Set(w.ends.map((e) => e.partId))],
    });
  }
  return items;
}
