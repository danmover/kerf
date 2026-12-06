// One thread of the threaded CPU solver (threads.ts): steps its slab of z planes (and its share of each finer level's
// work) and samples its block planes.

import { parentPort, workerData } from "node:worker_threads";
import { CpuLbm, CpuLevels, type LevelArrays, type LevelShare } from "../../src/analysis/aero/cpu";
import type { SparseLevel } from "../../src/analysis/aero/levels";

const { c, shared, ctrl, z, Z, threads, fine, fineShared, share } = workerData as {
  c: ConstructorParameters<typeof CpuLbm>[0];
  shared: NonNullable<ConstructorParameters<typeof CpuLbm>[1]>;
  ctrl: Int32Array;
  z: [number, number];
  Z: [number, number];
  threads: number;
  fine: SparseLevel[];
  fineShared: LevelArrays[];
  share: LevelShare;
};
const levels = fine.length ? new CpuLevels(c, fine, { box: shared, fine: fineShared }) : null;
const lbm = levels ? levels.box : new CpuLbm(c, shared);
let steps = 0;

function barrier() {
  const gen = Atomics.load(ctrl, 1);
  if (Atomics.add(ctrl, 0, 1) === threads - 1) {
    Atomics.store(ctrl, 0, 0);
    Atomics.add(ctrl, 1, 1);
    Atomics.notify(ctrl, 1);
  } else while (Atomics.load(ctrl, 1) === gen) Atomics.wait(ctrl, 1, gen);
}

parentPort!.on("message", (m: { cmd: string; steps: number; fieldEvery: number; avg: boolean; base: number }) => {
  if (m.cmd === "run") {
    steps = m.base;
    for (let s = 0; s < m.steps; s++) {
      if (levels) levels.step(m.avg, share, barrier);
      else {
        lbm.step(m.avg, z[0], z[1]);
        barrier();
      }
      steps++;
      if (m.fieldEvery > 0 && m.avg && steps % m.fieldEvery === 0) {
        levels?.fillCovered(share, barrier);
        lbm.sampleField(Z[0], Z[1]);
        barrier();
      }
    }
  }
  parentPort!.postMessage("done");
});
