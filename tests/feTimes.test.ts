// How long strength studies take on this computer, run as the app runs them (a core of its own each run, on half the
// processor's threads, at most 8): a bar in quadratic tetrahedra at the standard and fine sizes, and an L-bracket of
// two parts on the voxels at 150,000 and 350,000 elements. Each runs twice: the first time includes the compiling a
// browser does on a first study. Off unless FE_TIMES is set, to a file the times are written to (or 1):
//   FE_TIMES=fe-times.txt npx vitest run tests/feTimes.test.ts
// FE_WARM=1 runs the two small studies the app's analysis worker runs after the app starts (fe/warmUp.ts) first;
// FE_BAND=0 leaves out the bands (the finer looks round the peak and the error estimate), to time them by difference.

import { writeFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type StructuralInput } from "../src/analysis/fe/structural";
import type { TriMesh, V3 } from "../src/analysis/fe/voxel";
import { mechMaterial } from "../src/analysis/materials";
import { RESOLUTION_TARGET } from "../src/analysis/spec";
import { warmUp } from "../src/analysis/fe/warmUp";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const OUT = process.env.FE_TIMES;
// as the app (src/analysis/fe/coreWorker.ts): half the processor's threads, at most 8
const THREADS = +(process.env.FE_THREADS ?? 0) || Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));

/** A box with each face cut in a grid of squares, facing out. */
function gridBox(lo: V3, hi: V3, div: V3): TriMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let a = 0; a < 3; a++)
    for (const side of [0, 1]) {
      const u = (a + 1) % 3,
        v = (a + 2) % 3;
      const base = pos.length / 3;
      for (let j = 0; j <= div[v]; j++)
        for (let i = 0; i <= div[u]; i++) {
          const p = [0, 0, 0];
          p[a] = side ? hi[a] : lo[a];
          p[u] = lo[u] + ((hi[u] - lo[u]) * i) / div[u];
          p[v] = lo[v] + ((hi[v] - lo[v]) * j) / div[v];
          pos.push(...p);
        }
      for (let j = 0; j < div[v]; j++)
        for (let i = 0; i < div[u]; i++) {
          const q = base + i + (div[u] + 1) * j;
          if (side) idx.push(q, q + 1, q + div[u] + 2, q, q + div[u] + 2, q + div[u] + 1);
          else idx.push(q, q + div[u] + 2, q + 1, q, q + div[u] + 1, q + div[u] + 2);
        }
    }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

const common = { materials: [{ ...mechMaterial("Steel"), E: 210000, nu: 0.3 }], printed: false, buildDir: [0, 0, 1] as V3, safety: 2, ...(process.env.FE_BAND === "0" ? { band: false } : {}) };

/** A steel bar 100 × 10 × 10 held at one end, 100 N down on the other: one part, so on the tetrahedra. */
const bar = (target: number): StructuralInput => ({
  label: "bar",
  parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
  supports: [{ region: { t: "face", part: "bar", dir: [-1, 0, 0] } }],
  loads: [{ t: "force", region: { t: "face", part: "bar", dir: [1, 0, 0] }, f: [0, 0, -100] }],
  target,
  ...common,
});

/** An L-bracket of two parts glued (an upright held at its foot, 2 kN down on its arm's end): on the voxels. */
const bracket = (target: number): StructuralInput => ({
  label: "bracket",
  parts: [
    { id: "up", name: "upright", mesh: gridBox([0, 0, 0], [20, 40, 100], [4, 8, 20]), material: 0 },
    { id: "foot", name: "foot", mesh: gridBox([20, 0, 0], [120, 40, 20], [20, 8, 4]), material: 0 },
  ],
  supports: [{ region: { t: "face", part: "upright", dir: [0, 0, 1] } }],
  loads: [{ t: "force", region: { t: "face", part: "foot", dir: [1, 0, 0] }, f: [0, 0, -2000] }],
  target,
  ...common,
});

const CASES: [string, () => StructuralInput][] = [
  ["bar, tetrahedra, standard", () => bar(RESOLUTION_TARGET.standard)],
  ["bar, tetrahedra, fine", () => bar(RESOLUTION_TARGET.fine)],
  ["L-bracket, voxels, 150k", () => bracket(150_000)],
  ["L-bracket, voxels, 350k", () => bracket(350_000)],
];

beforeAll(() => (OUT ? startHelpers(THREADS - 1) : undefined));
afterAll(() => {
  useTetMesh(false);
  return OUT ? stopHelpers() : undefined;
});

it.skipIf(!OUT)("times strength studies as the app runs them", { timeout: 1_800_000 }, async () => {
  const lines = [`${new Date().toISOString()}, ${THREADS} threads of ${availableParallelism()}, ${cpus()[0]?.model.trim()}, node ${process.version}`];
  const failed: string[] = [];
  const save = () => OUT !== "1" && writeFileSync(OUT!, lines.join("\n") + "\n");
  useTetMesh(true);
  if (process.env.FE_WARM) {
    const t0 = performance.now();
    await warmUp(async () => threadedCore(THREADS));
    lines.push(`warmed up first, as the app's analysis worker after the app starts: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
  }
  // FE_CASES=<words>: only the cases whose names have them
  for (const [name, make] of CASES.filter(([n]) => !process.env.FE_CASES || n.includes(process.env.FE_CASES)))
    for (const run of [1, 2]) {
      useFeCore(threadedCore(THREADS));
      const t0 = performance.now();
      try {
        const r = runStructural(make());
        const s = (performance.now() - t0) / 1000;
        const ms = r.solve.ms;
        lines.push(
          `${name}, run ${run}: ${s.toFixed(2)} s (mesh ${ms.mesh.toFixed(0)}, setup ${ms.setup.toFixed(0)}, solve ${ms.solve.toFixed(0)}, after ${ms.post.toFixed(0)}${ms.bands !== undefined ? ` of which bands ${ms.bands.toFixed(0)}` : ""} ms); ` +
            `${r.mesh.elements.toLocaleString("en")} ${r.mesh.tets ? "tetrahedra" : "voxels"}, ${r.mesh.dofs.toLocaleString("en")} unknowns, ${r.solve.iterations} iterations; ` +
            `largest movement ${r.maxDisp.value.toPrecision(5)} mm`,
        );
      } catch (e) {
        failed.push(name);
        lines.push(`${name}, run ${run}: failed after ${((performance.now() - t0) / 1000).toFixed(2)} s: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        useFeCore(null);
      }
      console.log(lines[lines.length - 1]);
      save();
    }
  expect(failed).toEqual([]);
  expect(tetModelsLive()).toBe(0);
});
