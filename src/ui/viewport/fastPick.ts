// Picking parts under the pointer without testing every triangle: a part mesh the pointer's ray reaches gets a
// bounding volume hierarchy (three-mesh-bvh, already bundled for photoreal) the first time, so hover and clicks test
// a few dozen triangles rather than all of a detailed part's. Copies of a part share one geometry, so one tree.
// While the view rests, the trees still missing are built on a worker (treesAhead): a hover never waits on one.

import * as THREE from "three";

type Bvh = typeof import("three-mesh-bvh");
type WithTree = THREE.BufferGeometry & { boundsTree?: unknown };

let lib: Bvh | null = null;
let loading = false;

/** Meshes smaller than this many triangles are tested directly: as quick as a tree, and nothing to build. */
const MIN_TRIANGLES = 1500;

const sphere = new THREE.Sphere();

function load() {
  if (lib || loading) return;
  loading = true;
  import("three-mesh-bvh")
    .then((m) => (lib = m))
    .catch(() => undefined);
}

/**
 * The meshes whose bounds `ray` crosses (anything else in `objects` is kept: it is tested its own way). A mesh with a
 * tree is tested by it alone, its matrix turned round and the tree's top box tried, however far it is from the ray:
 * every one of the robot dog's 560 parts, and of its cables, at each move of the pointer over it.
 */
export function onRay<T extends THREE.Object3D>(ray: THREE.Ray, objects: Iterable<T>, out: T[] = []): T[] {
  for (const o of objects) {
    const g = (o as unknown as THREE.Mesh).isMesh ? (o as unknown as THREE.Mesh).geometry : null;
    if (!g) {
      out.push(o);
      continue;
    }
    if (!g.boundingSphere) g.computeBoundingSphere();
    sphere.copy(g.boundingSphere!).applyMatrix4(o.matrixWorld);
    if (ray.intersectsSphere(sphere)) out.push(o);
  }
  return out;
}

/**
 * Before a raycast against part meshes: give each one the ray reaches a tree if it has none. Until the library has
 * loaded (on first use), picks go the plain way. `min`: the fewest triangles a mesh gets a tree for.
 */
export function prepareRay(ray: THREE.Ray, meshes: Iterable<THREE.Mesh>, min = MIN_TRIANGLES) {
  if (!lib) return load();
  for (const m of meshes) {
    const g = m.geometry as WithTree;
    if (!g.boundsTree) {
      const index = g.index;
      if (!index || index.count < min * 3) continue;
      if (!g.boundingSphere) g.computeBoundingSphere();
      sphere.copy(g.boundingSphere!).applyMatrix4(m.matrixWorld);
      if (!ray.intersectsSphere(sphere)) continue;
      // indirect: the tree keeps its own triangle order and leaves the index (which face groups point into) as it is
      // (an option the library's typings leave out)
      g.boundsTree = new lib.MeshBVH(g, { indirect: true } as ConstructorParameters<Bvh["MeshBVH"]>[1]);
    }
    // falls back to three's own raycast for a geometry without a tree (one swapped in since)
    if (m.raycast !== lib.acceleratedRaycast) m.raycast = lib.acceleratedRaycast;
  }
}

/**
 * A geometry's tree is no longer true to it (its points were moved): the next pick, or the next rest, builds another.
 */
export function treeStale(g: THREE.BufferGeometry) {
  (g as WithTree).boundsTree = undefined;
}

/** What the worker sends back (bvh.worker.ts). */
interface Reply {
  id: number;
  error: string | null;
  serialized: { roots: ArrayBuffer[]; index: Uint32Array | Uint16Array | null; indirectBuffer?: Uint32Array | Uint16Array | null } | null;
}

/** the geometries waiting for a tree from the worker, with the version of their points when they were sent */
const queue: THREE.BufferGeometry[] = [];
const queued = new WeakSet<THREE.BufferGeometry>();
let worker: Worker | null = null;
let failed = false;
let inFlight: { id: number; g: THREE.BufferGeometry; version: number } | null = null;
let nextId = 1;
/** whether the view still rests: the next mesh is sent only while it does (copying its points takes a moment) */
let resting: () => boolean = () => true;

/**
 * While the view rests: the trees `meshes` will want, built on a worker one at a time, the biggest first. Building
 * one where a hover first reaches the mesh took up to 15 ms of the hover on the robot dog (dan's PC); its points are
 * copied to the worker instead, a few milliseconds for the largest. What waited from an earlier call is forgotten
 * (the design may have changed since). `min` as for prepareRay; `rests`: whether the view still rests (the meshes
 * left wait for its next rest).
 */
export function treesAhead(meshes: Iterable<THREE.Mesh>, min = MIN_TRIANGLES, rests?: () => boolean) {
  if (failed || typeof Worker === "undefined") return;
  if (rests) resting = rests;
  if (!lib) return load();
  for (const g of queue) queued.delete(g);
  queue.length = 0;
  let added = false;
  for (const m of meshes) {
    const g = m.geometry as WithTree;
    if (g.boundsTree || queued.has(g)) continue;
    const index = g.index;
    if (!index || index.count < min * 3 || !g.getAttribute("position")) continue;
    queued.add(g);
    queue.push(g);
    added = true;
  }
  if (added) queue.sort((a, b) => b.index!.count - a.index!.count);
  pump();
}

function pump() {
  if (inFlight || failed || !resting()) return;
  while (queue.length) {
    const g = queue.shift()!;
    queued.delete(g);
    const pos = g.getAttribute("position") as THREE.BufferAttribute | undefined;
    if ((g as WithTree).boundsTree || !g.index || !pos || pos.itemSize !== 3 || !(pos.array instanceof Float32Array)) continue;
    const w = (worker ??= spawn());
    if (!w) return;
    const id = nextId++;
    inFlight = { id, g, version: pos.version };
    // copies: the view keeps drawing and picking with its own
    const position = new Float32Array(pos.array);
    const index = g.index.array instanceof Uint32Array ? new Uint32Array(g.index.array) : new Uint16Array(g.index.array as Uint16Array);
    const groups = g.groups.map((x) => ({ start: x.start, count: x.count, materialIndex: x.materialIndex }));
    w.postMessage({ id, index, position, options: { indirect: true, groups } }, [position.buffer, index.buffer]);
    return;
  }
}

function spawn(): Worker | null {
  try {
    const w = new Worker(new URL("./render/bvh.worker.ts", import.meta.url), { type: "module", name: "kerf-pick-trees" });
    w.onmessage = ({ data }: MessageEvent<Reply>) => {
      // progress reports carry no tree
      if (!data.serialized && !data.error) return;
      const job = inFlight;
      if (!job || job.id !== data.id) return;
      inFlight = null;
      const g = job.g as WithTree;
      const pos = g.getAttribute("position") as THREE.BufferAttribute | undefined;
      // (unless the points moved meanwhile, or a pick built one first)
      if (lib && data.serialized && !g.boundsTree && pos && pos.version === job.version) {
        g.boundsTree = lib.MeshBVH.deserialize(data.serialized as Parameters<Bvh["MeshBVH"]["deserialize"]>[0], g, { setIndex: false });
      }
      pump();
    };
    w.onerror = () => {
      failed = true;
      inFlight = null;
      queue.length = 0;
      w.terminate();
      worker = null;
    };
    return w;
  } catch {
    failed = true;
    return null;
  }
}
