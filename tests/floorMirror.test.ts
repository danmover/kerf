// The floor's mirror image (src/ui/viewport/render/ground.ts FloorMirror): drawn at half the view's size while the view
// moves, and at its full size once it stands still, so the floor shows the parts as sharp as the traced floor does.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { FloorMirror } from "../src/ui/viewport/render/ground";

/** Just enough of a renderer to draw into targets: notes which target each draw went to. */
function fakeRenderer() {
  const drawn: (THREE.WebGLRenderTarget | null)[] = [];
  let target: THREE.WebGLRenderTarget | null = null;
  const r = {
    shadowMap: { autoUpdate: true },
    autoClear: true,
    getRenderTarget: () => target,
    setRenderTarget: (t: THREE.WebGLRenderTarget | null) => {
      target = t;
    },
    getClearColor: (c: THREE.Color) => c.set(0),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {
      drawn.push(target);
    },
  };
  return { r: r as unknown as THREE.WebGLRenderer, drawn };
}

describe("the floor's mirror image", () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 4 / 3, 1, 5000);
  camera.position.set(500, -800, 600);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  it("is drawn at half the view's size while it moves, and at its full size, once, when it stands still", () => {
    const { r, drawn } = fakeRenderer();
    const m = new FloorMirror(r);
    m.render(scene, camera, 0, 1, 400, 300);
    const half = drawn[0]!;
    expect([half.width, half.height, half.samples]).toEqual([200, 150, 2]);
    expect(m.full).toBe(false);
    expect(m.uniforms.tMirror.value).toBe(half.texture);

    m.render(scene, camera, 0, 1, 400, 300, true);
    const full = drawn[1]!;
    expect(full).not.toBe(half);
    // drawn once for a still view: no multisampling (the floor's taps smooth its edges)
    expect([full.width, full.height, full.samples]).toEqual([400, 300, 0]);
    expect(m.full).toBe(true);
    expect(m.uniforms.tMirror.value).toBe(full.texture);

    // moving again: back to the half-size image, the same target as before (nothing made anew)
    m.render(scene, camera, 0, 1, 400, 300);
    expect(drawn[2]).toBe(half);
    expect(m.full).toBe(false);
    expect(m.uniforms.tMirror.value).toBe(half.texture);
  });

  it("draws a few dragged parts over the image of the rest kept, once the rest has stood still a frame", () => {
    // (enough of WebGL 2 for a copy of one target into another: copyTarget)
    const g = globalThis as unknown as { WebGL2RenderingContext?: unknown };
    const had = g.WebGL2RenderingContext;
    class GL2 {}
    g.WebGL2RenderingContext = GL2;
    try {
      const { r, drawn } = fakeRenderer();
      const copies: number[] = [];
      const gl = Object.assign(Object.create(GL2.prototype), { READ_FRAMEBUFFER: 1, DRAW_FRAMEBUFFER: 2, COLOR_BUFFER_BIT: 4, DEPTH_BUFFER_BIT: 8, NEAREST: 9, blitFramebuffer: () => copies.push(drawn.length) });
      Object.assign(r, { getContext: () => gl, properties: { get: () => ({ __webglFramebuffer: {} }) }, state: { bindFramebuffer: () => {}, setScissorTest: () => {} } });
      const part = new THREE.Group();
      const seen: boolean[] = [];
      const own = r.render.bind(r);
      r.render = ((s: THREE.Scene, c: THREE.Camera) => {
        seen.push(part.visible);
        own(s, c);
      }) as typeof r.render;
      const moved: number[] = [];
      const dragged = (stamp: number, lit = 0) => ({ groups: [part], stamp, lit, draw: () => moved.push(drawn.length) });
      const m = new FloorMirror(r);
      // the first frame of the drag: drawn whole, into an image without multisampling (one kept is copied back)
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(7));
      const img = drawn[0]!;
      expect([img.width, img.height, img.samples]).toEqual([200, 150, 0]);
      expect(m.uniforms.tMirror.value).toBe(img.texture);
      expect([seen, moved, copies]).toEqual([[true], [], []]);
      // the next: the rest drawn without the part and kept, the part drawn over it
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(7));
      expect([seen, moved, copies]).toEqual([[true, false], [2], [2]]);
      expect(part.visible).toBe(true);
      // and after: the rest put back from the image kept, the part drawn over it, nothing else drawn
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(7));
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(7));
      expect([seen.length, moved, copies]).toEqual([2, [2, 2, 2], [2, 2, 2]]);
      // the rest changed (another stamp), or they are lit anew (the sky map drawn): drawn whole, then kept again
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(8));
      expect([seen.slice(2), moved.length]).toEqual([[true], 3]);
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(8, 1));
      expect([seen.slice(2), moved.length]).toEqual([[true, false], 4]);
      // the view moved: the image kept is of another view
      camera.position.x += 10;
      camera.updateMatrixWorld();
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(8, 1));
      expect(seen.slice(2)).toEqual([true, false, false]);
      // forgotten (other parts dragged): drawn whole first
      m.forget();
      m.render(scene, camera, 0, 1, 400, 300, false, dragged(8, 1));
      expect(seen.slice(5)).toEqual([true]);
      // the drag over: the multisampled half-size image as before
      m.render(scene, camera, 0, 1, 400, 300);
      expect(drawn[drawn.length - 1]!.samples).toBe(2);
      expect(m.uniforms.tMirror.value).toBe(drawn[drawn.length - 1]!.texture);
      m.release();
    } finally {
      g.WebGL2RenderingContext = had;
    }
  });

  it("frees both images when the floor stops mirroring", () => {
    const { r } = fakeRenderer();
    const m = new FloorMirror(r);
    m.render(scene, camera, 0, 1, 400, 300);
    m.render(scene, camera, 0, 1, 400, 300, true);
    m.release();
    expect(m.uniforms.tMirror.value).toBeNull();
    expect(m.ready).toBe(false);
    expect(m.full).toBe(false);
  });
});
