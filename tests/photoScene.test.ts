import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { MeshBVH, MeshBVHUniformStruct, SAH, UIntVertexAttributeTexture, type MeshBVHOptions } from "three-mesh-bvh";
import { PathTracingSceneGenerator } from "three-gpu-pathtracer";
// @ts-expect-error: the library ships no types for this file (its own class, which the packing is compared with)
import { AttributesTextureArray } from "three-gpu-pathtracer/src/uniforms/AttributesTextureArray.js";
import { BlueNoiseTexture } from "three-gpu-pathtracer/src/textures/BlueNoiseTexture.js";
import { boxProjected, boxSteps } from "../src/ui/viewport/render/photoreal";
import { drain, mergeScene, packScene, sliced, Slicer, SlicesStopped, uploadScene, type SceneUniforms } from "../src/ui/viewport/render/photoScene";
import { blueNoiseRanks, useStoredBlueNoise } from "../src/ui/viewport/render/blueNoise";

/** three-mesh-bvh's options as the library builds the scene's tree (indirect: missing from its types) */
const OPTIONS = { strategy: SAH, maxLeafTris: 1, indirect: true } as MeshBVHOptions;

/** a slicer that never stops: the work all in one go, as a test wants it */
const once = () => new Slicer(1e9);

/** An indexed copy of one of the view's own shapes (boxProjected gives them without an index): every vertex used. */
function indexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const n = g.getAttribute("position").count;
  for (const k of ["position", "normal", "uv", "tangent", "color"]) out.setAttribute(k, g.getAttribute(k).clone());
  // the triangles in another order than their vertices, so the index matters
  const ix = new Uint16Array(n);
  const tris = n / 3;
  for (let t = 0; t < tris; t++) {
    const s = (t * 7) % tris;
    ix.set([s * 3, s * 3 + 1, s * 3 + 2], t * 3);
  }
  out.setIndex(new THREE.BufferAttribute(ix, 1));
  return out;
}

/** A scene like the photoreal view's: its own shapes (plain), one indexed, mirrored copies, shared materials, and meshes only the library can bake. */
function testScene() {
  const scene = new THREE.Scene();
  const steel = new THREE.MeshPhysicalMaterial({ color: 0x888888, metalness: 1 });
  const nylon = new THREE.MeshPhysicalMaterial({ color: 0x222222, roughness: 0.6 });
  const floor = new THREE.MeshStandardMaterial({ roughness: 0.9 });
  const box = boxProjected(new THREE.BoxGeometry(4, 2, 6, 2, 1, 3), 2)!;
  const ball = boxProjected(new THREE.SphereGeometry(3, 16, 10), 1)!;
  const ballIx = indexed(ball);
  const put = (g: THREE.BufferGeometry, mat: THREE.Material, p: [number, number, number], r: [number, number, number], s: [number, number, number], row?: Float32Array) => {
    const m = new THREE.Mesh(g, mat);
    m.matrixAutoUpdate = false;
    m.matrix.compose(new THREE.Vector3(...p), new THREE.Quaternion().setFromEuler(new THREE.Euler(...r)), new THREE.Vector3(...s));
    if (row) m.userData.kerfRow = row;
    scene.add(m);
    return m;
  };
  const row = new Float32Array(40).fill(0.5);
  put(box, steel, [0, 0, 0], [0, 0, 0], [1, 1, 1], row);
  put(box, steel, [10, 2, -3], [0.3, 1.2, -0.4], [1.5, 0.7, 1.1], row);
  // mirrored: its triangles turned inside out
  put(box, nylon, [-8, 1, 4], [0.5, 0, 0.2], [-1, 1, 1]);
  put(ball, nylon, [3, -6, 2], [1, 2, 3], [0.8, 0.8, 0.8], row);
  put(ballIx, steel, [-3, 6, 1], [0.2, -0.7, 0.1], [1, 1, 1]);
  put(ballIx, nylon, [6, 6, -2], [0, 0, 0.9], [1, -1.2, 1], row);
  // the library bakes these: a plane (indexed, no tangents or colour) and a mirrored sphere
  put(new THREE.PlaneGeometry(50, 50), floor, [0, 0, -5], [0, 0, 0], [1, 1, 1]);
  put(new THREE.SphereGeometry(2, 12, 8), floor, [0, -12, 0], [0.4, 0, 0], [1, 1, -1.3]);
  scene.updateMatrixWorld(true);
  return scene;
}

/** each mesh's row number for its colour's w: anything, as long as both sides use the same */
const rowOf = (m: THREE.Mesh, k: number) => (m.userData.kerfRow ? k + 1 : 0);

/** The library's own: the scene merged and packed as WebGLPathTracer.setScene leaves the tracer's uniforms. */
function libraryPacked(scene: THREE.Scene) {
  const gen = new PathTracingSceneGenerator(scene);
  const r = gen.generate();
  const g = r.geometry;
  // the colour's w set as photoreal.ts's partRows sets it, mesh by mesh (the group's index runs over its vertices)
  const meshes: THREE.Mesh[] = [];
  scene.traverseVisible((o) => {
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  meshes.sort((a, b) => (a.uuid > b.uuid ? 1 : a.uuid < b.uuid ? -1 : 0));
  const w = g.getAttribute("color").array as Float32Array;
  const ix = g.index!.array;
  g.groups.forEach((grp, k) => {
    for (let i = grp.start; i < grp.start + grp.count; i++) w[ix[i] * 4 + 3] = rowOf(meshes[k], k);
  });
  const bvh = new MeshBVHUniformStruct();
  bvh.updateFrom(r.bvh as MeshBVH);
  const attributesArray = new AttributesTextureArray();
  attributesArray.updateFrom(g.attributes.normal, g.attributes.tangent, g.attributes.uv, g.attributes.color);
  const materialIndexAttribute = new UIntVertexAttributeTexture();
  materialIndexAttribute.updateFrom(g.attributes.materialIndex as THREE.BufferAttribute);
  return { r, u: { bvh, attributesArray, materialIndexAttribute } as unknown as SceneUniforms };
}

function emptyUniforms(): SceneUniforms {
  return { bvh: new MeshBVHUniformStruct(), attributesArray: new AttributesTextureArray(), materialIndexAttribute: new UIntVertexAttributeTexture() } as unknown as SceneUniforms;
}

/** A texture as the graphics card would be handed it. */
function asUploaded(t: THREE.Texture) {
  const img = t.image as { width: number; height: number; depth?: number; data: THREE.TypedArray };
  return { width: img.width, height: img.height, depth: img.depth, kind: img.data.constructor.name, format: t.format, type: t.type, internalFormat: t.internalFormat, min: t.minFilter, mag: t.magFilter, mips: t.generateMipmaps, data: img.data };
}

function expectSame(a: THREE.Texture, b: THREE.Texture) {
  const x = asUploaded(a);
  const y = asUploaded(b);
  expect({ ...x, data: null }).toEqual({ ...y, data: null });
  // bit for bit (NaN and -0 included)
  const bits = (d: THREE.TypedArray) => new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  if (!Buffer.from(bits(x.data)).equals(Buffer.from(bits(y.data)))) {
    const diffs: string[] = [];
    for (let i = 0; i < x.data.length && diffs.length < 12; i++) if (!Object.is(x.data[i], y.data[i])) diffs.push(`${i}: ${x.data[i]} vs ${y.data[i]}`);
    console.log(`${x.data.constructor.name} ${x.data.length} ${y.data.length}\n` + diffs.join("\n"));
  }
  expect(Buffer.from(bits(x.data)).equals(Buffer.from(bits(y.data)))).toBe(true);
}

describe("the photoreal scene made in slices (photoScene.ts)", () => {
  it("leaves the tracer's textures as the library's own merge and packers do, bit for bit", async () => {
    const scene = testScene();
    const lib = libraryPacked(scene);
    const merged = (await mergeScene(scene, once(), rowOf))!;
    expect(merged).not.toBeNull();
    // the same merged triangles, and each vertex the same material (the library's list has a material once for each
    // mesh, this one once)
    expect(new Set(merged.materials).size).toBe(merged.materials.length);
    expect(new Set(merged.materials)).toEqual(new Set(lib.r.materials));
    expect(Array.from(merged.geometry.index!.array)).toEqual(Array.from(lib.r.geometry.index!.array));
    expect(merged.geometry.groups.map((g) => [g.start, g.count])).toEqual(lib.r.geometry.groups.map((g) => [g.start, g.count]));
    const bvh = new MeshBVH(merged.geometry, OPTIONS);
    const u = emptyUniforms();
    await packScene(u, merged, bvh, once());
    expectSame(u.bvh.bvhBounds, lib.u.bvh.bvhBounds);
    expectSame(u.bvh.bvhContents, lib.u.bvh.bvhContents);
    expectSame(u.bvh.position, lib.u.bvh.position);
    expectSame(u.bvh.index, lib.u.bvh.index);
    const mi = asUploaded(u.materialIndexAttribute);
    const li = asUploaded(lib.u.materialIndexAttribute);
    expect({ ...mi, data: null }).toEqual({ ...li, data: null });
    let wrong = 0;
    for (let v = 0; v < li.data.length; v++) if (merged.materials[mi.data[v]] !== lib.r.materials[li.data[v]]) wrong++;
    expect(wrong).toBe(0);
    expectSame(u.attributesArray, lib.u.attributesArray);
  });

  it("gives every vertex of a mirrored copy its corners swapped, so its faces still point out", async () => {
    const scene = new THREE.Scene();
    const g = boxProjected(new THREE.BoxGeometry(2, 2, 2), 1)!;
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial());
    m.scale.set(-1, 1, 1);
    scene.add(m);
    scene.updateMatrixWorld(true);
    const merged = (await mergeScene(scene, once(), () => 0))!;
    const p = merged.geometry.getAttribute("position");
    const ix = merged.geometry.index!.array;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    for (let t = 0; t < ix.length; t += 3) {
      a.fromBufferAttribute(p, ix[t]);
      b.fromBufferAttribute(p, ix[t + 1]);
      c.fromBufferAttribute(p, ix[t + 2]);
      const n = new THREE.Vector3().subVectors(c, b).cross(new THREE.Vector3().subVectors(a, b));
      const mid = a.clone().add(b).add(c).divideScalar(3);
      // the cube is round the origin: an outward face's normal points away from it
      expect(n.dot(mid)).toBeGreaterThan(0);
    }
  });

  it("leaves to the library what it can't take", async () => {
    const empty = new THREE.Scene();
    expect(await mergeScene(empty, once(), () => 0)).toBeNull();
    const multi = new THREE.Scene();
    const box = new THREE.BoxGeometry(1, 1, 1);
    multi.add(new THREE.Mesh(box, [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()]));
    expect(await mergeScene(multi, once(), () => 0)).toBeNull();
  });

  it("cuts the work into slices and hands the textures over one at a time", async () => {
    const scene = testScene();
    let checks = 0;
    const s = new Slicer(0);
    const merged = (await mergeScene(scene, s, rowOf))!;
    const bvh = new MeshBVH(merged.geometry, OPTIONS);
    const u = emptyUniforms();
    await packScene(u, merged, bvh, s);
    // a slice a mesh at least, with a budget of nothing
    expect(s.slices).toBeGreaterThan(8);
    const before = s.slices;
    const inits: THREE.Texture[] = [];
    const layers: number[][] = [];
    const renderer = {
      initTexture(t: THREE.Texture) {
        checks++;
        inits.push(t);
        if ((t as THREE.DataArrayTexture).isDataArrayTexture) layers.push([...(t as THREE.DataArrayTexture).layerUpdates]);
      },
    } as unknown as THREE.WebGLRenderer;
    await uploadScene(renderer, u, s);
    expect(checks).toBe(9);
    expect(s.slices - before).toBe(9);
    // the attributes a layer at a time
    expect(layers).toEqual([[0], [1], [2], [3]]);
  });

  it("stops between slices when told to, and waits while held", async () => {
    let stop = false;
    let hold = true;
    const s = new Slicer(0, () => stop, "background", () => hold);
    let on = false;
    const p = s.next().then(() => (on = true));
    await new Promise((ok) => setTimeout(ok, 150));
    expect(on).toBe(false);
    hold = false;
    await p;
    expect(on).toBe(true);
    stop = true;
    await expect(s.next()).rejects.toBeInstanceOf(SlicesStopped);
  });

  it("makes a shape's copy the same in slices as at once", async () => {
    const src = new THREE.TorusKnotGeometry(5, 1.5, 300, 24);
    const whole = boxProjected(src, 1.5)!;
    let yields = 0;
    const g = boxSteps(src, 1.5);
    const run: typeof g = {
      ...g,
      next: (...a: []) => {
        const r = g.next(...a);
        if (!r.done) yields++;
        return r;
      },
      [Symbol.iterator]: () => run,
    } as typeof g;
    const sliced1 = (await sliced(run, once()))!;
    expect(yields).toBeGreaterThan(3);
    for (const k of ["position", "normal", "uv", "tangent", "color"]) expect(Array.from(sliced1.getAttribute(k).array)).toEqual(Array.from(whole.getAttribute(k).array));
    expect(drain(boxSteps(src, 1.5))!.getAttribute("position").count).toBe(whole.getAttribute("position").count);
  });
});

describe("the path tracer's blue noise, stored rather than generated", () => {
  it("holds each rank once", () => {
    const r = blueNoiseRanks();
    expect(r.length).toBe(64 * 64);
    expect(new Set(r).size).toBe(64 * 64);
    expect(Math.max(...r)).toBe(64 * 64 - 1);
  });

  it("fills the library's 64 x 64 texture as its generator would, and leaves other sizes to it", () => {
    useStoredBlueNoise();
    const t = new BlueNoiseTexture(64, 1);
    const img = t.image as unknown as { width: number; height: number; data: Float32Array };
    expect([img.width, img.height, img.data.length, t.format, t.type]).toEqual([64, 64, 64 * 64, THREE.RedFormat, THREE.FloatType]);
    const r = blueNoiseRanks();
    for (let j = 0; j < 64 * 64; j += 97) expect(img.data[j]).toBe(r[j] / 4096);
    // another size: generated
    const small = new BlueNoiseTexture(8, 2);
    const s = small.image as unknown as { width: number; data: Float32Array };
    expect([s.width, s.data.length, small.format]).toEqual([8, 8 * 8 * 2, THREE.RGFormat]);
  });
});
