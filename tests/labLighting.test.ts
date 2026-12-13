import { describe, it, expect } from "vitest";
import { cleanLook, LOOK_DEFAULTS } from "../src/app/lighting";
import { appearanceFor, processFinish } from "../src/ui/viewport/render/appearance";
import { surfaceMaterial } from "../src/ui/viewport/render/surface";
import { lightingPreset, lookPreset, dirFrom, panelProfile } from "../src/ui/viewport/render/studio";
import { lightPreview } from "../src/ui/viewport/render/lightPreview";

describe("Product lighting", () => {
  const product = lightingPreset("product");
  it("has a reflection at the key and distinct strip highlights", () => {
    expect(product.id).toBe("product");
    const key = product.panels.find((b) => b.az === product.key.az && b.el === product.key.el)!;
    expect(panelProfile(key)(dirFrom(key.az, key.el))).toBeCloseTo(1);
    const strips = product.panels.filter((p) => p.h > 3 * p.w && p.az > 0 && p.az < 90);
    expect(strips.length).toBeGreaterThanOrEqual(2);
    for (const strip of strips) {
      expect(panelProfile(strip)(dirFrom(35, 17))).toBe(0);
      expect(panelProfile(strip)(dirFrom(strip.az, strip.el))).toBeCloseTo(1);
    }
  });
  it("rotates both samples and responds to intensity changes", () => {
    const a = lightPreview(product, 0, 80, 44);
    const b = lightPreview(product, 95, 80, 44);
    const c = lightPreview(lookPreset(product, { ...LOOK_DEFAULTS, exposure: -1 }), 0, 80, 44);
    for (const [start, end] of [
      [15, 34],
      [45, 62],
    ]) {
      const select = (data: Uint8ClampedArray) => data.filter((_, i) => i % 4 === 0 && (i / 4) % 80 >= start && (i / 4) % 80 < end);
      expect(select(a)).not.toEqual(select(b));
      expect(select(a).reduce((acc, v) => acc + v, 0)).toBeGreaterThan(select(c).reduce((acc, v) => acc + v, 0));
    }
  });
  it("changes the studio mirror without rebaking lighting or changing physical floors", () => {
    expect(cleanLook({}).reflection).toBeNull();
    expect(cleanLook({ reflection: 2 }).reflection).toBe(1);
    const off = cleanLook({ reflection: 0 });
    expect(lookPreset(product, off).gloss).toBe(0);
    expect(lookPreset(product, off).id).toBe(product.id);
    const wood = lookPreset(product, cleanLook({ ground: "wood" }));
    expect(lookPreset(product, { ...off, ground: "wood" }).gloss).toBe(wood.gloss);
    expect(lookPreset(product, LOOK_DEFAULTS).gloss).toBeGreaterThan(0);
  });
  it("carries finish and process to the surface used by both viewers", () => {
    const make = (m: string, f?: string) => surfaceMaterial(appearanceFor(m, f, "#bfbfbf"));
    const polished = make("Aluminum 6061", "polished");
    const matte = make("Aluminum 6061", "bead-blasted");
    const print = make("PLA", processFinish("PLA", "fdm"));
    expect(polished.metalness).toBe(1);
    expect(polished.roughness).toBeLessThan(matte.roughness);
    expect(print.metalness).toBe(0);
    expect(make("FR4", "solder-mask").clearcoat).toBeGreaterThan(0);
    expect(make("Acrylic", "clear").transmission).toBe(1);
  });
});
