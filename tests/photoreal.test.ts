import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appearanceFor, Detail } from "../src/ui/viewport/render/appearance";
import { detailMaps, releaseDetailMaps, ROUGH_MAP_MEAN } from "../src/ui/viewport/render/detailTextures";
import { boxProjected, photoMaterial, threadMap, threadProjected } from "../src/ui/viewport/render/photoreal";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { threadCode } from "../src/kernel/threadMarks";

function frames(g: THREE.BufferGeometry) {
  const n = g.getAttribute("normal");
  const t = g.getAttribute("tangent");
  const out: { n: THREE.Vector3; t: THREE.Vector3; w: number }[] = [];
  for (let i = 0; i < n.count; i++) out.push({ n: new THREE.Vector3().fromBufferAttribute(n, i), t: new THREE.Vector3(t.getX(i), t.getY(i), t.getZ(i)), w: t.getW(i) });
  return out;
}

describe("photoreal geometry", () => {
  it("unrolls a mesh with UVs in tile units and a tangent frame at every vertex", () => {
    const box = new THREE.BoxGeometry(10, 20, 30);
    const g = boxProjected(box, 2)!;
    expect(g.getIndex()).toBeNull();
    expect(g.getAttribute("position").count).toBe(box.getIndex()!.count);
    for (const f of frames(g)) {
      expect(f.t.length()).toBeCloseTo(1, 5);
      expect(Math.abs(f.t.dot(f.n))).toBeLessThan(1e-5);
      expect(Math.abs(f.w)).toBe(1);
    }
    // a side facing +x maps y to u and z to v: 20 mm across is 10 tiles
    const pos = g.getAttribute("position");
    const uv = g.getAttribute("uv");
    const nor = g.getAttribute("normal");
    for (let i = 0; i < pos.count; i++)
      if (nor.getX(i) > 0.99) {
        expect(uv.getX(i)).toBeCloseTo(pos.getY(i) / 2, 5);
        expect(uv.getY(i)).toBeCloseTo(pos.getZ(i) / 2, 5);
      }
  });

  it("keeps the frame valid where smooth normals run along the projection axis", () => {
    // a sphere's smooth normals point every way, including straight along u
    const g = boxProjected(new THREE.SphereGeometry(5, 24, 16), 1)!;
    for (const f of frames(g)) {
      expect(Number.isFinite(f.t.x + f.t.y + f.t.z)).toBe(true);
      expect(f.t.length()).toBeCloseTo(1, 4);
      expect(Math.abs(f.t.dot(f.n))).toBeLessThan(1e-4);
      // the bitangent the path tracer rebuilds is never degenerate
      expect(new THREE.Vector3().crossVectors(f.n, f.t).length()).toBeGreaterThan(0.99);
    }
  });
});

/** A screw's stand-in: a cylinder along z (radius 3, 10 mm, pitch 1) marked as a thread, and a plain box beside it. */
function screw() {
  const cyl = new THREE.CylinderGeometry(3, 3, 10, 24, 4, true).rotateX(Math.PI / 2).translate(0, 0, 5);
  const code = threadCode({ k: 1, form: "iso", len: 10, pitch: 1 });
  const p = cyl.getAttribute("position");
  const thr = new Float32Array(p.count * 4);
  for (let i = 0; i < p.count; i++) {
    const a = Math.atan2(p.getY(i), p.getX(i));
    thr.set([code, p.getZ(i), Math.cos(a), Math.sin(a)], i * 4);
  }
  cyl.setAttribute("aThread", new THREE.BufferAttribute(thr, 4));
  const box = new THREE.BoxGeometry(4, 4, 4).translate(10, 0, 0);
  box.deleteAttribute("uv");
  box.setAttribute("aThread", new THREE.BufferAttribute(new Float32Array(box.getAttribute("position").count * 4), 4));
  cyl.deleteAttribute("uv");
  return { cyl, box, both: mergeGeometries([cyl, box])! };
}

describe("photoreal threads", () => {
  it("leaves a thread's faces out of the box projection and puts them in the thread's own copy", () => {
    const { cyl, box, both } = screw();
    expect(boxProjected(both, 1)!.getAttribute("position").count).toBe(box.getIndex()!.count);
    expect(threadProjected(both)!.getAttribute("position").count).toBe(cyl.getIndex()!.count);
    // a mesh with no thread has no thread copy, and one all thread has no box copy
    expect(threadProjected(box)).toBeNull();
    expect(boxProjected(cyl, 1)).toBeNull();
  });

  it("maps a thread by its turn and phase, with tangents along the turn and the bitangent up the axis", () => {
    const g = threadProjected(screw().cyl)!;
    const pos = g.getAttribute("position");
    const uv = g.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      // v is the phase in pitches: along the axis, and a pitch a turn
      expect(uv.getY(i) - uv.getX(i)).toBeCloseTo(pos.getZ(i), 4);
    }
    for (let f = 0; f < pos.count; f += 3) {
      // the turn does not jump across a face (the seam falls between faces)
      const us = [0, 1, 2].map((j) => uv.getX(f + j));
      expect(Math.max(...us) - Math.min(...us)).toBeLessThan(0.1);
    }
    for (const fr of frames(g)) {
      expect(fr.t.length()).toBeCloseTo(1, 4);
      expect(Math.abs(fr.t.dot(fr.n))).toBeLessThan(1e-4);
      expect(Math.abs(fr.w)).toBe(1);
      // the bitangent the path tracer rebuilds runs up the axis (+v at a fixed turn)
      const b = new THREE.Vector3().crossVectors(fr.n, fr.t).multiplyScalar(fr.w);
      expect(b.z).toBeGreaterThan(0.9);
    }
  });

  it("draws the ISO profile: flanks at 60 degrees, flat at crest and root", () => {
    const t = threadMap();
    const d = t.image.data as Uint8Array;
    const H = t.image.height;
    const ny = (v: number) => d[(Math.floor(v * H) * 4) * 4 + 1] / 127.5 - 1;
    const nz = (v: number) => d[(Math.floor(v * H) * 4) * 4 + 2] / 127.5 - 1;
    // rising flank leans back (-y), falling flank forward, flats face straight out
    expect(Math.atan2(-ny(0.25), nz(0.25)) * (180 / Math.PI)).toBeCloseTo(60, 0);
    expect(Math.atan2(ny(0.75), nz(0.75)) * (180 / Math.PI)).toBeCloseTo(60, 0);
    expect(ny(0.5)).toBeCloseTo(0, 1);
    expect(ny(0.02)).toBeCloseTo(0, 1);
    expect(threadMap()).toBe(t);
  });
});

describe("photoreal materials", () => {
  it("bakes tileable maps for every kind of surface detail", () => {
    for (const d of [Detail.Layers, Detail.Brushed, Detail.Grain, Detail.Peel, Detail.Weave, Detail.Wood, Detail.Machined]) {
      const m = detailMaps(d)!;
      expect(m, Detail[d]).toBeTruthy();
      expect(m.normal.image.width).toBe(256);
      expect(m.slope).toBeGreaterThan(0);
      expect(m.colorMean).toBeGreaterThan(0.3);
      expect(m.colorMean).toBeLessThanOrEqual(1);
      expect(detailMaps(d)).toBe(m);
    }
    expect(detailMaps(Detail.None)).toBeNull();
    expect(detailMaps(Detail.Weave)!.color).not.toBeNull();
    expect(detailMaps(Detail.Brushed)!.color).toBeNull();
  });

  it("matches the interactive look: same PBR values, detail as maps at the same scale", () => {
    const a = appearanceFor("PLA", "printed", "#2f6fe0");
    const { mat, tile } = photoMaterial(a);
    const maps = detailMaps(a.detail)!;
    expect(tile).toBeCloseTo(maps.cells * a.detailScale, 6);
    expect(mat.normalMap).toBe(maps.normal);
    expect(mat.normalScale.x).toBeCloseTo((a.detailAmp * maps.slope) / tile, 6);
    expect(mat.metalness).toBe(a.metalness);
    if (a.roughVar > 0) expect(mat.roughness).toBeCloseTo(Math.min(1, a.roughness / ROUGH_MAP_MEAN), 6);

    const glass = photoMaterial(appearanceFor("Acrylic", "clear", "#ffffff")).mat;
    expect(glass.transmission).toBe(1);
    expect(glass.side).toBe(THREE.DoubleSide);

    const metal = appearanceFor("Aluminum 6061", "brushed", "#c4c8ce");
    expect(photoMaterial(metal).mat.metalness).toBe(1);
  });
});

describe("photoreal recovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("starts off after a reload, so a GPU that hung in the path tracer isn't sent back in", async () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ photoreal: true, quality: "high" }), setItem: () => undefined, removeItem: () => undefined });
    vi.resetModules();
    const s = (await import("../src/app/settings")).useSettings.getState();
    expect(s.photoreal).toBe(false);
    expect(s.quality).toBe("high");
  });

  it("frees the detail maps' GPU copies and keeps the baked data for next time", () => {
    const m = detailMaps(Detail.Grain)!;
    let freed = 0;
    m.normal.addEventListener("dispose", () => freed++);
    m.rough.addEventListener("dispose", () => freed++);
    releaseDetailMaps();
    expect(freed).toBe(2);
    expect(detailMaps(Detail.Grain)).toBe(m);
    expect(m.normal.image.data.length).toBe(256 * 256 * 4);
  });
});
