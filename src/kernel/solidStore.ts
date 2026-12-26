// Built parts kept between sessions, so that a design opened again is not built again.
//
// Building the robot dog's 138 different parts takes the kernel 8 to 14 seconds; reading back what it made of them takes
// a fraction of one. Each fast build is kept as its record (core.ts, SolidRecord): the preview mesh, the exact faces and
// the measures that the view and the checks read, and the solid written out for whatever needs the kernel's own. The
// answers of the manufacturing checks are kept beside them, by geometry and rules. So are the detailed solids (real
// threads), as their text alone, for STEP: the kernels share the building of them, and one writes the file.
//
// They live in a database of their own ("kerf-solids"), which can be cleared at any time with nothing lost but time.
// What another build of Kerf made is never used, since its kernel may build a part differently under the same hash. The
// parts not opened for longest go once the total passes LIMIT_BYTES.
//
// It runs in the kernel's workers. Where there is no database (Node, some private windows) it does nothing.

import type { ProcessResult } from "../mfg/types";
import type { DetailRecord, SolidRecord } from "./core";

const DB_NAME = "kerf-solids";
const DB_VERSION = 1;
const LIMIT_BYTES = 400 * 1024 * 1024;
const MAX_ANSWERS = 20_000;
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

interface SolidRow {
  /** the geometry hash, with DETAIL before it for a detailed solid */
  key: string;
  rec: SolidRecord | DetailRecord;
}
const DETAIL = "detail:";
/** Small rows beside the solids, so pruning reads sizes without reading solids. */
interface SizeRow {
  key: string;
  bytes: number;
  used: number;
}
interface AnswerRow {
  key: string;
  result: ProcessResult;
  at: number;
}

const STORES = ["solids", "sizes", "answers", "meta"] as const;
let dbPromise: Promise<IDBDatabase | null> | null = null;

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error("Storage error"));
    t.onabort = () => reject(t.error ?? new Error("Storage was aborted"));
  });
}

function open(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (db.objectStoreNames.contains(name)) continue;
        const store = db.createObjectStore(name, { keyPath: "key" });
        if (name === "answers") store.createIndex("at", "at");
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = Promise.resolve(null);
      };
      sameBuild(db).then(
        () => resolve(db),
        () => resolve(null),
      );
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

/** What another build of Kerf made is dropped before any is read. */
async function sameBuild(db: IDBDatabase) {
  const t = db.transaction([...STORES], "readwrite");
  const meta = t.objectStore("meta");
  const was = meta.get("build");
  was.onsuccess = () => {
    if ((was.result as { value?: string } | undefined)?.value === BUILD) return;
    for (const name of STORES) if (name !== "meta") t.objectStore(name).clear();
    meta.put({ key: "build", value: BUILD });
  };
  await done(t);
}

/** Rows of a store by key; the ones that are not there are left out. Never throws. */
async function read<T extends { key: string }>(store: "solids" | "answers", keys: string[]): Promise<T[]> {
  const out: T[] = [];
  if (!keys.length) return out;
  try {
    const db = await open();
    if (!db) return out;
    const t = db.transaction(store, "readonly");
    for (const key of keys) {
      const g = t.objectStore(store).get(key);
      g.onsuccess = () => {
        if (g.result) out.push(g.result as T);
      };
    }
    await done(t);
  } catch {
    // a store that cannot be read is an empty one
  }
  return out;
}

/** The records of these parts that are kept, by geometry hash. */
export async function keptSolids(hashes: string[]): Promise<Map<string, SolidRecord>> {
  const rows = await read<SolidRow>("solids", hashes);
  if (rows.length) void touch(rows.map((r) => r.key));
  return new Map(rows.map((r) => [r.key, r.rec as SolidRecord]));
}

/** The same for the parts' detailed solids. */
export async function keptDetails(hashes: string[]): Promise<Map<string, DetailRecord>> {
  const rows = await read<SolidRow>(
    "solids",
    hashes.map((h) => DETAIL + h),
  );
  if (rows.length) void touch(rows.map((r) => r.key));
  return new Map(rows.map((r) => [r.key.slice(DETAIL.length), r.rec]));
}

/** The answers of these manufacturing checks (probeKey) that are kept. */
export async function keptProcess(keys: string[]): Promise<ProcessResult[]> {
  return (await read<AnswerRow>("answers", keys)).map((r) => r.result);
}

/** How much a record takes, near enough. */
export function bytesOf(rec: SolidRecord | DetailRecord): number {
  let n = rec.text.length;
  if (!("mesh" in rec)) return n;
  const m = rec.mesh;
  for (const a of [m.positions, m.normals, m.indices, m.edges, m.faceGroups, m.edgeGroups, m.colors, m.thread, m.faceStray, rec.exact?.triFace, rec.exact?.faces]) n += a?.byteLength ?? 0;
  return n;
}

/** Keep parts' records for later sessions. Never throws. */
export const keepSolids = (records: [string, SolidRecord][]): Promise<void> => write(records);

/** Keep parts' detailed solids. Never throws. */
export const keepDetails = (records: [string, DetailRecord][]): Promise<void> => write(records.map(([hash, rec]) => [DETAIL + hash, rec]));

async function write(records: [string, SolidRecord | DetailRecord][]): Promise<void> {
  if (!records.length) return;
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction(["solids", "sizes"], "readwrite");
    const now = Date.now();
    for (const [key, rec] of records) {
      t.objectStore("solids").put({ key, rec } satisfies SolidRow);
      t.objectStore("sizes").put({ key, bytes: bytesOf(rec), used: now } satisfies SizeRow);
    }
    await done(t);
    await prune(db);
  } catch {
    // full or unavailable: the parts are built again next time
  }
}

/** Keep answers of manufacturing checks (not failures: those are asked again). Never throws. */
export async function keepProcess(results: ProcessResult[]): Promise<void> {
  const rows = results.filter((r) => r.key && !r.error);
  if (!rows.length) return;
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction("answers", "readwrite");
    const store = t.objectStore("answers");
    const at = Date.now();
    for (const result of rows) store.put({ key: result.key, result, at } satisfies AnswerRow);
    const count = store.count();
    count.onsuccess = () => {
      // down to well under the limit, so it is not done at every write
      let drop = count.result > MAX_ANSWERS ? count.result - Math.floor(MAX_ANSWERS * 0.8) : 0;
      if (!drop) return;
      const cursor = store.index("at").openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c || drop-- <= 0) return;
        c.delete();
        c.continue();
      };
    };
    await done(t);
  } catch {
    // worked out again next time
  }
}

/** Mark parts as just used, so pruning takes the ones not opened for longest. */
async function touch(keys: string[]) {
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction("sizes", "readwrite");
    const s = t.objectStore("sizes");
    const used = Date.now();
    for (const k of keys) {
      const g = s.get(k);
      g.onsuccess = () => {
        if (g.result) s.put({ ...(g.result as SizeRow), used });
      };
    }
    await done(t);
  } catch {
    // only the order of pruning is lost
  }
}

async function prune(db: IDBDatabase) {
  const t = db.transaction(["solids", "sizes"], "readwrite");
  const all = t.objectStore("sizes").getAll();
  all.onsuccess = () => {
    const rows = (all.result as SizeRow[]).sort((a, b) => a.used - b.used);
    let total = rows.reduce((n, r) => n + r.bytes, 0);
    for (const r of rows) {
      if (total <= LIMIT_BYTES) break;
      t.objectStore("solids").delete(r.key);
      t.objectStore("sizes").delete(r.key);
      total -= r.bytes;
    }
  };
  await done(t);
}

/** Forget everything kept (clearing the app's data, or a test). */
export async function clearKeptSolids() {
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction(["solids", "sizes", "answers"], "readwrite");
    for (const name of ["solids", "sizes", "answers"]) t.objectStore(name).clear();
    await done(t);
  } catch {
    // nothing kept
  }
}
