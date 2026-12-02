/// <reference lib="webworker" />
// One thread of the finite element core built with threads (threads.ts): the analysis worker that started this
// one hands it the module and the shared memory, and it runs the thread until the core ends it. Plain arithmetic in
// WebAssembly: no eval, no network.

import { runThread, type ThreadStart } from "./threads";

self.onmessage = (ev: MessageEvent<ThreadStart | "ping">) => {
  if (ev.data === "ping") (self as unknown as Worker).postMessage("pong");
  else runThread(ev.data, (s) => console.warn(s));
};
