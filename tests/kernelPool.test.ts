// Several kernels sharing a design's work (src/kernel/pool.ts), with stand-ins for their workers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelClient } from "../src/kernel/kernelClient";
import { KernelPool } from "../src/kernel/pool";
import type { SolidRecord } from "../src/kernel/core";
import type { BuildItem, FromWorker, ToWorker } from "../src/kernel/protocol";
import type { ProcessProbe } from "../src/mfg/types";

const MESH = { positions: new Float32Array(), normals: new Float32Array(), indices: new Uint32Array(), edges: new Float32Array() };
const RECORD: SolidRecord = { volume: 1, bbox: [[0, 0, 0], [1, 1, 1]], warnings: [], mesh: MESH, exact: null, pieces: null, text: "solid" };

/** What a worker does with a part, by its hash: builds it in 10 ms unless told otherwise. */
type Fate = "kept" | "trap" | "trap away" | "error" | "never" | "detail trap";

class FakeWorker {
  onmessage: ((ev: { data: FromWorker }) => void) | null = null;
  onerror: unknown = null;
  terminated = false;
  has = new Set<string>();
  /** what it was asked, in order */
  log: string[] = [];
  private cancelled = new Set<number>();
  private queue = Promise.resolve();

  constructor(
    readonly name: string,
    private readonly fates: Record<string, Fate>,
    private readonly starts: boolean,
  ) {}

  postMessage(m: ToWorker) {
    if (m.type === "init") return void setTimeout(() => this.reply(this.starts ? { type: "ready", ms: 1 } : { type: "init-error", message: "no memory" }), 5);
    if (m.type === "cancel") return void this.cancelled.add(m.jobId);
    this.queue = this.queue.then(() => this.run(m));
  }

  terminate() {
    this.terminated = true;
  }

  private reply(r: FromWorker) {
    if (!this.terminated) this.onmessage?.({ data: r });
  }

  private async run(m: ToWorker) {
    if (this.terminated) return;
    const main = this.name === "main";
    if (m.type === "adopt") {
      this.log.push(`adopt ${m.item.hash}`);
      this.has.add(m.item.hash);
    }
    if (m.type === "process") {
      const [part] = m.parts!;
      this.log.push(`process ${part.hash}${this.has.has(part.hash) ? "" : " (built again)"}`);
      await new Promise((r) => setTimeout(r, 5));
      this.reply({ type: "process", jobId: m.jobId, results: m.probes.map((p) => ({ key: p.hash, findings: [], stats: { triangles: 1, samples: 1 }, ms: 1 })) });
    }
    if (m.type !== "build") return;
    const missing: string[] = [];
    for (const { hash } of m.items) {
      if (this.cancelled.has(m.jobId)) break;
      const fate = this.fates[hash];
      if (m.keptOnly && fate !== "kept" && !this.has.has(hash)) {
        missing.push(hash);
        continue;
      }
      if (!m.keptOnly) {
        this.log.push(`${m.quality} ${hash}`);
        await new Promise((r) => setTimeout(r, 10));
        if (fate === "never") return new Promise<void>(() => undefined);
        if ((fate === "trap" && m.quality === "preview") || (fate === "trap away" && !main) || (fate === "detail trap" && m.quality === "final")) return this.reply({ type: "fatal", jobId: m.jobId, hash, message: "out of memory" });
        if (fate === "error") {
          this.reply({ type: "part-error", jobId: m.jobId, hash, message: "no such fillet" });
          continue;
        }
      }
      this.has.add(hash);
      this.reply({ type: "part", jobId: m.jobId, hash, quality: m.quality, mesh: MESH, volume: 1, bbox: RECORD.bbox, ms: 1, record: m.record ? RECORD : undefined });
    }
    this.reply({ type: "built", jobId: m.jobId, ms: 1, built: m.items.length, cached: 0, missing: m.keptOnly ? missing : undefined });
  }
}

const item = (hash: string): BuildItem => ({
  hash,
  recipe: hash.startsWith("imported")
    ? { base: { t: "import", hash: "file", body: 0 } as never, ops: [] }
    : hash.startsWith("screw")
      ? { base: { t: "thread" } as never, ops: [] }
      : { base: { t: "box", w: 1, d: 1, h: 1, at: [0, 0, 0], r: 0 }, ops: [] },
  label: hash,
});
const names = (n: number, of = "part") => Array.from({ length: n }, (_, i) => `${of}${i}`);
const probe = (hash: string) => ({ id: hash, hash, rules: {} }) as unknown as ProcessProbe;

function setup(fates: Record<string, Fate> = {}, dead: string[] = []) {
  const workers: FakeWorker[] = [];
  const called: Record<string, string> = { main: "main", "kerf-detail": "lead", "kerf-detail-2": "helper1", "kerf-detail-3": "helper2" };
  const spawn = (client: string) => {
    const w = new FakeWorker(called[client], fates, !dead.includes(called[client]));
    workers.push(w);
    return w as unknown as Worker;
  };
  const main = new KernelClient("main", spawn);
  main.start();
  const pool = new KernelPool(main, 8, spawn);
  const asked = (hashes: string[], ask: (items: BuildItem[], part: (p: { hash: string }) => void, error: (h: string, m: string) => void) => ReturnType<KernelPool["make"]>) => {
    const parts: string[] = [];
    const errors: string[] = [];
    let result: string | undefined;
    const job = ask(hashes.map(item), (p) => parts.push(p.hash), (h, m) => errors.push(`${h}: ${m}`));
    void job.done.then((r) => (result = r.cancelled ? "cancelled" : "done"));
    return { job, parts, errors, result: () => result };
  };
  return {
    main,
    pool,
    workers,
    worker: (name: string) => workers.filter((w) => w.name === name).at(-1)!,
    logs: () => workers.flatMap((w) => w.log.map((l) => `${w.name}: ${l}`)),
    make: (hashes: string[]) => asked(hashes, (i, p, e) => pool.make(i, p, e)),
    final: (hashes: string[]) => asked(hashes, (i, p, e) => pool.build(i, "final", p, e)),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("kernels sharing a design", () => {
  it("builds each part once, and the main kernel has every one in the end", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    const hashes = names(20);
    const a = s.make(hashes);
    await vi.advanceTimersByTimeAsync(500);
    expect(a.result()).toBe("done");
    expect(a.parts.slice().sort()).toEqual(hashes.slice().sort());
    const builds = s.logs().filter((l) => l.includes("preview"));
    expect(builds).toHaveLength(20);
    for (const w of ["main", "lead", "helper1", "helper2"]) expect(builds.filter((l) => l.startsWith(w)).length).toBeGreaterThan(2);
    expect(s.worker("main").has.size).toBe(20);
  });

  it("reads kept parts back in the main kernel and leaves a few to it alone", async () => {
    const hashes = names(20);
    const s = setup(Object.fromEntries(hashes.slice(4).map((h) => [h, "kept"])));
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make(hashes);
    await vi.advanceTimersByTimeAsync(200);
    expect(a.result()).toBe("done");
    expect(a.parts).toHaveLength(20);
    expect(s.logs().sort()).toEqual(hashes.slice(0, 4).map((h) => `main: preview ${h}`));
    expect(s.workers).toHaveLength(1);
  });

  it("checks a part where it was built, or from its record, and never before it is there", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    const hashes = names(20);
    // (the others are up already: they are free to take a check the moment it is asked for)
    s.final(names(30, "earlier"));
    await vi.advanceTimersByTimeAsync(1000);
    const a = s.make(hashes);
    const checks = hashes.map((h) => s.pool.processPart([probe(h)], item(h)).promise);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    expect((await Promise.all(checks)).map((r) => r[0].key)).toEqual(hashes);
    const process = s.logs().filter((l) => l.includes("process"));
    expect(process).toHaveLength(20);
    expect(process.filter((l) => l.includes("built again") || l.startsWith("main"))).toEqual([]);
  });

  it("has the main kernel build what another died on", async () => {
    const s = setup({ part7: "trap away" });
    await vi.advanceTimersByTimeAsync(10);
    const hashes = names(20);
    const a = s.make(hashes);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    expect(a.errors).toEqual([]);
    expect(a.parts.slice().sort()).toEqual(hashes.slice().sort());
    expect(s.worker("main").has.size).toBe(20);
    expect(s.main.restarts).toBe(0);
  });

  it("reports a part that cannot be built once, and makes nothing else of it", async () => {
    const s = setup({ part3: "error" });
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make(names(20));
    const check = s.pool.processPart([probe("part3")], item("part3")).promise.catch((e) => e.message);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    expect(a.errors).toEqual(["part3: no such fillet"]);
    expect(await check).toBe("cancelled");
    expect(s.logs().filter((l) => l.includes("process"))).toEqual([]);
  });

  it("stops at a cancel: no part is told of after it, and what waited for the parts goes on", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make(names(40));
    await vi.advanceTimersByTimeAsync(45);
    const before = a.parts.length;
    expect(before).toBeGreaterThan(0);
    const check = s.pool.processPart([probe("part39")], item("part39")).promise;
    a.job.cancel();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("cancelled");
    expect(a.parts).toHaveLength(before);
    expect(s.logs().filter((l) => l.includes("preview")).length).toBeLessThan(before + 9);
    expect((await check)[0].key).toBe("part39");
  });

  it("tries a detailed build that killed a kernel once more, then refuses it", async () => {
    const s = setup({ screw2: "detail trap" });
    await vi.advanceTimersByTimeAsync(10);
    const a = s.final(names(8, "screw"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    expect(a.parts).toHaveLength(7);
    expect(a.errors).toHaveLength(1);
    expect(a.errors[0]).toMatch(/^screw2: .*crashed/);
    expect(s.logs().filter((l) => l.includes("final screw2"))).toHaveLength(2);
    expect(s.pool.isPoisoned("screw2", "final")).toBe(true);
    // asked again, it is refused without a kernel being tied up
    const b = s.final(["screw2"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(b.errors).toHaveLength(1);
    expect(s.logs().filter((l) => l.includes("final screw2"))).toHaveLength(2);
  });

  it("goes on with the main kernel alone when the others cannot start", async () => {
    const s = setup({}, ["lead"]);
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make(names(20));
    const f = s.final(names(3));
    const check = s.pool.processPart([probe("part1")], item("part1")).promise.catch((e) => e.message);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.pool.status).toBe("error");
    expect(a.result()).toBe("done");
    expect(a.parts).toHaveLength(20);
    expect(f.result()).toBe("cancelled");
    expect(await check).toBe("cancelled");
  });

  it("goes on without a helper that cannot start", async () => {
    const s = setup({}, ["helper1"]);
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make(names(30));
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    expect(s.worker("main").has.size).toBe(30);
  });

  it("does not wait for a kernel that has given up", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    const crash = () => (s.worker("helper1").onerror as (e: unknown) => void)({ preventDefault() {}, message: "out of memory" });
    s.make(names(20, "first"));
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 3; i++) {
      crash();
      await vi.advanceTimersByTimeAsync(10);
    }
    const a = s.make(names(30));
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.result()).toBe("done");
    crash();
    const f = s.final(names(30));
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.result()).toBe("done");
    expect(f.parts).toHaveLength(30);
  });

  it("keeps parts with imported bodies to the kernels that have the files", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    const a = s.make([...names(12), ...names(4, "imported")]);
    await vi.advanceTimersByTimeAsync(500);
    const f = s.final([...names(12), ...names(4, "imported")]);
    await vi.advanceTimersByTimeAsync(500);
    expect([a.result(), f.result()]).toEqual(["done", "done"]);
    const logs = s.logs().filter((l) => l.includes("imported") && !l.includes("adopt"));
    expect(new Set(logs.map((l) => l.replace(/\d+$/, "")))).toEqual(new Set(["main: preview imported", "lead: final imported"]));
  });

  it("lets the helpers go after a minute with nothing to do, and brings them back", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(10);
    s.make(names(20));
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.workers.map((w) => w.terminated)).toEqual([false, false, false, false]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.workers.map((w) => [w.name, w.terminated])).toEqual([["main", false], ["lead", false], ["helper1", true], ["helper2", true]]);
    const b = s.make(names(20, "other"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.result()).toBe("done");
    expect(s.workers).toHaveLength(6);
  });
});
