import { describe, expect, it } from "vitest";
import { flip } from "./looks/flip.mjs";

/** The same test patterns as were scored with NVIDIA's flip_evaluator 1.7 (Python), sRGB 0..1. */
function pattern(w: number, h: number, kind: string): Float32Array {
  const out = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      let c: [number, number, number];
      if (kind === "edge-a") c = x >= 20 ? [1, 1, 1] : [0, 0, 0];
      else if (kind === "edge-b") c = x >= 21 ? [1, 1, 1] : [0, 0, 0];
      else if (kind === "wave-a") c = [0.5 + 0.5 * Math.sin(x * 0.3) * Math.cos(y * 0.2), 0.5 + 0.4 * Math.cos(x * 0.11 + y * 0.07), (x + y) / (w + h)];
      else if (kind === "wave-b") c = [0.5 + 0.45 * Math.sin(x * 0.3 + 0.4) * Math.cos(y * 0.2), 0.5 + 0.4 * Math.cos(x * 0.11 + y * 0.07), (0.9 * (x + y)) / (w + h)];
      else {
        const on = (Math.floor(x / 4) + Math.floor(y / 4)) % 2;
        c = kind === "check-a" ? [on * 0.8 + 0.1, on * 0.8 + 0.1, on * 0.8 + 0.1] : [on * 0.5 + 0.25, on * 0.5 + 0.25, on * 0.5 + 0.25];
      }
      out.set(c, i);
    }
  }
  return out;
}

describe("FLIP (picture tests)", () => {
  it.each([
    ["edge-a", "edge-b", 50, 40, 0.06621654331684113],
    ["wave-a", "wave-b", 64, 48, 0.2790212631225586],
    ["check-a", "check-b", 40, 32, 0.3000720739364624],
  ])("scores %s against %s as NVIDIA's FLIP does", (a, b, w, h, want) => {
    const { mean, map } = flip(pattern(w, h, a), pattern(w, h, b), w, h);
    expect(mean).toBeCloseTo(want, 4);
    expect(map.length).toBe(w * h);
  });

  it("finds no difference between a picture and itself", () => {
    const p = pattern(64, 48, "wave-a");
    expect(flip(p, p, 64, 48).mean).toBe(0);
  });
});
