/// <reference lib="webworker" />
// Runs the verification cases (analysis/verify) off the UI thread, one after another, sending each answer as it
// comes. Plain arithmetic only: no eval, no WebAssembly, no network.

import { CASES } from "./verify/cases";

export type VerifyRequest = { ids: string[] };
export type VerifyResponse =
  | { type: "start"; id: string }
  | { type: "done"; id: string; values: number[]; size: string; seconds: number }
  | { type: "error"; id: string; message: string }
  | { type: "end" };

const post = (msg: VerifyResponse) => (self as unknown as Worker).postMessage(msg);

self.onmessage = (ev: MessageEvent<VerifyRequest>) => {
  for (const id of ev.data.ids) {
    const c = CASES.find((x) => x.id === id);
    if (!c?.run) continue;
    post({ type: "start", id });
    const t0 = performance.now();
    try {
      const r = c.run();
      post({ type: "done", id, values: r.values, size: r.size, seconds: (performance.now() - t0) / 1000 });
    } catch (e) {
      post({ type: "error", id, message: e instanceof Error ? e.message : String(e) });
    }
  }
  post({ type: "end" });
};
