// The person's own lighting (src/app/lighting.ts) and the sets it makes (src/ui/viewport/render/studio.ts lookPreset):
// values kept in range, the sun where it really is, colour temperatures, and a set changed only where asked.

import { beforeEach, describe, expect, it } from "vitest";
import { LOOK_DEFAULTS, cleanLook, isPlainLook, kelvinColor, luminance, sunAtHeight, sunLight, sunPosition, sunTimes, clockWords, monthOf, midMonth } from "../src/app/lighting";
import { LIGHTING, lightingPreset, lookPreset } from "../src/ui/viewport/render/studio";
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
