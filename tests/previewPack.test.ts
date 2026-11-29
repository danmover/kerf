// The small mesh the home screen turns on a design's card: a design under the budget kept as it is, in place and in
// its colours; a big one merged down near the budget without cracks, keeping a box's edges sharp and a ball round;
// the buffer it is kept in read back the same; the card's view drawing it from that buffer as it is; and a starting
// point's preview put off when its card has gone.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { decodePack, encodePack, packPreview, runNow, runSliced, type PackPart, type PreviewPack } from "../src/app/previewPack";
import { hexRgb, makeTemplatePack, packParts } from "../src/app/designPreview";
import { fitDistance, geometryOf, previewMaterial } from "../src/ui/home/livePreview";
import { evaluate } from "../src/lang/evaluator";
import type { MeshData } from "../src/kernel/build";

const translate = (x: number, y: number, z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const scaled = (sx: number, sy: number, sz: number, x: number, y: number, z: number) => [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, x, y, z, 1];

/** a box with each face a grid of n × n squares, its own corners on each face (as a CAD mesh splits them at edges) */
function gridBox(s: number, n: number): PackPart {
  const pos: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  for (let a = 0; a < 3; a++)
    for (const side of [-1, 1]) {
      const u = (a + 1) % 3,
        v = (a + 2) % 3;
      const base = pos.length / 3;
      for (let j = 0; j <= n; j++)
        for (let i = 0; i <= n; i++) {
          const p = [0, 0, 0];
          p[a] = (side * s) / 2;
          p[u] = -s / 2 + (s * i) / n;
          p[v] = -s / 2 + (s * j) / n;
          pos.push(...p);
          const q = [0, 0, 0];
          q[a] = side;
          nrm.push(...q);
        }
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++) {
          const q = base + i + (n + 1) * j;
          if (side > 0) idx.push(q, q + 1, q + n + 2, q, q + n + 2, q + n + 1);
          else idx.push(q, q + n + 2, q + 1, q, q + n + 1, q + n + 2);
        }
    }
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), index: new Uint32Array(idx), matrix: translate(0, 0, 0), color: [0.3, 0.5, 1] };
}

/** a ball of radius r, shared corners and smooth normals */
function ball(r: number, lat: number, lon: number, at: [number, number, number]): PackPart {
  const pos: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= lat; j++)
    for (let i = 0; i <= lon; i++) {
      const th = (Math.PI * j) / lat,
        ph = (2 * Math.PI * i) / lon;
      const n = [Math.sin(th) * Math.cos(ph), Math.sin(th) * Math.sin(ph), Math.cos(th)];
      nrm.push(...n);
      pos.push(...n.map((x) => x * r));
    }
  for (let j = 0; j < lat; j++)
    for (let i = 0; i < lon; i++) {
      const q = j * (lon + 1) + i;
      idx.push(q, q + lon + 1, q + 1, q + 1, q + lon + 1, q + lon + 2);
    }
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), index: new Uint32Array(idx), matrix: translate(...at), color: [0.8, 0.8, 0.82], metal: 1 };
}

/** the pack's corners back in the design's frame */
const place = (p: PreviewPack, v: number) => [0, 1, 2].map((d) => p.min[d] + ((p.positions[3 * v + d] + 32767) / 65534) * p.size[d]);
const tris = (p: PreviewPack) => p.index.length / 3;

/** edges used by one triangle only: a crack (or the rim of an open mesh) */
function openEdges(p: PreviewPack): number {
  const key = (v: number) => place(p, v).map((x) => Math.round(x * 1000)).join(",");
  const count = new Map<string, number>();
  for (let t = 0; t < tris(p); t++)
    for (let k = 0; k < 3; k++) {
      const a = key(p.index[3 * t + k]),
        b = key(p.index[3 * t + ((k + 1) % 3)]);
      const e = a < b ? `${a}|${b}` : `${b}|${a}`;
      count.set(e, (count.get(e) ?? 0) + 1);
    }
  return [...count.values()].filter((c) => c === 1).length;
}

describe("a design's preview on its card", () => {
  it("keeps a small design as it is, moved into place, in its colour", () => {
    const box = gridBox(10, 1);
    box.matrix = translate(100, 0, 5);
    const p = runNow(packPreview([box]));
    expect(tris(p)).toBe(12);
    expect(p.positions.length / 3).toBe(24);
    expect(p.min.map((x) => +x.toFixed(3))).toEqual([95, -5, 0]);
    expect(p.size.map((x) => +x.toFixed(3))).toEqual([10, 10, 10]);
    for (let v = 0; v < 24; v++) for (const [d, c] of place(p, v).entries()) expect(Math.abs(Math.abs(c - [100, 0, 5][d]) - 5)).toBeLessThan(0.001);
    expect([...p.colors.slice(0, 4)]).toEqual([77, 128, 255, 0]);
    expect(openEdges(p)).toBe(0);
  });

  it("merges a big design down near the budget, with no cracks and its box edges still sharp", () => {
    const box = gridBox(100, 60);
    const p = runNow(packPreview([box], 4000));
    expect(tris(p)).toBeLessThanOrEqual(4000 * 1.25);
    expect(tris(p)).toBeGreaterThan(4000 * 0.3);
    expect(openEdges(p)).toBe(0);
    // every corner's normal still looks straight out of one face
    let square = 0;
    const nv = p.positions.length / 3;
    for (let v = 0; v < nv; v++) square += Math.max(...[0, 1, 2].map((d) => Math.abs(p.normals[3 * v + d]) / 127));
    expect(square / nv).toBeGreaterThan(0.97);
    // still the box's size
    expect(p.size.map((x) => Math.round(x))).toEqual([100, 100, 100]);
  });

  it("keeps a ball round and its normals pointing out, and two parts in their own colours", () => {
    const steel = ball(40, 120, 240, [0, 0, 0]);
    const blue = gridBox(30, 20);
    blue.matrix = translate(90, 0, 0);
    const p = runNow(packPreview([steel, blue], 6000));
    expect(tris(p)).toBeLessThanOrEqual(6000 * 1.25);
    let worst = 0;
    let out = 0;
    let n = 0;
    for (let v = 0; v < p.positions.length / 3; v++) {
      if (p.colors[4 * v + 3] !== 255) continue;
      const q = place(p, v);
      const r = Math.hypot(...q);
      worst = Math.max(worst, Math.abs(r - 40));
      out += (q[0] * p.normals[3 * v] + q[1] * p.normals[3 * v + 1] + q[2] * p.normals[3 * v + 2]) / 127 / r;
      n++;
    }
    expect(n).toBeGreaterThan(100);
    expect(worst).toBeLessThan(40 * 0.06);
    expect(out / n).toBeGreaterThan(0.97);
    // the box kept its blue and no metal
    const colours = new Set<string>();
    for (let v = 0; v < p.positions.length / 3; v++) colours.add([...p.colors.slice(4 * v, 4 * v + 4)].join(","));
    expect([...colours].sort()).toEqual(["204,204,209,255", "77,128,255,0"]);
  });

  it("keeps a design of a big plate and small parts near the budget, though its area says to merge it far more", () => {
    // a plate of two long CAD triangles a face (a unit box stretched) has most of the area and few triangles: cells
    // sized by area alone leave the small balls on it a few triangles each (374 of a 6000 budget)
    const plate = gridBox(1, 1);
    plate.matrix = scaled(200, 200, 3, 0, 0, 0);
    const centres: [number, number, number][] = Array.from({ length: 6 }, (_, i) => [-60 + i * 24, 0, 12]);
    const parts = [plate, ...centres.map((c) => ball(8, 40, 80, c))];
    const p = runNow(packPreview(parts, 6000));
    expect(tris(p)).toBeLessThanOrEqual(6000 * 1.25);
    expect(tris(p)).toBeGreaterThan(6000 * 0.5);
    expect(openEdges(p)).toBe(0);
    // and the balls still round
    let worst = 0;
    for (let v = 0; v < p.positions.length / 3; v++) {
      if (p.colors[4 * v + 3] !== 255) continue;
      const q = place(p, v);
      const r = Math.min(...centres.map((c) => Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2])));
      worst = Math.max(worst, Math.abs(r - 8));
    }
    expect(worst).toBeLessThan(8 * 0.1);
  });

  it("reads back from its buffer the same, and says no to anything else", () => {
    const p = runNow(packPreview([gridBox(20, 8), ball(5, 10, 20, [30, 0, 0])]));
    const q = decodePack(encodePack(p))!;
    expect(q).not.toBeNull();
    expect(q.min).toEqual(p.min.map((x) => Math.fround(x)));
    expect([...q.positions]).toEqual([...p.positions]);
    expect([...q.normals]).toEqual([...p.normals]);
    expect([...q.colors]).toEqual([...p.colors]);
    expect([...q.index]).toEqual([...p.index]);
    expect(decodePack(new ArrayBuffer(64))).toBeNull();
    expect(decodePack(encodePack(p).slice(0, 100))).toBeNull();
  });

  it("packs a slice at a time between frames", async () => {
    const p = await runSliced(packPreview([gridBox(100, 40)], 3000), 2);
    expect(tris(p)).toBeLessThanOrEqual(3000 * 1.25);
    expect(runNow(packPreview([])).index.length).toBe(0);
  });
});

describe("a design's parts for its preview", () => {
  it("places each part where the design puts it, in the colour and finish it is drawn in", () => {
    const m = evaluate(`design "Pair"
part plate { color: #ff8800  material: "PETG"  body box(40, 40, 4) }
part pin { material: "Steel"  body cylinder(d: 6, h: 20, at: (30, 0, 0)) }
`);
    // a stand-in mesh for every part: a unit box's corners in its own frame
    const box = gridBox(1, 1);
    const mesh = { positions: box.positions as Float32Array, normals: box.normals as Float32Array, indices: box.index as Uint32Array, edges: new Float32Array(0) } as MeshData;
    const parts = packParts(m.parts, () => mesh);
    expect(parts.map((p) => p.color.map((c) => Math.round(c * 255)))[0]).toEqual([255, 136, 0]);
    expect(parts[0].metal).toBe(0);
    expect(parts[1].metal).toBeGreaterThan(0.5);
    // packed together, both parts keep their colours
    const pack = runNow(packPreview(parts));
    const metals = new Set<number>();
    for (let v = 0; v < pack.positions.length / 3; v++) metals.add(pack.colors[4 * v + 3]);
    expect(metals.size).toBe(2);
    expect(packParts(m.parts, () => undefined)).toEqual([]);
    expect(hexRgb("#336699")).toEqual([0.2, 0.4, 0.6]);
    expect(hexRgb("not a colour")).toHaveLength(3);
  });
});

describe("a card's mesh in the home screen's view", () => {
  it("is drawn from the pack's own arrays, its corners placed and its colours made linear by the shader", () => {
    const box = gridBox(10, 2);
    box.matrix = translate(100, 0, 5);
    box.color = [0.1, 0.5, 0.9];
    const p = decodePack(encodePack(runNow(packPreview([box]))))!;
    const g = geometryOf(p);
    // nothing copied: the view reads the kept buffer itself
    expect(g.getAttribute("position").array).toBe(p.positions);
    expect(g.getAttribute("normal").array).toBe(p.normals);
    expect((g.getAttribute("color") as THREE.InterleavedBufferAttribute).data.array).toBe(p.colors);
    expect(g.index!.array).toBe(p.index);
    // the shader's placing (the GPU reads a short as q / 32767) lands each corner where the pack says
    const uMin = new THREE.Vector3().fromArray(p.min);
    const uSize = new THREE.Vector3().fromArray(p.size);
    for (let v = 0; v < p.positions.length / 3; v++) {
      const cpu = place(p, v);
      for (let d = 0; d < 3; d++) expect(Math.abs(uMin.getComponent(d) + (p.positions[3 * v + d] / 32767 + 1) * 0.5 * uSize.getComponent(d) - cpu[d])).toBeLessThan(1e-4);
    }
    // the colour made linear as three would: sRGB 0.5 is linear 0.214
    const lin = (c: number) => (c < 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    expect(lin(p.colors[1] / 255)).toBeCloseTo(new THREE.Color().setRGB(p.colors[1] / 255, 0, 0, THREE.SRGBColorSpace).r, 5);
    // three's own shaders still have the places the preview's lines go in
    const m = previewMaterial({ uMin: { value: uMin }, uSize: { value: uSize } });
    const s = { vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader, uniforms: {} as Record<string, THREE.IUniform> };
    m.onBeforeCompile(s as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    expect(s.vertexShader).toContain("transformed = uMin + (transformed + 1.0) * 0.5 * uSize;");
    expect(s.vertexShader).toContain("vColor.rgb = mix(vColor.rgb / 12.92");
    expect(s.vertexShader).toContain("vMetal = aMetal;");
    expect(s.fragmentShader).toContain("metalnessFactor = max(metalnessFactor, vMetal * 0.9);");
    expect(s.uniforms.uMin.value).toBe(uMin);
    expect(s.uniforms.uSize.value).toBe(uSize);
  });
});

describe("a starting point's preview, made in its turn", () => {
  it("is put off when its card is no longer wanted, and not tried again once it could not be made", async () => {
    expect(await makeTemplatePack("shelf", () => false)).toBe("later");
    expect(await makeTemplatePack("blank")).toBeNull();
    let asked = 0;
    expect(await makeTemplatePack("blank", () => (asked++, true))).toBeNull();
    expect(asked).toBe(0);
  });
});

describe("a card's framing", () => {
  it("fits all of a design at every turn, and a flat wide one nearer than its ball would", () => {
    const pitch = THREE.MathUtils.degToRad(26);
    const cam = new THREE.PerspectiveCamera(28, 1.6, 0.01, 1e6);
    cam.up.set(0, 0, 1);
    for (const [sx, sy, sz] of [
      [200, 160, 20],
      [10, 10, 120],
      [300, 8, 8],
      [50, 50, 50],
    ]) {
      const d = fitDistance(Math.hypot(sx, sy) / 2, sz / 2, pitch, 1.6);
      let widest = 0;
      for (let k = 0; k < 36; k++) {
        const yaw = (k / 36) * Math.PI * 2;
        cam.position.set(d * Math.cos(pitch) * Math.cos(yaw), d * Math.cos(pitch) * Math.sin(yaw), d * Math.sin(pitch));
        cam.lookAt(0, 0, 0);
        cam.updateMatrixWorld();
        for (const x of [-sx / 2, sx / 2])
          for (const y of [-sy / 2, sy / 2])
            for (const z of [-sz / 2, sz / 2]) {
              const q = new THREE.Vector3(x, y, z).project(cam);
              widest = Math.max(widest, Math.abs(q.x), Math.abs(q.y));
            }
      }
      // never outside the view, and filling it at its widest turn
      expect(widest).toBeLessThanOrEqual(1.0001);
      expect(widest).toBeGreaterThan(0.85);
    }
    // a flat wide design: much nearer than the ball round it would put the camera
    const ball = Math.hypot(200, 160, 20) / 2 / Math.sin(THREE.MathUtils.degToRad(14));
    expect(fitDistance(Math.hypot(200, 160) / 2, 10, pitch, 1.6)).toBeLessThan(ball * 0.75);
  });
});
