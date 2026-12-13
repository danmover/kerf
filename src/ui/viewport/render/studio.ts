// Studio lighting: each preset is a small HDR scene of softboxes and a sky
// dome, baked into an environment map for reflections and fill light, plus
// a matching key light that casts the shadows. Angles are in the Z-up world:
// azimuth from +X toward +Y, elevation above the ground. The person's own
// lighting (app/lighting.ts) goes on top of a set as lookPreset: the key moved,
// lights of their own, the sun at a time of day, a background and a floor.

import * as THREE from "three";
import { LOOK_DEFAULTS, aroundToAz, bearingToAz, isPlainLook, kelvinColor, lookHash, luminance, mixHex, sunLight, sunPosition, type GroundChoice, type LookPrefs } from "../../../app/lighting";

export type LightingId = "studio" | "product" | "showroom" | "threepoint" | "inspection" | "lowkey" | "neon" | "blueprint" | "workshop" | "workbench" | "daylight" | "golden" | "overcast";

export interface Panel {
  az: number;
  el: number;
  w: number;
  h: number;
  /** HDR intensity */
  i: number;
  color: string;
  /** edge softness 0..1 */
  soft?: number;
  disc?: boolean;
  /** rotate the panel about its own normal, degrees */
  roll?: number;
  /**
   * The panel lights the model through a shadow-casting light (the key or one of `casters`), so the fill light baked
   * from the set leaves it out; reflections still show it.
   */
  cast?: boolean;
}

/** A light beside the key that casts shadows too: a big softbox's soft shadow, a window's. */
export interface Caster {
  az: number;
  el: number;
  color: string;
  i: number;
  /** angular radius, degrees */
  size: number;
}

/** What the model stands on, drawn and lit (render/ground.ts); its pattern is in mm, at real scale. */
export interface GroundLook {
  kind: "wood" | "concrete" | "pavement";
  color: string;
  color2: string;
  roughness: number;
  /** clear coat: an oiled bench, a sealed floor */
  coat: number;
}

export interface LightingPreset {
  /** the set's own id; with the person's look on it, the set's id, "~" and a hash of what its baked light depends on */
  id: string;
  label: string;
  note: string;
  /** the key is the sun: the person's look can put it where it is at a time of day, a time of year and a latitude */
  sun?: boolean;
  /** with its sun following the time of day, the sun starts low in the evening (golden hour) rather than where it was */
  golden?: boolean;
  /** how much a cloudy sky keeps its own colours when the sun moves (0: clear, the sky takes the sun's colours) */
  haze?: number;
  sky: { zenith: string; horizon: string; ground: string; i: number };
  panels: Panel[];
  key: { az: number; el: number; color: string; i: number; /** angular radius of the light, degrees: bigger is softer */ size: number };
  /** further lights that cast shadows (big softboxes, a window) */
  casters?: Caster[];
  /** a real ground the model stands on (a bench top, a floor), lit and shadowed; without one the set's backdrop shows under it */
  ground?: GroundLook;
  /** how much the floor mirrors the model (0..1) when glossy floors are on */
  gloss?: number;
  envIntensity: number;
  exposure: number;
  /** viewport background, sRGB */
  backdrop: { top: string; bottom: string; glow: string; glowAmt: number };
  grid: { minor: string; major: string; alpha: number };
  shadow: number;
  /** how dark the lights' shadows fall on the model and floor, 0 to 1 (1 unless the person's look lightens them) */
  shadowStrength?: number;
  edge: { color: string; alpha: number };
  bloom: number;
  vignette: number;
  /** contact shadow on the floor: darkening right under the model, and the wider soft pool around it (0..1; defaults 0.85 and 0.5) */
  contact?: { near: number; pool: number };
  /** a soft spot of light on the floor under the model (dark sets: so the floor and the shadows on it show) */
  floorLight?: { color: string; amount: number };
  /** a light background (UI chrome over it should switch to dark text) */
  light?: boolean;
  /** the set in the light theme, for presets whose own set is dark: same lights, a pale backdrop */
  lightSet?: Pick<LightingPreset, "backdrop" | "grid" | "edge" | "vignette" | "bloom" | "shadow" | "contact" | "floorLight" | "gloss">;
}

/** Floors to stand the model on, at real scale (render/ground.ts): the sets' own, and the person's choice on any set. */
export const GROUNDS: Record<Exclude<GroundChoice, "set" | "none">, GroundLook> = {
  // oiled beech
  wood: { kind: "wood", color: "#c3a27e", color2: "#957255", roughness: 0.42, coat: 0.3 },
  // sealed concrete
  concrete: { kind: "concrete", color: "#8a8680", color2: "#5f5c58", roughness: 0.5, coat: 0.25 },
  // an outdoor pad
  pavement: { kind: "pavement", color: "#b7b1a6", color2: "#8e897f", roughness: 0.85, coat: 0 },
};
/** How much each floor mirrors the model when glossy floors are on. */
const GROUND_GLOSS: Record<keyof typeof GROUNDS, number> = { wood: 0.12, concrete: 0.2, pavement: 0 };

export const LIGHTING: LightingPreset[] = [
  {
    id: "studio",
    label: "Studio",
    note: "Neutral softboxes on a dark set",
    sky: { zenith: "#8a909c", horizon: "#5a606b", ground: "#25272b", i: 1 },
    panels: [
      { az: -100, el: 42, w: 4, h: 4, i: 8, color: "#fff6ec", soft: 0.35, cast: true },
      { az: -40, el: 86, w: 8, h: 6, i: 4, color: "#ffffff", soft: 0.5, cast: true },
      { az: 22, el: 12, w: 6, h: 3.5, i: 2.2, color: "#e6eeff", soft: 0.6 },
      { az: 128, el: 18, w: 0.9, h: 6.5, i: 5.5, color: "#e3ebff", soft: 0.25 },
      { az: 205, el: 22, w: 0.9, h: 6.5, i: 3.5, color: "#fff2e6", soft: 0.25 },
      { az: -60, el: -35, w: 9, h: 9, i: 0.25, color: "#c9c3bb", soft: 0.8 },
      // lit cyclorama wall: gives polished metal something to reflect
      { az: -70, el: 4, w: 14, h: 2.6, i: 1.3, color: "#dde2ea", soft: 0.7 },
      { az: 110, el: 4, w: 14, h: 2.6, i: 0.7, color: "#dde2ea", soft: 0.7 },
    ],
    key: { az: -100, el: 42, color: "#fff4e8", i: 2.5, size: 7 },
    casters: [{ az: -40, el: 86, color: "#ffffff", i: 0.85, size: 16 }],
    gloss: 0.6,
    envIntensity: 1,
    exposure: 1,
    backdrop: { top: "#1d222c", bottom: "#090b0f", glow: "#2f3850", glowAmt: 0.55 },
    grid: { minor: "#262d3b", major: "#3a4560", alpha: 0.85 },
    shadow: 0.55,
    edge: { color: "#05070a", alpha: 0.5 },
    bloom: 0.1,
    vignette: 0.28,
    floorLight: { color: "#8a94a8", amount: 0.55 },
    lightSet: {
      backdrop: { top: "#f1f3f7", bottom: "#c8cdd7", glow: "#ffffff", glowAmt: 0.45 },
      grid: { minor: "#cdd2dc", major: "#a9b2c2", alpha: 0.8 },
      shadow: 0.42,
      edge: { color: "#141924", alpha: 0.42 },
      bloom: 0.04,
      vignette: 0.1,
      floorLight: { color: "#000000", amount: 0 },
      gloss: 0.4,
    },
  },
  {
    id: "product",
    label: "Product",
    note: "A soft key and narrow strip lights pick out curved edges, brushed metals and glass.",
    sky: { zenith: "#939ca9", horizon: "#444957", ground: "#29282b", i: 0.88 },
    // One broad softbox, a rear kicker and spaced strip lights. The unlit gaps
    // separate the bands reflected by a cylinder or a small machined radius.
    panels: [
      { az: -112, el: 48, w: 8.5, h: 5.2, i: 7.7, color: "#fff5eb", soft: 0.44, roll: -12, cast: true },
      { az: 76, el: 39, w: 10, h: 2.3, i: 9.2, color: "#dceaff", soft: 0.26, cast: true },
      { az: 26, el: 17, w: 3, h: 11, i: 3.4, color: "#edf4ff", soft: 0.36 },
      { az: 42, el: 16, w: 0.65, h: 10.5, i: 6, color: "#ffffff", soft: 0.28 },
      { az: 171, el: 12, w: 2.1, h: 11, i: 5.1, color: "#fff4e5", soft: 0.22 },
      { az: -50, el: 81, w: 11, h: 3, i: 3.7, color: "#f5f8ff", soft: 0.58 },
      { az: -47, el: 2, w: 17, h: 3.5, i: 1.16, color: "#f3f6ff", soft: 0.55 },
      { az: 123, el: 1, w: 14, h: 3.2, i: 1.45, color: "#edf5ff", soft: 0.45 },
      { az: -42, el: -44, w: 14, h: 9, i: 0.56, color: "#fff8ef", soft: 0.8 },
    ],
    key: { az: -112, el: 48, color: "#fff5eb", i: 2.36, size: 13 },
    casters: [{ az: 76, el: 39, color: "#dceaff", i: 1.16, size: 9 }],
    envIntensity: 1, exposure: 1.03, gloss: 0.38,
    backdrop: { top: "#343c49", bottom: "#11141b", glow: "#566071", glowAmt: 0.48 },
    grid: { minor: "#343d49", major: "#516076", alpha: 0.56 },
    shadow: 0.68, contact: { near: 0.89, pool: 0.48 },
    edge: { color: "#07090e", alpha: 0.35 },
    bloom: 0.045, vignette: 0.18,
    floorLight: { color: "#989fad", amount: 0.54 },
    lightSet: {
      backdrop: { top: "#f5f6f9", bottom: "#c2c9d1", glow: "#ffffff", glowAmt: 0.4 },
      grid: { minor: "#c3cbd4", major: "#9ba6b4", alpha: 0.68 },
      shadow: 0.48, edge: { color: "#131723", alpha: 0.36 },
      bloom: 0.025, vignette: 0.09, gloss: 0.27,
      floorLight: { color: "#000000", amount: 0 },
    },
  },
  {
    id: "showroom",
    label: "Showroom",
    note: "Bright white cyclorama for presentation shots",
    sky: { zenith: "#ffffff", horizon: "#e6e9ef", ground: "#a7acb4", i: 1.35 },
    panels: [
      { az: -100, el: 48, w: 4, h: 4, i: 6, color: "#ffffff", soft: 0.4, cast: true },
      { az: -30, el: 88, w: 9, h: 7, i: 3.2, color: "#ffffff", soft: 0.5, cast: true },
      { az: 30, el: 15, w: 6, h: 3.5, i: 2.2, color: "#f4f7ff", soft: 0.6 },
      { az: 135, el: 20, w: 1.1, h: 7, i: 4.5, color: "#ffffff", soft: 0.25 },
      { az: 210, el: 20, w: 1.1, h: 7, i: 4.5, color: "#ffffff", soft: 0.25 },
    ],
    key: { az: -100, el: 48, color: "#ffffff", i: 2.25, size: 10 },
    casters: [{ az: -30, el: 88, color: "#ffffff", i: 0.85, size: 18 }],
    gloss: 0.45,
    envIntensity: 1,
    exposure: 0.92,
    backdrop: { top: "#f4f6f9", bottom: "#cfd4dc", glow: "#ffffff", glowAmt: 0.35 },
    grid: { minor: "#c3c9d3", major: "#a2abba", alpha: 0.75 },
    shadow: 0.38,
    edge: { color: "#1a1e26", alpha: 0.42 },
    bloom: 0.06,
    vignette: 0.12,
    light: true,
  },
  {
    id: "threepoint",
    label: "Three-point",
    note: "Key, fill and rim lights on a grey sweep: the classic product shot",
    sky: { zenith: "#6c7078", horizon: "#4a4d54", ground: "#2a2b2e", i: 0.8 },
    panels: [
      // the key: a big softbox high in front, to the left
      { az: -125, el: 38, w: 4.5, h: 4.5, i: 8.5, color: "#fff5ea", soft: 0.35, cast: true },
      // the fill: a wide dim card low on the right, opening up the key's shadows
      { az: -15, el: 14, w: 8, h: 5, i: 1.7, color: "#eef2ff", soft: 0.6 },
      // the rim: a tall strip high behind, drawing a bright edge round the top and sides
      { az: 110, el: 40, w: 1.2, h: 7, i: 11, color: "#f4f7ff", soft: 0.25 },
      { az: 175, el: 30, w: 1, h: 6, i: 5, color: "#f4f7ff", soft: 0.25 },
      // the sweep behind
      { az: 90, el: 6, w: 16, h: 3, i: 0.6, color: "#d8dbe0", soft: 0.8 },
    ],
    key: { az: -125, el: 38, color: "#fff3e6", i: 2.6, size: 6 },
    gloss: 0.35,
    envIntensity: 1,
    exposure: 1,
    backdrop: { top: "#3a3d44", bottom: "#141518", glow: "#5a5f6a", glowAmt: 0.5 },
    grid: { minor: "#2c2f35", major: "#41454e", alpha: 0.6 },
    shadow: 0.55,
    edge: { color: "#06070a", alpha: 0.5 },
    bloom: 0.1,
    vignette: 0.3,
    floorLight: { color: "#9aa0ab", amount: 0.5 },
    lightSet: {
      backdrop: { top: "#eceef1", bottom: "#c4c8ce", glow: "#ffffff", glowAmt: 0.4 },
      grid: { minor: "#cfd2d8", major: "#aab0ba", alpha: 0.75 },
      shadow: 0.42,
      edge: { color: "#141820", alpha: 0.42 },
      bloom: 0.04,
      vignette: 0.1,
      floorLight: { color: "#000000", amount: 0 },
    },
  },
  {
    id: "inspection",
    label: "Inspection",
    note: "Even light from every side and faint shadows: every face and edge easy to read",
    sky: { zenith: "#f2f4f8", horizon: "#c9ced8", ground: "#8f949c", i: 1.2 },
    panels: [
      { az: -70, el: 62, w: 9, h: 9, i: 2.1, color: "#ffffff", soft: 0.6, cast: true },
      { az: 20, el: 30, w: 8, h: 6, i: 1.5, color: "#ffffff", soft: 0.6 },
      { az: 160, el: 30, w: 8, h: 6, i: 1.5, color: "#ffffff", soft: 0.6 },
      { az: -160, el: 25, w: 8, h: 6, i: 1.3, color: "#ffffff", soft: 0.6 },
    ],
    key: { az: -70, el: 62, color: "#ffffff", i: 1.25, size: 22 },
    gloss: 0,
    envIntensity: 1,
    exposure: 0.92,
    backdrop: { top: "#2b3039", bottom: "#191c22", glow: "#3b4250", glowAmt: 0.3 },
    grid: { minor: "#30353f", major: "#454c59", alpha: 0.8 },
    shadow: 0.25,
    contact: { near: 0.55, pool: 0.25 },
    edge: { color: "#05070a", alpha: 0.62 },
    bloom: 0.02,
    vignette: 0.08,
    lightSet: {
      backdrop: { top: "#f3f4f6", bottom: "#d6d9de", glow: "#ffffff", glowAmt: 0.3 },
      grid: { minor: "#d0d4da", major: "#a9b0bb", alpha: 0.8 },
      shadow: 0.2,
      edge: { color: "#10141b", alpha: 0.55 },
      bloom: 0.02,
      vignette: 0.05,
    },
  },
  {
    id: "lowkey",
    label: "Low key",
    note: "One hard light from the side and a cool rim on black: deep, sharp shadows",
    sky: { zenith: "#1a1c22", horizon: "#111216", ground: "#070708", i: 0.55 },
    panels: [
      { az: -122, el: 26, w: 1.6, h: 1.6, i: 42, color: "#fff1de", soft: 0.3, cast: true },
      // a narrow cold strip behind on the right: an edge of light down the dark side
      { az: 42, el: 22, w: 0.6, h: 7, i: 16, color: "#9fc0ff", soft: 0.2 },
      { az: 120, el: 62, w: 3, h: 1, i: 2.4, color: "#c9d6ff", soft: 0.5 },
    ],
    key: { az: -122, el: 26, color: "#ffeed8", i: 3.2, size: 2 },
    gloss: 0.55,
    envIntensity: 1,
    exposure: 1,
    backdrop: { top: "#0c0d10", bottom: "#020203", glow: "#1b1e26", glowAmt: 0.5 },
    grid: { minor: "#15171c", major: "#22252d", alpha: 0.5 },
    shadow: 0.8,
    contact: { near: 0.95, pool: 0.6 },
    edge: { color: "#000000", alpha: 0.55 },
    bloom: 0.16,
    vignette: 0.45,
    floorLight: { color: "#6d6250", amount: 0.4 },
    // the same hard light on pale paper
    lightSet: {
      backdrop: { top: "#e8e9ec", bottom: "#bfc2c8", glow: "#ffffff", glowAmt: 0.3 },
      grid: { minor: "#cbced4", major: "#a3a8b2", alpha: 0.7 },
      shadow: 0.6,
      edge: { color: "#0c0f14", alpha: 0.5 },
      bloom: 0.06,
      vignette: 0.2,
      floorLight: { color: "#000000", amount: 0 },
      gloss: 0.4,
    },
  },
  {
    id: "neon",
    label: "Neon",
    note: "Magenta and cyan tubes over a black glossy floor",
    sky: { zenith: "#1a1030", horizon: "#120c22", ground: "#050308", i: 0.8 },
    panels: [
      { az: -105, el: 50, w: 3, h: 3, i: 5, color: "#e9e6ff", soft: 0.35, cast: true },
      { az: 150, el: 18, w: 0.5, h: 8, i: 18, color: "#ff3fb4", soft: 0.2 },
      { az: -20, el: 16, w: 0.5, h: 8, i: 15, color: "#2fe6ff", soft: 0.2 },
      { az: 60, el: 70, w: 6, h: 0.4, i: 9, color: "#8a5cff", soft: 0.2 },
      { az: -150, el: 8, w: 9, h: 0.35, i: 7, color: "#ff3fb4", soft: 0.25 },
    ],
    key: { az: -105, el: 50, color: "#e6e2ff", i: 1.4, size: 6 },
    gloss: 0.75,
    envIntensity: 1,
    exposure: 1.05,
    backdrop: { top: "#140b26", bottom: "#030206", glow: "#3b1a66", glowAmt: 0.75 },
    grid: { minor: "#1f1238", major: "#3a2066", alpha: 0.9 },
    shadow: 0.6,
    edge: { color: "#d9c9ff", alpha: 0.18 },
    bloom: 0.35,
    vignette: 0.4,
    floorLight: { color: "#7a3cff", amount: 0.45 },
    // the tubes over a pale lilac set
    lightSet: {
      backdrop: { top: "#f1eefa", bottom: "#d3cbe8", glow: "#ffffff", glowAmt: 0.4 },
      grid: { minor: "#d6cfe9", major: "#b3a6da", alpha: 0.8 },
      shadow: 0.45,
      edge: { color: "#2a1d4f", alpha: 0.4 },
      bloom: 0.12,
      vignette: 0.12,
      floorLight: { color: "#000000", amount: 0 },
      gloss: 0.45,
    },
  },
  {
    id: "blueprint",
    label: "Blueprint",
    note: "Deep blue set with accent rim lights",
    sky: { zenith: "#4a5f8f", horizon: "#26345a", ground: "#0b1020", i: 1 },
    panels: [
      { az: -100, el: 48, w: 3, h: 3, i: 6, color: "#e8eeff", soft: 0.35, cast: true },
      { az: -40, el: 85, w: 6, h: 4, i: 1.6, color: "#c9d6ff", soft: 0.5 },
      { az: 135, el: 16, w: 0.8, h: 7, i: 9, color: "#6d8bff", soft: 0.25 },
      { az: 205, el: 20, w: 0.8, h: 7, i: 6, color: "#4fd1c5", soft: 0.25 },
      { az: 30, el: 10, w: 5, h: 2.5, i: 0.9, color: "#8fa8ff", soft: 0.6 },
    ],
    key: { az: -100, el: 48, color: "#e3eaff", i: 2.05, size: 6 },
    gloss: 0.5,
    envIntensity: 1,
    exposure: 1.02,
    backdrop: { top: "#13203d", bottom: "#05070d", glow: "#22356b", glowAmt: 0.7 },
    grid: { minor: "#1a2a4c", major: "#2d4680", alpha: 0.95 },
    shadow: 0.6,
    edge: { color: "#9fb2ff", alpha: 0.32 },
    bloom: 0.22,
    vignette: 0.32,
    floorLight: { color: "#4a6cc0", amount: 0.5 },
    // a whiteprint: pale blue paper with blue rules
    lightSet: {
      backdrop: { top: "#eaf0fb", bottom: "#bccbe8", glow: "#ffffff", glowAmt: 0.4 },
      grid: { minor: "#b6c6e6", major: "#7f98d0", alpha: 0.9 },
      shadow: 0.45,
      edge: { color: "#1b2a5e", alpha: 0.48 },
      bloom: 0.06,
      vignette: 0.12,
      floorLight: { color: "#000000", amount: 0 },
    },
  },
  {
    id: "workshop",
    label: "Workshop",
    note: "Warm lamp with cool window light",
    sky: { zenith: "#8f7f6e", horizon: "#5c4f43", ground: "#231d18", i: 1 },
    panels: [
      { az: -115, el: 38, w: 2.4, h: 2.4, i: 9, color: "#ffd2a0", soft: 0.35, cast: true },
      { az: 55, el: 24, w: 6, h: 4, i: 2.8, color: "#cfe0ff", soft: 0.3, cast: true },
      { az: -30, el: 85, w: 5, h: 4, i: 1.2, color: "#ffe7cc", soft: 0.5 },
      { az: 150, el: 18, w: 0.9, h: 6, i: 4, color: "#ffc58a", soft: 0.25 },
    ],
    key: { az: -115, el: 38, color: "#ffcf99", i: 2.55, size: 8 },
    casters: [{ az: 55, el: 24, color: "#cfe0ff", i: 0.5, size: 12 }],
    // a sealed concrete floor
    ground: GROUNDS.concrete,
    gloss: 0.2,
    envIntensity: 1,
    exposure: 1.02,
    backdrop: { top: "#26211c", bottom: "#0c0a09", glow: "#45362a", glowAmt: 0.55 },
    grid: { minor: "#2e2822", major: "#4a3e31", alpha: 0.4 },
    shadow: 0.55,
    edge: { color: "#0a0806", alpha: 0.5 },
    bloom: 0.12,
    vignette: 0.32,
    floorLight: { color: "#96806a", amount: 0.55 },
    lightSet: {
      backdrop: { top: "#f5f1ea", bottom: "#d5cbbb", glow: "#fffaf0", glowAmt: 0.4 },
      grid: { minor: "#d9d0c2", major: "#b5a690", alpha: 0.8 },
      shadow: 0.45,
      edge: { color: "#241b12", alpha: 0.44 },
      bloom: 0.05,
      vignette: 0.14,
      floorLight: { color: "#000000", amount: 0 },
    },
  },
  {
    id: "workbench",
    label: "Workbench",
    note: "An oiled beech bench under a warm lamp and a big window",
    sky: { zenith: "#9a8f82", horizon: "#5e5246", ground: "#6b5039", i: 1 },
    panels: [
      // the lamp over the bench
      { az: -130, el: 58, w: 1.8, h: 1.8, i: 16, color: "#ffd9ab", soft: 0.3, disc: true, cast: true },
      // a big window across the bench
      { az: 35, el: 28, w: 7, h: 5, i: 3, color: "#dfe9ff", soft: 0.35, cast: true },
      { az: -20, el: 85, w: 6, h: 3, i: 1.6, color: "#fff1e0", soft: 0.5 },
      // the wall behind the bench
      { az: 150, el: 12, w: 10, h: 2.5, i: 0.9, color: "#e9dccb", soft: 0.7 },
    ],
    key: { az: -130, el: 58, color: "#ffd6a3", i: 2.4, size: 5 },
    casters: [{ az: 35, el: 28, color: "#dfe9ff", i: 0.65, size: 14 }],
    ground: GROUNDS.wood,
    gloss: 0.12,
    envIntensity: 1,
    exposure: 1,
    backdrop: { top: "#2b241e", bottom: "#100d0a", glow: "#4a3a2c", glowAmt: 0.5 },
    grid: { minor: "#3a3027", major: "#5a4a3a", alpha: 0.2 },
    shadow: 0.55,
    edge: { color: "#0a0806", alpha: 0.5 },
    bloom: 0.1,
    vignette: 0.3,
    lightSet: {
      backdrop: { top: "#f4efe7", bottom: "#d8ccba", glow: "#fffaf0", glowAmt: 0.4 },
      grid: { minor: "#d9d0c2", major: "#b5a690", alpha: 0.6 },
      shadow: 0.45,
      edge: { color: "#241b12", alpha: 0.44 },
      bloom: 0.05,
      vignette: 0.14,
    },
  },
  {
    id: "daylight",
    label: "Outdoor",
    note: "Clear sky and sun on a concrete pad, crisp shadows",
    sun: true,
    sky: { zenith: "#5884cc", horizon: "#cddcee", ground: "#7d776c", i: 1.5 },
    panels: [{ az: -120, el: 55, w: 0.9, h: 0.9, i: 160, color: "#fff3df", soft: 0.4, disc: true, cast: true }],
    key: { az: -120, el: 55, color: "#fff1dc", i: 3.3, size: 1.2 },
    ground: GROUNDS.pavement,
    envIntensity: 0.85,
    exposure: 0.9,
    backdrop: { top: "#7fa6db", bottom: "#e2e9f1", glow: "#ffffff", glowAmt: 0.25 },
    grid: { minor: "#b4c1d1", major: "#8e9fb6", alpha: 0.4 },
    shadow: 0.5,
    edge: { color: "#0f131b", alpha: 0.45 },
    bloom: 0.08,
    vignette: 0.15,
    light: true,
  },
  {
    id: "golden",
    label: "Golden hour",
    note: "A low warm sun, long shadows and a glowing sky",
    sun: true,
    golden: true,
    // a softer blue overhead: the shadows go cool against the warm light
    sky: { zenith: "#5d74a2", horizon: "#f4b27c", ground: "#7d654d", i: 1.2 },
    panels: [{ az: -140, el: 12, w: 1.1, h: 1.1, i: 90, color: "#ffb36b", soft: 0.45, disc: true, cast: true }],
    key: { az: -140, el: 12, color: "#ffb36b", i: 4, size: 1.4 },
    // a sandstone pad, warm in the low sun
    ground: { ...GROUNDS.pavement, color: "#d2b793", color2: "#a08866" },
    envIntensity: 0.9,
    exposure: 1.5,
    backdrop: { top: "#5f78a8", bottom: "#f2bb8a", glow: "#ffd2a0", glowAmt: 0.45 },
    grid: { minor: "#b39679", major: "#8f765e", alpha: 0.3 },
    shadow: 0.55,
    edge: { color: "#1a120a", alpha: 0.42 },
    bloom: 0.2,
    vignette: 0.2,
    // the sunlit pad under the view's own text is light
    light: true,
  },
  {
    id: "overcast",
    label: "Overcast",
    note: "A bright cloudy sky: soft shadows and no glare",
    sun: true,
    haze: 0.8,
    sky: { zenith: "#c9ced6", horizon: "#e3e6ea", ground: "#6f706e", i: 1.45 },
    panels: [{ az: -120, el: 50, w: 7, h: 7, i: 3.2, color: "#f4f6fa", soft: 0.9, disc: true, cast: true }],
    key: { az: -120, el: 50, color: "#eef1f6", i: 1.1, size: 18 },
    // a damp pad
    ground: { kind: "pavement", color: "#a7a49d", color2: "#7f7d77", roughness: 0.7, coat: 0.15 },
    envIntensity: 1,
    exposure: 0.95,
    backdrop: { top: "#b9c0ca", bottom: "#e4e7eb", glow: "#ffffff", glowAmt: 0.2 },
    grid: { minor: "#b9c0c9", major: "#97a1ad", alpha: 0.35 },
    shadow: 0.35,
    contact: { near: 0.8, pool: 0.45 },
    edge: { color: "#11151b", alpha: 0.42 },
    bloom: 0.04,
    vignette: 0.12,
    light: true,
  },
];

/** A lighting preset as shown in a theme: in the light theme a dark set swaps to its pale backdrop. */
export function lightingPreset(id: string, theme: "dark" | "light" = "dark"): LightingPreset {
  const p = LIGHTING.find((l) => l.id === id) ?? LIGHTING[0];
  return theme === "light" && p.lightSet ? { ...p, ...p.lightSet, light: true } : p;
}

/** Whether the view's own text and marks, low on the view (the status line, the view cube), stand on a light backdrop. */
const lightBehindText = (b: { top: string; bottom: string }) => luminance(mixHex(b.top, b.bottom, 0.75)) > 0.4;

/** About how much light falls on a level floor: the key's and the other shadow lights' from where they stand, and the sky's. */
function lightOnFloor(p: LightingPreset): number {
  const on = (i: number, el: number, color: string) => (i * Math.max(0, Math.sin(THREE.MathUtils.degToRad(el))) * luminance(color)) / Math.PI;
  const sky = p.sky.i * (p.envIntensity || 1) * luminance(mixHex(p.sky.zenith, p.sky.horizon, 0.35));
  return on(p.key.i, p.key.el, p.key.color) + (p.casters ?? []).reduce((s, c) => s + on(c.i, c.el, c.color), 0) + sky;
}

/** How light a floor shows under the view's own text once lit and exposed (about 0.28 and up takes dark text). */
const floorShows = (p: LightingPreset) => (p.ground ? luminance(p.ground.color) * lightOnFloor(p) * p.exposure : 0);

/** The key light and at most this many more lights cast shadows (the floor's shadow catcher weighs four). */
export const MAX_CASTERS = 3;
/** How far the set's softboxes stand from the model in its baked scene (panelMesh). */
const PANEL_DIST = 12;
/** The lowest a sun stands for its shadows: below it they would run off the floor (its light still dims and reddens). */
const SUN_LOWEST = 6;

/**
 * A set with the person's look on it (app/lighting.ts): how bright, the key light's height, strength, colour and
 * softness, the light from all round, how dark the shadows are, the background and floor, glow and corners, lights of
 * their own, and in a set with a sun, the sun where it is at a time of day. `p` itself when the look changes nothing.
 * What changes the set's baked light (its softboxes, sky and sun) gives it a new id, the same for the same look, so
 * each look is baked once; brightness, shadows, background and the rest keep the set's own.
 */
export function lookPreset(p: LightingPreset, look: LookPrefs): LightingPreset {
  const sunOn = !!p.sun && look.sun.on;
  const l: LookPrefs = sunOn ? look : { ...look, sun: LOOK_DEFAULTS.sun };
  if (isPlainLook(l)) return p;
  const q: LightingPreset = {
    ...p,
    sky: { ...p.sky },
    panels: p.panels.map((pn) => ({ ...pn })),
    key: { ...p.key },
    casters: (p.casters ?? []).map((c) => ({ ...c })),
    backdrop: { ...p.backdrop },
    grid: { ...p.grid },
  };
  // the key light's own softbox, which reflections show
  const box = q.panels.find((pn) => pn.cast && pn.az === p.key.az && pn.el === p.key.el) ?? q.panels.find((pn) => pn.cast && pn.az === p.key.az);

  // the sun where it is, and the sky's colours with it
  let sunExposure = 1;
  if (sunOn) {
    const { bearing, height } = sunPosition(l.sun.time, l.sun.day, l.sun.latitude);
    const sun = sunLight(height);
    const haze = p.haze ?? 0;
    const az = bearingToAz(bearing);
    const el = Math.max(SUN_LOWEST, height);
    const color = mixHex(sun.color, p.key.color, haze);
    q.key = { ...q.key, az, el, color, i: p.key.i * sun.strength };
    // once it has set its disc is gone from the sky
    if (box) Object.assign(box, { az, el, color, i: height > 0 ? box.i * sun.strength : 0 });
    // the sky dims with the sun: low down, it gives about as much light on the floor as the sun itself
    q.sky = { ...q.sky, zenith: mixHex(sun.zenith, p.sky.zenith, haze), horizon: mixHex(sun.horizon, p.sky.horizon, haze), i: p.sky.i * (0.25 + 0.75 * Math.min(1, sun.strength)) };
    q.backdrop = { top: mixHex(q.sky.zenith, "#ffffff", 0.2), bottom: mixHex(q.sky.horizon, "#ffffff", 0.12), glow: q.sky.horizon, glowAmt: p.backdrop.glowAmt };
    // and the view's exposure follows the light on the floor part of the way, as a camera's would: up to a stop more
    // for a sun lower than the set's own, a little less for a higher one (golden hour's noon is exposed like a clear day's)
    sunExposure = Math.min(2, Math.max(0.6, Math.sqrt(lightOnFloor(p) / Math.max(1e-6, lightOnFloor(q)))));
    if (!p.ground) q.light = lightBehindText(q.backdrop);
  }

  // the light from all round: the sky and the set's other softboxes, and the shadows they cast
  if (l.fill !== 1) {
    q.sky.i *= l.fill;
    for (const pn of q.panels) if (pn !== box) pn.i *= l.fill;
    for (const c of q.casters!) c.i *= l.fill;
  }

  // the key light, and its softbox with it
  if (l.keyHeight !== null && !sunOn) {
    q.key.el = l.keyHeight;
    if (box) box.el = l.keyHeight;
  }
  if (l.keyKelvin) {
    q.key.color = kelvinColor(l.keyKelvin);
    if (box) box.color = q.key.color;
  }
  if (l.keyStrength !== 1) {
    q.key.i *= l.keyStrength;
    if (box) box.i *= l.keyStrength;
  }
  if (l.keySoftness !== 1) {
    q.key.size *= l.keySoftness;
    if (box) {
      // a bigger box gives as much light over more of the sky, so less from each part of it (up to about 50° across)
      const k = Math.min(l.keySoftness, (PANEL_DIST * 0.9) / Math.max(box.w, box.h));
      box.w *= k;
      box.h *= k;
      box.i /= k * k;
    }
  }

  // lights of the person's own: a softbox each, and shadows for as many as there are shadow lights to spare
  let spare = MAX_CASTERS - q.casters!.length;
  for (const o of l.lights) {
    const az = aroundToAz(o.around);
    const across = 2 * PANEL_DIST * Math.tan(THREE.MathUtils.degToRad(Math.min(o.size, 120) / 2));
    // as bright as a light of that strength would be, spread over the box (its soft edge and falloff take about 40%)
    const i = o.strength * p.key.i;
    const radiance = i / ((0.6 * across * across) / (PANEL_DIST * PANEL_DIST)) / (q.envIntensity || 1);
    const color = kelvinColor(o.kelvin);
    // one from under the floor or skimming it would cast its shadow up through the floor
    const cast = o.shadows && spare > 0 && o.up >= 5;
    q.panels.push({ az, el: o.up, w: across, h: across, i: radiance, color, soft: 0.45, disc: o.size < 8, cast });
    if (cast) {
      q.casters!.push({ az, el: o.up, color, i, size: Math.max(0.5, o.size / 2) });
      spare--;
    }
  }

  // how dark the shadows are: lighter through the lights' own shadows, darker on the floor
  if (l.shadows !== 1) {
    q.shadowStrength = Math.min(1, l.shadows);
    q.shadow = Math.min(0.95, p.shadow * Math.max(1, l.shadows));
    const c = p.contact ?? { near: 0.85, pool: 0.5 };
    q.contact = { near: Math.min(1, c.near * l.shadows), pool: Math.min(1, c.pool * l.shadows) };
  }
  q.exposure = p.exposure * 2 ** l.exposure * sunExposure;
  q.bloom = p.bloom * l.bloom;
  q.vignette = p.vignette * l.vignette;

  // a background of the person's own, the grid drawn to suit it
  if (l.background.kind !== "set") {
    const top = l.background.top;
    const bottom = l.background.kind === "plain" ? top : l.background.bottom;
    const mid = mixHex(top, bottom, 0.5);
    q.backdrop = { top, bottom, glow: mid, glowAmt: 0 };
    const light = lightBehindText(q.backdrop);
    q.light = light;
    const ink = light ? "#000000" : "#ffffff";
    q.grid = { minor: mixHex(mid, ink, 0.1), major: mixHex(mid, ink, 0.22), alpha: p.grid.alpha };
    if (light) q.floorLight = { color: "#000000", amount: 0 };
  }

  // another floor, or none: the backdrop's floor then catches the shadows
  if (l.ground === "none") q.ground = undefined;
  else if (l.ground !== "set") {
    q.ground = GROUNDS[l.ground];
    q.gloss = GROUND_GLOSS[l.ground];
    // a grid a shade darker than the floor as lit (the grid itself is drawn unlit)
    const lit = Math.min(1, lightOnFloor(q));
    q.grid = { minor: mixHex(q.ground.color, "#000000", 1 - 0.78 * lit), major: mixHex(q.ground.color, "#000000", 1 - 0.62 * lit), alpha: 0.35 };
    // the light the floor throws back up
    q.sky.ground = mixHex(q.ground.color, "#000000", 0.45);
  }

  // the floor under the view's own text (the status line, the view cube): light or dark with the light on it now
  if (l.background.kind === "set") {
    if (q.ground) {
      const now = floorShows(q);
      const was = floorShows(p);
      if (!p.ground || now < was * 0.6 || now > was * 1.6) q.light = now > 0.28;
      // the grid is drawn as it is and the floor as it is lit: a dimmer floor takes a fainter grid
      const dim = lightOnFloor(q) / lightOnFloor(p);
      if (dim < 1) q.grid = { ...q.grid, alpha: q.grid.alpha * Math.max(0.05, dim) };
    } else if (p.ground) q.light = lightBehindText(q.backdrop);
  }

  // Real grounds have their own roughness. The adjustable mirror only belongs
  // to the shadow catcher, in both interactive and traced pictures.
  if (!q.ground && l.reflection != null) q.gloss = l.reflection;
  const baked = JSON.stringify([q.sky, q.panels]);
  if (baked !== JSON.stringify([p.sky, p.panels])) q.id = `${p.id}~${lookHash(baked)}`;
  return q;
}

export const dirFrom = (azDeg: number, elDeg: number) => {
  const az = THREE.MathUtils.degToRad(azDeg);
  const el = THREE.MathUtils.degToRad(elDeg);
  return new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
};

const lin = (hex: string, k = 1) => new THREE.Color(hex).multiplyScalar(k);

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * The light a softbox gives a surface in the middle of the set that faces it, as a lamp's strength is given (its
 * irradiance, by its own colour): the box as panelMesh draws it, soft edges, falloff and all, at the set's distance.
 */
function boxLight(pn: Panel): number {
  const n = 24;
  const soft = pn.soft ?? 0.3;
  const d2 = PANEL_DIST * PANEL_DIST;
  let e = 0;
  // a quarter of the box: the other three are the same
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const qx = (i + 0.5) / n;
      const qy = (j + 0.5) / n;
      const m = pn.disc ? 1 - smooth(1 - soft, 1, Math.hypot(qx, qy)) : (1 - smooth(1 - soft, 1, qx)) * (1 - smooth(1 - soft, 1, qy));
      const x = (qx * pn.w) / 2;
      const y = (qy * pn.h) / 2;
      const r2 = d2 + x * x + y * y;
      e += (m * (1 - 0.3 * (qx * qx + qy * qy)) * d2) / (r2 * r2);
    }
  return (pn.i * e * pn.w * pn.h) / (n * n);
}

/**
 * How strong each shadow-casting lamp (the key, then each of `casters`) is past the light its own softbox in the set
 * gives the model, as lamp strengths are given. The path tracer sees the set as it is, softboxes and all, so it adds
 * only that much as lamps: the model gets as much light from each as in the interactive view, which lights it with the
 * lamps and leaves their softboxes out of its fill light (fill()). A lamp without a softbox is all lamp.
 */
export function lampsPastBoxes(p: LightingPreset): { key: number; casters: number[] } {
  const rest = (i: number, color: string, pn: Panel | undefined) => {
    const own = luminance(color);
    if (!pn || !(own > 0)) return i;
    return Math.max(0, i - (boxLight(pn) * luminance(pn.color) * (p.envIntensity || 1)) / own);
  };
  const boxes = lampBoxes(p);
  return { key: rest(p.key.i, p.key.color, boxes[0]), casters: (p.casters ?? []).map((c, k) => rest(c.i, c.color, boxes[k + 1])) };
}

/** Each shadow-casting lamp's softbox in the set, the key's first (as lookPreset finds it), then each caster's. */
function lampBoxes(p: LightingPreset): (Panel | undefined)[] {
  const box = (az: number, el: number) => p.panels.find((pn) => pn.cast && pn.az === az && pn.el === el);
  return [box(p.key.az, p.key.el) ?? p.panels.find((pn) => pn.cast && pn.az === p.key.az), ...(p.casters ?? []).map((c) => box(c.az, c.el))];
}

/**
 * Where a shadow-casting lamp's light comes from in the path traced picture: `own` of it (0 to 1) from the lamp itself,
 * a disc of its size, and the rest from `box`, its softbox in the set (null: it has none, it is all lamp). The view
 * stands the lamp on one or the other for each sample of a still picture, as often as each gives light, so that the
 * shadows it averages are as soft as the traced ones; and it takes the lamp's own highlight only where it stands for
 * the lamp itself, the softbox being in the parts' reflections already.
 */
export interface LampShape {
  own: number;
  box: Panel | null;
}

/** The key's LampShape, then each caster's. */
export function lampShapes(p: LightingPreset): LampShape[] {
  const past = lampsPastBoxes(p);
  const boxes = lampBoxes(p);
  return [p.key.i, ...(p.casters ?? []).map((c) => c.i)].map((i, k) => {
    const own = i > 0 ? Math.min(1, Math.max(0, (k === 0 ? past.key : past.casters[k - 1]) / i)) : 1;
    return { own, box: own < 1 ? (boxes[k] ?? null) : null };
  });
}

/** A panel's middle as panelMesh stands it in the set, and its own axes as Object3D.lookAt turns it toward the middle (z toward the middle), then rolled. */
function panelFrame(pn: Panel): { c: THREE.Vector3; x: THREE.Vector3; y: THREE.Vector3; z: THREE.Vector3 } {
  const c = dirFrom(pn.az, pn.el).multiplyScalar(PANEL_DIST);
  const z = c.clone().negate().normalize();
  const up = Math.abs(pn.el) > 89 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
  let x = new THREE.Vector3().crossVectors(up, z).normalize();
  let y = new THREE.Vector3().crossVectors(z, x);
  if (pn.roll) {
    const r = THREE.MathUtils.degToRad(pn.roll);
    const x2 = x.clone().multiplyScalar(Math.cos(r)).addScaledVector(y, Math.sin(r));
    y = y.clone().multiplyScalar(Math.cos(r)).addScaledVector(x, -Math.sin(r));
    x = x2;
  }
  return { c, x, y, z };
}

/**
 * Picks from 0..1 to 0..1 by a profile: `pick(u)` is where the share u of the area under `f` over 0..1 is reached.
 * Made once for each profile from a table.
 */
function inverseCdf(f: (t: number) => number, n = 256): (u: number) => number {
  const cdf = new Float64Array(n + 1);
  for (let k = 1; k <= n; k++) cdf[k] = cdf[k - 1] + (f((k - 1) / n) + f(k / n)) / 2;
  const total = cdf[n] || 1;
  return (u) => {
    const want = Math.min(1, Math.max(0, u)) * total;
    let lo = 0;
    let hi = n;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < want) lo = mid;
      else hi = mid;
    }
    const span = cdf[hi] - cdf[lo];
    return (lo + (span > 0 ? (want - cdf[lo]) / span : 0)) / n;
  };
}

const PANEL_PICKS = new Map<string, (u: number) => number>();

/**
 * The direction from the middle of the set to a point of softbox `pn` (into `out`), drawn from `u`, `v` (each 0..1) as
 * the panel gives its light: more often where panelMesh draws it brighter (its soft edges and its falloff from the
 * middle; the falloff taken across and along apart, which it nearly is). Points from even `u`, `v` come out as even
 * over its light.
 */
export function panelDirection(pn: Panel, u: number, v: number, out = new THREE.Vector3()): THREE.Vector3 {
  const soft = pn.soft ?? 0.3;
  const key = `${pn.disc ? "d" : "r"}${soft}`;
  let pick = PANEL_PICKS.get(key);
  if (!pick) {
    // across the middle out to the edge (a disc: out from the middle, by the ring's length)
    const edge = (t: number) => (1 - smooth(1 - soft, 1, t)) * (1 - 0.3 * t * t);
    pick = inverseCdf(pn.disc ? (t) => edge(t) * t : edge);
    PANEL_PICKS.set(key, pick);
  }
  let qx: number;
  let qy: number;
  if (pn.disc) {
    const r = pick(u);
    const a = 2 * Math.PI * v;
    qx = r * Math.cos(a);
    qy = r * Math.sin(a);
  } else {
    // each way out from the middle as often
    qx = Math.sign(u - 0.5) * pick(Math.abs(2 * u - 1));
    qy = Math.sign(v - 0.5) * pick(Math.abs(2 * v - 1));
  }
  const f = panelFrame(pn);
  return out.copy(f.c).addScaledVector(f.x, (qx * pn.w) / 2).addScaledVector(f.y, (qy * pn.h) / 2).normalize();
}

/**
 * A softbox as panelMesh draws it, seen from the middle of the set: how bright it is (luminance) along a direction.
 */
function panelLight(pn: Panel): (d: THREE.Vector3) => number {
  const at = panelProfile(pn);
  const col = lin(pn.color, pn.i);
  const L = 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b;
  return (d) => L * at(d);
}

/** Normalised radiance of one softbox at a direction, shared by the sky and the lighting tiles. */
export function panelProfile(pn: Panel): (d: THREE.Vector3) => number {
  const { c, x, y, z } = panelFrame(pn);
  const soft = pn.soft ?? 0.3;
  const hw = pn.w / 2;
  const hh = pn.h / 2;
  const p = new THREE.Vector3();
  return (d) => {
    const dz = d.dot(z);
    if (dz >= 0) return 0;
    p.copy(d).multiplyScalar(-PANEL_DIST / dz).sub(c);
    const qx = Math.abs(p.dot(x)) / hw;
    const qy = Math.abs(p.dot(y)) / hh;
    let m: number;
    if (pn.disc) {
      const q = Math.hypot(qx, qy);
      if (q > 1) return 0;
      m = 1 - smooth(1 - soft, 1, q);
    } else {
      if (qx > 1 || qy > 1) return 0;
      m = (1 - smooth(1 - soft, 1, qx)) * (1 - smooth(1 - soft, 1, qy));
    }
    return m * (1 - 0.3 * (qx * qx + qy * qy));
  };
}

/** The set's diffuse light map (setIrradianceMap): IRR_W facings round the azimuth by IRR_H from straight up to straight down. */
export const IRR_W = 32;
export const IRR_H = 17;

/**
 * The diffuse light (irradiance) the set gives a surface, for facings on a grid in the set's own frame: column i faces
 * azimuth 2πi / IRR_W, row j is πj / IRR_H−1 down from straight up (the first and last rows are the poles), RGBA by
 * row, for the view to look up between them (partShader kSetIrradiance, irradianceAt). The sky and the softboxes as
 * studioScene draws them, `fill`: without those standing in for the shadow-casting lamps (as fill() has it), each
 * summed through the cosine, as the path tracer sums them. (The fill map's roughest level, a Gaussian blur, counts the
 * light from straight out too much against that from the side: a face toward the zenith came out 3% dark in the
 * Studio set, and faces were out by up to a third in Neon.)
 */
export function setIrradianceMap(p: LightingPreset, fill: boolean): Float32Array {
  const out = new Float32Array(IRR_W * IRR_H * 4);
  const n = IRR_W * IRR_H;
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  const nz = new Float64Array(n);
  const sum = new Float64Array(n * 3);
  for (let j = 0; j < IRR_H; j++) {
    const th = (Math.PI * j) / (IRR_H - 1);
    for (let i = 0; i < IRR_W; i++) {
      const ph = (2 * Math.PI * i) / IRR_W;
      const k = j * IRR_W + i;
      nx[k] = Math.sin(th) * Math.cos(ph);
      ny[k] = Math.sin(th) * Math.sin(ph);
      nz[k] = Math.cos(th);
    }
  }
  // the sky (skyMaterial) by height alone: round a band at height z the cosine with a facing is a + b cos(azimuth), and
  // its positive part sums round the band in closed form
  const zen = lin(p.sky.zenith, p.sky.i);
  const hor = lin(p.sky.horizon, p.sky.i);
  const gnd = lin(p.sky.ground, p.sky.i);
  const bands = 1024;
  for (let j = 0; j < IRR_H; j++) {
    const th = (Math.PI * j) / (IRR_H - 1);
    const fz = Math.cos(th);
    const fr = Math.sin(th);
    let r = 0;
    let g = 0;
    let b = 0;
    for (let s = 0; s < bands; s++) {
      const z = 1 - (2 * (s + 0.5)) / bands;
      const a = fz * z;
      const c = fr * Math.sqrt(Math.max(0, 1 - z * z));
      const round = a >= c ? 2 * Math.PI * a : a <= -c ? 0 : 2 * (a * Math.acos(-a / c) + Math.sqrt(c * c - a * a));
      if (round <= 0) continue;
      const to = z > 0 ? zen : gnd;
      const t = z > 0 ? Math.pow(z, 0.55) : Math.pow(-z, 0.35);
      const w = round * (2 / bands);
      r += (hor.r + (to.r - hor.r) * t) * w;
      g += (hor.g + (to.g - hor.g) * t) * w;
      b += (hor.b + (to.b - hor.b) * t) * w;
    }
    for (let i = 0; i < IRR_W; i++) {
      const k = (j * IRR_W + i) * 3;
      sum[k] = r;
      sum[k + 1] = g;
      sum[k + 2] = b;
    }
  }
  // each softbox (panelMesh, added over the sky) over its own face: a patch dA at P is dA * PANEL_DIST / |P|^3 of the
  // sky seen from the middle, its light on each facing through the cosine
  const m = 24;
  for (const pn of p.panels) {
    if (fill && pn.cast) continue;
    const { c, x, y } = panelFrame(pn);
    const col = lin(pn.color, pn.i);
    const soft = pn.soft ?? 0.3;
    const dA = (pn.w * pn.h) / (m * m);
    for (let i = 0; i < m; i++) {
      const qs = -1 + (2 * (i + 0.5)) / m;
      for (let j = 0; j < m; j++) {
        const qt = -1 + (2 * (j + 0.5)) / m;
        const ax = Math.abs(qs);
        const ay = Math.abs(qt);
        let shape: number;
        if (pn.disc) {
          const q = Math.hypot(ax, ay);
          if (q > 1) continue;
          shape = 1 - smooth(1 - soft, 1, q);
        } else shape = (1 - smooth(1 - soft, 1, ax)) * (1 - smooth(1 - soft, 1, ay));
        const k = shape * (1 - 0.3 * (ax * ax + ay * ay));
        if (!(k > 0)) continue;
        const px = c.x + (x.x * qs * pn.w) / 2 + (y.x * qt * pn.h) / 2;
        const py = c.y + (x.y * qs * pn.w) / 2 + (y.y * qt * pn.h) / 2;
        const pz = c.z + (x.z * qs * pn.w) / 2 + (y.z * qt * pn.h) / 2;
        const len = Math.hypot(px, py, pz);
        const w = (k * dA * PANEL_DIST) / (len * len * len);
        const dx = px / len;
        const dy = py / len;
        const dz = pz / len;
        const r = col.r * w;
        const g = col.g * w;
        const b = col.b * w;
        for (let f = 0; f < n; f++) {
          const cos = nx[f] * dx + ny[f] * dy + nz[f] * dz;
          if (cos <= 0) continue;
          sum[3 * f] += r * cos;
          sum[3 * f + 1] += g * cos;
          sum[3 * f + 2] += b * cos;
        }
      }
    }
  }
  for (let f = 0; f < n; f++) {
    out[4 * f] = sum[3 * f];
    out[4 * f + 1] = sum[3 * f + 1];
    out[4 * f + 2] = sum[3 * f + 2];
    out[4 * f + 3] = 1;
  }
  return out;
}

/**
 * The diffuse light the set gives a surface facing unit direction `d` (the set's own frame) from its setIrradianceMap,
 * between the facings on its grid as the graphics card looks it up (kSetIrradiance: bilinear, round the azimuth).
 */
export function irradianceAt(map: ArrayLike<number>, d: THREE.Vector3): THREE.Color {
  const az = Math.abs(d.x) + Math.abs(d.y) > 1e-9 ? Math.atan2(d.y, d.x) : 0;
  const u = ((((az / (2 * Math.PI)) * IRR_W) % IRR_W) + IRR_W) % IRR_W;
  const v = Math.min(IRR_H - 1, Math.max(0, (Math.acos(Math.min(1, Math.max(-1, d.z))) / Math.PI) * (IRR_H - 1)));
  const i0 = Math.floor(u);
  const j0 = Math.min(IRR_H - 2, Math.floor(v));
  const fu = u - i0;
  const fv = v - j0;
  const at = (i: number, j: number, ch: number) => map[(j * IRR_W + (i % IRR_W)) * 4 + ch];
  const c = new THREE.Color();
  const ch = (k: number) => (at(i0, j0, k) * (1 - fu) + at(i0 + 1, j0, k) * fu) * (1 - fv) + (at(i0, j0 + 1, k) * (1 - fu) + at(i0 + 1, j0 + 1, k) * fu) * fv;
  return c.setRGB(ch(0), ch(1), ch(2), THREE.LinearSRGBColorSpace);
}

/**
 * How the set's light falls on a level surface from each direction above it, for the parts and the floor to lose what
 * tall parts nearby keep off them (skyMap.ts): for `nAz` sectors of the set's azimuth (sector a from a / nAz of a turn)
 * and `nEl` elevations (row j at j / (nEl - 1) of the way from the horizon to straight up), the share of all the light
 * on the surface (cosine weighted, by luminance) that comes from that sector above that elevation, per radian of
 * azimuth. The sky and the softboxes as studioScene draws them; `fill`: without the softboxes that stand in for the
 * shadow-casting lamps, as the view's fill light has it (fill()).
 */
export function skyLight(p: LightingPreset, fill: boolean, nAz = 64, nEl = 32): Float32Array {
  const panels = p.panels.filter((pn) => !(fill && pn.cast)).map(panelLight);
  const zen = lin(p.sky.zenith, p.sky.i);
  const hor = lin(p.sky.horizon, p.sky.i);
  const zenL = 0.2126 * zen.r + 0.7152 * zen.g + 0.0722 * zen.b;
  const horL = 0.2126 * hor.r + 0.7152 * hor.g + 0.0722 * hor.b;
  const perSector = 4;
  const stepsAz = nAz * perSector;
  const stepsEl = 180;
  const band = new Float64Array(nAz * stepsEl);
  const d = new THREE.Vector3();
  let total = 0;
  for (let a = 0; a < stepsAz; a++) {
    const az = ((a + 0.5) / stepsAz) * Math.PI * 2;
    const sector = Math.floor(a / perSector);
    for (let e = 0; e < stepsEl; e++) {
      const el = ((e + 0.5) / stepsEl) * (Math.PI / 2);
      d.set(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
      // skyMaterial's sky above the horizon
      let L = horL + (zenL - horL) * Math.pow(d.z, 0.55);
      for (const f of panels) L += f(d);
      const w = L * Math.sin(el) * Math.cos(el);
      band[sector * stepsEl + e] += w;
      total += w;
    }
  }
  const out = new Float32Array(nAz * nEl);
  if (!(total > 0)) return out;
  const sectorRad = (Math.PI * 2) / nAz;
  const above = new Float64Array(stepsEl + 1);
  for (let s = 0; s < nAz; s++) {
    above[stepsEl] = 0;
    for (let e = stepsEl - 1; e >= 0; e--) above[e] = above[e + 1] + band[s * stepsEl + e];
    for (let j = 0; j < nEl; j++) {
      const at = (j / (nEl - 1)) * stepsEl;
      const i0 = Math.min(stepsEl - 1, Math.floor(at));
      const t = Math.min(1, at - i0);
      out[j * nAz + s] = (above[i0] * (1 - t) + above[i0 + 1] * t) / total / sectorRad;
    }
  }
  return out;
}

function skyMaterial(p: LightingPreset) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: lin(p.sky.zenith, p.sky.i) },
      uHorizon: { value: lin(p.sky.horizon, p.sky.i) },
      uGround: { value: lin(p.sky.ground, p.sky.i) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vDir;
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      void main() {
        float z = normalize(vDir).z;
        vec3 c = z > 0.0 ? mix(uHorizon, uZenith, pow(z, 0.55)) : mix(uHorizon, uGround, pow(-z, 0.35));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
}

function panelMesh(pn: Panel): THREE.Mesh {
  const mat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uColor: { value: lin(pn.color, pn.i) }, uSoft: { value: pn.soft ?? 0.3 }, uDisc: { value: pn.disc ? 1 : 0 } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform vec3 uColor;
      uniform float uSoft;
      uniform float uDisc;
      void main() {
        vec2 q = abs(vUv - 0.5) * 2.0;
        float m = uDisc > 0.5
          ? 1.0 - smoothstep(1.0 - uSoft, 1.0, length(q))
          : (1.0 - smoothstep(1.0 - uSoft, 1.0, q.x)) * (1.0 - smoothstep(1.0 - uSoft, 1.0, q.y));
        float hot = 1.0 - 0.3 * dot(q, q);
        gl_FragColor = vec4(uColor * m * hot, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(pn.w, pn.h), mat);
  const dist = 12;
  mesh.position.copy(dirFrom(pn.az, pn.el).multiplyScalar(dist));
  mesh.up.set(0, 0, 1);
  if (Math.abs(pn.el) > 89) mesh.up.set(1, 0, 0);
  mesh.lookAt(0, 0, 0);
  if (pn.roll) mesh.rotateZ(THREE.MathUtils.degToRad(pn.roll));
  return mesh;
}

/** The set as an HDR scene. `fill`: without the panels that light the model through shadow-casting lights. */
function studioScene(p: LightingPreset, fill = false) {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(40, 64, 32), skyMaterial(p)));
  for (const pn of p.panels) if (!(fill && pn.cast)) scene.add(panelMesh(pn));
  return scene;
}

function disposeScene(scene: THREE.Scene) {
  scene.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  });
}

/** A set with the person's look on it (lookPreset), as against one of the sets themselves. */
const isLook = (key: string) => key.includes("~");
/** Looks whose baked maps are kept, the newest: going back and forth between a few stays quick, and a slider dragged through a hundred keeps three. */
const LOOKS_KEPT = 3;

/** Bakes and caches the environment map for each preset. */
export class StudioEnvironments {
  private cache = new Map<string, THREE.WebGLRenderTarget>();
  private cubes = new Map<string, THREE.WebGLCubeRenderTarget>();
  /** one baker for every map: the shader it blurs with is built by the graphics card once */
  private pmrem: THREE.PMREMGenerator | null = null;
  constructor(private renderer: THREE.WebGLRenderer) {}

  /** Whether the maps of `p` are baked: get() and fill() draw nothing. */
  has(p: LightingPreset): boolean {
    return this.cache.has(p.id) && (!p.panels.some((pn) => pn.cast) || this.cache.has(`${p.id}:fill`));
  }

  /**
   * Goes through baking the maps of `p` and keeps none of it: for the graphics card to be handed the shaders a bake
   * is drawn with, by a renderer that draws nothing meanwhile (see ShaderGate.rehearse). The set's materials are
   * left as they are, so that the card keeps what it built for them: the bake itself, and every set after, use the
   * same shaders.
   */
  rehearse(p: LightingPreset) {
    for (const fill of p.panels.some((pn) => pn.cast) ? [false, true] : [false]) {
      if (this.cache.has(fill ? `${p.id}:fill` : p.id)) continue;
      const scene = studioScene(p, fill);
      try {
        this.baker().fromScene(scene, 0, 0.1, 100).dispose();
      } finally {
        scene.traverse((o) => {
          if (o instanceof THREE.Mesh) o.geometry.dispose();
        });
      }
    }
  }

  private baker(): THREE.PMREMGenerator {
    return (this.pmrem ??= new THREE.PMREMGenerator(this.renderer));
  }

  /** Prefiltered for the interactive view. */
  get(p: LightingPreset): THREE.Texture {
    return this.bake(p, false);
  }

  /**
   * The light a surface gets from the set apart from the panels standing in for shadow-casting lights (those light it
   * directly, shadowed): the view takes diffuse light from this one and reflections from get(). Same size as get().
   */
  fill(p: LightingPreset): THREE.Texture {
    return p.panels.some((pn) => pn.cast) ? this.bake(p, true) : this.bake(p, false);
  }

  private bake(p: LightingPreset, fill: boolean): THREE.Texture {
    const key = fill ? `${p.id}:fill` : p.id;
    let rt = this.cache.get(key);
    if (rt && isLook(key)) {
      // the newest again
      this.cache.delete(key);
      this.cache.set(key, rt);
    }
    if (!rt) {
      const scene = studioScene(p, fill);
      try {
        rt = this.baker().fromScene(scene, 0, 0.1, 100);
      } finally {
        disposeScene(scene);
      }
      this.cache.set(key, rt);
      if (isLook(key)) prune(this.cache, p.id);
    }
    return rt.texture;
  }

  /** Unfiltered HDR cube for the path tracer, which samples the lights in it directly. */
  cube(p: LightingPreset): THREE.CubeTexture {
    let rt = this.cubes.get(p.id);
    if (!rt) {
      rt = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, generateMipmaps: false });
      const scene = studioScene(p);
      const cam = new THREE.CubeCamera(0.1, 100, rt);
      const r = this.renderer;
      const auto = r.autoClear;
      const prev = r.getRenderTarget();
      r.autoClear = true;
      cam.update(r, scene);
      r.autoClear = auto;
      r.setRenderTarget(prev);
      disposeScene(scene);
      this.cubes.set(p.id, rt);
      if (isLook(p.id)) prune(this.cubes, p.id);
    }
    return rt.texture;
  }

  /** Free the path tracer's cubes once the photoreal view is off. */
  releaseCubes() {
    for (const rt of this.cubes.values()) rt.dispose();
    this.cubes.clear();
  }

  /** The WebGL context was lost and restored: the maps went with the old one, so drop them (there is nothing left to free) and draw them again when asked. */
  forget() {
    this.cache.clear();
    this.cubes.clear();
    this.pmrem = null;
  }

  dispose() {
    for (const rt of this.cache.values()) rt.dispose();
    for (const rt of this.cubes.values()) rt.dispose();
    this.cache.clear();
    this.cubes.clear();
    this.pmrem?.dispose();
    this.pmrem = null;
  }
}

/**
 * Frees the maps of all but the newest LOOKS_KEPT looks in `cache` (ids with "~"; a map holds a look's map and its
 * fill map), never those of `keep`, the look being put in place. The sets' own maps stay.
 */
function prune(cache: Map<string, { dispose(): void }>, keep: string) {
  const ids = [...new Set([...cache.keys()].filter(isLook).map((k) => k.split(":")[0]))];
  for (const id of ids.slice(0, Math.max(0, ids.length - LOOKS_KEPT))) {
    if (id === keep) continue;
    for (const k of [id, `${id}:fill`]) {
      cache.get(k)?.dispose();
      cache.delete(k);
    }
  }
}

/**
 * Where each shadow-casting light stands for sample `i` of a picture, as the sample of its own disc (0: its centre):
 * the key first, then each of `casters` casters. Alone, the key takes a new place at every sample. With casters it
 * moves at even samples and the casters take turns at odd ones, so one shadow map is drawn anew per sample and each
 * light walks its own samples 1, 2, 3... however many share the picture's.
 *
 * It is every light's place at that sample, not only the one that moved for it: pictures drawn in turn (the view's
 * own and one drawn between its frames) then each find the lights where their own samples have them, whatever the
 * other left behind.
 */
export function lightSteps(i: number, casters: number): number[] {
  if (casters <= 0) return [i];
  // the casters' turns so far, counted from 0 (none before the first odd sample)
  const turns = ((i + 1) >> 1) - 1;
  const at = [i >> 1];
  for (let k = 0; k < casters; k++) at.push(turns >= k ? Math.floor((turns - k) / casters) + 1 : 0);
  return at;
}

/**
 * Sizes a shadow-casting light's map to a model of this size: square and deep enough to hold the model from wherever
 * the light stands (it stands twice the model's diagonal from its middle, see the scene's placeLight), and the shadow
 * it throws along the floor, which a low light (`elDeg` above the floor) throws far. A light made with the renderer's
 * own map sees 10 units across, whatever the model.
 */
export function fitShadowMap(shadow: THREE.DirectionalLightShadow, size: THREE.Vector3, elDeg = 45) {
  const r = Math.max(size.x, size.y, size.z, 20);
  const diag = Math.max(size.length(), 20);
  const ext = diag * 0.85;
  const c = shadow.camera;
  c.left = -ext;
  c.right = ext;
  c.top = ext;
  c.bottom = -ext;
  c.near = diag * 0.2;
  // the far end of the shadow on the floor, seen from the light: a model `h` tall throws it h / tan(el) along the floor
  const el = THREE.MathUtils.degToRad(Math.min(89, Math.max(3, elDeg)));
  c.far = Math.max(diag * 4, diag * 3 + (Math.max(size.z, 1) * Math.cos(el) ** 2) / Math.sin(el));
  c.updateProjectionMatrix();
  shadow.normalBias = Math.max(0.02, r * 0.0025);
}

/** Low-discrepancy sequence used for jitter: light positions, sub-pixel offsets, AO rotation. */
export function halton(i: number, base: number): number {
  let f = 1;
  let r = 0;
  let n = i;
  while (n > 0) {
    f /= base;
    r += f * (n % base);
    n = Math.floor(n / base);
  }
  return r;
}

/** Map a point in the unit square to the unit disc, keeping the samples evenly spread. */
export function concentricDisc(u: number, v: number): [number, number] {
  const a = 2 * u - 1;
  const b = 2 * v - 1;
  if (a === 0 && b === 0) return [0, 0];
  let r: number;
  let phi: number;
  if (Math.abs(a) > Math.abs(b)) {
    r = a;
    phi = (Math.PI / 4) * (b / a);
  } else {
    r = b;
    phi = Math.PI / 2 - (Math.PI / 4) * (a / b);
  }
  return [r * Math.cos(phi), r * Math.sin(phi)];
}
