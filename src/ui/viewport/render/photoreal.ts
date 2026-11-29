// Photoreal view: the same parts, materials and studio lighting, path traced
// on the GPU (three-gpu-pathtracer). Light bounces between parts, metals
// reflect each other, clear plastics refract, and shadows come from the real
// size of every light. It refines sample by sample while the view is still;
// the interactive renderer covers the gaps while things move.
//
// Kerf additions on top of the library:
// - a shadow catcher: the floor shows the viewport backdrop, darkened by the
//   share of light the parts block (alpha carries the shadow), so the
//   photoreal view sits on the same set as the interactive one;
// - surface detail as baked maps on millimetre UVs (detailTextures.ts);
// - the key light as a circular area light the size of the preset's light.
//
// The scene's BVH is built in a worker, so a big model doesn't stall the app.

import * as THREE from "three";
import { MeshBVH, type MeshBVHOptions } from "three-mesh-bvh";
import { PathTracingSceneGenerator, ShapedAreaLight, WebGLPathTracer, type BVHWorker } from "three-gpu-pathtracer";
import { RenderTarget2DArray } from "three-gpu-pathtracer/src/uniforms/RenderTarget2DArray.js";
import { Detail, type Appearance } from "./appearance";
import { flatten, type ShapeTree } from "./flatBvh";
import { detailMaps, releaseDetailMaps, ROUGH_MAP_MEAN } from "./detailTextures";

export interface PhotoPart {
  id: string;
  geoKey: string;
  /** the interactive view's geometry: indexed positions and normals */
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  look: Appearance;
  /** drawn with this material as it is (a decoration's textured or vertex-coloured surfaces) instead of one made from the look */
  material?: THREE.Material;
}

export interface PhotoStage {
  floorZ: number;
  center: THREE.Vector3;
  /** rough size of the model, mm */
  radius: number;
  /** floor colour seen in reflections and bounce light (linear) */
  floor: THREE.Color;
  /** shadow strength on the backdrop, 0..1 */
  shadow: number;
  env: THREE.CubeTexture;
  envIntensity: number;
  /** environment turn about Z, radians */
  envRotation: number;
  key: { dir: THREE.Vector3; color: THREE.Color; intensity: number; /** angular radius, degrees */ size: number };
  /** the camera is under the floor: no floor */
  below: boolean;
}

export interface PhotoQuality {
  maxSamples: number;
  /** path traced resolution relative to the canvas */
  scale: number;
  bounces: number;
}

const SHADOW_CATCHER = /* glsl */ `
if ( material.matte && state.firstRay ) {
  // Kerf shadow catcher: the backdrop shows through, and alpha is how much of
  // the light reaching this point the parts block. Like the interactive view,
  // the key light casts the shadow and the surroundings add a contact shadow.
  vec3 kN = dot( surfaceHit.faceNormal, ray.direction ) < 0.0 ? surfaceHit.faceNormal : - surfaceHit.faceNormal;
  vec3 kP = stepRayOrigin( ray.origin, ray.direction, kN, surfaceHit.dist );
  float kKeyLit = 0.0;
  float kKeyAll = 0.0;
  float kEnvLit = 0.0;
  float kEnvAll = 0.0;
  for ( int k = 0; k < KERF_SHADOW_RAYS; k ++ ) {
    sobolBounceIndex ++;
    bool kKey = lights.count != 0u && k % 2 == 0;
    vec3 kDir;
    float kW;
    float kDist = INFINITY;
    if ( kKey ) {
      LightRecord kRec = randomLightSample( lights.tex, iesProfiles, lights.count, kP, rand3( 6 ) );
      kDir = kRec.direction;
      kDist = kRec.dist;
      kW = 1.0;
    } else {
      if ( envMapInfo.totalSum == 0.0 || environmentIntensity == 0.0 ) continue;
      vec3 kCol;
      float kPdf = sampleEquirectProbability( rand2( 7 ), kCol, kDir );
      kDir = invEnvRotation3x3 * kDir;
      kW = kPdf > 0.0 ? dot( kCol, vec3( 0.2126, 0.7152, 0.0722 ) ) * max( dot( kDir, kN ), 0.0 ) / kPdf : 0.0;
    }
    if ( dot( kDir, kN ) <= 0.0 || ! ( kW > 0.0 ) ) continue;
    Ray kRay;
    kRay.origin = kP;
    kRay.direction = kDir;
    vec3 kAtt;
    float kVis = attenuateHit( state, kRay, kDist, kAtt ) ? 0.0 : dot( kAtt, vec3( 0.2126, 0.7152, 0.0722 ) );
    if ( kKey ) {
      kKeyLit += kVis;
      kKeyAll += 1.0;
    } else {
      kEnvLit += kW * kVis;
      kEnvAll += kW;
    }
  }
  float kKeyOcc = kKeyAll > 0.0 ? 1.0 - kKeyLit / kKeyAll : 0.0;
  float kEnvOcc = kEnvAll > 0.0 ? 1.0 - kEnvLit / kEnvAll : 0.0;
  float kShadow = clamp( 1.0 - ( 1.0 - kKeyOcc ) * ( 1.0 - 0.6 * kEnvOcc ), 0.0, 1.0 );
  kShadow = kShadow < 1e-3 ? 0.0 : kShadow;
  gl_FragColor = vec4( 0.0, 0.0, 0.0, kShadow * kerfShadow );
  break;
}`;

const KERF_BAD = /* glsl */ `
bool kerfBad( vec4 c ) {
  uvec4 e = floatBitsToUint( c ) & 0x7f800000u;
  return any( equal( e, uvec4( 0x7f800000u ) ) );
}`;

/** The faces of a mesh drawn as a thread on the cylinder that stands in for it (src/kernel/threadMarks.ts), by their first index. */
function threadFaces(src: THREE.BufferGeometry): Set<number> | null {
  const thr = src.getAttribute("aThread") as THREE.BufferAttribute | undefined;
  if (!thr) return null;
  const index = src.getIndex();
  const count = index ? index.count : thr.count;
  const out = new Set<number>();
  for (let f = 0; f < count; f += 3) {
    const i0 = index ? index.getX(f) : f;
    const code = readCode(thr.getX(i0));
    if (!code) continue;
    // between the thread's ends: a plain shank on the same axis stays plain
    let y = 0;
    for (let j = 0; j < 3; j++) y += thr.getY(index ? index.getX(f + j) : f + j) / 3;
    if (y >= -0.02 && y <= code.turns + 0.02) out.add(f);
  }
  return out.size ? out : null;
}

/** A thread's code (threadMarks.ts threadCode) read back: hand, starts and turns; null off a thread. */
function readCode(x: number): { hand: number; starts: number; turns: number } | null {
  const ax = Math.abs(x);
  if (ax < 0.5) return null;
  const form = Math.floor(ax / 65536);
  const starts = Math.floor((ax - form * 65536) / 4096);
  return { hand: Math.sign(x), starts: Math.max(1, starts), turns: ax - form * 65536 - starts * 4096 };
}

/**
 * Copy a mesh into one the path tracer can texture: unindexed, with UVs in
 * tile units projected onto each triangle's dominant plane (top faces run
 * diagonally, like a printer's top skin), and tangents to match. The faces
 * that draw a thread are left out (they go in threadProjected's copy); null
 * when nothing is left.
 */
export function boxProjected(src: THREE.BufferGeometry, tile: number): THREE.BufferGeometry | null {
  const pos = src.getAttribute("position") as THREE.BufferAttribute;
  const nor = src.getAttribute("normal") as THREE.BufferAttribute;
  const index = src.getIndex();
  const all = index ? index.count : pos.count;
  const skip = threadFaces(src);
  const faces: number[] | null = skip ? [] : null;
  if (faces) for (let f = 0; f < all; f += 3) if (!skip!.has(f)) faces.push(f);
  const count = faces ? faces.length * 3 : all;
  if (!count) return null;
  const P = new Float32Array(count * 3);
  const Nn = new Float32Array(count * 3);
  const UV = new Float32Array(count * 2);
  const T = new Float32Array(count * 4);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const fn = new THREE.Vector3();
  const n = new THREE.Vector3();
  const t = new THREE.Vector3();
  const bt = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const ot = new THREE.Vector3();
  const s = Math.SQRT1_2;
  const k = 1 / tile;
  for (let q = 0; q < count; q += 3) {
    const f = faces ? faces[q / 3] : q;
    const i0 = index ? index.getX(f) : f;
    const i1 = index ? index.getX(f + 1) : f + 1;
    const i2 = index ? index.getX(f + 2) : f + 2;
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    c.fromBufferAttribute(pos, i2);
    fn.subVectors(c, b).cross(tmp.subVectors(a, b)).normalize();
    const ax = Math.abs(fn.x);
    const ay = Math.abs(fn.y);
    const az = Math.abs(fn.z);
    // u axis (tangent) and v axis (bitangent) of the projection
    if (az >= ax && az >= ay) {
      t.set(s, -s, 0);
      bt.set(s, s, 0);
    } else if (ax >= ay) {
      t.set(0, 1, 0);
      bt.set(0, 0, 1);
    } else {
      t.set(1, 0, 0);
      bt.set(0, 0, 1);
    }
    const vs = [i0, i1, i2];
    // on a rounded edge the smooth vertex normals can lie along the projected
    // u axis; the path tracer builds its bitangent as cross(normal, tangent),
    // so lead with the v axis there instead
    let lead = t;
    for (const vi of vs) if (Math.abs(n.fromBufferAttribute(nor, vi).dot(t)) > 0.9) lead = bt;
    for (let j = 0; j < 3; j++) {
      const vi = vs[j];
      const o = q + j;
      const p = j === 0 ? a : j === 1 ? b : c;
      P[o * 3] = p.x;
      P[o * 3 + 1] = p.y;
      P[o * 3 + 2] = p.z;
      n.fromBufferAttribute(nor, vi);
      Nn[o * 3] = n.x;
      Nn[o * 3 + 1] = n.y;
      Nn[o * 3 + 2] = n.z;
      UV[o * 2] = p.dot(t) * k;
      UV[o * 2 + 1] = p.dot(bt) * k;
      // tangent along the leading axis, at right angles to this vertex's normal
      ot.copy(lead).addScaledVector(n, -n.dot(lead));
      if (ot.lengthSq() < 1e-8) ot.copy(lead === t ? bt : t).addScaledVector(n, -n.dot(lead === t ? bt : t));
      ot.normalize();
      // three.js rebuilds the bitangent as cross(normal, tangent) * w; it must follow +v (or -u when v leads)
      const w = tmp.crossVectors(n, ot).dot(lead === t ? bt : t) * (lead === t ? 1 : -1) < 0 ? -1 : 1;
      if (lead === t) {
        T[o * 4] = ot.x;
        T[o * 4 + 1] = ot.y;
        T[o * 4 + 2] = ot.z;
        T[o * 4 + 3] = w;
      } else {
        // the tangent must still point along +u: rebuild it from the v-led frame
        tmp.crossVectors(ot, n).multiplyScalar(w);
        T[o * 4] = tmp.x;
        T[o * 4 + 1] = tmp.y;
        T[o * 4 + 2] = tmp.z;
        T[o * 4 + 3] = w;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Nn, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(UV, 2));
  g.setAttribute("tangent", new THREE.BufferAttribute(T, 4));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/**
 * The faces of a mesh that draw a thread, copied for the path tracer with the thread as a map (threadMap): unindexed,
 * u the turn round the thread's axis and v the thread's phase in pitches (as the part shader works it out: pitches
 * along the axis, and a pitch a turn for each start), so the map repeats once a pitch and the seam where the angle
 * wraps falls on a whole pitch. Null when the mesh draws no thread.
 */
export function threadProjected(src: THREE.BufferGeometry): THREE.BufferGeometry | null {
  const faces = threadFaces(src);
  if (!faces) return null;
  const pos = src.getAttribute("position") as THREE.BufferAttribute;
  const nor = src.getAttribute("normal") as THREE.BufferAttribute;
  const thr = src.getAttribute("aThread") as THREE.BufferAttribute;
  const index = src.getIndex();
  const n = faces.size * 3;
  const P = new Float32Array(n * 3);
  const Nn = new Float32Array(n * 3);
  const UV = new Float32Array(n * 2);
  const T = new Float32Array(n * 4);
  const p = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const tu = new THREE.Vector3();
  const tv = new THREE.Vector3();
  const nv = new THREE.Vector3();
  const ot = new THREE.Vector3();
  const bt = new THREE.Vector3();
  const uv = [0, 0, 0, 0, 0, 0];
  let o = 0;
  for (const f of faces) {
    const vs = [0, 1, 2].map((j) => (index ? index.getX(f + j) : f + j));
    const code = readCode(thr.getX(vs[0]))!;
    let u0 = 0;
    for (let j = 0; j < 3; j++) {
      p[j].fromBufferAttribute(pos, vs[j]);
      let u = Math.atan2(thr.getW(vs[j]), thr.getZ(vs[j])) / (2 * Math.PI);
      // the turn unwrapped across the face, so it doesn't jump at the seam
      if (j === 0) u0 = u;
      else u += Math.round(u0 - u);
      uv[j * 2] = u;
      uv[j * 2 + 1] = thr.getY(vs[j]) + code.hand * code.starts * u;
    }
    // the map's u and v directions on the face, to lay its tangents along
    e1.subVectors(p[1], p[0]);
    e2.subVectors(p[2], p[0]);
    const du1 = uv[2] - uv[0];
    const dv1 = uv[3] - uv[1];
    const du2 = uv[4] - uv[0];
    const dv2 = uv[5] - uv[1];
    const det = du1 * dv2 - du2 * dv1;
    const ok = Math.abs(det) > 1e-12;
    if (ok) {
      tu.copy(e1).multiplyScalar(dv2).addScaledVector(e2, -dv1).divideScalar(det);
      tv.copy(e2).multiplyScalar(du1).addScaledVector(e1, -du2).divideScalar(det);
    }
    for (let j = 0; j < 3; j++) {
      const vi = vs[j];
      P[o * 3] = p[j].x;
      P[o * 3 + 1] = p[j].y;
      P[o * 3 + 2] = p[j].z;
      nv.fromBufferAttribute(nor, vi);
      Nn[o * 3] = nv.x;
      Nn[o * 3 + 1] = nv.y;
      Nn[o * 3 + 2] = nv.z;
      UV[o * 2] = uv[j * 2];
      UV[o * 2 + 1] = uv[j * 2 + 1];
      // tangent along +u at right angles to the normal; three.js rebuilds the bitangent as cross(normal, tangent) * w,
      // which must follow +v
      if (ok) ot.copy(tu).addScaledVector(nv, -nv.dot(tu));
      if (!ok || ot.lengthSq() < 1e-12) {
        // no u direction to follow: any at right angles to the normal
        ot.set(nv.y, -nv.x, 0);
        if (ot.lengthSq() < 1e-12) ot.set(0, nv.z, -nv.y);
      }
      ot.normalize();
      const w = ok && bt.crossVectors(nv, ot).dot(tv) < 0 ? -1 : 1;
      T[o * 4] = ot.x;
      T[o * 4 + 1] = ot.y;
      T[o * 4 + 2] = ot.z;
      T[o * 4 + 3] = w;
      o++;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Nn, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(UV, 2));
  g.setAttribute("tangent", new THREE.BufferAttribute(T, 4));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

let threadMapTex: THREE.DataTexture | null = null;

/**
 * A thread's ridges as a normal map, a pitch down v: the ISO profile as the part shader draws it (partShader.ts
 * THREAD: flats an eighth of a pitch at the crest and a quarter at the root, 0.541 of a pitch deep), so its flanks
 * lean at 60 degrees whatever the pitch.
 */
export function threadMap(): THREE.DataTexture {
  if (threadMapTex) return threadMapTex;
  const H = 256;
  const data = new Uint8Array(4 * H * 4);
  for (let y = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    const tri = 1 - Math.abs(2 * v - 1);
    // the height's slope along v (pitches a pitch), up the first flank and down the second
    const flank = tri > 0.25 && tri < 0.875 ? (0.541 * 2) / 0.625 : 0;
    const slope = v < 0.5 ? flank : -flank;
    const len = Math.hypot(slope, 1);
    const nx = 0;
    const ny = -slope / len;
    const nz = 1 / len;
    for (let x = 0; x < 4; x++) {
      const k = (y * 4 + x) * 4;
      data[k] = Math.round((nx * 0.5 + 0.5) * 255);
      data[k + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[k + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[k + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, 4, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  threadMapTex = t;
  return t;
}

/** A path tracer material for an appearance's threads: its colour and finish, the thread as its only map. */
export function threadMaterial(a: Appearance): THREE.MeshPhysicalMaterial {
  const m = photoMaterial({ ...a, detail: Detail.None, detailAmp: 0 }).mat;
  m.normalMap = threadMap();
  m.normalScale.set(1, 1);
  return m;
}

/** A path tracer material for an appearance, with its surface detail as maps. */
export function photoMaterial(a: Appearance): { mat: THREE.MeshPhysicalMaterial; tile: number } {
  const m = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
  m.color.set(a.color);
  m.metalness = a.metalness;
  m.roughness = a.roughness;
  m.clearcoat = a.clearcoat;
  m.clearcoatRoughness = a.clearcoatRoughness;
  m.sheen = a.sheen;
  m.sheenRoughness = a.sheenRoughness;
  m.sheenColor.set(a.color).lerp(new THREE.Color(1, 1, 1), 0.5);
  m.transmission = a.transmission;
  m.thickness = a.thickness;
  m.ior = a.ior;
  m.iridescence = a.iridescence;
  m.iridescenceIOR = 1.8;
  m.iridescenceThicknessRange = [180, 520];
  m.specularIntensity = a.specularIntensity;
  let tile = 1;
  const maps = a.detail !== Detail.None && a.detailAmp > 0 ? detailMaps(a.detail) : null;
  if (maps) {
    tile = maps.cells * a.detailScale;
    const f = (a.detailAmp * maps.slope) / tile;
    m.normalMap = maps.normal;
    m.normalScale.set(f, f);
    if (a.roughVar > 0) {
      m.roughnessMap = maps.rough;
      m.roughness = Math.min(1, a.roughness / ROUGH_MAP_MEAN);
    }
    if (maps.color && a.tintAmt > 0) {
      m.map = maps.color;
      m.color.multiplyScalar(1 / maps.colorMean);
    }
  }
  return { mat: m, tile };
}

/** The library's private parts that Kerf patches, sizes and frees. */
interface Internals {
  isCompiling: boolean;
  _pathTracer: {
    material: THREE.ShaderMaterial;
    compileMaterial(): Promise<unknown>;
    _fsQuad: { _mesh: THREE.Mesh };
    _blendQuad: { material: THREE.ShaderMaterial };
    _primaryTarget: THREE.WebGLRenderTarget;
    _blendTargets: THREE.WebGLRenderTarget[];
    dispose(): void;
  };
  _lowResPathTracer: { dispose(): void };
  _quad: { dispose(): void; material: THREE.Material };
  _generator: PathTracingSceneGenerator;
  _colorBackground?: THREE.Texture | null;
  _internalBackground?: THREE.Texture | null;
}

/** What a BVH worker sends back (bvh.worker.ts). */
interface WorkerReply {
  id: number;
  error: string | null;
  serialized: { roots: ArrayBuffer[]; index: Uint32Array | Uint16Array | null; indirectBuffer?: Uint32Array | Uint16Array | null };
  position: Float32Array;
}

/** A mesh of the photoreal scene as the merged geometry holds it: the shape, where its triangles start, where it stands. */
interface Copy {
  key: string;
  geometry: THREE.BufferGeometry;
  triStart: number;
  tris: number;
  matrix: THREE.Matrix4;
}

/** Workers for the BVH: up to this many, one fewer than the processor's threads. */
const BVH_WORKERS = Math.max(1, Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2) - 1));
/** A worker more for each this many triangles to build. */
const BVH_TRIS_A_WORKER = 50_000;

/**
 * Builds the photoreal view's BVH off the main thread (bvh.worker.ts: three-mesh-bvh's builder, bundled as Kerf's own
 * so it loads the same way in development and in the build). Each distinct shape gets a tree of its own, in its own
 * frame, built once on whichever of a few workers is least busy and kept while the scene has the shape; the scene's
 * tree is those trees put where the copies stand (flatBvh.ts). The shapes are the meshes of `scene`, which the
 * library merges in a known order (by uuid) with a group each; anything else is built whole, as one tree.
 */
class BVHBuilder implements BVHWorker {
  private workers: Worker[] = [];
  private jobs = new Map<number, { resolve: (d: WorkerReply) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private trees = new Map<string, ShapeTree>();
  private closed = false;
  /** the scene whose meshes the next merged geometry is made of */
  scene: THREE.Object3D | null = null;
  /** how the last build went, for diagnostics: ms, and what was built */
  last = { ms: 0, shapes: 0, built: 0, builtTris: 0, tris: 0, flat: false };

  constructor() {
    this.workers.push(this.spawn());
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./bvh.worker.ts", import.meta.url), { type: "module", name: "kerf-bvh" });
    w.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      // progress reports carry no tree
      if (!data.serialized && !data.error) return;
      const job = this.jobs.get(data.id);
      if (!job) return;
      this.jobs.delete(data.id);
      if (data.error) job.reject(new Error(String(data.error)));
      else job.resolve(data);
    };
    w.onerror = (e) => {
      const err = new Error(e.message || "the BVH worker could not start");
      for (const j of this.jobs.values()) j.reject(err);
      this.jobs.clear();
    };
    return w;
  }

  private run(w: Worker, position: Float32Array, index: Uint32Array | Uint16Array | null, options: object): Promise<WorkerReply> {
    const id = this.nextId++;
    const transfer = [position.buffer as ArrayBuffer];
    if (index) transfer.push(index.buffer as ArrayBuffer);
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      w.postMessage({ id, index, position, options }, transfer);
    });
  }

  async generate(geometry: THREE.BufferGeometry, options: MeshBVHOptions = {}): Promise<MeshBVH> {
    if (this.closed) throw new Error("the BVH worker is closed");
    const t0 = performance.now();
    const copies = this.copies(geometry);
    const bvh = copies ? await this.flat(geometry, copies, options) : await this.whole(geometry, options);
    geometry.boundingBox = bvh.getBoundingBox(new THREE.Box3());
    this.last.ms = Math.round(performance.now() - t0);
    this.last.flat = !!copies;
    return bvh;
  }

  /** The merged geometry's meshes, in its order, or null when they can't be matched to it. */
  private copies(geometry: THREE.BufferGeometry): Copy[] | null {
    if (!this.scene) return null;
    const meshes: THREE.Mesh[] = [];
    this.scene.traverseVisible((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    // the library's own order (StaticGeometryGenerator)
    meshes.sort((a, b) => (a.uuid > b.uuid ? 1 : a.uuid < b.uuid ? -1 : 0));
    const groups = geometry.groups;
    if (!meshes.length || groups.length !== meshes.length || !geometry.index) return null;
    const out: Copy[] = [];
    let next = 0;
    for (let k = 0; k < meshes.length; k++) {
      const m = meshes[k];
      const g = m.geometry;
      const pos = g.getAttribute("position");
      if (!pos || !(pos instanceof THREE.BufferAttribute) || Array.isArray(m.material)) return null;
      const count = g.index ? g.index.count : pos.count;
      const grp = groups[k];
      if (grp.start !== next || grp.count !== count || count % 3) return null;
      next += count;
      out.push({ key: `${g.uuid}|${pos.version}|${g.index?.version ?? -1}|${count}`, geometry: g, triStart: grp.start / 3, tris: count / 3, matrix: m.matrixWorld });
    }
    return next === geometry.index.count ? out : null;
  }

  /** The scene's tree from its shapes' trees: the shapes not built yet are built first, shared out over the workers. */
  private async flat(geometry: THREE.BufferGeometry, copies: Copy[], options: MeshBVHOptions): Promise<MeshBVH> {
    const want = new Map<string, Copy>();
    for (const c of copies) if (!this.trees.has(c.key)) want.set(c.key, c);
    const todo = [...want.values()].sort((a, b) => b.tris - a.tris);
    const tris = todo.reduce((s, c) => s + c.tris, 0);
    const count = Math.min(BVH_WORKERS, Math.max(1, Math.ceil(tris / BVH_TRIS_A_WORKER)));
    while (this.workers.length < count) this.workers.push(this.spawn());
    // biggest first, each to the least busy worker
    const load = new Array(count).fill(0);
    const opts = { strategy: options.strategy, maxLeafTris: options.maxLeafTris, indirect: true };
    await Promise.all(
      todo.map((c) => {
        let w = 0;
        for (let k = 1; k < count; k++) if (load[k] < load[w]) w = k;
        load[w] += c.tris;
        const g = c.geometry;
        // copies: the live view keeps drawing with these
        const position = Float32Array.from(g.getAttribute("position").array as ArrayLike<number>);
        const index = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : null;
        return this.run(this.workers[w], position, index, opts).then((d) => {
          const s = d.serialized;
          if (s.roots.length !== 1 || !s.indirectBuffer) throw new Error("a shape's BVH came back in pieces");
          this.trees.set(c.key, { root: s.roots[0], indirect: s.indirectBuffer });
        });
      }),
    );
    // shapes the scene no longer has
    const used = new Set(copies.map((c) => c.key));
    for (const k of [...this.trees.keys()]) if (!used.has(k)) this.trees.delete(k);
    const { root, indirect } = flatten(copies.map((c) => ({ tree: this.trees.get(c.key)!, triStart: c.triStart, matrix: c.matrix.elements })));
    this.last.shapes = used.size;
    this.last.built = todo.length;
    this.last.builtTris = tris;
    this.last.tris = indirect.length;
    return MeshBVH.deserialize({ roots: [root], index: null, indirectBuffer: indirect } as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false });
  }

  /** The merged geometry as one tree, on one worker (its arrays go there and back). */
  private async whole(geometry: THREE.BufferGeometry, options: MeshBVHOptions): Promise<MeshBVH> {
    const index = geometry.index ? (geometry.index.array as Uint32Array | Uint16Array) : null;
    const position = geometry.getAttribute("position").array as Float32Array;
    const d = await this.run(this.workers[0], position, index, { ...options, onProgress: null, includedProgressCallback: false, groups: [...geometry.groups] });
    const bvh = MeshBVH.deserialize(d.serialized as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false });
    // the arrays went to the worker and back: put the returned ones in place
    (geometry.getAttribute("position") as THREE.BufferAttribute).array = d.position;
    const ix = d.serialized.index;
    if (ix) {
      if (geometry.index) geometry.index.array = ix;
      else geometry.setIndex(new THREE.BufferAttribute(ix, 1, false));
    }
    this.last.tris = (geometry.index ? geometry.index.count : position.length / 3) / 3;
    return bvh;
  }

  dispose() {
    this.closed = true;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const j of this.jobs.values()) j.reject(new Error("the BVH worker is closed"));
    this.jobs.clear();
    this.trees.clear();
  }
}

/** Free whatever a path tracing uniform holds on the GPU: a texture, or a struct of them. */
function disposeUniform(v: unknown) {
  if (!v || typeof v !== "object") return;
  if (v instanceof THREE.Texture) return v.dispose();
  const o = v as { dispose?: () => void };
  if (typeof o.dispose === "function") o.dispose();
  for (const x of Object.values(o)) if (x instanceof THREE.Texture) x.dispose();
}

function signature(parts: PhotoPart[], st: PhotoStage) {
  const out: string[] = [];
  for (const p of parts) out.push(p.id, p.geoKey, p.material?.uuid ?? p.look.key, ...Array.from(p.matrix.elements, (e) => e.toFixed(4)));
  out.push(st.floorZ.toFixed(3), String(st.below));
  return out.join("|");
}

function stageSignature(st: PhotoStage) {
  const k = st.key;
  return [st.env.uuid, st.envIntensity, st.envRotation.toFixed(5), k.dir.x.toFixed(5), k.dir.y.toFixed(5), k.dir.z.toFixed(5), k.color.getHexString(), k.intensity, k.size, st.shadow, st.floor.getHexString(), st.center.x.toFixed(2), st.center.y.toFixed(2), st.center.z.toFixed(2), st.radius.toFixed(2)].join("|");
}

export class PhotoRenderer {
  private pt: WebGLPathTracer;
  private scene = new THREE.Scene();
  private parts = new THREE.Group();
  private catcher: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private light: ShapedAreaLight;
  /** the parts' shapes as the path tracer takes them (null: nothing of that kind, e.g. a part all thread) */
  private geos = new Map<string, THREE.BufferGeometry | null>();
  private mats = new Map<string, { mat: THREE.MeshPhysicalMaterial; tile: number; look: Appearance; bump: number; fade: number }>();
  /** the looks' thread materials (threadMaterial) */
  private threadMats = new Map<string, THREE.MeshPhysicalMaterial>();
  private shadow = { value: 0.8 };
  private sig = "";
  private stageSig = "";
  private needScene = true;
  private needStage = true;
  private needCamera = true;
  private needMaterials = false;
  private lastPos = new THREE.Vector3(Infinity, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private lastProj = new THREE.Matrix4();
  private linearOk: boolean;
  private builder: BVHBuilder | null = null;
  /** the material's texture arrays: render targets, which only free with the target itself */
  private arrays: RenderTarget2DArray[];
  /** the BVH is being built in the worker */
  private building = false;
  /** path tracing shaders compiling in the background */
  private compiling = 0;
  /** the image buffers were freed while the view was off: the next sync starts the image again */
  private released = false;
  /** a sample has been traced, so the shader is compiled */
  private warm = false;
  /** when the scene or camera last changed (ms) */
  changedAt = 0;
  /** the image started over because the view was switched on, not because something moved: trace at once */
  startNow = false;
  /** tiles traced each frame (see adaptTiles) */
  private perFrame = 1;
  /** until when (ms) the frames may run longer, to have the first samples soon after a start */
  private burstUntil = 0;
  /** the shortest frame seen lately (ms): about the screen's refresh */
  private vsync = 16.7;
  quality: PhotoQuality = { maxSamples: 512, scale: 1, bounces: 5 };
  /** the shader could not be patched: floors render without shadows */
  readonly catcherMissing: boolean;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private camera: THREE.PerspectiveCamera,
  ) {
    this.pt = new WebGLPathTracer(renderer);
    this.pt.renderToCanvas = false;
    this.pt.renderDelay = 0;
    this.pt.minSamples = 1;
    this.pt.fadeDuration = 0;
    this.pt.dynamicLowRes = false;
    this.pt.rasterizeScene = false;
    this.pt.multipleImportanceSampling = true;
    this.pt.transmissiveBounces = 8;
    this.pt.filterGlossyFactor = 0.5;
    this.pt.textureSize.set(256, 256);
    this.linearOk = renderer.extensions.has("OES_texture_float_linear");
    try {
      this.builder = new BVHBuilder();
      this.pt.setBVHWorker(this.builder);
    } catch (e) {
      console.warn("Photoreal: no BVH worker, building on the main thread", e);
    }

    // The path tracing shader is huge, and with Direct3D (Windows) one compile
    // takes many seconds. Left alone, the library compiled it three times
    // (here, then once for each define its first sample changes), all as the
    // canvas variant with sRGB output, so the first tile, drawn into a float
    // target, compiled a fourth on the spot and froze the app. Compile it
    // once, in the background, as the variant the trace draws with.
    const inner = this.inner._pathTracer;
    inner.compileMaterial = () => {
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(inner._primaryTarget);
      const done = renderer.compileAsync(inner._fsQuad._mesh, camera);
      renderer.setRenderTarget(prev);
      this.compiling++;
      void done.then(() => this.compiling--);
      return done;
    };

    // patch the shadow catcher into the path tracing shader
    const m = inner.material;
    // the values the first sample would set (no depth of field, fog or background map), so it doesn't recompile
    Object.assign(m.defines, { FEATURE_DOF: 0, FEATURE_FOG: 0, FEATURE_BACKGROUND_MAP: 0 });
    const matte = /if \( material\.matte && state\.firstRay \) \{\s*gl_FragColor = vec4\( 0\.0 \);\s*break;\s*\}/;
    const patched = matte.test(m.fragmentShader) && /void main\(\s*\)\s*\{/.test(m.fragmentShader);
    this.catcherMissing = !patched;
    let frag = m.fragmentShader;
    if (patched) frag = frag.replace(matte, SHADOW_CATCHER);
    // a sample that goes bad (NaN or infinite) would stay in the running
    // average for good: keep the pixel's last sample instead
    frag = frag.replace(/gl_FragColor\.a \*= opacity;/, "gl_FragColor.a *= opacity;\nif ( kerfBad( gl_FragColor ) ) discard;");
    m.fragmentShader = frag.replace(/void main\(\s*\)\s*\{/, `uniform float kerfShadow;\n${KERF_BAD}\nvoid main() {`);
    m.uniforms.kerfShadow = this.shadow;
    // the library keeps only the textures of these targets, so they could never be freed: own them here
    // (the ones it made are replaced before anything is drawn into them)
    this.arrays = [new RenderTarget2DArray(), new RenderTarget2DArray(360, 180, { type: THREE.HalfFloatType, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping })];
    m.uniforms.textures.value = this.arrays[0].texture;
    m.uniforms.iesProfiles.value = this.arrays[1].texture;
    m.defines.KERF_SHADOW_RAYS = 4;
    m.needsUpdate = true;
    // the library's alpha blend divides by the summed alpha, which a faint
    // shadow can round to zero: blend only where there is real coverage
    const blend = this.inner._pathTracer._blendQuad.material;
    blend.fragmentShader = blend.fragmentShader.replace(/if \( color1\.a != 0\.0 \|\| color2\.a != 0\.0 \)/, "if ( totalAlpha > 1e-6 )");
    blend.needsUpdate = true;

    this.catcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ roughness: 0.92 }));
    Object.assign(this.catcher.material, { matte: patched, castShadow: false });
    this.light = new ShapedAreaLight(0xffffff, 1, 1, 1);
    this.light.isCircular = true;
    this.scene.add(this.parts, this.catcher, this.light);
  }

  private get inner() {
    return this.pt as unknown as Internals;
  }

  get samples() {
    return this.pt.samples;
  }

  get done() {
    return this.pt.samples >= this.quality.maxSamples;
  }

  /** A scene has been copied in (made ahead of time, the tracer holds only its compiled shader). */
  get holdsScene() {
    return this.sig !== "";
  }

  /** Building the scene or compiling the shader: there is nothing to show yet. */
  get preparing() {
    return this.building || !this.warm || this.inner.isCompiling;
  }

  /**
   * A shader is compiling or the scene is being built. Freeing the view now
   * would pull its program and buffers out from under the GPU and the worker,
   * so wait until it is idle.
   */
  get busy() {
    return this.building || this.compiling > 0;
  }

  /** The path tracing shader failed to compile or link on this GPU. */
  get failed() {
    if (!this.warm) return false;
    const props = this.renderer.properties.get(this.inner._pathTracer.material) as { currentProgram?: { diagnostics?: { runnable: boolean } } };
    return props.currentProgram?.diagnostics?.runnable === false;
  }

  get texture() {
    return this.pt.target.texture;
  }

  /** Start the image again, e.g. after a quality change. */
  restart(now: number) {
    this.changedAt = now;
    this.burstUntil = now + BURST_MS;
    this.pt.reset();
  }

  /**
   * Free the image buffers (about 48 bytes a pixel) while the view is off.
   * The compiled shader and the scene stay, so turning the view back on
   * starts tracing at once; the next sync starts the image again.
   */
  releaseImage() {
    const inner = this.inner._pathTracer;
    for (const rt of [inner._primaryTarget, ...inner._blendTargets]) rt.dispose();
    this.pt.reset();
    this.released = true;
  }

  /** Bring the path traced scene up to date; returns true when it had to restart. */
  sync(parts: PhotoPart[], st: PhotoStage, now: number): boolean {
    let restart = this.released;
    // switched on (again): nothing is moving, so there is nothing to wait for
    const fresh = this.released || !Number.isFinite(this.lastPos.x);
    this.released = false;
    const sig = signature(parts, st);
    if (sig !== this.sig) {
      this.sig = sig;
      this.rebuild(parts, st);
      this.needScene = true;
      restart = true;
    }
    const ss = stageSignature(st);
    if (ss !== this.stageSig) {
      this.stageSig = ss;
      this.applyStage(st);
      this.needStage = true;
      restart = true;
    }
    const cam = this.camera;
    cam.updateMatrixWorld();
    // orbit damping keeps nudging the camera long after a drag: only a move
    // of a fraction of a pixel since the last restart starts the image again
    if (!near(cam.projectionMatrix, this.lastProj) || this.cameraShiftPx(st) > 0.25) {
      this.lastPos.copy(cam.position);
      this.lastQuat.copy(cam.quaternion);
      this.lastProj.copy(cam.projectionMatrix);
      this.needCamera = true;
      restart = true;
    }
    if (this.fadeDetail(st)) restart = true;
    if (restart) {
      this.changedAt = now;
      this.burstUntil = now + BURST_MS;
      this.pt.reset();
      this.startNow = fresh;
    }
    return restart;
  }

  /**
   * Trace one more tile; true when that finished a whole sample. Call only
   * while the camera is not jittered. `frameMs` is how long the last
   * animation frame took when it only traced: the frame is split into more
   * tiles while frames run long, so the app stays responsive.
   */
  render(frameMs?: number) {
    const pt = this.pt;
    pt.renderScale = this.quality.scale;
    pt.bounces = this.quality.bounces;
    // a scene that changes mid-build is built again once this one lands
    if (this.building) return false;
    if (this.needScene) {
      // setScene brings the materials, lights, environment and camera up to date too
      this.needScene = this.needStage = this.needCamera = this.needMaterials = false;
      // the library adds a group for each mesh to its merged geometry at every build, and never clears them
      (this.inner._generator as unknown as { geometry?: THREE.BufferGeometry }).geometry?.clearGroups();
      if (this.builder) {
        this.building = true;
        this.builder.scene = this.scene;
        pt.setSceneAsync(this.scene, this.camera)
          .then(
            () => this.linearTargets(),
            (e) => {
              console.warn("Photoreal: the BVH worker failed, building on the main thread", e);
              this.builder?.dispose();
              this.builder = null;
              // the failed build left the generator holding a broken promise and arrays sent to the worker
              this.inner._generator = new PathTracingSceneGenerator();
              this.needScene = true;
            },
          )
          .finally(() => {
            this.building = false;
          });
        return false;
      }
      pt.setScene(this.scene, this.camera);
      this.linearTargets();
    }
    if (this.needStage) {
      pt.updateEnvironment();
      pt.updateLights();
      this.needStage = false;
    }
    if (this.needCamera) {
      pt.updateCamera();
      this.needCamera = false;
    }
    if (this.needMaterials) {
      pt.updateMaterials();
      this.needMaterials = false;
    }
    if (this.done) return false;
    this.adaptTiles(frameMs, performance.now());
    // report only whole samples: a part-traced frame isn't worth a composite
    const before = Math.floor(pt.samples + 1e-6);
    for (let k = 0; k < this.perFrame; k++) {
      pt.renderSample();
      if (this.done) break;
    }
    this.renderer.setRenderTarget(null);
    if (pt.samples > 0) this.warm = true;
    return Math.floor(pt.samples + 1e-6) !== before;
  }

  /** How far the image would shift, in pixels, since the camera the image was started with. */
  private cameraShiftPx(st: PhotoStage) {
    const cam = this.camera;
    if (!Number.isFinite(this.lastPos.x)) return Infinity;
    const h = this.renderer.domElement.height;
    const fov = THREE.MathUtils.degToRad(cam.fov) / cam.zoom;
    const turn = 2 * Math.acos(Math.min(1, Math.abs(this.lastQuat.dot(cam.quaternion))));
    const dist = Math.max(1e-3, cam.position.distanceTo(st.center));
    const shift = cam.position.distanceTo(this.lastPos);
    return (turn / fov) * h + (shift / (2 * dist * Math.tan(fov / 2))) * h;
  }

  /**
   * Fade surface detail finer than a pixel, as the interactive shader does:
   * the average of sub-pixel bumps is flat, and tracing them only adds grain.
   */
  private fadeDetail(st: PhotoStage) {
    const cam = this.camera;
    const px = this.renderer.domElement.height * this.quality.scale;
    const mmPerPx = (2 * cam.position.distanceTo(st.center) * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2))) / Math.max(1, px * cam.zoom);
    let changed = false;
    for (const m of this.mats.values()) {
      if (!m.bump) continue;
      const k = THREE.MathUtils.smoothstep(mmPerPx / m.look.detailScale, 0.3, 0.75);
      const fade = Math.round((1 - k) * 20) / 20;
      if (fade === m.fade) continue;
      m.fade = fade;
      m.mat.normalScale.setScalar(m.bump * fade);
      changed = true;
    }
    if (changed && !this.needScene) this.needMaterials = true;
    return changed;
  }

  private tiles = 0;
  private slow = 0;
  private fast = 0;

  /**
   * How the work is cut up. Each draw traces one tile of the frame (so no single draw holds the card for long), and
   * a frame traces as many tiles as keep it within its time: about a frame and a quarter of the screen's refresh, or
   * up to 34 ms for two seconds after a start, so the first samples come soon. Only when one tile a frame is still
   * too slow are the tiles made smaller.
   */
  private adaptTiles(frameMs: number | undefined, now: number) {
    if (!this.tiles) {
      // first guess from the pixel count, then follow the frame time
      const px = this.renderer.domElement.width * this.renderer.domElement.height * this.quality.scale * this.quality.scale;
      this.tiles = Math.max(1, Math.min(4, Math.round(Math.sqrt(px / 350_000))));
      this.perFrame = 1;
    } else if (frameMs === undefined) {
      // nothing to go on this frame
    } else {
      // the screen's refresh: the shortest frame lately, let drift up slowly
      this.vsync = Math.min(Math.max(frameMs, 4), this.vsync + 0.05);
      const budget = now < this.burstUntil ? BURST_FRAME_MS : Math.max(TRACE_FRAME_MS, this.vsync * 1.25);
      const most = this.tiles * this.tiles * 4;
      if (frameMs > Math.max(40, budget * 1.5)) {
        this.fast = 0;
        if (this.perFrame > 1) this.perFrame = Math.max(1, Math.floor(this.perFrame * 0.6));
        else if (++this.slow >= 2 && this.tiles < MAX_TILES) {
          this.tiles = Math.min(MAX_TILES, Math.ceil(this.tiles * Math.min(2, Math.sqrt(frameMs / 25))));
          this.slow = 0;
        }
      } else if (frameMs > budget) {
        this.slow = this.fast = 0;
        this.perFrame = Math.max(1, this.perFrame - 1);
      } else if (frameMs < budget * 0.85) {
        this.slow = 0;
        if (this.perFrame < most) this.perFrame = Math.min(most, this.perFrame + Math.max(1, this.perFrame >> 1));
        else if (++this.fast >= 30 && this.tiles > 1) {
          // a whole sample or more each frame: bigger tiles, the same work a frame
          const was = this.tiles * this.tiles;
          this.tiles--;
          this.perFrame = Math.max(1, Math.round((this.perFrame * this.tiles * this.tiles) / was));
          this.fast = 0;
        }
      } else this.slow = this.fast = 0;
    }
    if (this.pt.tiles.x !== this.tiles) this.pt.tiles.set(this.tiles, this.tiles);
  }

  private linearTargets() {
    // a path tracer at less than full size is upscaled in the composite: filter it
    if (!this.linearOk) return;
    const inner = this.inner._pathTracer;
    for (const rt of [inner._primaryTarget, ...inner._blendTargets]) {
      rt.texture.minFilter = THREE.LinearFilter;
      rt.texture.magFilter = THREE.LinearFilter;
    }
  }

  private rebuild(parts: PhotoPart[], st: PhotoStage) {
    this.parts.clear();
    const usedGeos = new Set<string>();
    const usedMats = new Set<string>();
    for (const p of parts) {
      if (p.material) {
        const mesh = new THREE.Mesh(p.geometry, p.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(p.matrix);
        this.parts.add(mesh);
        continue;
      }
      let m = this.mats.get(p.look.key);
      if (!m) {
        const pm = photoMaterial(p.look);
        m = { ...pm, look: p.look, bump: pm.mat.normalScale.x, fade: 1 };
        this.mats.set(p.look.key, m);
      }
      usedMats.add(p.look.key);
      const gk = `${p.geoKey}|${m.tile.toFixed(5)}`;
      let g = this.geos.get(gk);
      if (g === undefined) {
        g = boxProjected(p.geometry, m.tile);
        this.geos.set(gk, g);
      }
      usedGeos.add(gk);
      if (g) this.place(g, m.mat, p.matrix);
      // its threads, drawn as a map
      if (!p.geometry.getAttribute("aThread")) continue;
      const tk = `${p.geoKey}|thread`;
      let tg = this.geos.get(tk);
      if (tg === undefined) {
        tg = threadProjected(p.geometry);
        this.geos.set(tk, tg);
      }
      usedGeos.add(tk);
      if (!tg) continue;
      let tm = this.threadMats.get(p.look.key);
      if (!tm) {
        tm = threadMaterial(p.look);
        this.threadMats.set(p.look.key, tm);
      }
      this.place(tg, tm, p.matrix);
    }
    for (const [k, g] of this.geos)
      if (!usedGeos.has(k)) {
        g?.dispose();
        this.geos.delete(k);
      }
    for (const [k, m] of this.mats)
      if (!usedMats.has(k)) {
        m.mat.dispose();
        this.mats.delete(k);
      }
    for (const [k, m] of this.threadMats)
      if (!usedMats.has(k)) {
        m.dispose();
        this.threadMats.delete(k);
      }
    this.catcher.visible = !st.below;
    if (st.below) this.catcher.removeFromParent();
    else if (!this.catcher.parent) this.scene.add(this.catcher);
    const size = Math.max(st.radius, 20) * 60;
    this.catcher.scale.set(size, size, 1);
    this.catcher.position.set(st.center.x, st.center.y, st.floorZ);
    this.scene.updateMatrixWorld(true);
  }

  private place(g: THREE.BufferGeometry, mat: THREE.Material, matrix: THREE.Matrix4) {
    const mesh = new THREE.Mesh(g, mat);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(matrix);
    this.parts.add(mesh);
  }

  private applyStage(st: PhotoStage) {
    this.scene.environment = st.env;
    this.scene.environmentIntensity = st.envIntensity;
    this.scene.environmentRotation.set(0, 0, st.envRotation);
    this.scene.background = null;
    this.shadow.value = st.shadow;
    this.catcher.material.color.copy(st.floor);
    // the key light: a disc far away, as wide as the preset's light
    const r = Math.max(st.radius, 20);
    const dist = r * 20;
    const tan = Math.tan(THREE.MathUtils.degToRad(Math.max(0.5, st.key.size)));
    const diam = 2 * dist * tan;
    this.light.width = diam;
    this.light.height = diam;
    this.light.color.copy(st.key.color);
    // same irradiance as the interactive key light: radiance × solid angle
    this.light.intensity = st.key.intensity / (Math.PI * tan * tan);
    this.light.position.copy(st.center).addScaledVector(st.key.dir, dist);
    this.light.lookAt(st.center);
    this.light.updateMatrixWorld();
  }

  /** Free everything this view put on the GPU. */
  dispose() {
    // the library's own dispose() trips over a missing quad in this version,
    // and leaves the scene's data textures behind: free it all here
    const inner = this.inner;
    const tracer = inner._pathTracer.material;
    inner._pathTracer.dispose();
    for (const u of Object.values(tracer.uniforms)) disposeUniform(u.value);
    for (const a of this.arrays) a.dispose();
    tracer.dispose();
    inner._pathTracer._blendQuad.material.dispose();
    inner._lowResPathTracer.dispose();
    inner._quad.dispose();
    inner._quad.material.dispose();
    inner._colorBackground?.dispose();
    inner._internalBackground?.dispose();
    this.builder?.dispose();
    this.builder = null;
    for (const g of this.geos.values()) g?.dispose();
    for (const m of this.mats.values()) m.mat.dispose();
    for (const m of this.threadMats.values()) m.dispose();
    this.geos.clear();
    this.mats.clear();
    this.threadMats.clear();
    this.catcher.geometry.dispose();
    this.catcher.material.dispose();
    releaseDetailMaps();
  }
}

/** the frame is split into at most this many tiles each way */
const MAX_TILES = 12;
/** how long a frame may take while the view is traced (ms), and for how long after a start it may take longer */
const TRACE_FRAME_MS = 20;
const BURST_FRAME_MS = 34;
const BURST_MS = 2000;

function near(a: THREE.Matrix4, b: THREE.Matrix4) {
  const x = a.elements;
  const y = b.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6 * (1 + Math.abs(x[i]))) return false;
  return true;
}
