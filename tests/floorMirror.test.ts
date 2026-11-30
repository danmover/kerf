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
