// The set's light that the model keeps off itself and off the floor: a tall part hides some of the sky (and the
// softboxes in it) from the board it stands on and from the floor round it. The path traced picture has that as it
// is; the view's own occlusion (SCREEN_AO) reaches only a few pixels, so the board by a tall arm came out a fifth too
// bright and the floor round a model without the soft shade the traced picture has.
//
// The parts are drawn from above into small height maps: the top of each point, the underside of the part on top
// where it floats (an arm reaching out over the board), and the top of what lies under that. For each point, looking
// out along many directions over those heights, how high the model rises above that point on each side, and the band
// a floating part hides higher up: what of the set's light comes from there is kept off (studio.ts skyLight says how
// much of it comes from where). Worked out for the top at each point and for what lies under a floating part (the
// parts take it on their light from all round) and for the floor (the shadow catcher takes it as the traced floor
// does). Like the contact shadow it does not depend on the camera, so it is drawn again only when the model or the set
// changes, and only the last step when the set turns.

import * as THREE from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import { skyLight, type LightingPreset } from "./studio";

const SIZE = 256;
const AZ = 64;
const EL = 32;
/** directions looked along from each point, and steps out along each */
const DIRS = 32;
const STEPS = 48;
/** faces seen from below, going up, for what floats */
const PEELS = 3;
/** the floor drawn into the ground map, seen by no other camera */
const FLOOR_LAYER = 30;

/**
 * What the parts and the floor read: two maps, the turn from the world to them, and `at`: x 1 where they are drawn, y
 * the floor's height, z a texel's size (mm). Heights are in mm above the floor, shares of the set's light from 0 to 1.
 *  - tex: the top's height; the share of the fill light the top keeps; the same for what lies under a part floating
 *    over the point (the top's again where none floats); the share of all the set's light the floor keeps.
 *  - tex2: the floating part's underside (0 where none floats); the top of what lies under it (the top where none
 *    floats); the share of the fill light the floor keeps.
 */
export const SKY = {
  tex: { value: null as THREE.Texture | null },
  tex2: { value: null as THREE.Texture | null },
  vp: { value: new THREE.Matrix4() },
  at: { value: new THREE.Vector3() },
};

/**
 * Reading the maps at a world point, in a shader: `kSkyPart(world, on)` the share of the fill light a part's surface
 * facing up keeps there, `kSkyFloor(world, on)` the share of all the set's light the floor keeps; `on` 0 off the map.
 * Each weighs the four nearest texels by how near they are and by whether they have a surface at that height, so a
 * level surface by a tall part takes its own share and not the tall part's (nor the floor's under itself).
 */
export const SKY_PARS = /* glsl */ `
uniform sampler2D tKerfSky;
uniform sampler2D tKerfSky2;
uniform mat4 uKerfSkyVP;
uniform vec3 uKerfSkyAt;
vec2 kSkyAt(vec3 world, out float on) {
  vec4 c = uKerfSkyVP * vec4(world, 1.0);
  vec2 uv = c.xy / max(c.w, 1e-6) * 0.5 + 0.5;
  on = uKerfSkyAt.x * step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  return clamp(uv, vec2(0.0), vec2(1.0)) * ${SIZE}.0 - 0.5;
}
// What one texel has for a surface at height z, and how far z is from every surface the texel has there (off): its
// top (and the floating part's own sides), the top of what lies under a floating part, or lower down, more and more
// the floor's.
float kSkyTexel(vec4 a, vec4 b, float z, float tol, out float off) {
  float floats = step(1e-3, b.r);
  float v;
  if (z >= a.r - tol) {
    v = a.g;
    off = max(z - a.r - tol, 0.0);
  } else if (floats > 0.5 && z >= b.r - tol) {
    v = a.g;
    off = 0.0;
  } else if (floats > 0.5 && z >= b.g - tol) {
    v = a.b;
    off = max(z - b.g - tol, 0.0);
  } else {
    float h = mix(a.r, b.g, floats);
    v = mix(b.b, mix(a.g, a.b, floats), clamp(z / max(h, 1e-3), 0.0, 1.0));
    off = h - z;
  }
  return v;
}
float kSkyPart(vec3 world, out float on) {
  vec2 p = kSkyAt(world, on);
  float z = world.z - uKerfSkyAt.y;
  float tol = 2.0 * uKerfSkyAt.z;
  vec2 p0 = floor(p);
  vec2 f = p - p0;
  float sum = 0.0;
  float wSum = 0.0;
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    ivec2 t = clamp(ivec2(p0) + o, ivec2(0), ivec2(${SIZE - 1}));
    vec4 a = texelFetch(tKerfSky, t, 0);
    vec4 b = texelFetch(tKerfSky2, t, 0);
    float off;
    float v = kSkyTexel(a, b, z, tol, off);
    vec2 g = mix(1.0 - f, f, vec2(o));
    float w = (g.x * g.y + 0.02) / (1.0 + off * off / (tol * tol));
    sum += v * w;
    wSum += w;
  }
  return sum / wSum;
}
float kSkyFloor(vec3 world, out float on) {
  vec2 p = kSkyAt(world, on);
  float tol = 2.0 * uKerfSkyAt.z;
  vec2 p0 = floor(p);
  vec2 f = p - p0;
  float sum = 0.0;
  float wSum = 0.0;
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    ivec2 t = clamp(ivec2(p0) + o, ivec2(0), ivec2(${SIZE - 1}));
    vec4 a = texelFetch(tKerfSky, t, 0);
    vec4 b = texelFetch(tKerfSky2, t, 0);
    // what stands on the floor at this texel (a floating part's underside lets the floor show under it)
    float over = mix(a.r, b.g, step(1e-3, b.r));
    vec2 g = mix(1.0 - f, f, vec2(o));
    float w = (g.x * g.y + 0.02) / (1.0 + over * over / (tol * tol));
    sum += a.a * w;
    wSum += w;
  }
  return sum / wSum;
}
`;

/** The uniforms a shader with SKY_PARS takes. */
export function skyUniforms(): Record<string, THREE.IUniform> {
  return { tKerfSky: SKY.tex, tKerfSky2: SKY.tex2, uKerfSkyVP: SKY.vp, uKerfSkyAt: SKY.at };
}

/** The parts and the floor round them seen from above as the view lights them (premultiplied by cover), with its mips; `on` 1 once drawn. */
export const GROUND = { tex: { value: null as THREE.Texture | null }, on: { value: 0 } };

/**
 * The light the parts give off upward, bounced onto parts above and beside them: `kGroundBounce(worldNormal, below)`,
 * irradiance to add to the light from all round. In the path traced picture the board's warm light reaches the dark
 * parts' sides and undersides, and the floor, much darker than the set's own ground below the horizon, gives little;
 * the view's light from all round has that ground there (`below`, its light), so this is what the parts and the floor
 * drawn below give more (or less) than it.
 * The level it comes up from: the top of what stands just in front of the point, lower than it (or what lies under a
 * part floating there, or the floor). Where most of the light from below comes from on it (straight down for a face
 * facing down, as far out as the point is high for a side), four looks round that patch, each counted only where
 * the map's top there is below the point (the map shows only tops: a taller part, or the point's own top, is not
 * seen from it), through the share of the surroundings below the point (all for a face facing down, half for a side);
 * none where the map has a part in the way down there (kGroundOpen: the plates round a slot, a part beside the point).
 * Needs SKY_PARS and vKWorld.
 */
export const GROUND_PARS = /* glsl */ `
uniform sampler2D tKerfGround;
uniform float uKerfGroundOn;
float kGroundTop(vec2 at) {
  return texelFetch(tKerfSky, ivec2(clamp(floor(at + 0.5), vec2(0.0), vec2(${SIZE - 1}.0))), 0).r;
}
// Whether the way from the point down to \`to\` is open by the map: looks a texel and a half, three and five texels out
// along it (where the parts round the point stand) while it is still well above where it ends, each in the way where
// the map has a part there clearly above the way: over it, and not in the gap under a part floating there. (Past five
// texels, and near its end, the way is taken as open.)
float kGroundOpen(vec3 to) {
  float texel = uKerfSkyAt.z;
  vec3 way = to - vKWorld;
  float across = length(way.xy);
  for (int k = 0; k < 3; k++) {
    float s = (k == 0 ? 1.5 : float(2 * k + 1)) * texel;
    vec3 q = vKWorld + way * (s / max(across, 1e-6));
    if (s > across - texel || q.z - to.z < 1.5 * texel) break;
    float on;
    ivec2 ti = ivec2(clamp(floor(kSkyAt(q, on) + 0.5), vec2(0.0), vec2(${SIZE - 1}.0)));
    vec4 a = texelFetch(tKerfSky, ti, 0);
    float h = q.z - uKerfSkyAt.y;
    if (on < 0.5 || h >= a.r - texel) continue;
    vec4 b = texelFetch(tKerfSky2, ti, 0);
    if (b.r > 1e-3 && h > b.g + texel && h < b.r - texel) continue;
    return 0.0;
  }
  return 1.0;
}
vec3 kGroundBounce(vec3 n, vec3 below) {
  float share = 0.5 * (1.0 - n.z);
  if (share < 0.01 || uKerfGroundOn < 0.5) return vec3(0.0);
  vec3 d = n - vec3(0.0, 0.0, 1.0);
  d = dot(d, d) > 1e-6 ? normalize(d) : vec3(0.0, 0.0, -1.0);
  float texel = uKerfSkyAt.z;
  float z = vKWorld.z - uKerfSkyAt.y;
  float on;
  vec2 f = kSkyAt(vKWorld + vec3(n.xy, 0.0) * (1.5 * texel), on);
  ivec2 fi = ivec2(clamp(floor(f + 0.5), vec2(0.0), vec2(${SIZE - 1}.0)));
  vec4 fa = texelFetch(tKerfSky, fi, 0);
  vec4 fb = texelFetch(tKerfSky2, fi, 0);
  float level = fa.r < z ? fa.r : (fb.r > 1e-3 && fb.g < z ? fb.g : 0.0);
  float t = max(z - level, 0.5 * texel) / max(-d.z, 0.3);
  vec3 hit = vKWorld + d * t;
  // a part in the way (the plates round a slot, a part standing beside it): no light from there
  if (kGroundOpen(hit) < 0.5) return vec3(0.0);
  float spread = 0.25 * t;
  float lod = log2(max(spread / texel, 1.0));
  vec3 sum = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    vec2 o = vec2(float(k & 1), float(k >> 1)) * 2.0 - 1.0;
    vec2 at = kSkyAt(hit + vec3(o * spread, 0.0), on);
    vec4 g = textureLod(tKerfGround, (at + 0.5) / ${SIZE}.0, lod);
    sum += (step(kGroundTop(at), z - texel) * on) * (g.rgb - g.a * below);
  }
  return PI * share * 0.25 * sum;
}
// The same parts seen in a reflection going down (kGroundReflect(radiance, viewDir, normal, roughness), view space
// as three's getIBLRadiance takes them): where the reflected ray meets the level below the point and the map has a
// part's top there below the point, its light in place of the set's own ground, over a patch as wide as the
// finish's blur at that distance. The path traced picture has the board's light in a dark part's lower sides.
vec3 kGroundReflect(vec3 radiance, vec3 viewDir, vec3 normal, float roughness) {
  vec3 r = reflect(-viewDir, normal);
  r = inverseTransformDirection(normalize(mix(r, normal, roughness * roughness)), viewMatrix);
  if (r.z > -0.02 || uKerfGroundOn < 0.5) return radiance;
  float texel = uKerfSkyAt.z;
  float z = vKWorld.z - uKerfSkyAt.y;
  float on;
  vec2 out2 = r.xy / max(length(r.xy), 1e-4);
  vec2 f = kSkyAt(vKWorld + vec3(out2 * (1.5 * texel), 0.0), on);
  ivec2 fi = ivec2(clamp(floor(f + 0.5), vec2(0.0), vec2(${SIZE - 1}.0)));
  vec4 fa = texelFetch(tKerfSky, fi, 0);
  vec4 fb = texelFetch(tKerfSky2, fi, 0);
  float level = fa.r < z ? fa.r : (fb.r > 1e-3 && fb.g < z ? fb.g : 0.0);
  float t = max(z - level, 0.5 * texel) / -r.z;
  if (kGroundOpen(vKWorld + r * t) < 0.5) return radiance;
  vec2 at = kSkyAt(vKWorld + r * t, on);
  float spread = t * roughness * roughness + 0.5 * texel;
  vec4 g = textureLod(tKerfGround, (at + 0.5) / ${SIZE}.0, log2(max(spread / texel, 1.0)));
  float cover = g.a * step(kGroundTop(at), z - texel) * on;
  return mix(radiance, g.rgb / max(g.a, 1e-4), clamp(cover, 0.0, 1.0));
}`;

/** The uniforms a shader with GROUND_PARS takes (with skyUniforms). */
export function groundUniforms(): Record<string, THREE.IUniform> {
  return { tKerfGround: GROUND.tex, uKerfGroundOn: GROUND.on };
}

// The heights of the parts: the top, seen from above (all faces), and the faces seen from below, one at a time going
// up (KERF_PEEL: each pass the lowest face above the one the pass before found), with whether each faces up. Going up
// through those from the floor tells what stands on it (a face facing down starts a part, one facing up ends it) and
// the underside of the first part floating a gap above that: an arm reaching out over the board, a hollow or round
// rail as a whole, not the inside of its top.
const HEIGHT_VERT = /* glsl */ `
uniform float uFloor;
varying float vH;
varying float vNz;
#include <common>
#include <clipping_planes_pars_vertex>
void main() {
  #include <beginnormal_vertex>
  #include <defaultnormal_vertex>
  // which way the face looks, up or down in the world (a part without normals faces up)
  vNz = dot(transformedNormal, transformedNormal) > 0.0 ? inverseTransformDirection(transformedNormal, viewMatrix).z : 1.0;
  #include <begin_vertex>
  #include <project_vertex>
  #include <clipping_planes_vertex>
  // a part drawn with its copies is placed by its copy's matrix as well (render/batches.ts)
  vec4 kAt = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  kAt = instanceMatrix * kAt;
#endif
  vH = (modelMatrix * kAt).z - uFloor;
}`;

const HEIGHT_FRAG = /* glsl */ `
varying float vH;
varying float vNz;
#ifdef KERF_PEEL
// of two faces this close in depth, the one facing up comes first
uniform float uTie;
#endif
#ifdef KERF_PEEL_NEXT
uniform sampler2D tPrev;
#endif
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
#ifdef KERF_PEEL
  // a face seen edge on tells nothing
  if (abs(vNz) < 0.05) discard;
#ifdef KERF_PEEL_NEXT
  vec4 prev = texelFetch(tPrev, ivec2(gl_FragCoord.xy), 0);
  if (prev.a < 0.5 || vH <= prev.r + 1e-3) discard;
#endif
  // a part standing on another: the one under it is seen to end before this one starts, whichever face the numbers
  // put a hair lower
  float up = step(0.0, vNz);
  gl_FragDepth = gl_FragCoord.z - up * uTie;
  gl_FragColor = vec4(vH, up, 0.0, 1.0);
#else
  gl_FragColor = vec4(max(vH, 0.0), step(-0.05, vNz), 0.0, 1.0);
#endif
}`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// The three heights in one texel: the top; the underside of a part floating over the point (0 where none floats); the
// top of what stands on the floor under it (the top where none floats). Going up from the floor through the faces seen
// from below: one facing down starts a part (or floats, a gap of uGap or more over what stands there with no part
// still open), one facing up ends one, and the floor's stack has its top where the last open part ends. Past the faces
// the passes found, what is left is taken as standing on the floor.
const PACK_FRAG = /* glsl */ `
uniform sampler2D tT;
${Array.from({ length: PEELS }, (_, i) => `uniform sampler2D tL${i};`).join("\n")}
uniform float uGap;
varying vec2 vUv;
void main() {
  float top = texture2D(tT, vUv).r;
  vec4 l[${PEELS}];
  ${Array.from({ length: PEELS }, (_, i) => `l[${i}] = texture2D(tL${i}, vUv);`).join("\n  ")}
  float stand = 0.0;
  float under = 0.0;
  float open = 0.0;
  for (int i = 0; i < ${PEELS}; i++) {
    if (l[i].a < 0.5) break;
    if (l[i].g > 0.5) {
      open = max(open - 1.0, 0.0);
      if (open < 0.5) stand = max(stand, l[i].r);
    } else if (open < 0.5 && l[i].r - stand >= uGap) {
      under = l[i].r;
      break;
    } else {
      open += 1.0;
    }
  }
  float floats = step(1e-3, under);
  gl_FragColor = vec4(top, under, mix(top, stand, floats), 1.0);
}`;

const SKY_FRAG = /* glsl */ `
uniform sampler2D tP;
uniform sampler2D tLight;
// mm across the map, a texel (mm), the farthest step out (mm), the set's turn (radians)
uniform vec4 uMap;
varying vec2 vUv;
layout(location = 0) out vec4 oTop;
layout(location = 1) out vec4 oLow;
// the light of a sector from above the elevation whose tangent is t, per radian: r of the fill light, g of all of it
vec4 kAbove(float az, float t) {
  float e = atan(max(t, 0.0)) / 1.5707963;
  return texture(tLight, vec2(az, (e * ${EL - 1}.0 + 0.5) / ${EL}.0));
}
// what a sector gives from above its horizon (tangents), less a band higher up hidden by a part floating over the point
vec4 kKept(float az, float hz, float fb, float ft) {
  float joins = step(fb, hz);
  hz = max(hz, ft * joins);
  float band = (1.0 - joins) * step(hz, ft) * step(fb, 1e8);
  return kAbove(az, hz) - band * (kAbove(az, max(fb, hz)) - kAbove(az, ft));
}
void main() {
  vec4 c = texture(tP, vUv);
  // worked out for the top, for the top of what lies under a part floating over the point, and for the floor
  vec3 h0 = vec3(c.r, c.b, 0.0);
  float grow = pow(uMap.z / uMap.y, 1.0 / ${STEPS - 1}.0);
  // Each texel turns the directions and starts its steps by its own fraction of one (interleaved gradient noise), so
  // a thin part that falls between one texel's steps falls on its neighbours'; the blur after evens them out.
  vec2 q = gl_FragCoord.xy;
  float turn = fract(52.9829189 * fract(dot(q, vec2(0.06711056, 0.00583715))));
  float start = fract(52.9829189 * fract(dot(q.yx + vec2(5.0, 11.0), vec2(0.06711056, 0.00583715))));
  vec4 sum = vec4(0.0);
  // and what the same directions give with nothing in the way, which the shares are of: turned, the directions add up
  // the table's sectors a little over or under all of it, and clamped at all of it that left a shade where none is
  vec4 open = vec4(0.0);
  for (int k = 0; k < ${DIRS}; k++) {
    float phi = (float(k) + turn) * 6.2831853 / ${DIRS}.0;
    vec2 d = vec2(cos(phi), sin(phi)) / uMap.x;
    // for each: the steepest rise of what stands on the floor (as tangents), and the band of floating parts above it
    vec3 hz = vec3(0.0);
    vec3 fb = vec3(1e9);
    vec3 ft = vec3(0.0);
    float r = uMap.y * pow(grow, start);
    for (int s = 0; s < ${STEPS}; s++) {
      vec2 uv = vUv + d * r;
      // off the map there is only the floor
      float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
      vec4 p = texture(tP, clamp(uv, vec2(0.0), vec2(1.0))) * inside;
      hz = max(hz, (p.b - h0) / r);
      vec3 eb = (p.g - h0) / r;
      vec3 et = (p.r - h0) / r;
      vec3 fl = vec3(step(1e-3, p.g));
      // a floating part that reaches down to the horizon raises it; one higher up widens the band
      vec3 joins = fl * step(eb, hz);
      hz = max(hz, et * joins);
      bvec3 floats = greaterThan(fl * (1.0 - joins) * step(hz, et), vec3(0.5));
      fb = mix(fb, min(fb, eb), floats);
      ft = mix(ft, max(ft, et), floats);
      r *= grow;
    }
    float az = fract((phi - uMap.w) / 6.2831853);
    vec4 top = kKept(az, hz.x, fb.x, ft.x);
    vec4 low = kKept(az, hz.y, fb.y, ft.y);
    vec4 flo = kKept(az, hz.z, fb.z, ft.z);
    sum += vec4(top.r, low.r, flo.g, flo.r);
    open += kAbove(az, 0.0);
  }
  sum = clamp(sum / max(open.rrgr, vec4(1e-6)), 0.0, 1.0);
  oTop = vec4(c.r, sum.x, sum.y, sum.z);
  oLow = vec4(c.g, c.b, sum.w, 1.0);
}`;

// The shares evened out over the texels round each (5 x 5), each by how near and by whether it has the same surface:
// a top of about the same height for the top's share, the same for what lies under a floating part, and the floor
// where nothing stands for the floor's. The heights pass through.
const BLUR_FRAG = /* glsl */ `
uniform sampler2D tA;
uniform sampler2D tB;
uniform float uTol;
layout(location = 0) out vec4 oTop;
layout(location = 1) out vec4 oLow;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 a0 = texelFetch(tA, p, 0);
  vec4 b0 = texelFetch(tB, p, 0);
  vec4 sum = vec4(0.0);
  vec4 wSum = vec4(0.0);
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      ivec2 t = clamp(p + ivec2(i, j), ivec2(0), ivec2(${SIZE - 1}));
      vec4 a = texelFetch(tA, t, 0);
      vec4 b = texelFetch(tB, t, 0);
      float near = exp(-float(i * i + j * j) / 4.5);
      float over = mix(a.r, b.g, step(1e-3, b.r)) / uTol;
      float dTop = (a.r - a0.r) / uTol;
      float dLow = (b.g - b0.g) / uTol;
      float wFloor = near / (1.0 + over * over);
      vec4 w = vec4(near / (1.0 + dTop * dTop), near / (1.0 + dLow * dLow), wFloor, wFloor);
      sum += w * vec4(a.g, a.b, a.a, b.b);
      wSum += w;
    }
  }
  sum /= max(wSum, vec4(1e-6));
  oTop = vec4(a0.r, sum.x, sum.y, sum.z);
  oLow = vec4(b0.r, b0.g, sum.w, b0.a);
}`;

export class SkyMap {
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  /** under the floor looking up, its picture the right way round over the top's */
  private camBelow = new THREE.OrthographicCamera(1, -1, 1, -1, 0, 1);
  /** the heights: the top, the faces seen from below one at a time, and the three in one */
  private top: THREE.WebGLRenderTarget;
  private peel: THREE.WebGLRenderTarget[];
  private heights: THREE.WebGLRenderTarget;
  private out: THREE.WebGLRenderTarget;
  /** `out` evened out (BLUR_FRAG): what the parts and the floor read */
  private smooth: THREE.WebGLRenderTarget;
  private blurMat: THREE.ShaderMaterial;
  /** the parts seen from above, lit (GROUND) */
  private ground: THREE.WebGLRenderTarget;
  /** the floor as the path tracer has it for the light coming off it (photoreal.ts, its catcher past the first hit): drawn only into the ground map */
  private floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0 }));
  private topMat: THREE.ShaderMaterial;
  private peelMats: THREE.ShaderMaterial[];
  private packMat: THREE.ShaderMaterial;
  private skyMat: THREE.ShaderMaterial;
  private light: THREE.DataTexture;
  private lightData = new Uint16Array(AZ * EL * 4);
  private lightOf = "";
  private quad = new FullScreenQuad();
  /** the model or the set changed since the map was drawn */
  dirty = true;
  /** only the set's light or its turn changed: the heights stand */
  private relit = false;
  /** the parts' light seen from above was drawn with shadows of the model before: draw it again (render, `shadowsNew`) */
  groundOld = false;
  /** What this view's parts and floor read (bind): the map's turn from the world, where it is (SKY.at) and whether each map is drawn. */
  private vp = new THREE.Matrix4();
  private at = new THREE.Vector3();
  private skyDrawn = false;
  private groundDrawn = false;

  constructor(private r: THREE.WebGLRenderer) {
    const exact = { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } as const;
    this.top = new THREE.WebGLRenderTarget(SIZE, SIZE, { ...exact, depthBuffer: true });
    // full floats: each pass finds the face above the height the one before it stored
    this.peel = Array.from({ length: PEELS }, () => new THREE.WebGLRenderTarget(SIZE, SIZE, { ...exact, type: THREE.FloatType, depthBuffer: true }));
    this.heights = new THREE.WebGLRenderTarget(SIZE, SIZE, { ...exact, depthBuffer: false });
    this.out = new THREE.WebGLRenderTarget(SIZE, SIZE, { ...exact, depthBuffer: false, count: 2 });
    this.smooth = new THREE.WebGLRenderTarget(SIZE, SIZE, { ...exact, depthBuffer: false, count: 2 });
    this.ground = new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, depthBuffer: true });
    this.floor.receiveShadow = true;
    this.floor.layers.set(FLOOR_LAYER);
    // the height passes share the floor's height and the depth that sorts two faces at one height
    const shared = { uFloor: { value: 0 }, uTie: { value: 0 } };
    const height = (defines: Record<string, string>, uniforms: Record<string, THREE.IUniform> = {}) =>
      new THREE.ShaderMaterial({ vertexShader: HEIGHT_VERT, fragmentShader: HEIGHT_FRAG, defines, uniforms: { ...shared, ...uniforms }, side: THREE.DoubleSide, clipping: true });
    this.topMat = height({});
    this.peelMats = this.peel.map((_, k) => (k === 0 ? height({ KERF_PEEL: "" }) : height({ KERF_PEEL: "", KERF_PEEL_NEXT: "" }, { tPrev: { value: this.peel[k - 1].texture } })));
    this.packMat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: PACK_FRAG,
      uniforms: { tT: { value: this.top.texture }, ...Object.fromEntries(this.peel.map((t, i) => [`tL${i}`, { value: t.texture }])), uGap: { value: 1 } },
      depthTest: false,
      depthWrite: false,
    });
    this.light = new THREE.DataTexture(this.lightData, AZ, EL, THREE.RGBAFormat, THREE.HalfFloatType);
    this.light.wrapS = THREE.RepeatWrapping;
    this.light.wrapT = THREE.ClampToEdgeWrapping;
    this.light.minFilter = THREE.LinearFilter;
    this.light.magFilter = THREE.LinearFilter;
    this.blurMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT,
      fragmentShader: BLUR_FRAG,
      uniforms: { tA: { value: this.out.textures[0] }, tB: { value: this.out.textures[1] }, uTol: { value: 1 } },
      depthTest: false,
      depthWrite: false,
    });
    this.skyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT,
      fragmentShader: SKY_FRAG,
      uniforms: { tP: { value: this.heights.texture }, tLight: { value: this.light }, uMap: { value: new THREE.Vector4(1, 1, 1, 0) } },
      depthTest: false,
      depthWrite: false,
    });
  }

  /** It wants drawing again (the model, the set or its turn changed). */
  get stale(): boolean {
    return this.dirty || this.relit || this.groundOld;
  }

  /** The set whose light it weighs (`fillOn`: the parts' fill light leaves out the softboxes standing in for the lamps), and its turn (radians). */
  setSet(p: LightingPreset, fillOn: boolean, turn: number) {
    const key = `${p.id}|${fillOn ? 1 : 0}|${JSON.stringify([p.sky, p.panels])}`;
    if (key !== this.lightOf) {
      const fill = skyLight(p, fillOn, AZ, EL);
      const all = fillOn ? skyLight(p, false, AZ, EL) : fill;
      const data = this.lightData;
      for (let i = 0; i < AZ * EL; i++) {
        data[i * 4] = THREE.DataUtils.toHalfFloat(fill[i]);
        data[i * 4 + 1] = THREE.DataUtils.toHalfFloat(all[i]);
        data[i * 4 + 2] = 0;
        data[i * 4 + 3] = 0;
      }
      this.light.needsUpdate = true;
      this.lightOf = key;
      this.relit = true;
    }
    const u = this.skyMat.uniforms.uMap.value as THREE.Vector4;
    if (u.w !== turn) {
      u.w = turn;
      this.relit = true;
    }
  }

  /**
   * The floor the ground map has round the parts: its colour (linear), and the light from all round it takes, as the
   * parts' own (the set's fill map, its strength and turn; null: the scene's).
   */
  setFloor(color: THREE.Color, env: THREE.Texture | null, intensity: number, rotation: THREE.Euler) {
    const m = this.floor.material;
    if (!m.color.equals(color) || m.envMap !== env || m.envMapIntensity !== intensity || !m.envMapRotation.equals(rotation)) this.relit = true;
    if (!!m.envMap !== !!env) m.needsUpdate = true;
    m.color.copy(color);
    m.envMap = env;
    m.envMapIntensity = intensity;
    m.envMapRotation.copy(rotation);
  }

  /** Place the map: centre of the model on the floor, half its width (mm), and the top of the model. */
  layout(center: THREE.Vector3, floorZ: number, ext: number, top: number) {
    const c = this.cam;
    c.left = -ext;
    c.right = ext;
    c.top = ext;
    c.bottom = -ext;
    c.near = 0;
    c.far = Math.max(top - floorZ, 1) + 2;
    c.up.set(0, 1, 0);
    c.position.set(center.x, center.y, Math.max(top, floorZ) + 1);
    c.lookAt(center.x, center.y, floorZ - 1);
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
    // the same patch from under the floor: looking up turns x round, so its left and right swap back
    const b = this.camBelow;
    b.left = ext;
    b.right = -ext;
    b.top = ext;
    b.bottom = -ext;
    b.near = 0;
    b.far = c.far;
    b.up.set(0, 1, 0);
    b.position.set(center.x, center.y, floorZ - 1);
    b.lookAt(center.x, center.y, Math.max(top, floorZ) + 1);
    b.updateProjectionMatrix();
    b.updateMatrixWorld();
    this.topMat.uniforms.uFloor.value = floorZ;
    this.floor.position.set(center.x, center.y, floorZ);
    this.floor.scale.set(2 * ext, 2 * ext, 1);
    this.floor.updateMatrixWorld();
    // two faces within 0.05 mm of each other are taken as touching
    this.topMat.uniforms.uTie.value = 0.05 / c.far;
    this.vp.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    const texel = (2 * ext) / SIZE;
    this.at.set(0, floorZ, texel);
    // a part floats over what stands under it where the gap is two texels or more (less, and it is taken as standing on it)
    this.packMat.uniforms.uGap.value = texel * 2;
    // surfaces two texels apart in height are others for the blur
    this.blurMat.uniforms.uTol.value = texel * 2;
    // steps from a texel out to the whole patch
    const u = this.skyMat.uniforms.uMap.value as THREE.Vector4;
    u.set(2 * ext, texel, 2 * ext, u.w);
    this.dirty = true;
  }

  /**
   * Draw the heights of the parts on `layer` (the visible opaque ones) and work out the light kept at each point, then
   * the parts' light seen from above (`ao`: the screen's occlusion, off for it; `shadowsNew`: the lamps' shadows are of
   * the model as it is now, or else it is drawn again next time).
   */
  render(scene: THREE.Scene, layer: number, clipping: THREE.Plane[] = [], ao?: THREE.IUniform<number>, shadowsNew = true) {
    const r = this.r;
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.autoClear = false;
    if (this.dirty) {
      const prevClip = r.clippingPlanes;
      const prevShadow = r.shadowMap.autoUpdate;
      const prevBg = scene.background;
      const prevOverride = scene.overrideMaterial;
      r.shadowMap.autoUpdate = false;
      r.clippingPlanes = clipping;
      scene.background = null;
      this.cam.layers.set(layer);
      this.camBelow.layers.set(layer);
      // nothing drawn reads as nothing there (alpha 0)
      r.setClearColor(0x000000, 0);
      const passes: [THREE.WebGLRenderTarget, THREE.ShaderMaterial, THREE.Camera][] = [[this.top, this.topMat, this.cam], ...this.peel.map((t, k) => [t, this.peelMats[k], this.camBelow] as [THREE.WebGLRenderTarget, THREE.ShaderMaterial, THREE.Camera])];
      for (const [target, mat, cam] of passes) {
        r.setRenderTarget(target);
        r.clear(true, true, false);
        scene.overrideMaterial = mat;
        r.render(scene, cam);
      }
      scene.overrideMaterial = prevOverride;
      r.clippingPlanes = prevClip;
      scene.background = prevBg;
      r.shadowMap.autoUpdate = prevShadow;
      r.setRenderTarget(this.heights);
      this.quad.material = this.packMat;
      this.quad.render(r);
    }

    if (this.dirty || this.relit) {
      r.setRenderTarget(this.out);
      this.quad.material = this.skyMat;
      this.quad.render(r);
      r.setRenderTarget(this.smooth);
      this.quad.material = this.blurMat;
      this.quad.render(r);
      this.skyDrawn = true;
    }

    // The parts as the view lights them, seen from above: their own materials, the sky map on, the screen's occlusion
    // (the view's, of its own pixels) and this map off (it is what is drawn).
    const prevClip = r.clippingPlanes;
    const prevBg = scene.background;
    const prevOverride = scene.overrideMaterial;
    const prevShadow = r.shadowMap.autoUpdate;
    const prevAO = ao?.value ?? 0;
    r.shadowMap.autoUpdate = false;
    r.clippingPlanes = clipping;
    scene.background = null;
    scene.overrideMaterial = null;
    if (ao) ao.value = 0;
    this.groundDrawn = false;
    this.bind();
    this.cam.layers.set(layer);
    this.cam.layers.enable(FLOOR_LAYER);
    scene.add(this.floor);
    r.setRenderTarget(this.ground);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    r.render(scene, this.cam);
    scene.remove(this.floor);
    this.cam.layers.set(layer);
    if (ao) ao.value = prevAO;
    scene.overrideMaterial = prevOverride;
    scene.background = prevBg;
    r.clippingPlanes = prevClip;
    r.shadowMap.autoUpdate = prevShadow;
    this.groundDrawn = true;
    this.bind();
    this.groundOld = !shadowsNew;

    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
    r.autoClear = prevAuto;
    this.dirty = false;
    this.relit = false;
  }

  /**
   * Have the parts and the floor read this view's maps. The maps' uniforms are shared by every part's shader, and a
   * second view (two side by side) has a map of its own: each view binds its own before it draws.
   */
  bind() {
    SKY.tex.value = this.skyDrawn ? this.smooth.textures[0] : null;
    SKY.tex2.value = this.skyDrawn ? this.smooth.textures[1] : null;
    SKY.vp.value.copy(this.vp);
    SKY.at.value.set(this.skyDrawn ? 1 : 0, this.at.y, this.at.z);
    GROUND.tex.value = this.groundDrawn ? this.ground.texture : null;
    GROUND.on.value = this.groundDrawn ? 1 : 0;
  }

  /** Nothing reads a map (until the next bind): for parts drawn away from the model, like a material's ball on its own stage. */
  off() {
    SKY.at.value.x = 0;
    GROUND.on.value = 0;
  }

  dispose() {
    for (const t of [this.top, ...this.peel, this.heights, this.out, this.smooth, this.ground]) t.dispose();
    for (const m of [this.topMat, ...this.peelMats, this.packMat, this.skyMat, this.blurMat, this.floor.material]) m.dispose();
    this.floor.geometry.dispose();
    this.light.dispose();
    this.quad.dispose();
    if (SKY.tex.value === this.smooth.textures[0]) {
      SKY.tex.value = null;
      SKY.tex2.value = null;
      SKY.at.value.x = 0;
    }
    if (GROUND.tex.value === this.ground.texture) {
      GROUND.tex.value = null;
      GROUND.on.value = 0;
    }
  }
}
