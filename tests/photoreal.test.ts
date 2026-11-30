import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appearanceFor, Detail } from "../src/ui/viewport/render/appearance";
import { detailMaps, releaseDetailMaps, ROUGH_MAP_MEAN } from "../src/ui/viewport/render/detailTextures";
import { boxProjected, PART_TEXELS, partRows, patchBlend, patchTracer, photoMaterial, TEXTURE_UNITS, threadMap, threadProjected, TRACER_DEFINES } from "../src/ui/viewport/render/photoreal";
import { LOOK_TEXELS } from "../src/ui/viewport/render/partShader";
import { PhysicalPathTracingMaterial } from "three-gpu-pathtracer/src/materials/pathtracing/PhysicalPathTracingMaterial.js";
import { BlendMaterial } from "three-gpu-pathtracer/src/materials/fullscreen/BlendMaterial.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { threadCode } from "../src/kernel/threadMarks";

function frames(g: THREE.BufferGeometry) {
  const n = g.getAttribute("normal");
  const t = g.getAttribute("tangent");
  const out: { n: THREE.Vector3; t: THREE.Vector3; w: number }[] = [];
  for (let i = 0; i < n.count; i++) out.push({ n: new THREE.Vector3().fromBufferAttribute(n, i), t: new THREE.Vector3(t.getX(i), t.getY(i), t.getZ(i)), w: t.getW(i) });
  return out;
}

describe("photoreal geometry", () => {
  it("unrolls a mesh with UVs in tile units and a tangent frame at every vertex", () => {
    const box = new THREE.BoxGeometry(10, 20, 30);
    const g = boxProjected(box, 2)!;
    expect(g.getIndex()).toBeNull();
    expect(g.getAttribute("position").count).toBe(box.getIndex()!.count);
    for (const f of frames(g)) {
      expect(f.t.length()).toBeCloseTo(1, 5);
      expect(Math.abs(f.t.dot(f.n))).toBeLessThan(1e-5);
      expect(Math.abs(f.w)).toBe(1);
    }
    // a side facing +x maps y to u and z to v: 20 mm across is 10 tiles
    const pos = g.getAttribute("position");
    const uv = g.getAttribute("uv");
    const nor = g.getAttribute("normal");
    for (let i = 0; i < pos.count; i++)
      if (nor.getX(i) > 0.99) {
        expect(uv.getX(i)).toBeCloseTo(pos.getY(i) / 2, 5);
        expect(uv.getY(i)).toBeCloseTo(pos.getZ(i) / 2, 5);
      }
  });

  it("keeps the frame valid where smooth normals run along the projection axis", () => {
    // a sphere's smooth normals point every way, including straight along u
    const g = boxProjected(new THREE.SphereGeometry(5, 24, 16), 1)!;
    for (const f of frames(g)) {
      expect(Number.isFinite(f.t.x + f.t.y + f.t.z)).toBe(true);
      expect(f.t.length()).toBeCloseTo(1, 4);
      expect(Math.abs(f.t.dot(f.n))).toBeLessThan(1e-4);
      // the bitangent the path tracer rebuilds is never degenerate
      expect(new THREE.Vector3().crossVectors(f.n, f.t).length()).toBeGreaterThan(0.99);
    }
  });
});

/** A screw's stand-in: a cylinder along z (radius 3, 10 mm, pitch 1) marked as a thread, and a plain box beside it. */
function screw() {
  const cyl = new THREE.CylinderGeometry(3, 3, 10, 24, 4, true).rotateX(Math.PI / 2).translate(0, 0, 5);
  const code = threadCode({ k: 1, form: "iso", len: 10, pitch: 1 });
  const p = cyl.getAttribute("position");
  const thr = new Float32Array(p.count * 4);
  for (let i = 0; i < p.count; i++) {
    const a = Math.atan2(p.getY(i), p.getX(i));
    thr.set([code, p.getZ(i), Math.cos(a), Math.sin(a)], i * 4);
  }
  cyl.setAttribute("aThread", new THREE.BufferAttribute(thr, 4));
  const box = new THREE.BoxGeometry(4, 4, 4).translate(10, 0, 0);
  box.deleteAttribute("uv");
  box.setAttribute("aThread", new THREE.BufferAttribute(new Float32Array(box.getAttribute("position").count * 4), 4));
  cyl.deleteAttribute("uv");
  return { cyl, box, both: mergeGeometries([cyl, box])! };
}

describe("photoreal threads", () => {
  it("leaves a thread's faces out of the box projection and puts them in the thread's own copy", () => {
    const { cyl, box, both } = screw();
    expect(boxProjected(both, 1)!.getAttribute("position").count).toBe(box.getIndex()!.count);
    expect(threadProjected(both)!.getAttribute("position").count).toBe(cyl.getIndex()!.count);
    // a mesh with no thread has no thread copy, and one all thread has no box copy
    expect(threadProjected(box)).toBeNull();
    expect(boxProjected(cyl, 1)).toBeNull();
  });

  it("maps a thread by its turn and phase, with tangents along the turn and the bitangent up the axis", () => {
    const g = threadProjected(screw().cyl)!;
    const pos = g.getAttribute("position");
    const uv = g.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      // v is the phase in pitches: along the axis, and a pitch a turn
      expect(uv.getY(i) - uv.getX(i)).toBeCloseTo(pos.getZ(i), 4);
    }
    for (let f = 0; f < pos.count; f += 3) {
      // the turn does not jump across a face (the seam falls between faces)
      const us = [0, 1, 2].map((j) => uv.getX(f + j));
      expect(Math.max(...us) - Math.min(...us)).toBeLessThan(0.1);
    }
    for (const fr of frames(g)) {
      expect(fr.t.length()).toBeCloseTo(1, 4);
      expect(Math.abs(fr.t.dot(fr.n))).toBeLessThan(1e-4);
      expect(Math.abs(fr.w)).toBe(1);
      // the bitangent the path tracer rebuilds runs up the axis (+v at a fixed turn)
      const b = new THREE.Vector3().crossVectors(fr.n, fr.t).multiplyScalar(fr.w);
      expect(b.z).toBeGreaterThan(0.9);
    }
  });

  it("draws the ISO profile: flanks at 60 degrees, flat at crest and root", () => {
    const t = threadMap();
    const d = t.image.data as Uint8Array;
    const H = t.image.height;
    const ny = (v: number) => d[(Math.floor(v * H) * 4) * 4 + 1] / 127.5 - 1;
    const nz = (v: number) => d[(Math.floor(v * H) * 4) * 4 + 2] / 127.5 - 1;
    // rising flank leans back (-y), falling flank forward, flats face straight out
    expect(Math.atan2(-ny(0.25), nz(0.25)) * (180 / Math.PI)).toBeCloseTo(60, 0);
    expect(Math.atan2(ny(0.75), nz(0.75)) * (180 / Math.PI)).toBeCloseTo(60, 0);
    expect(ny(0.5)).toBeCloseTo(0, 1);
    expect(ny(0.02)).toBeCloseTo(0, 1);
    expect(threadMap()).toBe(t);
  });
});

describe("photoreal materials", () => {
  it("bakes tileable maps for every kind of surface detail", () => {
    for (const d of [Detail.Layers, Detail.Brushed, Detail.Grain, Detail.Peel, Detail.Weave, Detail.Wood, Detail.Machined]) {
      const m = detailMaps(d)!;
      expect(m, Detail[d]).toBeTruthy();
      expect(m.normal.image.width).toBe(256);
      expect(m.slope).toBeGreaterThan(0);
      expect(m.colorMean).toBeGreaterThan(0.3);
      expect(m.colorMean).toBeLessThanOrEqual(1);
      expect(detailMaps(d)).toBe(m);
    }
    expect(detailMaps(Detail.None)).toBeNull();
    expect(detailMaps(Detail.Weave)!.color).not.toBeNull();
    expect(detailMaps(Detail.Brushed)!.color).toBeNull();
  });

  it("matches the interactive look: same PBR values, detail as maps at the same scale", () => {
    const a = appearanceFor("PLA", "printed", "#2f6fe0");
    const { mat, tile } = photoMaterial(a);
    const maps = detailMaps(a.detail)!;
    expect(tile).toBeCloseTo(maps.cells * a.detailScale, 6);
    expect(mat.normalMap).toBe(maps.normal);
    expect(mat.normalScale.x).toBeCloseTo((a.detailAmp * maps.slope) / tile, 6);
    expect(mat.metalness).toBe(a.metalness);
    if (a.roughVar > 0) expect(mat.roughness).toBeCloseTo(Math.min(1, a.roughness / ROUGH_MAP_MEAN), 6);

    const glass = photoMaterial(appearanceFor("Acrylic", "clear", "#ffffff")).mat;
    expect(glass.transmission).toBe(1);
    expect(glass.side).toBe(THREE.DoubleSide);

    const metal = appearanceFor("Aluminum 6061", "brushed", "#c4c8ce");
    expect(photoMaterial(metal).mat.metalness).toBe(1);
  });
});

describe("photoreal recovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("starts off after a reload, so a GPU that hung in the path tracer isn't sent back in", async () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ photoreal: true, quality: "high" }), setItem: () => undefined, removeItem: () => undefined });
    vi.resetModules();
    const s = (await import("../src/app/settings")).useSettings.getState();
    expect(s.photoreal).toBe(false);
    expect(s.quality).toBe("high");
  });

  it("frees the detail maps' GPU copies and keeps the baked data for next time", () => {
    const m = detailMaps(Detail.Grain)!;
    let freed = 0;
    m.normal.addEventListener("dispose", () => freed++);
    m.rough.addEventListener("dispose", () => freed++);
    releaseDetailMaps();
    expect(freed).toBe(2);
    expect(detailMaps(Detail.Grain)).toBe(m);
    expect(m.normal.image.data.length).toBe(256 * 256 * 4);
  });
});

describe("photoreal floor and image", () => {
  const count = (s: string, part: string) => s.split(part).length - 1;

  it("hooks the floor into the library's path tracer once, and keeps the image premultiplied", () => {
    const src = new PhysicalPathTracingMaterial().fragmentShader;
    const { frag, catcher } = patchTracer(src, true);
    expect(catcher).toBe(true);
    expect(count(frag, "kerfMirrorK = kerfGloss.x")).toBe(1);
    expect(count(frag, "! state.transmissiveRay && ! kerfFloorRay")).toBe(1);
    expect(count(frag, "if ( kerfFloorRay ) break;")).toBe(1);
    expect(count(frag, "gl_FragColor.rgb *= kerfPremult ? opacity : gl_FragColor.a;")).toBe(1);
    expect(count(frag, "bool kerfFloorRay = false;")).toBe(1);
    // the floor's shadow, worked out so it does not lean dark: each lamp once, and the surroundings drawn as their
    // light falls on the floor (more draws than a sample's row holds come from a hash)
    expect(count(frag, "for ( uint l = 0u; l < lights.count; l ++ ) {")).toBe(1);
    expect(count(frag, "float kEnvOcc = kEnvN > 0.0 ? kEnvLost / kEnvN : 0.0;")).toBe(1);
    expect(frag).not.toContain("kKeyLit");
    expect(frag.indexOf("vec4 kerfHash( inout uvec4 v ) {")).toBeLessThan(frag.indexOf("void main() {"));
    expect(frag.indexOf("void main() {")).toBeLessThan(frag.indexOf("kR = kerfHash( kSeed );"));
    // declared before main, used inside it
    expect(frag.indexOf("uniform vec4 kerfGloss;")).toBeLessThan(frag.indexOf("void main() {"));
    expect(frag.indexOf("void main() {")).toBeLessThan(frag.indexOf("kerfMirrorK = kerfGloss.x"));
  });

  it("blends samples as a plain running average", () => {
    const out = patchBlend(new BlendMaterial().fragmentShader);
    expect(out).not.toBeNull();
    expect(out).toContain("gl_FragColor = color1 * invOpacity + color2 * opacity;");
    expect(out).not.toContain("totalAlpha");
  });

  it("leaves a shader it does not know without a floor, still dropping bad samples", () => {
    const { frag, catcher, above } = patchTracer("void main() {\n  gl_FragColor.a *= opacity;\n}", true);
    expect(catcher).toBe(false);
    expect(above).toBe(false);
    expect(frag).toContain("if ( kerfBad( gl_FragColor ) ) discard;");
  });

  it("looks for the lights from the side of each surface they light, whichever way the bounce goes", () => {
    const { frag, above } = patchTracer(new PhysicalPathTracingMaterial().fragmentShader, true);
    expect(above).toBe(true);
    expect(count(frag, "directLightContribution( - ray.direction, surf, state, hitPoint );")).toBe(0);
    expect(count(frag, "directLightContribution( - ray.direction, surf, state, isBelowSurface ? stepRayOrigin( ray.origin, ray.direction, surf.faceNormal, surfaceHit.dist ) : hitPoint );")).toBe(1);
    // after the side it goes is known
    expect(frag.indexOf("bool isBelowSurface =")).toBeLessThan(frag.indexOf("directLightContribution( - ray.direction"));
    // the bounce itself still leaves from the side it goes to
    expect(count(frag, "ray.origin = hitPoint;")).toBe(1);
  });
});

/**
 * The textures a fragment shader reads, as its compiler counts them against MAX_TEXTURE_IMAGE_UNITS: each sampler still
 * named after the preprocessor (#if and #define with the given defines) somewhere past its declaration, a struct
 * uniform's samplers each (all of them where the struct is handed on whole), an array's elements each.
 */
function textureUnits(src: string, defines: Record<string, unknown>): string[] {
  const defs = new Map<string, string>(Object.entries(defines).map(([k, v]) => [k, String(v === true ? 1 : v === false ? 0 : v)]));
  const test = (expr: string) => {
    const e = expr
      .replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (_, a, b) => (defs.has(a ?? b) ? "1" : "0"))
      .replace(/\b[A-Za-z_]\w*\b/g, (w) => (defs.has(w) && /^[\d.\s()+\-*/<>=!&|]+$/.test(defs.get(w)!) ? defs.get(w)! : "0"));
    return !!new Function(`return (${e});`)();
  };
  const stack: { on: boolean; taken: boolean }[] = [];
  const code: string[] = [];
  // (comments out first)
  for (const raw of src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").split("\n")) {
    const t = raw.trim();
    let m: RegExpExecArray | null;
    const live = stack.every((s) => s.on);
    if ((m = /^#\s*if(n?)def\s+(\w+)/.exec(t))) { const c = live && defs.has(m[2]) !== (m[1] === "n"); stack.push({ on: c, taken: c || !live }); continue; }
    if ((m = /^#\s*if\s+(.*)$/.exec(t))) { const c = live && test(m[1]); stack.push({ on: c, taken: c || !live }); continue; }
    if ((m = /^#\s*elif\s+(.*)$/.exec(t))) { const s = stack[stack.length - 1]; s.on = !s.taken && test(m[1]); s.taken ||= s.on; continue; }
    if (/^#\s*else\b/.test(t)) { const s = stack[stack.length - 1]; s.on = !s.taken; s.taken = true; continue; }
    if (/^#\s*endif\b/.test(t)) { stack.pop(); continue; }
    if (!live) continue;
    if ((m = /^#\s*define\s+(\w+)(?:\s+(.*))?$/.exec(t))) { defs.set(m[1], (m[2] ?? "").trim()); continue; }
    if ((m = /^#\s*undef\s+(\w+)/.exec(t))) { defs.delete(m[1]); continue; }
    if (t.startsWith("#")) continue;
    // a name defined as another name stands for it from here on
    code.push(raw.replace(/\b[A-Za-z_]\w*\b/g, (w) => (defs.has(w) && /^[A-Za-z_]\w*$/.test(defs.get(w)!) ? defs.get(w)! : w)));
  }
  const text = code.join("\n");
  const SAMPLER = /^[iu]?sampler(?:2D|3D|Cube|2DArray|2DShadow|2DArrayShadow|CubeShadow)$/;
  const structs = new Map<string, string[]>();
  for (const m of text.matchAll(/struct\s+(\w+)\s*\{([^}]*)\}/g)) {
    const members: string[] = [];
    for (const d of m[2].split(";")) {
      const w = d.trim().split(/\s+/).filter((x) => !/^(highp|mediump|lowp)$/.test(x));
      if (w.length >= 2 && SAMPLER.test(w[0])) members.push(w[1]);
    }
    structs.set(m[1], members);
  }
  const used: string[] = [];
  for (const m of text.matchAll(/uniform\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*;/g)) {
    const [decl, type, name, size] = m;
    const rest = text.slice(0, m.index) + text.slice(m.index + decl.length);
    const n = size ? Number(size) : 1;
    if (SAMPLER.test(type)) {
      if (new RegExp(`\\b${name}\\b`).test(rest)) for (let i = 0; i < n; i++) used.push(name);
    } else if (structs.get(type)?.length) {
      const whole = new RegExp(`\\b${name}\\b(?!\\s*\\.)`).test(rest);
      for (const f of structs.get(type)!) if (whole || new RegExp(`\\b${name}\\s*\\.\\s*${f}\\b`).test(rest)) for (let i = 0; i < n; i++) used.push(`${name}.${f}`);
    }
  }
  return used;
}

describe("photoreal on every graphics card", () => {
  it("reads no more textures than every WebGL 2 card has (Direct3D's 16 on Windows)", () => {
    const m = new PhysicalPathTracingMaterial();
    const defines = { ...m.defines, ...TRACER_DEFINES };
    // the count sees the library's own textures (15 of them, with the IES profiles)
    const own = textureUnits(m.fragmentShader, defines);
    expect(own).toContain("iesProfiles");
    expect(own).toContain("bvh.bvhContents");
    expect(own).toContain("envMapInfo.conditionalWeights");
    // with Kerf's changes: its two (the parts' table and the finishes' noise) in, the IES profiles out
    const units = textureUnits(patchTracer(m.fragmentShader, true).frag, defines);
    expect(units).toContain("kerfRows");
    expect(units).toContain("tNoise");
    expect(units).not.toContain("iesProfiles");
    expect(units.length, units.join(", ")).toBeLessThanOrEqual(TEXTURE_UNITS);
    expect(TEXTURE_UNITS).toBe(16);
  });
});

describe("photoreal marks: each part's finish drawn by the view's own code", () => {
  const count = (s: string, part: string) => s.split(part).length - 1;

  it("hooks the marks in once, after the surface is known and before it scatters light", () => {
    const { frag, marks } = patchTracer(new PhysicalPathTracingMaterial().fragmentShader, true);
    expect(marks).toBe(true);
    expect(count(frag, "vec3 kDetail(vec3 p, vec3 n) {")).toBe(1);
    expect(count(frag, "vec3 kMake(vec3 p, vec3 n) {")).toBe(1);
    expect(count(frag, "kerfSurface( surfaceHit, ray.direction, kerfPathLen, state.accumulatedRoughness, state.depth, surf );")).toBe(1);
    expect(frag.indexOf("kerfSurface( surfaceHit")).toBeLessThan(frag.indexOf("scatterRec = bsdfSample( - ray.direction, surf );"));
    expect(frag.indexOf("void kerfSurface(")).toBeLessThan(frag.indexOf("void main() {"));
    // its looks counted by a uniform: no compiler can copy the marks' code out once for each
    expect(count(frag, "for (int k = 0; k < kerfLooks; k++) {")).toBe(1);
    // the path's length counts every surface met, the floor's too
    expect(frag.indexOf("kerfPathLen += surfaceHit.dist;")).toBeLessThan(frag.indexOf("if ( material.matte && state.firstRay ) {"));
  });

  it("makes the set's light off each part as strong as its look has it, both ways that light is found", () => {
    const { frag, boost } = patchTracer(new PhysicalPathTracingMaterial().fragmentShader, true);
    expect(boost).toBe(true);
    expect(count(frag, "float kerfBoost = 1.0;")).toBe(1);
    // declared before the first function that uses it
    expect(frag.indexOf("float kerfBoost = 1.0;")).toBeLessThan(frag.indexOf("vec3 directLightContribution("));
    expect(count(frag, "result = attenuatedColor * environmentIntensity * kerfBoost * envColor *")).toBe(1);
    expect(count(frag, "gl_FragColor.rgb += environmentIntensity * kerfBoost * envColor * state.throughputColor * misWeight;")).toBe(1);
    expect(count(frag, "kerfBoost = row > 0 ? texelFetch(kerfRows, r, 0).w : 1.0;")).toBe(1);
  });

  it("keeps each vertex's point in its part's own frame in the colour", () => {
    const box = new THREE.BoxGeometry(10, 20, 30);
    const g = boxProjected(box, 2)!;
    const pos = g.getAttribute("position");
    const col = g.getAttribute("color");
    expect(col.itemSize).toBe(4);
    for (let i = 0; i < pos.count; i++) {
      expect([col.getX(i), col.getY(i), col.getZ(i), col.getW(i)]).toEqual([pos.getX(i), pos.getY(i), pos.getZ(i), 0]);
    }
  });

  it("numbers each copy's vertices with its row, and lays the row out as the tracer reads it", () => {
    // two copies of a triangle, merged: the first with a look row, the second without
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(18), 3));
    g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(24).fill(1), 4));
    g.setIndex([0, 1, 2, 3, 4, 5]);
    const row = new Float32Array(LOOK_TEXELS * 4).map((_, i) => i);
    // turned a quarter about Z and moved: its X axis points along the world's Y
    const matrix = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(5, 6, 7);
    const data = partRows(g, [
      { row, matrix, triStart: 0, tris: 1 },
      { row: null, matrix: new THREE.Matrix4(), triStart: 1, tris: 1 },
    ])!;
    const col = g.getAttribute("color");
    expect([0, 1, 2].map((i) => col.getW(i))).toEqual([1, 1, 1]);
    expect([3, 4, 5].map((i) => col.getW(i))).toEqual([0, 0, 0]);
    expect(data.length).toBe(3 * PART_TEXELS * 4);
    const o = PART_TEXELS * 4;
    // the turn into the part's frame, by columns: a world direction along Y is the part's X
    const toPart = new THREE.Matrix3().set(data[o], data[o + 4], data[o + 8], data[o + 1], data[o + 5], data[o + 9], data[o + 2], data[o + 6], data[o + 10]);
    const v = new THREE.Vector3(0, 1, 0).applyMatrix3(toPart);
    expect(v.x).toBeCloseTo(1, 6);
    expect(v.y).toBeCloseTo(0, 6);
    expect(v.z).toBeCloseTo(0, 6);
    // how strongly it reflects the set, its look's envBoost
    expect(data[o + 3]).toBe(row[15]);
    // then the look's marks: its texels 4 to 9 (detail, tints, plies, make, box)
    expect(Array.from(data.subarray(o + 12, o + 36))).toEqual(Array.from(row.subarray(16, 40)));
    // row 2, the copy without a look, is left empty
    expect(Array.from(data.subarray(2 * o)).every((x) => x === 0)).toBe(true);
  });
});
