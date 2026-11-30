// three-gpu-pathtracer has no types for its internals; photoreal.ts owns one of them
declare module "three-gpu-pathtracer/src/uniforms/RenderTarget2DArray.js" {
  import type { RenderTargetOptions, WebGLArrayRenderTarget } from "three";
  export class RenderTarget2DArray extends WebGLArrayRenderTarget {
    constructor(width?: number, height?: number, options?: RenderTargetOptions);
  }
}
// its shaders, for the tests of photoreal.ts's changes to them
declare module "three-gpu-pathtracer/src/materials/pathtracing/PhysicalPathTracingMaterial.js" {
  import type { ShaderMaterial } from "three";
  export class PhysicalPathTracingMaterial extends ShaderMaterial {}
}
declare module "three-gpu-pathtracer/src/materials/fullscreen/BlendMaterial.js" {
  import type { ShaderMaterial } from "three";
  export class BlendMaterial extends ShaderMaterial {}
}
// its blue noise texture (blueNoise.ts makes it from a stored table) and the pieces of its scene generator photoScene.ts
// uses for meshes it can't copy as they are
declare module "three-gpu-pathtracer/src/textures/BlueNoiseTexture.js" {
  import type { DataTexture } from "three";
  export class BlueNoiseTexture extends DataTexture {
    constructor(size?: number, channels?: number);
    size: number;
    channels: number;
    update(): void;
  }
}
declare module "three-gpu-pathtracer/src/core/utils/convertToStaticGeometry.js" {
  import type { BufferGeometry, Mesh } from "three";
  export function convertToStaticGeometry(mesh: Mesh, options?: { applyWorldTransforms?: boolean; attributes?: string[] }, target?: BufferGeometry): BufferGeometry;
}
declare module "three-gpu-pathtracer/src/core/utils/GeometryPreparationUtils.js" {
  import type { BufferGeometry } from "three";
  export function setCommonAttributes(geometry: BufferGeometry, attributes: string[]): void;
  export function updateMaterialIndexAttribute(geometry: BufferGeometry, materials: unknown, allMaterials: unknown[]): void;
}
// what draws the set's cube out flat for the tracer, and the tables it samples the set's light by (photoEnv.ts works
// them out a slice at a time, and its tests hold the two side by side)
declare module "three-gpu-pathtracer/src/utils/CubeToEquirectGenerator.js" {
  import type { CubeTexture, DataTexture, WebGLRenderer } from "three";
  export class CubeToEquirectGenerator {
    constructor(renderer: WebGLRenderer);
    generate(source: CubeTexture, width?: number | null, height?: number | null): DataTexture;
    dispose(): void;
  }
}
declare module "three-gpu-pathtracer/src/uniforms/EquirectHdrInfoUniform.js" {
  import type { DataTexture, Texture } from "three";
  export class EquirectHdrInfoUniform {
    map: Texture;
    marginalWeights: DataTexture;
    conditionalWeights: DataTexture;
    totalSum: number;
    updateFrom(hdr: DataTexture): void;
    dispose(): void;
  }
}
