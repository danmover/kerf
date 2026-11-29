// The cables in the 3D view are built once for what they are built from. A design is read again at every edit and
// its wiring mostly comes back the same: building every cable again each time held the page for a good part of a
// second on a large harness.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../src/lang/evaluator";
import { buildHarness } from "../src/machine/harness/harness";
import type { RoutedWire } from "../src/machine/harness/route";
import { WiringOverlay } from "../src/ui/viewport/wiring/overlay";

const demo = (name: string) => evaluate(readFileSync(join(__dirname, `../src/demos/${name}.kerf`), "utf8"));
const host = () => ({ partGroup: () => undefined, requestRender: () => undefined });
/** a route for a wire: a straight run between two points */
const run = (id: string, z: number): RoutedWire => ({ id, points: [[0, 0, z], [40, 0, z], [40, 30, z]], length: 70, through: 0, straight: false, r: 1 }) as RoutedWire;

describe("the cables in the 3D view", () => {
  it("are built once, and left as they are when asked to be built from the same again", () => {
    const model = demo("printer");
    const o = new WiringOverlay(host());
    const h = buildHarness(model);
    const routes = new Map(h.wires.slice(0, 3).map((w) => [w.id, run(w.id, 5)]));
    expect(o.set(h, routes, model.parts)).toBe(true);
    expect(o.size).toBe(h.wires.length);
    const cables = [...o.object.children];
    // the design read again: another harness and other routes, saying the same
    const again = buildHarness(demo("printer"));
    expect(again).not.toBe(h);
    expect(o.set(again, new Map([...routes].map(([id, r]) => [id, { ...r, points: r.points.map((p) => [...p]) as RoutedWire["points"] }])), demo("printer").parts)).toBe(false);
    expect(o.object.children).toEqual(cables);
    expect(o.object.children.every((c, i) => c === cables[i])).toBe(true);
    o.dispose();
  });

  it("are built again when a route, a part's place, or the harness changes", () => {
    const model = demo("printer");
    const o = new WiringOverlay(host());
    const h = buildHarness(model);
    const id = h.wires[0].id;
    expect(o.set(h, new Map([[id, run(id, 5)]]), model.parts)).toBe(true);
    // a route that goes another way
    expect(o.set(h, new Map([[id, run(id, 9)]]), model.parts)).toBe(true);
    expect(o.set(h, new Map([[id, run(id, 9)]]), model.parts)).toBe(false);
    // a part moved
    const moved = model.parts.map((p, i) => (i === 0 ? { ...p, xf: [...p.xf, { kind: "translate", v: [1, 0, 0] }] } : p)) as typeof model.parts;
    expect(o.set(h, new Map([[id, run(id, 9)]]), moved)).toBe(true);
    // a wire fewer
    expect(o.set({ ...h, wires: h.wires.slice(1) }, new Map(), moved)).toBe(true);
    expect(o.size).toBe(h.wires.length - 1);
    o.dispose();
  });

  it("are drawn together while none of them moves and every cable looks alike, and each by itself again otherwise", () => {
    const model = demo("printer");
    const groups = new Map<string, THREE.Group>();
    const partGroup = (id: string) => {
      let g = groups.get(id);
      if (!g) groups.set(id, (g = new THREE.Group()));
      return g;
    };
    const o = new WiringOverlay({ partGroup, requestRender: () => undefined });
    const h = buildHarness(model);
    o.set(h, null, model.parts);
    const together = () => o.object.children.find((c) => c.name === "wiring drawn together") as THREE.Group | undefined;
    /** the cables' and plugs' meshes drawn each by itself (shown, and all they are in shown) */
    const ownDraws = () => {
      let n = 0;
      o.object.traverseVisible((m) => {
        if ((m as THREE.Mesh).isMesh && m.userData.wire && !m.userData.xray) n++;
      });
      return n;
    };
    let t = performance.now();
    const still = (frames: number) => {
      for (let i = 0; i < frames && !together(); i++) o.tick((t += 16));
    };
    o.tick(t);
    const own = ownDraws();
    expect(own).toBeGreaterThan(h.wires.length);
    still(400);
    const g = together();
    expect(g).toBeDefined();
    // a mesh for each material (cables, plastic, metal) in place of all of theirs
    expect(g!.children.length).toBeLessThanOrEqual(3);
    expect(ownDraws()).toBe(0);
    // and every cable is still there to be picked
    const cable = (() => {
      let c: THREE.Mesh | null = null;
      o.object.traverse((m) => {
        if (!c && (m as THREE.Mesh).isMesh && m.userData.wire && m.userData.end === undefined && !m.userData.xray) c = m as THREE.Mesh;
      });
      return c as THREE.Mesh | null;
    })();
    expect(cable).not.toBeNull();
    const p = new THREE.Vector3().fromBufferAttribute(cable!.geometry.getAttribute("position") as THREE.BufferAttribute, 0).applyMatrix4(cable!.matrixWorld);
    const n = new THREE.Vector3().fromBufferAttribute(cable!.geometry.getAttribute("normal") as THREE.BufferAttribute, 0).transformDirection(cable!.matrixWorld);
    const ray = new THREE.Raycaster(p.clone().addScaledVector(n, 0.5), n.clone().negate());
    expect(o.hitTest(ray)?.wire).toBeTruthy();
    // a cable picked: each draws itself, the picked one standing out
    o.setFocus(h.wires[0].id, null);
    expect(together()).toBeUndefined();
    expect(ownDraws()).toBe(own);
    o.setFocus(null, null);
    still(400);
    expect(together()).toBeDefined();
    // a part moves: its plugs and cables follow it at once, each drawn by itself
    const moved = groups.get(h.wires[0].ends[0].partId)!;
    moved.position.x += 10;
    moved.updateMatrixWorld();
    o.tick((t += 16));
    expect(together()).toBeUndefined();
    expect(ownDraws()).toBe(own);
    o.dispose();
  });

  it("are built again after the view let go of them", () => {
    const model = demo("printer");
    const o = new WiringOverlay(host());
    const h = buildHarness(model);
    expect(o.set(h, null, model.parts)).toBe(true);
    o.dispose();
    expect(o.size).toBe(0);
    expect(o.set(h, null, model.parts)).toBe(true);
    expect(o.size).toBe(h.wires.length);
    o.dispose();
  });
});
