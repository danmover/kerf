// The finite element core built with threads (src/geom/kerf_threads.wasm: crates/kerf-wasm built for
// wasm32-wasip1-threads). One memory, shared, serves the worker that calls the core and a few helper workers, each of
// which runs one of the solve's threads (crates/kerf-fe/src/pool.rs). Sharing memory needs the page to be
// cross-origin isolated; where it is not, the core without threads (kerf_geom.wasm) solves instead.
//
// Self-contained (no imports), so a helper can load it alone: feThread.worker.ts in the app, a worker_threads worker in
// the tests.

/** How a helper starts one of the module's threads: an instance of the module on the shared memory, then its
 * wasi_thread_start(tid, arg), which returns when the thread ends. */
export interface ThreadStart {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  tid: number;
  arg: number;
}

/** The memory the module imports: its least and most pages (from the import section of its bytes). */
export function memoryWanted(bytes: Uint8Array): { initial: number; maximum: number } | null {
  let p = 8;
  const u = () => {
    let r = 0,
      s = 0,
      b = 0;
    do {
      b = bytes[p++];
      r += (b & 0x7f) * 2 ** s;
      s += 7;
    } while (b & 0x80);
    return r;
  };
  const name = () => {
    const n = u();
    p += n;
  };
  while (p < bytes.length) {
    const id = bytes[p++];
    const size = u();
    const end = p + size;
    if (id === 2) {
      const n = u();
      for (let i = 0; i < n; i++) {
        name();
        name();
        const kind = bytes[p++];
        if (kind === 0) u();
        else if (kind === 1) {
          p++;
          if (bytes[p++] & 1) u();
          u();
        } else if (kind === 2) {
          const flags = bytes[p++];
          const initial = u();
          return { initial, maximum: flags & 1 ? u() : 65536 };
        } else if (kind === 3) p += 2;
      }
    }
    p = end;
  }
  return null;
}

const ENOSYS = 52;

/**
 * WASI's calls as the module makes them (wasi_snapshot_preview1): no files, no environment, a clock and random
 * numbers; what it writes (a panic's message) goes to `log`. `spawn` starts a thread (wasi's thread-spawn): it
 * returns the thread's id, or a negative number where it cannot.
 */
export function imports(memory: WebAssembly.Memory, spawn: (arg: number) => number, log: (s: string) => void): WebAssembly.Imports {
  // (kept, as the pool's threads read the clock often: a shared memory's buffers stay good as it grows, so a new view
  // is wanted only for an address past the end of the one kept)
  let kept = new DataView(memory.buffer);
  const view = (end = 0) => (end <= kept.byteLength ? kept : (kept = new DataView(memory.buffer)));
  let text = "";
  const decoder = new TextDecoder();
  return {
    env: { memory },
    wasi: { "thread-spawn": spawn },
    wasi_snapshot_preview1: {
      environ_get: () => 0,
      environ_sizes_get: (count: number, size: number) => {
        view(count + 4).setUint32(count, 0, true);
        view(size + 4).setUint32(size, 0, true);
        return 0;
      },
      clock_time_get: (_id: number, _precision: bigint, out: number) => {
        // nanoseconds, written as two 32-bit halves (no BigInt to make each time)
        const ns = Math.round((performance.timeOrigin + performance.now()) * 1e6);
        const hi = Math.floor(ns / 4294967296);
        const v = view(out + 8);
        v.setUint32(out, ns - hi * 4294967296, true);
        v.setUint32(out + 4, hi, true);
        return 0;
      },
      random_get: (buf: number, len: number) => {
        // (a copy: getRandomValues does not take shared memory)
        const b = new Uint8Array(len);
        for (let i = 0; i < len; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(len, i + 65536)));
        new Uint8Array(memory.buffer, buf, len).set(b);
        return 0;
      },
      fd_write: (_fd: number, iovs: number, n: number, written: number) => {
        const v = view(Math.max(iovs + 8 * n, written + 4));
        let total = 0;
        for (let i = 0; i < n; i++) {
          const ptr = v.getUint32(iovs + 8 * i, true);
          const len = v.getUint32(iovs + 8 * i + 4, true);
          text += decoder.decode(new Uint8Array(memory.buffer, ptr, len).slice());
          total += len;
        }
        v.setUint32(written, total, true);
        const nl = text.lastIndexOf("\n");
        if (nl >= 0) {
          log(text.slice(0, nl));
          text = text.slice(nl + 1);
        }
        return 0;
      },
      proc_exit: (code: number) => {
        throw new Error(`the finite element core stopped (${code})`);
      },
      sched_yield: () => 0,
      // anything else it might ask for is not there
      fd_close: () => ENOSYS,
      fd_seek: () => ENOSYS,
      fd_fdstat_get: () => ENOSYS,
    },
  };
}

/** Runs one of the module's threads, in a helper, until it ends. */
export function runThread(m: ThreadStart, log: (s: string) => void = () => undefined) {
  // a thread of the module starts no threads of its own (only the pool's caller does)
  const inst = new WebAssembly.Instance(m.module, imports(m.memory, () => -1, log));
  (inst.exports.wasi_thread_start as (tid: number, arg: number) => void)(m.tid, m.arg);
}

/**
 * The module with threads, on a new shared memory: its instance for the caller, and the threads' start handed to
 * `start` (a helper each, which must already be running: the caller does not return to its event loop while the
 * threads start). Null where shared memory cannot be had.
 */
export function instantiateThreaded(module: WebAssembly.Module, wanted: { initial: number; maximum: number }, start: (t: ThreadStart) => boolean, log: (s: string) => void = () => undefined): WebAssembly.Instance | null {
  let memory: WebAssembly.Memory;
  try {
    memory = new WebAssembly.Memory({ initial: wanted.initial, maximum: wanted.maximum, shared: true });
  } catch {
    return null;
  }
  let next = 1;
  const spawn = (arg: number) => {
    const tid = next++;
    return start({ module, memory, tid, arg }) ? tid : -1;
  };
  const inst = new WebAssembly.Instance(module, imports(memory, spawn, log));
  (inst.exports.kerf_init as () => void)();
  return inst;
}
