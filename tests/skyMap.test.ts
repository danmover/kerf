// The sky the model hides from itself and from the floor (src/ui/viewport/render/skyMap.ts): the set's light on a level
// surface by direction (studio.ts skyLight), how the parts and the floor take the map, and the overhang (an arm
// reaching out over the board) worked out as what it is, not as a solid column down to the board.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { lightingPreset, skyLight, type LightingPreset } from "../src/ui/viewport/render/studio";
import { partUniforms, patchPartMaterial } from "../src/ui/viewport/render/partShader";
import { shadowCatcher } from "../src/ui/viewport/render/ground";
import { SKY_PARS } from "../src/ui/viewport/render/skyMap";

const AZ = 64;
const EL = 32;
const sector = (Math.PI * 2) / AZ;
/** the share of the light from above elevation row j, all round */
const allRound = (t: Float32Array, j: number) => {
  let s = 0;
  for (let a = 0; a < AZ; a++) s += t[j * AZ + a] * sector;
  return s;
};

describe("the set's light on a level surface, by direction", () => {
  it("adds up to all of it from the horizon up, and to none from straight up", () => {
    const t = skyLight(lightingPreset("studio"), false, AZ, EL);
    expect(allRound(t, 0)).toBeCloseTo(1, 5);
    expect(allRound(t, EL - 1)).toBeCloseTo(0, 6);
    for (let j = 1; j < EL; j++) expect(allRound(t, j)).toBeLessThanOrEqual(allRound(t, j - 1) + 1e-6);
  });

  it("from an even sky, keeps what lies above each elevation as the cosine has it (cos² of the elevation)", () => {
    const even: LightingPreset = { ...lightingPreset("studio"), sky: { zenith: "#808080", horizon: "#808080", ground: "#808080", i: 1 }, panels: [] };
    const t = skyLight(even, false, AZ, EL);
    for (const j of [0, 8, 16, 24]) {
      const e = (j / (EL - 1)) * (Math.PI / 2);
      expect(allRound(t, j)).toBeCloseTo(Math.cos(e) ** 2, 2);
      // and the same from every side
      expect(t[j * AZ] * Math.PI * 2).toBeCloseTo(Math.cos(e) ** 2, 2);
    }
  });

  it("has the softboxes standing in for the lamps in the whole set and not in the fill light", () => {
    const p = lightingPreset("studio");
    const all = skyLight(p, false, AZ, EL);
    const fill = skyLight(p, true, AZ, EL);
    // the big box overhead: far more of the whole set's light comes from high up
    const high = Math.round((60 / 90) * (EL - 1));
    expect(allRound(all, high)).toBeGreaterThan(allRound(fill, high) * 1.5);
    // the key's box (azimuth -100, 42 up) lights its own side
    const key = p.panels.find((pn) => pn.cast && pn.az === p.key.az)!;
    const a = Math.floor((((key.az % 360) + 360) % 360 / 360) * AZ);
    const at = Math.round((30 / 90) * (EL - 1));
    const opposite = (a + AZ / 2) % AZ;
    expect(all[at * AZ + a]).toBeGreaterThan(all[at * AZ + opposite] * 2);
  });
});

describe("the parts and the floor take the sky map", () => {
  it("parts: on their light from all round, the darker of it and the screen's occlusion", () => {
    const mat = new THREE.MeshPhysicalMaterial();
    patchPartMaterial(mat, partUniforms());
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    const f = shader.fragmentShader;
    expect(f).toContain("float kSkyKept(vec3 nView) {");
    expect(f).toContain("float v = kSkyPart(vKWorld, on);");
    expect(f).toContain("float kAO = min(kScreenAO(), kSkyKept(geometryNormal));");
    expect(f.indexOf("float kSkyPart(")).toBeLessThan(f.indexOf("float kSkyKept("));
    expect(f.indexOf("float kSkyKept(")).toBeLessThan(f.indexOf("float kAO = min("));
    expect(shader.uniforms.tKerfSky).toBeDefined();
    expect(shader.uniforms.tKerfSky2).toBeDefined();
    expect(shader.uniforms.uKerfSkyVP).toBeDefined();
  });

  it("parts: the light the parts below bounce up, in place of the set's own ground there", () => {
    const mat = new THREE.MeshPhysicalMaterial();
    patchPartMaterial(mat, partUniforms());
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    const f = shader.fragmentShader;
    expect(f).toContain("return max(kSetIrradiance(envMapRotation * worldNormal) * envMapIntensity + kGroundBounce(worldNormal, below), vec3(0.0));");
    expect(f).toContain("return PI * share * 0.25 * sum;");
    // counted only where the map's top is below the point: a taller part, or the point's own top, is not seen from it
    expect(f).toContain("sum += (step(kGroundTop(at), z - texel) * on) * (g.rgb - g.a * below);");
    // defined after what it reads, before the fill light that adds it
    expect(f.indexOf("vec2 kSkyAt(")).toBeLessThan(f.indexOf("vec3 kGroundBounce("));
    expect(f.indexOf("vec3 kGroundBounce(")).toBeLessThan(f.indexOf("vec3 kFillIrradiance("));
    // and in a reflection going down, after the set's own
    expect(f.indexOf("radiance *= uEnvBoost;")).toBeLessThan(f.indexOf("radiance = kGroundReflect(radiance, geometryViewDir, geometryNormal, material.roughness);"));
    expect(f.indexOf("vec3 kGroundReflect(")).toBeLessThan(f.indexOf("void main()"));
    expect(shader.uniforms.tKerfGround).toBeDefined();
    expect(shader.uniforms.uKerfGroundOn).toBeDefined();
  });

  it("reads the four nearest texels, each by whether it has a surface at that height", () => {
    // a level surface by a tall part takes its own texels' share, not the tall part's nor the floor's under itself
    expect(SKY_PARS).toContain("float w = (g.x * g.y + 0.02) / (1.0 + off * off / (tol * tol));");
    // the floor by what stands on it, and under a part reaching out over it
    expect(SKY_PARS).toContain("float over = mix(a.r, b.g, step(1e-3, b.r));");
    // no texture read inside a branch: the reads come before kSkyTexel's branches, which read none
    const texel = SKY_PARS.slice(SKY_PARS.indexOf("float kSkyTexel("), SKY_PARS.indexOf("float kSkyPart("));
    expect(texel).not.toMatch(/texelFetch|texture/);
  });

  it("floor: the lamps' shadows and six tenths of the set's light kept off it, as the traced floor has them", () => {
    const { mat } = shadowCatcher();
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.shadow.vertexShader, fragmentShader: THREE.ShaderLib.shadow.fragmentShader };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    expect(shader.vertexShader).toContain("vKWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    expect(shader.fragmentShader).toContain("float kept = kSkyFloor(vKWorld, on);");
    expect(shader.fragmentShader).toContain("return (1.0 - clamp(dark, 0.0, 1.0)) * (1.0 - 0.6 * envOcc);");
    expect(shader.uniforms.tKerfSky).toBeDefined();
    expect(shader.uniforms.tKerfSky2).toBeDefined();
  });
});
