// Photoreal view: the same parts, materials and studio lighting, path traced
// on the GPU (three-gpu-pathtracer). Light bounces between parts, metals
// reflect each other, clear plastics refract, and shadows come from the real
// size of every light. It refines sample by sample while the view is still;
// the interactive renderer covers the gaps while things move.
//
// Kerf additions on top of the library:
// - a shadow catcher: the floor shows the viewport backdrop, darkened by the
//   share of light the parts block (alpha carries the shadow), so the
//   photoreal view sits on the same set as the interactive one, with the
//   set's spot of light under the model and, on a glossy floor, the parts
//   mirrored in it (traced: the mirrored ray goes on into the scene);
// - the image premultiplied by coverage, as the interactive view keeps its own;
// - each part's finish and the marks of how it was made, drawn by the
//   interactive view's own code (partShader.ts MARKS) from the part's point in
//   its own frame (the colour attribute) and its look (a row of a table), so
//   the wood grain, print lines and tool marks are the ones the view shows;
//   baked maps on millimetre UVs (detailTextures.ts) only if that can't be;
// - the set's shadow-casting lamps (the key, big softboxes) as circular area
//   lights the size of each, adding only the light the lamp's own softbox in
//   the set does not give already (studio.ts lampsPastBoxes);
// - metals reflecting the set as strongly as the interactive view has them
//   (Appearance.envBoost).
//
// The scene's BVH is built in a worker, so a big model doesn't stall the app.

import * as THREE from "three";
import { MeshBVH, SAH, type MeshBVHOptions } from "three-mesh-bvh";
import { PathTracingSceneGenerator, ShapedAreaLight, WebGLPathTracer, type BVHWorker } from "three-gpu-pathtracer";
import { RenderTarget2DArray } from "three-gpu-pathtracer/src/uniforms/RenderTarget2DArray.js";
import { CubeToEquirectGenerator } from "three-gpu-pathtracer/src/utils/CubeToEquirectGenerator.js";
import { Detail, type Appearance } from "./appearance";
import { useStoredBlueNoise } from "./blueNoise";
import { flatten, flattenInSlices, type ShapeTree } from "./flatBvh";
import { environmentInSlices, environmentToWork, setEnvironment, type EnvReady } from "./photoEnv";
import { drain, mergeScene, packScene, sliced, Slicer, SlicesStopped, uploadScene, type SceneUniforms, type SlicePriority } from "./photoScene";
import { detailMaps, releaseDetailMaps, ROUGH_MAP_MEAN } from "./detailTextures";
import { LOOK_TEXELS, MARKS, NOISE, noiseBlock } from "./partShader";

export interface PhotoPart {
  id: string;
  geoKey: string;
  /** the interactive view's geometry: indexed positions and normals */
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  look: Appearance;
  /** drawn with this material as it is (a decoration's textured or vertex-coloured surfaces) instead of one made from the look */
  material?: THREE.Material;
  /** its look as the interactive view draws it (writeLook, LOOK_TEXELS × 4 numbers): the marks on its surface are drawn from it */
  row?: Float32Array;
}

export interface PhotoStage {
  floorZ: number;
  center: THREE.Vector3;
  /** rough size of the model, mm */
  radius: number;
  /** floor colour seen in reflections and bounce light (linear) */
  floor: THREE.Color;
  /** shadow strength on the backdrop, 0..1 */
  shadow: number;
  env: THREE.CubeTexture;
  envIntensity: number;
  /** environment turn about Z, radians */
  envRotation: number;
  key: PhotoLamp;
  /** the set's other shadow-casting lamps */
  casters: PhotoLamp[];
  /** the camera is under the floor: no floor */
  below: boolean;
  /** the set's spot of light on the floor under the model (contactShadow.ts): centre and half size (mm), linear colour, 0..1 */
  pool: { center: THREE.Vector2; half: THREE.Vector2; color: THREE.Color; amount: number };
  /** how much the floor mirrors the parts (0: not glossy), fading out between `near` and `far` mm from the pool's centre */
  gloss: { amount: number; near: number; far: number };
}

/** A shadow-casting lamp, far away: its direction, linear colour and size, and how much light it adds past its softbox in `env`. */
export interface PhotoLamp {
  dir: THREE.Vector3;
  color: THREE.Color;
  /** irradiance on a surface facing it */
  intensity: number;
  /** angular radius, degrees */
  size: number;
}

export interface PhotoQuality {
  maxSamples: number;
  /** path traced resolution relative to the canvas */
  scale: number;
  bounces: number;
}

const SHADOW_CATCHER = /* glsl */ `
kerfPathLen += surfaceHit.dist;
if ( material.matte && state.firstRay ) {
  // Kerf shadow catcher: the backdrop shows through, and alpha is how much of
  // the light reaching this point the parts block. Like the interactive view,
  // the key light casts the shadow and the surroundings add a contact shadow.
  vec3 kN = dot( surfaceHit.faceNormal, ray.direction ) < 0.0 ? surfaceHit.faceNormal : - surfaceHit.faceNormal;
  vec3 kP = stepRayOrigin( ray.origin, ray.direction, kN, surfaceHit.dist );
  // Both shares below are worked out so that, averaged over the samples, they come to what they are meant to be: a
  // ratio of a few weighted rays per sample leans dark (and toward whichever lamp a sample happened to pick).
  // Each lamp once: its shadow counts for as much of the lamps' light as it gives here, as the interactive view weighs
  // them. One direction on each is all but the same weight, so their ratio barely leans.
  float kKeyLost = 0.0;
  float kKeyAll = 0.0;
  for ( uint l = 0u; l < lights.count; l ++ ) {
    sobolBounceIndex ++;
    LightRecord kRec = randomLightSample( lights.tex, iesProfiles, lights.count, kP, vec3( ( float( l ) + 0.5 ) / float( lights.count ), rand2( 6 ) ) );
    float kW = kRec.pdf > 0.0 ? dot( kRec.emission, vec3( 0.2126, 0.7152, 0.0722 ) ) * max( dot( kRec.direction, kN ), 0.0 ) / kRec.pdf : 0.0;
    if ( ! ( kW > 0.0 ) ) continue;
    Ray kRay;
    kRay.origin = kP;
    kRay.direction = kRec.direction;
    vec3 kAtt;
    float kVis = attenuateHit( state, kRay, kRec.dist, kAtt ) ? 0.0 : dot( kAtt, vec3( 0.2126, 0.7152, 0.0722 ) );
    kKeyLost += kW * ( 1.0 - kVis );
    kKeyAll += kW;
  }
  // The surroundings: directions drawn as their light falls on the floor, so each stands for as much of it as any
  // other and the share they lose is just the share of them blocked. The map draws by luminance per texel; keeping a
  // draw with the cosine to the floor's normal times the map's squeeze toward its poles (its y axis) leaves them as
  // luminance times cosine per solid angle.
  float kEnvLost = 0.0;
  float kEnvN = 0.0;
  int kEnvRays = lights.count == 0u ? KERF_SHADOW_RAYS : KERF_SHADOW_RAYS / 2;
  bool kEnvOn = envMapInfo.totalSum > 0.0 && environmentIntensity > 0.0;
  for ( int k = 0; k < KERF_SHADOW_RAYS; k ++ ) {
    if ( ! kEnvOn || k >= kEnvRays ) break;
    sobolBounceIndex ++;
    vec4 kR = rand4( 7 );
    uvec4 kSeed = floatBitsToUint( kR ) ^ uvec4( 0x9e3779b9u * uint( k + 1 ), uvec2( gl_FragCoord.xy ), 0x85ebca6bu );
    vec3 kDir = vec3( 0.0 );
    bool kGot = false;
    for ( int t = 0; t < 24; t ++ ) {
      vec3 kCol;
      vec3 kMap;
      sampleEquirectProbability( kR.xy, kCol, kMap );
      vec3 kTry = invEnvRotation3x3 * kMap;
      float kKeepIt = sqrt( max( 1.0 - kMap.y * kMap.y, 0.0 ) ) * max( dot( kTry, kN ), 0.0 );
      if ( kR.z < kKeepIt ) {
        kDir = kTry;
        kGot = true;
        break;
      }
      kR = kerfHash( kSeed );
    }
    kEnvN += 1.0;
    if ( ! kGot ) continue;
    Ray kRay;
    kRay.origin = kP;
    kRay.direction = kDir;
    vec3 kAtt;
    float kVis = attenuateHit( state, kRay, INFINITY, kAtt ) ? 0.0 : dot( kAtt, vec3( 0.2126, 0.7152, 0.0722 ) );
    kEnvLost += 1.0 - kVis;
  }
  float kKeyOcc = kKeyAll > 0.0 ? kKeyLost / kKeyAll : 0.0;
  float kEnvOcc = kEnvN > 0.0 ? kEnvLost / kEnvN : 0.0;
  float kShadow = clamp( 1.0 - ( 1.0 - kKeyOcc ) * ( 1.0 - 0.6 * kEnvOcc ), 0.0, 1.0 );
  kShadow = kShadow < 1e-3 ? 0.0 : kShadow;
  float kSh = kShadow * kerfShadow;
  // the set's spot of light on the floor under the model, darkened by the shadow as in the interactive view
  // (contactShadow.ts): seen = light * spot * (1 - shadow) + backdrop * (1 - spot) * (1 - shadow)
  vec2 kQ = ( kP.xy - kerfPool.xy ) / max( kerfPool.zw, vec2( 1e-3 ) );
  float kSpot = kerfLight.w * ( 1.0 - smoothstep( 0.15, 1.0, length( kQ ) ) );
  // how much of the backdrop is left to show
  float kKeep = ( 1.0 - kSpot ) * ( 1.0 - kSh );
  gl_FragColor = vec4( kerfLight.rgb * kSpot * ( 1.0 - kSh ), 1.0 - kKeep );
  kerfPremult = true;
  // a glossy floor mirrors the parts (ground.ts, mirrorPlane): more toward grazing views, fading out away from the
  // model. The mirrored ray goes on into the scene, and a part it meets shows in place of that much of the backdrop
  float kGraze = 1.0 - abs( ray.direction.z );
  kerfMirrorK = kerfGloss.x * mix( 0.55, 1.0, kGraze * kGraze ) * ( 1.0 - smoothstep( kerfGloss.y, kerfGloss.z, length( kP.xy - kerfPool.xy ) ) ) * kKeep;
  if ( kerfMirrorK > 1e-3 ) {
    kerfFloorRay = true;
    state.transmissiveRay = false;
    state.throughputColor = vec3( kerfMirrorK );
    ray.origin = kP;
    ray.direction = reflect( ray.direction, kN );
    continue;
  }
  break;
}
if ( kerfFloorRay ) {
  // the floor's mirrored ray met a part
  gl_FragColor.a += kerfMirrorK;
  kerfFloorRay = false;
}`;

/**
 * The most textures a shader may read on every WebGL 2 card: the least the standard allows (MAX_TEXTURE_IMAGE_UNITS),
 * and all that Direct3D gives on Windows, where a shader over it does not link. The path tracer's comes close (16).
 */
export const TEXTURE_UNITS = 16;

/** The path tracer's defines as Kerf sets them: the values its first sample would set (no depth of field, fog or
 * background map), so it doesn't recompile, and the rays a sample sends to the lamps and the set for the floor's shadow */
export const TRACER_DEFINES = { FEATURE_DOF: 0, FEATURE_FOG: 0, FEATURE_BACKGROUND_MAP: 0, KERF_SHADOW_RAYS: 4 };

/** texels in a row of the parts' table the path tracer reads (partRows): the turn into the part's frame, then its look's marks */
export const PART_TEXELS = 9;

/**
 * Each part's finish and the marks of how it was made, as the interactive view draws them (the same code, MARKS),
 * from its point in its own frame (the colour attribute's xyz) and its row of the parts' table (the colour's w; 0:
 * none). The widths the marks fade by are a pixel's reach at the hit: a cone round the ray, as wide as a pixel at the
 * path's length (wider after rough bounces), laid on the surface. The bump is the height's slope over the surface,
 * from two more looks a pixel's width away, where it can be seen; past a few bounces nothing is drawn.
 */
const KERF_SURFACE = /* glsl */ `
uniform highp sampler2D kerfRows;
uniform float kerfPx;
// the looks a surface's marks take (3: its point, and a step along each way over it for the bump), as a uniform so no
// compiler copies the marks' code out three times over
uniform int kerfLooks;
vec3 kPx;
vec3 kPy;
vec3 kFw;
vec3 kGrain;
float kShade;
vec4 uDetail;
vec3 uTint2;
float uTintAmt;
vec4 uPly;
vec2 uMake;
vec3 uKBox0;
vec3 uKBox1;
float kW(vec3 g) {
  return abs(dot(g, kPx)) + abs(dot(g, kPy));
}
${NOISE}
${MARKS}
void kerfSurface(SurfaceHit hit, vec3 dir, float pathLen, float accumulatedRoughness, uint depth, inout SurfaceRecord surf) {
  vec4 lp = textureSampleBarycoord(attributesArray, ATTR_COLOR, hit.barycoord, hit.faceIndices.xyz);
  int row = int(lp.w + 0.5);
  // (past the table's end: a mesh the table was not made for)
  if (row >= textureSize(kerfRows, 0).y) row = 0;
  ivec2 r = ivec2(0, row);
  // how strongly it reflects the set: metals more, as the interactive view has them
  kerfBoost = row > 0 ? texelFetch(kerfRows, r, 0).w : 1.0;
  if (row <= 0 || depth > 3u) return;
  uDetail = texelFetch(kerfRows, r + ivec2(3, 0), 0);
  uMake = texelFetch(kerfRows, r + ivec2(6, 0), 0).xy;
  if (int(uDetail.x + 0.5) == 0 && uMake.x < 0.5) return;
  mat3 toPart = mat3(texelFetch(kerfRows, r, 0).xyz, texelFetch(kerfRows, r + ivec2(1, 0), 0).xyz, texelFetch(kerfRows, r + ivec2(2, 0), 0).xyz);
  vec4 t4 = texelFetch(kerfRows, r + ivec2(4, 0), 0);
  uTint2 = t4.rgb;
  uTintAmt = t4.w;
  uPly = texelFetch(kerfRows, r + ivec2(5, 0), 0);
  uKBox0 = texelFetch(kerfRows, r + ivec2(7, 0), 0).xyz;
  uKBox1 = texelFetch(kerfRows, r + ivec2(8, 0), 0).xyz;
  vec3 nW = normalize(textureSampleBarycoord(attributesArray, ATTR_NORMAL, hit.barycoord, hit.faceIndices.xyz).xyz);
  vec3 nP = normalize(toPart * nW);
  vec3 a1 = normalize(cross(dir, abs(dir.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0)));
  vec3 a2 = cross(dir, a1);
  float wide = kerfPx * pathLen * (1.0 + 16.0 * accumulatedRoughness);
  float dn = dot(dir, nW);
  dn = dn < 0.0 ? min(dn, -0.05) : max(dn, 0.05);
  kPx = toPart * ((a1 - dir * (dot(a1, nW) / dn)) * wide);
  kPy = toPart * ((a2 - dir * (dot(a2, nW) / dn)) * wide);
  kFw = abs(kPx) + abs(kPy);
  vec3 p = lp.xyz;
  bool bump = uDetail.y > 0.0 && accumulatedRoughness < 0.3;
  vec3 t1 = normalize(cross(nP, abs(nP.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0)));
  vec3 t2 = cross(nP, t1);
  float e = max(0.5 * (length(kPx) + length(kPy)), 1e-4);
  vec3 kd = vec3(0.0);
  float shade = 1.0;
  float h1 = 0.0;
  float h2 = 0.0;
  for (int k = 0; k < kerfLooks; k++) {
    if (k > 0 && !bump) break;
    kShade = 1.0;
    kGrain = vec3(1.0, 0.0, 0.0);
    vec3 q = k == 0 ? p : p + (k == 1 ? t1 : t2) * e;
    vec3 m = kDetail(q, nP);
    if (uMake.x > 0.5) m += kMake(q, nP);
    if (k == 0) {
      kd = m;
      shade = kShade;
    } else if (k == 1) {
      h1 = m.x;
    } else {
      h2 = m.x;
    }
  }
  surf.color = mix(surf.color, uTint2, clamp(kd.y * uTintAmt, 0.0, 1.0)) * shade;
  float rough = clamp(sqrt(surf.roughness) + kd.z, 0.03, 1.0);
  surf.roughness = rough * rough;
  surf.filteredRoughness = applyFilteredGlossy(surf.roughness, accumulatedRoughness);
  if (bump) {
    vec3 g = transpose(toPart) * ((t1 * (h1 - kd.x) + t2 * (h2 - kd.x)) / e);
    vec3 n = surf.normal * hit.side;
    n = normalize(n - (g - n * dot(g, n)));
    surf.normal = n * hit.side;
    surf.normalBasis = getBasisFromNormal(surf.normal);
    surf.normalInvBasis = inverse(surf.normalBasis);
  }
}
`;

/**
 * The parts' table the path tracer draws their marks from, for the merged geometry's meshes in its order: row k + 1
 * for mesh k that has a look row (row 0 is nobody's), each the turn from the world into the part's frame (its axes,
 * made unit, with how strongly it reflects the set in the first's w) and then its look's marks (writeLook's texels 4
 * to 9). Each mesh's vertices are numbered with their row in the colour's w.
 */
export function partRows(geometry: THREE.BufferGeometry, copies: { row: Float32Array | null; matrix: THREE.Matrix4; triStart: number; tris: number }[]): Float32Array<ArrayBuffer> | null {
  const col = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
  const index = geometry.index;
  if (!col || !index || col.itemSize !== 4) return null;
  const w = col.array;
  const ix = index.array;
  copies.forEach((c, k) => {
    const row = partRow(c.row, k);
    for (let i = c.triStart * 3, end = (c.triStart + c.tris) * 3; i < end; i++) w[ix[i] * 4 + 3] = row;
  });
  col.needsUpdate = true;
  return partTable(copies);
}

/** The row of the k-th copy's marks in the parts' table (partTable): 0, the empty row, for a copy without a look row. */
export const partRow = (row: Float32Array | null | undefined, k: number) => (row && row.length >= LOOK_TEXELS * 4 ? k + 1 : 0);

/** The parts' table the tracer draws the marks from: a row for each copy with a look row (partRow), after an empty one. */
export function partTable(copies: { row: Float32Array | null; matrix: THREE.Matrix4 }[]): Float32Array<ArrayBuffer> {
  const data = new Float32Array((copies.length + 1) * PART_TEXELS * 4);
  const e = new THREE.Matrix3();
  const ax = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  copies.forEach((c, k) => {
    const row = partRow(c.row, k);
    if (!row) return;
    e.setFromMatrix4(c.matrix);
    const m = e.elements;
    for (let j = 0; j < 3; j++) ax[j].set(m[j * 3], m[j * 3 + 1], m[j * 3 + 2]).normalize();
    const o = row * PART_TEXELS * 4;
    // the columns of the turn into the part's frame (its axes as rows)
    for (let j = 0; j < 3; j++) {
      data[o + j * 4] = ax[0].getComponent(j);
      data[o + j * 4 + 1] = ax[1].getComponent(j);
      data[o + j * 4 + 2] = ax[2].getComponent(j);
    }
    // its look's envBoost (writeLook texel 3's w)
    data[o + 3] = c.row![15];
    data.set(c.row!.subarray(16, 40), o + 12);
  });
  return data;
}

/**
 * Kerf's changes to the library's path tracing shader: the shadow catcher floor (SHADOW_CATCHER), the image
 * premultiplied by coverage (`premult`, with the blend patchBlend makes) and bad samples dropped. `catcher` is false
 * when the shader no longer has what the floor hooks onto: the floor then shows the backdrop alone; `marks` when the
 * parts' marks could be hooked in (KERF_SURFACE), `boost` when the light from the set off each part could be made
 * as strong as its look has it (kerfBoost), and `above` when the lights are looked for from the side of each surface
 * they light. It reads no more textures than every WebGL 2 card has (TEXTURE_UNITS).
 */
export function patchTracer(src: string, premult: boolean): { frag: string; catcher: boolean; marks: boolean; boost: boolean; above: boolean } {
  const matte = /if \( material\.matte && state\.firstRay \) \{\s*gl_FragColor = vec4\( 0\.0 \);\s*break;\s*\}/;
  // light sources met on the way and the sky: the floor's mirrored ray takes neither, the backdrop shows there
  const lightHit = /if \( ! state\.firstRay && ! state\.transmissiveRay \) \{/;
  const miss = /if \( hitType == NO_HIT \) \{/;
  const end = /gl_FragColor\.a \*= opacity;/;
  const main = /void main\(\s*\)\s*\{/;
  // each part's marks, once its surface is known
  const scatter = /scatterRec = bsdfSample\( - ray\.direction, surf \);/;
  // the set's light off a surface: sampled toward the set, and a ray from it that goes out to the set
  const nee = /vec3 directLightContribution\(/;
  const neeSet = /result = attenuatedColor \* environmentIntensity \* envColor \*/;
  const missSet = /gl_FragColor\.rgb \+= environmentIntensity \* envColor \* state\.throughputColor \* misWeight;/;
  // the lamps and the set looked for from a surface: the library starts that ray from under the surface whenever the
  // bounce goes under it (a rough gloss can send it there), and then the part itself blocks it, though only light from
  // above is ever taken; on a flat grey plate the lamps came out a tenth darker than they should
  const below = /bool isBelowSurface = ! surf\.volumeParticle && dot\( scatterRec\.direction, surf\.faceNormal \) < 0\.0;/;
  const neeFrom = /gl_FragColor\.rgb \+= directLightContribution\( - ray\.direction, surf, state, hitPoint \);/;
  const above = below.test(src) && neeFrom.test(src);
  const catcher = [matte, lightHit, miss, end, main].every((r) => r.test(src));
  const marks = catcher && scatter.test(src);
  const boost = marks && [nee, neeSet, missSet].every((r) => r.test(src));
  // Kerf has no IES lights: the array of their profiles goes, which leaves room for Kerf's own two textures (kerfRows
  // and tNoise) under TEXTURE_UNITS. The materials' array stands in where the library hands the profiles on; no light
  // reads it, as a light without a profile has -1 for it
  let frag = src.replace(/uniform sampler2DArray iesProfiles;/, "#define iesProfiles textures");
  if (catcher)
    frag = frag
      .replace(matte, SHADOW_CATCHER)
      .replace(lightHit, "if ( ! state.firstRay && ! state.transmissiveRay && ! kerfFloorRay ) {")
      .replace(miss, "if ( hitType == NO_HIT ) {\nif ( kerfFloorRay ) break;");
  if (above) frag = frag.replace(neeFrom, "gl_FragColor.rgb += directLightContribution( - ray.direction, surf, state, isBelowSurface ? stepRayOrigin( ray.origin, ray.direction, surf.faceNormal, surfaceHit.dist ) : hitPoint );");
  if (marks) frag = frag.replace(scatter, "kerfSurface( surfaceHit, ray.direction, kerfPathLen, state.accumulatedRoughness, state.depth, surf );\nscatterRec = bsdfSample( - ray.direction, surf );");
  // how strongly the last surface met reflects the set (kerfSurface sets it; 1 for all but metals)
  if (boost)
    frag = frag
      .replace(nee, "float kerfBoost = 1.0;\nvec3 directLightContribution(")
      .replace(neeSet, "result = attenuatedColor * environmentIntensity * kerfBoost * envColor *")
      .replace(missSet, "gl_FragColor.rgb += environmentIntensity * kerfBoost * envColor * state.throughputColor * misWeight;");
  // a sample that goes bad (NaN or infinite) would stay in the running average for good: keep the pixel's last
  // sample instead. The floor's samples are premultiplied already, the others are made so (or, if the blend could
  // not be changed, the floor's made straight)
  const keep = premult ? "gl_FragColor.rgb *= kerfPremult ? opacity : gl_FragColor.a;" : "if ( kerfPremult ) gl_FragColor.rgb /= max( gl_FragColor.a / max( opacity, 1e-6 ), 1e-6 );";
  frag = frag.replace(end, `gl_FragColor.a *= opacity;\n${keep}\nif ( kerfBad( gl_FragColor ) ) discard;`);
  frag = frag.replace(main, `uniform float kerfShadow;\nuniform vec4 kerfPool;\nuniform vec4 kerfLight;\nuniform vec4 kerfGloss;\n${KERF_BAD}\n${marks ? (boost ? "" : "float kerfBoost = 1.0;\n") + KERF_SURFACE : ""}\nvoid main() {\nbool kerfFloorRay = false;\nbool kerfPremult = false;\nfloat kerfMirrorK = 0.0;\nfloat kerfPathLen = 0.0;`);
  return { frag, catcher, marks, boost, above };
}

/** The library's blend of each new sample into the image, as a plain running average of premultiplied samples (null: not found). */
export function patchBlend(src: string): string | null {
  const body = /float totalAlpha[\s\S]*?gl_FragColor = vec4\( 0\.0 \);\s*\}/;
  return body.test(src) ? src.replace(body, "gl_FragColor = color1 * invOpacity + color2 * opacity;") : null;
}

const KERF_BAD = /* glsl */ `
bool kerfBad( vec4 c ) {
  uvec4 e = floatBitsToUint( c ) & 0x7f800000u;
  return any( equal( e, uvec4( 0x7f800000u ) ) );
}
// more numbers for a sample than its table row holds (the floor's draws of its surroundings): a hash of the last (pcg4d)
vec4 kerfHash( inout uvec4 v ) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.w;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v.w += v.y * v.z;
  v = v ^ ( v >> 16u );
  v.x += v.y * v.w;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v.w += v.y * v.z;
  return vec4( v ) / 4294967295.0;
}`;

/** Each vertex's point in its part's own frame, for the marks (KERF_SURFACE): xyz, and w for its row (partRows). */
function ownPoints(P: Float32Array): THREE.BufferAttribute {
  const n = P.length / 3;
  const C = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    C[i * 4] = P[i * 3];
    C[i * 4 + 1] = P[i * 3 + 1];
    C[i * 4 + 2] = P[i * 3 + 2];
  }
  return new THREE.BufferAttribute(C, 4);
}

/** The faces of a mesh drawn as a thread on the cylinder that stands in for it (src/kernel/threadMarks.ts), by their first index. */
function threadFaces(src: THREE.BufferGeometry): Set<number> | null {
  const thr = src.getAttribute("aThread") as THREE.BufferAttribute | undefined;
  if (!thr) return null;
  const index = src.getIndex();
  const count = index ? index.count : thr.count;
  const out = new Set<number>();
  for (let f = 0; f < count; f += 3) {
    const i0 = index ? index.getX(f) : f;
    const code = readCode(thr.getX(i0));
    if (!code) continue;
    // between the thread's ends: a plain shank on the same axis stays plain
    let y = 0;
    for (let j = 0; j < 3; j++) y += thr.getY(index ? index.getX(f + j) : f + j) / 3;
    if (y >= -0.02 && y <= code.turns + 0.02) out.add(f);
  }
  return out.size ? out : null;
}

/** A thread's code (threadMarks.ts threadCode) read back: hand, starts and turns; null off a thread. */
function readCode(x: number): { hand: number; starts: number; turns: number } | null {
  const ax = Math.abs(x);
  if (ax < 0.5) return null;
  const form = Math.floor(ax / 65536);
  const starts = Math.floor((ax - form * 65536) / 4096);
  return { hand: Math.sign(x), starts: Math.max(1, starts), turns: ax - form * 65536 - starts * 4096 };
}

/** faces made between yields, in boxSteps and threadSteps (about a millisecond's work) */
const FACES_A_RUN = 2048;

/**
 * Copy a mesh into one the path tracer can texture: unindexed, with UVs in
 * tile units projected onto each triangle's dominant plane (top faces run
 * diagonally, like a printer's top skin), and tangents to match. The faces
 * that draw a thread are left out (they go in threadProjected's copy); null
 * when nothing is left.
 */
export function boxProjected(src: THREE.BufferGeometry, tile: number): THREE.BufferGeometry | null {
  return drain(boxSteps(src, tile));
}

/** boxProjected a run of faces at a time, yielding between runs (photoScene.ts sliced). */
export function* boxSteps(src: THREE.BufferGeometry, tile: number): Generator<void, THREE.BufferGeometry | null, void> {
  const pos = src.getAttribute("position") as THREE.BufferAttribute;
  const nor = src.getAttribute("normal") as THREE.BufferAttribute;
  const index = src.getIndex();
  const all = index ? index.count : pos.count;
  const skip = threadFaces(src);
  const faces: number[] | null = skip ? [] : null;
  if (faces) for (let f = 0; f < all; f += 3) if (!skip!.has(f)) faces.push(f);
  const count = faces ? faces.length * 3 : all;
  if (!count) return null;
  const P = new Float32Array(count * 3);
  const Nn = new Float32Array(count * 3);
  const UV = new Float32Array(count * 2);
  const T = new Float32Array(count * 4);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const fn = new THREE.Vector3();
  const n = new THREE.Vector3();
  const t = new THREE.Vector3();
  const bt = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const ot = new THREE.Vector3();
  const s = Math.SQRT1_2;
  const k = 1 / tile;
  for (let q = 0; q < count; q += 3) {
    if (q && q % (FACES_A_RUN * 3) === 0) yield;
    const f = faces ? faces[q / 3] : q;
    const i0 = index ? index.getX(f) : f;
    const i1 = index ? index.getX(f + 1) : f + 1;
    const i2 = index ? index.getX(f + 2) : f + 2;
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    c.fromBufferAttribute(pos, i2);
    fn.subVectors(c, b).cross(tmp.subVectors(a, b)).normalize();
    const ax = Math.abs(fn.x);
    const ay = Math.abs(fn.y);
    const az = Math.abs(fn.z);
    // u axis (tangent) and v axis (bitangent) of the projection
    if (az >= ax && az >= ay) {
      t.set(s, -s, 0);
      bt.set(s, s, 0);
    } else if (ax >= ay) {
      t.set(0, 1, 0);
      bt.set(0, 0, 1);
    } else {
      t.set(1, 0, 0);
      bt.set(0, 0, 1);
    }
    // on a rounded edge the smooth vertex normals can lie along the projected
    // u axis; the path tracer builds its bitangent as cross(normal, tangent),
    // so lead with the v axis there instead
    const lead =
      Math.abs(n.fromBufferAttribute(nor, i0).dot(t)) > 0.9 || Math.abs(n.fromBufferAttribute(nor, i1).dot(t)) > 0.9 || Math.abs(n.fromBufferAttribute(nor, i2).dot(t)) > 0.9
        ? bt
        : t;
    for (let j = 0; j < 3; j++) {
      const vi = j === 0 ? i0 : j === 1 ? i1 : i2;
      const o = q + j;
      const p = j === 0 ? a : j === 1 ? b : c;
      P[o * 3] = p.x;
      P[o * 3 + 1] = p.y;
      P[o * 3 + 2] = p.z;
      n.fromBufferAttribute(nor, vi);
      Nn[o * 3] = n.x;
      Nn[o * 3 + 1] = n.y;
      Nn[o * 3 + 2] = n.z;
      UV[o * 2] = p.dot(t) * k;
      UV[o * 2 + 1] = p.dot(bt) * k;
      // tangent along the leading axis, at right angles to this vertex's normal
      ot.copy(lead).addScaledVector(n, -n.dot(lead));
      if (ot.lengthSq() < 1e-8) ot.copy(lead === t ? bt : t).addScaledVector(n, -n.dot(lead === t ? bt : t));
      ot.normalize();
      // three.js rebuilds the bitangent as cross(normal, tangent) * w; it must follow +v (or -u when v leads)
      const w = tmp.crossVectors(n, ot).dot(lead === t ? bt : t) * (lead === t ? 1 : -1) < 0 ? -1 : 1;
      if (lead === t) {
        T[o * 4] = ot.x;
        T[o * 4 + 1] = ot.y;
        T[o * 4 + 2] = ot.z;
        T[o * 4 + 3] = w;
      } else {
        // the tangent must still point along +u: rebuild it from the v-led frame
        tmp.crossVectors(ot, n).multiplyScalar(w);
        T[o * 4] = tmp.x;
        T[o * 4 + 1] = tmp.y;
        T[o * 4 + 2] = tmp.z;
        T[o * 4 + 3] = w;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Nn, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(UV, 2));
  g.setAttribute("tangent", new THREE.BufferAttribute(T, 4));
  // (no bounds worked out: the tracer's scene is never drawn by three.js, and its tree has its own)
  g.setAttribute("color", ownPoints(P));
  return g;
}

/**
 * The faces of a mesh that draw a thread, copied for the path tracer with the thread as a map (threadMap): unindexed,
 * u the turn round the thread's axis and v the thread's phase in pitches (as the part shader works it out: pitches
 * along the axis, and a pitch a turn for each start), so the map repeats once a pitch and the seam where the angle
 * wraps falls on a whole pitch. Null when the mesh draws no thread.
 */
export function threadProjected(src: THREE.BufferGeometry): THREE.BufferGeometry | null {
  return drain(threadSteps(src));
}

/** threadProjected a run of faces at a time, yielding between runs. */
export function* threadSteps(src: THREE.BufferGeometry): Generator<void, THREE.BufferGeometry | null, void> {
  const faces = threadFaces(src);
  if (!faces) return null;
  const pos = src.getAttribute("position") as THREE.BufferAttribute;
  const nor = src.getAttribute("normal") as THREE.BufferAttribute;
  const thr = src.getAttribute("aThread") as THREE.BufferAttribute;
  const index = src.getIndex();
  const n = faces.size * 3;
  const P = new Float32Array(n * 3);
  const Nn = new Float32Array(n * 3);
  const UV = new Float32Array(n * 2);
  const T = new Float32Array(n * 4);
  const p = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const tu = new THREE.Vector3();
  const tv = new THREE.Vector3();
  const nv = new THREE.Vector3();
  const ot = new THREE.Vector3();
  const bt = new THREE.Vector3();
  const uv = [0, 0, 0, 0, 0, 0];
  let o = 0;
  for (const f of faces) {
    if (o && o % (FACES_A_RUN * 3) === 0) yield;
    const v0 = index ? index.getX(f) : f;
    const v1 = index ? index.getX(f + 1) : f + 1;
    const v2 = index ? index.getX(f + 2) : f + 2;
    const code = readCode(thr.getX(v0))!;
    let u0 = 0;
    for (let j = 0; j < 3; j++) {
      const vj = j === 0 ? v0 : j === 1 ? v1 : v2;
      p[j].fromBufferAttribute(pos, vj);
      let u = Math.atan2(thr.getW(vj), thr.getZ(vj)) / (2 * Math.PI);
      // the turn unwrapped across the face, so it doesn't jump at the seam
      if (j === 0) u0 = u;
      else u += Math.round(u0 - u);
      uv[j * 2] = u;
      uv[j * 2 + 1] = thr.getY(vj) + code.hand * code.starts * u;
    }
    // the map's u and v directions on the face, to lay its tangents along
    e1.subVectors(p[1], p[0]);
    e2.subVectors(p[2], p[0]);
    const du1 = uv[2] - uv[0];
    const dv1 = uv[3] - uv[1];
    const du2 = uv[4] - uv[0];
    const dv2 = uv[5] - uv[1];
    const det = du1 * dv2 - du2 * dv1;
    const ok = Math.abs(det) > 1e-12;
    if (ok) {
      tu.copy(e1).multiplyScalar(dv2).addScaledVector(e2, -dv1).divideScalar(det);
      tv.copy(e2).multiplyScalar(du1).addScaledVector(e1, -du2).divideScalar(det);
    }
    for (let j = 0; j < 3; j++) {
      const vi = j === 0 ? v0 : j === 1 ? v1 : v2;
      P[o * 3] = p[j].x;
      P[o * 3 + 1] = p[j].y;
      P[o * 3 + 2] = p[j].z;
      nv.fromBufferAttribute(nor, vi);
      Nn[o * 3] = nv.x;
      Nn[o * 3 + 1] = nv.y;
      Nn[o * 3 + 2] = nv.z;
      UV[o * 2] = uv[j * 2];
      UV[o * 2 + 1] = uv[j * 2 + 1];
      // tangent along +u at right angles to the normal; three.js rebuilds the bitangent as cross(normal, tangent) * w,
      // which must follow +v
      if (ok) ot.copy(tu).addScaledVector(nv, -nv.dot(tu));
      if (!ok || ot.lengthSq() < 1e-12) {
        // no u direction to follow: any at right angles to the normal
        ot.set(nv.y, -nv.x, 0);
        if (ot.lengthSq() < 1e-12) ot.set(0, nv.z, -nv.y);
      }
      ot.normalize();
      const w = ok && bt.crossVectors(nv, ot).dot(tv) < 0 ? -1 : 1;
      T[o * 4] = ot.x;
      T[o * 4 + 1] = ot.y;
      T[o * 4 + 2] = ot.z;
      T[o * 4 + 3] = w;
      o++;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Nn, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(UV, 2));
  g.setAttribute("tangent", new THREE.BufferAttribute(T, 4));
  // (no bounds worked out: the tracer's scene is never drawn by three.js, and its tree has its own)
  g.setAttribute("color", ownPoints(P));
  return g;
}

let threadMapTex: THREE.DataTexture | null = null;

/**
 * A thread's ridges as a normal map, a pitch down v: the ISO profile as the part shader draws it (partShader.ts
 * THREAD: flats an eighth of a pitch at the crest and a quarter at the root, 0.541 of a pitch deep), so its flanks
 * lean at 60 degrees whatever the pitch.
 */
export function threadMap(): THREE.DataTexture {
  if (threadMapTex) return threadMapTex;
  const H = 256;
  const data = new Uint8Array(4 * H * 4);
  for (let y = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    const tri = 1 - Math.abs(2 * v - 1);
    // the height's slope along v (pitches a pitch), up the first flank and down the second
    const flank = tri > 0.25 && tri < 0.875 ? (0.541 * 2) / 0.625 : 0;
    const slope = v < 0.5 ? flank : -flank;
    const len = Math.hypot(slope, 1);
    const nx = 0;
    const ny = -slope / len;
    const nz = 1 / len;
    for (let x = 0; x < 4; x++) {
      const k = (y * 4 + x) * 4;
      data[k] = Math.round((nx * 0.5 + 0.5) * 255);
      data[k + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[k + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[k + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, 4, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  threadMapTex = t;
  return t;
}

/** A path tracer material for an appearance's threads: its colour and finish, the thread as its only map. */
export function threadMaterial(a: Appearance): THREE.MeshPhysicalMaterial {
  const m = photoMaterial({ ...a, detail: Detail.None, detailAmp: 0 }).mat;
  m.normalMap = threadMap();
  m.normalScale.set(1, 1);
  return m;
}

/** A path tracer material for an appearance, with its surface detail as maps. */
export function photoMaterial(a: Appearance, maps = true): { mat: THREE.MeshPhysicalMaterial; tile: number } {
  const m = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
  m.color.set(a.color);
  m.metalness = a.metalness;
  m.roughness = a.roughness;
  m.clearcoat = a.clearcoat;
  m.clearcoatRoughness = a.clearcoatRoughness;
  m.sheen = a.sheen;
  m.sheenRoughness = a.sheenRoughness;
  m.sheenColor.set(a.color).lerp(new THREE.Color(1, 1, 1), 0.5);
  m.transmission = a.transmission;
  m.thickness = a.thickness;
  m.ior = a.ior;
  m.iridescence = a.iridescence;
  m.iridescenceIOR = 1.8;
  m.iridescenceThicknessRange = [180, 520];
  m.specularIntensity = a.specularIntensity;
  let tile = 1;
  const baked = maps && a.detail !== Detail.None && a.detailAmp > 0 ? detailMaps(a.detail) : null;
  if (baked) {
    tile = baked.cells * a.detailScale;
    const f = (a.detailAmp * baked.slope) / tile;
    m.normalMap = baked.normal;
    m.normalScale.set(f, f);
    if (a.roughVar > 0) {
      m.roughnessMap = baked.rough;
      m.roughness = Math.min(1, a.roughness / ROUGH_MAP_MEAN);
    }
    if (baked.color && a.tintAmt > 0) {
      m.map = baked.color;
      m.color.multiplyScalar(1 / baked.colorMean);
    }
  }
  return { mat: m, tile };
}

/** The library's private parts that Kerf patches, sizes and frees. */
interface Internals {
  isCompiling: boolean;
  _pathTracer: {
    material: THREE.ShaderMaterial;
    compileMaterial(): Promise<unknown>;
    _fsQuad: { _mesh: THREE.Mesh };
    _blendQuad: { material: THREE.ShaderMaterial };
    _primaryTarget: THREE.WebGLRenderTarget;
    _blendTargets: THREE.WebGLRenderTarget[];
    dispose(): void;
  };
  _lowResPathTracer: { dispose(): void };
  _quad: { dispose(): void; material: THREE.Material };
  _generator: PathTracingSceneGenerator;
  _colorBackground?: THREE.Texture | null;
  _internalBackground?: THREE.Texture | null;
  /** what setScene leaves (WebGLPathTracer._updateFromResults), set by buildInSlices in its place */
  _materials: THREE.Material[] | null;
  _previousScene: THREE.Object3D | null;
  scene: THREE.Object3D | null;
  camera: THREE.Camera | null;
}

/** What a BVH worker sends back (bvh.worker.ts). */
interface WorkerReply {
  id: number;
  error: string | null;
  serialized: { roots: ArrayBuffer[]; index: Uint32Array | Uint16Array | null; indirectBuffer?: Uint32Array | Uint16Array | null };
  position: Float32Array;
}

/** A mesh of the photoreal scene as the merged geometry holds it: the shape, where its triangles start, where it stands. */
interface Copy {
  key: string;
  geometry: THREE.BufferGeometry;
  triStart: number;
  tris: number;
  matrix: THREE.Matrix4;
  /** its part's look row (PhotoPart.row), when the tracer draws its marks */
  row: Float32Array | null;
}

/** Workers for the BVH: up to this many, one fewer than the processor's threads. */
const BVH_WORKERS = Math.max(1, Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2) - 1));
/** A worker more for each this many triangles to build. */
const BVH_TRIS_A_WORKER = 50_000;

/**
 * Builds the photoreal view's BVH off the main thread (bvh.worker.ts: three-mesh-bvh's builder, bundled as Kerf's own
 * so it loads the same way in development and in the build). Each distinct shape gets a tree of its own, in its own
 * frame, built once on whichever of a few workers is least busy and kept while the scene has the shape; the scene's
 * tree is those trees put where the copies stand (flatBvh.ts). The shapes are the meshes of `scene`, which the
 * library merges in a known order (by uuid) with a group each; anything else is built whole, as one tree.
 */
class BVHBuilder implements BVHWorker {
  private workers: Worker[] = [];
  private jobs = new Map<number, { resolve: (d: WorkerReply) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private trees = new Map<string, ShapeTree>();
  private closed = false;
  /** the scene whose meshes the next merged geometry is made of */
  scene: THREE.Object3D | null = null;
  /** how the last build went, for diagnostics: ms, and what was built */
  last = { ms: 0, shapes: 0, built: 0, builtTris: 0, tris: 0, flat: false };
  /** the parts' table for the last merged geometry (partRows), null when its meshes could not be told apart */
  rows: Float32Array<ArrayBuffer> | null = null;

  constructor() {
    this.workers.push(this.spawn());
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./bvh.worker.ts", import.meta.url), { type: "module", name: "kerf-bvh" });
    w.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      // progress reports carry no tree
      if (!data.serialized && !data.error) return;
      const job = this.jobs.get(data.id);
      if (!job) return;
      this.jobs.delete(data.id);
      if (data.error) job.reject(new Error(String(data.error)));
      else job.resolve(data);
    };
    w.onerror = (e) => {
      const err = new Error(e.message || "the BVH worker could not start");
      for (const j of this.jobs.values()) j.reject(err);
      this.jobs.clear();
    };
    return w;
  }

  private run(w: Worker, position: Float32Array, index: Uint32Array | Uint16Array | null, options: object): Promise<WorkerReply> {
    const id = this.nextId++;
    const transfer = [position.buffer as ArrayBuffer];
    if (index) transfer.push(index.buffer as ArrayBuffer);
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      w.postMessage({ id, index, position, options }, transfer);
    });
  }

  /** `s`: the scene's tree put together a slice at a time (photoScene.ts) */
  async generate(geometry: THREE.BufferGeometry, options: MeshBVHOptions = {}, s?: Slicer): Promise<MeshBVH> {
    if (this.closed) throw new Error("the BVH worker is closed");
    const t0 = performance.now();
    const copies = this.copies(geometry);
    // (numbered before the build: the library uploads the colours once it has the tree)
    this.rows = copies ? partRows(geometry, copies) : null;
    const bvh = copies ? await this.flat(geometry, copies, options, s) : await this.whole(geometry, options);
    geometry.boundingBox = bvh.getBoundingBox(new THREE.Box3());
    this.last.ms = Math.round(performance.now() - t0);
    this.last.flat = !!copies;
    return bvh;
  }

  /** The merged geometry's meshes, in its order, or null when they can't be matched to it. */
  private copies(geometry: THREE.BufferGeometry): Copy[] | null {
    if (!this.scene) return null;
    const meshes: THREE.Mesh[] = [];
    this.scene.traverseVisible((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    // the library's own order (StaticGeometryGenerator)
    meshes.sort((a, b) => (a.uuid > b.uuid ? 1 : a.uuid < b.uuid ? -1 : 0));
    const groups = geometry.groups;
    if (!meshes.length || groups.length !== meshes.length || !geometry.index) return null;
    const out: Copy[] = [];
    let next = 0;
    for (let k = 0; k < meshes.length; k++) {
      const m = meshes[k];
      const g = m.geometry;
      const pos = g.getAttribute("position");
      if (!pos || !(pos instanceof THREE.BufferAttribute) || Array.isArray(m.material)) return null;
      const count = g.index ? g.index.count : pos.count;
      const grp = groups[k];
      if (grp.start !== next || grp.count !== count || count % 3) return null;
      next += count;
      out.push({ key: `${g.uuid}|${pos.version}|${g.index?.version ?? -1}|${count}`, geometry: g, triStart: grp.start / 3, tris: count / 3, matrix: m.matrixWorld, row: (m.userData.kerfRow as Float32Array | undefined) ?? null });
    }
    return next === geometry.index.count ? out : null;
  }

  /** The scene's tree from its shapes' trees: the shapes not built yet are built first, shared out over the workers. */
  private async flat(geometry: THREE.BufferGeometry, copies: Copy[], options: MeshBVHOptions, s?: Slicer): Promise<MeshBVH> {
    const want = new Map<string, Copy>();
    for (const c of copies) if (!this.trees.has(c.key)) want.set(c.key, c);
    const todo = [...want.values()].sort((a, b) => b.tris - a.tris);
    const tris = todo.reduce((s, c) => s + c.tris, 0);
    const count = Math.min(BVH_WORKERS, Math.max(1, Math.ceil(tris / BVH_TRIS_A_WORKER)));
    while (this.workers.length < count) this.workers.push(this.spawn());
    // biggest first, each to the least busy worker
    const load = new Array(count).fill(0);
    const opts = { strategy: options.strategy, maxLeafTris: options.maxLeafTris, indirect: true };
    const jobs: Promise<void>[] = [];
    for (const c of todo) {
      // (a slice ends between shapes: each is copied to go)
      if (s) await s.check();
      let w = 0;
      for (let k = 1; k < count; k++) if (load[k] < load[w]) w = k;
      load[w] += c.tris;
      const g = c.geometry;
      // copies: the live view keeps drawing with these
      const pa = g.getAttribute("position").array;
      const position = pa instanceof Float32Array ? pa.slice() : Float32Array.from(pa as ArrayLike<number>);
      const ia = g.index?.array;
      const index = !ia ? null : ia instanceof Uint32Array ? ia.slice() : new Uint32Array(ia as ArrayLike<number>);
      const job = this.run(this.workers[w], position, index, opts).then((d) => {
        const t = d.serialized;
        if (t.roots.length !== 1 || !t.indirectBuffer) throw new Error("a shape's BVH came back in pieces");
        this.trees.set(c.key, { root: t.roots[0], indirect: t.indirectBuffer });
      });
      // (handled here too, while later shapes are still being sent: Promise.all below has it)
      job.catch(() => {});
      jobs.push(job);
    }
    const all = Promise.all(jobs);
    await (s ? s.wait(all) : all);
    // shapes the scene no longer has
    const used = new Set(copies.map((c) => c.key));
    for (const k of [...this.trees.keys()]) if (!used.has(k)) this.trees.delete(k);
    const placed = copies.map((c) => ({ tree: this.trees.get(c.key)!, triStart: c.triStart, matrix: c.matrix.elements }));
    const { root, indirect } = s ? await flattenInSlices(placed, () => s.check()) : flatten(placed);
    this.last.shapes = used.size;
    this.last.built = todo.length;
    this.last.builtTris = tris;
    this.last.tris = indirect.length;
    return MeshBVH.deserialize({ roots: [root], index: null, indirectBuffer: indirect } as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false });
  }

  /** The merged geometry as one tree, on one worker (its arrays go there and back). */
  private async whole(geometry: THREE.BufferGeometry, options: MeshBVHOptions): Promise<MeshBVH> {
    const index = geometry.index ? (geometry.index.array as Uint32Array | Uint16Array) : null;
    const position = geometry.getAttribute("position").array as Float32Array;
    const d = await this.run(this.workers[0], position, index, { ...options, onProgress: null, includedProgressCallback: false, groups: [...geometry.groups] });
    const bvh = MeshBVH.deserialize(d.serialized as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false });
    // the arrays went to the worker and back: put the returned ones in place
    (geometry.getAttribute("position") as THREE.BufferAttribute).array = d.position;
    const ix = d.serialized.index;
    if (ix) {
      if (geometry.index) geometry.index.array = ix;
      else geometry.setIndex(new THREE.BufferAttribute(ix, 1, false));
    }
    this.last.tris = (geometry.index ? geometry.index.count : position.length / 3) / 3;
    return bvh;
  }

  dispose() {
    this.closed = true;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const j of this.jobs.values()) j.reject(new Error("the BVH worker is closed"));
    this.jobs.clear();
    this.trees.clear();
  }
}

/** Free whatever a path tracing uniform holds on the GPU: a texture, or a struct of them. */
function disposeUniform(v: unknown) {
  if (!v || typeof v !== "object") return;
  if (v instanceof THREE.Texture) return v.dispose();
  const o = v as { dispose?: () => void };
  if (typeof o.dispose === "function") o.dispose();
  for (const x of Object.values(o)) if (x instanceof THREE.Texture) x.dispose();
}

/** A number that changes with any of a look row's values (FNV-1a over their bits). */
function rowHash(row: Float32Array) {
  const u = new Uint32Array(row.buffer, row.byteOffset, row.length);
  let h = 2166136261;
  for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 16777619) >>> 0;
  return h;
}

function signature(parts: PhotoPart[], st: PhotoStage) {
  const out: string[] = [];
  for (const p of parts) out.push(p.id, p.geoKey, p.material?.uuid ?? p.look.key, p.row ? String(rowHash(p.row)) : "", ...Array.from(p.matrix.elements, (e) => e.toFixed(4)));
  out.push(st.floorZ.toFixed(3), String(st.below));
  return out.join("|");
}

/** A part's keys in the signature, each by itself (to say which changed: see PhotoRenderer.partsChanged). */
interface PartKeys {
  shape: string;
  look: string;
  numbers: string;
  place: string;
}

const partKeys = (p: PhotoPart): PartKeys => ({ shape: p.geoKey, look: p.material?.uuid ?? p.look.key, numbers: p.row ? String(rowHash(p.row)) : "", place: Array.from(p.matrix.elements, (e) => e.toFixed(4)).join(",") });

const lampSignature = (k: PhotoLamp) => [k.dir.x.toFixed(5), k.dir.y.toFixed(5), k.dir.z.toFixed(5), k.color.getHexString(), k.intensity.toFixed(4), k.size];

function stageSignature(st: PhotoStage) {
  return [st.env.uuid, st.envIntensity, st.envRotation.toFixed(5), ...lampSignature(st.key), ...st.casters.flatMap(lampSignature), st.shadow, st.floor.getHexString(), st.center.x.toFixed(2), st.center.y.toFixed(2), st.center.z.toFixed(2), st.radius.toFixed(2), ...[st.pool.center.x, st.pool.center.y, st.pool.half.x, st.pool.half.y].map((v) => v.toFixed(2)), st.pool.color.getHexString(), st.pool.amount, st.gloss.amount, st.gloss.near.toFixed(2), st.gloss.far.toFixed(2)].join("|");
}

/** The set's signature by its parts' names (to say which changed: see PhotoRenderer.setChanged). */
function stageParts(st: PhotoStage): Record<string, string> {
  return {
    "the environment": `${st.env.uuid} ${st.envIntensity} ${st.envRotation.toFixed(5)}`,
    "the key": lampSignature(st.key).join(" "),
    "the other lamps": st.casters.map((c) => lampSignature(c).join(" ")).join(", "),
    "the shadow": String(st.shadow),
    "the floor's colour": st.floor.getHexString(),
    "the middle": [st.center.x, st.center.y, st.center.z, st.radius].map((v) => v.toFixed(2)).join(" "),
    "the spot of light": `${[st.pool.center.x, st.pool.center.y, st.pool.half.x, st.pool.half.y].map((v) => v.toFixed(2)).join(" ")} ${st.pool.color.getHexString()} ${st.pool.amount}`,
    "the gloss": `${st.gloss.amount} ${st.gloss.near.toFixed(2)} ${st.gloss.far.toFixed(2)}`,
  };
}

/**
 * A lamp as a disc far away, as wide across the sky as the set's light, giving the model `lamp.intensity` (a uniform
 * disc of angular radius a gives radiance × π sin²a); off when it adds nothing. A thousand model sizes away, so its
 * light is the same all over the model, as the interactive view's lamps (directions) give it: at twenty sizes the side
 * of a board nearer the key had 7% more light than the far side.
 */
function aim(light: ShapedAreaLight, lamp: PhotoLamp, st: PhotoStage) {
  const dist = Math.max(st.radius, 20) * 1000;
  const a = THREE.MathUtils.degToRad(Math.max(0.5, lamp.size));
  light.width = light.height = 2 * dist * Math.tan(a);
  light.color.copy(lamp.color);
  light.intensity = lamp.intensity / (Math.PI * Math.sin(a) ** 2);
  light.visible = lamp.intensity > 1e-4;
  light.position.copy(st.center).addScaledVector(lamp.dir, dist);
  light.lookAt(st.center);
  light.updateMatrixWorld();
}

export class PhotoRenderer {
  private pt: WebGLPathTracer;
  private scene = new THREE.Scene();
  private parts = new THREE.Group();
  private catcher: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private light: ShapedAreaLight;
  /** the set's other shadow-casting lamps (PhotoStage.casters) */
  private lamps: ShapedAreaLight[] = [];
  /** the parts' shapes as the path tracer takes them (null: nothing of that kind, e.g. a part all thread) */
  private geos = new Map<string, THREE.BufferGeometry | null>();
  private mats = new Map<string, { mat: THREE.MeshPhysicalMaterial; tile: number; look: Appearance; bump: number; fade: number }>();
  /** the looks' thread materials (threadMaterial) */
  private threadMats = new Map<string, THREE.MeshPhysicalMaterial>();
  private shadow = { value: 0.8 };
  /** the parts' table the marks are drawn from (partRows), and a pixel's angle at the trace's size (radians) */
  private rowsU = { kerfRows: { value: new THREE.DataTexture(new Float32Array(PART_TEXELS * 4), PART_TEXELS, 1, THREE.RGBAFormat, THREE.FloatType) }, kerfPx: { value: 0.001 }, kerfLooks: { value: 3 } };
  /** the tracer draws each part's marks itself (KERF_SURFACE): no baked maps */
  readonly marks: boolean;
  /** the floor's spot of light (centre xy, half size zw; colour rgb, amount w) and gloss (amount, fade near, far) */
  private floorU = { kerfPool: { value: new THREE.Vector4(0, 0, 1, 1) }, kerfLight: { value: new THREE.Vector4() }, kerfGloss: { value: new THREE.Vector4(0, 1, 2, 0) } };
  private sig = "";
  private stageSig = "";
  /** each part's keys and the set's at the last change of either, to say what changed (see sync) */
  private lastParts = new Map<string, PartKeys>();
  private lastFloor = "";
  private lastSet: Record<string, string> = {};
  /** the last times the picture started again, and why (for the timing benches: bench/photoreal.cjs) */
  readonly restarts: { at: number; why: string }[] = [];
  private needScene = true;
  private needStage = true;
  private needCamera = true;
  private needMaterials = false;
  private lastPos = new THREE.Vector3(Infinity, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private lastProj = new THREE.Matrix4();
  private linearOk: boolean;
  private builder: BVHBuilder | null = null;
  /** what the next build makes the scene from: with the workers, the scene is made as the build's first part, a slice at a time (buildInSlices) */
  private pending: { parts: PhotoPart[]; st: PhotoStage } | null = null;
  /** the running build's slices */
  private slicer: Slicer | null = null;
  /** the running build was asked for ahead of time, at rest (prepare), not by the view switched on (render) */
  private ahead = false;
  /** set by the view: true while it is busy drawing, when a build made ahead of time waits for it */
  holdAhead: (() => boolean) | null = null;
  /** dispose was called: a build stops at its next slice */
  private disposed = false;
  /** what draws the set's cube out flat for its light to be worked out (photoEnv.ts), its shader kept for the next set */
  private equirect: CubeToEquirectGenerator | null = null;
  /** the set's light could not be worked out in slices once: the library's own from then on */
  private envAtOnce = false;
  /** how the last build in slices went, for diagnostics: how long it took, its longest slice (ms), how many there were and the long ones */
  lastBuild: { ms: number; longest: number; slices: number; long: [string, number][]; meshes?: number; materials?: number; triangles?: number } = { ms: 0, longest: 0, slices: 0, long: [] };
  /** the material's texture arrays: render targets, which only free with the target itself */
  private arrays: RenderTarget2DArray[];
  /** the BVH is being built in the worker */
  private building = false;
  /** path tracing shaders compiling in the background */
  private compiling = 0;
  /** the view was off (its image buffers freed, or the scene made ready ahead of time): the next sync starts the image again, at once */
  private released = false;
  /** a sample has been traced, so the shader is compiled */
  private warm = false;
  /** when the scene or camera last changed (ms) */
  changedAt = 0;
  /** the image started over because the view was switched on, not because something moved: trace at once */
  startNow = false;
  /** tiles traced each frame (see adaptTiles) */
  private perFrame = 1;
  /** the tiles sent to the card and not yet traced by it, by their fences, oldest first (see render) */
  private fences: { sync: WebGLSync; at: number }[] = [];
  /** when the card was last seen to have traced all it was sent (ms) */
  private doneAt = 0;
  /** frames that sent no tiles because the card was still tracing the ones before (diagnostics) */
  waits = 0;
  /** until when (ms) the frames may run longer, to have the first samples soon after a start */
  private burstUntil = 0;
  /** the shortest frame seen lately (ms): about the screen's refresh */
  private vsync = 16.7;
  quality: PhotoQuality = { maxSamples: 512, scale: 1, bounces: 5 };
  /** the shader could not be patched: floors render without shadows */
  readonly catcherMissing: boolean;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private camera: THREE.PerspectiveCamera,
  ) {
    // the library's blue noise from a stored table, not generated for each tracer (blueNoise.ts)
    useStoredBlueNoise();
    this.pt = new WebGLPathTracer(renderer);
    this.pt.renderToCanvas = false;
    this.pt.renderDelay = 0;
    this.pt.minSamples = 1;
    this.pt.fadeDuration = 0;
    this.pt.dynamicLowRes = false;
    this.pt.rasterizeScene = false;
    this.pt.multipleImportanceSampling = true;
    this.pt.transmissiveBounces = 8;
    this.pt.filterGlossyFactor = 0.5;
    this.pt.textureSize.set(256, 256);
    this.linearOk = renderer.extensions.has("OES_texture_float_linear");
    try {
      this.builder = new BVHBuilder();
      this.pt.setBVHWorker(this.builder);
    } catch (e) {
      console.warn("Photoreal: no BVH worker, building on the main thread", e);
    }

    // The path tracing shader is huge, and with Direct3D (Windows) one compile
    // takes many seconds. Left alone, the library compiled it three times
    // (here, then once for each define its first sample changes), all as the
    // canvas variant with sRGB output, so the first tile, drawn into a float
    // target, compiled a fourth on the spot and froze the app. Compile it
    // once, in the background, as the variant the trace draws with.
    const inner = this.inner._pathTracer;
    inner.compileMaterial = () => {
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(inner._primaryTarget);
      const done = renderer.compileAsync(inner._fsQuad._mesh, camera);
      renderer.setRenderTarget(prev);
      this.compiling++;
      void done.then(() => this.compiling--);
      return done;
    };

    // patch the shadow catcher into the path tracing shader
    const m = inner.material;
    Object.assign(m.defines, TRACER_DEFINES);
    // the image premultiplied by coverage, as the pipeline takes it: the library's own blend of each sample into the
    // image weighs colours by their alpha, which left the edges of parts against the set too bright
    const blend = this.inner._pathTracer._blendQuad.material;
    const linear = patchBlend(blend.fragmentShader);
    if (linear) blend.fragmentShader = linear;
    // (or else at least blend only where there is real coverage: a faint shadow can round its summed alpha to zero)
    else blend.fragmentShader = blend.fragmentShader.replace(/if \( color1\.a != 0\.0 \|\| color2\.a != 0\.0 \)/, "if ( totalAlpha > 1e-6 )");
    blend.needsUpdate = true;
    const patched = patchTracer(m.fragmentShader, !!linear);
    this.catcherMissing = !patched.catcher;
    this.marks = patched.marks;
    m.fragmentShader = patched.frag;
    m.uniforms.kerfShadow = this.shadow;
    Object.assign(m.uniforms, this.floorU, this.rowsU, { tNoise: { value: noiseBlock() } });
    // the library keeps only the textures of these targets, so they could never be freed: own them here
    // (the ones it made are replaced before anything is drawn into them)
    this.arrays = [new RenderTarget2DArray(), new RenderTarget2DArray(360, 180, { type: THREE.HalfFloatType, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping })];
    m.uniforms.textures.value = this.arrays[0].texture;
    m.uniforms.iesProfiles.value = this.arrays[1].texture;
    m.needsUpdate = true;

    this.catcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ roughness: 0.92 }));
    Object.assign(this.catcher.material, { matte: patched.catcher, castShadow: false });
    this.light = new ShapedAreaLight(0xffffff, 1, 1, 1);
    this.light.isCircular = true;
    this.scene.add(this.parts, this.catcher, this.light);
  }

  private get inner() {
    return this.pt as unknown as Internals;
  }

  get samples() {
    return this.pt.samples;
  }

  get done() {
    return this.pt.samples >= this.quality.maxSamples;
  }

  /** A scene has been copied in (made ahead of time, the tracer holds only its compiled shader). */
  get holdsScene() {
    return this.sig !== "";
  }

  /** Building the scene or compiling the shader: there is nothing to show yet. */
  get preparing() {
    return this.building || !this.warm || this.inner.isCompiling;
  }

  /**
   * A shader is compiling or the scene is being built. Freeing the view now
   * would pull its program and buffers out from under the GPU and the worker,
   * so wait until it is idle.
   */
  get busy() {
    return this.building || this.compiling > 0;
  }

  /** The path tracing shader failed to compile or link on this GPU. */
  get failed() {
    if (!this.warm) return false;
    const props = this.renderer.properties.get(this.inner._pathTracer.material) as { currentProgram?: { diagnostics?: { runnable: boolean } } };
    return props.currentProgram?.diagnostics?.runnable === false;
  }

  get texture() {
    return this.pt.target.texture;
  }

  /** Start the image again, e.g. after a quality change. */
  restart(now: number) {
    this.changedAt = now;
    this.burstUntil = now + BURST_MS;
    this.pt.reset();
  }

  /**
   * Free the image buffers (about 48 bytes a pixel) while the view is off.
   * The compiled shader and the scene stay, so turning the view back on
   * starts tracing at once; the next sync starts the image again.
   */
  releaseImage() {
    const inner = this.inner._pathTracer;
    for (const rt of [inner._primaryTarget, ...inner._blendTargets]) rt.dispose();
    this.pt.reset();
    this.released = true;
  }

  /** Bring the path traced scene up to date; returns true when it had to restart. */
  sync(parts: PhotoPart[], st: PhotoStage, now: number): boolean {
    let restart = this.released;
    const why: string[] = this.released ? ["switched on"] : [];
    // switched on (again): nothing is moving, so there is nothing to wait for
    const fresh = this.released || !Number.isFinite(this.lastPos.x);
    this.released = false;
    const sig = signature(parts, st);
    if (sig !== this.sig) {
      this.sig = sig;
      why.push(`the scene: ${this.partsChanged(parts, st)}`);
      // with the workers, as the build's first part (buildInSlices)
      if (this.builder) this.pending = { parts, st };
      else this.rebuild(parts, st);
      this.needScene = true;
      restart = true;
    }
    const ss = stageSignature(st);
    if (ss !== this.stageSig) {
      this.stageSig = ss;
      why.push(`the set: ${this.setChanged(st)}`);
      this.applyStage(st);
      this.needStage = true;
      restart = true;
    }
    const cam = this.camera;
    cam.updateMatrixWorld();
    // orbit damping keeps nudging the camera long after a drag: only a move
    // of a fraction of a pixel since the last restart starts the image again
    if (!near(cam.projectionMatrix, this.lastProj) || this.cameraShiftPx(st) > 0.25) {
      this.lastPos.copy(cam.position);
      this.lastQuat.copy(cam.quaternion);
      this.lastProj.copy(cam.projectionMatrix);
      this.needCamera = true;
      restart = true;
      why.push("the camera");
    }
    if (this.fadeDetail(st)) {
      restart = true;
      why.push("the finish's detail at this distance");
    }
    if (restart) {
      this.changedAt = now;
      this.burstUntil = now + BURST_MS;
      this.pt.reset();
      this.startNow = fresh;
      this.restarts.push({ at: now, why: why.join("; ") });
      if (this.restarts.length > 40) this.restarts.shift();
    }
    return restart;
  }

  /** What changed in the parts since the scene was last made from them, in a few words (a change is rare: once an edit). */
  private partsChanged(parts: PhotoPart[], st: PhotoStage): string {
    const now = new Map(parts.map((p) => [p.id, partKeys(p)]));
    const was = this.lastParts;
    const floor = `${st.floorZ.toFixed(3)} ${st.below ? "below" : "above"}`;
    const wasFloor = this.lastFloor;
    this.lastParts = now;
    this.lastFloor = floor;
    if (!was.size) return `${now.size} parts`;
    const kinds: Record<string, string[]> = { new: [], gone: [], shape: [], look: [], "look's numbers": [], place: [] };
    for (const [id, k] of now) {
      const o = was.get(id);
      if (!o) {
        kinds.new.push(id);
        continue;
      }
      if (o.shape !== k.shape) kinds.shape.push(id);
      if (o.look !== k.look) kinds.look.push(id);
      if (o.numbers !== k.numbers) kinds["look's numbers"].push(id);
      if (o.place !== k.place) kinds.place.push(id);
    }
    for (const id of was.keys()) if (!now.has(id)) kinds.gone.push(id);
    const out = Object.entries(kinds)
      .filter(([, ids]) => ids.length)
      .map(([k, ids]) => `${k} of ${ids.length} (${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ", ..." : ""})`);
    if (floor !== wasFloor) out.push(`the floor ${wasFloor} to ${floor}`);
    return out.join(", ") || "nothing";
  }

  /** What changed in the set since it was last taken in, in a few words. */
  private setChanged(st: PhotoStage): string {
    const now = stageParts(st);
    const was = this.lastSet;
    this.lastSet = now;
    if (!Object.keys(was).length) return "taken in";
    return (
      Object.keys(now)
        .filter((k) => now[k] !== was[k])
        .map((k) => `${k} ${was[k]} to ${now[k]}`)
        .join(", ") || "nothing"
    );
  }

  /**
   * The scene, the set and the materials brought up to date for the next sample (the scene built a slice at a time, its
   * BVH on the workers, which takes a while): false while that build runs. `kind`: asked for ahead of time at rest
   * (prepare), or by the view switched on (render), when someone waits for it.
   */
  private update(kind: "rest" | "on"): boolean {
    const pt = this.pt;
    pt.renderScale = this.quality.scale;
    pt.bounces = this.quality.bounces;
    this.ahead = kind === "rest";
    // a scene that changes mid-build is built again once this one lands
    if (this.building) {
      // (switched on meanwhile: the slices run longer, and sooner)
      if (this.slicer) slicing(this.slicer, kind);
      return false;
    }
    if (this.needScene) {
      this.needScene = false;
      if (this.builder) {
        this.building = true;
        const s = (this.slicer = new Slicer(REST_SLICE_MS, () => this.disposed, "background", () => this.ahead && !!this.holdAhead?.()));
        slicing(s, kind);
        void this.buildInSlices(s).finally(() => {
          this.building = false;
          this.slicer = null;
        });
        return false;
      }
      // without the workers: all at once, by the library (setScene brings the materials, lights, environment and camera
      // up to date too)
      const job = this.pending;
      this.pending = null;
      if (job) this.rebuild(job.parts, job.st);
      this.needStage = this.needCamera = this.needMaterials = false;
      // the library adds a group for each mesh to its merged geometry at every build, and never clears them
      (this.inner._generator as unknown as { geometry?: THREE.BufferGeometry }).geometry?.clearGroups();
      pt.setScene(this.scene, this.camera);
      this.linearTargets();
      this.takeRows(null);
    }
    if (this.needStage && !this.envAtOnce && environmentToWork(pt)) {
      // a new set: its light worked out a slice at a time, as a build is (the picture stays as it was meanwhile)
      this.building = true;
      const s = (this.slicer = new Slicer(REST_SLICE_MS, () => this.disposed, "background", () => this.ahead && !!this.holdAhead?.()));
      slicing(s, kind);
      void this.stageInSlices(s).finally(() => {
        this.building = false;
        this.slicer = null;
      });
      return false;
    }
    if (this.needStage) {
      pt.updateEnvironment();
      pt.updateLights();
      this.needStage = false;
    }
    if (this.needMaterials) {
      pt.updateMaterials();
      this.needMaterials = false;
    }
    return true;
  }

  /**
   * The scene built for the tracer a slice at a time, the page going on between the slices (photoScene.ts): the parts'
   * shapes made for it (rebuild), merged, its BVH put together from each shape's own (built on the workers), all of it
   * written into the tracer's textures, the camera, materials, set and lights brought up to date as the library's
   * setScene does, and the textures sent to the graphics card. The library built the same in two runs, each of which
   * held the page for over a second on a large design. A scene mergeScene can't take is left to the library.
   */
  private async buildInSlices(s: Slicer) {
    const t0 = performance.now();
    const job = this.pending;
    this.pending = null;
    let made = !job;
    try {
      if (job) {
        s.at = "shapes";
        await sliced(this.rebuildSteps(job.parts, job.st), s);
        made = true;
        // the new looks' bumps faded for the camera as it is
        this.fadeDetail(job.st);
      }
      const builder = this.builder;
      if (!builder) throw new Error("the BVH worker is closed");
      const scene = this.scene;
      scene.updateMatrixWorld(true);
      this.camera.updateMatrixWorld();
      s.at = "merge";
      const merged = await mergeScene(scene, s, (m, k) => partRow(m.userData.kerfRow as Float32Array | undefined, k));
      if (!merged) {
        await s.next();
        await this.libraryBuild(builder);
        return;
      }
      builder.scene = scene;
      s.at = "bvh";
      // (the library's options: its trees are indirect, the triangles left in place)
      const bvh = await builder.generate(merged.geometry, { strategy: SAH, maxLeafTris: 1, indirect: true } as MeshBVHOptions, s);
      await s.next();
      s.at = "pack";
      const m = this.inner._pathTracer.material.uniforms;
      const u: SceneUniforms = { bvh: m.bvh.value, attributesArray: m.attributesArray.value, materialIndexAttribute: m.materialIndexAttribute.value };
      await packScene(u, merged, bvh, s);
      // what setScene leaves, then the rest of it (WebGLPathTracer._updateFromResults), a slice each
      const inner = this.inner;
      inner._materials = merged.materials;
      inner._previousScene = inner.scene = scene;
      inner.camera = this.camera;
      await s.next();
      s.at = "camera";
      this.needCamera = false;
      this.pt.updateCamera();
      await s.next();
      s.at = "materials";
      this.needMaterials = false;
      this.pt.updateMaterials();
      await s.next();
      await this.takeStage(s);
      this.linearTargets();
      this.takeRows(partTable(merged.meshes.map((x) => ({ row: (x.userData.kerfRow as Float32Array | undefined) ?? null, matrix: x.matrixWorld }))));
      s.at = "upload";
      await uploadScene(this.renderer, u, s);
      s.end();
      this.lastBuild = {
        ms: Math.round(performance.now() - t0),
        longest: Math.round(s.longest * 10) / 10,
        slices: s.slices,
        long: s.long,
        meshes: merged.meshes.length,
        materials: merged.materials.length,
        triangles: merged.geometry.index!.count / 3,
      };
    } catch (e) {
      if (e instanceof SlicesStopped || this.disposed) return;
      console.warn("Photoreal: the BVH worker failed, building on the main thread", e);
      // (a scene not made yet is made by the library's build; a newer one waiting is made instead)
      if (!made) this.pending ??= job;
      this.builder?.dispose();
      this.builder = null;
      // the failed build may have left the generator holding a broken promise and arrays sent to the worker
      this.inner._generator = new PathTracingSceneGenerator();
      this.needScene = true;
    }
  }

  /**
   * The set taken in as WebGLPathTracer.updateEnvironment and updateLights take it, a new set's light from all round
   * worked out a slice at a time (photoEnv.ts); left for the next update when the set changes meanwhile.
   */
  private async takeStage(s: Slicer) {
    s.at = "set";
    this.needStage = false;
    const pt = this.pt;
    const env = this.scene.environment;
    let ready: EnvReady | null = null;
    if (!this.envAtOnce && environmentToWork(pt)) {
      this.equirect ??= new CubeToEquirectGenerator(this.renderer);
      try {
        ready = await environmentInSlices(this.renderer, this.equirect, env as THREE.CubeTexture, s);
      } catch (e) {
        if (e instanceof SlicesStopped || this.disposed) throw e;
        console.warn("Photoreal: the set's light could not be worked out a slice at a time; working it out at once", e);
        this.envAtOnce = true;
      }
      if (ready && this.scene.environment !== env) {
        // another set meanwhile: that one is taken in next
        ready.map.dispose();
        this.needStage = true;
        return;
      }
      if (ready) await s.next();
    }
    s.at = "set";
    setEnvironment(pt, ready);
    await s.next();
    s.at = "lights";
    pt.updateLights();
  }

  /** A new set taken in a slice at a time, the model as it was (update). */
  private async stageInSlices(s: Slicer) {
    try {
      await this.takeStage(s);
      s.end();
    } catch (e) {
      if (e instanceof SlicesStopped || this.disposed) return;
      // (what is left goes the library's way at the next update)
      console.warn("Photoreal: the set could not be taken in a slice at a time", e);
      this.envAtOnce = true;
      this.needStage = true;
    }
  }

  /** The library's own build, its BVH on the workers: for a scene mergeScene can't take. */
  private async libraryBuild(builder: BVHBuilder) {
    this.needStage = this.needCamera = this.needMaterials = false;
    // a generator that holds nothing of an earlier scene: the textures hold the last one built here, which it never saw
    const gen = new PathTracingSceneGenerator();
    gen.setBVHWorker(builder);
    this.inner._generator = gen;
    builder.scene = this.scene;
    await this.pt.setSceneAsync(this.scene, this.camera);
    this.linearTargets();
    this.takeRows(builder.rows);
  }

  /**
   * Everything the first sample needs but the camera, done while the view rests before photoreal is switched on
   * (SceneController.preparePhoto), so that switching it on starts tracing at once. True when nothing is left to do;
   * call again until then (the BVH builds on the workers in the meantime).
   */
  prepare(): boolean {
    // nothing is shown yet: switching on starts the image, and at once (sync)
    this.released = true;
    return this.update("rest") && !this.busy;
  }

  /** The model as it is was taken in and its BVH built (prepare): switching on starts tracing at once. */
  get prepared(): boolean {
    return this.sig !== "" && !this.building && !this.needScene && !this.needStage && !this.needMaterials;
  }

  /**
   * Trace one more tile; true when that finished a whole sample. Call only
   * while the camera is not jittered. `frameMs` is how long the last
   * animation frame took when it only traced: the frame is split into more
   * tiles while frames run long, so the app stays responsive.
   */
  render() {
    const pt = this.pt;
    if (!this.update("on")) return false;
    if (this.needCamera) {
      pt.updateCamera();
      this.needCamera = false;
    }
    // a pixel's angle at the trace's size, for the widths the marks fade by
    const traceH = Math.max(1, this.renderer.domElement.height * this.quality.scale);
    this.rowsU.kerfPx.value = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) / (traceH * this.camera.zoom);
    if (this.done) return false;
    // At the card's own pace. Each frame's tiles have a fence after them, and no more are sent while it is still
    // tracing the last CARD_QUEUE frames' (the screen is drawn between them); the time it took for them sizes the
    // next. Sent at the pace frames came, which says little of the card's while it runs behind, a large model's
    // tiles queued up on it for seconds, and the page stopped while it caught up (the robot dog on an RX 7800 XT: a
    // frame of 2 s, one in twenty over 0.2 s).
    const now = performance.now();
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    let seen = 0;
    let from = 0;
    while (this.fences.length) {
      const f = this.fences[0];
      // (one that never says, on a card that never does, is taken as traced after a while)
      if (gl.getSyncParameter(f.sync, gl.SYNC_STATUS) !== gl.SIGNALED && now - f.at < FENCE_MAX_MS) break;
      gl.deleteSync(f.sync);
      this.fences.shift();
      // the card started on these once they were sent and it had traced those before them
      if (!seen++) from = Math.max(f.at, this.doneAt);
      this.doneAt = now;
    }
    if (this.fences.length >= CARD_QUEUE) {
      this.waits++;
      return false;
    }
    this.adaptTiles(seen ? (now - from) / seen : undefined, now);
    // report only whole samples: a part-traced frame isn't worth a composite
    const before = Math.floor(pt.samples + 1e-6);
    for (let k = 0; k < this.perFrame; k++) {
      pt.renderSample();
      if (this.done) break;
    }
    this.renderer.setRenderTarget(null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (sync) {
      this.fences.push({ sync, at: now });
      gl.flush();
    }
    if (pt.samples > 0) this.warm = true;
    return Math.floor(pt.samples + 1e-6) !== before;
  }

  /** Put the parts' table the last build numbered its meshes by (partRows) where the tracer reads it; none: no marks. */
  private takeRows(data: Float32Array<ArrayBuffer> | null) {
    const old = this.rowsU.kerfRows.value;
    const d = data ?? new Float32Array(PART_TEXELS * 4);
    const t = new THREE.DataTexture(d, PART_TEXELS, d.length / (PART_TEXELS * 4), THREE.RGBAFormat, THREE.FloatType);
    t.needsUpdate = true;
    this.rowsU.kerfRows.value = t;
    old.dispose();
  }

  /** How far the image would shift, in pixels, since the camera the image was started with. */
  private cameraShiftPx(st: PhotoStage) {
    const cam = this.camera;
    if (!Number.isFinite(this.lastPos.x)) return Infinity;
    const h = this.renderer.domElement.height;
    const fov = THREE.MathUtils.degToRad(cam.fov) / cam.zoom;
    const turn = 2 * Math.acos(Math.min(1, Math.abs(this.lastQuat.dot(cam.quaternion))));
    const dist = Math.max(1e-3, cam.position.distanceTo(st.center));
    const shift = cam.position.distanceTo(this.lastPos);
    return (turn / fov) * h + (shift / (2 * dist * Math.tan(fov / 2))) * h;
  }

  /**
   * Fade surface detail finer than a pixel, as the interactive shader does:
   * the average of sub-pixel bumps is flat, and tracing them only adds grain.
   */
  private fadeDetail(st: PhotoStage) {
    const cam = this.camera;
    const px = this.renderer.domElement.height * this.quality.scale;
    const mmPerPx = (2 * cam.position.distanceTo(st.center) * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2))) / Math.max(1, px * cam.zoom);
    let changed = false;
    for (const m of this.mats.values()) {
      if (!m.bump) continue;
      const k = THREE.MathUtils.smoothstep(mmPerPx / m.look.detailScale, 0.3, 0.75);
      const fade = Math.round((1 - k) * 20) / 20;
      if (fade === m.fade) continue;
      m.fade = fade;
      m.mat.normalScale.setScalar(m.bump * fade);
      changed = true;
    }
    if (changed && !this.needScene) this.needMaterials = true;
    return changed;
  }

  private tiles = 0;
  private slow = 0;
  private fast = 0;

  /**
   * How the work is cut up. Each draw traces one tile of the frame (so no single draw holds the card for long), and
   * a frame sends as many tiles as the card traces within its time: about a frame and a quarter of the screen's
   * refresh, or up to 34 ms for two seconds after a start, so the first samples come soon. Only when one tile is
   * still too slow are the tiles made smaller. `frameMs`: the card's time for the last frame's tiles (render), seen at
   * the frames' pace.
   */
  private adaptTiles(frameMs: number | undefined, now: number) {
    if (!this.tiles) {
      // first guess from the pixel count, then follow the frame time
      const px = this.renderer.domElement.width * this.renderer.domElement.height * this.quality.scale * this.quality.scale;
      this.tiles = Math.max(1, Math.min(4, Math.round(Math.sqrt(px / 350_000))));
      this.perFrame = 1;
    } else if (frameMs === undefined) {
      // nothing to go on this frame
    } else {
      // the screen's refresh: the shortest frame lately, let drift up slowly
      this.vsync = Math.min(Math.max(frameMs, 4), this.vsync + 0.05);
      const budget = now < this.burstUntil ? BURST_FRAME_MS : Math.max(TRACE_FRAME_MS, this.vsync * 1.25);
      const most = this.tiles * this.tiles * 4;
      if (frameMs > Math.max(40, budget * 1.5)) {
        this.fast = 0;
        if (this.perFrame > 1) this.perFrame = Math.max(1, Math.floor(this.perFrame * 0.6));
        else if (++this.slow >= 2 && this.tiles < MAX_TILES) {
          this.tiles = Math.min(MAX_TILES, Math.ceil(this.tiles * Math.min(2, Math.sqrt(frameMs / 25))));
          this.slow = 0;
        }
      } else if (frameMs > budget) {
        this.slow = this.fast = 0;
        this.perFrame = Math.max(1, this.perFrame - 1);
      } else if (frameMs < budget * 0.85) {
        this.slow = 0;
        if (this.perFrame < most) this.perFrame = Math.min(most, this.perFrame + Math.max(1, this.perFrame >> 1));
        else if (++this.fast >= 30 && this.tiles > 1) {
          // a whole sample or more each frame: bigger tiles, the same work a frame
          const was = this.tiles * this.tiles;
          this.tiles--;
          this.perFrame = Math.max(1, Math.round((this.perFrame * this.tiles * this.tiles) / was));
          this.fast = 0;
        }
      } else this.slow = this.fast = 0;
    }
    if (this.pt.tiles.x !== this.tiles) this.pt.tiles.set(this.tiles, this.tiles);
  }

  private linearTargets() {
    // a path tracer at less than full size is upscaled in the composite: filter it
    if (!this.linearOk) return;
    const inner = this.inner._pathTracer;
    for (const rt of [inner._primaryTarget, ...inner._blendTargets]) {
      rt.texture.minFilter = THREE.LinearFilter;
      rt.texture.magFilter = THREE.LinearFilter;
    }
  }

  private rebuild(parts: PhotoPart[], st: PhotoStage) {
    drain(this.rebuildSteps(parts, st));
  }

  /** The parts as the path tracer takes them, a part (or a run of a large part's faces) at a time. */
  private *rebuildSteps(parts: PhotoPart[], st: PhotoStage): Generator<void, void, void> {
    this.parts.clear();
    const usedGeos = new Set<string>();
    const usedMats = new Set<string>();
    for (const p of parts) {
      yield;
      if (p.material) {
        const mesh = new THREE.Mesh(p.geometry, p.material);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(p.matrix);
        this.parts.add(mesh);
        continue;
      }
      let m = this.mats.get(p.look.key);
      if (!m) {
        const pm = photoMaterial(p.look, !this.marks);
        // (only a baked normal map has a bump to fade)
        m = { ...pm, look: p.look, bump: pm.mat.normalMap ? pm.mat.normalScale.x : 0, fade: 1 };
        this.mats.set(p.look.key, m);
      }
      usedMats.add(p.look.key);
      const gk = `${p.geoKey}|${m.tile.toFixed(5)}`;
      let g = this.geos.get(gk);
      if (g === undefined) {
        g = yield* boxSteps(p.geometry, m.tile);
        this.geos.set(gk, g);
      }
      usedGeos.add(gk);
      if (g) this.place(g, m.mat, p.matrix, p.row);
      // its threads, drawn as a map
      if (!p.geometry.getAttribute("aThread")) continue;
      const tk = `${p.geoKey}|thread`;
      let tg = this.geos.get(tk);
      if (tg === undefined) {
        tg = yield* threadSteps(p.geometry);
        this.geos.set(tk, tg);
      }
      usedGeos.add(tk);
      if (!tg) continue;
      let tm = this.threadMats.get(p.look.key);
      if (!tm) {
        tm = threadMaterial(p.look);
        this.threadMats.set(p.look.key, tm);
      }
      this.place(tg, tm, p.matrix, p.row);
    }
    for (const [k, g] of this.geos)
      if (!usedGeos.has(k)) {
        g?.dispose();
        this.geos.delete(k);
      }
    for (const [k, m] of this.mats)
      if (!usedMats.has(k)) {
        m.mat.dispose();
        this.mats.delete(k);
      }
    for (const [k, m] of this.threadMats)
      if (!usedMats.has(k)) {
        m.dispose();
        this.threadMats.delete(k);
      }
    this.catcher.visible = !st.below;
    if (st.below) this.catcher.removeFromParent();
    else if (!this.catcher.parent) this.scene.add(this.catcher);
    const size = Math.max(st.radius, 20) * 60;
    this.catcher.scale.set(size, size, 1);
    this.catcher.position.set(st.center.x, st.center.y, st.floorZ);
    this.scene.updateMatrixWorld(true);
  }

  private place(g: THREE.BufferGeometry, mat: THREE.Material, matrix: THREE.Matrix4, row?: Float32Array) {
    const mesh = new THREE.Mesh(g, mat);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(matrix);
    if (row && this.marks) mesh.userData.kerfRow = row;
    this.parts.add(mesh);
  }

  private applyStage(st: PhotoStage) {
    this.scene.environment = st.env;
    this.scene.environmentIntensity = st.envIntensity;
    this.scene.environmentRotation.set(0, 0, st.envRotation);
    this.scene.background = null;
    this.shadow.value = st.shadow;
    this.catcher.material.color.copy(st.floor);
    const f = this.floorU;
    f.kerfPool.value.set(st.pool.center.x, st.pool.center.y, st.pool.half.x, st.pool.half.y);
    f.kerfLight.value.set(st.pool.color.r, st.pool.color.g, st.pool.color.b, st.pool.amount);
    f.kerfGloss.value.set(st.gloss.amount, st.gloss.near, st.gloss.far, 0);
    // the key light and the set's other shadow-casting lamps
    aim(this.light, st.key, st);
    while (this.lamps.length < st.casters.length) {
      const l = new ShapedAreaLight(0xffffff, 1, 1, 1);
      l.isCircular = true;
      this.lamps.push(l);
      this.scene.add(l);
    }
    this.lamps.forEach((l, k) => (st.casters[k] ? aim(l, st.casters[k], st) : (l.visible = false)));
  }

  /** Free everything this view put on the GPU. */
  dispose() {
    // a build in slices stops at its next
    this.disposed = true;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    for (const f of this.fences) gl.deleteSync(f.sync);
    this.fences = [];
    this.equirect?.dispose();
    // the library's own dispose() trips over a missing quad in this version,
    // and leaves the scene's data textures behind: free it all here
    const inner = this.inner;
    const tracer = inner._pathTracer.material;
    inner._pathTracer.dispose();
    for (const u of Object.values(tracer.uniforms)) disposeUniform(u.value);
    for (const a of this.arrays) a.dispose();
    this.rowsU.kerfRows.value.dispose();
    tracer.dispose();
    inner._pathTracer._blendQuad.material.dispose();
    inner._lowResPathTracer.dispose();
    inner._quad.dispose();
    inner._quad.material.dispose();
    inner._colorBackground?.dispose();
    inner._internalBackground?.dispose();
    this.builder?.dispose();
    this.builder = null;
    for (const g of this.geos.values()) g?.dispose();
    for (const m of this.mats.values()) m.mat.dispose();
    for (const m of this.threadMats.values()) m.dispose();
    this.geos.clear();
    this.mats.clear();
    this.threadMats.clear();
    this.catcher.geometry.dispose();
    this.catcher.material.dispose();
    releaseDetailMaps();
  }
}

/**
 * A slice of the scene's build (buildInSlices), ms: made ahead of time at rest it keeps out of the way of keys and
 * frames (and waits while the view draws, holdAhead); with photoreal on, someone waits for it.
 */
const REST_SLICE_MS = 4;
const ON_SLICE_MS = 12;

function slicing(s: Slicer, kind: "rest" | "on") {
  s.budget = kind === "on" ? ON_SLICE_MS : REST_SLICE_MS;
  s.priority = kind === "on" ? "user-visible" : ("background" as SlicePriority);
}

/** the frame is split into at most this many tiles each way */
const MAX_TILES = 12;
/** how long a frame may take while the view is traced (ms), and for how long after a start it may take longer */
const TRACE_FRAME_MS = 20;
const BURST_FRAME_MS = 34;
const BURST_MS = 2000;
/** how many frames' tiles may wait on the card at once (the next is sent while it traces the last), and how long a
 * frame's fence is waited for before its tiles are taken as traced (ms) */
const CARD_QUEUE = 2;
const FENCE_MAX_MS = 1000;

function near(a: THREE.Matrix4, b: THREE.Matrix4) {
  const x = a.elements;
  const y = b.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6 * (1 + Math.abs(x[i]))) return false;
  return true;
}
