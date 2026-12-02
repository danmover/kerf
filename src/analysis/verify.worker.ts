/// <reference lib="webworker" />
// Runs the verification cases (analysis/verify) off the UI thread, one after another, sending each answer as it
// comes, with the solvers the analysis worker has: plain arithmetic, and the finite element core in Rust as
// WebAssembly fetched from Kerf's own files. No eval, no other network.

import feUrl from "../geom/kerf_geom.wasm?url";
import { compileCore, coreFor } from "./fe/core";
import { useFeCore } from "./fe/solver";
import { CASES } from "./verify/cases";

export type VerifyRequest = { ids: string[] };
export type VerifyResponse =
  | { type: "start"; id: string }
  | { type: "done"; id: string; values: number[]; size: string; seconds: number }
  | { type: "error"; id: string; message: string }
  | { type: "end" };

const post = (msg: VerifyResponse) => (self as unknown as Worker).postMessage(msg);

const feModule = compileCore(feUrl);

self.onmessage = async (ev: MessageEvent<VerifyRequest>) => {
  const mod = await feModule;
  for (const id of ev.data.ids) {
    const c = CASES.find((x) => x.id === id);
    if (!c?.run) continue;
    post({ type: "start", id });
    const t0 = performance.now();
    // a core of its own for each case, as for each analysis
    useFeCore(coreFor(mod));
    try {
      const r = c.run();
      post({ type: "done", id, values: r.values, size: r.size, seconds: (performance.now() - t0) / 1000 });
    } catch (e) {
      post({ type: "error", id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      useFeCore(null);
    }
  }
  post({ type: "end" });
};
