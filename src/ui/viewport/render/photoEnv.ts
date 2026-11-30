// The photoreal set's light from all round (its environment), taken in as WebGLPathTracer.updateEnvironment takes it,
// without stopping the page. The library draws the set's cube out flat, reads the picture back from the graphics card
// (the page waiting until the card has done it) and works out the tables the tracer picks the directions it samples
// by, a few million values, all in one go: about 60 ms on dan's PC each time the lighting set changes, while the view
// rests (photoreal made ready ahead) or with photoreal on. Here the shader that draws it out flat is built off the page
// first, the picture is read back when the card says it is done (readback.ts), and the tables are worked out a run of
// rows at a time (photoScene.ts's Slicer). What comes out is the library's, bit for bit (tests/photoEnv.test.ts).

import * as THREE from "three";
import type { WebGLPathTracer } from "three-gpu-pathtracer";
import { CubeToEquirectGenerator } from "three-gpu-pathtracer/src/utils/CubeToEquirectGenerator.js";
import { readPixelsLater } from "./readback";
import { sliced, type Slicer } from "./photoScene";

/** The set's environment worked out: the flat picture and tables EquirectHdrInfoUniform.updateFrom leaves it holding. */
export interface EnvReady {
  /** the set's cube it was worked out from */
  cube: THREE.CubeTexture;
  map: THREE.DataTexture;
  width: number;
  height: number;
  /** the rows to sample, by how much light each has (half floats) */
  marginal: Uint16Array;
  /** in each row, the texels to sample, by how much light each has (half floats) */
  conditional: Uint16Array;
  totalSum: number;
}

/** rows of the flat picture between looks at the time (16 of 1024 texels: about a millisecond on dan's PC) */
const ROWS = 16;

/** Every half float's value, for the tables (DataUtils.fromHalfFloat, looked up rather than worked out each time). */
let halves: Float32Array | null = null;
function halfValues(): Float32Array {
  if (!halves) {
    halves = new Float32Array(65536);
    for (let h = 0; h < 65536; h++) halves[h] = THREE.DataUtils.fromHalfFloat(h);
  }
  return halves;
}

/**
 * The flat picture as CubeToEquirectGenerator.generate leaves it, from the floats read back: half floats, in a texture
 * set up as its own.
 */
export function* flatSteps(read: Float32Array, width: number, height: number): Generator<void, THREE.DataTexture, void> {
  const n = width * height * 4;
  const buffer = new Uint16Array(n);
  const run = width * 4 * ROWS;
  for (let from = 0; from < n; from += run) {
    const to = Math.min(n, from + run);
    for (let i = from; i < to; i++) buffer[i] = THREE.DataUtils.toHalfFloat(read[i]);
    if (to < n) yield;
  }
  const result = new THREE.DataTexture(buffer, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  result.minFilter = THREE.LinearMipMapLinearFilter;
  result.magFilter = THREE.LinearFilter;
  result.wrapS = THREE.RepeatWrapping;
  result.wrapT = THREE.RepeatWrapping;
  result.mapping = THREE.EquirectangularReflectionMapping;
  result.needsUpdate = true;
  return result;
}

/** The library's binarySearchFindClosestIndexOf: the first of `count` values from `offset` not below `target`. */
function closest(array: Float32Array, target: number, offset: number, count: number): number {
  let lower = offset;
  let upper = offset + count - 1;
  while (lower < upper) {
    const mid = (lower + upper) >> 1;
    if (array[mid] < target) lower = mid + 1;
    else upper = mid;
  }
  return lower - offset;
}

/**
 * EquirectHdrInfoUniform.updateFrom's tables for a flat picture in half floats, the right way up (as flatSteps makes
 * it), a run of rows at a time; the same operations in the same order, so the same values to the bit. (The library
 * also works out each row's and texel's share of the light, which nothing reads.)
 */
export function* infoSteps(hdr: THREE.DataTexture): Generator<void, Omit<EnvReady, "cube">, void> {
  if (hdr.type !== THREE.HalfFloatType || hdr.flipY) throw new Error("infoSteps: a half float picture the right way up only");
  // preprocessEnvMap: a copy with a source of its own (sharing the picture's data, which needs no change)
  const map = hdr.clone();
  map.source = new THREE.Source({ ...map.image });
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  const { width, height, data } = map.image as unknown as { width: number; height: number; data: Uint16Array };
  const half = halfValues();
  const cdfConditional = new Float32Array(width * height);
  const cdfMarginal = new Float32Array(height);
  let totalSum = 0.0;
  let marginalSum = 0.0;
  for (let y = 0; y < height; y++) {
    if (y && y % ROWS === 0) yield;
    let rowSum = 0.0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      // colorToLuminance
      const weight = 0.2126 * half[data[4 * i]] + 0.7152 * half[data[4 * i + 1]] + 0.0722 * half[data[4 * i + 2]];
      rowSum += weight;
      totalSum += weight;
      cdfConditional[i] = rowSum;
    }
    if (rowSum !== 0) {
      for (let i = y * width, l = y * width + width; i < l; i++) cdfConditional[i] /= rowSum;
    }
    marginalSum += rowSum;
    cdfMarginal[y] = marginalSum;
  }
  if (marginalSum !== 0) {
    for (let i = 0; i < height; i++) cdfMarginal[i] /= marginalSum;
  }
  yield;
  const marginal = new Uint16Array(height);
  for (let i = 0; i < height; i++) {
    const row = closest(cdfMarginal, (i + 1) / height, 0, height);
    marginal[i] = THREE.DataUtils.toHalfFloat((row + 0.5) / height);
  }
  const conditional = new Uint16Array(width * height);
  for (let y = 0; y < height; y++) {
    if (y % ROWS === 0) yield;
    for (let x = 0; x < width; x++) {
      const col = closest(cdfConditional, (x + 1) / width, y * width, width);
      conditional[y * width + x] = THREE.DataUtils.toHalfFloat((col + 0.5) / width);
    }
  }
  return { map, width, height, marginal, conditional, totalSum };
}

/** CubeToEquirectGenerator's own quad, which it draws the cube out flat with. */
interface Quad {
  _mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  render(renderer: THREE.WebGLRenderer): void;
}

/** FullScreenQuad's camera, for building its shader ahead (any camera builds the same) */
const QUAD_CAMERA = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

/** What environmentInSlices needs of the renderer (a stand-in in the tests). */
export type EnvRenderer = Pick<THREE.WebGLRenderer, "getRenderTarget" | "setRenderTarget" | "autoClear" | "compileAsync" | "render" | "getContext">;

/**
 * The set's cube worked out for the tracer, a slice at a time: drawn out flat as CubeToEquirectGenerator.generate draws
 * it (with `gen`'s own shader, built off the page first: it is kept for the next set), read back once the card has
 * done it, then the picture and tables made from it. `read` reads the target the renderer is set to.
 */
export async function environmentInSlices(
  renderer: EnvRenderer,
  gen: CubeToEquirectGenerator,
  cube: THREE.CubeTexture,
  s: Slicer,
  read: (r: EnvRenderer, width: number, height: number, into: Float32Array) => Promise<void> = (r, w, h, into) => readPixelsLater(r as THREE.WebGLRenderer, w, h, into),
): Promise<EnvReady> {
  const quad = (gen as unknown as { _quad: Quad })._quad;
  const image = cube.images[0] as { height: number; colorSpace?: THREE.ColorSpace };
  const width = 4 * image.height;
  const height = 2 * image.height;
  // as generate() sets it up
  const m = quad._mesh.material;
  const maxMip = Math.log2(image.height) - 2;
  m.defines.CUBEUV_MAX_MIP = `${maxMip}.0`;
  m.defines.CUBEUV_TEXEL_WIDTH = 1.0 / (3 * Math.max(Math.pow(2, maxMip), 7 * 16));
  m.defines.CUBEUV_TEXEL_HEIGHT = 1.0 / image.height;
  m.uniforms.envMap.value = cube;
  m.uniforms.flipEnvMap.value = cube.isRenderTargetTexture ? 1 : -1;
  m.needsUpdate = true;
  const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.FloatType, colorSpace: image.colorSpace });
  const into = new Float32Array(width * height * 4);
  /** `draw` with the renderer set to the target, as it was again after */
  const onTarget = <T>(draw: () => T): T => {
    const prev = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    try {
      renderer.autoClear = true;
      renderer.setRenderTarget(target);
      return draw();
    } finally {
      renderer.setRenderTarget(prev);
      renderer.autoClear = autoClear;
    }
  };
  let done: Promise<void>;
  try {
    // its shader built as the variant drawn into a float target, without waiting on it (where the card builds shaders
    // alongside the page: elsewhere it is built as it is first drawn, as the library's is)
    s.at = "set: its shader";
    if (renderer.getContext().getExtension("KHR_parallel_shader_compile")) await s.wait(onTarget(() => renderer.compileAsync(quad._mesh, QUAD_CAMERA)));
    s.at = "set: drawn out flat";
    done = onTarget(() => {
      quad.render(renderer as THREE.WebGLRenderer);
      return read(renderer, width, height, into);
    });
  } finally {
    // (what was drawn is read as it was: the target can go at once)
    target.dispose();
  }
  await s.wait(done);
  s.at = "set: its tables";
  const flat = await sliced(flatSteps(into, width, height), s);
  return { cube, ...(await sliced(infoSteps(flat), s)) };
}

/** a table's texture, as the tracer's EquirectHdrInfoUniform holds it (half floats, one channel) */
interface Weights {
  image: { width: number; height: number; data: Uint16Array };
  needsUpdate: boolean;
}

interface EnvInternals {
  scene: THREE.Scene;
  _previousEnvironment: THREE.Texture | null;
  _previousBackground: THREE.Texture | THREE.Color | null;
  _internalBackground: THREE.Texture | null;
  _pathTracer: {
    material: {
      backgroundBlur: number;
      backgroundIntensity: number;
      backgroundRotation: THREE.Matrix4;
      backgroundMap: THREE.Texture | null;
      backgroundAlpha: number;
      environmentIntensity: number;
      environmentRotation: THREE.Matrix4;
      envMapInfo: { map: THREE.Texture; marginalWeights: Weights; conditionalWeights: Weights; totalSum: number; dispose(): void };
    };
  };
}

/** True when updateEnvironment would work out the scene's environment anew: a cube it has not taken in (and no background). */
export function environmentToWork(pt: WebGLPathTracer): boolean {
  const inner = pt as unknown as EnvInternals;
  const scene = inner.scene;
  const env = scene?.environment as THREE.CubeTexture | null | undefined;
  return !!env && !!env.isCubeTexture && inner._previousEnvironment !== env && scene.background === null;
}

/**
 * WebGLPathTracer.updateEnvironment, with the scene's environment worked out already (`ready`); the library's own
 * when there is nothing to work out, or it is not a case worked out here (a background, or `ready` of another set).
 */
export function setEnvironment(pt: WebGLPathTracer, ready: EnvReady | null) {
  const inner = pt as unknown as EnvInternals;
  const scene = inner.scene;
  if (!environmentToWork(pt) || !ready || ready.cube !== scene.environment) {
    pt.updateEnvironment();
    return;
  }
  const material = inner._pathTracer.material;
  if (inner._internalBackground) {
    inner._internalBackground.dispose();
    inner._internalBackground = null;
  }
  material.backgroundBlur = scene.backgroundBlurriness;
  material.backgroundIntensity = scene.backgroundIntensity ?? 1;
  material.backgroundRotation.makeRotationFromEuler(scene.backgroundRotation).invert();
  material.backgroundMap = null;
  material.backgroundAlpha = 0;
  material.environmentIntensity = scene.environmentIntensity ?? 1;
  material.environmentRotation.makeRotationFromEuler(scene.environmentRotation).invert();
  // EquirectHdrInfoUniform.updateFrom's ending
  const info = material.envMapInfo;
  info.dispose();
  info.marginalWeights.image = { width: ready.height, height: 1, data: ready.marginal };
  info.marginalWeights.needsUpdate = true;
  info.conditionalWeights.image = { width: ready.width, height: ready.height, data: ready.conditional };
  info.conditionalWeights.needsUpdate = true;
  info.totalSum = ready.totalSum;
  info.map = ready.map;
  inner._previousEnvironment = scene.environment;
  inner._previousBackground = scene.background as THREE.Texture | THREE.Color | null;
  pt.reset();
}
