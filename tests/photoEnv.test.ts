import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { WebGLPathTracer } from "three-gpu-pathtracer";
import { CubeToEquirectGenerator } from "three-gpu-pathtracer/src/utils/CubeToEquirectGenerator.js";
import { EquirectHdrInfoUniform } from "three-gpu-pathtracer/src/uniforms/EquirectHdrInfoUniform.js";
import { environmentInSlices, environmentToWork, flatSteps, infoSteps, setEnvironment, type EnvReady, type EnvRenderer } from "../src/ui/viewport/render/photoEnv";
import { drain, Slicer } from "../src/ui/viewport/render/photoScene";

/** A set's light as the card would read back its cube drawn out flat: bright lamps, dark rows, the odd tiny and huge value. */
function flatLight(width: number, height: number): Float32Array {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      // the floor's rows are black (no light in them at all)
      if (y < 3) continue;
      const lamp = Math.abs(x - width / 3) < 4 && Math.abs(y - height * 0.7) < 3 ? 400 : 0;
      for (let c = 0; c < 3; c++) out[o + c] = rnd() * rnd() * 2 + lamp * (1 + c * 0.1);
      out[o + 3] = 1;
    }
  }
  out[(5 * width + 2) * 4] = 1e-7;
  out[(6 * width + 9) * 4 + 1] = 70000;
  out[(7 * width + 1) * 4 + 2] = 3e-5;
  return out;
}

/** A stand-in renderer: what is drawn into the target, as the card would read it back, is `light`; how it was drawn is kept. */
function stand(light: Float32Array) {
  let target: THREE.WebGLRenderTarget | null = null;
  const drawn: { target: THREE.WebGLRenderTarget | null; autoClear: boolean; defines: Record<string, unknown>; envMap: unknown; flip: unknown }[] = [];
  const built: (THREE.WebGLRenderTarget | null)[] = [];
  const r = {
    autoClear: false,
    getRenderTarget: () => target,
    setRenderTarget: (t: THREE.WebGLRenderTarget | null) => {
      target = t;
    },
    render: (mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>) => {
      const m = mesh.material;
      drawn.push({ target, autoClear: r.autoClear, defines: { ...m.defines }, envMap: m.uniforms.envMap.value, flip: m.uniforms.flipEnvMap.value });
    },
    compileAsync: () => {
      built.push(target);
      return Promise.resolve();
    },
    readRenderTargetPixels: (_t: unknown, _x: number, _y: number, _w: number, _h: number, into: Float32Array) => into.set(light),
    // a card that builds shaders alongside the page
    getContext: () => ({ getExtension: (name: string) => (name === "KHR_parallel_shader_compile" ? {} : null) }),
  };
  return { r, drawn, built };
}

const bits = (d: ArrayLike<number> & { buffer: ArrayBufferLike; byteOffset: number; byteLength: number }) => Buffer.from(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));

/** A texture's settings as the card would be handed them. */
function settings(t: THREE.Texture) {
  const img = t.image as { width: number; height: number; data: { constructor: { name: string } } };
  return { width: img.width, height: img.height, kind: img.data.constructor.name, format: t.format, type: t.type, min: t.minFilter, mag: t.magFilter, wrapS: t.wrapS, wrapT: t.wrapT, mapping: t.mapping, flipY: t.flipY, mips: t.generateMipmaps, colorSpace: t.colorSpace, unpack: t.unpackAlignment };
}

function expectSameInfo(mine: Omit<EnvReady, "cube">, lib: EquirectHdrInfoUniform) {
  expect(settings(mine.map)).toEqual(settings(lib.map));
  expect(bits((mine.map.image as unknown as { data: Uint16Array }).data).equals(bits((lib.map.image as unknown as { data: Uint16Array }).data))).toBe(true);
  const lm = lib.marginalWeights.image as unknown as { width: number; height: number; data: Uint16Array };
  const lc = lib.conditionalWeights.image as unknown as { width: number; height: number; data: Uint16Array };
  expect([mine.height, 1]).toEqual([lm.width, lm.height]);
  expect([mine.width, mine.height]).toEqual([lc.width, lc.height]);
  expect(bits(mine.marginal).equals(bits(lm.data))).toBe(true);
  expect(bits(mine.conditional).equals(bits(lc.data))).toBe(true);
  expect(Object.is(mine.totalSum, lib.totalSum)).toBe(true);
}

describe("the photoreal set's light worked out in slices (photoEnv.ts)", () => {
  const cube = new THREE.WebGLCubeRenderTarget(16, { type: THREE.HalfFloatType, generateMipmaps: false }).texture;
  const W = 64;
  const H = 32;
  const light = flatLight(W, H);

  it("makes the flat picture and the tables the library's updateEnvironment makes, bit for bit", () => {
    const { r } = stand(light);
    const flat = new CubeToEquirectGenerator(r as unknown as THREE.WebGLRenderer).generate(cube);
    const mine = drain(flatSteps(light, W, H));
    expect(settings(mine)).toEqual(settings(flat));
    expect(bits(mine.image.data as unknown as Uint16Array).equals(bits(flat.image.data as unknown as Uint16Array))).toBe(true);
    const lib = new EquirectHdrInfoUniform();
    lib.updateFrom(flat);
    expectSameInfo(drain(infoSteps(mine)), lib);
  });

  it("draws the cube out flat as the library does, its shader built first for the target it draws into, and reads it back", async () => {
    const lib = stand(light);
    new CubeToEquirectGenerator(lib.r as unknown as THREE.WebGLRenderer).generate(cube);
    const mine = stand(light);
    let read = 0;
    const ready = await environmentInSlices(mine.r as unknown as EnvRenderer, new CubeToEquirectGenerator(mine.r as unknown as THREE.WebGLRenderer), cube, new Slicer(1e9), (_r, w, h, into) => {
      read++;
      expect([w, h]).toEqual([W, H]);
      into.set(light);
      return Promise.resolve();
    });
    expect(read).toBe(1);
    const [a] = lib.drawn;
    const [b] = mine.drawn;
    expect(mine.drawn.length).toBe(1);
    expect({ ...b, target: null }).toEqual({ ...a, target: null });
    // into a float target of the same size, built as the variant for it
    expect([b.target!.width, b.target!.height, b.target!.texture.type, b.target!.texture.colorSpace]).toEqual([a.target!.width, a.target!.height, a.target!.texture.type, a.target!.texture.colorSpace]);
    expect(mine.built).toEqual([b.target]);
    // the renderer left as it was
    expect([mine.r.getRenderTarget(), mine.r.autoClear]).toEqual([null, false]);
    const info = new EquirectHdrInfoUniform();
    info.updateFrom(new CubeToEquirectGenerator(stand(light).r as unknown as THREE.WebGLRenderer).generate(cube));
    expect(ready.cube).toBe(cube);
    expectSameInfo(ready, info);
  });

  it("comes out the same however small the slices", async () => {
    const all = await environmentInSlices(stand(light).r as unknown as EnvRenderer, new CubeToEquirectGenerator(stand(light).r as unknown as THREE.WebGLRenderer), cube, new Slicer(1e9), (_r, _w, _h, into) => (into.set(light), Promise.resolve()));
    const s = new Slicer(0);
    const bit = await environmentInSlices(stand(light).r as unknown as EnvRenderer, new CubeToEquirectGenerator(stand(light).r as unknown as THREE.WebGLRenderer), cube, s, (_r, _w, _h, into) => (into.set(light), Promise.resolve()));
    expect(s.slices).toBeGreaterThan(4);
    const lib = new EquirectHdrInfoUniform();
    lib.updateFrom(all.map);
    expectSameInfo(bit, lib);
  });

  it("leaves the tracer as the library's updateEnvironment does", async () => {
    // the tracer's own updateEnvironment, run on a stand-in holding what it reads and writes
    const tracer = (renderer: unknown) => {
      const scene = new THREE.Scene();
      scene.environment = cube;
      scene.environmentIntensity = 1.7;
      scene.environmentRotation.set(0, 0, 0.6);
      scene.backgroundBlurriness = 0.2;
      scene.background = null;
      let resets = 0;
      let own = 0;
      const pt = {
        scene,
        _renderer: renderer,
        _previousEnvironment: null,
        _previousBackground: null,
        _internalBackground: null,
        _pathTracer: { material: { backgroundBlur: 0, backgroundIntensity: 0, backgroundRotation: new THREE.Matrix4(), backgroundMap: new THREE.Texture(), backgroundAlpha: 1, environmentIntensity: 0, environmentRotation: new THREE.Matrix4(), envMapInfo: new EquirectHdrInfoUniform() } },
        updateEnvironment() {
          own++;
          WebGLPathTracer.prototype.updateEnvironment.call(this);
        },
        reset: () => resets++,
      };
      return { pt, resets: () => resets, own: () => own };
    };
    const lib = tracer(stand(light).r);
    lib.pt.updateEnvironment();
    const mine = tracer(stand(light).r);
    const asPt = mine.pt as unknown as WebGLPathTracer;
    expect(environmentToWork(asPt)).toBe(true);
    const ready = await environmentInSlices(stand(light).r as unknown as EnvRenderer, new CubeToEquirectGenerator(stand(light).r as unknown as THREE.WebGLRenderer), cube, new Slicer(1e9), (_r, _w, _h, into) => (into.set(light), Promise.resolve()));
    setEnvironment(asPt, ready);
    // (its own work, not the library's done again)
    expect(mine.own()).toBe(0);
    expect(environmentToWork(asPt)).toBe(false);
    const a = lib.pt._pathTracer.material;
    const b = mine.pt._pathTracer.material;
    expect({ ...b, envMapInfo: null }).toEqual({ ...a, envMapInfo: null });
    expectSameInfo({ ...ready, map: b.envMapInfo.map as THREE.DataTexture }, a.envMapInfo);
    expect(b.envMapInfo.marginalWeights.image).toEqual(a.envMapInfo.marginalWeights.image);
    expect(b.envMapInfo.conditionalWeights.image).toEqual(a.envMapInfo.conditionalWeights.image);
    expect([b.envMapInfo.marginalWeights.version, b.envMapInfo.conditionalWeights.version]).toEqual([a.envMapInfo.marginalWeights.version, a.envMapInfo.conditionalWeights.version]);
    expect([mine.pt._previousEnvironment, mine.pt._previousBackground, mine.resets()]).toEqual([lib.pt._previousEnvironment, lib.pt._previousBackground, lib.resets()]);
    // and with nothing new to work out, the library's own (which then does nothing heavy)
    setEnvironment(asPt, null);
    expect([mine.own(), mine.resets()]).toEqual([1, 2]);
  });
});
