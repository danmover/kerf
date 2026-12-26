/// <reference lib="webworker" />
// Geometry kernel worker: OpenCASCADE (WASM) runs here, off the UI thread.

import opencascade from "replicad-opencascadejs";
import wasmUrl from "replicad-opencascadejs/wasm?url";
import geomUrl from "../geom/kerf_geom.wasm?url";
import * as R from "replicad";
import { KernelCore, type SolidRecord } from "./core";
import { keepAnswers, keptAnswers } from "./checkMemory";
import { keepDetails, keepProcess, keepSolids, keptDetails, keptProcess, keptSolids } from "./solidStore";
import { probeKey } from "../mfg/analyzer";
import { startGeomCore } from "../geom/core";
import { measure as measurePick, projectView } from "./drawing";
import { dropImport, errMsg, isTrap, registerImport } from "./build";
import { buildStage } from "./stages";
import { readStep } from "./stepImport";
import { meshFormat, readMesh } from "./meshImport";
import type { BuildItem, FromWorker, ToWorker } from "./protocol";
import { fontsIn, hasDetail, type FontName } from "./recipe";
import { fontLoaded, loadFontData } from "./profiles";
import sansUrl from "@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff?url";
import monoUrl from "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff?url";

const FONT_URLS: Record<FontName, string> = { sans: sansUrl, mono: monoUrl };

/** Text profiles need their font loaded before the (synchronous) build. */
async function ensureFonts(names: FontName[]) {
  for (const n of names) {
    if (fontLoaded(n)) continue;
    try {
      const res = await fetch(FONT_URLS[n]);
      await loadFontData(n, await res.arrayBuffer());
    } catch {
      /* the build reports the missing font */
    }
  }
}

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);
const core = new KernelCore();
core.keepText = true;
const cancelled = new Set<number>();
let ready: Promise<void> | null = null;
/** what the exact kernel answered in earlier sessions, read while the kernel starts and handed to it before the first check */
let recalled: Promise<void> | null = null;

function init() {
  if (!ready) {
    const t0 = performance.now();
    recalled = keptAnswers().then((answers) => core.recall(answers));
    ready = (opencascade as unknown as (o: { locateFile: () => string }) => Promise<unknown>)({ locateFile: () => wasmUrl })
      .then(async (OC) => {
        R.setOC(OC as never);
        try {
          startGeomCore(await (await fetch(geomUrl)).arrayBuffer());
        } catch {
          /* the checks then put every close pair to the kernel, as they did before there was a geometry core */
        }
        post({ type: "ready", ms: performance.now() - t0 });
      })
      .catch((e) => {
        post({ type: "init-error", message: e instanceof Error ? e.message : String(e) });
        throw e;
      });
  }
  return ready;
}

const yieldToEvents = () => new Promise((r) => setTimeout(r, 0));

// builds, checks and exports run first; drawing projections wait behind them
const urgent: (() => Promise<void>)[] = [];
const background: (() => Promise<void>)[] = [];
/** jobs queued or running, so a cancel for a finished job is not kept */
const live = new Set<number>();
let pumping = false;
function enqueue(fn: () => Promise<void>, later = false) {
  (later ? background : urgent).push(fn);
  void pump();
}
async function pump() {
  if (pumping) return;
  pumping = true;
  while (urgent.length || background.length) {
    const fn = urgent.shift() ?? background.shift()!;
    try {
      await fn();
    } catch {
      /* each job reports its own errors */
    }
    // let cancels and urgent jobs that arrived meanwhile in before the next job
    await yieldToEvents();
  }
  pumping = false;
}

/** Parts built here whose records are still to be kept for later sessions (solidStore.ts), with the record when it is made. */
const toKeep = new Map<string, SolidRecord | null>();
/** the same for detailed solids */
const detailsToKeep = new Set<string>();
let keeping = false;
/** Writes the records of the parts built, a few at a time, when nothing else is waiting. */
function keepBuilt() {
  if (keeping || !(toKeep.size || detailsToKeep.size)) return;
  keeping = true;
  enqueue(async () => {
    keeping = false;
    if (broken) return;
    const t = performance.now();
    const solids: Parameters<typeof keepSolids>[0] = [];
    const details: Parameters<typeof keepDetails>[0] = [];
    try {
      for (const [hash, made] of toKeep) {
        if (performance.now() - t > 30) break;
        toKeep.delete(hash);
        const rec = made ?? core.record(hash);
        if (rec) solids.push([hash, rec]);
      }
      for (const hash of detailsToKeep) {
        detailsToKeep.delete(hash);
        const rec = core.recordDetail(hash);
        if (rec) details.push([hash, rec]);
      }
    } catch (e) {
      // (nobody asked for this job: its number is no job's, and the worker is replaced all the same)
      if (isTrap(e)) return fatal(0, e);
    }
    await keepSolids(solids);
    await keepDetails(details);
    keepBuilt();
  }, true);
}

/**
 * Takes the parts another kernel built, in this session or an earlier one, from what is kept of them: the fast solids
 * of those not here, and with `detail` the detailed solids of those that have any.
 */
async function takeKept(items: BuildItem[], detail: boolean) {
  const here = new Map(items.map((i) => [i.hash, i]));
  const wanted = [...here.values()].filter((i) => (detail && hasDetail(i.recipe) ? !core.hasDetailed(i.hash) : !core.has(i.hash)));
  const fine = detail ? wanted.filter((i) => hasDetail(i.recipe)) : [];
  const plain = wanted.filter((i) => !fine.includes(i));
  for (const [hash, rec] of await keptSolids(plain.map((i) => i.hash))) core.adopt(here.get(hash)!, rec);
  for (const [hash, rec] of await keptDetails(fine.map((i) => i.hash))) core.adoptDetail(here.get(hash)!, rec);
}

/** After a WebAssembly trap OpenCASCADE's memory can be corrupt: report it, do nothing more, and wait to be replaced. */
let broken = false;
function fatal(jobId: number, e: unknown, hash?: string) {
  broken = true;
  post({ type: "fatal", jobId, hash, message: errMsg(e) });
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (msg.type === "cancel") {
    if (live.has(msg.jobId)) cancelled.add(msg.jobId);
    return;
  }
  if (msg.type === "init") {
    void init();
    return;
  }
  const jobId = "jobId" in msg ? msg.jobId : undefined;
  if (jobId !== undefined) live.add(jobId);
  const later = msg.type === "project" || msg.type === "stage";
  enqueue(async () => {
    try {
      // the client times the job the worker is running, and jobs can run out of order
      if (jobId !== undefined && !broken) post({ type: "started", jobId });
      await run(msg);
    } finally {
      if (jobId !== undefined) {
        live.delete(jobId);
        cancelled.delete(jobId);
      }
    }
  }, later);
};

async function run(msg: ToWorker) {
  {
    await init();
    if (broken) return;
    switch (msg.type) {
      case "project": {
        if (cancelled.delete(msg.jobId)) {
          post({ type: "job-error", jobId: msg.jobId, message: "cancelled" });
          return;
        }
        try {
          const result = projectView(msg.req, (p) => core.placed(p), (h) => core.mesh(h, "preview"));
          post({ type: "projected", jobId: msg.jobId, result });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "job-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "stage": {
        if (cancelled.delete(msg.jobId)) {
          post({ type: "job-error", jobId: msg.jobId, message: "cancelled" });
          return;
        }
        try {
          await ensureFonts(fontsIn(msg.req.recipe));
          // a stage before that is a whole part built here already is taken from the cache (a fillet tried on a part)
          const result = buildStage(msg.req, (key) => {
            const e = core.get(key);
            // (its features first: for a part taken from its record that builds it, and the solid with it)
            return e ? { so: { features: e.features, shape: e.shape, warnings: e.warnings }, mesh: core.mesh(key, "preview") } : null;
          });
          const m = result.mesh;
          const transfer: Transferable[] = [m.positions.buffer, m.normals.buffer, m.indices.buffer, m.edges.buffer];
          if (m.faceGroups) transfer.push(m.faceGroups.buffer);
          if (m.edgeGroups) transfer.push(m.edgeGroups.buffer);
          if (m.faceStray) transfer.push(m.faceStray.buffer);
          post({ type: "staged", jobId: msg.jobId, result }, transfer);
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "job-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "pick-measure": {
        try {
          const result = measurePick(msg.req, (h) => core.get(h)?.shape);
          post({ type: "pick-measured", jobId: msg.jobId, result });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "job-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "build": {
        const t0 = performance.now();
        let built = 0;
        let cached = 0;
        const seen = new Set<string>();
        const missing: string[] = [];
        const fast = msg.quality === "preview";
        const fine = msg.quality === "final";
        // parts built in an earlier session, or by another kernel, are taken as they were
        await takeKept(msg.items, fine);
        let tYield = performance.now();
        for (const item of msg.items) {
          if (cancelled.has(msg.jobId)) break;
          if (seen.has(item.hash)) continue;
          seen.add(item.hash);
          const t = performance.now();
          try {
            await ensureFonts(fontsIn(item.recipe));
            const detailed = fine && hasDetail(item.recipe);
            if (detailed ? core.hasDetailed(item.hash) : core.has(item.hash)) cached++;
            else if (msg.keptOnly) {
              missing.push(item.hash);
              continue;
            } else {
              built++;
              if (detailed) detailsToKeep.add(item.hash);
              else if (fast) toKeep.set(item.hash, null);
            }
            const entry = core.build(item, msg.quality);
            // (it is kept as it is handed over: a record is given once)
            const record = msg.record ? (core.record(item.hash, true) ?? undefined) : undefined;
            if (record && toKeep.has(item.hash)) toKeep.set(item.hash, record);
            const mesh = core.mesh(item.hash, msg.quality);
            // copy so the cached mesh stays usable for later requests
            const copy = {
              positions: mesh.positions.slice(),
              normals: mesh.normals.slice(),
              indices: mesh.indices.slice(),
              edges: mesh.edges.slice(),
              faceGroups: mesh.faceGroups?.slice(),
              edgeGroups: mesh.edgeGroups?.slice(),
              colors: mesh.colors?.slice(),
              thread: mesh.thread?.slice(),
            };
            const transfer: Transferable[] = [copy.positions.buffer, copy.normals.buffer, copy.indices.buffer, copy.edges.buffer];
            if (copy.faceGroups) transfer.push(copy.faceGroups.buffer);
            if (copy.edgeGroups) transfer.push(copy.edgeGroups.buffer);
            if (copy.colors) transfer.push(copy.colors.buffer);
            if (copy.thread) transfer.push(copy.thread.buffer);
            post(
              { type: "part", jobId: msg.jobId, hash: item.hash, quality: msg.quality, mesh: copy, volume: entry.volume, bbox: entry.bbox, ms: performance.now() - t, warnings: entry.warnings.length ? entry.warnings : undefined, record },
              transfer,
            );
          } catch (e) {
            if (isTrap(e)) return fatal(msg.jobId, e, item.hash);
            post({ type: "part-error", jobId: msg.jobId, hash: item.hash, message: errMsg(e) });
          }
          // (a turn of the event loop costs 4 ms, as much as a part that is read back: not after each of those)
          if (performance.now() - tYield > 10) {
            await yieldToEvents();
            tYield = performance.now();
          }
        }
        post({ type: "built", jobId: msg.jobId, ms: performance.now() - t0, built, cached, missing: msg.keptOnly ? missing : undefined });
        cancelled.delete(msg.jobId);
        keepBuilt();
        return;
      }
      case "adopt":
        await ensureFonts(fontsIn(msg.item.recipe));
        core.adopt(msg.item, msg.record);
        return;
      case "checks": {
        try {
          await recalled;
          const result = core.checks(msg.req);
          keepAnswers(core.learnt());
          const transfer: Transferable[] = [];
          for (const i of result.interferences) if (i.mesh) transfer.push(i.mesh.positions.buffer, i.mesh.normals.buffer, i.mesh.indices.buffer, i.mesh.edges.buffer);
          post({ type: "checks", jobId: msg.jobId, result }, transfer);
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "checks-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "export-step": {
        try {
          for (const it of msg.items) if (it.recipe) await ensureFonts(fontsIn(it.recipe));
          // (detailed solids are built by whichever kernel is free, not all by this one)
          await takeKept(
            msg.items.filter((it) => it.recipe && !it.fast).map((it) => ({ hash: it.hash, recipe: it.recipe!, label: it.name })),
            true,
          );
          const blob = core.exportStep(msg.items);
          const data = await blob.arrayBuffer();
          post({ type: "exported", jobId: msg.jobId, data }, [data]);
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "export-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "inspect-part": {
        try {
          await ensureFonts(fontsIn(msg.req.recipe));
          post({ type: "part-inspected", jobId: msg.jobId, result: core.inspectPart(msg.req) });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "inspect-part-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "process": {
        // asked ahead for a design that has since changed
        if (cancelled.delete(msg.jobId)) {
          post({ type: "process-error", jobId: msg.jobId, message: "cancelled" });
          return;
        }
        try {
          const fresh = msg.probes.filter((p) => !core.processKnown(p));
          if (fresh.length) core.knowProcess(await keptProcess(fresh.map(probeKey)));
          const mine = new Set(fresh.filter((p) => !core.processKnown(p)).map(probeKey));
          if (mine.size && msg.parts) await takeKept(msg.parts, false);
          const results = core.process(msg.probes, msg.parts);
          post({ type: "process", jobId: msg.jobId, results });
          if (mine.size) void keepProcess(results.filter((r) => mine.has(r.key)));
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "process-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
      case "evict":
        core.evict(msg.keep);
        return;
      case "inspect":
        // inspect() reports each part's own error; only a trap gets out
        try {
          post({ type: "inspected", jobId: msg.jobId, result: core.inspect(msg.hashes) });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          throw e;
        }
        return;
      case "faces":
        // faces() reports each part's own error; only a trap gets out
        try {
          post({ type: "faces", jobId: msg.jobId, result: core.faces(msg.hashes) });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          throw e;
        }
        return;
      case "import-step": {
        try {
          const opts = { analyse: msg.analyse, hash: msg.hash };
          const loaded = meshFormat(msg.file) ? await readMesh(new Uint8Array(msg.data), msg.file, opts) : readStep(new Uint8Array(msg.data), msg.file, opts);
          registerImport(msg.hash, loaded.bodies, loaded.faceColors, !!meshFormat(msg.file));
          post({ type: "imported", jobId: msg.jobId, hash: msg.hash, meta: loaded.meta });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "import-error", jobId: msg.jobId, hash: msg.hash, message: e instanceof Error ? e.message : typeof e === "number" ? `OpenCASCADE error ${e}` : String(e) });
        }
        return;
      }
      case "drop-import":
        dropImport(msg.hash);
        return;
      case "measure": {
        try {
          post({ type: "measured", jobId: msg.jobId, result: core.measure(msg.a, msg.b) });
        } catch (e) {
          if (isTrap(e)) return fatal(msg.jobId, e);
          post({ type: "measure-error", jobId: msg.jobId, message: errMsg(e) });
        }
        return;
      }
    }
  }
}
