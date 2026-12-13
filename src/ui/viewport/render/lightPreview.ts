import { Color, Vector3 } from "three";
import { dirFrom, panelProfile, type LightingPreset } from "./studio";

// A small matte sample beside a chrome one, with no extra WebGL contexts.
// The chrome ball samples the actual panel shapes and sky. For the matte
// one use a hemisphere and approximate each box by its centre and solid angle.
export function lightPreview(p: LightingPreset, angle: number, w = 144, h = 80) {
  function add(c: Color, l: Color, scale: number) {
    c.r += l.r * scale;
    c.g += l.g * scale;
    c.b += l.b * scale;
  }
  const pixels = new Uint8ClampedArray(w * h * 4);
  const { sky } = p;
  const zen = new Color(sky.zenith),
    hor = new Color(sky.horizon),
    ground = new Color(sky.ground);
  const direct = [p.key, ...(p.casters ?? [])].map((l) => ({ dir: dirFrom(l.az, l.el), light: new Color(l.color).multiplyScalar(l.i / Math.PI) }));
  const panels = p.panels.map((l) => {
    if (!l.cast)
      direct.push({
        dir: dirFrom(l.az, l.el),
        light: new Color(l.color).multiplyScalar((p.envIntensity * l.i * l.w * l.h * 0.6) / (144 * Math.PI)),
      });
    return { at: panelProfile(l), light: new Color(l.color).multiplyScalar(l.i * p.envIntensity) };
  });
  const eye = dirFrom(-54 - angle, 17);
  const right = dirFrom(36 - angle, 0);
  const up = new Vector3().crossVectors(eye, right);
  const n = new Vector3(),
    r = new Vector3(),
    col = new Color(),
    reflection = new Color();
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      // Offset the smaller, polished sphere towards the viewer.
      const dx = (i + 0.5 - w * 0.666) / h,
        dy = 0.58 - (j + 0.5) / h;
      const metal = dx * dx + dy * dy <= 0.285 ** 2;
      const x = metal ? dx / 0.285 : (i + 0.5 - w * 0.37) / (h * 0.39);
      const y = metal ? dy / 0.285 : (0.475 - (j + 0.5) / h) / 0.39;
      const z2 = 1 - x * x - y * y;
      if (z2 <= 0) continue;
      const z = Math.sqrt(z2);
      n.copy(eye).multiplyScalar(z).addScaledVector(right, x).addScaledVector(up, y);
      r.copy(n)
        .multiplyScalar(2 * z)
        .sub(eye);
      reflection
        .copy(hor)
        .lerp(r.z > 0 ? zen : ground, Math.pow(Math.abs(r.z), r.z > 0 ? 0.55 : 0.35))
        .multiplyScalar(sky.i * p.envIntensity);
      for (const b of panels) add(reflection, b.light, b.at(r));
      if (metal) col.copy(reflection).multiplyScalar(0.87);
      else {
        col
          .copy(ground)
          .lerp(zen, 0.5 + 0.5 * n.z)
          .multiplyScalar(sky.i * p.envIntensity);
        for (const l of direct) add(col, l.light, Math.max(0, l.dir.dot(n)));
        const f = 0.04 + 0.96 * (1 - z) ** 5;
        col.multiplyScalar(0.54 * (1 - f));
        add(col, reflection, f);
      }
      // Same highlight roll-off as the main composite pass (PBR Neutral).
      col.multiplyScalar(p.exposure);
      const lo = Math.min(col.r, col.g, col.b);
      col.addScalar(-(lo < 0.08 ? lo - 6.25 * lo * lo : 0.04));
      const peak = Math.max(col.r, col.g, col.b);
      if (peak >= 0.76) {
        const top = 1 - 0.24 ** 2 / (peak - 0.52);
        const k = 1 / (1 + 0.15 * (peak - top));
        col.multiplyScalar((top * k) / peak).addScalar(top * (1 - k));
      }
      col.convertLinearToSRGB();
      const idx = (i + j * w) * 4;
      pixels[idx] = col.r * 255;
      pixels[idx + 1] = col.g * 255;
      pixels[idx + 2] = col.b * 255;
      pixels[idx + 3] = 255;
    }
  return pixels;
}
