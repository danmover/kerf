// Several geometry kernels sharing the work of one design.
//
// OpenCASCADE does one thing at a time, so a design of many parts was built one part after another. The main kernel
// builds the edits and runs the checks. The kernels here build a large design's parts beside it and hand it each one's
// record to go on from (core.ts, adopt), check the parts against their manufacturing processes, and then make the finer
// meshes and the detailed solids (real threads).
//
// Each task is about one part, and waits in one queue until a kernel is free. What needs a part's solid goes to the
// kernel that has it. The first kernel, the lead, is there from the first task on: it alone has the imported files, and
// it writes the STEP files. The helpers start when there is enough to do, and are let go when there has been nothing
// for a while.

import type { MeshQuality } from "./build";
import type { SolidRecord } from "./core";
import type { ImportMeta } from "./imports";
import { KernelClient, type BuildHandle, type BuildResult, type KernelStatus, type PartResult } from "./kernelClient";
import type { BuildItem, ExportItem } from "./protocol";
import { hasDetail, recipeUsesImport } from "./recipe";
import type { ProcessProbe, ProcessResult } from "../mfg/types";

type OnPart = (p: PartResult) => void;
type OnError = (hash: string, message: string) => void;

/** What is taken first: the parts themselves, then what the checks and studies wait for, then what the view shows later. */
const RANK = { make: 0, process: 1, solve: 2, display: 3, mesh: 4, detail: 5 } as const;
type Rank = (typeof RANK)[keyof typeof RANK];

/** Fewer parts than this are left to the main kernel: sharing them out would take as long. */
export const SHARED_FROM = 6;
/** Tasks a kernel holds: one running and one waiting, so that it is not idle while the page is busy. */
const HELD = 2;
/** One more helper starts for every so many tasks waiting. */
const TASKS_A_HELPER = 6;
/** With nothing to do for this long the helpers are let go, and the memory they hold with them. */
const REST_MS = 60_000;

const CRASHED = "The geometry kernel crashed twice building it.";

interface Member {
  client: KernelClient;
  running: Set<Task>;
}

interface Task {
  rank: Rank;
  item: BuildItem;
  /** which kernels may take it: any of these, the lead (it has the imported files), or the main one */
  who: "any" | "lead" | "main";
  /** needs the part's fast solid */
  solid: boolean;
  job?: Job;
  run: (m: Member) => Promise<void>;
  /** it will not be run after all */
  drop: () => void;
}

/** A request whose parts are shared out: over when each of them is, or when it is cancelled. */
class Job {
  readonly done: Promise<BuildResult>;
  over = false;
  private resolve!: (r: BuildResult) => void;
  private readonly t0 = performance.now();
  private readonly counts = { built: 0, cached: 0, failed: 0 };
  /** the requests to the kernels that are under way */
  private readonly asked = new Set<() => void>();

  constructor(
    private readonly left: Set<string>,
    /** a part is made, has failed, or is no longer wanted */
    private readonly settled: (hash: string) => void,
    private readonly dropped: (job: Job) => void,
  ) {
    this.done = new Promise((r) => (this.resolve = r));
    if (!left.size) this.end(false);
  }

  finish(hash: string, how: "built" | "cached" | "failed") {
    if (this.over || !this.left.delete(hash)) return;
    this.counts[how]++;
    this.settled(hash);
    if (!this.left.size) this.end(false);
  }

  /** Wait for a request to a kernel, which is called off with the job. */
  async wait(build: BuildHandle): Promise<BuildResult> {
    this.asked.add(build.cancel);
    try {
      return await build.done;
    } finally {
      this.asked.delete(build.cancel);
    }
  }

  readonly cancel = () => {
    if (this.over) return;
    this.end(true);
    for (const stop of this.asked) stop();
    this.dropped(this);
    for (const h of this.left) this.settled(h);
  };

  private end(cancelled: boolean) {
    this.over = true;
    this.resolve({ ms: performance.now() - this.t0, built: this.counts.built, cached: this.counts.cached, cancelled });
  }
}

/** How many kernels to have beside the main one, leaving the page a core. */
const sizeFor = (cores: number) => (cores <= 2 ? 1 : cores < 6 ? 2 : 3);

export class KernelPool {
  private readonly lead: Member;
  private readonly helpers: Member[];
  private readonly mainMember: Member;
  /** by rank, and in the order asked */
  private queue: Task[] = [];
  /** the kernel here that has each part's fast solid */
  private readonly homes = new Map<string, Member>();
  /** records of the parts the main kernel built, until a kernel here needs one */
  private readonly records = new Map<string, SolidRecord>();
  /** the parts being built for the design: what needs one waits until it is there */
  private readonly making = new Set<string>();
  /** how often a kernel died building a part, by quality and hash: twice, and it is refused */
  private readonly died = new Map<string, number>();
  /** the lead has imported files */
  private imported = false;
  private waking = false;
  private readonly resetListeners = new Set<() => void>();
  private restTimer: ReturnType<typeof setTimeout> | null = null;

  /** cores, spawn: for tests */
  constructor(
    private readonly main: KernelClient,
    cores = globalThis.navigator?.hardwareConcurrency || 4,
    spawn?: (name: string) => Worker,
  ) {
    const member = (name: string): Member => ({ client: new KernelClient(name, spawn), running: new Set() });
    this.lead = member("kerf-detail");
    this.helpers = Array.from({ length: sizeFor(cores) - 1 }, (_, i) => member(`kerf-detail-${i + 2}`));
    this.mainMember = { client: main, running: new Set() };
    for (const m of [this.lead, ...this.helpers]) {
      m.client.subscribe(() => {
        if (m.client.status === "error") this.forget(m);
        this.pump();
      });
      m.client.onReset(() => this.forget(m));
    }
    this.lead.client.onReset(() => {
      if (!this.imported) return;
      this.imported = false;
      for (const l of this.resetListeners) l();
    });
    main.subscribe(() => this.pump());
  }

  // ---------- the lead stands for them all ----------

  get status(): KernelStatus {
    return this.lead.client.status;
  }
  get error(): string {
    return this.lead.client.error;
  }
  start() {
    this.lead.client.start();
  }
  ready() {
    return this.lead.client.ready();
  }
  /** The lead was replaced, and the imported files it had are gone. (What needs none is asked again here.) */
  onReset(fn: () => void) {
    this.resetListeners.add(fn);
    return () => this.resetListeners.delete(fn);
  }
  importStep(hash: string, file: string, bytes: Uint8Array, analyse: boolean): Promise<ImportMeta> {
    this.imported = true;
    return this.lead.client.importStep(hash, file, bytes, analyse);
  }
  dropImport(hash: string) {
    this.lead.client.dropImport(hash);
  }

  /** STEP of placed parts. The lead reads back the detailed solids that the others built. */
  exportStep(items: ExportItem[]): Promise<ArrayBuffer> {
    return this.lead.client.exportStep(items.map((it) => (it.recipe && this.isPoisoned(it.hash, "final") ? { ...it, fast: true } : it)));
  }

  /** Whether a part's build stalled or crashed a kernel (it is refused from now on). */
  isPoisoned(hash: string, quality: MeshQuality) {
    return this.refused(hash, quality) || [this.lead, ...this.helpers].some((m) => m.client.isPoisoned(hash, quality));
  }

  evict(keep: string[]) {
    const live = new Set(keep);
    for (const m of [this.lead, ...this.helpers]) m.client.evict(keep);
    for (const known of [this.homes, this.records]) for (const h of known.keys()) if (!live.has(h)) known.delete(h);
  }

  // ---------- what can be asked ----------

  /**
   * Builds a design's parts for the main kernel, which has every one of them in the end. Those kept from an earlier
   * session it reads back; the rest are shared out, itself included.
   */
  make(items: BuildItem[], onPart: OnPart, onError: OnError): BuildHandle {
    const all = unique(items);
    for (const i of all) this.making.add(i.hash);
    const job = this.newJob(all, (hash) => {
      this.making.delete(hash);
      this.pump();
    });
    const failed = (hash: string, message: string) => {
      if (job.over) return;
      onError(hash, message);
      // (nothing can be made of it, and trying could take another minute)
      this.dropTasks((t) => t.item.hash === hash);
      job.finish(hash, "failed");
    };
    const share = (item: BuildItem, who: Task["who"]): Task => ({
      rank: RANK.make,
      item,
      who,
      solid: false,
      job,
      drop: job.cancel,
      run: async (m) => {
        let answered = false;
        const onBuilt = (p: PartResult) => {
          const { record, ...part } = p;
          // (without its record it is no use to the main kernel, which builds it below)
          if (m !== this.mainMember && !record) return;
          answered = true;
          if (job.over) return;
          if (m === this.mainMember) {
            if (record) this.records.set(item.hash, record);
          } else {
            this.main.adopt(item, record!);
            this.homes.set(item.hash, m);
          }
          onPart(part);
          job.finish(item.hash, "built");
        };
        const onFailed = (hash: string, message: string) => {
          answered = true;
          failed(hash, message);
        };
        await job.wait(m.client.build([item], "preview", onBuilt, onFailed, { record: true }));
        if (answered || job.over) return;
        // The kernel died. If it was the main one the design is asked for again from the start, else that one builds it.
        if (m === this.mainMember) job.cancel();
        else this.add([share(item, "main")]);
      },
    });
    const readBack = (p: PartResult) => {
      if (job.over) return;
      onPart(p);
      job.finish(p.hash, "cached");
    };
    void job.wait(this.main.build(all, "preview", readBack, failed, { keptOnly: true })).then((r) => {
      if (r.cancelled) return job.cancel();
      const missing = new Set(r.missing);
      const rest = all.filter((i) => missing.has(i.hash));
      // the ones with the most to them first, so that no kernel is left with a long one at the end
      const size = new Map(rest.map((i) => [i, JSON.stringify(i.recipe).length]));
      rest.sort((a, b) => size.get(b)! - size.get(a)!);
      const alone = rest.length < SHARED_FROM || this.status === "error";
      this.add(rest.map((i) => share(i, alone || recipeUsesImport(i.recipe) ? "main" : "any")));
    });
    return job;
  }

  /** Checks one part against its processes, building it first if need be. */
  processPart(probes: ProcessProbe[], part: BuildItem) {
    let cancel = () => {};
    const promise = new Promise<ProcessResult[]>((resolve, reject) => {
      const drop = () => reject(new Error("cancelled"));
      if (this.status === "error") return drop();
      const task: Task = {
        rank: RANK.process,
        item: part,
        who: recipeUsesImport(part.recipe) ? "lead" : "any",
        solid: true,
        drop,
        run: async (m) => {
          const asked = m.client.processParts(probes, [part]);
          cancel = asked.cancel;
          await asked.promise.then(resolve, reject);
        },
      };
      cancel = () => this.dropTasks((t) => t === task);
      this.add([task]);
    });
    return { promise, cancel: () => cancel() };
  }

  /** The same as KernelClient.build, for the qualities made after the preview. */
  build(items: BuildItem[], quality: Exclude<MeshQuality, "preview">, onPart: OnPart, onError: OnError): BuildHandle {
    const all = unique(items);
    const job = this.newJob(all);
    if (this.status === "error") job.cancel();
    if (job.over) return job;
    const share = (item: BuildItem): Task => {
      const own = quality === "final" && hasDetail(item.recipe);
      return {
        rank: own ? RANK.detail : quality === "final" ? RANK.mesh : RANK[quality],
        item,
        who: recipeUsesImport(item.recipe) ? "lead" : "any",
        solid: !own,
        job,
        drop: job.cancel,
        run: async (m) => {
          let answered = false;
          const onBuilt = (p: PartResult) => {
            answered = true;
            if (job.over) return;
            onPart(p);
            job.finish(p.hash, "built");
          };
          const onFailed = (hash: string, message: string) => {
            answered = true;
            if (job.over) return;
            onError(hash, message);
            job.finish(hash, "failed");
          };
          await job.wait(m.client.build([item], quality, onBuilt, onFailed));
          if (answered || job.over) return;
          // the kernel died: it may only have run out of memory, so it is tried once more
          const key = `${quality}:${item.hash}`;
          this.died.set(key, (this.died.get(key) ?? 0) + 1);
          if (this.refused(item.hash, quality)) onFailed(item.hash, CRASHED);
          else this.add([share(item)]);
        },
      };
    };
    // (like a kernel's own answer, a refusal comes after this returns)
    const refused = all.filter((i) => this.refused(i.hash, quality));
    queueMicrotask(() => {
      for (const i of refused) {
        if (job.over) return;
        onError(i.hash, CRASHED);
        job.finish(i.hash, "failed");
      }
    });
    this.add(all.filter((i) => !refused.includes(i)).map(share));
    return job;
  }

  private refused(hash: string, quality: MeshQuality) {
    return (this.died.get(`${quality}:${hash}`) ?? 0) > 1;
  }

  // ---------- the queue ----------

  private newJob(items: BuildItem[], settled: (hash: string) => void = () => {}) {
    return new Job(new Set(items.map((i) => i.hash)), settled, (job) => {
      this.queue = this.queue.filter((t) => t.job !== job);
    });
  }

  private add(tasks: Task[]) {
    // (sorting keeps the order of those of one rank)
    this.queue = [...this.queue, ...tasks].sort((a, b) => a.rank - b.rank);
    this.pump();
  }

  private dropTasks(which: (t: Task) => boolean) {
    const out = this.queue.filter(which);
    if (!out.length) return;
    this.queue = this.queue.filter((t) => !out.includes(t));
    for (const t of out) t.drop();
  }

  /** Hands the waiting tasks to the kernels that have room for them. */
  private pump() {
    if (this.status === "error") {
      for (const t of this.queue) if (t.rank === RANK.make) t.who = "main";
      this.dropTasks((t) => t.who !== "main");
    }
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    this.wake();
    for (let more = true; more; ) {
      more = false;
      for (const m of [this.mainMember, this.lead, ...this.helpers]) {
        const t = m.client.status === "ready" ? this.next(m) : undefined;
        if (!t) continue;
        this.take(m, t);
        more = true;
      }
    }
    if (!this.busy()) this.restTimer = setTimeout(() => this.rest(), REST_MS);
  }

  private busy() {
    return this.queue.length > 0 || [this.mainMember, this.lead, ...this.helpers].some((m) => m.running.size > 0);
  }

  /** Starts as many kernels as the waiting tasks are worth. */
  private wake() {
    // (a kernel that starts tells its listeners, and this is one)
    if (this.waking) return;
    this.waking = true;
    const waiting = this.queue.reduce((n, t) => n + (t.who === "main" ? 0 : 1), 0);
    if (waiting) this.start();
    const wanted = Math.min(this.helpers.length, Math.floor(waiting / TASKS_A_HELPER));
    // (one that failed for good is left alone: the others do its share)
    for (const m of this.helpers.slice(0, wanted)) if (m.client.status !== "error") m.client.start();
    this.waking = false;
  }

  private rest() {
    this.restTimer = null;
    for (const m of this.helpers) if (m.client.rest()) this.forget(m);
  }

  private forget(m: Member) {
    for (const [h, home] of this.homes) if (home === m) this.homes.delete(h);
  }

  /** The first task that a kernel may take now. */
  private next(m: Member): Task | undefined {
    if (m.running.size >= HELD || inDetail(m)) return undefined;
    return this.queue.find((t) => {
      if (m === this.mainMember ? t.rank !== RANK.make || t.who === "lead" : t.who === "main" || (t.who === "lead" && m !== this.lead)) return false;
      // (the detailed builds take seconds each: one is not taken until there is nothing before it)
      if (t.rank === RANK.detail && m.running.size) return false;
      if (t.rank !== RANK.make && this.making.has(t.item.hash)) return false;
      // the kernel that has the solid is waited for, unless it is in a build that takes seconds
      const home = t.solid ? this.homes.get(t.item.hash) : undefined;
      return !home || home === m || t.who === "lead" || inDetail(home);
    });
  }

  private take(m: Member, t: Task) {
    this.queue.splice(this.queue.indexOf(t), 1);
    m.running.add(t);
    if (t.solid) {
      const { hash } = t.item;
      const record = this.records.get(hash);
      if (record) m.client.adopt(t.item, record);
      this.records.delete(hash);
      this.homes.set(hash, m);
    }
    void t
      .run(m)
      .catch((e) => console.error(e))
      .finally(() => {
        m.running.delete(t);
        this.pump();
      });
  }
}

const inDetail = (m: Member) => [...m.running].some((t) => t.rank === RANK.detail);
const unique = (items: BuildItem[]) => [...new Map(items.map((i) => [i.hash, i])).values()];
