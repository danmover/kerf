// Solves the verification cases (analysis/verify) in a worker of their own, one after another, for Settings →
// Simulation. Returns a function that stops it.

import type { VerifyResponse } from "./verify.worker";

export function solveCases(ids: string[], on: (m: VerifyResponse) => void): () => void {
  const w = new Worker(new URL("./verify.worker.ts", import.meta.url), { type: "module", name: "kerf-verify" });
  w.onmessage = (ev: MessageEvent<VerifyResponse>) => {
    on(ev.data);
    if (ev.data.type === "end") w.terminate();
  };
  w.onerror = (e) => {
    on({ type: "error", id: "", message: e.message || "The solver stopped." });
    on({ type: "end" });
    w.terminate();
  };
  w.postMessage({ ids });
  return () => w.terminate();
}
