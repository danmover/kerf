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
