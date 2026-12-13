// The person's own lighting on top of a lighting set (Look menu in the 3D view, and Claude's set_lighting tool): how
// bright, the key light's height, strength, colour and softness, the light from all round, the shadows, the
// background and floor, glow and corners, lights of their own, and for the sets with a sun, the sun where it is at a
// time of day, a time of year and a latitude. Kept in settings; render/studio.ts turns it into the set the view lights
// with. No three.js here, so settings and the AI's tools can use it.

/** A light of the person's own: a softbox standing round the model. */
export interface OwnLight {
  /** degrees round from the front towards the right side (90 the right, 180 the back), and up from the floor */
  around: number;
  up: number;
  /** a colour temperature in kelvin (warm 2700, daylight 5600, cool 8000) */
  kelvin: number;
  /** strength, a share of the set's key light */
  strength: number;
  /** how big it looks from the model, degrees across: bigger is softer */
  size: number;
  shadows: boolean;
}

export type GroundChoice = "set" | "none" | "wood" | "concrete" | "pavement";
export type BackgroundKind = "set" | "plain" | "gradient";

export interface LookPrefs {
  /** brightness in stops from the set's own, -2 to 2 */
  exposure: number;
  /** the key light's height above the floor, degrees (null: the set's own) */
  keyHeight: number | null;
  /** × the set's key light */
  keyStrength: number;
  /** × the key light's size: bigger is softer shadows */
  keySoftness: number;
  /** the key light's colour temperature, kelvin (0: the set's own colour) */
  keyKelvin: number;
  /** light from all round (the set's softboxes and sky), × */
  fill: number;
  /** how dark the shadows are, × the set's (0: none) */
  shadows: number;
  background: { kind: BackgroundKind; top: string; bottom: string };
  ground: GroundChoice;
  /** Override the backdrop floor reflection. Null preserves each set's finish. */
  reflection: number | null;
  /** glow round bright highlights, and darkening at the corners, × the set's */
  bloom: number;
  vignette: number;
  lights: OwnLight[];
  /** the sun of the sets that have one, where it is at a local time (hours), a day of the year and a latitude (south negative) */
  sun: { on: boolean; time: number; day: number; latitude: number };
}

export const MAX_OWN_LIGHTS = 4;

export const LOOK_DEFAULTS: LookPrefs = {
  exposure: 0,
  keyHeight: null,
  keyStrength: 1,
  keySoftness: 1,
  keyKelvin: 0,
  fill: 1,
  shadows: 1,
  background: { kind: "set", top: "#1d222c", bottom: "#090b0f" },
  ground: "set",
  reflection: null,
  bloom: 1,
  vignette: 1,
  lights: [],
  // mid-morning in early summer: the sun high in front and to the right, lighting the faces the view first shows
  sun: { on: false, time: 10, day: 172, latitude: 35 },
};

/** A new light of one's own: a soft daylight box up and to the right of the front, half the key's strength. */
export const NEW_LIGHT: OwnLight = { around: 60, up: 35, kelvin: 5600, strength: 0.5, size: 20, shadows: false };

/** Ready-made own lights, for one click. */
export const LIGHT_KINDS: { id: string; label: string; light: OwnLight }[] = [
  { id: "fill", label: "Fill", light: { around: 50, up: 20, kelvin: 6000, strength: 0.4, size: 40, shadows: false } },
  { id: "rim", label: "Rim", light: { around: 160, up: 30, kelvin: 7500, strength: 1.2, size: 6, shadows: false } },
  { id: "top", label: "Top", light: { around: 0, up: 85, kelvin: 5600, strength: 0.6, size: 30, shadows: true } },
  { id: "spot", label: "Spot", light: { around: 300, up: 45, kelvin: 3200, strength: 1, size: 4, shadows: true } },
];

const clamp = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
const wrap = (deg: number) => ((deg % 360) + 360) % 360;

export function cleanLight(v: unknown): OwnLight {
  const o = (v && typeof v === "object" ? v : {}) as Partial<OwnLight>;
  return {
    around: wrap(clamp(o.around, -720, 720, NEW_LIGHT.around)),
    up: clamp(o.up, -10, 90, NEW_LIGHT.up),
    kelvin: Math.round(clamp(o.kelvin, 1800, 12000, NEW_LIGHT.kelvin)),
    strength: clamp(o.strength, 0, 4, NEW_LIGHT.strength),
    size: clamp(o.size, 1, 90, NEW_LIGHT.size),
    shadows: o.shadows === true,
  };
}

/** The look as stored: every value in range, unknown ones dropped, missing ones the defaults. */
export function cleanLook(v: unknown): LookPrefs {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Partial<LookPrefs>;
  const d = LOOK_DEFAULTS;
  const bg = (o.background && typeof o.background === "object" ? o.background : {}) as Partial<LookPrefs["background"]>;
  const sun = (o.sun && typeof o.sun === "object" ? o.sun : {}) as Partial<LookPrefs["sun"]>;
  return {
    exposure: clamp(o.exposure, -2, 2, d.exposure),
    keyHeight: o.keyHeight === null || o.keyHeight === undefined ? null : clamp(o.keyHeight, 3, 89, 45),
    keyStrength: clamp(o.keyStrength, 0, 3, d.keyStrength),
    keySoftness: clamp(o.keySoftness, 0.2, 5, d.keySoftness),
    keyKelvin: o.keyKelvin ? Math.round(clamp(o.keyKelvin, 1800, 12000, 0)) : 0,
    fill: clamp(o.fill, 0, 3, d.fill),
    shadows: clamp(o.shadows, 0, 1.6, d.shadows),
    background: {
      kind: bg.kind === "plain" || bg.kind === "gradient" ? bg.kind : "set",
      top: isHex(bg.top) ? bg.top.toLowerCase() : d.background.top,
      bottom: isHex(bg.bottom) ? bg.bottom.toLowerCase() : d.background.bottom,
    },
    ground: (["set", "none", "wood", "concrete", "pavement"] as const).includes(o.ground as GroundChoice) ? (o.ground as GroundChoice) : d.ground,
    reflection: typeof o.reflection === "number" && Number.isFinite(o.reflection) ? Math.max(0, Math.min(1, o.reflection)) : null,
    bloom: clamp(o.bloom, 0, 3, d.bloom),
    vignette: clamp(o.vignette, 0, 3, d.vignette),
    lights: Array.isArray(o.lights) ? o.lights.slice(0, MAX_OWN_LIGHTS).map(cleanLight) : [],
    sun: {
      on: sun.on === true,
      time: clamp(sun.time, 4, 21, d.sun.time),
      day: Math.round(clamp(sun.day, 1, 365, d.sun.day)),
      latitude: clamp(sun.latitude, -66, 66, d.sun.latitude),
    },
  };
}

/** Whether the look leaves the set exactly as it is. */
export function isPlainLook(l: LookPrefs): boolean {
  return JSON.stringify(cleanLook(l)) === JSON.stringify(LOOK_DEFAULTS);
}

/** A colour temperature as an sRGB colour (Tanner Helland's fit to the black-body curve). */
export function kelvinColor(k: number): string {
  const t = Math.min(40000, Math.max(1000, k)) / 100;
  let r: number, g: number, b: number;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  const h = (x: number) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/**
 * Where the sun is, in degrees: its bearing from north, clockwise, and its height above the horizon, at a local solar
 * time (hours, 12 is noon), a day of the year (1 to 365) and a latitude (south negative). Good to a degree or so,
 * which is all a picture needs.
 */
export function sunPosition(time: number, day: number, latitude: number): { bearing: number; height: number } {
  const rad = Math.PI / 180;
  const decl = -23.44 * rad * Math.cos(((2 * Math.PI) / 365) * (day + 10));
  const ha = (time - 12) * 15 * rad;
  const lat = latitude * rad;
  const height = Math.asin(Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha));
  const bearing = Math.atan2(-Math.sin(ha) * Math.cos(decl), Math.cos(lat) * Math.sin(decl) - Math.sin(lat) * Math.cos(decl) * Math.cos(ha));
  return { bearing: wrap(bearing / rad), height: height / rad };
}

/**
 * When the sun stands this high (degrees) in the morning and in the evening, as local sun times, on a day of the year at
 * a latitude. On a day it never climbs that high both are noon; on one it never sinks that low, midnight to midnight.
 */
export function sunAtHeight(height: number, day: number, latitude: number): { morning: number; evening: number } {
  const rad = Math.PI / 180;
  const decl = -23.44 * rad * Math.cos(((2 * Math.PI) / 365) * (day + 10));
  const lat = latitude * rad;
  const c = (Math.sin(height * rad) - Math.sin(lat) * Math.sin(decl)) / (Math.cos(lat) * Math.cos(decl));
  const half = Math.acos(Math.min(1, Math.max(-1, c))) / rad / 15;
  return { morning: 12 - half, evening: 12 + half };
}

/**
 * The moments of a day for one click, as local sun times within the times the view offers (4:00 to 21:00): sunrise and
 * sunset with the sun just up (2°), and golden hour with it 8° up in the evening.
 */
export function sunTimes(day: number, latitude: number): { sunrise: number; golden: number; sunset: number } {
  const at = (t: number) => Math.round(Math.min(21, Math.max(4, t)) * 20) / 20;
  const up = sunAtHeight(2, day, latitude);
  return { sunrise: at(up.morning), golden: at(sunAtHeight(8, day, latitude).evening), sunset: at(up.evening) };
}

const rgbOf = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** Two sRGB colours mixed, `t` of the way from `a` to `b`. */
export const mixHex = (a: string, b: string, t: number) => {
  const [x, y] = [rgbOf(a), rgbOf(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * Math.min(1, Math.max(0, t))).toString(16).padStart(2, "0")).join("")}`;
};

/** How light an sRGB colour looks, 0 (black) to 1 (white): its relative luminance. */
export function luminance(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The sun's light and the sky's colours at a height above the horizon (degrees): white and blue by day, gold and orange low down, deep blue once it has set. */
export function sunLight(height: number): { color: string; strength: number; zenith: string; horizon: string } {
  // keyframes from below the horizon to high noon
  const keys = [
    { h: -6, color: "#4a5f8f", strength: 0.04, zenith: "#0e1830", horizon: "#2b3656" },
    { h: 0, color: "#ff8a4c", strength: 0.25, zenith: "#26406e", horizon: "#e88a5a" },
    { h: 6, color: "#ffb36b", strength: 0.6, zenith: "#3a5f9c", horizon: "#f2b07c" },
    { h: 15, color: "#ffd8a8", strength: 0.85, zenith: "#4a74b8", horizon: "#e9d3b8" },
    { h: 30, color: "#fff1dc", strength: 1, zenith: "#5884cc", horizon: "#cddcee" },
    { h: 90, color: "#fff6ea", strength: 1.05, zenith: "#4f7fd0", horizon: "#c6d8f0" },
  ];
  const h = Math.min(90, Math.max(-6, height));
  let i = 0;
  while (i < keys.length - 2 && h > keys[i + 1].h) i++;
  const [a, b] = [keys[i], keys[i + 1]];
  const t = (h - a.h) / (b.h - a.h);
  return { color: mixHex(a.color, b.color, t), strength: a.strength + (b.strength - a.strength) * t, zenith: mixHex(a.zenith, b.zenith, t), horizon: mixHex(a.horizon, b.horizon, t) };
}

/** Degrees round from the front (towards the right side) as the view's angle (from +X towards +Y; the front is -Y). */
export const aroundToAz = (around: number) => around - 90;
/** A bearing from north (+Y), clockwise, as the view's angle. */
export const bearingToAz = (bearing: number) => 90 - bearing;

/** A short hash of what a set's baked light depends on, for its cache key. */
export function lookHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** A time of day as people write it: 6:30, 15:00. */
export const clockWords = (hours: number) => {
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  return m === 60 ? `${h + 1}:00` : `${h}:${String(m).padStart(2, "0")}`;
};

/** The month a day of the year falls in, 1 to 12, and the day in the middle of a month. */
export const monthOf = (day: number) => Math.min(12, Math.max(1, Math.floor((day - 1) / 30.44) + 1));
export const midMonth = (month: number) => Math.round(15 + (month - 1) * 30.44);
