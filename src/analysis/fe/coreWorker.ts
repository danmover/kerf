// What an analysis worker needs to solve with the finite element core in Rust: the module without threads
// (src/geom/kerf_geom.wasm), and where the page can share memory between workers, the module with threads
// (src/geom/kerf_threads.wasm) with helper workers ready to run its threads. Each run gets a core of its own, so a big
// model's memory goes back when the run ends (useFeCore(null) ends its threads too).

import geomUrl from "../../geom/kerf_geom.wasm?url";
import threadsUrl from "../../geom/kerf_threads.wasm?url";
import { compileCore, coreFor, FeCore } from "./core";
import { memoryWanted } from "./threads";

interface Threaded {
  module: WebAssembly.Module;
  wanted: { initial: number; maximum: number };
  /** threads a run solves on, this worker's included */
  n: number;
}

/**
 * How many threads to solve on: every logical processor but one (left for the window), at most 8. On a 4-core,
 * 8-thread desktop, 7 solved a 564k-tetrahedron study 6-9 % faster than one a core (4) and the flow core 10 % faster;
 * 8 was no quicker than 7.
 */
function threadsWanted(): number {
  if (typeof SharedArrayBuffer !== "function") return 1;
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  } catch {
    return 1;
  }
  return Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1));
}

async function loadThreaded(n: number): Promise<Threaded | null> {
  if (n < 2) return null;
  try {
    const bytes = new Uint8Array(await (await fetch(threadsUrl)).arrayBuffer());
    const wanted = memoryWanted(bytes);
    return wanted && { module: await WebAssembly.compile(bytes), wanted, n };
  } catch {
    return null;
  }
}

/**
 * n helpers, each running and having answered a message: until one has gone there and back, Chromium may hold what
 * this worker sends a new helper until this worker gets back to its events, which it does not do while the threads
 * start. Null where one did not start.
 */
function startHelpers(n: number): Promise<Worker[] | null> {
  const helpers: Worker[] = [];
  return Promise.all(
    Array.from(
      { length: n },
      () =>
        new Promise<void>((resolve, reject) => {
          const w = new Worker(new URL("./feThread.worker.ts", import.meta.url), { type: "module", name: "kerf-analysis-thread" });
          helpers.push(w);
          w.onmessage = () => resolve();
          w.onerror = (e) => reject(e);
          w.postMessage("ping");
        }),
    ),
  ).then(
    () => helpers,
    () => {
      for (const h of helpers) h.terminate();
      return null;
    },
  );
}

/**
 * Loads the core's modules once, as the worker starts; `core()` then gives each run a core of its own. A run with
 * threads has helpers of its own too, ended with it: a helper kept would hold on to the run's memory, which is shared,
 * until its own garbage collection, which an idle worker may not do for a long time.
 */
export function coreLoader(): () => Promise<FeCore | null> {
  const single = compileCore(geomUrl);
  const threaded = loadThreaded(threadsWanted());
  // the next run's helpers, started ahead of it
  let next = threaded.then((t) => t && startHelpers(t.n - 1));
  let busy = false;
  return async () => {
    const t = await threaded;
    // one run with threads at a time (two that came as the worker started would otherwise both want helpers)
    if (t && !busy) {
      busy = true;
      const helpers = await next;
      const done = () => {
        for (const h of helpers ?? []) h.terminate();
        next = startHelpers(t.n - 1);
        busy = false;
      };
      let i = 0;
      try {
        const c =
          helpers &&
          FeCore.threaded(
            t.module,
            t.wanted,
            t.n,
            (s) => {
              const h = helpers[i++];
              if (!h) return false;
              h.postMessage(s);
              return true;
            },
            { ended: done },
          );
        if (c && c.threads > 1) return c;
        c?.close();
      } catch {
        // (the module without threads, below)
      }
      if (busy) done();
    }
    return coreFor(await single);
  };
}
