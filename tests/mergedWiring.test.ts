// The wiring drawn together while it is at rest (src/ui/viewport/wiring/merged.ts): each piece copied where it is
// into the mesh of its material, a few at a time, and nothing of the pieces themselves changed.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { MergedWiring } from "../src/ui/viewport/wiring/merged";

const plastic = new THREE.MeshStandardMaterial({ vertexColors: true });
const metal = new THREE.MeshStandardMaterial({ vertexColors: true });

/** a little triangle mesh with colours, placed at x in a group of its own */
function piece(x: number, mat: THREE.Material, root: THREE.Object3D): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));
  g.setIndex([0, 1, 2]);
  const group = new THREE.Group();
  group.position.set(x, 0, 0);
  // turned a quarter about z: its normal stays up, its first edge runs along y
  group.rotation.z = Math.PI / 2;
  const mesh = new THREE.Mesh(g, mat);
  group.add(mesh);
  root.add(group);
  return mesh;
}

describe("the wiring drawn together", () => {
  it("copies every piece where it is into one mesh for each material", () => {
    const root = new THREE.Group();
    root.position.set(0, 0, 5);
    const scene = new THREE.Scene();
    scene.add(root);
    const a = piece(10, plastic, root);
    const b = piece(20, plastic, root);
    const c = piece(30, metal, root);
    scene.updateMatrixWorld(true);
    const m = new MergedWiring();
    m.start([{ mesh: a, mat: plastic }, { mesh: b, mat: plastic }, { mesh: c, mat: metal }], root);
    expect(m.busy).toBe(true);
    expect(m.step(1000)).toBe(true);
    expect(m.whole).toBe(true);
    expect(m.draws).toBe(2);
    const [pm, mm] = m.group.children as THREE.Mesh[];
    expect(pm.material).toBe(plastic);
    expect(mm.material).toBe(metal);
    const pos = pm.geometry.getAttribute("position");
    expect(pos.count).toBe(6);
    // in the root's frame (its own z of 5 left out): b's second corner turned onto y, at x 20
    expect([pos.getX(4), pos.getY(4), pos.getZ(4)].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([20, 1, 0]);
    expect(Array.from(pm.geometry.index!.array)).toEqual([0, 1, 2, 3, 4, 5]);
    const nor = pm.geometry.getAttribute("normal");
    expect(nor.getZ(3)).toBeCloseTo(1);
    expect(pm.geometry.getAttribute("color").getY(4)).toBe(1);
    // bounds for the view's culling, and never picked (the pieces are)
    expect(pm.geometry.boundingBox!.max.x).toBeCloseTo(20);
    expect(pm.geometry.boundingSphere!.radius).toBeGreaterThan(4);
    const hits: THREE.Intersection[] = [];
    pm.raycast(new THREE.Raycaster(new THREE.Vector3(10, 0.2, 10), new THREE.Vector3(0, 0, -1)), hits);
    expect(hits).toHaveLength(0);
    // the pieces are as they were
    expect(a.geometry.getAttribute("position").getX(1)).toBe(1);
    m.clear();
    expect(m.whole).toBe(false);
    expect(m.draws).toBe(0);
  });

  it("copies a little at a time when it has to", () => {
    const root = new THREE.Group();
    const list = Array.from({ length: 50 }, (_, i) => ({ mesh: piece(i, plastic, root), mat: plastic as THREE.Material }));
    root.updateMatrixWorld(true);
    const m = new MergedWiring();
    m.start(list, root);
    // no time at all: a piece, nothing shown yet
    expect(m.step(0)).toBe(false);
    expect(m.whole).toBe(false);
    let calls = 1;
    while (calls < 100) {
      calls++;
      if (m.step(0)) break;
    }
    expect(m.whole).toBe(true);
    // a piece a step: the step with the last piece makes the mesh
    expect(calls).toBe(50);
    expect((m.group.children[0] as THREE.Mesh).geometry.getAttribute("position").count).toBe(150);
  });

  it("leaves out what moves, draws the rest as before, and copies it back in where it is once still", () => {
    const root = new THREE.Group();
    const a = piece(10, plastic, root);
    const b = piece(20, plastic, root);
    const c = piece(30, metal, root);
    root.updateMatrixWorld(true);
    const m = new MergedWiring();
    expect(m.leaveOut([a])).toBe(false);
    m.start([{ mesh: a, mat: plastic }, { mesh: b, mat: plastic }, { mesh: c, mat: metal }], root);
    m.step(1000);
    const [pm, mm] = m.group.children as THREE.Mesh[];
    expect(m.leaveOut([a])).toBe(true);
    expect(m.leftOut).toBe(true);
    // the plastic mesh draws b's triangle alone (still one draw), the metal one all it had
    expect(Array.from(pm.geometry.index!.array).slice(0, pm.geometry.drawRange.count)).toEqual([3, 4, 5]);
    expect(mm.geometry.drawRange.count).toBe(Infinity);
    expect(m.draws).toBe(2);
    // a moved 5 up, then still: copied back in where it is now, and every triangle drawn again
    a.parent!.position.y += 5;
    root.updateMatrixWorld(true);
    expect(m.takeBack(1000)).toBe("done");
    expect(m.leftOut).toBe(false);
    expect(Array.from(pm.geometry.index!.array)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(pm.geometry.drawRange.count).toBe(Infinity);
    const pos = pm.geometry.getAttribute("position");
    expect([pos.getX(0), pos.getY(0), pos.getX(3), pos.getY(3)].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([10, 5, 20, 0]);
    expect(pm.geometry.boundingBox!.max.y).toBeGreaterThanOrEqual(5);
    expect(pm.geometry.boundingSphere!.containsPoint(new THREE.Vector3(10, 5, 0))).toBe(true);
    // a piece made again with another number of points meanwhile is not the piece copied: all is copied anew
    m.leaveOut([b]);
    b.geometry = new THREE.BoxGeometry();
    expect(m.takeBack(1000)).toBe("lost");
  });
});
