// A clear part (acrylic, polycarbonate, glass) in the view (src/ui/viewport/render/partShader.ts TRANSMISSION_PARS):
// where no part is behind it, it shows the backdrop the picture is laid over, not the white three.js clears its
// see-through picture to (a clear part came out half white). The backdrop's colour on screen is taken back through
// the view's tone map (pipeline.ts COMPOSITE neutral) to the light that comes out as it.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { BEHIND, partUniforms, patchPartMaterial } from "../src/ui/viewport/render/partShader";
import { LIGHTING } from "../src/ui/viewport/render/studio";

function partFragment() {
  const mat = new THREE.MeshPhysicalMaterial();
  patchPartMaterial(mat, partUniforms());
  const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
  return shader;
}

/** pipeline.ts COMPOSITE's neutral, channel for channel */
function neutral([r, g, b]: number[]): number[] {
  const start = 0.8 - 0.04;
  const x = Math.min(r, g, b);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  let c = [r - offset, g - offset, b - offset];
  const peak = Math.max(...c);
  if (peak < start) return c;
  const d = 1 - start;
  const newPeak = 1 - (d * d) / (peak + d - start);
  c = c.map((v) => (v * newPeak) / peak);
  const k = 1 - 1 / (0.15 * (peak - newPeak) + 1);
  return c.map((v) => v + (newPeak - v) * k);
}

/** partShader.ts kUnNeutral, line for line */
function unNeutral(c: number[]): number[] {
  const start = 0.8 - 0.04;
  const peak = Math.max(...c);
  if (peak >= start) {
    const d = 1 - start;
    const was = (d * d) / (1 - Math.min(peak, 0.999)) - d + start;
    const g = 1 - 1 / (0.15 * (was - peak) + 1);
    c = c.map((v) => ((v - peak * g) / (1 - g)) * (was / peak));
  }
  const m = Math.max(Math.min(...c), 0);
  const off = m < 0.04 ? Math.sqrt(m / 6.25) - m : 0.04;
  return c.map((v) => v + off);
}

describe("a clear part in the view", () => {
  it("sees the backdrop where no part is behind it, and the parts where they are", () => {
    const shader = partFragment();
    const f = shader.fragmentShader;
    expect(f).toContain("return kBehind( textureBicubic( transmissionSamplerMap, fragCoord.xy, lod ), fragCoord.xy );");
    // three's clear (white at half, premultiplied) taken out by how much of the texel the parts cover
    expect(f).toContain("float w = clamp( s.a * 2.0 - 1.0, 0.0, 1.0 );");
    expect(f.indexOf("vec4 kBehind(")).toBeLessThan(f.indexOf("vec4 getTransmissionSample("));
    // the backdrop as the composite draws it at that point of the picture
    expect(f).toContain("vec3 bg = mix( uKerfBgBottom, uKerfBgTop, smoothstep( - 0.1, 1.05, uv.y ) ) + uKerfBgGlow.rgb * exp( - dot( q, q ) * 2.6 ) * uKerfBgGlow.a;");
    // a bright backdrop no brighter than 0.8 on screen: the light behind a part stays below the bloom's
    expect(f).toContain("bg = min( bg, vec3( 0.8 ) );");
    expect(Math.max(...unNeutral([0.8, 0.8, 0.8]))).toBeLessThan(0.85);
    for (const [name, u] of [["uKerfBgTop", BEHIND.top], ["uKerfBgBottom", BEHIND.bottom], ["uKerfBgGlow", BEHIND.glow], ["uKerfBgView", BEHIND.view]] as const) expect(shader.uniforms[name]).toBe(u);
  });

  it("takes the backdrop's colour back to the light the tone map turns into it", () => {
    // every set's backdrop, top and bottom, and greys from black to near white
    const colours: number[][] = [];
    for (const l of LIGHTING) for (const hex of [l.backdrop.top, l.backdrop.bottom]) colours.push(new THREE.Color(hex).toArray());
    for (let v = 0; v <= 0.98; v += 0.02) colours.push([v, v, v]);
    for (const c of colours) {
      const back = neutral(unNeutral(c));
      for (let k = 0; k < 3; k++) expect(Math.abs(back[k] - c[k]), `${c} came back ${back}`).toBeLessThan(1e-4);
    }
  });
});
