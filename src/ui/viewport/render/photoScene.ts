// The photoreal view's scene as the path tracer takes it, made a slice of a few milliseconds at a time while the page
// goes on (keys, the pointer and frames run between the slices). Its meshes are merged into one geometry with their
// attributes written straight into the tracer's textures, in the layout three-gpu-pathtracer's own packers give them
// (tests/photoScene.test.ts holds the two side by side), and the scene's BVH, put together from a BVH per shape
// (flatBvh.ts), is packed the same way; then the textures go to the graphics card one at a time. The library does all
// of this in two runs (PathTracingSceneGenerator.generate, then WebGLPathTracer._updateFromResults), each of which held
// the page for over a second on the robot dog while the view rested, as photoreal is made ready ahead of time then.

import * as THREE from "three";
import type { MeshBVH } from "three-mesh-bvh";
import { convertToStaticGeometry } from "three-gpu-pathtracer/src/core/utils/convertToStaticGeometry.js";
import { setCommonAttributes } from "three-gpu-pathtracer/src/core/utils/GeometryPreparationUtils.js";
import { noteWork } from "../../../app/stalls";

/** The slices stopped: what they were making is no longer wanted. */
export class SlicesStopped extends Error {
  constructor() {
    super("stopped");
  }
}

/** How soon a slice runs: "background" after anything more pressing (keys, the pointer, frames), "user-visible" sooner. */
export type SlicePriority = "background" | "user-visible";

type PostTask = (cb: () => void, o: { priority: SlicePriority }) => Promise<void>;

/** The next task of the page's own: where the browser has it, one run after anything more pressing. */
function nextTask(priority: SlicePriority): Promise<void> {
  const s = (globalThis as { scheduler?: { postTask?: PostTask } }).scheduler;
  if (s?.postTask) return s.postTask.call(s, () => {}, { priority });
  return new Promise((ok) => setTimeout(ok, 0));
}

/** how often a slicer that holds looks whether it may go on, ms */
const HOLD_MS = 100;

/**
 * Work cut into slices of `budget` ms, each in a task of its own. Between slices: `stop` ends it (SlicesStopped), and
 * while `hold` the next slice waits.
 */
export class Slicer {
  private from = performance.now();
  /** the longest slice so far (ms), for diagnostics */
  longest = 0;
  slices = 1;
  /** what the work is at, for diagnostics: each slice of over twice the budget is noted with it (`long`, up to 40) */
  at = "";
  long: [string, number][] = [];

  constructor(
    public budget: number,
    private stop: () => boolean = () => false,
    public priority: SlicePriority = "background",
    private hold: () => boolean = () => false,
  ) {}

  /** this slice's time is up */
  get due(): boolean {
    return performance.now() - this.from >= this.budget;
  }

  /** On in a new slice. */
  async next(): Promise<void> {
    this.note();
    await nextTask(this.priority);
    while (!this.stop() && this.hold()) await new Promise((ok) => setTimeout(ok, HOLD_MS));
    if (this.stop()) throw new SlicesStopped();
    this.from = performance.now();
    this.slices++;
  }

  /** On in a new slice if this one's time is up. */
  async check(): Promise<void> {
    if (this.due) await this.next();
  }

  /** Wait for work done elsewhere (the workers): this slice ends, and the next starts once it is done. */
  async wait<T>(p: Promise<T>): Promise<T> {
    this.note();
    const r = await p;
    if (this.stop()) throw new SlicesStopped();
    this.from = performance.now();
    this.slices++;
    return r;
  }

  /** The time since the slices began is over: the last slice counted in. */
  end() {
    this.note();
  }

  private note() {
    const now = performance.now();
    const ms = now - this.from;
    noteWork(`photoreal: its scene made a slice at a time (${this.at || "start"})`, this.from, now);
    this.longest = Math.max(this.longest, ms);
    if (ms > 2 * this.budget && this.long.length < 40) this.long.push([this.at, Math.round(ms * 10) / 10]);
  }
}

/** Work written as a generator that yields now and then: run to its end at once. */
export function drain<T>(g: Generator<void, T, void>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** The same, a slice at a time: on in a new slice wherever it yields with the slice's time up. */
export async function sliced<T>(g: Generator<void, T, void>, s: Slicer): Promise<T> {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
    await s.check();
  }
}

/** The attributes the tracer reads, as the library bakes them (its uv2 left out: nothing reads it). */
const BAKED = ["position", "normal", "tangent", "color", "uv"];
/** vertices between looks at the time, in a large mesh */
const RUN = 8192;

export interface MergedScene {
  /** the scene's meshes, in the library's order (by uuid): the BVH's copies (photoreal.ts) are matched to it */
  meshes: THREE.Mesh[];
  /**
   * the meshes' materials, each once, in the order they first come (the library's list has one for each mesh, and
   * the tracer writes, hashes and looks through every one of them at each update of its materials)
   */
  materials: THREE.Material[];
  /** world positions and the index, with a group for each mesh: what the BVH is built over */
  geometry: THREE.BufferGeometry;
  /** the side of the square textures that hold a value for each vertex */
  dim: number;
  /** the positions as the BVH's position texture holds them: x, y, z, 1 a vertex */
  positions: Float32Array<ArrayBuffer>;
  /** normal, tangent, uv and colour: a layer each of the tracer's attribute array texture, 4 floats a vertex */
  layers: Float32Array<ArrayBuffer>;
  /** each vertex's material (its place in `materials`), as its texture holds it */
  materialIndex: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
}

function plain(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined, size: number): a is THREE.BufferAttribute {
  return !!a && !(a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute && a.array instanceof Float32Array && a.itemSize === size && !a.normalized;
}

/** A mesh whose attributes can be written as they are: the photoreal view's own shapes (boxProjected, threadProjected). */
function plainMesh(m: THREE.Mesh): boolean {
  const g = m.geometry;
  const a = g.attributes;
  if ((m as THREE.SkinnedMesh).isSkinnedMesh || m.morphTargetInfluences?.length) return false;
  if (g.index && !(g.index.array instanceof Uint32Array || g.index.array instanceof Uint16Array)) return false;
  return plain(a.position, 3) && plain(a.normal, 3) && plain(a.tangent, 4) && plain(a.uv, 2) && plain(a.color, 4);
}

/**
 * The scene's visible meshes merged, a slice at a time; null when they can't be (a mesh with more than one material,
 * a mesh that isn't whole triangles, or none at all), for the library to merge as it does.
 * `row(mesh, k)`: the w of the colour of the k-th mesh's vertices (photoreal.ts: the row of its part's marks).
 */
export async function mergeScene(scene: THREE.Object3D, s: Slicer, row: (m: THREE.Mesh, k: number) => number): Promise<MergedScene | null> {
  const meshes: THREE.Mesh[] = [];
  scene.traverseVisible((o) => {
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  // the library's own order
  meshes.sort((a, b) => (a.uuid > b.uuid ? 1 : a.uuid < b.uuid ? -1 : 0));
  if (!meshes.length) return null;
  const materials: THREE.Material[] = [];
  const number = new Map<THREE.Material, number>();
  // each mesh's material's number
  const of = new Uint32Array(meshes.length);
  let verts = 0;
  let count = 0;
  for (let k = 0; k < meshes.length; k++) {
    const m = meshes[k];
    if (Array.isArray(m.material) || !m.geometry.getAttribute("position")) return null;
    const v = m.geometry.getAttribute("position").count;
    const c = m.geometry.index ? m.geometry.index.count : v;
    if (c % 3) return null;
    let i = number.get(m.material);
    if (i === undefined) {
      i = materials.length;
      number.set(m.material, i);
      materials.push(m.material);
    }
    of[k] = i;
    verts += v;
    count += c;
  }

  const dim = Math.ceil(Math.sqrt(verts)) || 1;
  const texels = dim * dim;
  const position = new Float32Array(verts * 3);
  const index = new Uint32Array(count);
  const positions = new Float32Array(texels * 4);
  const layers = new Float32Array(texels * 16);
  const materialIndex = materials.length <= 255 ? new Uint8Array(texels) : new Uint16Array(texels);
  const N = 0;
  const T = texels * 4;
  const U = texels * 8;
  const C = texels * 12;
  const geometry = new THREE.BufferGeometry();

  const nm = new THREE.Matrix3();
  let base = 0;
  let at = 0;
  for (let k = 0; k < meshes.length; k++) {
    await s.check();
    const mesh = meshes[k];
    const w = row(mesh, k);
    const mat = of[k];
    // a mirrored copy is turned inside out, as the library does: the index's corners swapped, or without an index
    // the corners' own values
    const flip = mesh.matrixWorld.determinant() < 0;
    let g = mesh.geometry;
    if (!plainMesh(mesh)) {
      // anything else baked by the library itself, then copied in
      g = convertToStaticGeometry(mesh, { applyWorldTransforms: true, attributes: BAKED });
      setCommonAttributes(g, BAKED);
    }
    const baked = g !== mesh.geometry;
    const pa = g.getAttribute("position").array as Float32Array;
    const na = g.getAttribute("normal").array as Float32Array;
    const ta = g.getAttribute("tangent").array as Float32Array;
    const ua = g.getAttribute("uv").array as Float32Array;
    const col = g.getAttribute("color");
    const ca = col.array as Float32Array;
    const cs = col.itemSize;
    const v = pa.length / 3;
    const e = mesh.matrixWorld.elements;
    nm.getNormalMatrix(mesh.matrixWorld);
    const n = nm.elements;
    const src = g.index ? g.index.array : null;
    // a mirrored copy without an index has each triangle's first and last corners swapped in its attributes
    const swapCorners = flip && !baked && !src;
    for (let from = 0; from < v; from += RUN) {
      const to = Math.min(v, from + RUN);
      for (let i = from; i < to; i++) {
        const j = swapCorners ? i - (i % 3) + (2 - (i % 3)) : i;
        const o = base + i;
        let x = pa[j * 3];
        let y = pa[j * 3 + 1];
        let z = pa[j * 3 + 2];
        if (!baked) {
          // as three.js's Vector3.applyMatrix4
          const q = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
          const px = (e[0] * x + e[4] * y + e[8] * z + e[12]) * q;
          const py = (e[1] * x + e[5] * y + e[9] * z + e[13]) * q;
          const pz = (e[2] * x + e[6] * y + e[10] * z + e[14]) * q;
          x = px;
          y = py;
          z = pz;
        }
        position[o * 3] = x;
        position[o * 3 + 1] = y;
        position[o * 3 + 2] = z;
        positions[o * 4] = position[o * 3];
        positions[o * 4 + 1] = position[o * 3 + 1];
        positions[o * 4 + 2] = position[o * 3 + 2];
        positions[o * 4 + 3] = 1;
        x = na[j * 3];
        y = na[j * 3 + 1];
        z = na[j * 3 + 2];
        if (!baked) {
          // Vector3.applyNormalMatrix: the normal matrix, then normalized
          const nx = n[0] * x + n[3] * y + n[6] * z;
          const ny = n[1] * x + n[4] * y + n[7] * z;
          const nz = n[2] * x + n[5] * y + n[8] * z;
          const l = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
          x = nx * l;
          y = ny * l;
          z = nz * l;
        }
        layers[N + o * 4] = x;
        layers[N + o * 4 + 1] = y;
        layers[N + o * 4 + 2] = z;
        layers[N + o * 4 + 3] = 1;
        x = ta[j * 4];
        y = ta[j * 4 + 1];
        z = ta[j * 4 + 2];
        if (!baked) {
          // Vector3.transformDirection: the turn alone, then normalized
          const tx = e[0] * x + e[4] * y + e[8] * z;
          const ty = e[1] * x + e[5] * y + e[9] * z;
          const tz = e[2] * x + e[6] * y + e[10] * z;
          const l = 1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1);
          x = tx * l;
          y = ty * l;
          z = tz * l;
        }
        layers[T + o * 4] = x;
        layers[T + o * 4 + 1] = y;
        layers[T + o * 4 + 2] = z;
        layers[T + o * 4 + 3] = ta[j * 4 + 3];
        layers[U + o * 4] = ua[j * 2];
        layers[U + o * 4 + 1] = ua[j * 2 + 1];
        layers[C + o * 4] = ca[j * cs];
        layers[C + o * 4 + 1] = ca[j * cs + 1];
        layers[C + o * 4 + 2] = ca[j * cs + 2];
        // (the row goes in with the index below: as the library's, a vertex no triangle uses keeps its own)
        layers[C + o * 4 + 3] = cs === 4 ? ca[j * 4 + 3] : 1;
      }
      if (to < v) await s.check();
    }
    // the index, moved to the mesh's place (a mirrored copy's corners swapped, unless baked: baking swapped them), and
    // the material and row of each vertex it uses (the library's leaves a vertex no triangle uses at 0, and its colour)
    const c = src ? src.length : v;
    const swap = flip && !baked && !!src;
    for (let from = 0; from < c; from += RUN * 3) {
      const to = Math.min(c, from + RUN * 3);
      for (let t = from; t < to; t += 3) {
        const a = base + (src ? src[t] : t);
        const b = base + (src ? src[t + 1] : t + 1);
        const d = base + (src ? src[t + 2] : t + 2);
        index[at + t] = swap ? d : a;
        index[at + t + 1] = b;
        index[at + t + 2] = swap ? a : d;
        materialIndex[a] = mat;
        materialIndex[b] = mat;
        materialIndex[d] = mat;
        layers[C + a * 4 + 3] = w;
        layers[C + b * 4 + 3] = w;
        layers[C + d * 4 + 3] = w;
      }
      if (to < c) await s.check();
    }
    geometry.addGroup(at, c, k);
    at += c;
    base += v;
  }
  geometry.setAttribute("position", new THREE.BufferAttribute(position, 3, false));
  geometry.setIndex(new THREE.BufferAttribute(index, 1, false));
  return { meshes, materials, geometry, dim, positions, layers, materialIndex };
}

/** What the tracer's material holds the scene in: its uniforms' values (three-gpu-pathtracer's own classes). */
export interface SceneUniforms {
  bvh: { index: THREE.DataTexture; position: THREE.DataTexture; bvhBounds: THREE.DataTexture; bvhContents: THREE.DataTexture };
  attributesArray: THREE.DataArrayTexture;
  materialIndexAttribute: THREE.DataTexture;
}

/** A texture's image, format and type set as three-mesh-bvh's packers set them. */
function setTexture(t: THREE.DataTexture, data: THREE.TypedArray, dim: number, format: THREE.AnyPixelFormat, type: THREE.TextureDataType, internal: string) {
  t.image.data = data as never;
  t.image.width = dim;
  t.image.height = dim;
  t.format = format as THREE.PixelFormat;
  t.type = type;
  t.internalFormat = internal as THREE.PixelFormatGPU;
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  t.dispose();
}

const NODE = 32;

/**
 * The merged scene and its BVH into the tracer's textures, a slice at a time, as the library's
 * MeshBVHUniformStruct.updateFrom, AttributesTextureArray.updateFrom and the material index's updateFrom leave them.
 */
export async function packScene(u: SceneUniforms, scene: MergedScene, bvh: MeshBVH, s: Slicer) {
  const b = bvh as unknown as { _roots: ArrayBuffer[]; _indirectBuffer: Uint32Array | Uint16Array | null };
  if (b._roots.length !== 1) throw new Error("photoScene: a BVH of more than one root");
  const root = b._roots[0];
  const u16 = new Uint16Array(root);
  const u32 = new Uint32Array(root);
  const f32 = new Float32Array(root);
  const nodes = root.byteLength / NODE;
  // both boxes take two texels a node, so the texture is twice as many rows tall, and square
  const bd = 2 * Math.ceil(Math.sqrt(nodes / 2));
  const bounds = new Float32Array(4 * bd * bd);
  const cd = Math.ceil(Math.sqrt(nodes));
  const contents = new Uint32Array(2 * cd * cd);
  for (let from = 0; from < nodes; from += RUN * 4) {
    const to = Math.min(nodes, from + RUN * 4);
    for (let i = from; i < to; i++) {
      const n32 = i * 8;
      const n16 = n32 * 2;
      for (let k = 0; k < 3; k++) {
        bounds[8 * i + k] = f32[n32 + k];
        bounds[8 * i + 4 + k] = f32[n32 + 3 + k];
      }
      if (u16[n16 + 15] === 0xffff) {
        contents[i * 2] = 0xffff0000 | u16[n16 + 14];
        contents[i * 2 + 1] = u32[n32 + 6];
      } else {
        contents[i * 2] = u32[n32 + 7];
        contents[i * 2 + 1] = (4 * u32[n32 + 6]) / NODE;
      }
    }
    await s.check();
  }
  // the triangles' corners, in the BVH's own order
  const ind = b._indirectBuffer;
  const ix = scene.geometry.index!.array as Uint32Array;
  const tris = ind ? ind.length : ix.length / 3;
  const id = Math.ceil(Math.sqrt(tris)) || 1;
  const corners = new Uint32Array(4 * id * id);
  for (let from = 0; from < tris; from += RUN * 4) {
    const to = Math.min(tris, from + RUN * 4);
    for (let t = from; t < to; t++) {
      const v = 3 * (ind ? ind[t] : t);
      corners[4 * t] = ix[v];
      corners[4 * t + 1] = ix[v + 1];
      corners[4 * t + 2] = ix[v + 2];
      corners[4 * t + 3] = 1;
    }
    await s.check();
  }
  setTexture(u.bvh.bvhBounds, bounds, bd, THREE.RGBAFormat, THREE.FloatType, "RGBA32F");
  setTexture(u.bvh.bvhContents, contents, cd, THREE.RGIntegerFormat, THREE.UnsignedIntType, "RG32UI");
  setTexture(u.bvh.position, scene.positions, scene.dim, THREE.RGBAFormat, THREE.FloatType, "RGBA32F");
  setTexture(u.bvh.index, corners, id, THREE.RGBAIntegerFormat, THREE.UnsignedIntType, "RGBA32UI");
  const eight = scene.materialIndex instanceof Uint8Array;
  setTexture(u.materialIndexAttribute, scene.materialIndex, scene.dim, THREE.RedIntegerFormat, eight ? THREE.UnsignedByteType : THREE.UnsignedShortType, eight ? "R8UI" : "R16UI");
  const arr = u.attributesArray;
  const image = arr.image as unknown as { width: number; height: number; depth: number; data: Float32Array };
  image.width = scene.dim;
  image.height = scene.dim;
  image.depth = 4;
  image.data = scene.layers;
  arr.dispose();
  arr.needsUpdate = true;
}

/** The scene's textures handed to the graphics card, one (or one layer) a slice, rather than all at the first sample. */
export async function uploadScene(renderer: THREE.WebGLRenderer, u: SceneUniforms, s: Slicer) {
  for (const t of [u.bvh.bvhBounds, u.bvh.bvhContents, u.bvh.position, u.bvh.index, u.materialIndexAttribute]) {
    await s.next();
    renderer.initTexture(t);
  }
  const arr = u.attributesArray;
  const depth = (arr.image as unknown as { depth: number }).depth;
  for (let layer = 0; layer < depth; layer++) {
    await s.next();
    arr.layerUpdates.clear();
    arr.addLayerUpdate(layer);
    // (the first makes room for all the layers and fills its own; three.js clears the list as it uploads)
    arr.needsUpdate = true;
    renderer.initTexture(arr);
  }
}
