// What picking reads off a part's mesh (ui/viewport/edgeFacts.ts): edge shapes, ridges and valleys, the edges a
// fillet runs on to, loops round faces, edges like each other, and faces' areas and outlines. On real solids from the
// kernel.

import { beforeAll, describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { buildPart, meshShape, type MeshData } from "../src/kernel/build";
import * as THREE from "three";
import { bendOf, edgeAt, edgeNearPoint, edgesOfMesh, faceAt, faceFact, faceOutline, flatFaceAt, loopOf, outwardOf, similarEdges, tangentChain, type EdgeFact } from "../src/ui/viewport/edgeFacts";
import { initKernel } from "./helpers/kernel";

const meshOf = (body: string): MeshData => {
  const model = evaluate(`design "t"\npart p {\n${body}\n}\n`);
  expect(model.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return meshShape(buildPart(model.parts[0].recipe), "final");
};
/** the edge through a point */
const edgeThrough = (d: MeshData, x: number, y: number, z: number): EdgeFact => {
  const e = edgesOfMesh(d).find((q) => q.mid.distanceTo({ x, y, z } as never) < 1e-3);
  if (!e) throw new Error(`no edge with its middle at ${x}, ${y}, ${z}`);
  return e;
};

describe("edges and faces read off a part's mesh", () => {
  beforeAll(() => initKernel(), 60_000);

  it("reads a block's edges: lines 20 long, all ridges, a loop of four round a face, all twelve alike", () => {
    const d = meshOf("body box(20, 20, 20)");
    const edges = edgesOfMesh(d);
    expect(edges).toHaveLength(12);
    for (const e of edges) {
      expect(e.shape).toBe("line");
      expect(e.length).toBeCloseTo(20, 4);
      expect(bendOf(d, e).bend).toBe("convex");
      expect(bendOf(d, e).faces).toHaveLength(2);
      expect(tangentChain(d, e)).toEqual([]);
    }
    // the top edge at the front: its loop round the top face, and round the front face
    const top = edgeThrough(d, 0, -10, 20);
    const [f1, f2] = bendOf(d, top).faces;
    for (const f of [f1, f2]) {
      const loop = loopOf(d, top, f);
      expect(loop).toHaveLength(4);
      expect(new Set(loop.map((e) => e.index)).size).toBe(4);
    }
    expect(similarEdges(d, top)).toHaveLength(12);
    expect(edgeAt(d, top.first)).toBe(top);
  });

  it("tells a valley from a ridge", () => {
    // a step cut out of the top: the inside corner of the step is a valley
    const d = meshOf("body box(30, 20, 10)\ncut box(15, 20, 5, at: (7.5, 0, 5))");
    const valley = edgeThrough(d, 0, 0, 5);
    expect(valley.shape).toBe("line");
    expect(bendOf(d, valley).bend).toBe("concave");
    expect(bendOf(d, edgeThrough(d, 15, 0, 5)).bend).toBe("convex");
    // the way out of the solid from each: up and out of the ridge, up and back over the valley's open corner
    const out = (e: EdgeFact) => outwardOf(d, e)!.toArray().map((x) => Math.round(x * 1000) / 1000);
    expect(out(edgeThrough(d, 15, 0, 5))).toEqual([0.707, 0, 0.707]);
    expect(out(valley)).toEqual([0.707, 0, 0.707]);
    expect(out(edgeThrough(d, -15, 0, 10))).toEqual([-0.707, 0, 0.707]);
    // across each face from the ridge at the step's foot: in along the lower top, down the right side
    const b = bendOf(d, edgeThrough(d, 15, 0, 5));
    const r3 = (v: { toArray(): number[] }) => v.toArray().map((x) => Math.round(x * 1000) / 1000 + 0);
    const pairs = b.normals!.map((n, i) => [r3(n), r3(b.across![i])]);
    expect(pairs).toEqual(
      expect.arrayContaining([
        [
          [0, 0, 1],
          [-1, 0, 0],
        ],
        [
          [1, 0, 0],
          [0, 0, -1],
        ],
      ]),
    );
    // edges like the valley: only itself (the other 20 long edges are ridges)
    expect(similarEdges(d, valley).map((e) => e.index)).toEqual([valley.index]);
  });

  it("follows a fillet's run round tangent corners, and reads arcs and holes", () => {
    const d = meshOf('body box(40, 30, 10)\nfillet(5, edges: "vertical")\ncut cylinder(d: 8, h: 30, at: (0, 0, -10))');
    // a straight top edge carries on through the four rounded corners: the whole top outline but itself
    const side = edgeThrough(d, 0, -15, 10);
    const run = tangentChain(d, side);
    expect(run).toHaveLength(7);
    expect(run.filter((e) => e.shape === "arc")).toHaveLength(4);
    for (const a of run.filter((e) => e.shape === "arc")) expect(a.radius).toBeCloseTo(5, 2);
    // the hole's rim on top: a circle, a ridge, and a loop of its own
    const rim = edgesOfMesh(d).find((e) => e.shape === "circle" && Math.abs(e.center!.z - 10) < 1e-3)!;
    expect(rim.radius).toBeCloseTo(4, 2);
    expect(bendOf(d, rim).bend).toBe("convex");
    expect(loopOf(d, rim)).toEqual([rim]);
    expect(similarEdges(d, rim).length).toBe(2);
    // where a rounded corner runs on flat into a side the faces meet without a crease, however coarse the mesh
    for (const m of [d, meshShape(buildPart(evaluate('design "t"\npart p {\nbody box(40, 30, 10)\nfillet(5, edges: "vertical")\n}\n').parts[0].recipe), "preview")]) {
      expect(bendOf(m, edgeThrough(m, 15, 15, 5)).bend).toBe("smooth");
      expect(bendOf(m, edgeThrough(m, 20, 10, 5)).bend).toBe("smooth");
      expect(bendOf(m, edgeThrough(m, 0, -15, 10)).bend).toBe("convex");
    }
  });

  it("reads a face's area, flatness, facing, a point on it and its outline", () => {
    const d = meshOf("body box(40, 30, 10)\ncut cylinder(d: 8, h: 30, at: (0, 0, -10))");
    const F = d.faceGroups!;
    const faces = Array.from({ length: F.length / 3 }, (_, i) => faceFact(d, i)!);
    const top = faces.find((f) => f.flat && f.normal.z > 0.999)!;
    expect(top.area).toBeCloseTo(40 * 30 - Math.PI * 16, 0);
    // its middle is in the hole: the point found is on the face, out of the hole
    expect(top.inside.z).toBeCloseTo(10, 4);
    // (the hole's rim is a polygon in the mesh, its sides a little inside the circle)
    expect(Math.hypot(top.inside.x, top.inside.y)).toBeGreaterThan(3.9);
    const bore = faces.find((f) => !f.flat)!;
    expect(bore.area).toBeCloseTo(Math.PI * 8 * 10, -1);
    expect(faceAt(d, top.start)).toBe(top);
    // the outline: the rectangle's four sides and the rim, as pairs of points, all on the top
    const o = faceOutline(d, top.index);
    let len = 0;
    for (let i = 0; i + 5 < o.length; i += 6) {
      expect(o[i + 2]).toBeCloseTo(10, 4);
      len += Math.hypot(o[i + 3] - o[i], o[i + 4] - o[i + 1], o[i + 5] - o[i + 2]);
    }
    expect(len).toBeCloseTo(2 * (40 + 30) + Math.PI * 8, 0);
  });

  it("finds the flat face a point lies on, facing the way given, a hole's own or a step's", () => {
    const d = meshOf("body box(60, 40, 10)\n  add box(20, 40, 6, at: (20, 0, 10))\n  cut hole(M3, through: true, at: (-12, 0, 10), dir: -Z)");
    const top = flatFaceAt(d, new THREE.Vector3(-20, 5, 10), new THREE.Vector3(0, 0, 1))!;
    expect(top.normal.z).toBeCloseTo(1, 6);
    expect(top.inside.z).toBeCloseTo(10, 4);
    // the step's top is another face, higher up
    const step = flatFaceAt(d, new THREE.Vector3(20, 5, 16), new THREE.Vector3(0, 0, 1))!;
    expect(step.index).not.toBe(top.index);
    expect(step.inside.z).toBeCloseTo(16, 4);
    // a point a little off the face (as a spot put on a grid may be) still finds it; one well off, or facing the other
    // way, or over the hole, does not
    expect(flatFaceAt(d, new THREE.Vector3(-20, 5, 10.2), new THREE.Vector3(0, 0, 1))?.index).toBe(top.index);
    expect(flatFaceAt(d, new THREE.Vector3(-20, 5, 12), new THREE.Vector3(0, 0, 1))).toBeNull();
    expect(flatFaceAt(d, new THREE.Vector3(-20, 5, 10), new THREE.Vector3(0, 0, -1))).toBeNull();
    expect(flatFaceAt(d, new THREE.Vector3(-12, 0, 10), new THREE.Vector3(0, 0, 1))).toBeNull();
  });

  it("finds the edge nearest a point, and the way across the face clicked from it, turning round a curved edge", () => {
    const r = (x: number) => Math.round(x * 1000) / 1000 + 0;
    // a plate's top edge at the front, clicked on the top just behind it, and on the front just below it
    const d = meshOf("body box(60, 40, 10)");
    const onTop = edgeNearPoint(d, new THREE.Vector3(24, -19.5, 10), new THREE.Vector3(0, 0, 1))!;
    expect(onTop.at.toArray().map(r)).toEqual([24, -20, 10]);
    expect(onTop.across.toArray().map(r)).toEqual([0, 1, 0]);
    const onFront = edgeNearPoint(d, new THREE.Vector3(24, -20, 9.6), new THREE.Vector3(0, -1, 0))!;
    expect(onFront.at.toArray().map(r)).toEqual([24, -20, 10]);
    expect(onFront.across.toArray().map(r)).toEqual([0, 0, -1]);
    // a peg's top rim, clicked on its top: towards its axis, wherever round the rim
    const c = meshOf("body cylinder(d: 12, h: 24)");
    for (const a of [1, 2.5, 4]) {
      const e = edgeNearPoint(c, new THREE.Vector3(Math.cos(a) * 5.8, Math.sin(a) * 5.8, 24), new THREE.Vector3(0, 0, 1))!;
      expect(e.at.z).toBeCloseTo(24, 4);
      expect(e.across.dot(new THREE.Vector3(-Math.cos(a), -Math.sin(a), 0))).toBeGreaterThan(0.98);
    }
  });
});
