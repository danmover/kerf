// A result arriving in the 3D view: a front sweeps over the parts with the result's colours behind it and plain grey
// ahead, while streamlines grow along their length with a bright head. The flow and airflow overlays use this (the
// structural results overlay has its own sweep in its shader). Time counts frames drawn, at most 50 ms a frame, so a
// frame held up by a shader compile slows the landing down instead of skipping it.

import * as THREE from "three";

type V3 = [number, number, number];

export class Landing {
  /** the colours' front: lowest along the direction, how far it runs, how far it has got (0 to 1), on */
  readonly reveal = { value: new THREE.Vector4(0, 1, 1, 0) };
  /** the way the front moves, in world space */
  readonly dir = { value: new THREE.Vector3(0, 0, 1) };
  /** streamlines drawn this far along their length (mm), on */
  readonly grow = { value: new THREE.Vector2(0, 0) };
  /** the longest streamline, mm */
  longest = 0;
  private span: [number, number] = [0, 1];
  private run: { t: number; dur: number } | null = null;

  /** The front moves this way over these positions (flat xyz arrays, world space). */
  measure(dir: V3, positions: ArrayLike<number>[]) {
    const d = new THREE.Vector3(...dir);
    if (d.lengthSq() < 1e-12) d.set(0, 0, 1);
    d.normalize();
    this.dir.value.copy(d);
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of positions)
      for (let i = 0; i + 2 < p.length; i += 3) {
        const t = p[i] * d.x + p[i + 1] * d.y + p[i + 2] * d.z;
        if (t < lo) lo = t;
        if (t > hi) hi = t;
      }
    if (lo <= hi) this.span = [lo, hi];
  }

  start(dur: number) {
    this.run = { t: 0, dur };
    const pad = (this.span[1] - this.span[0]) * 0.04 + 0.5;
    this.reveal.value.set(this.span[0] - pad, this.span[1] - this.span[0] + 2 * pad, 0, 1);
    this.grow.value.set(0, 1);
  }

  /** One frame on (dt in seconds); true while it is still landing. */
  step(dt: number): boolean {
    if (!this.run) return false;
    // back on after a still picture (hold)
    this.reveal.value.w = 1;
    this.grow.value.y = 1;
    this.run.t += Math.min(50, Math.max(0, dt * 1000));
    const k = this.run.t / this.run.dur;
    if (k >= 1) {
      this.finish();
      return true;
    }
    const e = 1 - Math.pow(1 - k, 3);
    this.reveal.value.z = Math.min(1, e * 1.25);
    this.grow.value.x = e * (this.longest + 1);
    return true;
  }

  finish() {
    this.run = null;
    this.reveal.value.w = 0;
    this.grow.value.y = 0;
  }

  /** The finished look for a still picture (a capture); the landing carries on from where it was next frame. */
  hold() {
    this.reveal.value.w = 0;
    this.grow.value.y = 0;
  }

  get landing() {
    return this.run !== null;
  }
}

/** The part colours of a result's material arrive behind the landing's front, plain grey ahead of it. */
export function sweepColours(m: THREE.MeshStandardMaterial, l: Landing) {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uReveal = l.reveal;
    shader.uniforms.uRevealDir = l.dir;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nuniform vec3 uRevealDir;\nvarying float vRevealT;")
      .replace("#include <worldpos_vertex>", "#include <worldpos_vertex>\n  vRevealT = dot((modelMatrix * vec4(transformed, 1.0)).xyz, uRevealDir);");
    shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\nuniform vec4 uReveal;\nvarying float vRevealT;").replace(
      "#include <color_fragment>",
      `#include <color_fragment>
  if (uReveal.w > 0.5) {
    float front = uReveal.x + uReveal.y * uReveal.z;
    float band = 0.05 * uReveal.y;
    diffuseColor.rgb = mix(vec3(0.36, 0.38, 0.42), diffuseColor.rgb, smoothstep(front + band, front - band, vRevealT));
  }`,
    );
  };
}

/** Uniforms a streamline shader takes to grow in: pass `vAlong` (mm from the line's start) to the fragment shader. */
export const growUniforms = (l: Landing, size: number) => ({ uGrow: l.grow, uHead: { value: Math.max(4, 0.06 * size) } });

/** The fragment shader's declarations for growing in. */
export const GROW_PARS = /* glsl */ `
        uniform vec2 uGrow;
        uniform float uHead;
        varying float vAlong;`;

/** Growing in, on the fragment's colour `c` and opacity `alpha`: nothing past the front, a bright head at it. */
export const GROW_FRAGMENT = /* glsl */ `
          if (uGrow.y > 0.5) {
            float behind = uGrow.x - vAlong;
            if (behind < 0.0) discard;
            float head = 1.0 - smoothstep(0.0, uHead, behind);
            c = mix(c, vec3(1.0), head * 0.55);
            alpha = max(alpha, head);
          }`;
