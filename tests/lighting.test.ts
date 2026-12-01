// The person's own lighting (src/app/lighting.ts) and the sets it makes (src/ui/viewport/render/studio.ts lookPreset):
// values kept in range, the sun where it really is, colour temperatures, and a set changed only where asked.

import { beforeEach, describe, expect, it } from "vitest";
import { LOOK_DEFAULTS, cleanLook, isPlainLook, kelvinColor, luminance, sunAtHeight, sunLight, sunPosition, sunTimes, clockWords, monthOf, midMonth } from "../src/app/lighting";
import * as THREE from "three";
import { IRR_H, IRR_W, LIGHTING, dirFrom, halton, irradianceAt, lampShapes, lampsPastBoxes, lightingPreset, lookPreset, panelDirection, setIrradianceMap, type LightingPreset, type Panel } from "../src/ui/viewport/render/studio";
import { LIGHTING_IDS, updateSettings, useSettings } from "../src/app/settings";
import { runViewTool } from "../src/ai/viewTools";

describe("the look as kept", () => {
  it("keeps values in range and drops what it does not know", () => {
    const l = cleanLook({ exposure: 9, keyHeight: 120, fill: -1, ground: "lava", background: { kind: "plain", top: "#FFFFFF", bottom: "red" }, lights: [{ around: 400, up: 30, kelvin: 99999, strength: 2, size: 0, shadows: true }], extra: 1 });
    expect(l.exposure).toBe(2);
    expect(l.keyHeight).toBe(89);
    expect(l.fill).toBe(0);
    expect(l.ground).toBe("set");
    expect(l.background).toEqual({ kind: "plain", top: "#ffffff", bottom: LOOK_DEFAULTS.background.bottom });
    expect(l.lights[0]).toMatchObject({ around: 40, kelvin: 12000, size: 1, shadows: true });
    expect("extra" in l).toBe(false);
    expect(cleanLook(null)).toEqual(LOOK_DEFAULTS);
    expect(isPlainLook(LOOK_DEFAULTS)).toBe(true);
    expect(isPlainLook({ ...LOOK_DEFAULTS, exposure: 0.5 })).toBe(false);
  });

  it("keeps at most four lights of one's own", () => {
    expect(cleanLook({ lights: Array.from({ length: 7 }, () => ({})) }).lights).toHaveLength(4);
  });
});

describe("the sun", () => {
  it("stands due south at noon in the north, due north in the south, and rises in the east", () => {
    const north = sunPosition(12, 80, 40);
    expect(Math.abs(north.bearing - 180)).toBeLessThan(1);
    expect(north.height).toBeGreaterThan(49);
    expect(north.height).toBeLessThan(51.5);
    const south = sunPosition(12, 172, -37.8);
    expect(south.bearing < 1 || south.bearing > 359).toBe(true);
    // midwinter noon in Melbourne: about 29 degrees up
    expect(Math.abs(south.height - 28.8)).toBeLessThan(1.5);
    const morning = sunPosition(8, 80, 40);
    expect(morning.bearing).toBeGreaterThan(90);
    expect(morning.bearing).toBeLessThan(130);
    expect(sunPosition(23, 80, 40).height).toBeLessThan(0);
  });

  it("goes gold and orange low down, and deep blue once set", () => {
    const noon = sunLight(60);
    const low = sunLight(3);
    const gone = sunLight(-5);
    expect(noon.strength).toBeGreaterThan(low.strength);
    expect(low.strength).toBeGreaterThan(gone.strength);
    const warmth = (h: string) => parseInt(h.slice(1, 3), 16) - parseInt(h.slice(5, 7), 16);
    expect(warmth(low.color)).toBeGreaterThan(warmth(noon.color));
  });

  it("finds sunrise, golden hour and sunset for the month and the place", () => {
    // June at 35° N: up before five, golden hour about half past six, down by seven
    const june = sunTimes(172, 35);
    expect(june.sunrise).toBeGreaterThan(4.5);
    expect(june.sunrise).toBeLessThan(5.5);
    expect(sunPosition(june.golden, 172, 35).height).toBeCloseTo(8, 0);
    expect(sunPosition(june.sunset, 172, 35).height).toBeCloseTo(2, 0);
    expect(june.golden).toBeLessThan(june.sunset);
    // a Melbourne winter's day is short, a summer's long
    const winter = sunTimes(172, -38);
    expect(winter.sunset).toBeLessThan(17);
    expect(sunTimes(355, -38).sunset).toBeGreaterThan(19);
    // a polar winter's day never sees the sun that high: noon is the best it gets; the times stay in the view's range
    expect(sunTimes(355, 66)).toEqual({ sunrise: 12, golden: 12, sunset: 12 });
    expect(sunTimes(172, 66).sunset).toBe(21);
    expect(sunAtHeight(90, 80, 0).morning).toBeCloseTo(12, 0);
  });

  it("writes times and months as people do", () => {
    expect(clockWords(6.5)).toBe("6:30");
    expect(clockWords(15)).toBe("15:00");
    expect(clockWords(9.999)).toBe("10:00");
    expect(monthOf(midMonth(6))).toBe(6);
    expect(monthOf(1)).toBe(1);
    expect(monthOf(365)).toBe(12);
  });
});

describe("colour temperatures", () => {
  it("are warm when low and cool when high, white near daylight", () => {
    expect(kelvinColor(2700)).toMatch(/^#ff[a-f0-9]{4}$/);
    const warm = kelvinColor(2700);
    const cool = kelvinColor(9000);
    expect(parseInt(warm.slice(5, 7), 16)).toBeLessThan(parseInt(cool.slice(5, 7), 16));
    const day = kelvinColor(6500);
    expect(Math.abs(parseInt(day.slice(1, 3), 16) - parseInt(day.slice(5, 7), 16))).toBeLessThan(12);
  });
});

describe("a set with the person's look", () => {
  const studio = lightingPreset("studio");

  it("is the set itself when nothing is changed", () => {
    expect(lookPreset(studio, LOOK_DEFAULTS)).toBe(studio);
  });

  it("changes brightness, shadows and glow without baking the set's light again", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, exposure: 1, shadows: 0.5, bloom: 2 });
    expect(p.exposure).toBeCloseTo(studio.exposure * 2);
    // lighter shadows through the lights' own shadows, the floor's catcher as it was
    expect(p.shadowStrength).toBeCloseTo(0.5);
    expect(p.shadow).toBe(studio.shadow);
    expect(p.contact?.near).toBeCloseTo(0.85 * 0.5);
    expect(p.bloom).toBeCloseTo(studio.bloom * 2);
    // the same softboxes and sky: the same baked light
    expect(p.id).toBe(studio.id);
    // deeper shadows darken the floor's, up to nearly black
    const deep = lookPreset(studio, { ...LOOK_DEFAULTS, shadows: 1.6 });
    expect(deep.shadowStrength).toBe(1);
    expect(deep.shadow).toBeCloseTo(Math.min(0.95, studio.shadow * 1.6));
  });

  it("turns the light from all round up or down and leaves the key as it is", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, fill: 0.5 });
    expect(p.sky.i).toBeCloseTo(studio.sky.i * 0.5);
    expect(p.key).toEqual(studio.key);
    const box = (q: typeof p) => q.panels.find((pn) => pn.az === q.key.az && pn.el === q.key.el)!;
    expect(box(p).i).toBe(box(studio).i);
    expect((p.casters ?? [])[0].i).toBeCloseTo((studio.casters ?? [])[0].i * 0.5);
    expect(p.id).not.toBe(studio.id);
  });

  it("makes the key softer by making it bigger, not brighter in reflections", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, keySoftness: 2 });
    const box = p.panels.find((pn) => pn.az === p.key.az && pn.el === p.key.el)!;
    const was = studio.panels.find((pn) => pn.az === studio.key.az && pn.el === studio.key.el)!;
    expect(p.key.size).toBeCloseTo(studio.key.size * 2);
    expect(box.w * box.h * box.i).toBeCloseTo(was.w * was.h * was.i);
  });

  it("moves the key light and its softbox together, and bakes the new set under a new name", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, keyHeight: 20, keyKelvin: 3000, keyStrength: 2 });
    expect(p.key.el).toBe(20);
    expect(p.key.i).toBeCloseTo(studio.key.i * 2);
    const box = p.panels.find((pn) => pn.cast && pn.az === p.key.az);
    expect(box?.el).toBe(20);
    expect(box?.color).toBe(p.key.color);
    expect(p.id).not.toBe(studio.id);
    expect(p.id.startsWith("studio~")).toBe(true);
    // the same look gives the same name, so its light is baked once
    expect(lookPreset(studio, { ...LOOK_DEFAULTS, keyHeight: 20, keyKelvin: 3000, keyStrength: 2 }).id).toBe(p.id);
  });

  it("adds lights of one's own, with shadows for as many as the view can cast", () => {
    const light = { around: 90, up: 30, kelvin: 5600, strength: 1, size: 10, shadows: true };
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, lights: [light, light, light, light] });
    expect(p.panels.length).toBe(studio.panels.length + 4);
    // the key and three more cast shadows at most
    expect((p.casters ?? []).length).toBe(3);
    expect(p.panels.filter((pn) => pn.cast).length).toBe(studio.panels.filter((pn) => pn.cast).length + 2);
  });

  it("puts in a plain background, and says when it is light", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, background: { kind: "plain", top: "#ffffff", bottom: "#ffffff" } });
    expect(p.backdrop.top).toBe("#ffffff");
    expect(p.backdrop.glowAmt).toBe(0);
    expect(p.light).toBe(true);
  });

  it("stands the model on another floor, or on none", () => {
    expect(lookPreset(studio, { ...LOOK_DEFAULTS, ground: "wood" }).ground?.kind).toBe("wood");
    expect(lookPreset(lightingPreset("workbench"), { ...LOOK_DEFAULTS, ground: "none" }).ground).toBeUndefined();
  });

  it("hides the sun once it has set, and keeps its light above the floor", () => {
    const sunny = LIGHTING.find((l) => l.sun)!;
    const night = lookPreset(sunny, { ...LOOK_DEFAULTS, sun: { on: true, time: 21, day: 355, latitude: 50 } });
    expect(night.key.el).toBeGreaterThanOrEqual(6);
    expect(night.key.i).toBeLessThan(sunny.key.i * 0.1);
    expect(night.panels.find((pn) => pn.cast)?.i).toBe(0);
    expect(night.light).toBe(false);
  });

  it("lets own lights low down or skimming the floor light without a shadow", () => {
    const p = lookPreset(studio, { ...LOOK_DEFAULTS, lights: [{ around: 0, up: 2, kelvin: 5600, strength: 1, size: 20, shadows: true }] });
    expect((p.casters ?? []).length).toBe((studio.casters ?? []).length);
    expect(p.panels[p.panels.length - 1].cast).toBe(false);
  });

  it("stands the sun in the south at noon in the north, lighting the model's front", () => {
    const sunny = LIGHTING.find((l) => l.sun)!;
    const noon = lookPreset(sunny, { ...LOOK_DEFAULTS, sun: { on: true, time: 12, day: 172, latitude: 35 } });
    // the front is -Y, the view's angle -90
    expect(Math.abs(noon.key.az + 90)).toBeLessThan(1);
  });

  it("follows the time of day in a set with a sun", () => {
    const sunny = LIGHTING.find((l) => l.sun)!;
    const morning = lookPreset(sunny, { ...LOOK_DEFAULTS, sun: { on: true, time: 7.5, day: 172, latitude: 35 } });
    const noon = lookPreset(sunny, { ...LOOK_DEFAULTS, sun: { on: true, time: 12, day: 172, latitude: 35 } });
    expect(noon.key.el).toBeGreaterThan(morning.key.el);
    expect(noon.key.i).toBeGreaterThan(morning.key.i);
    // a set without a sun takes no notice
    expect(lookPreset(studio, { ...LOOK_DEFAULTS, sun: { on: true, time: 7, day: 172, latitude: 35 } })).toBe(studio);
  });

  it("dims the sky with a low sun and exposes the view for the light, as a camera would", () => {
    const golden = lightingPreset("golden");
    const at = (time: number) => lookPreset(golden, { ...LOOK_DEFAULTS, sun: { on: true, time, day: 172, latitude: 35 } });
    const noon = at(12);
    const evening = at(sunTimes(172, 35).golden);
    // a high sun on the golden set: about as exposed as the clear day's
    expect(noon.exposure).toBeLessThan(golden.exposure);
    expect(noon.exposure).toBeCloseTo(lightingPreset("daylight").exposure, 1);
    expect(evening.sky.i).toBeLessThan(golden.sky.i);
    expect(evening.exposure).toBeGreaterThan(golden.exposure * 1.1);
    // a stop more at most, however dark it gets
    expect(at(23).exposure).toBeCloseTo(golden.exposure * 2);
    // the person's own brightness still counts on top
    expect(lookPreset(golden, { ...LOOK_DEFAULTS, exposure: 1, sun: { on: true, time: 12, day: 172, latitude: 35 } }).exposure).toBeCloseTo(noon.exposure * 2);
  });

  it("fades the floor grid as the floor darkens, and draws a chosen floor its own", () => {
    const day = lightingPreset("daylight");
    const night = lookPreset(day, { ...LOOK_DEFAULTS, sun: { on: true, time: 20.5, day: 355, latitude: 51 } });
    expect(night.grid.alpha).toBeLessThan(day.grid.alpha * 0.1);
    expect(lookPreset(day, { ...LOOK_DEFAULTS, sun: { on: true, time: 12, day: 172, latitude: 35 } }).grid.alpha).toBe(day.grid.alpha);
    // a wood floor in the studio: a grid a shade darker than the wood, not the studio's own
    const wood = lookPreset(studio, { ...LOOK_DEFAULTS, ground: "wood" });
    expect(wood.grid.minor).not.toBe(studio.grid.minor);
    expect(luminance(wood.grid.minor)).toBeLessThan(luminance(wood.ground!.color));
    expect(luminance(wood.grid.major)).toBeLessThan(luminance(wood.grid.minor));
  });

  it("says whether the floor under the view's own text is light, as it is lit now", () => {
    const day = lightingPreset("daylight");
    expect(day.light).toBe(true);
    // two stops darker: the pad goes dark, the text light
    expect(lookPreset(day, { ...LOOK_DEFAULTS, exposure: -2 }).light).toBe(false);
    // a pale wood floor in the dark studio takes dark text
    expect(lookPreset(studio, { ...LOOK_DEFAULTS, ground: "wood" }).light).toBe(true);
    // a little more glow on the bench changes nothing there
    const bench = lightingPreset("workbench");
    expect(lookPreset(bench, { ...LOOK_DEFAULTS, bloom: 1.2 }).light).toBe(bench.light);
    // no floor: the backdrop says
    expect(lookPreset(day, { ...LOOK_DEFAULTS, ground: "none" }).light).toBe(true);
  });
});

describe("the lamps the path traced picture adds to its set", () => {
  const studio = lightingPreset("studio");

  it("adds to each lamp's softbox only the light it does not give, so the model gets each lamp once", () => {
    for (const p of LIGHTING) {
      const l = lampsPastBoxes(p);
      expect(l.key).toBeGreaterThanOrEqual(0);
      expect(l.key).toBeLessThan(p.key.i);
      expect(l.casters.length).toBe((p.casters ?? []).length);
      (p.casters ?? []).forEach((c, k) => {
        expect(l.casters[k]).toBeGreaterThanOrEqual(0);
        expect(l.casters[k]).toBeLessThan(c.i);
      });
    }
    // Studio: the key's softbox gives about a fifth of the key's light, the softbox overhead most of its lamp's
    const s = lampsPastBoxes(studio);
    expect(s.key).toBeGreaterThan(1.8);
    expect(s.key).toBeLessThan(2.2);
    expect(s.casters[0]).toBeGreaterThan(0.15);
    expect(s.casters[0]).toBeLessThan(0.35);
  });

  it("leaves a lamp without a softbox whole", () => {
    const bare = { ...studio, panels: studio.panels.filter((pn) => !pn.cast) };
    const l = lampsPastBoxes(bare);
    expect(l.key).toBe(studio.key.i);
    expect(l.casters).toEqual((studio.casters ?? []).map((c) => c.i));
  });

  it("follows the key's softbox as the look changes it", () => {
    // a softer key: a bigger box, as much light from it
    expect(lampsPastBoxes(lookPreset(studio, { ...LOOK_DEFAULTS, keySoftness: 2 })).key).toBeCloseTo(lampsPastBoxes(studio).key, 1);
    // a stronger one: the lamp and its box together
    expect(lampsPastBoxes(lookPreset(studio, { ...LOOK_DEFAULTS, keyStrength: 2 })).key).toBeCloseTo(2 * lampsPastBoxes(studio).key, 5);
  });

  it("stands each lamp on its own disc as often as it gives its own light, and on its softbox for the rest", () => {
    const shapes = lampShapes(studio);
    const past = lampsPastBoxes(studio);
    expect(shapes).toHaveLength(1 + (studio.casters ?? []).length);
    expect(shapes[0].own).toBeCloseTo(past.key / studio.key.i, 6);
    expect(shapes[0].box).toMatchObject({ az: studio.key.az, el: studio.key.el, cast: true });
    (studio.casters ?? []).forEach((c, k) => expect(shapes[k + 1].own).toBeCloseTo(past.casters[k] / c.i, 6));
    // a lamp without a softbox is all lamp
    const bare = { ...studio, panels: studio.panels.filter((pn) => !pn.cast) };
    expect(lampShapes(bare).every((s) => s.own === 1 && s.box === null)).toBe(true);
  });

  it("draws points of a softbox as it gives its light: on it, about its middle, more of them where it is brighter", () => {
    for (const box of lampShapes(studio).map((s) => s.box!)) {
      const mid = dirFrom(box.az, box.el);
      // the box's corners, seen from the middle of the set
      const corner = Math.atan(Math.hypot(box.w, box.h) / 2 / 12);
      const sum = new THREE.Vector3();
      let inner = 0;
      const n = 512;
      for (let i = 1; i <= n; i++) {
        const d = panelDirection(box, halton(i, 5), halton(i, 7));
        expect(d.length()).toBeCloseTo(1, 6);
        expect(d.angleTo(mid)).toBeLessThanOrEqual(corner + 1e-6);
        sum.add(d);
        if (d.angleTo(mid) < corner / 2) inner++;
      }
      expect(sum.normalize().angleTo(mid)).toBeLessThan(0.006);
      // within half the corners' angle lies about 39% of the box: more of its light, for its soft edges and falloff
      expect(inner / n).toBeGreaterThan(0.45);
    }
  });

  it("adds little for a light of one's own, whose softbox is made about as bright as the light", () => {
    for (const size of [5, 10, 30, 60]) {
      const p = lookPreset(studio, { ...LOOK_DEFAULTS, lights: [{ around: 90, up: 30, kelvin: 5600, strength: 1, size, shadows: true }] });
      const k = (p.casters ?? []).length - 1;
      expect(lampsPastBoxes(p).casters[k]).toBeLessThan(0.35 * p.casters![k].i);
    }
  });
});

describe("the set's diffuse light", () => {
  // the set as studioScene draws it, from the middle, worked out another way: the sky by height, and each softbox where
  // a direction meets it (a plane 12 out, turned toward the middle as Object3D.lookAt turns it), added over the sky
  const smooth = (a: number, b: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  function radiance(p: LightingPreset, fill: boolean): (d: THREE.Vector3) => THREE.Color {
    const lin = (hex: string, k: number) => new THREE.Color(hex).multiplyScalar(k);
    const zen = lin(p.sky.zenith, p.sky.i);
    const hor = lin(p.sky.horizon, p.sky.i);
    const gnd = lin(p.sky.ground, p.sky.i);
    const panels = p.panels.filter((pn: Panel) => !(fill && pn.cast)).map((pn: Panel) => {
      expect(pn.roll ?? 0).toBe(0);
      const c = dirFrom(pn.az, pn.el).multiplyScalar(12);
      const z = c.clone().negate().normalize();
      const up = Math.abs(pn.el) > 89 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
      const x = new THREE.Vector3().crossVectors(up, z).normalize();
      const y = new THREE.Vector3().crossVectors(z, x);
      return { pn, c, x, y, z, col: lin(pn.color, pn.i) };
    });
    const hit = new THREE.Vector3();
    return (d) => {
      const t = d.z > 0 ? Math.pow(d.z, 0.55) : Math.pow(-d.z, 0.35);
      const out = hor.clone().lerp(d.z > 0 ? zen : gnd, t);
      for (const { pn, c, x, y, z, col } of panels) {
        const dz = d.dot(z);
        if (dz >= 0) continue;
        hit.copy(d).multiplyScalar(-12 / dz).sub(c);
        const qx = Math.abs(hit.dot(x)) / (pn.w / 2);
        const qy = Math.abs(hit.dot(y)) / (pn.h / 2);
        if (qx > 1 || qy > 1) continue;
        const soft = pn.soft ?? 0.3;
        const q = Math.hypot(qx, qy);
        const m = pn.disc ? (q > 1 ? 0 : 1 - smooth(1 - soft, 1, q)) : (1 - smooth(1 - soft, 1, qx)) * (1 - smooth(1 - soft, 1, qy));
        out.r += col.r * m * (1 - 0.3 * q * q);
        out.g += col.g * m * (1 - 0.3 * q * q);
        out.b += col.b * m * (1 - 0.3 * q * q);
      }
      return out;
    };
  }
  // the light on surfaces facing each of `ns`, summed through the cosine over a grid of directions (even steps of z
  // and of the azimuth), each cell near a softbox split 8 x 8 (a thin strip is only a few cells across)
  function summed(p: LightingPreset, fill: boolean, ns: THREE.Vector3[], steps: number): THREE.Color[] {
    const L = radiance(p, fill);
    const near = p.panels.filter((pn: Panel) => !(fill && pn.cast)).map((pn: Panel) => ({ c: dirFrom(pn.az, pn.el), cos: Math.cos(Math.atan(Math.hypot(pn.w, pn.h) / 2 / 12) + (3 * Math.PI) / steps) }));
    const out = ns.map(() => new THREE.Color(0, 0, 0));
    const d = new THREE.Vector3();
    const add = (z: number, a: number, dw: number) => {
      const r = Math.sqrt(Math.max(0, 1 - z * z));
      d.set(r * Math.cos(a), r * Math.sin(a), z);
      const c = L(d);
      ns.forEach((n, k) => {
        const cos = d.dot(n);
        if (cos <= 0) return;
        out[k].r += c.r * cos * dw;
        out[k].g += c.g * cos * dw;
        out[k].b += c.b * cos * dw;
      });
    };
    const dz = 2 / steps;
    const da = (2 * Math.PI) / (2 * steps);
    for (let i = 0; i < steps; i++) {
      const z = 1 - (i + 0.5) * dz;
      const r = Math.sqrt(1 - z * z);
      for (let j = 0; j < 2 * steps; j++) {
        const a = (j + 0.5) * da;
        d.set(r * Math.cos(a), r * Math.sin(a), z);
        if (!near.some((q) => d.dot(q.c) > q.cos)) add(z, a, dz * da);
        else for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) add(1 - (i + (u + 0.5) / 8) * dz, (j + (v + 0.5) / 8) * da, (dz * da) / 64);
      }
    }
    return out;
  }
  // facings on the map's grid (column, row), and between them
  const facing = (i: number, j: number) => {
    const th = (Math.PI * j) / (IRR_H - 1);
    const ph = (2 * Math.PI * i) / IRR_W;
    return new THREE.Vector3(Math.sin(th) * Math.cos(ph), Math.sin(th) * Math.sin(ph), Math.cos(th));
  };
  const onGrid: [number, number][] = [[0, 0], [24, 8], [0, 8], [16, 8], [8, 8], [28, 4], [5, 11], [0, IRR_H - 1]];
  const between = [new THREE.Vector3(0.494, -0.722, 0.485), new THREE.Vector3(0.3, 0.2, 0.93), new THREE.Vector3(-0.6, 0.45, -0.2), new THREE.Vector3(0.05, -0.99, 0.1)].map((v) => v.normalize());

  it("is the same from every side under an even sky", () => {
    const even = { ...lightingPreset("studio"), sky: { zenith: "#808080", horizon: "#808080", ground: "#808080", i: 1.5 }, panels: [] };
    const map = setIrradianceMap(even, true);
    const L = new THREE.Color("#808080").multiplyScalar(1.5).r;
    for (let k = 0; k < IRR_W * IRR_H; k++) expect(map[4 * k] / (Math.PI * L)).toBeCloseTo(1, 3);
    for (const n of between) expect(irradianceAt(map, n).r / (Math.PI * L)).toBeCloseTo(1, 3);
  });

  // every set summed through 360 directions a face: about 6 s on a slow machine, so it has longer than most
  it("gives every set's fill light on a face as summed through the cosine: within 1% on its grid, 2% of the brightest between", () => {
    for (const p of LIGHTING) {
      const map = setIrradianceMap(p, true);
      const grid = onGrid.map(([i, j]) => facing(i, j));
      const want = summed(p, true, [...grid, ...between], 360);
      let top = 0;
      for (let k = 0; k < IRR_W * IRR_H; k++) top = Math.max(top, map[4 * k], map[4 * k + 1], map[4 * k + 2]);
      onGrid.forEach(([i, j], k) => {
        const at = (j * IRR_W + i) * 4;
        const w = want[k];
        for (const [c, x] of [[map[at], w.r], [map[at + 1], w.g], [map[at + 2], w.b]]) expect(Math.abs(c - x)).toBeLessThan(0.01 * x + 0.002 * top);
      });
      between.forEach((n, k) => {
        const got = irradianceAt(map, n);
        const w = want[grid.length + k];
        for (const [c, x] of [[got.r, w.r], [got.g, w.g], [got.b, w.b]]) expect(Math.abs(c - x)).toBeLessThan(0.02 * top);
      });
    }
  }, 20_000);

  it("leaves the shadow-casting softboxes out of the fill light, and only those", () => {
    const p = lightingPreset("studio");
    const fill = setIrradianceMap(p, true);
    const all = setIrradianceMap(p, false);
    // the whole set's light less the fill light is what the shadow-casting softboxes alone give, under a black sky
    const lamps = setIrradianceMap({ ...p, sky: { zenith: "#000000", horizon: "#000000", ground: "#000000", i: 1 }, panels: p.panels.filter((pn) => pn.cast) }, false);
    let most = 0;
    for (let k = 0; k < all.length; k++) {
      expect(all[k] - fill[k]).toBeCloseTo(k % 4 === 3 ? 0 : lamps[k], 4);
      most = Math.max(most, lamps[k]);
    }
    // and they are a lot of the light: the key's softbox stands front left and high
    expect(irradianceAt(lamps, new THREE.Vector3(-0.13, -0.73, 0.67).normalize()).r).toBeGreaterThan(0.5 * irradianceAt(fill, new THREE.Vector3(-0.13, -0.73, 0.67).normalize()).r);
    expect(most).toBeGreaterThan(0);
  });
});

describe("the sets", () => {
  it("are the ones settings knows, in the same order", () => {
    expect(LIGHTING.map((l) => l.id)).toEqual(LIGHTING_IDS);
  });

  it("have a dozen to choose from, each named and different", () => {
    expect(LIGHTING.length).toBeGreaterThanOrEqual(12);
    expect(new Set(LIGHTING.map((l) => l.id)).size).toBe(LIGHTING.length);
    for (const l of LIGHTING) {
      expect(l.label.length).toBeGreaterThan(2);
      // the key light has its softbox in the set, so reflections show where the light comes from
      expect(l.panels.some((pn) => pn.az === l.key.az && pn.el === l.key.el)).toBe(true);
      expect((l.casters ?? []).length).toBeLessThanOrEqual(3);
    }
  });
});

describe("Claude's set_lighting", () => {
  beforeEach(() => updateSettings({ lighting: "studio", lightAngle: 0, look: LOOK_DEFAULTS }));

  it("reads the lighting when asked nothing, and says the sets there are", async () => {
    const r = await runViewTool("set_lighting", {});
    expect(r?.isError).toBeFalsy();
    expect(r?.content).toContain("Set: studio");
    expect(r?.content).toContain("the set as it is");
    expect(r?.content).toContain("golden");
  });

  it("picks a set, puts the sun at a time of day and adds a rim light, changing only the view", async () => {
    const r = await runViewTool("set_lighting", { set: "golden", sun: { time: 18.5, month: 6, latitude: -38 }, lights: [{ around: 160, up: 30, kelvin: 7500, strength: 1.2, size: 6 }], exposure: 0.5 });
    const s = useSettings.getState();
    expect(s.lighting).toBe("golden");
    expect(s.look.sun).toEqual({ on: true, time: 18.5, day: midMonth(6), latitude: -38 });
    expect(s.look.lights).toHaveLength(1);
    expect(s.look.lights[0]).toMatchObject({ around: 160, kelvin: 7500, shadows: false });
    expect(s.look.exposure).toBe(0.5);
    expect(r?.content).toContain("Sun at 18:30 in June at 38° S");
    expect(r?.content).toContain("only the view");
  });

  it("keeps what it is not told, puts the person's own lighting back with reset, and keeps values in range", async () => {
    await runViewTool("set_lighting", { exposure: 1, floor: "wood" });
    await runViewTool("set_lighting", { shadows: 9, background: { top: "#ffffff" } });
    let l = useSettings.getState().look;
    expect(l.exposure).toBe(1);
    expect(l.ground).toBe("wood");
    expect(l.shadows).toBe(1.6);
    expect(l.background).toMatchObject({ kind: "plain", top: "#ffffff" });
    await runViewTool("set_lighting", { reset: true, glow: 2 });
    l = useSettings.getState().look;
    expect(l.exposure).toBe(0);
    expect(l.ground).toBe("set");
    expect(l.bloom).toBe(2);
  });

  it("says when the sun is asked of a set without one, and when lights ask for more shadows than there are", async () => {
    const r = await runViewTool("set_lighting", { set: "studio", sun: { time: 9 }, lights: [1, 2, 3].map(() => ({ shadows: true, up: 40 })) });
    expect(r?.content).toContain("has no sun");
    expect(r?.content).toContain("Only 2 of the user's lights can cast shadows");
  });

  it("puts the sun at sunrise, golden hour or sunset as they fall then and there, and starts golden hour's own sun in the evening", async () => {
    await runViewTool("set_lighting", { set: "daylight", sun: { time: "golden", month: 12, latitude: -38 } });
    let sun = useSettings.getState().look.sun;
    expect(sun.time).toBe(sunTimes(midMonth(12), -38).golden);
    expect(sun.on).toBe(true);
    await runViewTool("set_lighting", { sun: { time: "sunrise" } });
    expect(useSettings.getState().look.sun.time).toBe(sunTimes(midMonth(12), -38).sunrise);
    // turning the golden set's sun on without a time: golden hour, not where it was
    updateSettings({ lighting: "golden", look: LOOK_DEFAULTS });
    await runViewTool("set_lighting", { sun: { on: true } });
    sun = useSettings.getState().look.sun;
    expect(sun.time).toBe(sunTimes(LOOK_DEFAULTS.sun.day, LOOK_DEFAULTS.sun.latitude).golden);
    // in another set it stays where it was
    updateSettings({ lighting: "daylight", look: LOOK_DEFAULTS });
    await runViewTool("set_lighting", { sun: { on: true } });
    expect(useSettings.getState().look.sun.time).toBe(LOOK_DEFAULTS.sun.time);
    expect((await runViewTool("set_lighting", { sun: { time: "midnight" } }))?.isError).toBe(true);
  });

  it("turns down a set it does not know and colours that are not colours", async () => {
    expect((await runViewTool("set_lighting", { set: "disco" }))?.isError).toBe(true);
    expect((await runViewTool("set_lighting", { background: { top: "red" } }))?.isError).toBe(true);
  });
});
