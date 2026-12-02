// The finite element core built with threads, for the tests: its threads run in worker_threads workers that load
// src/analysis/fe/threads.ts as the app's feThread.worker.ts does.

import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { FeCore } from "../src/analysis/fe/core";
import { memoryWanted } from "../src/analysis/fe/threads";

const bytes = readFileSync(new URL("../src/geom/kerf_threads.wasm", import.meta.url));
const mod = new WebAssembly.Module(bytes);
const wanted = memoryWanted(bytes)!;
const threadsTs = new URL("../src/analysis/fe/threads.ts", import.meta.url).href;

let helpers: Worker[] = [];

/** Starts n helpers (each runs one thread at a time), ready once this resolves. */
export async function startHelpers(n: number) {
  helpers = Array.from(
    { length: n },
    () =>
      new Worker(
        `const { parentPort } = require("node:worker_threads");
         import(${JSON.stringify(threadsTs)}).then(({ runThread }) => {
           parentPort.on("message", (m) => runThread(m));
           parentPort.postMessage("ready");
         });`,
        { eval: true },
      ),
  );
  await Promise.all(helpers.map((h) => new Promise((res) => h.once("message", res))));
}

export const stopHelpers = () => Promise.all(helpers.map((h) => h.terminate()));

/** A core solving on n threads (the caller's included), its others in the helpers. */
export function threadedCore(n: number): FeCore {
  let i = 0;
  const c = FeCore.threaded(mod, wanted, n, (t) => {
    const h = helpers[i++];
    if (!h) return false;
    h.postMessage(t);
    return true;
  });
  if (!c) throw new Error("no shared memory here");
  return c;
}
