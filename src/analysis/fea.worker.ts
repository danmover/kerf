/// <reference lib="webworker" />
// Runs structural analyses off the UI thread: plain arithmetic, and the finite element core in Rust as WebAssembly
// fetched from Kerf's own files (src/analysis/fe/core.ts), on threads of its own where the page allows
// (fe/coreWorker.ts). No eval, no other network.

import { runSweepRequest } from "./fe/loadSweep";
import type { SweepRequest, SweepResponse } from "./fe/sweepRequest";
import { FeaError, runStructural, useTetMesh } from "./fe/structural";
import { runConverged } from "./fe/convergence";
import { coreLoader } from "./fe/coreWorker";
import { useFeCore } from "./fe/solver";
import { warmUp } from "./fe/warmUp";
import type { FeaRequest, FeaResponse, FeaWarm } from "./protocol";

const post = (msg: FeaResponse, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);

// loaded once; each run has a core of its own, so what a big model took goes back when it ends
const core = coreLoader();
// a single solid part's strength study meshes the part's own shape in quadratic tetrahedra (fe/tetStructural.ts);
// what that cannot do (a printed part, several parts, heat, vibration and so on) stays on the voxels
useTetMesh(true);
// two small studies first, when the page starts this worker ahead of the design's first study
let warming: Promise<void> | undefined;

self.onmessage = async (ev: MessageEvent<FeaRequest | FeaWarm | SweepRequest>) => {
  if ("warm" in ev.data) {
    warming ??= warmUp(core);
    return;
  }
  await warming;
  if ("sweep" in ev.data) {
    const send = (msg: SweepResponse) => (self as unknown as Worker).postMessage(msg);
    try {
      useFeCore(await core());
      const report = runSweepRequest(ev.data, (stage, frac) => send({ type: "step", stage, frac }));
      send({ type: "finished", report });
    } catch (e) {
      send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      useFeCore(null);
    }
    return;
  }
  const { id, input } = ev.data;
  let last = 0;
  useFeCore(await core());
  try {
    const result = (input.converge ? runConverged : runStructural)(input, (stage, frac, info) => {
      const t = performance.now();
      // a topology run's shape so far is always sent (a few per second at most)
      if (info?.preview) {
        post({ id, type: "progress", stage, frac, preview: info.preview }, [info.preview.positions.buffer as ArrayBuffer, info.preview.indices.buffer as ArrayBuffer]);
        return;
      }
      if (t - last < 50 && frac < 1) return;
      last = t;
      post({ id, type: "progress", stage, frac, ...info });
    });
    const buffers = new Set<ArrayBuffer>();
    for (const p of result.parts) for (const a of [p.positions, p.normals, p.indices, p.disp, p.stress, p.strain, p.safety, p.temp, p.life, p.current]) if (a) buffers.add(a.buffer as ArrayBuffer);
    for (const s of result.supports) buffers.add(s.markers.buffer as ArrayBuffer);
    const v = result.interior;
    if (v) for (const a of [v.disp, v.stress, v.strain, v.util, v.temp, v.life, v.current]) if (a) buffers.add(a.buffer as ArrayBuffer);
    post({ id, type: "done", result }, [...buffers]);
  } catch (e) {
    post({ id, type: "error", message: e instanceof Error ? e.message : String(e), setup: e instanceof FeaError });
  } finally {
    useFeCore(null);
  }
};
