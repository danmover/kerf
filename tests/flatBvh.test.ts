import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { MeshBVH, SAH, type MeshBVHOptions } from "three-mesh-bvh";
import { flatten, flattenInSlices, placeBox, type ShapeTree } from "../src/ui/viewport/render/flatBvh";

/** three-mesh-bvh's options, with `indirect` (in the library, missing from its types) */
const INDIRECT = { strategy: SAH, maxLeafTris: 1, indirect: true } as MeshBVHOptions;

/** A shape's own tree, built as the photoreal view's workers build it. */
function shapeTree(g: THREE.BufferGeometry): ShapeTree {
  const bvh = new MeshBVH(g.clone(), INDIRECT);
  const s = MeshBVH.serialize(bvh) as unknown as { roots: ArrayBuffer[]; indirectBuffer: Uint32Array | Uint16Array };
  expect(s.roots).toHaveLength(1);
  return { root: s.roots[0], indirect: s.indirectBuffer };
}

describe("one BVH from a BVH per shape (photoreal)", () => {
  it("finds the same first hit as a BVH built over the whole scene", () => {
    const shapes = [new THREE.SphereGeometry(3, 24, 12), new THREE.BoxGeometry(4, 2, 6, 3, 2, 4), new THREE.TorusGeometry(3, 1, 12, 32)];
    const trees = shapes.map(shapeTree);
    const rnd = (() => {
      let s = 7;
      return () => ((s = (s * 16807) % 2147483647) / 2147483647);
    })();
    // copies of the shapes, turned, moved, some scaled and one mirrored
    const copies: { shape: number; m: THREE.Matrix4 }[] = [];
    for (let i = 0; i < 40; i++) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rnd() * 6, rnd() * 6, rnd() * 6));
      const sc = i === 5 ? new THREE.Vector3(-1, 1, 1) : new THREE.Vector3(1, 1, 1).multiplyScalar(0.5 + rnd());
      copies.push({ shape: i % 3, m: new THREE.Matrix4().compose(new THREE.Vector3(rnd() * 60 - 30, rnd() * 60 - 30, rnd() * 20), q, sc) });
    }
    // the merged scene, the copies' triangles one after another in world space
    const pos: number[] = [];
    const idx: number[] = [];
    const placed = copies.map((c) => {
      const g = shapes[c.shape];
      const p = g.getAttribute("position");
      const v0 = pos.length / 3;
      const triStart = idx.length / 3;
      const v = new THREE.Vector3();
      for (let k = 0; k < p.count; k++) {
        v.fromBufferAttribute(p, k).applyMatrix4(c.m);
        pos.push(v.x, v.y, v.z);
      }
      for (const k of g.index!.array) idx.push(k + v0);
      return { tree: trees[c.shape], triStart, matrix: c.m.elements };
    });
    const merged = new THREE.BufferGeometry();
    merged.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    merged.setIndex(idx);
    const { root, indirect } = flatten(placed);
    const flat = MeshBVH.deserialize({ roots: [root], index: null, indirectBuffer: indirect } as unknown as Parameters<typeof MeshBVH.deserialize>[0], merged, { setIndex: false });
    const whole = new MeshBVH(merged.clone(), INDIRECT);
    let hits = 0;
    for (let i = 0; i < 400; i++) {
      const o = new THREE.Vector3(rnd() * 80 - 40, rnd() * 80 - 40, 40);
      const d = new THREE.Vector3(rnd() - 0.5, rnd() - 0.5, -1).normalize();
      const ray = new THREE.Ray(o, d);
      const a = flat.raycastFirst(ray, THREE.DoubleSide);
      const b = whole.raycastFirst(ray, THREE.DoubleSide);
      expect(!!a).toBe(!!b);
      if (a && b) {
        hits++;
        expect(a.distance).toBeCloseTo(b.distance, 4);
        expect(a.faceIndex).toBe(b.faceIndex);
      }
    }
    expect(hits).toBeGreaterThan(30);
    // every triangle is in the tree once
    expect([...indirect].sort((x, y) => x - y)).toEqual(Array.from({ length: idx.length / 3 }, (_, i) => i));
  });

  it("puts the same tree together a slice at a time, a large shape's nodes over several", async () => {
    // over 32768 nodes: a copy of it is written in runs
    const big = new THREE.SphereGeometry(3, 160, 120);
    const small = new THREE.BoxGeometry(1, 2, 3, 2, 2, 2);
    const trees = [shapeTree(big), shapeTree(small)];
    const tris = [big.index!.count / 3, small.index!.count / 3];
    let triStart = 0;
    const placed = [0, 1, 0, 1, 1].map((k, i) => {
      const m = new THREE.Matrix4().compose(new THREE.Vector3(i * 9, -i, i * 0.5), new THREE.Quaternion().setFromEuler(new THREE.Euler(i, 2 * i, 0.3)), new THREE.Vector3(1, i === 2 ? -1 : 1, 1));
      const p = { tree: trees[k], triStart, matrix: m.elements };
      triStart += tris[k];
      return p;
    });
    const once = flatten(placed);
    let checks = 0;
    const slices = await flattenInSlices(placed, async () => {
      checks++;
    });
    expect(checks).toBeGreaterThan(placed.length);
    expect(Buffer.from(slices.root).equals(Buffer.from(once.root))).toBe(true);
    expect(Array.from(slices.indirect)).toEqual(Array.from(once.indirect));
  });

  it("keeps a turned box round everything the box held", () => {
    const m = new THREE.Matrix4().compose(new THREE.Vector3(5, -2, 1), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 1.1, -0.7)), new THREE.Vector3(2, 1, 0.5));
    const out = new Float32Array(6);
    placeBox([-1, -2, -3, 1, 2, 3], m.elements, out, 0);
    const b = new THREE.Box3(new THREE.Vector3(...out.slice(0, 3)), new THREE.Vector3(...out.slice(3)));
    for (let k = 0; k < 8; k++) {
      const p = new THREE.Vector3(k & 1 ? 1 : -1, k & 2 ? 2 : -2, k & 4 ? 3 : -3).applyMatrix4(m);
      expect(b.containsPoint(p)).toBe(true);
    }
  });
});
