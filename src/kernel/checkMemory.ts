// What the checks have worked out exactly about pairs of solids, kept between sessions.
//
// Whether two solids overlap and how far apart they are depend only on the two shapes and on how one sits as the
// other sees it, and whether a tool's path runs into a part only on the two and where they are. The kernel keeps those
// answers while it runs (core.ts: `posed`, `gaps`, `sweeps`), so an edit asks again only about what it changed. A
// design opened again asked about everything: the bicycle's bars in its levers and its tyres on its rims are free-form
// shapes that touch, each pair an exact cut of a second or two, fifteen seconds in all before the first report, every
// time the app was started.
//
// The answers the exact kernel gave are written here, to a database of their own ("kerf-checks"), and read back while
// the kernel starts. Only those: what the geometry core proves takes it a few milliseconds again, and keeping it would
// only make the database slower to read. Like the kept meshes (persist/geometryCache.ts) it can be cleared at any time
// with nothing lost but time, and answers another build of Kerf gave are never used: its kernel may build a part
// differently under the same hash.
//
// It runs in the kernel's worker. Where there is no database (Node, some private windows) it does nothing.

/** One answer the exact kernel gave: which kind, its key in the kernel's memory of that kind, and the answer. */
export interface Learnt {
  /** o: how much two solids overlap where that does not count; g: the smallest distance between two; s: whether a sweep runs into a solid (1) or not (0) */
  kind: "o" | "g" | "s";
  key: string;
  value: number;
}

interface Row {
  /** the kind, a colon, and the answer's key */
  key: string;
  value: number;
  /** when it was written, ms since 1970: the oldest go first */
  at: number;
}

const DB_NAME = "kerf-checks";
const DB_VERSION = 1;
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
/**
 * Answers kept at most. Each was a kernel cut of 10 ms to a few seconds, and a design keeps a few dozen (the bicycle
 * 16). They are read back all at once while the first parts build: 5,000 in about 0.2 s on a slow machine (20,000
 * took 0.7 s, which a small design's first check would wait for).
 */
const MAX_ROWS = 5000;
const KINDS = new Set(["o", "g", "s"]);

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
      if (!db.objectStoreNames.contains("answers")) db.createObjectStore("answers", { keyPath: "key" }).createIndex("at", "at");
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = Promise.resolve(null);
      };
      // answers another build gave are dropped before any is read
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

async function sameBuild(db: IDBDatabase) {
  const t = db.transaction(["meta", "answers"], "readwrite");
  const meta = t.objectStore("meta");
  const was = meta.get("build");
  was.onsuccess = () => {
    if ((was.result as { value?: string } | undefined)?.value === BUILD) return;
    t.objectStore("answers").clear();
    meta.put({ key: "build", value: BUILD });
  };
  await done(t);
}

/** A row as an answer, or null when it is not one this build reads. */
export function answerOf(row: { key?: unknown; value?: unknown }): Learnt | null {
  if (typeof row.key !== "string" || typeof row.value !== "number") return null;
  const kind = row.key.slice(0, 1);
  if (!KINDS.has(kind) || row.key[1] !== ":") return null;
  return { kind: kind as Learnt["kind"], key: row.key.slice(2), value: row.value };
}

/** The row an answer is written as. */
export function rowOf(l: Learnt, at: number): Row {
  return { key: `${l.kind}:${l.key}`, value: l.value, at };
}

/** Every kept answer. Never throws; gives up, with what it has, after `patience` ms. */
export async function keptAnswers(patience = 1500): Promise<Learnt[]> {
  if (typeof indexedDB === "undefined") return [];
  let out: Learnt[] = [];
  const read = (async () => {
    try {
      const db = await open();
      if (!db) return;
      const t = db.transaction("answers", "readonly");
      const all = t.objectStore("answers").getAll();
      all.onsuccess = () => {
        const list: Learnt[] = [];
        for (const row of all.result as Row[]) {
          const l = answerOf(row);
          if (l) list.push(l);
        }
        out = list;
      };
      await done(t);
    } catch {
      // a memory that cannot be read is an empty one
    }
  })();
  await Promise.race([read, new Promise<void>((resolve) => setTimeout(resolve, patience))]);
  return out;
}

const pending = new Map<string, Row>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Keep answers for later sessions: written a moment later, together with any that arrive meanwhile. */
export function keepAnswers(learnt: Learnt[]) {
  if (!learnt.length || typeof indexedDB === "undefined") return;
  const now = Date.now();
  for (const l of learnt) {
    const row = rowOf(l, now);
    pending.set(row.key, row);
  }
  flushTimer ??= setTimeout(() => void flush(), 2000);
}

async function flush() {
  flushTimer = null;
  const rows = [...pending.values()];
  pending.clear();
  if (!rows.length) return;
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction("answers", "readwrite");
    const store = t.objectStore("answers");
    for (const row of rows) store.put(row);
    await done(t);
    await prune(db);
  } catch {
    // full or unavailable: the answers are worked out again next time
  }
}

async function prune(db: IDBDatabase) {
  const t = db.transaction("answers", "readwrite");
  const store = t.objectStore("answers");
  const count = store.count();
  count.onsuccess = () => {
    // down to well under the limit, so it is not done at every write
    let drop = count.result > MAX_ROWS ? count.result - Math.floor(MAX_ROWS * 0.8) : 0;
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
}

/** Forget every kept answer (clearing the app's data, or a test). */
export async function clearKeptAnswers() {
  pending.clear();
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction("answers", "readwrite");
    t.objectStore("answers").clear();
    await done(t);
  } catch {
    // nothing kept to clear
  }
}

/** Write what is waiting now (for tests, and before the worker goes). */
export function flushKeptAnswers(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  return flush();
}
