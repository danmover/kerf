// The cables in the 3D view are built once for what they are built from. A design is read again at every edit and
// its wiring mostly comes back the same: building every cable again each time held the page for a good part of a
// second on a large harness. Each cable is kept while it is built from the same (the wiring tab draws the model
// view's cables and the rest), and those to build are built a few a frame.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../src/lang/evaluator";
import { buildHarness } from "../src/machine/harness/harness";
import type { RoutedWire } from "../src/machine/harness/route";
import type { WiringFindings } from "../src/machine/harness/clash";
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
    o.still();
    expect(o.size).toBe(h.wires.length);
    expect(o.waiting).toBe(0);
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
    // a part moved that a cable plugs into
    const on = h.wires[1].ends[0].partId;
    const moved = model.parts.map((p) => (p.id === on ? { ...p, xf: [...p.xf, { op: "translate", v: [1, 0, 0] }] } : p)) as typeof model.parts;
    expect(o.set(h, new Map([[id, run(id, 9)]]), moved)).toBe(true);
    // one that nothing of the wiring is on: nothing to do
    const used = new Set([...h.wires.flatMap((w) => w.ends.map((e) => e.partId)), ...h.sockets.map((x) => x.partId)]);
    const free = model.parts.find((p) => !used.has(p.id))!;
    const away = moved.map((p) => (p.id === free.id ? { ...p, xf: [...p.xf, { op: "translate", v: [0, 5, 0] }] } : p)) as typeof model.parts;
    expect(o.set(h, new Map([[id, run(id, 9)]]), away)).toBe(false);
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
    o.still();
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
    // a frame of the view: what is new made first, then the pieces placed (SceneController.frame)
    const frame = (at: number) => {
      o.prepare(at);
      o.tick(at);
    };
    const still = (frames: number) => {
      for (let i = 0; i < frames && !together(); i++) frame((t += 16));
    };
    frame(t);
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
    // a cable hovered: it draws itself, lit, while the rest stay drawn together; once no longer, it is copied back in
    o.setFocus(null, h.wires[0].id);
    expect(together()).toBeDefined();
    const lit = ownDraws();
    expect(lit).toBeGreaterThan(0);
    expect(lit).toBeLessThan(own);
    o.setFocus(null, null);
    for (let i = 0; i < 400 && ownDraws(); i++) frame((t += 16));
    expect(ownDraws()).toBe(0);
    expect(together()).toBeDefined();
    // a part moves: its plugs and cables follow it at once, each drawn by itself, while the rest stays drawn together
    // (the part with the fewest cables on it)
    const ends = new Map<string, number>();
    for (const w of h.wires) for (const e of w.ends) ends.set(e.partId, (ends.get(e.partId) ?? 0) + 1);
    const partId = [...ends].sort((x, y) => x[1] - y[1])[0][0];
    const moved = groups.get(partId)!;
    moved.position.x += 10;
    moved.updateMatrixWorld();
    frame((t += 16));
    expect(together()).toBeDefined();
    const apart = ownDraws();
    expect(apart).toBeGreaterThan(0);
    expect(apart).toBeLessThan(own);
    // moving on: the same ones
    moved.position.x += 10;
    moved.updateMatrixWorld();
    frame((t += 16));
    expect(ownDraws()).toBe(apart);
    // still a moment: copied back in where they are now, and all drawn together again
    const plug = h.wires.find((w) => w.ends.some((e) => e.partId === partId))!;
    let mark: THREE.Mesh | null = null;
    o.object.traverse((m) => {
      if (!mark && (m as THREE.Mesh).isMesh && m.userData.wire === plug.id && !m.userData.xray && m.visible && m.parent?.visible) mark = m as THREE.Mesh;
    });
    for (let i = 0; i < 400 && ownDraws(); i++) frame((t += 16));
    expect(ownDraws()).toBe(0);
    expect(together()).toBeDefined();
    // (a point of one of the pieces that moved, where it is now, is among those drawn together)
    expect(mark).not.toBeNull();
    const m0 = mark as unknown as THREE.Mesh;
    m0.updateWorldMatrix(true, false);
    const p0 = new THREE.Vector3().fromBufferAttribute(m0.geometry.getAttribute("position") as THREE.BufferAttribute, 0).applyMatrix4(m0.matrixWorld);
    const drawn = together()!.children.some((c) => {
      const pos = (c as THREE.Mesh).geometry.getAttribute("position");
      for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getX(i) - p0.x) < 1e-3 && Math.abs(pos.getY(i) - p0.y) < 1e-3 && Math.abs(pos.getZ(i) - p0.z) < 1e-3) return true;
      return false;
    });
    expect(drawn).toBe(true);
    o.dispose();
  });

  it("keep those drawn when more are asked for (the wiring tab), and build the others a few a frame, one wanted at once then", () => {
    const model = demo("printer");
    const o = new WiringOverlay(host());
    // a cable each time (in the view: as many as are built in a few milliseconds)
    o.buildNowMs = o.buildFrameMs = 0;
    const h = buildHarness(model);
    expect(h.wires.length).toBeGreaterThanOrEqual(5);
    const some = { ...h, wires: h.wires.filter((_, i) => i % 2 === 0) };
    expect(o.set(some, null, model.parts)).toBe(true);
    expect([o.size, o.waiting, o.busy()]).toEqual([some.wires.length, some.wires.length - 1, true]);
    // (asked again for the same meanwhile: they wait on)
    expect(o.set(some, null, model.parts)).toBe(false);
    expect(o.waiting).toBe(some.wires.length - 1);
    let t = performance.now();
    const frame = (at: number) => {
      o.prepare(at);
      o.tick(at);
    };
    for (let k = 1; k < some.wires.length; k++) frame((t += 16));
    expect(o.waiting).toBe(0);
    const meshes = () => {
      const m = new Map<string, THREE.Object3D[]>();
      o.object.traverse((x) => {
        if ((x as THREE.Mesh).isMesh && x.userData.wire && !x.userData.xray) m.set(x.userData.wire, [...(m.get(x.userData.wire) ?? []), x]);
      });
      return m;
    };
    const before = meshes();
    expect(before.size).toBe(some.wires.length);
    // every cable: those drawn stay as they are, and the others are built in turn
    expect(o.set(h, null, model.parts)).toBe(true);
    const others = h.wires.filter((_, i) => i % 2 === 1);
    expect([o.size, o.waiting]).toEqual([h.wires.length, others.length - 1]);
    const after = meshes();
    for (const [id, list] of before) expect(after.get(id)!.every((m, k) => m === list[k])).toBe(true);
    // the last in line, wanted at once (framed): built then
    const last = others[others.length - 1].id;
    expect(after.has(last)).toBe(false);
    expect(o.wireBox(last)).not.toBeNull();
    expect(meshes().has(last)).toBe(true);
    expect(o.waiting).toBe(others.length - 2);
    while (o.waiting) frame((t += 16));
    const all = meshes();
    expect(all.size).toBe(h.wires.length);
    // back to some (the wiring tab closed), and to all again: the others are kept aside meanwhile, and come back as they were
    expect(o.set(some, null, model.parts)).toBe(true);
    expect([o.size, meshes().size]).toEqual([some.wires.length, some.wires.length]);
    expect(o.set(h, null, model.parts)).toBe(true);
    expect([o.size, o.waiting]).toEqual([h.wires.length, 0]);
    const again = meshes();
    for (const [id, list] of all) expect(again.get(id)!.every((m, k) => m === list[k])).toBe(true);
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
  it("make the cable ties a part's at a time with the cables, not all in the router's answer", () => {
    const model = demo("printer");
    const o = new WiringOverlay(host());
    o.buildNowMs = 0;
    o.buildFrameMs = 0;
    const h = buildHarness(model);
    const routes = new Map(h.wires.slice(0, 3).map((w) => [w.id, run(w.id, 5)]));
    const parts = [...new Set(h.wires.flatMap((w) => w.ends.map((e) => e.partId)))].slice(0, 3);
    expect(parts.length).toBe(3);
    const findings = { ties: parts.map((part, i) => ({ at: [i * 10, 0, 5], dir: [1, 0, 0], part, wires: [h.wires[0].id], relief: false })) } as unknown as WiringFindings;
    const made = () => (o as unknown as { ties: unknown[] }).ties.length;
    expect(o.set(h, routes, model.parts, undefined, null, findings)).toBe(true);
    // one thing made in the answer's own turn (here a part's ties), the rest a frame at a time
    expect(made()).toBe(1);
    o.prepare(0);
    expect(made()).toBe(2);
    o.still();
    expect(made()).toBe(3);
    expect(o.waiting).toBe(0);
    // asked again from the same: nothing made again
    const kept = [...o.object.children];
    expect(o.set(h, routes, model.parts, undefined, null, findings)).toBe(false);
    expect(o.object.children.every((c, i) => c === kept[i])).toBe(true);
    o.dispose();
  });
});
