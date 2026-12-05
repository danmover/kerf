// How long a cooling study takes on this computer, run as the app runs it: a fan-cooled box of electronics (a board,
// four chips, a finned heat sink, a row of vents) on a 2 mm grid of about 200,000 cells, on the core in Rust on half
// the processor's threads, at most 8, a core of its own each run (as src/analysis/flow.worker.ts), and on the
// TypeScript solver the app uses where the core can't load. Each runs twice: the first time includes the compiling a
// browser does on a first study. Off unless FLOW_TIMES is set, to a file the times are written to (or 1):
//   FLOW_TIMES=flow-times.txt npx vitest run tests/flowTimes.test.ts
// FLOW_H=<mm> sets another cell size, FLOW_RUNS=core (or ts) leaves the other solver out. Each line ends with where the
// time went, from the study's progress: starting the core's threads, the grid and its setting up, the iterations (with
// the heat along the way), the final temperatures, and the results; on the core, then its own stages' times and its
// threads' counts (CoreFlow.stageTimes).

import { writeFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FeCore } from "../src/analysis/fe/core";
import { CoreFlow } from "../src/analysis/flow/core";
import { solveFlow } from "../src/analysis/flow/solve";
import type { FlowBody, FlowInput, FlowProgress } from "../src/analysis/flow/types";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const OUT = process.env.FLOW_TIMES;
// as the app (src/analysis/fe/coreWorker.ts): half the processor's threads, at most 8
const THREADS = +(process.env.FLOW_THREADS ?? 0) || Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
const RUNS = (process.env.FLOW_RUNS ?? "core,ts").split(",");

/** An axis-aligned box, mm, its faces facing out. */
function box(lo: number[], hi: number[]): { positions: Float32Array; indices: Uint32Array } {
  const [x0, y0, z0] = lo;
  const [x1, y1, z1] = hi;
  const P = [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1];
  const I = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
  return { positions: new Float32Array(P), indices: new Uint32Array(I) };
}

/** A case 120 × 80 × 40 mm of 2 mm plastic, a 40 mm fan blowing in at one end and slots out at the other; inside, a
 *  board with four chips (12.5 W in all), a heat sink of eight fins on the processor. */
function fanCooledBox(h: number): FlowInput {
  const bodies: FlowBody[] = [];
  const add = (id: string, lo: number[], hi: number[], k: number, watts = 0, component = false) =>
    bodies.push({ id, name: id, ...box(lo, hi), k, watts, emissivity: 0.9, material: "x", component });
  add("bottom", [-60, -40, -20], [60, 40, -18], 0.2);
  add("top", [-60, -40, 18], [60, 40, 20], 0.2);
  add("left", [-60, -40, -18], [60, -38, 18], 0.2);
  add("right", [-60, 38, -18], [60, 40, 18], 0.2);
  // the fan's end, open 36 mm square in its middle
  add("inA", [-60, -38, -18], [-58, -18, 18], 0.2);
  add("inB", [-60, 18, -18], [-58, 38, 18], 0.2);
  // the vent end: bars 2.4 mm tall with 4 mm slots between
  for (let i = 0; i < 6; i++) add(`out${i}`, [58, -38, -18 + i * 6.4], [60, 38, -18 + i * 6.4 + 2.4], 0.2);
  add("pcb", [-50, -32, -12], [50, 32, -10.4], 5);
  add("chip1", [-30, -20, -10.4], [-15, -5, -7.4], 20, 3, true);
  add("chip2", [-30, 5, -10.4], [-15, 20, -7.4], 20, 2, true);
  add("chip3", [0, -25, -10.4], [12, -13, -8.4], 20, 1.5, true);
  add("cpu", [15, -8, -10.4], [35, 12, -8.4], 20, 6, true);
  add("sinkBase", [13, -10, -8.4], [37, 14, -6.4], 200);
  for (let i = 0; i < 8; i++) add(`fin${i}`, [13, -10 + i * 3.2, -6.4], [37, -10 + i * 3.2 + 1.2, 6], 200);
  // the fan's rise, Pa, against its flow, m³/s
  const curve: [number, number][] = [[0, 40], [0.0012, 30], [0.0024, 15], [0.0035, 0]];
  return {
    label: "fan-cooled box",
    bodies,
    fans: [{ id: "fan", name: "fan", at: [-70, 0, 0], axis: [1, 0, 0], side: [0, 1, 0], size: 40, depth: 10, bore: 38, hub: 16, curve, curveWhy: "a 40 mm fan" }],
    drives: [],
    sections: [],
    fluid: { name: "air", rho: 1.18, nu: 1.55e-5, cp: 1006, k: 0.0262, beta: 1 / 298 },
    ambient: 25,
    gravity: [0, 0, -9.81],
    h,
    margin: 10,
    heat: true,
    maxMinutes: 30,
  };
}

/** Where a study's time went (s), from its progress: the iterations' own time per iteration from the first to the last
 *  progress, the time before the first counted as starting and setting up less those iterations', the time after
 *  the last until the final temperatures began counted with the iterations. */
function phases(t0: number, t1: number, at: Map<string, number>, its: [number, number][], iterations: number): string {
  const s = (ms: number) => (ms / 1000).toFixed(2);
  const grid = at.get("Building the grid") ?? t0;
  const temps = at.get("Solving the temperatures");
  const results = at.get("Gathering the results") ?? t1;
  if (its.length < 2) return `threads ${s(grid - t0)} s, the rest ${s(t1 - grid)} s`;
  const [i0, ta] = its[0];
  const [i1, tb] = its[its.length - 1];
  const each = (tb - ta) / (i1 - i0);
  const setup = ta - grid - i0 * each;
  const loop = (temps ?? results) - (ta - i0 * each);
  return (
    `threads ${s(grid - t0)} s, grid and setup ${s(setup)} s, ${iterations} iterations ${s(loop)} s (${each.toFixed(1)} ms each), ` +
    `final temperatures ${temps === undefined ? "-" : s(results - temps)} s, results ${s(t1 - results)} s`
  );
}

// the core's own stage times: timed from a study's first iteration, read as its flow is dropped
let stages: { from: number[]; to: number[] } | null = null;
const iterate = CoreFlow.prototype.iterate;
const drop = CoreFlow.prototype.drop;
CoreFlow.prototype.iterate = function (this: CoreFlow) {
  if (this.iterations === 0) {
    const from = this.stageTimes(true);
    stages = from ? { from, to: from } : null;
  }
  return iterate.call(this);
};
CoreFlow.prototype.drop = function (this: CoreFlow) {
  const to = stages && this.stageTimes();
  if (stages && to) stages.to = to;
  drop.call(this);
};

/** The core's stages' seconds and its threads' counts over a study (stages above). */
function coreStages(): string {
  if (!stages) return "";
  const { from, to } = stages;
  const s = (i: number) => to[i].toFixed(2);
  const d = (i: number) => (to[i] - from[i]).toLocaleString("en");
  return `; in the core: momentum ${s(0)} s, pressure ${s(1)} s, turbulence ${s(2)} s, heat ${s(3)} s; ${d(4)} jobs, ${d(5)} stops waiting awake, ${d(6)} sleeps`;
}

beforeAll(() => (OUT && RUNS.includes("core") ? startHelpers(THREADS - 1) : undefined));
afterAll(() => (OUT && RUNS.includes("core") ? stopHelpers() : undefined));

it.skipIf(!OUT)("times a cooling study as the app runs it", { timeout: 3_600_000 }, () => {
  const h = +(process.env.FLOW_H ?? 2);
  const lines = [`${new Date().toISOString()}, ${THREADS} threads of ${availableParallelism()}, ${cpus()[0]?.model.trim()}, node ${process.version}`];
  const failed: string[] = [];
  const save = () => OUT !== "1" && writeFileSync(OUT!, lines.join("\n") + "\n");
  for (const on of RUNS)
    for (const run of [1, 2]) {
      const name = `fan-cooled box, ${h} mm cells, ${on === "core" ? `core, ${THREADS} threads` : "TypeScript"}, run ${run}`;
      let core: FeCore | null = null;
      stages = null;
      const t0 = performance.now();
      // when each stage began, and the iterations' progress (every fifth): [iteration, time]
      const at = new Map<string, number>();
      const its: [number, number][] = [];
      const progress = (p: FlowProgress) => {
        const t = performance.now();
        if (p.iteration !== undefined) its.push([p.iteration, t]);
        else if (!at.has(p.stage)) at.set(p.stage, t);
      };
      try {
        core = on === "core" ? threadedCore(THREADS) : null;
        const r = solveFlow(fanCooledBox(h), progress, undefined, core);
        const t1 = performance.now();
        const s = (t1 - t0) / 1000;
        const temps = r.parts.filter((p) => ["chip1", "chip2", "chip3", "cpu"].includes(p.id)).map((p) => `${p.id} ${p.max.toFixed(1)}`);
        lines.push(
          `${name}: ${s.toFixed(2)} s; ${r.cells.toLocaleString("en")} cells, ${r.fluidCells.toLocaleString("en")} of air, ${r.iterations} iterations` +
            `${r.converged ? "" : " (not settled)"}; fan ${(r.fans[0].flow * 1000).toFixed(3)} L/s; hottest °C: ${temps.join(", ")}; heat balance ${(r.balance * 100).toFixed(2)}%` +
            `; ${phases(t0, t1, at, its, r.iterations)}${coreStages()}`,
        );
      } catch (e) {
        failed.push(name);
        lines.push(`${name}: failed after ${((performance.now() - t0) / 1000).toFixed(2)} s: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        core?.close();
      }
      console.log(lines[lines.length - 1]);
      save();
    }
  expect(failed).toEqual([]);
});
