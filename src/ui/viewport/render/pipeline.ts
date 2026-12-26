// Kerf's render pipeline. three.js draws the scene; this layer decides how
// the frame is built:
//
//   1. Render one sample of the scene into an HDR target (MSAA, linear light).
//   2. Ambient occlusion from that sample's depth. The parts take it on their
//      light from all round and their reflections themselves, at the next
//      sample (partShader's SCREEN_AO); it is laid over the rest here.
//   3. Average the sample into an accumulation buffer. While the view is
//      still, each new sample moves the camera by a sub-pixel amount and the
//      key light across its area, so the image converges to clean edges,
//      soft area shadows and smooth occlusion. Any change starts again.
//   4. Composite: tone mapping, backdrop, bloom, selection outlines from a
//      mask, vignette and dithering, then overlays that are not accumulated.
//
// Nothing renders when the image has converged and nothing moves.

import * as THREE from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import { concentricDisc, halton } from "./studio";
import { ShaderGate, askedBy, handing, listOf } from "./shaderGate";
import { BEHIND, SCREEN_AO } from "./partShader";

export type Quality = "draft" | "balanced" | "high";

export const SAMPLES: Record<Quality, number> = { draft: 1, balanced: 64, high: 256 };

/** A turning view's frames take their place a little to one side of each other, in turn: this many places. */
export const TAA_STEPS = 8;
/**
 * and each takes at least this share of the picture (so a change the camera shows settles in a few frames, and the
 * picture so far, resampled at every frame, is not softened by many resamples)
 */
export const TAA_MIN_WEIGHT = 0.2;
/** and up to this share where the picture so far is resampled half way between its texels, where it softens most */
export const TAA_SUB_WEIGHT = 0.4;

export interface Look {
  exposure: number;
  bloom: number;
  vignette: number;
  bgTop: THREE.Color;
  bgBottom: THREE.Color;
  bgGlow: THREE.Color;
  glowAmt: number;
  /** ambient occlusion strength 0..1 */
  ao: number;
  /** AO radius in world units (mm) */
  aoRadius: number;
  selColor: THREE.Color;
  hoverColor: THREE.Color;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const AO_FRAG = /* glsl */ `
uniform sampler2D tDepth;
uniform mat4 uProj;
uniform mat4 uProjInv;
uniform vec2 uRes;
uniform float uRadius;
uniform float uSeed;
varying vec2 vUv;

// depth reads take level 0 (the depth has no mipmaps): an implicit-level read inside the sample loop below, which can
// skip samples, has no defined derivative, and Direct3D's compiler warns and works harder over it
vec3 viewPos(vec2 uv) {
  float d = textureLod(tDepth, uv, 0.0).x;
  vec4 v = uProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return v.xyz / v.w;
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  float d = texture2D(tDepth, vUv).x;
  if (d >= 0.999999) { gl_FragColor = vec4(1.0); return; }
  vec2 px = 1.0 / uRes;
  vec3 P = viewPos(vUv);
  vec3 Pr = viewPos(vUv + vec2(px.x, 0.0));
  vec3 Pl = viewPos(vUv - vec2(px.x, 0.0));
  vec3 Pu = viewPos(vUv + vec2(0.0, px.y));
  vec3 Pd = viewPos(vUv - vec2(0.0, px.y));
  vec3 dx = abs(Pr.z - P.z) < abs(P.z - Pl.z) ? Pr - P : P - Pl;
  vec3 dy = abs(Pu.z - P.z) < abs(P.z - Pd.z) ? Pu - P : P - Pd;
  vec3 N = normalize(cross(dx, dy));
  float rPx = uRadius * uProj[1][1] * 0.5 * uRes.y / max(-P.z, 1e-4);
  rPx = min(rPx, 0.12 * uRes.y);
  if (rPx < 1.5) { gl_FragColor = vec4(1.0); return; }
  float ang = hash12(gl_FragCoord.xy + uSeed * 17.0) * 6.2831853;
  float occ = 0.0;
  const int NS = 14;
  for (int i = 0; i < NS; i++) {
    float t = (float(i) + hash12(gl_FragCoord.yx + float(i) + uSeed)) / float(NS);
    float a = ang + float(i) * 2.39996323;
    vec2 suv = vUv + vec2(cos(a), sin(a)) * (rPx * t * t + 1.0) * px;
    if (suv.x <= 0.0 || suv.y <= 0.0 || suv.x >= 1.0 || suv.y >= 1.0) continue;
    if (textureLod(tDepth, suv, 0.0).x >= 0.999999) continue;
    vec3 v = viewPos(suv) - P;
    float l2 = dot(v, v);
    float l = sqrt(l2) + 1e-5;
    float falloff = max(0.0, 1.0 - l2 / (uRadius * uRadius));
    occ += falloff * max(0.0, dot(v, N) / l - 0.08);
  }
  float ao = clamp(1.0 - 1.6 * occ / float(NS), 0.0, 1.0);
  gl_FragColor = vec4(ao, ao, ao, 1.0);
}`;

const BLUR_FRAG = /* glsl */ `
uniform sampler2D tAO;
uniform sampler2D tDepth;
uniform vec2 uRes;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;
float lin(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
void main() {
  vec2 px = 1.0 / uRes;
  float z0 = lin(texture2D(tDepth, vUv).x);
  float sum = 0.0;
  float wsum = 0.0;
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 uv = vUv + vec2(float(x), float(y)) * px * 1.25;
      float z = lin(texture2D(tDepth, uv).x);
      float w = exp(-abs(z - z0) / (0.02 * z0 + 1e-4)) * (1.0 - 0.1 * float(x * x + y * y) / 8.0);
      sum += texture2D(tAO, uv).r * w;
      wsum += w;
    }
  }
  float ao = sum / max(wsum, 1e-4);
  gl_FragColor = vec4(ao, ao, ao, 1.0);
}`;

// The view's occlusion laid over what is neither a part nor the backdrop's floor (the stencil says where those are:
// parts take it themselves, and the floor's contact shadow is its own), as the accumulation takes it: the colour
// darkened, and the backdrop seen through it too. The blend does it: colour × ao, and coverage 1 - (1 - coverage) × ao.
const AO_OVER_FRAG = /* glsl */ `
uniform sampler2D tAO;
uniform float uAO;
varying vec2 vUv;
void main() {
  float ao = mix(1.0, texture2D(tAO, vUv).r, uAO);
  gl_FragColor = vec4(vec3(ao), 1.0 - ao);
}`;

const ACCUM_FRAG = /* glsl */ `
uniform sampler2D tPrev;
uniform sampler2D tCur;
uniform sampler2D tAO;
uniform float uWeight;
uniform float uAO;
varying vec2 vUv;
void main() {
  vec4 cur = texture2D(tCur, vUv);
  float ao = mix(1.0, texture2D(tAO, vUv).r, uAO);
  cur.rgb *= ao;
  // occlusion darkens the backdrop seen through the ground's shadow catcher too
  cur.a = 1.0 - (1.0 - cur.a) * ao;
  if (uWeight >= 1.0) { gl_FragColor = cur; return; }
  gl_FragColor = mix(texture2D(tPrev, vUv), cur, uWeight);
}`;

// A frame of a view that turns, blended into the picture drawn so far (the accumulation, of the view before): each of
// its pixels is found where the view before had it (through this frame's depth, or the floor where nothing was
// drawn), the picture there taken (Catmull-Rom, from its texels: it is kept unfiltered) unless something stood in
// front of it then, kept to what this frame's neighbourhood could be (so a highlight that moved does not smear), and
// blended with this frame. Colour is premultiplied by coverage, as in the accumulation.
const TAA_FRAG = /* glsl */ `
#include <packing>
uniform sampler2D tPrev;
uniform sampler2D tCur;
uniform sampler2D tAO;
uniform sampler2D tDepth;
uniform sampler2D tPrevDepth;
uniform mat4 uCurInv;
uniform mat4 uPrevPV;
uniform vec2 uPrevZ;
uniform vec2 uRes;
uniform float uFloor;
uniform float uAO;
uniform float uWeight;
uniform sampler2D tMirror;
uniform mat4 uMirrorVP;
uniform float uMirrorOn;
varying vec2 vUv;

vec4 cur(ivec2 p) {
  p = clamp(p, ivec2(0), ivec2(uRes) - 1);
  vec4 c = texelFetch(tCur, p, 0);
  float ao = mix(1.0, texelFetch(tAO, p, 0).r, uAO);
  c.rgb *= ao;
  c.a = 1.0 - (1.0 - c.a) * ao;
  return c;
}
vec4 ycocg(vec4 c) {
  return vec4(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b, c.a);
}
vec4 rgba(vec4 c) {
  return vec4(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z, c.w);
}
// how far along the view before a depth is, from its projection's z terms
float dist(float ndc) {
  return uPrevZ.y / (ndc + uPrevZ.x);
}
float cw(int i, vec2 f, int axis) {
  float t = axis == 0 ? f.x : f.y;
  if (i == 0) return t * (-0.5 + t * (1.0 - 0.5 * t));
  if (i == 1) return 1.0 + t * t * (-2.5 + 1.5 * t);
  if (i == 2) return t * (0.5 + t * (2.0 - 1.5 * t));
  return t * t * (-0.5 + 0.5 * t);
}
vec4 history(vec2 uv) {
  vec2 p = uv * uRes - 0.5;
  vec2 f = fract(p);
  ivec2 b = ivec2(floor(p)) - 1;
  ivec2 hi = ivec2(uRes) - 1;
  vec4 s = vec4(0.0);
  for (int j = 0; j < 4; j++) {
    float wy = cw(j, f, 1);
    for (int i = 0; i < 4; i++) s += texelFetch(tPrev, clamp(b + ivec2(i, j), ivec2(0), hi), 0) * (cw(i, f, 0) * wy);
  }
  return s;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = cur(p);
  if (uWeight >= 1.0) { gl_FragColor = c; return; }
  vec4 m1 = vec4(0.0);
  vec4 m2 = vec4(0.0);
  vec4 lo = vec4(1e20);
  vec4 hi = vec4(-1e20);
  // the nearest surface around: a pixel at a part's edge goes where the part goes
  float d = 1.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      ivec2 q = p + ivec2(i, j);
      vec4 s = ycocg(cur(q));
      m1 += s;
      m2 += s * s;
      lo = min(lo, s);
      hi = max(hi, s);
      d = min(d, texelFetch(tDepth, clamp(q, ivec2(0), ivec2(uRes) - 1), 0).x);
    }
  }
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 world;
  if (d < 0.999999) {
    vec4 w = uCurInv * vec4(ndc, d * 2.0 - 1.0, 1.0);
    world = w.xyz / w.w;
  } else {
    // nothing drawn here but the floor: where the ray meets it
    vec4 a = uCurInv * vec4(ndc, -1.0, 1.0);
    vec4 b = uCurInv * vec4(ndc, 1.0, 1.0);
    vec3 a3 = a.xyz / a.w;
    vec3 b3 = b.xyz / b.w;
    float t = abs(b3.z - a3.z) > 1e-9 ? (uFloor - a3.z) / (b3.z - a3.z) : -1.0;
    if (t <= 0.0 || t > 1.0) { gl_FragColor = c; return; }
    world = mix(a3, b3, t);
  }
  vec4 pc = uPrevPV * vec4(world, 1.0);
  if (pc.w <= 1e-6) { gl_FragColor = c; return; }
  vec3 pn = pc.xyz / pc.w;
  vec2 puv = pn.xy * 0.5 + 0.5;
  if (puv.x < 0.0 || puv.y < 0.0 || puv.x > 1.0 || puv.y > 1.0 || pn.z > 1.0) { gl_FragColor = c; return; }
  // hidden from the view before: something stood in front of it there
  float kept = unpackRGBAToDepth(texture2D(tPrevDepth, puv));
  float want = dist(pn.z);
  if (kept < 0.999999 && dist(kept * 2.0 - 1.0) < want - (0.015 * want + 0.2)) { gl_FragColor = c; return; }
  vec4 h = ycocg(history(puv));
  // kept to what this frame's neighbourhood could be: clipped toward the middle of its box
  vec4 mean = m1 / 9.0;
  vec4 sd = sqrt(max(m2 / 9.0 - mean * mean, 0.0));
  vec4 bl = max(lo, mean - 1.25 * sd);
  vec4 bh = min(hi, mean + 1.25 * sd);
  vec4 mid = 0.5 * (bl + bh);
  vec4 ext = 0.5 * (bh - bl) + 1e-5;
  vec4 off = h - mid;
  vec4 r = abs(off / ext);
  float k = max(max(r.x, r.y), max(r.z, r.w));
  if (k > 1.0) h = mid + off / k;
  // the picture so far, resampled between its texels, is softened a little (the most half way): there this frame
  // takes more of it
  vec2 f = fract(puv * uRes - 0.5);
  vec2 b = 4.0 * f * (1.0 - f);
  float w = mix(uWeight, max(uWeight, ${TAA_SUB_WEIGHT.toFixed(3)}), 0.5 * (b.x + b.y));
  // the floor's mirror image moves as the mirrored parts do, not as the floor: where it shows one, this frame alone
  vec4 near4 = uCurInv * vec4(ndc, -1.0, 1.0);
  // (on the floor to within the depth's precision there: about a millimetre a metre away)
  if (uMirrorOn > 0.5 && abs(world.z - uFloor) < 0.25 + 1e-3 * distance(world, near4.xyz / near4.w)) {
    vec4 mc = uMirrorVP * vec4(world, 1.0);
    if (mc.w > 0.0) w = mix(w, 1.0, clamp(texture2D(tMirror, mc.xy / mc.w).a * 4.0, 0.0, 1.0));
  }
  gl_FragColor = max(rgba(mix(h, ycocg(c), w)), 0.0);
}`;

const BLOOM_PRE = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uThreshold;
varying vec2 vUv;
void main() {
  vec3 c = vec3(0.0);
  c += texture2D(tSrc, vUv + uTexel * vec2(-0.5, -0.5)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(0.5, -0.5)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(-0.5, 0.5)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(0.5, 0.5)).rgb;
  c *= 0.25;
  float br = max(c.r, max(c.g, c.b));
  float soft = clamp(br - uThreshold + 0.5, 0.0, 1.0);
  soft = soft * soft * 0.5;
  float k = max(soft, br - uThreshold) / max(br, 1e-4);
  gl_FragColor = vec4(c * k, 1.0);
}`;

const DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(c / 8.0, 1.0);
}`;

const UP_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec3 c = vec3(0.0);
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, 0.0)).rgb * 2.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(1.0, 0.0)).rgb * 2.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(0.0, -1.0)).rgb * 2.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(0.0, 1.0)).rgb * 2.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(c / 12.0, 1.0);
}`;

const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tAccum;
uniform sampler2D tBloom;
uniform sampler2D tMask;
uniform vec2 uRes;
uniform float uExposure;
uniform float uBloom;
uniform float uVignette;
uniform vec3 uBgTop;
uniform vec3 uBgBottom;
uniform vec3 uBgGlow;
uniform float uGlowAmt;
uniform float uTransparent;
uniform vec3 uSel;
uniform vec3 uHover;
uniform float uSelAmt;
uniform float uSelFill;
uniform float uHoverAmt;
uniform float uHoverOutAmt;
uniform float uHalo;
uniform float uMask;
uniform float uPx;
uniform float uTime;
uniform float uEncode;
varying vec2 vUv;

// Khronos PBR Neutral: keeps product colours true while rolling off highlights
vec3 neutral(vec3 color) {
  const float start = 0.8 - 0.04;
  const float desat = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < start) return color;
  float d = 1.0 - start;
  float newPeak = 1.0 - d * d / (peak + d - start);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desat * (peak - newPeak) + 1.0);
  return mix(color, vec3(newPeak), g);
}
vec3 toSRGB(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec3 fromSRGB(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
float hash(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  vec4 s = texture2D(tAccum, vUv);
  float a = clamp(s.a, 0.0, 1.0);
  vec3 hdr = a > 1e-5 ? max(s.rgb, 0.0) / a : vec3(0.0);
  vec3 col = neutral(hdr * uExposure);

  float aspect = uRes.x / uRes.y;
  vec2 q = (vUv - vec2(0.5, 0.58)) * vec2(aspect, 1.0);
  float glow = exp(-dot(q, q) * 2.6);
  vec3 bg = mix(uBgBottom, uBgTop, smoothstep(-0.1, 1.05, vUv.y)) + uBgGlow * glow * uGlowAmt;

  vec3 outc = uTransparent > 0.5 ? col : col * a + bg * (1.0 - a);
  outc += neutral(texture2D(tBloom, vUv).rgb * uExposure) * uBloom;

  if (uMask > 0.5) {
    vec2 px = uPx / uRes;
    vec4 m = texture2D(tMask, vUv);
    vec4 ring = vec4(0.0);
    vec4 ring2 = vec4(0.0);
    for (int i = 0; i < 12; i++) {
      float ang = float(i) * 0.5235988;
      vec2 dir = vec2(cos(ang), sin(ang));
      ring = max(ring, texture2D(tMask, vUv + dir * px * 1.6));
      ring2 = max(ring2, texture2D(tMask, vUv + dir * px * 3.2));
    }
    float selEdge = clamp(max(ring.r, ring2.r * 0.55) - m.r, 0.0, 1.0);
    float hidEdge = clamp(ring.b - max(m.b, m.r), 0.0, 1.0);
    float hovEdge = clamp(max(ring.g, ring2.g * 0.4) - m.g, 0.0, 1.0);
    // the part hovered before (alpha), its outline going
    float wasEdge = clamp(max(ring.a, ring2.a * 0.4) - m.a, 0.0, 1.0);
    // fill keeps the surface's brightness so dark metals don't turn bright blue
    float lum = dot(outc, vec3(0.2126, 0.7152, 0.0722));
    vec3 tint = uSel * (lum / max(dot(uSel, vec3(0.2126, 0.7152, 0.0722)), 1e-4)) + uSel * 0.015;
    outc = mix(outc, tint, (m.r * 0.22 + m.b * (1.0 - m.r) * 0.06) * uSelAmt * uSelFill);
    outc = mix(outc, uSel, selEdge * uSelAmt);
    outc = mix(outc, uSel, hidEdge * 0.5 * uSelAmt);
    outc = mix(outc, uHover, (m.g * 0.07 + hovEdge * 0.75) * uHoverAmt * (1.0 - m.r));
    outc = mix(outc, uHover, (m.a * 0.07 + wasEdge * 0.75) * uHoverOutAmt * (1.0 - m.r));
    // a soft glow round what is selected: three rings further out, turned a different way at each pixel so the glow
    // has no steps, each counting how much of it the selection covers (so it fades with the distance from the part)
    float haloAmt = uHalo * uSelAmt;
    // how much of this pixel the selection covers, apart from how strongly it shows while it fades in or out
    float cover = clamp(m.r / max(max(ring.r, m.r), 1e-3), 0.0, 1.0);
    if (haloAmt > 0.003) {
      float halo = 0.0;
      float turn = hash(gl_FragCoord.xy) * 0.5235988;
      for (int i = 0; i < 12; i++) {
        float ang = float(i) * 0.5235988 + turn;
        vec2 dir = vec2(cos(ang), sin(ang)) * px;
        halo += texture2D(tMask, vUv + dir * 4.5).r * 0.5 + texture2D(tMask, vUv + dir * 9.0).r * 0.32 + texture2D(tMask, vUv + dir * 14.0).r * 0.18;
      }
      outc = mix(outc, uSel, halo / 12.0 * (1.0 - cover) * haloAmt);
    }
  }

  float v = length((vUv - 0.5) * vec2(aspect * 0.8, 1.0));
  outc *= 1.0 - uVignette * smoothstep(0.35, 1.05, v);

  vec3 srgb = toSRGB(outc) + (hash(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5) / 255.0;
  // an sRGB render target encodes on write (a capture): hand it linear colour, or it is encoded twice and comes out pale (dithered as sRGB first, so gradients still break up)
  if (uEncode < 0.5) srgb = fromSRGB(srgb);
  gl_FragColor = uTransparent > 0.5 ? vec4(srgb, a) : vec4(srgb, 1.0);
}`;

// Edge-aware à-trous filter for a path traced image with few samples:
// neighbours count less the more their colour, coverage or depth differs.
const DENOISE_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform sampler2D tDepth;
uniform vec2 uTexel;
uniform float uStep;
uniform float uSigma;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;
float linDepth(vec2 uv) {
  float z = texture2D(tDepth, uv).x * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
vec3 squash(vec4 c) {
  vec3 h = c.a > 1e-4 ? max(c.rgb, 0.0) / c.a : vec3(0.0);
  return h / (1.0 + h);
}
float b3(int i) { return i == 0 ? 0.375 : (i == 1 ? 0.25 : 0.0625); }
void main() {
  vec4 c0 = texture2D(tSrc, vUv);
  vec3 s0 = squash(c0);
  float z0 = linDepth(vUv);
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      vec2 uv = vUv + vec2(float(i), float(j)) * uStep * uTexel;
      vec4 c = texture2D(tSrc, uv);
      vec3 d = squash(c) - s0;
      float z = linDepth(uv);
      float w = b3(i < 0 ? -i : i) * b3(j < 0 ? -j : j)
        * exp(-dot(d, d) / (uSigma * uSigma))
        * exp(-abs(c.a - c0.a) * 6.0)
        * exp(-abs(z - z0) / (0.015 * z0 + 0.05));
      sum += c * w;
      wsum += w;
    }
  }
  gl_FragColor = sum / max(wsum, 1e-6);
}`;

// The denoiser's guide, from the unjittered view's kept depth: each pixel's surface direction (view space) and its
// distance along the view; -1 where nothing is drawn (the floor and the sky, which the path tracer's floor shadow
// and empty background fill). The direction comes from the neighbour on the nearer side in depth each way, so a
// silhouette's far side does not bend it.
const GUIDE_FRAG = /* glsl */ `
#include <packing>
uniform sampler2D tDepth;
uniform vec2 uTexel;
// the kept depth's projection: P[0], P[5], P[10], P[14], and P[8], P[9] (a view drawn off centre)
uniform vec4 uProj;
uniform vec2 uSkew;
varying vec2 vUv;
vec3 viewPos(vec2 uv, out bool empty) {
  float d = unpackRGBAToDepth(texture2D(tDepth, uv));
  empty = d >= 0.999999;
  float dist = uProj.w / (d * 2.0 - 1.0 + uProj.z);
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3((ndc.x + uSkew.x) * dist / uProj.x, (ndc.y + uSkew.y) * dist / uProj.y, -dist);
}
void main() {
  bool e0, el, er, ed, eu;
  vec3 c = viewPos(vUv, e0);
  if (e0) {
    gl_FragColor = vec4(0.0, 0.0, 1.0, -1.0);
    return;
  }
  vec3 l = viewPos(vUv - vec2(uTexel.x, 0.0), el);
  vec3 r = viewPos(vUv + vec2(uTexel.x, 0.0), er);
  vec3 d = viewPos(vUv - vec2(0.0, uTexel.y), ed);
  vec3 u = viewPos(vUv + vec2(0.0, uTexel.y), eu);
  vec3 dx = !er && (el || abs(r.z - c.z) < abs(c.z - l.z)) ? r - c : c - l;
  vec3 dy = !eu && (ed || abs(u.z - c.z) < abs(c.z - d.z)) ? u - c : c - d;
  vec3 n = cross(dx, dy);
  n = dot(n, n) > 0.0 ? normalize(n) : vec3(0.0, 0.0, 1.0);
  if (dot(n, c) > 0.0) n = -n;
  gl_FragColor = vec4(n, -c.z);
}`;

// What the denoiser compares: a pixel's brightness (squashed into 0..1, so a hot highlight does not dominate) and
// its coverage (the floor's shadow lives in the alpha of a path traced image).
const DENOISE_COMMON = /* glsl */ `
float sigOf(vec4 c) {
  float l = c.a > 1e-4 ? dot(max(c.rgb, 0.0) / c.a, vec3(0.2126, 0.7152, 0.0722)) : 0.0;
  return l / (1.0 + l);
}
// how alike two pixels' surfaces are: the same kind (both drawn, or both floor and sky), facing the same way,
// at the distance the slope here would put the neighbour
float geoWeight(vec4 g0, vec4 g, vec2 off, vec2 slope) {
  bool e0 = g0.w < 0.0;
  bool e = g.w < 0.0;
  if (e0 != e) return 0.0;
  if (e0) return 1.0;
  float wn = pow(max(dot(g0.xyz, g.xyz), 0.0), 32.0);
  float expect = abs(off.x) * slope.x + abs(off.y) * slope.y;
  return wn * exp(-abs(g.w - g0.w) / (1.5 * expect + 0.002 * g0.w + 1e-3));
}
// how fast the distance changes across a pixel here, each way (the smaller side: a silhouette is not a slope)
vec2 slopeAt(sampler2D tGuide, vec2 uv, vec2 texel, vec4 g0) {
  if (g0.w < 0.0) return vec2(0.0);
  vec4 l = texture2D(tGuide, uv - vec2(texel.x, 0.0));
  vec4 r = texture2D(tGuide, uv + vec2(texel.x, 0.0));
  vec4 d = texture2D(tGuide, uv - vec2(0.0, texel.y));
  vec4 u = texture2D(tGuide, uv + vec2(0.0, texel.y));
  float sx = min(l.w < 0.0 ? 1e9 : abs(l.w - g0.w), r.w < 0.0 ? 1e9 : abs(r.w - g0.w));
  float sy = min(d.w < 0.0 ? 1e9 : abs(d.w - g0.w), u.w < 0.0 ? 1e9 : abs(u.w - g0.w));
  return vec2(sx > 1e8 ? 0.0 : sx, sy > 1e8 ? 0.0 : sy);
}`;

// The noise around each pixel: how much brightness and coverage vary among its neighbours on the same surface.
const NOISE_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform sampler2D tGuide;
uniform vec2 uTexel;
varying vec2 vUv;
${DENOISE_COMMON}
void main() {
  vec4 g0 = texture2D(tGuide, vUv);
  vec2 slope = slopeAt(tGuide, vUv, uTexel, g0);
  float w0 = 0.0, s1 = 0.0, s2 = 0.0, a1 = 0.0, a2 = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      vec2 off = vec2(float(i), float(j));
      vec2 uv = vUv + off * uTexel;
      float w = geoWeight(g0, texture2D(tGuide, uv), off, slope);
      if (w < 1e-3) continue;
      vec4 c = texture2D(tSrc, uv);
      float s = sigOf(c);
      w0 += w;
      s1 += w * s;
      s2 += w * s * s;
      a1 += w * c.a;
      a2 += w * c.a * c.a;
    }
  }
  w0 = max(w0, 1e-6);
  s1 /= w0;
  a1 /= w0;
  gl_FragColor = vec4(max(s2 / w0 - s1 * s1, 0.0), max(a2 / w0 - a1 * a1, 0.0), 0.0, 1.0);
}`;

// One level of the edge-aware a-trous filter: a 5x5 B3 spline kernel spread `uStep` pixels apart, each neighbour
// weighed by how alike its surface is and by how far its brightness and coverage are from this pixel's, in units of
// the noise measured here (uSigma scales it, smaller each level as the image smooths).
const ATROUS_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform sampler2D tGuide;
uniform sampler2D tNoise;
uniform vec2 uTexel;
uniform float uStep;
uniform float uSigma;
varying vec2 vUv;
${DENOISE_COMMON}
float b3(int i) { return i == 0 ? 0.375 : (i == 1 ? 0.25 : 0.0625); }
void main() {
  vec4 g0 = texture2D(tGuide, vUv);
  vec4 c0 = texture2D(tSrc, vUv);
  vec2 v0 = texture2D(tNoise, vUv).xy;
  vec2 slope = slopeAt(tGuide, vUv, uTexel, g0);
  float s0 = sigOf(c0);
  float ks = 1.0 / (uSigma * sqrt(v0.x) + 2e-3);
  float ka = 1.0 / (uSigma * sqrt(v0.y) + 2e-3);
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      vec2 off = vec2(float(i), float(j)) * uStep;
      vec2 uv = vUv + off * uTexel;
      float w = b3(i < 0 ? -i : i) * b3(j < 0 ? -j : j) * geoWeight(g0, texture2D(tGuide, uv), off, slope);
      if (w < 1e-5) continue;
      vec4 c = texture2D(tSrc, uv);
      w *= exp(-abs(sigOf(c) - s0) * ks - abs(c.a - c0.a) * ka);
      sum += c * w;
      wsum += w;
    }
  }
  gl_FragColor = wsum > 1e-6 ? sum / wsum : c0;
}`;

const PHOTO_MIX_FRAG = /* glsl */ `
uniform sampler2D tAccum;
uniform sampler2D tRaw;
uniform sampler2D tClean;
uniform float uMix;
uniform float uClean;
varying vec2 vUv;
// NaN or infinite, checked on the bits: compilers may fold isnan() away
bool bad(vec4 c) {
  uvec4 e = floatBitsToUint(c) & 0x7f800000u;
  return any(equal(e, uvec4(0x7f800000u)));
}
void main() {
  vec4 pt = mix(texture2D(tRaw, vUv), texture2D(tClean, vUv), uClean);
  // one bad value here would spread across the screen through the bloom
  if (bad(pt)) pt = vec4(0.0);
  gl_FragColor = mix(texture2D(tAccum, vUv), pt, uMix);
}`;

const COPY_FRAG = /* glsl */ `
uniform sampler2D tSrc;
varying vec2 vUv;
void main() { gl_FragColor = texture2D(tSrc, vUv); }`;

function nearly(a: THREE.Matrix4, b: THREE.Matrix4) {
  const x = a.elements;
  const y = b.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(x[i] - y[i]) > 1e-6 * (1 + Math.abs(x[i]))) return false;
  return true;
}

// The unjittered view's depth (sample 0), packed into RGBA so any device can keep it: the selection outline and
// analysis overlays test against it instead of drawing every opaque part again each frame.
const DEPTH_PACK_FRAG = /* glsl */ `
#include <packing>
uniform sampler2D tDepth;
varying vec2 vUv;
void main() {
  gl_FragColor = packDepthToRGBA(texture2D(tDepth, vUv).r);
}`;

// Kept depth back into the bound target's depth buffer (colour untouched), for overlays drawn over the image.
const DEPTH_WRITE_FRAG = /* glsl */ `
#include <packing>
uniform sampler2D tDepth;
varying vec2 vUv;
void main() {
  gl_FragColor = vec4(0.0);
  gl_FragDepth = unpackRGBAToDepth(texture2D(tDepth, vUv));
}`;

function mat(frag: string, uniforms: Record<string, THREE.IUniform>, opts: Partial<THREE.ShaderMaterialParameters> = {}) {
  return new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, ...opts });
}

/**
 * Look through another point of a lens: move the eye by (ox, oy) across its own view, and skew the view back so the
 * plane `focus` ahead stays where it was on screen. Nearer and farther points shift, so averaging samples taken across
 * the lens blurs them while that plane stays sharp. The caller puts the camera's position and projection back.
 */
export function shiftLens(camera: THREE.PerspectiveCamera, ox: number, oy: number, focus: number) {
  const m = camera.matrixWorld.elements;
  camera.position.x += m[0] * ox + m[4] * oy;
  camera.position.y += m[1] * ox + m[5] * oy;
  camera.position.z += m[2] * ox + m[6] * oy;
  camera.updateMatrixWorld();
  const p = camera.projectionMatrix.elements;
  p[8] -= (p[0] * ox) / focus;
  p[9] -= (p[5] * oy) / focus;
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

export class RenderPipeline {
  /** device pixels */
  width = 1;
  height = 1;
  pixelRatio = 1;
  samples = 0;
  maxSamples = SAMPLES.balanced;
  /**
   * Depth of field for the samples after the first: each looks from a point on a lens this wide (radius, world units)
   * at the plane `focus` along the view, which stays sharp. Null: a pinhole, all sharp.
   */
  lens: { radius: number; focus: number } | null = null;
  private savedPos = new THREE.Vector3();
  /**
   * How many samples the accumulation holds that a view which only turned carries on with (see moved): 0 when the
   * picture starts afresh. Each frame of a turning view is one more, a little to one side of the last (`taaFrame`).
   */
  private carry = 0;
  private taaFrame = 0;
  /** the kept depth's projection: its z terms, to tell how far along its view a depth is */
  private viewDepthZ = new THREE.Vector2();
  /** and its P[0], P[5], P[10], P[14], to find where each kept depth is in the view (the photoreal denoiser's guide) */
  private viewDepthP = new THREE.Vector4();
  private viewDepthSkew = new THREE.Vector2();
  /** where the floor is (world z): a pixel with nothing drawn on it is found on it in the view before */
  floorZ = 0;
  private tmpInv = new THREE.Matrix4();
  private sampleRT: THREE.WebGLRenderTarget;
  private aoRT: THREE.WebGLRenderTarget;
  private aoBlurRT: THREE.WebGLRenderTarget;
  private accum: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  readonly maskRT: THREE.WebGLRenderTarget;
  /** sample 0's depth, packed (see DEPTH_PACK_FRAG); valid while viewDepthReady */
  readonly viewDepthRT: THREE.WebGLRenderTarget;
  /** the kept depth is this accumulation's: it is set by its first sample and cleared by a new size */
  private viewDepthReady = false;
  /** the camera (projection × view) the kept depth was drawn from */
  private viewDepthPV = new THREE.Matrix4();
  private tmpPV = new THREE.Matrix4();
  private bloomRTs: THREE.WebGLRenderTarget[] = [];
  private quad = new FullScreenQuad();
  private aoMat = mat(AO_FRAG, { tDepth: { value: null }, uProj: { value: new THREE.Matrix4() }, uProjInv: { value: new THREE.Matrix4() }, uRes: { value: new THREE.Vector2() }, uRadius: { value: 10 }, uSeed: { value: 0 } });
  private blurMat = mat(BLUR_FRAG, { tAO: { value: null }, tDepth: { value: null }, uRes: { value: new THREE.Vector2() }, uNear: { value: 1 }, uFar: { value: 1000 } });
  private aoOverMat = mat(
    AO_OVER_FRAG,
    { tAO: { value: null }, uAO: { value: 0.8 } },
    {
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      // where neither a part (PART_STENCIL) nor the floor (FLOOR_STENCIL) is: the stencil read, not written
      stencilWrite: true,
      stencilWriteMask: 0,
      stencilRef: 0,
      stencilFunc: THREE.EqualStencilFunc,
    },
  );
  /** whose sample's occlusion aoBlurRT holds (the camera, at what size), and the turn from the world to its pixels */
  private aoFor: { camera: THREE.Camera; w: number; h: number } | null = null;
  private aoVP = new THREE.Matrix4();
  private accumMat = mat(ACCUM_FRAG, { tPrev: { value: null }, tCur: { value: null }, tAO: { value: null }, uWeight: { value: 1 }, uAO: { value: 0.8 } });
  private taaMat = mat(TAA_FRAG, {
    tPrev: { value: null },
    tCur: { value: null },
    tAO: { value: null },
    tDepth: { value: null },
    tPrevDepth: { value: null },
    uCurInv: { value: new THREE.Matrix4() },
    uPrevPV: { value: new THREE.Matrix4() },
    uPrevZ: { value: new THREE.Vector2() },
    uRes: { value: new THREE.Vector2() },
    uFloor: { value: 0 },
    uAO: { value: 0.8 },
    uWeight: { value: 1 },
    tMirror: { value: null },
    uMirrorVP: { value: new THREE.Matrix4() },
    uMirrorOn: { value: 0 },
  });
  /** the floor's mirror image as the sample about to be drawn shows it (none: tex null), for a turning view's frames */
  readonly mirror: { tex: THREE.Texture | null; vp: THREE.Matrix4 } = { tex: null, vp: new THREE.Matrix4() };
  private preMat = mat(BLOOM_PRE, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThreshold: { value: 1.2 } });
  private downMat = mat(DOWN_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
  private upMat = mat(UP_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } }, { blending: THREE.AdditiveBlending, transparent: true });
  private copyMat = mat(COPY_FRAG, { tSrc: { value: null } });
  private depthPackMat = mat(DEPTH_PACK_FRAG, { tDepth: { value: null } });
  private depthWriteMat = mat(DEPTH_WRITE_FRAG, { tDepth: { value: null } }, { depthTest: true, depthWrite: true, depthFunc: THREE.AlwaysDepth, colorWrite: false });
  private denoiseMat = mat(DENOISE_FRAG, { tSrc: { value: null }, tDepth: { value: null }, uTexel: { value: new THREE.Vector2() }, uStep: { value: 1 }, uSigma: { value: 0.2 }, uNear: { value: 1 }, uFar: { value: 1000 } });
  private guideMat = mat(GUIDE_FRAG, { tDepth: { value: null }, uTexel: { value: new THREE.Vector2() }, uProj: { value: new THREE.Vector4() }, uSkew: { value: new THREE.Vector2() } });
  private noiseMat = mat(NOISE_FRAG, { tSrc: { value: null }, tGuide: { value: null }, uTexel: { value: new THREE.Vector2() } });
  private atrousMat = mat(ATROUS_FRAG, { tSrc: { value: null }, tGuide: { value: null }, tNoise: { value: null }, uTexel: { value: new THREE.Vector2() }, uStep: { value: 1 }, uSigma: { value: 4 } });
  /** which denoiser the photoreal view's first samples get: 2 guided by surface direction and noise, 1 the first one (colour and depth), 0 none */
  photoDenoise = 2;
  /** the guide was drawn from this kept depth (its camera): drawn again only for a new view */
  private guideFor = new THREE.Matrix4();
  private guideOk = false;
  private texel = new THREE.Vector2();
  private photoMixMat = mat(PHOTO_MIX_FRAG, { tAccum: { value: null }, tRaw: { value: null }, tClean: { value: null }, uMix: { value: 0 }, uClean: { value: 0 } });
  /** path traced image, denoise ping-pong and the blend that composite() shows */
  private photoRTs: THREE.WebGLRenderTarget[] = [];
  private photoSrc: THREE.Texture | null = null;
  readonly compMat = mat(COMPOSITE_FRAG, {
    tAccum: { value: null },
    tBloom: { value: null },
    tMask: { value: null },
    uRes: { value: new THREE.Vector2() },
    uExposure: { value: 1 },
    uBloom: { value: 0 },
    uVignette: { value: 0.25 },
    uBgTop: { value: new THREE.Color() },
    uBgBottom: { value: new THREE.Color() },
    uBgGlow: { value: new THREE.Color() },
    uGlowAmt: { value: 0.5 },
    uTransparent: { value: 0 },
    uSel: { value: new THREE.Color() },
    uHover: { value: new THREE.Color() },
    uSelAmt: { value: 0 },
    uSelFill: { value: 1 },
    uHoverAmt: { value: 0 },
    uHoverOutAmt: { value: 0 },
    uHalo: { value: 0 },
    uMask: { value: 0 },
    uPx: { value: 1 },
    uTime: { value: 0 },
    uEncode: { value: 1 },
  });
  private black: THREE.DataTexture;
  /** one pixel to draw a pass into when only the pass matters (compile) */
  private scratchRT: THREE.WebGLRenderTarget | null = null;
  private gate: ShaderGate | null = null;
  private passes: [THREE.Group, THREE.Group] | null = null;
  private savedProj = new THREE.Matrix4();
  private savedProjInv = new THREE.Matrix4();
  private lastView = new THREE.Matrix4();
  private lastProj = new THREE.Matrix4();
  private bloomFresh = false;
  look: Look = {
    exposure: 1,
    bloom: 0.1,
    vignette: 0.25,
    bgTop: new THREE.Color(),
    bgBottom: new THREE.Color(),
    bgGlow: new THREE.Color(),
    glowAmt: 0.5,
    ao: 0.85,
    aoRadius: 8,
    selColor: new THREE.Color(0x6d8bff),
    hoverColor: new THREE.Color(0x9fb2ff),
  };

  constructor(
    private r: THREE.WebGLRenderer,
    opts: { msaa?: number } = {},
  ) {
    const floatOk = r.extensions.has("EXT_color_buffer_float");
    const msaa = opts.msaa ?? 4;
    // (with a stencil: where the parts are, PART_STENCIL, and the backdrop's floor, FLOOR_STENCIL)
    const depth = new THREE.DepthTexture(1, 1, THREE.UnsignedInt248Type);
    depth.format = THREE.DepthStencilFormat;
    // (the stencil is only read while drawing into it: not resolved, which Direct3D does slowly)
    this.sampleRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: msaa, depthTexture: depth, depthBuffer: true, stencilBuffer: true, resolveStencilBuffer: false });
    this.sampleRT.texture.name = "kerf.sample";
    const lin = { type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter } as const;
    this.aoRT = new THREE.WebGLRenderTarget(1, 1, lin);
    this.aoBlurRT = new THREE.WebGLRenderTarget(1, 1, lin);
    const acc = { type: floatOk ? THREE.FloatType : THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } as const;
    this.accum = [new THREE.WebGLRenderTarget(1, 1, acc), new THREE.WebGLRenderTarget(1, 1, acc)];
    this.maskRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: true, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.viewDepthRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    for (let i = 0; i < 5; i++) this.bloomRTs.push(new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.black.needsUpdate = true;
  }

  setSize(cssW: number, cssH: number, pixelRatio: number) {
    const w = Math.max(1, Math.round(cssW * pixelRatio));
    const h = Math.max(1, Math.round(cssH * pixelRatio));
    if (w === this.width && h === this.height && pixelRatio === this.pixelRatio) return;
    this.width = w;
    this.height = h;
    this.pixelRatio = pixelRatio;
    this.sampleRT.setSize(w, h);
    this.aoRT.setSize(w, h);
    this.aoBlurRT.setSize(w, h);
    this.accum[0].setSize(w, h);
    this.accum[1].setSize(w, h);
    this.maskRT.setSize(w, h);
    this.viewDepthRT.setSize(w, h);
    this.viewDepthReady = false;
    for (const rt of this.photoRTs) rt.setSize(w, h);
    this.guideOk = false;
    let bw = w;
    let bh = h;
    for (const rt of this.bloomRTs) {
      bw = Math.max(1, Math.ceil(bw / 2));
      bh = Math.max(1, Math.ceil(bh / 2));
      rt.setSize(bw, bh);
    }
    this.reset();
  }

  reset() {
    this.samples = 0;
    this.carry = 0;
  }

  /**
   * Only the camera moved: the picture so far is carried over to the new view (reprojected) and the next sample is
   * blended into it, instead of the picture starting afresh. With nothing drawn yet, it starts afresh.
   */
  moved() {
    this.carry = this.samples > 0 && this.viewDepthReady ? Math.min(Math.max(this.carry, this.samples), SAMPLES.balanced) : 0;
    this.samples = 0;
  }

  /** The share a turning view's next frame takes of the picture: all of it with nothing carried, a tenth at least. */
  static carryWeight(carry: number): number {
    return Math.max(1 / (carry + 1), TAA_MIN_WEIGHT);
  }

  get done() {
    return this.samples >= this.maxSamples;
  }

  /** True when the camera moved since the last call (the accumulation must restart). */
  cameraMoved(camera: THREE.Camera): boolean {
    const v = camera.matrixWorldInverse;
    const p = camera.projectionMatrix;
    // orbit damping keeps nudging the camera by vanishing amounts; those do not count
    if (nearly(v, this.lastView) && nearly(p, this.lastProj)) return false;
    this.lastView.copy(v);
    this.lastProj.copy(p);
    return true;
  }

  /**
   * Render one more sample into the accumulation. `before(i)` runs first so the
   * caller can move lights for this sample; sample 0 is the unjittered view.
   */
  renderSample(scene: THREE.Scene, camera: THREE.PerspectiveCamera, before?: (i: number) => void) {
    const r = this.r;
    const i = this.samples;
    // what a clear part sees through where no part is behind it: the backdrop this picture is laid over (partShader BEHIND)
    const look = this.look;
    BEHIND.top.value.copy(look.bgTop);
    BEHIND.bottom.value.copy(look.bgBottom);
    BEHIND.glow.value.set(look.bgGlow.r, look.bgGlow.g, look.bgGlow.b, look.glowAmt);
    BEHIND.view.value.set(this.width / Math.max(this.height, 1), 1 / Math.max(look.exposure, 1e-6), 1, 0);
    before?.(i);
    // a turning view's frame: the first sample of its view, lit as one, but a little to one side of the frame before
    const carried = i === 0 && this.carry > 0 && this.viewDepthReady;
    const k = carried ? (this.taaFrame++ % TAA_STEPS) + 1 : i;
    const jitter = i > 0 || carried;
    if (jitter) {
      this.savedProj.copy(camera.projectionMatrix);
      this.savedProjInv.copy(camera.projectionMatrixInverse);
      const jx = (halton(k, 2) - 0.5) * 2;
      const jy = (halton(k, 3) - 0.5) * 2;
      camera.projectionMatrix.elements[8] += jx / this.width;
      camera.projectionMatrix.elements[9] += jy / this.height;
      if (this.lens && i > 0) {
        const [lx, ly] = concentricDisc(halton(i, 11), halton(i, 13));
        this.savedPos.copy(camera.position);
        shiftLens(camera, lx * this.lens.radius, ly * this.lens.radius, this.lens.focus);
      }
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    }
    const prevTarget = r.getRenderTarget();
    r.setRenderTarget(this.sampleRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, true);
    const useAO = this.look.ao > 0.01;
    // the parts take the occlusion the last sample of this view left on their light from all round themselves (it is
    // laid over the rest below); with none of this view yet, it is laid over the whole picture as it was
    const f = this.aoFor;
    const aoIn = useAO && !!f && f.camera === camera && f.w === this.width && f.h === this.height;
    SCREEN_AO.tex.value = aoIn ? this.aoBlurRT.texture : null;
    SCREEN_AO.vp.value.copy(this.aoVP);
    SCREEN_AO.amount.value = aoIn ? this.look.ao : 0;
    try {
      r.render(scene, camera);
    } finally {
      // (only this view's samples: the floor's mirror image, captures' first samples and the rest draw the parts without)
      SCREEN_AO.amount.value = 0;
      SCREEN_AO.tex.value = null;
    }
    // where this frame's pixels are (to be found in the view before): their centres, not where the jittered sample
    // fell, or the picture would shift by the jitter at every frame, and smear
    if (carried) this.tmpInv.multiplyMatrices(this.savedProj, camera.matrixWorldInverse).invert();

    if (useAO) {
      const u = this.aoMat.uniforms;
      u.tDepth.value = this.sampleRT.depthTexture;
      u.uProj.value.copy(camera.projectionMatrix);
      u.uProjInv.value.copy(camera.projectionMatrixInverse);
      u.uRes.value.set(this.width, this.height);
      u.uRadius.value = this.look.aoRadius;
      u.uSeed.value = k === 0 ? 0 : halton(k, 5) * 13.0;
      this.pass(this.aoMat, this.aoRT);
      const b = this.blurMat.uniforms;
      b.tAO.value = this.aoRT.texture;
      b.tDepth.value = this.sampleRT.depthTexture;
      b.uRes.value.set(this.width, this.height);
      b.uNear.value = camera.near;
      b.uFar.value = camera.far;
      this.pass(this.blurMat, this.aoBlurRT);
      // for the next sample's parts: where this sample (jittered as it was) had each point
      this.aoFor = { camera, w: this.width, h: this.height };
      this.aoVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      if (aoIn) {
        const o = this.aoOverMat.uniforms;
        o.tAO.value = this.aoBlurRT.texture;
        o.uAO.value = this.look.ao;
        this.pass(this.aoOverMat, this.sampleRT);
      }
    } else this.aoFor = null;
    // the occlusion still to take on the whole sample (none when the parts took theirs and the rest has it laid over)
    const postAO = useAO && !aoIn;
    if (jitter) {
      camera.projectionMatrix.copy(this.savedProj);
      camera.projectionMatrixInverse.copy(this.savedProjInv);
      if (this.lens && i > 0) {
        camera.position.copy(this.savedPos);
        camera.updateMatrixWorld();
      }
    }

    const prev = this.accum[this.cur];
    const next = this.accum[1 - this.cur];
    if (carried) {
      const t = this.taaMat.uniforms;
      t.tPrev.value = prev.texture;
      t.tCur.value = this.sampleRT.texture;
      t.tAO.value = postAO ? this.aoBlurRT.texture : this.black;
      t.tDepth.value = this.sampleRT.depthTexture;
      t.tPrevDepth.value = this.viewDepthRT.texture;
      t.uCurInv.value.copy(this.tmpInv);
      t.uPrevPV.value.copy(this.viewDepthPV);
      t.uPrevZ.value.copy(this.viewDepthZ);
      t.uRes.value.set(this.width, this.height);
      t.uFloor.value = this.floorZ;
      t.uAO.value = postAO ? this.look.ao : 0;
      t.uWeight.value = RenderPipeline.carryWeight(this.carry);
      t.tMirror.value = this.mirror.tex;
      t.uMirrorVP.value.copy(this.mirror.vp);
      t.uMirrorOn.value = this.mirror.tex ? 1 : 0;
      this.pass(this.taaMat, next);
      this.carry = Math.min(this.carry + 1, SAMPLES.balanced);
    } else {
      const a = this.accumMat.uniforms;
      a.tPrev.value = prev.texture;
      a.tCur.value = this.sampleRT.texture;
      a.tAO.value = postAO ? this.aoBlurRT.texture : this.black;
      a.uAO.value = postAO ? this.look.ao : 0;
      a.uWeight.value = 1 / (i + 1);
      this.pass(this.accumMat, next);
    }
    // the first sample's depth is kept (after a turning view's frame has found its pixels in the depth before)
    if (i === 0) {
      this.depthPackMat.uniforms.tDepth.value = this.sampleRT.depthTexture;
      this.pass(this.depthPackMat, this.viewDepthRT);
      this.viewDepthReady = true;
      this.viewDepthPV.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.viewDepthZ.set(camera.projectionMatrix.elements[10], camera.projectionMatrix.elements[14]);
      const pe = camera.projectionMatrix.elements;
      this.viewDepthP.set(pe[0], pe[5], pe[10], pe[14]);
      this.viewDepthSkew.set(pe[8], pe[9]);
    }
    this.cur = 1 - this.cur;
    this.samples++;
    this.bloomFresh = false;
    r.setRenderTarget(prevTarget);
  }

  /**
   * Whether the graphics card has built everything a frame is drawn with: `scene` as renderSample() draws it, this
   * pipeline's own passes, and `over` as it is drawn onto the canvas after composite(). What is new is handed to the
   * card first. While this is false, show nothing drawn: a draw with a shader the card has not finished stops the
   * page until it has (see ShaderGate). `lookAtScene` false: `scene` is known to have nothing new since it was last
   * looked over, and is not walked again (what was handed to the card from it is still waited for).
   */
  ready(scene: THREE.Scene, camera: THREE.Camera, over?: THREE.Object3D, lookAtScene = true): boolean {
    const gate = this.shaderGate();
    if (!gate.works) return true;
    const passes = (this.passes ??= this.passScenes());
    // every one is asked, so that all of them are with the card at once
    const built = [gate.ready(passes[0], camera, this.scratch()), gate.ready(passes[1], camera, null), !lookAtScene || gate.ready(scene, camera, this.sampleRT, true), !over || gate.ready(over, camera, null)];
    // a picture for a file draws `over` into a buffer: built for that as well, with nothing waiting on it
    if (over) gate.too(over, camera, this.scratch());
    return built.every(Boolean);
  }

  /**
   * Has the card build what `camera` sees of `scene` (by its layers) drawn with onto the screen, with nothing waiting
   * on it: for what is drawn there only now and then (see ShaderGate.too).
   */
  readyOnScreen(scene: THREE.Object3D, camera: THREE.Camera) {
    this.shaderGate().too(scene, camera, null, true);
  }

  /**
   * Goes through `work`, something drawn with shaders of its own outside a frame, without drawing any of it, so that
   * the card builds those first with the page live (see ShaderGate.rehearse). Null: nothing to build, do the work
   * now. Otherwise do it once what is returned says true.
   */
  rehearse(work: () => void): (() => boolean) | null {
    return this.shaderGate().rehearse(work);
  }

  /**
   * A frame of the live view is about to be drawn. Until frameDrawn(), a draw the card has not built the shader for
   * is left out of the frame instead of being waited for, and built on the side. `cameraOnly`: nothing but the camera
   * changed since the last frame (see ShaderGate.begin).
   */
  frameBegins(cameraOnly = false) {
    this.shaderGate().begin(cameraOnly);
  }

  /** True when the frame being drawn has had a draw left out: it is not a whole picture, and is not to be shown. */
  get framePartial(): boolean {
    return !!this.gate?.partial;
  }

  /** Go through `show`, the part of a frame that puts the picture on screen, without drawing any of it: what it draws with is built alongside the rest (see ShaderGate.unshown). */
  frameUnshown(show: () => void) {
    this.gate?.unshown(show);
  }

  /** The frame is drawn. True when a draw was left out of it: wait for ready(), then draw everything again. */
  frameDrawn(): boolean {
    return !!this.gate?.end();
  }

  /** Whether one frame should be drawn through although ready() is false: see ShaderGate.scout. */
  scoutFrame(): boolean {
    return !!this.gate?.scout();
  }

  private shaderGate(): ShaderGate {
    return (this.gate ??= new ShaderGate(this.r, this.scratch()));
  }

  /** The card was reset: every shader is built again. */
  forgetShaders() {
    this.gate?.reset();
  }

  /** This pipeline's passes as two scenes to build shaders for: those drawn into buffers, and those drawn onto the canvas. */
  private passScenes(): [THREE.Group, THREE.Group] {
    const quad = (this.quad as unknown as { _mesh: THREE.Mesh })._mesh.geometry;
    const of = (mats: THREE.Material[]) => new THREE.Group().add(...mats.map((m) => Object.assign(new THREE.Mesh(quad, m), { frustumCulled: false })));
    return [
      of([this.aoMat, this.blurMat, this.aoOverMat, this.accumMat, this.taaMat, this.preMat, this.downMat, this.upMat, this.copyMat, this.depthPackMat, this.depthWriteMat, this.compMat, this.denoiseMat, this.guideMat, this.noiseMat, this.atrousMat, this.photoMixMat]),
      of([this.compMat, this.depthWriteMat]),
    ];
  }

  private scratch(): THREE.WebGLRenderTarget {
    return (this.scratchRT ??= new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false }));
  }

  /**
   * Has the graphics card build the shaders `scene` is drawn with by renderSample(), and resolves when they are
   * ready. The page is not held for it: drawing a material whose shader is not built yet waits for the card there
   * and then, which is seconds for a large shader with Direct3D.
   */
  compile(scene: THREE.Scene, camera: THREE.Camera): Promise<void> {
    const r = this.r;
    const prev = r.getRenderTarget();
    // The renderer takes how many clipping planes a shader is built for from whatever it drew last, not from the
    // material it builds for: a section in the view would have the card build a shader nothing uses, and a material
    // with planes of its own (a part's always has two, see partShader.ts) one for none. So what the scene holds is
    // built in turns, by how many planes cut each thing, every turn after a draw of nothing cut by that many.
    const byCuts = new Map<number, THREE.Object3D[]>();
    if (r.localClippingEnabled)
      scene.traverseVisible((o) => {
        const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        if (!m) return;
        const cuts = (Array.isArray(m) ? m[0] : m)?.clippingPlanes?.length ?? 0;
        const list = byCuts.get(cuts);
        if (list) list.push(o);
        else byCuts.set(cuts, [o]);
      });
    else {
      // (no planes of their own count: a pass of our own leaves the renderer at none)
      this.copyMat.uniforms.tSrc.value = this.black;
      this.pass(this.copyMat, this.scratch());
    }
    const gate = this.shaderGate();
    try {
      // (nothing in the view waits for these: they go to the card after what it does wait for)
      return handing(() => {
        if (!r.localClippingEnabled) {
          // and which shader a material gets depends on what is drawn into: against the canvas it would be another one
          r.setRenderTarget(this.sampleRT);
          return askedBy(`${scene.name || scene.type}, built ahead, layers ${camera.layers.mask}`, () => r.compileAsync(scene, camera)).then(() => undefined);
        }
        return Promise.all(
          [...byCuts].map(([cuts, objects]) => {
            gate.cutNext(cuts);
            r.setRenderTarget(this.sampleRT);
            return askedBy(`${scene.name || scene.type}, built ahead, layers ${camera.layers.mask}`, () => r.compileAsync(listOf(objects), camera, scene));
          }),
        ).then(() => undefined);
      }, false);
    } finally {
      r.setRenderTarget(prev);
    }
  }

  get accumTexture() {
    return this.accum[this.cur].texture;
  }

  /** Whether the kept depth is this camera's view as it is now (an accumulation of it has begun). */
  hasViewDepth(camera: THREE.Camera): boolean {
    if (!this.viewDepthReady) return false;
    this.tmpPV.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return nearly(this.tmpPV, this.viewDepthPV);
  }

  /** Fill the depth buffer of `target` with the kept view depth of `camera` (no colour). False when there is none. */
  writeViewDepth(target: THREE.WebGLRenderTarget | null, camera: THREE.Camera): boolean {
    if (!this.hasViewDepth(camera)) return false;
    this.depthWriteMat.uniforms.tDepth.value = this.viewDepthRT.texture;
    this.pass(this.depthWriteMat, target);
    return true;
  }

  private pass(m: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) {
    this.r.setRenderTarget(target);
    this.quad.material = m;
    this.quad.render(this.r);
  }

  private updateBloom() {
    if (this.bloomFresh) return;
    const src = this.photoSrc ?? this.accumTexture;
    const rts = this.bloomRTs;
    const p = this.preMat.uniforms;
    p.tSrc.value = src;
    p.uTexel.value.set(1 / this.width, 1 / this.height);
    this.pass(this.preMat, rts[0]);
    for (let i = 1; i < rts.length; i++) {
      const d = this.downMat.uniforms;
      d.tSrc.value = rts[i - 1].texture;
      d.uTexel.value.set(1 / rts[i - 1].width, 1 / rts[i - 1].height);
      this.pass(this.downMat, rts[i]);
    }
    for (let i = rts.length - 1; i > 0; i--) {
      const u = this.upMat.uniforms;
      u.tSrc.value = rts[i].texture;
      u.uTexel.value.set(1 / rts[i].width, 1 / rts[i].height);
      this.pass(this.upMat, rts[i - 1]);
    }
    this.bloomFresh = true;
  }

  /**
   * Draw the finished frame into `target` (null: the canvas). `transparent`
   * leaves the background clear (material swatches).
   */
  composite(
    target: THREE.WebGLRenderTarget | null,
    opts: { mask?: boolean; selAmt?: number; selFill?: number; hoverAmt?: number; hoverOutAmt?: number; halo?: number; transparent?: boolean; time?: number } = {},
  ) {
    const look = this.look;
    const useBloom = look.bloom > 0.001;
    if (useBloom) this.updateBloom();
    const u = this.compMat.uniforms;
    u.tAccum.value = this.photoSrc ?? this.accumTexture;
    u.tBloom.value = useBloom ? this.bloomRTs[0].texture : this.black;
    u.tMask.value = opts.mask ? this.maskRT.texture : this.black;
    u.uMask.value = opts.mask ? 1 : 0;
    u.uRes.value.set(this.width, this.height);
    u.uExposure.value = look.exposure;
    u.uBloom.value = useBloom ? look.bloom : 0;
    u.uVignette.value = opts.transparent ? 0 : look.vignette;
    u.uBgTop.value.copy(look.bgTop);
    u.uBgBottom.value.copy(look.bgBottom);
    u.uBgGlow.value.copy(look.bgGlow);
    u.uGlowAmt.value = look.glowAmt;
    u.uTransparent.value = opts.transparent ? 1 : 0;
    u.uSel.value.copy(look.selColor);
    u.uHover.value.copy(look.hoverColor);
    u.uSelAmt.value = opts.selAmt ?? 0;
    u.uSelFill.value = opts.selFill ?? 1;
    u.uHoverAmt.value = opts.hoverAmt ?? 0;
    u.uHoverOutAmt.value = opts.hoverOutAmt ?? 0;
    u.uHalo.value = opts.halo ?? 0;
    u.uPx.value = this.pixelRatio;
    u.uTime.value = opts.time ?? 0;
    u.uEncode.value = target?.texture.colorSpace === THREE.SRGBColorSpace ? 0 : 1;
    this.pass(this.compMat, target);
  }

  /**
   * Show a path traced image (premultiplied HDR, like the accumulation) in
   * place of the accumulation, `mix` of the way. While it has few samples it
   * is denoised, guided by the last interactive sample's depth.
   */
  photo(src: THREE.Texture | null, opts: { mix: number; samples: number; near: number; far: number } = { mix: 0, samples: 0, near: 1, far: 1000 }) {
    if (!src || opts.mix <= 0.001) {
      if (this.photoSrc) this.bloomFresh = false;
      this.photoSrc = null;
      return;
    }
    if (!this.photoRTs.length) {
      for (let i = 0; i < 3; i++) this.photoRTs.push(new THREE.WebGLRenderTarget(this.width, this.height, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
      // the guide and the noise: read texel by texel
      for (let i = 0; i < 2; i++) this.photoRTs.push(new THREE.WebGLRenderTarget(this.width, this.height, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }));
      this.guideOk = false;
    }
    const [a, b, out, guide, noise] = this.photoRTs;
    const n = Math.max(1, opts.samples);
    // how much of the denoised image shows: all of it over the first samples, then less as the noise clears
    const clean = this.photoDenoise === 2 ? Math.min(1, Math.max(0, 1 - Math.log2(n / 16) / Math.log2(512 / 16))) : this.photoDenoise === 1 ? Math.min(1, Math.max(0, 1 - opts.samples / 128)) : 0;
    let cleanTex = src;
    if (clean > 0.01 && this.photoDenoise === 2 && this.viewDepthReady) {
      const texel = this.texel.set(1 / this.width, 1 / this.height);
      if (!this.guideOk || !this.guideFor.equals(this.viewDepthPV)) {
        const g = this.guideMat.uniforms;
        g.tDepth.value = this.viewDepthRT.texture;
        g.uTexel.value.copy(texel);
        g.uProj.value.copy(this.viewDepthP);
        g.uSkew.value.copy(this.viewDepthSkew);
        this.pass(this.guideMat, guide);
        this.guideFor.copy(this.viewDepthPV);
        this.guideOk = true;
      }
      const nz = this.noiseMat.uniforms;
      nz.tSrc.value = src;
      nz.tGuide.value = guide.texture;
      nz.uTexel.value.copy(texel);
      this.pass(this.noiseMat, noise);
      const t = this.atrousMat.uniforms;
      t.tGuide.value = guide.texture;
      t.tNoise.value = noise.texture;
      t.uTexel.value.copy(texel);
      let from = src;
      for (let i = 0; i < 5; i++) {
        const to = i % 2 ? b : a;
        t.tSrc.value = from;
        t.uStep.value = 1 << i;
        // each level sees an image already smoothed by the ones before: judge it against less noise
        t.uSigma.value = 4 / Math.pow(2, i * 0.5);
        this.pass(this.atrousMat, to);
        from = to.texture;
      }
      cleanTex = from;
    } else if (clean > 0.01 && this.photoDenoise === 1) {
      const d = this.denoiseMat.uniforms;
      d.tDepth.value = this.sampleRT.depthTexture;
      d.uTexel.value.set(1 / this.width, 1 / this.height);
      d.uNear.value = opts.near;
      d.uFar.value = opts.far;
      d.uSigma.value = 0.04 + 0.5 / Math.sqrt(Math.max(1, opts.samples));
      let from = src;
      const steps = [1, 2, 4];
      for (let i = 0; i < steps.length; i++) {
        const to = i % 2 ? b : a;
        d.tSrc.value = from;
        d.uStep.value = steps[i];
        this.pass(this.denoiseMat, to);
        from = to.texture;
      }
      cleanTex = from;
    }
    const m = this.photoMixMat.uniforms;
    m.tAccum.value = this.accumTexture;
    m.tRaw.value = src;
    m.tClean.value = cleanTex;
    m.uMix.value = opts.mix;
    m.uClean.value = clean;
    this.pass(this.photoMixMat, out);
    this.photoSrc = out.texture;
    this.bloomFresh = false;
  }

  /** Free the photoreal buffers (about 24 bytes a pixel) once the photoreal view is off. */
  releasePhoto() {
    this.photo(null);
    for (const rt of this.photoRTs) rt.dispose();
    this.photoRTs = [];
  }

  /** Copy a texture to a target (used to keep the last frame for crossfades). */
  copy(src: THREE.Texture, target: THREE.WebGLRenderTarget | null) {
    this.copyMat.uniforms.tSrc.value = src;
    this.pass(this.copyMat, target);
  }

  dispose() {
    this.sampleRT.depthTexture?.dispose();
    for (const rt of [this.sampleRT, this.aoRT, this.aoBlurRT, ...this.accum, this.maskRT, this.viewDepthRT, ...this.bloomRTs, ...this.photoRTs]) rt.dispose();
    for (const m of [this.aoMat, this.blurMat, this.aoOverMat, this.accumMat, this.taaMat, this.preMat, this.downMat, this.upMat, this.copyMat, this.depthPackMat, this.depthWriteMat, this.compMat, this.denoiseMat, this.guideMat, this.noiseMat, this.atrousMat, this.photoMixMat]) m.dispose();
    this.quad.dispose();
    this.scratchRT?.dispose();
    this.gate?.dispose();
    this.black.dispose();
  }
}
