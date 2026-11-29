// The live previews' meshes (app/previewPack.ts), kept in this browser by what they show: a project ("p:" and its id)
// or a starting point ("t:", its id and the build of Kerf that made it, as a template's look can change with Kerf).
// They live in a database of their own, apart from the projects: it can be cleared at any time and the cards fall back
// to their pictures until they are made again. The oldest go once the total passes LIMIT_BYTES.

const DB_NAME = "kerf-previews";
const DB_VERSION = 1;
const LIMIT_BYTES = 120 * 1024 * 1024;

interface Row {
  key: string;
  buf: ArrayBuffer;
}

/** small rows beside the meshes, so pruning reads sizes without reading meshes */
interface Meta {
  key: string;
  bytes: number;
  used: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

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
      if (!db.objectStoreNames.contains("packs")) db.createObjectStore("packs", { keyPath: "key" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = Promise.resolve(null);
      };
      resolve(db);
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error("Storage error"));
    t.onabort = () => reject(t.error ?? new Error("Storage was aborted"));
  });
}

const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

const changeListeners = new Set<(key: string) => void>();
/** Hear of a preview kept or forgotten (a card showing it draws it again); returns how to stop. */
export function onPackChange(fn: (key: string) => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}
function changed(key: string) {
  for (const f of changeListeners) {
    try {
      f(key);
    } catch {
      /* one listener's trouble is not the store's */
    }
  }
}

/** The key of a project's preview. */
export const projectKey = (id: string) => `p:${id}`;
/** The key of a starting point's preview, made by this build of Kerf. */
export const templateKey = (id: string) => `t:${id}:${BUILD}`;

/** A kept preview, or null. Never throws. */
export async function getPack(key: string): Promise<ArrayBuffer | null> {
  try {
    const db = await open();
    if (!db) return null;
    const t = db.transaction("packs", "readonly");
    const r = t.objectStore("packs").get(key);
    let buf: ArrayBuffer | null = null;
    r.onsuccess = () => (buf = (r.result as Row | undefined)?.buf ?? null);
    await done(t);
    return buf;
  } catch {
    return null;
  }
}

/** Keep a preview, and let the oldest go when they take too much room. Never throws. */
export async function putPack(key: string, buf: ArrayBuffer): Promise<void> {
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction(["packs", "meta"], "readwrite");
    t.objectStore("packs").put({ key, buf } satisfies Row);
    t.objectStore("meta").put({ key, bytes: buf.byteLength, used: Date.now() } satisfies Meta);
    await done(t);
    changed(key);
    void prune(db);
  } catch {
    /* a preview not kept is made again */
  }
}

/** Forget a project's preview (the project was deleted). */
export async function dropPack(key: string): Promise<void> {
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction(["packs", "meta"], "readwrite");
    t.objectStore("packs").delete(key);
    t.objectStore("meta").delete(key);
    await done(t);
    changed(key);
  } catch {
    /* nothing to do */
  }
}

async function prune(db: IDBDatabase) {
  const t = db.transaction(["packs", "meta"], "readwrite");
  const packs = t.objectStore("packs");
  const meta = t.objectStore("meta");
  const rows: Meta[] = [];
  const cur = meta.openCursor();
  cur.onsuccess = () => {
    const c = cur.result;
    if (!c) {
      let total = rows.reduce((n, r) => n + r.bytes, 0);
      // previews made by older builds of Kerf go first, then the least lately made
      const stale = (k: string) => k.startsWith("t:") && !k.endsWith(`:${BUILD}`);
      rows.sort((a, b) => Number(stale(b.key)) - Number(stale(a.key)) || a.used - b.used);
      for (const r of rows) {
        if (total <= LIMIT_BYTES && !stale(r.key)) break;
        packs.delete(r.key);
        meta.delete(r.key);
        total -= r.bytes;
      }
      return;
    }
    rows.push(c.value as Meta);
    c.continue();
  };
  await done(t).catch(() => {});
}

/** Forget every preview (clearing the app's data). */
export async function clearPacks(): Promise<void> {
  try {
    const db = await open();
    if (!db) return;
    const t = db.transaction(["packs", "meta"], "readwrite");
    t.objectStore("packs").clear();
    t.objectStore("meta").clear();
    await done(t);
  } catch {
    /* nothing to do */
  }
}
