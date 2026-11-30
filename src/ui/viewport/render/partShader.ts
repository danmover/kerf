// Shader additions for part materials, patched into three's physical
// material: procedural surface detail in part coordinates (bump, roughness
// and colour variation), the dissolve used when a part is rebuilt, the scan
// glow of the build-in reveal (along the way the part is printed or cut),
// a flash for parts that just changed (on the surfaces that changed, when the
// view can tell them apart) and the front that sweeps the change through the
// part, the ripple that runs out from a click, and the pulse of a check that
// just failed. The part's edges get the outline that traces itself in.

import * as THREE from "three";
import { GROUND_PARS, SKY_PARS, groundUniforms, skyUniforms } from "./skyMap";
import { IRR_H, IRR_W } from "./studio";
import { Detail, Make, type Appearance } from "./appearance";

export interface PartUniforms {
  /** kind, amplitude (mm), period (mm), roughness variation */
  uDetail: { value: THREE.Vector4 };
  uTint2: { value: THREE.Color };
  uTintAmt: { value: number };
  /** 0 = solid, 1 = fully dissolved */
  uDissolve: { value: number };
  /** noise frequency for the dissolve, 1/mm */
  uNoiseScale: { value: number };
  /** HDR colour of glows (dissolve edge, scan line, flash) */
  uGlow: { value: THREE.Color };
  /** scan reveal: on (0/1), where the fill has reached along uScanDir (world), band height */
  uScan: { value: THREE.Vector3 };
  /** the way the reveal fills (world, unit), and the pitch of the layer lines in its band (0: none), mm */
  uScanDir: { value: THREE.Vector4 };
  uFlash: { value: number };
  /** extra strength for environment reflections (metals read brighter) */
  uEnvBoost: { value: number };
  /** plywood: the part's thin axis (0 x, 1 y, 2 z), its grain axis, where the plies start along the thin axis and each ply's thickness (0: faces only) */
  uPly: { value: THREE.Vector4 };
  /** 1 when the part's mesh has threads to draw on their stand-in cylinders (its aThread attribute) */
  uThreads: { value: number };
  /**
   * A rebuilt part, told apart from its old shape: x is 0 when off, 1 for the new mesh (it glows only where it differs
   * from the old one) and 2 for the old one (dropped where the new one matches it, dissolving elsewhere); y is how
   * far apart two meshes of one surface can be, mm
   */
  uChange: { value: THREE.Vector4 };
  /** the other mesh's depth as the view sees it (see ChangeDepth in scene.ts) */
  tChange: { value: THREE.Texture | null };
  /** 1 / its width, 1 / its height, the camera's near and far */
  uChangeView: { value: THREE.Vector4 };
  /** the click ripple: where it started (world) and how far it has run, mm */
  uRipple: { value: THREE.Vector4 };
  /** its strength (0: none) and the ring's width, mm */
  uRippleAmt: { value: THREE.Vector2 };
  /** the front a change sweeps through the part with (see editSweep.ts): where it starts (world) and 0 off, 1 across, 2 out from there */
  uSweep: { value: THREE.Vector4 };
  /** the way it runs (world, unit) and how far, mm */
  uSweepDir: { value: THREE.Vector4 };
  /** how far it has run (0 to 1) and the width of its glowing band, as a part of the run */
  uSweepFront: { value: THREE.Vector2 };
  /** the outline drawing itself in (edges only): how far (0 to 1), on (0/1), and where the fill starts and how far it runs along uScanDir */
  uTrace: { value: THREE.Vector4 };
  /** a check's result landing on the part: its colour (HDR) and strength */
  uPulse: { value: THREE.Vector4 };
  /** how round the part's edges are, mm (its rounded-edge bands, see bevel.ts; 0: sharp) */
  uBevelR: { value: number };
  /** shared by every part: the size of a pixel per mm of distance from the camera, and the fewest pixels a round is drawn across */
  uBevelPx: { value: THREE.Vector2 };
  /** how the part was made (Make), and that process's value (FDM layer height, mm; 0 for its default) */
  uMake: { value: THREE.Vector2 };
  /** the part's box in its own frame: where it sat on the build plate, its lathe axis, its parting line */
  uKBox0: { value: THREE.Vector3 };
  uKBox1: { value: THREE.Vector3 };
  /** shared by every part: the diffuse light the set gives a surface, by facing (FILL_IRR) */
  tFillIrr: { value: THREE.Texture };
  /** shared by every part: the block of random values the finishes' noise is read from (noiseValues) */
  tNoise: { value: THREE.Data3DTexture | null };
  /** shared by every part: the looks of the lots of copies drawn together, a row each (LOOK_ROWS) */
  tKRows: { value: THREE.DataTexture | null };
}

/** One for all parts (see PartUniforms.uBevelPx): the view sets it when its size or lens changes. */
export const BEVEL_PX = { value: new THREE.Vector2(0.002, 0.7) };

/**
 * One for all parts: the diffuse light from the set without the panels that light the model through shadow-casting
 * lights. Off (uFillOn 0) the whole environment lights it, as three.js does.
 */
export const FILL_ENV = { value: null as THREE.Texture | null };
export const FILL_ON = { value: 0 };

/**
 * One for all parts: the diffuse light the set gives a surface, by facing (studio.ts setIrradianceMap, written in with
 * setFillIrradiance: the fill light, or the whole set's where it has no shadow-casting panels), summed through the
 * cosine as the path tracer sums it. Half floats, which every graphics card filters.
 */
const FILL_IRR_DATA = new Uint16Array(IRR_W * IRR_H * 4);
export const FILL_IRR = {
  value: (() => {
    const t = new THREE.DataTexture(FILL_IRR_DATA, IRR_W, IRR_H, THREE.RGBAFormat, THREE.HalfFloatType);
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    // round the azimuth it wraps; from pole to pole it stops
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    return t;
  })(),
};

/** Writes a set's irradiance map (studio.ts setIrradianceMap) into FILL_IRR. */
export function setFillIrradiance(map: Float32Array) {
  for (let k = 0; k < FILL_IRR_DATA.length; k++) FILL_IRR_DATA[k] = THREE.DataUtils.toHalfFloat(map[k] ?? 0);
  FILL_IRR.value.needsUpdate = true;
}

/**
 * One for all parts: for each shadow-casting lamp, in the order three.js takes the lights (the shadow-casting ones
 * first, as the scene has them: the key, then the set's casters), the share of its light at this sample that is the
 * lamp's own rather than its softbox's: 1 where the sample stands it on its own disc, 0 on its softbox, its own share
 * at the middle (studio.ts LampShape). The softboxes are in the set the parts' reflections come from: a smooth finish
 * takes a lamp's highlight only for the lamp's own share (the reflection has the softbox, shape and all), a rough one
 * all of it, the reflection's blur having next to none of its long tail (see kBoxGloss). The view sets it before each
 * draw of its scene and puts it back to all 1 after (any other scene's lights are all lamp).
 */
export const LAMP_GLOSS = { value: new THREE.Vector4(1, 1, 1, 1) };

/**
 * The view's ambient occlusion as the last sample of its picture left it (pipeline.ts), which the parts take on their
 * light from all round and their reflections, not on the lamps' light: the texture, the turn from the world to where
 * that sample had each point, and how strongly (0: not at all; the pipeline then lays it over the whole picture).
 */
export const SCREEN_AO = { tex: { value: null as THREE.Texture | null }, vp: { value: new THREE.Matrix4() }, amount: { value: 0 } };
/**
 * What the view shows behind a clear part where no part is behind it: the backdrop the picture is laid over
 * (pipeline.ts COMPOSITE: its colours at the top and the bottom, its glow and how much of it; `view` x the picture's
 * width over its height, y one over its exposure, z 1 once a view's sample has set them). three.js clears what a clear
 * part sees through to white where nothing is drawn, so a clear part came out half white.
 */
export const BEHIND = { top: { value: new THREE.Color() }, bottom: { value: new THREE.Color() }, glow: { value: new THREE.Vector4() }, view: { value: new THREE.Vector4(1, 1, 0, 0) } };
/** What the parts write in the stencil where they are drawn: the view's occlusion is laid over the rest of the picture alone. */
export const PART_STENCIL = 1;
/** What the backdrop's floor (the shadow catcher, ground.ts) writes in the stencil: it takes no occlusion overlay either. */
export const FLOOR_STENCIL = 2;

/**
 * One for all parts: the looks of the lots of copies drawn together (render/batches.ts), a row of LOOK_TEXELS texels
 * each (writeLook). A lot's copies carry their row in their instance colour (its red, less one), and the shader takes
 * their look from that row (kTakeLook) rather than from its material's uniforms. Every lot can then be drawn with one
 * material, whose hundred-odd uniforms three.js sends once in a pass instead of again at every lot's draw. Row 0 is
 * nobody's: a part drawn on its own has a white instance colour and its own look, from its material.
 */
export const LOOK_ROWS = { value: null as THREE.DataTexture | null };
/** texels (four numbers each) in a look's row */
export const LOOK_TEXELS = 10;

/**
 * Write a part's look as its own material draws it (its values and Kerf's uniforms, as three.js sends them: a sheen's
 * colour by its strength, a layer that is not there as none) into `d` from `o`, laid out as kTakeLook reads a row.
 */
export function writeLook(d: Float32Array, o: number, mat: THREE.MeshPhysicalMaterial, u: PartUniforms) {
  const c = mat.color;
  const sheen = mat.sheen > 0 ? mat.sheen : 0;
  const s = mat.sheenColor;
  const aniso = mat.anisotropy > 0 ? mat.anisotropy : 0;
  const coat = mat.clearcoat > 0;
  const t = u.uTint2.value;
  // 0: colour, metalness
  d[o] = c.r;
  d[o + 1] = c.g;
  d[o + 2] = c.b;
  d[o + 3] = mat.metalness;
  // 1: roughness, clear coat and its roughness, the sheen's roughness
  d[o + 4] = mat.roughness;
  d[o + 5] = coat ? mat.clearcoat : 0;
  d[o + 6] = coat ? mat.clearcoatRoughness : 0;
  d[o + 7] = mat.sheenRoughness;
  // 2: the sheen's colour (by its strength), the index of refraction
  d[o + 8] = s.r * sheen;
  d[o + 9] = s.g * sheen;
  d[o + 10] = s.b * sheen;
  d[o + 11] = mat.ior;
  // 3: the specular strength, the grain's stretch (anisotropyVector), the environment's extra strength
  d[o + 12] = mat.specularIntensity;
  const turn = mat.anisotropyRotation ?? 0;
  d[o + 13] = aniso * Math.cos(turn);
  d[o + 14] = aniso * Math.sin(turn);
  d[o + 15] = u.uEnvBoost.value;
  // 4: the finish's detail
  u.uDetail.value.toArray(d, o + 16);
  // 5: its second tint and how much
  d[o + 20] = t.r;
  d[o + 21] = t.g;
  d[o + 22] = t.b;
  d[o + 23] = u.uTintAmt.value;
  // 6: plywood's plies
  u.uPly.value.toArray(d, o + 24);
  // 7: how it was made, the noise's scale, threads
  d[o + 28] = u.uMake.value.x;
  d[o + 29] = u.uMake.value.y;
  d[o + 30] = u.uNoiseScale.value;
  d[o + 31] = u.uThreads.value;
  // 8: its box's low corner, its rounds' radius (read by the vertex shader too)
  u.uKBox0.value.toArray(d, o + 32);
  d[o + 35] = u.uBevelR.value;
  // 9: its box's high corner
  u.uKBox1.value.toArray(d, o + 36);
  d[o + 39] = 0;
}

/** three's uniforms a part's look sets: the shader reads them from the lot's row when a copy has one (kTakeLook) */
const LOOK_THREE: [string, string][] = [
  ["vec3", "diffuse"],
  ["float", "roughness"],
  ["float", "metalness"],
  ["float", "ior"],
  ["float", "specularIntensity"],
  ["float", "clearcoat"],
  ["float", "clearcoatRoughness"],
  ["vec3", "sheenColor"],
  ["float", "sheenRoughness"],
  ["vec2", "anisotropyVector"],
];
/** and Kerf's */
const LOOK_KERF = ["uDetail", "uTint2", "uTintAmt", "uNoiseScale", "uEnvBoost", "uPly", "uThreads", "uMake", "uKBox0", "uKBox1"] as const;

/** Set BEVEL_PX for a perspective camera drawing `heightPx` device pixels high. */
export function setBevelPixel(camera: THREE.PerspectiveCamera, heightPx: number) {
  BEVEL_PX.value.x = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / Math.max(1, heightPx * camera.zoom);
}

export function partUniforms(): PartUniforms {
  NOISE_TEX.value ??= noiseTexture();
  return {
    uDetail: { value: new THREE.Vector4() },
    uTint2: { value: new THREE.Color() },
    uTintAmt: { value: 0 },
    uDissolve: { value: 0 },
    uNoiseScale: { value: 0.1 },
    uGlow: { value: new THREE.Color(0x6d8bff).multiplyScalar(2.2) },
    uScan: { value: new THREE.Vector3() },
    uScanDir: { value: new THREE.Vector4(0, 0, 1, 0) },
    uFlash: { value: 0 },
    uEnvBoost: { value: 1 },
    uPly: { value: new THREE.Vector4(2, 0, 0, 0) },
    uThreads: { value: 0 },
    uChange: { value: new THREE.Vector4() },
    tChange: { value: null },
    uChangeView: { value: new THREE.Vector4(1, 1, 1, 1000) },
    uRipple: { value: new THREE.Vector4() },
    uRippleAmt: { value: new THREE.Vector2(0, 1) },
    uSweep: { value: new THREE.Vector4() },
    uSweepDir: { value: new THREE.Vector4(0, 0, 1, 1) },
    uSweepFront: { value: new THREE.Vector2(0, 0.12) },
    uTrace: { value: new THREE.Vector4() },
    uPulse: { value: new THREE.Vector4() },
    uBevelR: { value: 0 },
    uBevelPx: BEVEL_PX,
    uMake: { value: new THREE.Vector2() },
    uKBox0: { value: new THREE.Vector3(-1, -1, -1) },
    uKBox1: { value: new THREE.Vector3(1, 1, 1) },
    tFillIrr: FILL_IRR,
    tNoise: NOISE_TEX,
    tKRows: LOOK_ROWS,
  };
}

/**
 * Where a plywood part's plies run, from its box in its own frame: the
 * thinnest side is the sheet's thickness, split into an odd number of plies
 * about 1.35 mm each (3 mm: 3, 9 mm: 7, 18 mm: 13), and the grain runs along
 * the longest side. Returns the uPly value.
 */
export function plyLayout(min: [number, number, number], max: [number, number, number]): [number, number, number, number] {
  const size = [0, 1, 2].map((k) => max[k] - min[k]);
  const thin = size.indexOf(Math.min(...size));
  const others = [0, 1, 2].filter((k) => k !== thin);
  const grain = size[others[0]] >= size[others[1]] ? others[0] : others[1];
  const t = size[thin];
  let n = Math.max(3, Math.round(t / 1.35));
  if (n % 2 === 0) n += 1;
  return [thin, grain, min[thin], t > 0 ? t / n : 0];
}

/** How many cells the noise's block of values is along each side (a power of two: a place is found in it by its low bits). */
export const NOISE_N = 64;

/**
 * kHash below, as the graphics card works it out in single precision: the random value at a corner of the noise's
 * grid.
 */
export function noiseHash(x: number, y: number, z: number): number {
  const f = Math.fround;
  const part = (v: number, add: number) => {
    const t = f(f(v * f(0.3183099)) + f(add));
    return f(f(t - Math.floor(t)) * 17);
  };
  const px = part(x, 0.71);
  const py = part(y, 0.113);
  const pz = part(z, 0.419);
  const v = f(f(f(px * py) * pz) * f(f(px + py) + pz));
  return f(v - Math.floor(v));
}

/**
 * The block of random values the finishes' noise is read from: NOISE_N cells a side, repeating. Each cell holds the
 * values at four of its corners (itself, the next along x, the next along y, the next along both), so a point's eight
 * corners are two reads: its cell and the one above it.
 */
export function noiseValues(): Uint8Array<ArrayBuffer> {
  const n = NOISE_N;
  const at = new Uint8Array(n * n * n);
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) at[(z * n + y) * n + x] = Math.round(noiseHash(x, y, z) * 255);
  const data = new Uint8Array(n * n * n * 4);
  const m = n - 1;
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const o = ((z * n + y) * n + x) * 4;
        const x1 = (x + 1) & m;
        const y1 = (y + 1) & m;
        data[o] = at[(z * n + y) * n + x];
        data[o + 1] = at[(z * n + y) * n + x1];
        data[o + 2] = at[(z * n + y1) * n + x];
        data[o + 3] = at[(z * n + y1) * n + x1];
      }
    }
  }
  return data;
}

/** One for all parts: the noise's block of values (noiseValues), made when the first part's material is. */
export const NOISE_TEX = { value: null as THREE.Data3DTexture | null };

/** The noise's block of values (NOISE_TEX), made now if no part has made it yet. */
export function noiseBlock(): THREE.Data3DTexture {
  return (NOISE_TEX.value ??= noiseTexture());
}

function noiseTexture(): THREE.Data3DTexture {
  const t = new THREE.Data3DTexture(noiseValues(), NOISE_N, NOISE_N, NOISE_N);
  t.format = THREE.RGBAFormat;
  t.type = THREE.UnsignedByteType;
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

// The noise the finishes are made of: a random value at every corner of a grid of whole numbers, blended between.
// The corners' values are read from a block of them (tNoise, see noiseValues), four to a read. They were worked out
// here with kHash, eight to a call, and with some 26 calls in a part's shader that was two thirds of what Direct3D's
// compiler took over it (1.3 s of 1.9 s on an RX 7800 XT). The reads name their cell and level themselves
// (texelFetch), so they are no trouble inside a branch.
export const NOISE = /* glsl */ `
uniform highp sampler3D tNoise;
float kHash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float kNoise(vec3 x) {
  vec3 fl = floor(x);
  vec3 f = x - fl;
  f = f * f * (3.0 - 2.0 * f);
  ivec3 i = ivec3(fl) & ${NOISE_N - 1};
  // (x, y), (x + 1, y), (x, y + 1), (x + 1, y + 1) of this level and the next, blended between the levels first
  vec4 c = mix(texelFetch(tNoise, i, 0), texelFetch(tNoise, ivec3(i.xy, (i.z + 1) & ${NOISE_N - 1}), 0), f.z);
  vec2 d = mix(c.xz, c.yw, f.x);
  return mix(d.x, d.y, f.y);
}
// kNoise with how fast it changes along x and y: (value, d/dx, d/dy)
vec3 kNoiseG(vec3 x) {
  vec3 fl = floor(x);
  vec3 f = x - fl;
  vec3 u = f * f * (3.0 - 2.0 * f);
  vec3 du = 6.0 * f * (1.0 - f);
  ivec3 i = ivec3(fl) & ${NOISE_N - 1};
  vec4 c = mix(texelFetch(tNoise, i, 0), texelFetch(tNoise, ivec3(i.xy, (i.z + 1) & ${NOISE_N - 1}), 0), u.z);
  vec2 d = mix(c.xz, c.yw, u.x);
  // along x: the far corners less the near ones; along y the same
  float sx = mix(c.y - c.x, c.w - c.z, u.y);
  float sy = d.y - d.x;
  return vec3(mix(d.x, d.y, u.y), sx * du.x, sy * du.y);
}
`;

/**
 * A thread drawn on the plain cylinder that stands in for it (see src/kernel/threadMarks.ts). Per vertex, aThread
 * holds: x = hand × (form × 65536 + starts × 4096 + turns), the same over the whole face; y = pitches along the axis
 * from the thread's start; zw = the cosine and sine of the angle round the axis, times the pitch. Returns the thread's
 * height in mm (for the bump) and how deep in a root the point is (for a little shade); zero off a thread, and fading
 * to zero where a pitch gets narrower than about two pixels.
 */
const THREAD = /* glsl */ `
vec2 kThread() {
  float ax = abs(vThreadCode);
  float on = step(0.5, ax);
  float form = floor(ax / 65536.0);
  float starts = floor((ax - form * 65536.0) / 4096.0);
  float turns = ax - form * 65536.0 - starts * 4096.0;
  vec2 cs = on > 0.5 ? vThread.yz : vec2(1.0, 0.0);
  float P = max(length(cs), 1e-4);
  float ph = vThread.x + sign(vThreadCode) * starts * atan(cs.y, cs.x) * 0.15915494;
  float fw = kThW.x + starts * (kThW.y + kThW.z) / (P * 6.2831853);
  float fade = on * (1.0 - smoothstep(0.22, 0.5, fw));
  // only between the thread's ends: a plain shank on the same axis stays plain
  float inside = step(-0.02, vThread.x) * step(vThread.x, turns + 0.02);
  float tri = 1.0 - abs(2.0 * fract(ph) - 1.0);
  // the flats at crest and root, as parts of a pitch: ISO 1/8 and 1/4, trapezoid and buttress wider, square nearly all
  vec2 flats = form < 0.5 ? vec2(0.125, 0.25) : form < 1.5 ? vec2(0.37, 0.37) : form < 2.5 ? vec2(0.47, 0.47) : vec2(0.15, 0.2);
  float prof = clamp((tri - flats.y) / max(1e-3, 1.0 - flats.x - flats.y), 0.0, 1.0);
  float depth = (form < 0.5 ? 0.541 : form < 2.5 ? 0.5 : 0.6) * P;
  float k = fade * inside;
  return vec2(prof * depth * k, (1.0 - prof) * k);
}
`;

/**
 * The marks on a part's surface: its finish's (kDetail) and those of how it was made (kMake). Drawn by the parts'
 * shader and by the photoreal path tracer (photoreal.ts) alike, from the same code. They read uDetail, uMake, uKBox0,
 * uKBox1, uPly, kFw, kW, kGrain and kShade, and the noise (NOISE), which each shader declares and sets.
 */
export const MARKS = /* glsl */ `// x: height (mm), y: pull toward the second tint, z: roughness change
vec3 kDetail(vec3 p, vec3 n) {
  int kind = int(uDetail.x + 0.5);
  float amp = uDetail.y;
  float sc = max(uDetail.z, 1e-4);
  float rv = uDetail.w;
  vec3 an = abs(n);
  if (kind == ${Detail.Layers}) {
    // FDM layer lines, printed along the part's Z
    if (uMake.y > 0.0) sc = uMake.y;
    if (n.z < -0.97 && p.z < uKBox0.z + sc * 0.5) {
      // the face that lay on the textured build plate: a fine pebbled grain, duller than the rest
      vec3 g = p / 0.11;
      float gfade = 1.0 - smoothstep(0.35, 0.9, length(kFw) / 0.11);
      float pe = kNoise(g) * 0.6 + kNoise(g * 2.3 + 5.1) * 0.4;
      return vec3(amp * 0.6 * pe * gfade, 0.15 * (1.0 - pe) * gfade, 0.12 + (pe - 0.5) * rv * gfade);
    }
    float q = p.z / sc;
    float fade = 1.0 - smoothstep(0.3, 0.75, kFw.z / sc);
    float w = 0.5 + 0.5 * cos(6.2831853 * q);
    w = clamp(w + (kNoise(vec3(p.xy * 0.35, floor(q))) - 0.5) * 0.35, 0.0, 1.0);
    float side = 1.0 - smoothstep(0.75, 0.97, an.z);
    float top = 1.0 - side;
    // top and bottom skins: fine diagonal extrusion lines
    float d = (p.x + p.y) / (sc * 2.0);
    float tf = 1.0 - smoothstep(0.3, 0.75, kW(vec3(1.0, 1.0, 0.0)) / (sc * 2.0));
    float tw = 0.5 + 0.5 * cos(6.2831853 * d);
    float h = side * w * fade + top * tw * tf * 0.35;
    // the seam down the back, where each layer's outer wall starts and ends: a small blob per layer, wandering a little
    vec2 cxy = 0.5 * (uKBox0.xy + uKBox1.xy);
    vec2 rxy = p.xy - cxy;
    float ang = atan(rxy.y, rxy.x) - 1.5707963;
    ang = abs(ang - 6.2831853 * floor(ang / 6.2831853 + 0.5));
    float sd = ang * length(rxy) + (kHash(vec3(floor(q), 4.0, 2.0)) - 0.5) * 0.35;
    float sw = max(0.18, length(kFw.xy) * 1.5);
    float seam = side * fade * (1.0 - smoothstep(sw, sw * 2.2, sd)) * (0.18 / sw) * (0.55 + 0.45 * w);
    h += seam * 1.6;
    return vec3(amp * h, side * (1.0 - w) * fade + top * (1.0 - tw) * tf * 0.3, (h - 0.5 * (side * fade + top * tf * 0.35)) * rv - seam * 0.12);
  }
  if (kind == ${Detail.Machined} && an.z > 0.97) {
    // a face cut by a face mill: every tooth leaves an arc, the passes step across the face, each a shade apart
    float R = clamp(0.25 * max(uKBox1.x - uKBox0.x, uKBox1.y - uKBox0.y), 6.0, 32.0);
    float stepv = R * 1.4;
    float j = floor(p.y / stepv + 0.5);
    float dv = p.y - j * stepv;
    float dx = sqrt(max(R * R - dv * dv, 0.0));
    float ph = (p.x - dx) / (sc * 4.0);
    // (ph changes by 1 along x and by dv / dx along y, over sc * 4)
    float fade = 1.0 - smoothstep(0.3, 0.8, kW(vec3(1.0, dv / max(dx, 1e-3), 0.0)) / (sc * 4.0));
    float m = 0.5 + 0.5 * cos(6.2831853 * ph);
    float tone = kHash(vec3(j, 1.0, 2.0)) - 0.5;
    kGrain = vec3(-dv, dx, 0.0) / max(R, 1e-3);
    return vec3(amp * m * fade, 0.0, ((m - 0.5) * fade + tone * 0.5) * rv);
  }
  if (kind == ${Detail.Brushed} || kind == ${Detail.Machined}) {
    float stretch = kind == ${Detail.Brushed} ? 90.0 : 10.0;
    // streaks run along the axis that lies in the face
    kGrain = an.x > 0.8 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    // a milled wall: the cutter's steps run round it
    if (kind == ${Detail.Machined} && an.z < 0.3) kGrain = normalize(vec3(-n.y, n.x, 0.0) + 1e-5);
    vec3 q = an.x > 0.8 ? vec3(p.y / stretch, p.z, p.x) : vec3(p.x / stretch, p.y, p.z);
    q /= sc;
    float fade = 1.0 - smoothstep(0.4, 1.2, length(an.x > 0.8 ? kFw.zx : kFw.yz) / sc);
    float s = kNoise(q) * 0.65 + kNoise(q * vec3(1.0, 2.7, 2.7)) * 0.35;
    return vec3(amp * s * fade, 0.0, (s - 0.5) * rv * (0.35 + 0.65 * fade));
  }
  if (kind == ${Detail.Grain}) {
    vec3 q = p / sc;
    float fade = 1.0 - smoothstep(0.4, 1.0, length(kFw) / sc);
    float s = kNoise(q) * 0.6 + kNoise(q * 2.3) * 0.4;
    return vec3(amp * s * fade, 0.0, (s - 0.5) * rv * fade);
  }
  if (kind == ${Detail.Peel}) {
    vec3 q = p / sc;
    float s = kNoise(q) * 0.55 + kNoise(q * 2.1 + 3.7) * 0.3 + kNoise(q * 4.7) * 0.15;
    float fade = 1.0 - smoothstep(0.5, 1.5, length(kFw) / sc);
    return vec3(amp * s * fade, 0.0, (s - 0.5) * rv * fade);
  }
  if (kind == ${Detail.Weave}) {
    // 2x2 twill, projected on the face's dominant plane
    vec2 uv = an.z >= max(an.x, an.y) ? p.xy : (an.x >= an.y ? p.yz : p.xz);
    uv /= sc;
    vec2 cell = floor(uv);
    vec2 f = fract(uv);
    bool warp = mod(cell.x + cell.y, 4.0) < 2.0;
    // each tow's fibres run along it: its sheen stretches across
    vec3 ua = an.z >= max(an.x, an.y) ? vec3(1.0, 0.0, 0.0) : (an.x >= an.y ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0));
    vec3 va = an.z >= max(an.x, an.y) ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
    kGrain = warp ? ua : va;
    float across = warp ? f.y : f.x;
    float along = warp ? uv.x : uv.y;
    float bulge = sin(3.14159 * across);
    float fade = 1.0 - smoothstep(0.25, 0.6, length(an.z >= max(an.x, an.y) ? kFw.xy : (an.x >= an.y ? kFw.yz : kFw.xz)) / sc);
    float fib = kNoise(vec3(along * 0.5, (warp ? uv.y : uv.x) * 30.0, cell.x * 1.7 + cell.y));
    return vec3(amp * bulge * fade, (warp ? 0.0 : 1.0) * fade + (fib - 0.5) * 0.3 * fade, ((warp ? -0.5 : 0.5) + (fib - 0.5)) * rv * fade);
  }
  if (kind == ${Detail.Wood}) {
    // growth rings around the part's X axis, with pores along the grain
    vec3 w = p + vec3(0.0, kNoise(p * vec3(0.02, 0.15, 0.15)) * 6.0, kNoise(p * vec3(0.02, 0.15, 0.15) + 7.1) * 6.0);
    float ring = fract(length(w.yz + vec2(37.0, -53.0)) / sc);
    float late = smoothstep(0.55, 0.9, ring) * (1.0 - smoothstep(0.92, 1.0, ring));
    float pore = kNoise(vec3(p.x * 0.08, p.y * 5.0, p.z * 5.0));
    float fade = 1.0 - smoothstep(0.6, 1.6, length(kFw.yz) / sc);
    return vec3(amp * (late * 0.6 + pore * 0.4) * fade, (late * 0.85 + pore * 0.15) * mix(0.6, 1.0, fade), (pore - 0.5) * rv);
  }
  if (kind == ${Detail.Plywood}) {
    int ta = int(uPly.x + 0.5);
    int ga = int(uPly.y + 0.5);
    int oa = 3 - ta - ga;
    float pt = ta == 0 ? p.x : (ta == 1 ? p.y : p.z);
    float pg = ga == 0 ? p.x : (ga == 1 ? p.y : p.z);
    float po = oa == 0 ? p.x : (oa == 1 ? p.y : p.z);
    float nt = ta == 0 ? an.x : (ta == 1 ? an.y : an.z);
    float ng = ga == 0 ? an.x : (ga == 1 ? an.y : an.z);
    // the face veneer, peeled off the log: broad soft bands along the grain that wander across it,
    // thin darker late-wood lines, fine fibres and big gentle blotches of tone
    // the bands bunch up and spread out (q's spacing wanders), and each line has its own strength,
    // so the face never reads as evenly ruled stripes
    vec3 wob1 = kNoiseG(vec3(pg * 0.004, po * 0.011, 1.3));
    vec3 wob2 = kNoiseG(vec3(pg * 0.018, po * 0.045, 4.1));
    float wob = wob1.x * 4.5 + wob2.x * 1.1;
    float q = po / sc + wob + pg * 0.002;
    // how fast q changes along the grain and across it (the wander's own slope with it), and so from pixel to pixel
    float qg = 0.002 + wob1.y * 0.018 + wob2.y * 0.0198;
    float qo = 1.0 / sc + wob1.z * 0.0495 + wob2.z * 0.0495;
    vec3 eg = vec3(ga == 0 ? 1.0 : 0.0, ga == 1 ? 1.0 : 0.0, ga == 2 ? 1.0 : 0.0);
    vec3 eo = vec3(oa == 0 ? 1.0 : 0.0, oa == 1 ? 1.0 : 0.0, oa == 2 ? 1.0 : 0.0);
    float fo = oa == 0 ? kFw.x : (oa == 1 ? kFw.y : kFw.z);
    float ft = ta == 0 ? kFw.x : (ta == 1 ? kFw.y : kFw.z);
    float band = fract(q);
    float bi = floor(q);
    float lineK = kHash(vec3(bi, 3.0, 9.0));
    lineK = 0.12 + 0.88 * lineK * lineK;
    float late = smoothstep(0.42, 0.84, band) * (1.0 - smoothstep(0.86, 1.0, band)) * lineK;
    float ffade = 1.0 - smoothstep(0.25, 0.7, kW(eg * qg + eo * qo));
    float fib = kNoise(vec3(pg * 0.11, po * 3.5, 2.0));
    float fibFade = 1.0 - smoothstep(0.3, 0.9, fo * 3.5);
    float blot = kNoise(vec3(pg * 0.006, po * 0.02, 7.7)) * 0.7 + kNoise(vec3(pg * 0.03, po * 0.08, 5.3)) * 0.3;
    float faceTone = 0.12 + late * 0.34 * ffade + (fib - 0.5) * 0.16 * fibFade + (blot - 0.5) * 0.36;
    float faceH = late * 0.6 * ffade + fib * 0.4 * fibFade;
    float onFace = uPly.w > 0.0 ? smoothstep(0.62, 0.9, nt) : 1.0;
    float plyW = max(uPly.w, 1e-3);
    // the edges: the plies, each other one showing its end grain, with a dark glue line between each
    float pl = (pt - uPly.z) / plyW;
    float k = floor(pl);
    float f = fract(pl);
    float plw = ft / plyW;
    float pfade = 1.0 - smoothstep(0.35, 1.1, plw);
    float glue = (1.0 - smoothstep(0.0, 0.05 + plw, min(f, 1.0 - f))) * pfade;
    bool along = mod(k, 2.0) < 0.5;
    bool endGrain = (ng > 0.5) == along;
    float pore = kNoise(vec3(pg * 2.4, po * 2.4, pt * 7.0));
    float streak = kNoise(vec3(along ? pg * 0.12 : po * 0.12, pt * 9.0, k * 3.1));
    float edgeTone = (endGrain ? 0.5 + (pore - 0.5) * 0.35 : 0.12 + (streak - 0.5) * 0.25) * pfade + 0.3 * (1.0 - pfade);
    edgeTone = mix(edgeTone, 1.0, glue * 0.85);
    float edgeH = (endGrain ? pore * 0.8 : streak * 0.5) - glue;
    return vec3(amp * mix(edgeH, faceH, onFace), clamp(mix(edgeTone, faceTone, onFace), 0.0, 1.0), (mix(endGrain ? pore + 0.3 : streak, fib, onFace) - 0.5) * rv);
  }
  return vec3(0.0);
}

// The marks of how the part was made, on top of its finish (Make): x height (mm), y pull toward the second tint, z
// roughness change. Lines finer than a pixel fade out, keeping their average.
vec3 kMake(vec3 p, vec3 n) {
  int mk = int(uMake.x + 0.5);
  vec3 an = abs(n);
  vec3 c = 0.5 * (uKBox0 + uKBox1);
  vec3 ext = uKBox1 - uKBox0;
  if (mk == ${Make.Turned}) {
    // turned about Z: rings on the ends, fine feed lines round the sides, and the sheen runs round with them
    vec2 r2 = p.xy - c.xy;
    float r = length(r2);
    kGrain = r > 1e-4 ? vec3(-r2.y, r2.x, 0.0) / r : vec3(1.0, 0.0, 0.0);
    float ph = (an.z > 0.9 ? r : p.z) / 0.07;
    float fade = 1.0 - smoothstep(0.3, 0.8, (an.z > 0.9 ? kW(vec3(r2 / max(r, 1e-4), 0.0)) : kFw.z) / 0.07);
    float m = 0.5 + 0.5 * cos(6.2831853 * ph);
    float chatter = kNoise(vec3(r * 0.4, p.z * 0.4, 3.0)) - 0.5;
    return vec3(0.0015 * m * fade, 0.0, (m - 0.5) * 0.14 * fade + chatter * 0.05);
  }
  if (mk == ${Make.Moulded}) {
    // the parting line round its middle: a hair-thin ridge where the mould halves met
    float side = 1.0 - smoothstep(0.6, 0.9, an.z);
    float zp = c.z;
    float lw = max(0.05, kFw.z * 1.5);
    float line = side * (1.0 - smoothstep(lw, lw * 2.0, abs(p.z - zp))) * (0.05 / lw);
    // ejector pins underneath: faint rings on a grid, a touch glossier inside
    float pin = 0.0;
    float inner = 0.0;
    if (n.z < -0.97 && p.z < uKBox0.z + 0.05) {
      float pitch = clamp(min(ext.x, ext.y) * 0.5, 8.0, 30.0);
      vec2 g = mod(p.xy - c.xy + pitch * 0.5, pitch) - pitch * 0.5;
      float rr = length(g);
      float pr = clamp(pitch * 0.12, 1.0, 3.0);
      float pw = max(0.06, length(kFw.xy) * 1.5);
      pin = (1.0 - smoothstep(pw, pw * 2.0, abs(rr - pr))) * (0.06 / pw);
      inner = 1.0 - smoothstep(pr - pw, pr, rr);
    }
    kShade *= 1.0 - 0.25 * clamp(line + pin, 0.0, 1.0);
    return vec3(0.02 * line - 0.004 * pin, 0.0, -0.08 * line - 0.12 * inner);
  }
  if (mk == ${Make.Sheet}) {
    // a flat part cut from sheet: the cut edges show the beam's striations, slightly dark from the heat
    float t = min(ext.x, min(ext.y, ext.z));
    float mid = ext.x + ext.y + ext.z - t - max(ext.x, max(ext.y, ext.z));
    if (t > 0.25 * mid) return vec3(0.0);
    vec3 ta = ext.x <= min(ext.y, ext.z) ? vec3(1.0, 0.0, 0.0) : (ext.y <= ext.z ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
    float across = abs(dot(n, ta));
    if (across > 0.3) return vec3(0.0);
    vec3 along = normalize(cross(ta, n) + 1e-5);
    float depth = dot(p - uKBox0, ta) / max(t, 1e-3);
    // the lines lag toward the beam's exit side
    float sCoord = dot(p, along) + depth * depth * 0.12;
    float fade = 1.0 - smoothstep(0.3, 0.9, kW(along + ta * (0.24 * depth / max(t, 1e-3))) * 6.0);
    float st = kNoise(vec3(sCoord * 6.0, depth * 0.6, 1.7)) * 0.7 + kNoise(vec3(sCoord * 17.0, depth, 4.2)) * 0.3;
    kGrain = ta;
    kShade *= 0.8 - 0.1 * depth;
    return vec3(0.01 * st * fade, 0.0, 0.16 + (st - 0.5) * 0.2 * fade);
  }
  return vec3(0.0);
}
`;

const DETAIL = /* glsl */ `
// The part's look: its own (its material's uniforms, named ...Own) or, for a copy drawn with its lot, its lot's row
// of the looks' table (see LOOK_ROWS). kTakeLook puts the one it draws with in these at the top of main.
uniform vec4 uDetailOwn;
vec4 uDetail;
uniform vec3 uTint2Own;
vec3 uTint2;
uniform float uTintAmtOwn;
float uTintAmt;
uniform float uNoiseScaleOwn;
float uNoiseScale;
uniform float uEnvBoostOwn;
float uEnvBoost;
uniform vec4 uPlyOwn;
vec4 uPly;
uniform float uThreadsOwn;
float uThreads;
uniform vec2 uMakeOwn;
vec2 uMake;
uniform vec3 uKBox0Own;
vec3 uKBox0;
uniform vec3 uKBox1Own;
vec3 uKBox1;
uniform highp sampler2D tKRows;
flat varying float vKRow;
void kTakeLook() {
  // every texel read whether it is used or not (no read inside a branch, see kPx); row 0 is nobody's
  ivec2 r = ivec2(0, int(max(vKRow, 0.0) + 0.5));
  vec4 t0 = texelFetch(tKRows, r, 0);
  vec4 t1 = texelFetch(tKRows, r + ivec2(1, 0), 0);
  vec4 t2 = texelFetch(tKRows, r + ivec2(2, 0), 0);
  vec4 t3 = texelFetch(tKRows, r + ivec2(3, 0), 0);
  vec4 t4 = texelFetch(tKRows, r + ivec2(4, 0), 0);
  vec4 t5 = texelFetch(tKRows, r + ivec2(5, 0), 0);
  vec4 t6 = texelFetch(tKRows, r + ivec2(6, 0), 0);
  vec4 t7 = texelFetch(tKRows, r + ivec2(7, 0), 0);
  vec4 t8 = texelFetch(tKRows, r + ivec2(8, 0), 0);
  vec4 t9 = texelFetch(tKRows, r + ivec2(9, 0), 0);
  bool lot = vKRow > 0.5;
  diffuse = lot ? t0.rgb : diffuseOwn;
  metalness = lot ? t0.w : metalnessOwn;
  roughness = lot ? t1.x : roughnessOwn;
#ifdef USE_CLEARCOAT
  clearcoat = lot ? t1.y : clearcoatOwn;
  clearcoatRoughness = lot ? t1.z : clearcoatRoughnessOwn;
#endif
#ifdef USE_SHEEN
  sheenRoughness = lot ? t1.w : sheenRoughnessOwn;
  sheenColor = lot ? t2.rgb : sheenColorOwn;
#endif
#ifdef IOR
  ior = lot ? t2.w : iorOwn;
#endif
#ifdef USE_SPECULAR
  specularIntensity = lot ? t3.x : specularIntensityOwn;
#endif
#ifdef USE_ANISOTROPY
  anisotropyVector = lot ? t3.yz : anisotropyVectorOwn;
#endif
  uEnvBoost = lot ? t3.w : uEnvBoostOwn;
  uDetail = lot ? t4 : uDetailOwn;
  uTint2 = lot ? t5.rgb : uTint2Own;
  uTintAmt = lot ? t5.w : uTintAmtOwn;
  uPly = lot ? t6 : uPlyOwn;
  uMake = lot ? t7.xy : uMakeOwn;
  uNoiseScale = lot ? t7.z : uNoiseScaleOwn;
  uThreads = lot ? t7.w : uThreadsOwn;
  uKBox0 = lot ? t8.xyz : uKBox0Own;
  uKBox1 = lot ? t9.xyz : uKBox1Own;
}
uniform float uDissolve;
uniform vec3 uGlow;
uniform vec3 uScan;
uniform vec4 uScanDir;
uniform float uFlash;
uniform vec4 uChange;
uniform sampler2D tChange;
uniform vec4 uChangeView;
uniform vec4 uRipple;
uniform vec2 uRippleAmt;
uniform vec4 uSweep;
uniform vec4 uSweepDir;
uniform vec2 uSweepFront;
uniform vec4 uPulse;
varying vec3 vKObj;
varying vec3 vKObjN;
// 1 on a rounded-edge band (bevel.ts)
varying float vKBand;
// the round's own width over the band's as drawn (1 where it is drawn at its own width)
varying float vKBandK;
varying vec3 vKWorld;
// the part's own axes as the view sees them, for the grain's direction
varying vec3 vKX;
varying vec3 vKY;
varying vec3 vKZ;
// which way the surface's marks run (part frame): highlights stretch across them
vec3 kGrain = vec3(1.0, 0.0, 0.0);
// how much the marks darken the colour (a cut edge's oxide, a parting line)
float kShade = 1.0;
flat varying float vThreadCode;
varying vec3 vThread;
// How the part's own point (kPx, kPy), the view's (kVx, kVy) and a thread's place change from this pixel to the next
// across and down, with kFw and kThW the widths of the first and last (their fwidth). Taken once at the top of main
// and nowhere else: a width asked for inside a branch is one Direct3D's compiler has to work free of the branch
// first, which has broken a shader of this app before (the stress results', PR #185), and the parts' shader asked
// for some twenty. (It did not make this shader quicker to build: that time is the noise's, see kNoise.) Everything
// below works its widths out from these: kW for a value that changes by g for each mm along the part's axes.
vec3 kPx;
vec3 kPy;
vec3 kFw;
vec3 kVx;
vec3 kVy;
vec3 kThW;
float kW(vec3 g) {
  return abs(dot(g, kPx)) + abs(dot(g, kPy));
}
${NOISE}
${THREAD}

float kViewZ(float d) {
  return (uChangeView.z * uChangeView.w) / ((uChangeView.w - uChangeView.z) * d - uChangeView.w);
}

// 0 where this fragment lies on the other mesh's surface (as seen through this pixel or one beside it), 1 where it
// is somewhere the other one isn't. The allowance grows where the surface is seen edge on, and with distance for the
// depth buffer's steps.
float kChangedHere(vec3 viewPos) {
  float z = viewPos.z;
  vec2 uv = gl_FragCoord.xy * uChangeView.xy;
  vec2 o = uChangeView.xy;
  // (read at its one level: a read that picks its level by itself is a width asked for in a branch, see kPx)
  float g = abs(z - kViewZ(textureLod(tChange, uv, 0.0).x));
  g = min(g, abs(z - kViewZ(textureLod(tChange, uv + vec2(o.x, 0.0), 0.0).x)));
  g = min(g, abs(z - kViewZ(textureLod(tChange, uv - vec2(o.x, 0.0), 0.0).x)));
  g = min(g, abs(z - kViewZ(textureLod(tChange, uv + vec2(0.0, o.y), 0.0).x)));
  g = min(g, abs(z - kViewZ(textureLod(tChange, uv - vec2(0.0, o.y), 0.0).x)));
  vec3 fn = normalize(cross(kVx, kVy));
  float facing = max(0.15, abs(dot(fn, normalize(viewPos))));
  float tol = uChange.y / facing + z * z / (uChangeView.z * 16777216.0) * 4.0;
  return smoothstep(tol, tol * 2.0, g);
}

// how far along the sweep a point is, 0 to 1
float kSweepAt(vec3 p) {
  vec3 d = p - uSweep.xyz;
  return clamp((uSweep.w > 1.5 ? length(d) : dot(d, uSweepDir.xyz)) / max(uSweepDir.w, 1e-3), 0.0, 1.0);
}

${MARKS}
// The tangent frame anisotropic highlights use, from the grain (three.js builds it from UVs, which parts have none of)
mat3 kTangentFrame(vec3 n) {
  vec3 g = vKX * kGrain.x + vKY * kGrain.y + vKZ * kGrain.z;
  g -= n * dot(n, g);
  float l = length(g);
  g = l > 1e-4 ? g / l : normalize(cross(n, abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  // roughest across the grain (tbn[0]), smooth along it
  return mat3(cross(n, g), g, n);
}

// Bump from a height in mm (Mikkelsen, unnormalised so the slope stays true at every zoom)
// (dh: how the height changes from this pixel to the next across and down, taken in main)
vec3 kPerturb(vec3 n, vec2 dh, float faceDir) {
  vec3 sx = -kVx;
  vec3 sy = -kVy;
  vec3 r1 = cross(sy, n);
  vec3 r2 = cross(n, sx);
  float det = dot(sx, r1) * faceDir;
  vec3 grad = sign(det) * (dh.x * r1 + dh.y * r2);
  return normalize(abs(det) * n - grad);
}
`;

/** three's normal_fragment_begin, with the tangent frame for anisotropy taken from the part's grain instead of UVs. */
const NORMAL_BEGIN = (() => {
  const src = THREE.ShaderChunk.normal_fragment_begin;
  const out = src
    .replace(/mat3 tbn = getTangentFrame\( - vViewPosition, normal,[\s\S]*?\);/, "mat3 tbn = kTangentFrame( normal );")
    .replace(
      "#if defined( USE_NORMALMAP_TANGENTSPACE ) || defined( USE_CLEARCOAT_NORMALMAP ) || defined( USE_ANISOTROPY )",
      // a band drawn wider than its round takes the round's turn for the round's share of it only (see vKBandK): the
      // face's own normal is the one the band lies on (from the widths taken at the top of main, see kPx)
      `if (vKBand > 0.5 && vKBandK < 0.999) {
\tvec3 kFn = cross(kVx, kVy);
\tif (dot(kFn, kFn) > 1e-30) {
\t\tkFn = normalize(kFn);
\t\tnormal = normalize(mix(kFn * sign(dot(kFn, normal) + 1e-9), normal, vKBandK));
\t}
}
#if defined( USE_NORMALMAP_TANGENTSPACE ) || defined( USE_CLEARCOAT_NORMALMAP ) || defined( USE_ANISOTROPY )`,
    );
  if (out === src || !out.includes("kTangentFrame") || !out.includes("vKBandK")) throw new Error("three's normal_fragment_begin changed: update partShader's NORMAL_BEGIN");
  return out;
})();

/**
 * Diffuse light from the set (FILL_IRR, by facing, in the set's own frame, where its maps are looked up), and the
 * light the parts below bounce up (kGroundBounce, in place of the set's own ground there: the light below, summed
 * through the cosine, the set's ground as a face looking straight down sees it).
 */
const FILL_PARS = /* glsl */ `
uniform sampler2D tFillIrr;
// between the facings of the map (studio.ts setIrradianceMap: column i at azimuth 2 pi i / ${IRR_W}, row j at pi j / ${IRR_H - 1}
// down from straight up)
vec3 kSetIrradiance(const in vec3 n) {
  float az = abs(n.x) + abs(n.y) > 1e-6 ? atan(n.y, n.x) : 0.0;
  float u = az * (0.5 / PI) * ${IRR_W}.0 + 0.5;
  float v = acos(clamp(n.z, -1.0, 1.0)) * (1.0 / PI) * ${IRR_H - 1}.0 + 0.5;
  return texture2D(tFillIrr, vec2(u / ${IRR_W}.0, v / ${IRR_H}.0)).rgb;
}
vec3 kFillIrradiance(const in vec3 normal) {
  #if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_CUBE_UV )
    vec3 worldNormal = inverseTransformDirection(normal, viewMatrix);
    vec3 below = kSetIrradiance(envMapRotation * vec3(0.0, 0.0, -1.0)) * (envMapIntensity / PI);
    return max(kSetIrradiance(envMapRotation * worldNormal) * envMapIntensity + kGroundBounce(worldNormal, below), vec3(0.0));
  #else
    return vec3(0.0);
  #endif
}
`;

/** The view's ambient occlusion where the last sample had this point (SCREEN_AO), 1 where it had none. */
const SCREEN_AO_PARS = /* glsl */ `
uniform sampler2D tKerfAO;
uniform mat4 uKerfAOVP;
uniform float uKerfAO;
float kScreenAO() {
  vec4 c = uKerfAOVP * vec4(vKWorld, 1.0);
  vec2 uv = c.xy / max(c.w, 1e-6) * 0.5 + 0.5;
  // read wherever it falls and weighed out off the picture: no texture read inside a branch (Direct3D builds those slowly)
  float ao = textureLod(tKerfAO, clamp(uv, vec2(0.0), vec2(1.0)), 0.0).r;
  float on = step(1e-6, c.w) * step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  return mix(1.0, ao, uKerfAO * on);
}
${SKY_PARS}
// How much of the set's light from all round this point keeps where tall parts nearby hide some of the sky (skyMap.ts):
// what the map has for a surface at this height here (a top, or what lies under a part reaching out over it). Taken in
// full by a level surface facing up and not at all by one on its side, whose own surroundings are the screen's
// occlusion's.
float kSkyKept(vec3 nView) {
  float on;
  float v = kSkyPart(vKWorld, on);
  vec3 nW = inverseTransformDirection(nView, viewMatrix);
  return mix(1.0, v, on * clamp(nW.z, 0.0, 1.0));
}
`;

/**
 * three's aomap_fragment, then the view's own occlusion taken the way three takes an occlusion map: on the light from
 * all round and its reflections (fading reflections in crevices: computeSpecularOcclusion), not on the lamps' light,
 * whose shadows are their own. With it the sky the model hides from itself (skyMap.ts), the darker of the two: the
 * screen's occlusion has what is close by, the sky map what is far.
 */
const SCREEN_AO_FRAGMENT = /* glsl */ `#include <aomap_fragment>
  {
    float kAO = min(kScreenAO(), kSkyKept(geometryNormal));
    reflectedLight.indirectDiffuse *= kAO;
    #if defined( USE_CLEARCOAT )
      clearcoatSpecularIndirect *= kAO;
    #endif
    #if defined( USE_SHEEN )
      sheenSpecularIndirect *= kAO;
    #endif
    #if defined( USE_ENVMAP ) && defined( STANDARD )
      reflectedLight.indirectSpecular *= computeSpecularOcclusion( saturate( dot( geometryNormal, geometryViewDir ) ), kAO, material.roughness );
    #endif
  }`;

/** The parts below seen in a reflection going down (skyMap.ts kGroundReflect), after the set's own reflection. */
const GROUND_REFLECT = /* glsl */ `#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular ) && defined( ENVMAP_TYPE_CUBE_UV )
  radiance = kGroundReflect(radiance, geometryViewDir, geometryNormal, material.roughness);
#endif`;

/**
 * three's lights_fragment_begin with each directional lamp's highlight weighed by its LAMP_GLOSS (the loop is unrolled
 * before it is built: the lamp's number stands in it), the lamps past the fourth in full.
 */
const LIGHTS_BEGIN = (() => {
  const src = THREE.ShaderChunk.lights_fragment_begin;
  const each = "directionalLight = directionalLights[ i ];";
  if (src.split(each).length !== 2) throw new Error("three's lights_fragment_begin changed: update partShader's LIGHTS_BEGIN");
  return (
    src.replace(each, `${each}\n\t\t#if ( UNROLLED_LOOP_INDEX < 4 )\n\t\tkLampOwn = uKerfLampGloss[ UNROLLED_LOOP_INDEX ];\n\t\t#else\n\t\tkLampOwn = 1.0;\n\t\t#endif`) +
    "\nkLampOwn = 1.0;\n"
  );
})();

/**
 * three's transmission_pars_fragment, with what a clear part sees through where no part is behind it the view's
 * backdrop (BEHIND) as the light that comes out as its colour on screen, in place of three's white.
 */
const TRANSMISSION_PARS = (() => {
  const src = THREE.ShaderChunk.transmission_pars_fragment;
  const read = "return textureBicubic( transmissionSamplerMap, fragCoord.xy, lod );";
  const head = "vec4 getTransmissionSample( const in vec2 fragCoord, const in float roughness, const in float ior ) {";
  if (src.split(read).length !== 2 || src.split(head).length !== 2) throw new Error("three's transmission_pars_fragment changed: update partShader's TRANSMISSION_PARS");
  const behind = /* glsl */ `uniform vec3 uKerfBgTop;
	uniform vec3 uKerfBgBottom;
	uniform vec4 uKerfBgGlow;
	uniform vec4 uKerfBgView;
	// the light the view's tone map (pipeline.ts neutral) takes to c
	vec3 kUnNeutral( vec3 c ) {
		const float start = 0.8 - 0.04;
		float peak = max( c.r, max( c.g, c.b ) );
		if ( peak >= start ) {
			// the peak's squeeze, and the greying toward it, undone
			float d = 1.0 - start;
			float was = d * d / ( 1.0 - min( peak, 0.999 ) ) - d + start;
			float g = 1.0 - 1.0 / ( 0.15 * ( was - peak ) + 1.0 );
			c = ( c - peak * g ) / ( 1.0 - g ) * ( was / peak );
		}
		// the darkest channel came down by x - 6.25 x^2 below 0.08, by 0.04 above
		float m = max( min( c.r, min( c.g, c.b ) ), 0.0 );
		return c + ( m < 0.04 ? sqrt( m / 6.25 ) - m : 0.04 );
	}
	// What the transmission pass has at uv, the backdrop where no part is: three clears it to white at half
	// (premultiplied), and the parts are drawn over that whole.
	vec4 kBehind( const in vec4 s, const in vec2 uv ) {
		if ( uKerfBgView.z < 0.5 ) return s;
		float w = clamp( s.a * 2.0 - 1.0, 0.0, 1.0 );
		vec2 q = ( uv - vec2( 0.5, 0.58 ) ) * vec2( uKerfBgView.x, 1.0 );
		vec3 bg = mix( uKerfBgBottom, uKerfBgTop, smoothstep( - 0.1, 1.05, uv.y ) ) + uKerfBgGlow.rgb * exp( - dot( q, q ) * 2.6 ) * uKerfBgGlow.a;
		// no brighter than 0.8 on screen: the tone map takes ever more light to its top (a white backdrop would take
		// many times the brightest part's), and light that bright spills into the bloom round the part
		bg = min( bg, vec3( 0.8 ) );
		return vec4( max( s.rgb - 0.5 * ( 1.0 - w ), vec3( 0.0 ) ) + kUnNeutral( bg ) * uKerfBgView.y * ( 1.0 - w ), 1.0 );
	}

	`;
  return src.replace(head, behind + head).replace(read, "return kBehind( textureBicubic( transmissionSamplerMap, fragCoord.xy, lod ), fragCoord.xy );");
})();

/** three's lights_fragment_maps with the diffuse part taken from the fill map. */
const LIGHTS_MAPS = (() => {
  const src = THREE.ShaderChunk.lights_fragment_maps;
  const out = src.replace("iblIrradiance += getIBLIrradiance( geometryNormal );", "iblIrradiance += kFillIrradiance( geometryNormal );");
  if (out === src) throw new Error("three's lights_fragment_maps changed: update partShader's LIGHTS_MAPS");
  return out;
})();

/** Less grain than this in a finish is none: its highlights are a plain finish's (see `allInOne`). */
const NO_GRAIN = "1e-5";

/**
 * three's lights_physical_pars_fragment, with the highlight of a finish that has a grain in its shader but none to show
 * worked out as a plain finish's is. For a grained finish three.js keeps one term of the highlight (how much of the
 * surface is seen and lit) to 1 at most, which it does not for a plain one: a highlight seen at a low angle would be
 * dimmer for the grain being in the shader.
 */
/**
 * How a lamp's light leaves a surface's diffuse part, over plain Lambert: the path tracer's own maths
 * (three-gpu-pathtracer's diffuseEval, after Disney: a rough surface lit or seen edge on throws some light back the
 * way it came, a smooth one less), less what the surface's gloss reflects (the full Fresnel of a dielectric at the
 * half way direction, as it takes it). Without it a lamp lit a matt part 3 to 5% brighter than the traced picture.
 */
const DIFFUSE_SHAPE = /* glsl */ `
float kDielectricF( float cosI, float eta ) {
  float t2 = eta * eta * ( 1.0 - cosI * cosI );
  if ( t2 >= 1.0 ) return 1.0;
  float cosT = sqrt( max( 0.0, 1.0 - t2 ) );
  float rPar = ( cosI - eta * cosT ) / ( cosI + eta * cosT );
  float rPerp = ( eta * cosI - cosT ) / ( eta * cosI + cosT );
  return 0.5 * ( rPar * rPar + rPerp * rPerp );
}
float kDiffuseShape( const in vec3 L, const in vec3 V, const in vec3 N, const in float roughness, const in float ior ) {
  float fl = pow( 1.0 - saturate( dot( N, L ) ), 5.0 );
  float fv = pow( 1.0 - saturate( dot( N, V ) ), 5.0 );
  float rr = 0.5 + 2.0 * roughness * fl * fl;
  float retro = rr * ( fl + fv + fl * fv * ( rr - 1.0 ) );
  float lambert = ( 1.0 - 0.5 * fl ) * ( 1.0 - 0.5 * fv );
  vec3 H = normalize( L + V );
  return ( 1.0 - kDielectricF( abs( dot( V, H ) ), 1.0 / ior ) ) * ( retro + lambert );
}
`;

// each lamp's highlight as LAMP_GLOSS has it (LIGHTS_BEGIN sets kLampOwn for each lamp in turn)
const LAMP_GLOSS_PARS = /* glsl */ `
uniform vec4 uKerfLampGloss;
float kLampOwn = 1.0;
// How much of the shadow-casting lamps' softboxes a finish this rough takes from the lamps' own highlight as well as
// from the set's reflection (LAMP_GLOSS): none for a smooth finish, whose reflection shows the softbox as it is; all
// from a third rough on, where the reflection's blur loses the long tail of the finish's highlight (the board and the
// parts' lids came out too dark against the traced picture without it).
float kBoxGloss(const in float roughness) {
  return smoothstep(0.15, 0.35, roughness);
}
`;

const LIGHTS_PARS = (() => {
  const src = THREE.ShaderChunk.lights_physical_pars_fragment;
  const visible = /float V = (V_GGX_SmithCorrelated_Anisotropic\([^;]*\));/;
  const spread = /float D = (D_GGX_Anisotropic\([^;]*\));/;
  const diffuse = "reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );";
  const direct = "void RE_Direct_Physical(";
  // a lamp's highlight (see LAMP_GLOSS), and a clear coat's, smooth, whose softboxes are all the reflection's (a sheen
  // takes its light from all round from the fill light, which has no softboxes: it keeps the lamps' whole)
  const coat = "clearcoatSpecularDirect += ccIrradiance * BRDF_GGX_Clearcoat( directLight.direction, geometryViewDir, geometryClearcoatNormal, material );";
  const gloss = "reflectedLight.directSpecular += irradiance * BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );";
  const glosses = [coat, gloss];
  if (!visible.test(src) || !spread.test(src) || src.split(diffuse).length !== 2 || src.split(direct).length !== 2 || glosses.some((g) => src.split(g).length !== 2))
    throw new Error("three's lights_physical_pars_fragment changed: update partShader's LIGHTS_PARS");
  return src
    .replace(coat, coat.replace(/;$/, " * kLampOwn;"))
    .replace(gloss, gloss.replace(/;$/, " * ( kLampOwn + ( 1.0 - kLampOwn ) * kBoxGloss( material.roughness ) );"))
    .replace(visible, `float V = material.anisotropy > ${NO_GRAIN} ? $1 : V_GGX_SmithCorrelated( alpha, dotNL, dotNV );`)
    .replace(spread, `float D = material.anisotropy > ${NO_GRAIN} ? $1 : D_GGX( alpha, dotNH );`)
    .replace(direct, LAMP_GLOSS_PARS + DIFFUSE_SHAPE + direct)
    .replace(
      diffuse,
      `#ifdef IOR
  float kIor = material.ior;
#else
  float kIor = 1.5;
#endif
  reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor ) * kDiffuseShape( directLight.direction, geometryViewDir, geometryNormal, material.roughness, kIor );`,
    );
})();

// One shader for a part however it is drawn.
//
// The renderer builds a material another shader for each way it is drawn: see-through or not, cut by no plane, one
// or two, with a clear coat or not, and so on. The parts' shader is large, and with Direct3D the graphics card takes
// seconds over each: a design opened for the first time had it built some sixty times over, and the first x-ray, the
// first section and the first ghosted part each waited for more. So a part's material is kept to one way of being
// drawn wherever that draws the same picture.

/** A plane that cuts nothing: where a part is not cut, so that its shader is the one for a part that is. */
export const NO_CUT = new THREE.Plane(new THREE.Vector3(0, 0, 1), 1e9);

/**
 * The planes a part's material is given, always two: the section's and the one it draws itself in by, each standing
 * for nothing (`NO_CUT`) when there is none. `into` is used again when given.
 */
export function cutsOf(section: THREE.Plane | null, reveal: THREE.Plane | null, into?: THREE.Plane[] | null): THREE.Plane[] {
  const planes = into && into.length === 2 ? into : [NO_CUT, NO_CUT];
  planes[0] = section ?? NO_CUT;
  planes[1] = reveal ?? NO_CUT;
  return planes;
}

/**
 * Makes a part's material see-through or solid. The renderer's shader for a solid material differs from the one for
 * a see-through material in one line: it writes an alpha of 1 where the other writes the material's opacity. So a
 * solid material is told not to blend, which the renderer draws with the see-through shader, its opacity 1 and
 * nothing blended: the same picture, and one build for both. Not for a material with a picture on it (a map may
 * have see-through places of its own, which a solid material covers) or one that blends some other way: those keep
 * a shader for each, as before.
 */
export function setSeeThrough(mat: THREE.Material & { map?: THREE.Texture | null; alphaMap?: THREE.Texture | null }, seeThrough: boolean) {
  const solidShader = () => !mat.transparent && mat.blending === THREE.NormalBlending && !mat.alphaToCoverage;
  const was = solidShader();
  mat.transparent = seeThrough;
  const plain = !mat.map && !mat.alphaMap && (mat.blending === THREE.NormalBlending || mat.blending === THREE.NoBlending);
  if (plain) mat.blending = seeThrough ? THREE.NormalBlending : THREE.NoBlending;
  if (!seeThrough) mat.opacity = 1;
  // (only the first time, for a material drawn before it came here, and for one with a picture on it)
  if (solidShader() !== was) mat.needsUpdate = true;
}

/**
 * Every part's shader has a clear coat, a sheen and a grain in it, used or not, so that parts of every finish share
 * one build where they would have one for each mix of the three. The parts' shader is by far the longest build a
 * graphics card is given (seconds each with Direct3D), and a design with five mixes of finishes waited for five of
 * them before its first whole picture. A layer a finish does not have is given the least there is of it, as rough
 * as it goes, which adds under a millionth to the picture, and a finish with no grain keeps a plain finish's
 * highlights (`LIGHTS_PARS`). `localStorage kerf.debug.oneShader = 0` gives each mix its own build again.
 */
export const ALL_IN_ONE = (() => {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem("kerf.debug.oneShader") !== "0";
  } catch {
    return true; // storage blocked
  }
})();
const LEAST = 1e-6;

function allInOne(mat: THREE.MeshPhysicalMaterial) {
  if (!ALL_IN_ONE) return;
  if (!(mat.clearcoat > 0)) {
    mat.clearcoat = LEAST;
    mat.clearcoatRoughness = 1;
  }
  if (!(mat.sheen > 0)) {
    mat.sheen = LEAST;
    mat.sheenRoughness = 1;
  }
  if (!(mat.anisotropy > 0)) mat.anisotropy = LEAST;
}

/** Patch a part material once; its uniforms come from `u` so animations can drive them. */
export function patchPartMaterial(mat: THREE.MeshPhysicalMaterial, u: PartUniforms) {
  // where a part is drawn it says so in the stencil: it takes the view's occlusion itself (SCREEN_AO)
  mat.stencilWrite = true;
  mat.stencilRef = PART_STENCIL;
  mat.stencilFunc = THREE.AlwaysStencilFunc;
  mat.stencilZPass = THREE.ReplaceStencilOp;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, { tKerfAO: SCREEN_AO.tex, uKerfAOVP: SCREEN_AO.vp, uKerfAO: SCREEN_AO.amount, uKerfLampGloss: LAMP_GLOSS, uKerfBgTop: BEHIND.top, uKerfBgBottom: BEHIND.bottom, uKerfBgGlow: BEHIND.glow, uKerfBgView: BEHIND.view }, skyUniforms(), groundUniforms());
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vKObj;\nvarying vec3 vKObjN;\nvarying float vKBand;\nvarying float vKBandK;\nvarying vec3 vKWorld;\nvarying vec3 vKX;\nvarying vec3 vKY;\nvarying vec3 vKZ;\nattribute vec4 aThread;\nflat varying float vThreadCode;\nvarying vec3 vThread;\nattribute vec4 aBevel;\nuniform float uBevelROwn;\nfloat uBevelR;\nuniform vec2 uBevelPx;\nuniform highp sampler2D tKRows;\nflat varying float vKRow;",
      )
      .replace(
        "#include <color_vertex>",
        `#if defined( USE_COLOR_ALPHA )
  vColor = vec4(1.0);
#elif defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  vColor = vec3(1.0);
#endif
#ifdef USE_COLOR
  vColor *= color;
#endif
  // A part's instance colour is no colour: it names the row of the lots' looks a copy is drawn with (its red less
  // one; 0, white, for a part's own look), see LOOK_ROWS.
#ifdef USE_INSTANCING_COLOR
  float kRow = instanceColor.r - 1.0;
#else
  float kRow = 0.0;
#endif
  vKRow = kRow;
  uBevelR = kRow > 0.5 ? texelFetch(tKRows, ivec2(8, int(kRow + 0.5)), 0).w : uBevelROwn;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
  // where this copy is in the mesh's frame: its own place among copies drawn together, else the mesh's own frame
#ifdef USE_INSTANCING
  mat4 kCopy = instanceMatrix;
#else
  mat4 kCopy = mat4(1.0);
#endif
  // a rounded-edge band (bevel.ts): its inner side moves into the face by the round's width, never under a fraction of
  // a pixel (so it holds still as the view turns) and never past what the face allows. Drawn wider than the round, it
  // turns only the round's share of the way (vKBandK, the same at both its sides): a round far under a pixel then
  // shades its pixel as the real one would, with no dark or bright line drawn a pixel wide.
  vKBandK = 1.0;
  if (aBevel.w > 0.5 && uBevelR > 0.0) {
    float kDist = max(0.0, -(modelViewMatrix * (kCopy * vec4(transformed, 1.0))).z);
    float kMin = kDist * uBevelPx.x * uBevelPx.y;
    vKBandK = uBevelR / max(uBevelR, kMin);
    float kL = length(aBevel.xyz);
    if (kL > 0.0) transformed += aBevel.xyz * (min(kL, max(uBevelR, kMin)) / kL);
  }
vKObj = transformed;
vKObjN = normal;
vKBand = aBevel.w;
vKX = normalize(normalMatrix * kCopy[0].xyz);
vKY = normalize(normalMatrix * kCopy[1].xyz);
vKZ = normalize(normalMatrix * kCopy[2].xyz);
vThreadCode = aThread.x;
vThread = aThread.yzw;`,
      )
      .replace(
        "#include <project_vertex>",
        // the band lies on its face: drawn a hair nearer so the face never shows through it
        "#include <project_vertex>\nvKWorld = (modelMatrix * (kCopy * vec4(transformed, 1.0))).xyz;\nif (aBevel.w > 0.5) gl_Position.z -= 2e-6 * gl_Position.w;",
      );
    // the look's uniforms by their own names (...Own), and the values the shader reads by the old ones (kTakeLook)
    for (const [type, name] of LOOK_THREE) {
      const decl = `uniform ${type} ${name};`;
      if (shader.fragmentShader.split(decl).length !== 2) throw new Error(`part shader: no single ${decl}`);
      shader.fragmentShader = shader.fragmentShader.replace(decl, `uniform ${type} ${name}Own;\n${type} ${name};`);
      if (shader.uniforms[name]) shader.uniforms[name + "Own"] = shader.uniforms[name];
    }
    for (const name of LOOK_KERF) shader.uniforms[name + "Own"] = u[name];
    shader.uniforms.uBevelROwn = u.uBevelR;
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "void main() {\n\tkTakeLook();")
      .replace("#include <common>", "#include <common>\n" + DETAIL)
      .replace(
        "#include <clipping_planes_fragment>",
        `  // every width the part's marks need, taken here and nowhere else (see kPx)
  kPx = dFdx(vKObj);
  kPy = dFdy(vKObj);
  kFw = abs(kPx) + abs(kPy);
  kVx = dFdx(vViewPosition);
  kVy = dFdy(vViewPosition);
  kThW = fwidth(vThread);
  float kScanW = fwidth(dot(vKWorld, uScanDir.xyz));
#include <clipping_planes_fragment>
  float kChanged = 1.0;
  float kFront = 0.0;
  if (uChange.x > 0.5) {
    kChanged = kChangedHere(-vViewPosition);
    // the old shape where the new one matches it: the new one is drawn there
    if (uChange.x > 1.5 && kChanged < 0.5) discard;
    // a sweeping change: the new surfaces arrive behind the front, and the old ones go where the new surface seen
    // through the same pixel arrives, so the two swap over at once
    if (uSweep.w > 0.5 && kChanged > 0.5) {
      if (uChange.x > 1.5) {
        float kdn = textureLod(tChange, gl_FragCoord.xy * uChangeView.xy, 0.0).x;
        vec3 kp = kdn < 0.99999 ? cameraPosition + (vKWorld - cameraPosition) * (kViewZ(kdn) / -vViewPosition.z) : vKWorld;
        float kAhead = kSweepAt(kp) - uSweepFront.x;
        if (kAhead < 0.0) discard;
        kFront = 1.0 - smoothstep(0.0, uSweepFront.y, kAhead);
      } else {
        float kBehind = uSweepFront.x - kSweepAt(vKWorld);
        if (kBehind < 0.0) discard;
        kFront = 1.0 - smoothstep(0.0, uSweepFront.y, kBehind);
      }
    }
  }
  float kEdge = 0.0;
  if (uDissolve > 0.0) {
    float kn = kNoise(vKObj * uNoiseScale) * 0.65 + kNoise(vKObj * uNoiseScale * 3.1) * 0.35;
    float kt = uDissolve * 1.1 - 0.05;
    if (kn < kt) discard;
    kEdge = 1.0 - smoothstep(kt, kt + 0.045, kn);
  }
  // a rounded edge carries its face's pattern: the pattern follows the flat face, not the round's turned normal
  vec3 kN = normalize(vKObjN);
  if (vKBand > 0.5) {
    vec3 kF = cross(kPx, kPy);
    if (dot(kF, kF) > 1e-20) kN = normalize(kF) * sign(dot(kF, kN) + 1e-9);
  }
  vec3 kd = kDetail(vKObj, kN);
  if (uMake.x > 0.5) kd += kMake(vKObj, kN);
  vec2 kThr = uThreads > 0.5 ? kThread() : vec2(0.0);`,
      )
      .replace("#include <color_fragment>", "#include <color_fragment>\n  diffuseColor.rgb = mix(diffuseColor.rgb, uTint2, clamp(kd.y * uTintAmt, 0.0, 1.0));\n  diffuseColor.rgb *= (1.0 - 0.3 * kThr.y) * kShade;")
      .replace("#include <normal_fragment_begin>", NORMAL_BEGIN)
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\n  roughnessFactor = clamp(roughnessFactor + kd.z, 0.03, 1.0);")
      .replace("#include <envmap_physical_pars_fragment>", "#include <envmap_physical_pars_fragment>\n" + SCREEN_AO_PARS + GROUND_PARS + FILL_PARS)
      .replace("#include <aomap_fragment>", SCREEN_AO_FRAGMENT)
      .replace("#include <lights_physical_pars_fragment>", LIGHTS_PARS)
      .replace("#include <transmission_pars_fragment>", TRANSMISSION_PARS)
      .replace("#include <lights_fragment_begin>", LIGHTS_BEGIN)
      .replace("#include <lights_fragment_maps>", LIGHTS_MAPS + "\n  radiance *= uEnvBoost;\n" + GROUND_REFLECT)
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
  // (the height's own slope is taken outside the branch, as every width is: see kPx)
  float kH = (uDetail.y > 0.0 ? kd.x : 0.0) + kThr.x;
  vec2 kDh = vec2(dFdx(kH), dFdy(kH));
  if (uDetail.y > 0.0 || uThreads > 0.5) normal = kPerturb(normal, kDh, faceDirection);`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
  // a new surface lights up from its rim (where it is seen edge on) inward; a whole rebuilt part just flashes
  float kFres = 1.0 - abs(dot(normal, normalize(vViewPosition)));
  totalEmissiveRadiance += uGlow * (kEdge * 3.0 + uFlash * (uChange.x > 0.5 ? kChanged * (0.7 + 1.6 * kFres * kFres) : 0.35));
  if (uRippleAmt.x > 0.0) {
    float kr = (distance(vKWorld, uRipple.xyz) - uRipple.w) / uRippleAmt.y;
    totalEmissiveRadiance += uGlow * uRippleAmt.x * exp(-kr * kr);
  }
  totalEmissiveRadiance += uGlow * 2.6 * kFront;
  if (uScan.x > 0.5) {
    float kAlong = dot(vKWorld, uScanDir.xyz);
    float kz = uScan.y - kAlong;
    float kBand = step(0.0, kz) * (1.0 - smoothstep(0.0, uScan.z, kz));
    // a printed part's band shows its layers going down, fading out where they get too fine to see
    if (uScanDir.w > 0.0) {
      float kq = kAlong / uScanDir.w;
      float kLine = smoothstep(0.55, 0.95, abs(fract(kq) - 0.5) * 2.0);
      kBand *= mix(0.35 + 1.3 * kLine, 1.0, smoothstep(0.25, 0.6, kScanW / uScanDir.w));
    }
    totalEmissiveRadiance += uGlow * 2.5 * kBand;
  }
  totalEmissiveRadiance += uPulse.rgb * uPulse.w * (0.35 + 1.4 * kFres * kFres);`,
      );
  };
  // a mesh without threads has no aThread: its default, zero, draws none (whatever another program left at its slot)
  (mat as unknown as { defaultAttributeValues: Record<string, number[]> }).defaultAttributeValues = { aThread: [0, 0, 0, 0], aBevel: [0, 0, 0, 0] };
  mat.customProgramCacheKey = () => "kerf-part-22";
}

/**
 * Patch a part's edge material: while a new part arrives (uTrace on), each edge draws itself in from one end (aOrder,
 * see traceOrder in arrival.ts), the ones low along the fill a little sooner, and the outline glows ahead of the fill.
 */
export function patchEdgeMaterial(mat: THREE.LineBasicMaterial, u: PartUniforms) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTrace = u.uTrace;
    shader.uniforms.uScan = u.uScan;
    shader.uniforms.uScanDir = u.uScanDir;
    shader.uniforms.uGlow = u.uGlow;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aOrder;\nvarying float vKOrder;\nvarying vec3 vKWorldE;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvKOrder = aOrder;")
      // where the edge is, also as one of a lot of copies drawn together (USE_INSTANCING: InstancedLines)
      .replace("#include <project_vertex>", "#include <project_vertex>\n#ifdef USE_INSTANCING\nvKWorldE = (modelMatrix * (instanceMatrix * vec4(transformed, 1.0))).xyz;\n#else\nvKWorldE = (modelMatrix * vec4(transformed, 1.0)).xyz;\n#endif");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform vec4 uTrace;\nuniform vec3 uScan;\nuniform vec4 uScanDir;\nuniform vec3 uGlow;\nvarying float vKOrder;\nvarying vec3 vKWorldE;")
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
  if (uTrace.y > 0.5) {
    float kAlong = dot(vKWorldE, uScanDir.xyz);
    float kHead = uTrace.x - (vKOrder * 0.6 + clamp((kAlong - uTrace.z) / max(uTrace.w, 1e-3), 0.0, 1.0) * 0.4);
    if (kHead < 0.0) discard;
    float kTip = 1.0 - smoothstep(0.0, 0.06, kHead);
    float kAbove = uScan.x > 0.5 ? step(uScan.y, kAlong) : 0.0;
    float kLit = max(kAbove, kTip);
    diffuseColor = vec4(mix(diffuseColor.rgb, uGlow * (0.45 + 2.4 * kTip), kLit), mix(diffuseColor.a, 1.0, kLit));
  }`,
      );
  };
  // edges drawn before their order is worked out (and the old ones of a rebuilt part) draw whole
  (mat as unknown as { defaultAttributeValues: Record<string, number[]> }).defaultAttributeValues = { aOrder: [0] };
  mat.customProgramCacheKey = () => "kerf-edge-2";
}

/** Copy an appearance into a material and its uniforms. */
export function applyAppearance(mat: THREE.MeshPhysicalMaterial, u: PartUniforms, a: Appearance) {
  mat.color.set(a.color);
  mat.metalness = a.metalness;
  mat.roughness = a.roughness;
  mat.clearcoat = a.clearcoat;
  mat.clearcoatRoughness = a.clearcoatRoughness;
  mat.sheen = a.sheen;
  mat.sheenRoughness = a.sheenRoughness;
  mat.sheenColor.set(a.color).lerp(new THREE.Color(1, 1, 1), 0.5);
  mat.transmission = a.transmission;
  mat.thickness = a.thickness;
  mat.ior = a.ior;
  mat.iridescence = a.iridescence;
  mat.iridescenceIOR = 1.8;
  mat.iridescenceThicknessRange = [180, 520];
  mat.specularIntensity = a.specularIntensity;
  u.uDetail.value.set(a.detail, a.detailAmp, a.detailScale, a.roughVar);
  u.uTint2.value.set(a.tint2);
  u.uTintAmt.value = a.tintAmt;
  u.uEnvBoost.value = a.envBoost;
  u.uBevelR.value = a.bevel;
  mat.anisotropy = a.aniso;
  allInOne(mat);
}

/**
 * The marks of how a part was made (Make, with its value) and its box in its own frame. A turned part's sheen runs
 * round its axis whatever its finish.
 */
export function applyMake(mat: THREE.MeshPhysicalMaterial, u: PartUniforms, a: Appearance, make: Make, value: number, box: THREE.Box3 | null) {
  u.uMake.value.set(make, value);
  if (box) {
    u.uKBox0.value.copy(box.min);
    u.uKBox1.value.copy(box.max);
  }
  mat.anisotropy = make === Make.Turned ? Math.max(a.aniso, 0.55) : a.aniso;
  allInOne(mat);
}

/** Section caps: the part colour with a fine hatch, glowing while a part is being revealed. */
export function capMaterial(): { mat: THREE.MeshBasicMaterial; uGlowAmt: { value: number }; uHatch: { value: number } } {
  const uGlowAmt = { value: 0 };
  const uHatch = { value: 7 };
  const mat = new THREE.MeshBasicMaterial({ side: THREE.BackSide });
  const glow = { value: new THREE.Color(0x6d8bff).multiplyScalar(2.4) };
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGlowAmt = uGlowAmt;
    shader.uniforms.uHatch = uHatch;
    shader.uniforms.uCapGlow = glow;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uGlowAmt;\nuniform float uHatch;\nuniform vec3 uCapGlow;")
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
  float kh = fract((gl_FragCoord.x + gl_FragCoord.y) / uHatch);
  float kl = smoothstep(0.0, 0.12, kh) * (1.0 - smoothstep(0.38, 0.5, kh));
  diffuseColor.rgb *= mix(1.0, 0.62, kl);
  diffuseColor.rgb = mix(diffuseColor.rgb, uCapGlow, uGlowAmt);`,
      );
  };
  mat.customProgramCacheKey = () => "kerf-cap-1";
  return { mat, uGlowAmt, uHatch };
}
