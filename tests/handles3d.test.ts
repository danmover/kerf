// The 3D handles (ui/viewport/HandlesLayer.tsx): their arithmetic, the turns they write, what a drag catches on and
// the parts it runs into.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { axisParam, evalTyped, mmPerPx, planePoint, rayRing, raySegment, ringAngle, snapAngle, snapValue, stepFor, ticksAlong, turnCommand, typedKey, wrapAngle, basisOf } from "../src/app/handleMath";
import { evaluate } from "../src/lang/evaluator";
import { applyQuick, type QuickCommand } from "../src/core/quickCommands";
import { catchesAlong, gapFinder, levelsAlong, lineUpsOf, nearestParts, type DragPart } from "../src/ui/viewport/dragSnaps";
import { ClashWatch, clashReady } from "../src/ui/viewport/dragClash";
import type { MeshData } from "../src/kernel/build";

const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);
const ray = (o: [number, number, number], d: [number, number, number]) => new THREE.Ray(new THREE.Vector3(...o), new THREE.Vector3(...d).normalize());

describe("handle arithmetic", () => {
  it("sizes handles by the millimetres a pixel covers where they are", () => {
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    cam.position.set(0, 0, 100);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    expect(mmPerPx(cam, 1000, new THREE.Vector3(0, 0, 0))).toBeCloseTo((200 * Math.tan((25 * Math.PI) / 180)) / 1000, 6);
    // off to the side, the same depth gives the same size
    expect(mmPerPx(cam, 1000, new THREE.Vector3(40, 0, 0))).toBeCloseTo(mmPerPx(cam, 1000, new THREE.Vector3(0, 0, 0)), 9);
  });

  it("finds how near a ray comes to a shaft and a ring", () => {
    const s = raySegment(ray([0, 0, 10], [0, 0, -1]), new THREE.Vector3(-5, 1, 0), new THREE.Vector3(5, 1, 0));
    expect(s.dist).toBeCloseTo(1, 6);
    expect(s.t).toBeCloseTo(0.5, 6);
    const r = rayRing(ray([10, 0, 10], [0, 0, -1]), new THREE.Vector3(), Z, 10, new THREE.Vector3(0, -50, 50));
    expect(r.dist).toBeLessThan(0.01);
    expect(r.point.distanceTo(new THREE.Vector3(10, 0, 0))).toBeLessThan(0.01);
  });

  it("reads where along an axis, on a plane and round a ring the pointer is", () => {
    expect(axisParam(ray([5, -10, 0], [0, 1, 0]), new THREE.Vector3(), X)).toBeCloseTo(5, 6);
    // looking along the axis gives nothing
    expect(axisParam(ray([0, 0, 0], [1, 0, 0]), new THREE.Vector3(), X)).toBeNull();
    expect(planePoint(ray([3, 4, 10], [0, 0, -1]), new THREE.Vector3(), Z)!.toArray()).toEqual([3, 4, 0]);
    expect(planePoint(ray([3, 4, 10], [0, 0, 1]), new THREE.Vector3(), Z)).toBeNull();
    const { u, v } = basisOf(Z);
    const at = (p: THREE.Vector3) => ringAngle(ray([p.x, p.y, 10], [0, 0, -1]), new THREE.Vector3(), Z, u, v);
    expect(at(u.clone().multiplyScalar(7))).toBeCloseTo(0, 6);
    expect(at(v.clone().multiplyScalar(7))).toBeCloseTo(Math.PI / 2, 6);
    // a ring seen edge on gives nothing
    expect(ringAngle(ray([0, -50, 1], [0, 1, 0]), new THREE.Vector3(), Z, u, v)).toBeNull();
    expect(wrapAngle((3 * Math.PI) / 2)).toBeCloseTo(-Math.PI / 2, 9);
  });

  it("snaps to steps, catches and angles", () => {
    expect(snapValue(12.3, 5, "step").value).toBe(10);
    expect(snapValue(12.3, 5, "fine").value).toBe(12.5);
    expect(snapValue(12.3456, 5, "free").value).toBe(12.346);
    expect(snapValue(0.29, 0.1, "step").value).toBe(0.3);
    const c = { value: 12.9, what: "face level with Base's face" };
    expect(snapValue(12.3, 5, "step", [c], 1)).toEqual({ value: 12.9, caught: c });
    expect(snapValue(12.3, 5, "step", [c], 0.5).caught).toBeNull();
    // Shift and Ctrl drags pass catches by
    expect(snapValue(12.3, 5, "fine", [c], 1).caught).toBeNull();
    // steps counted from somewhere else (a part a move nears, 2.4 on): 12.4 and 11.9, not 10 and 12
    expect(snapValue(12, 5, "step", [], 0, 2.4).value).toBe(12.4);
    expect(snapValue(12, 5, "fine", [], 0, 2.4).value).toBe(11.9);
    expect(snapAngle(37, "step")).toBe(30);
    expect(snapAngle(37.4, "fine")).toBe(37);
    expect(snapAngle(37.04, "free")).toBe(37);
    expect(stepFor(1)).toBe(5);
    expect(stepFor(0.1)).toBe(0.5);
    expect(stepFor(0.001)).toBe(0.1);
    const ticks = ticksAlong(0, 10, 1);
    expect(ticks).toHaveLength(11);
    expect(ticks.filter((t) => t.major).map((t) => t.at)).toEqual([0, 5, 10]);
    expect(ticksAlong(0, 1000, 1).length).toBeLessThanOrEqual(60);
  });

  it("reads values typed while dragging", () => {
    expect(evalTyped("40/2 + 3")).toBe(23);
    expect(evalTyped("2*(5+1)")).toBe(12);
    expect(evalTyped("-3")).toBe(-3);
    expect(evalTyped("12.5 mm")).toBe(12.5);
    expect(evalTyped("45°")).toBe(45);
    expect(evalTyped("w/2 + 3", { w: 10 })).toBe(8);
    for (const bad of ["", "abc", "2 +", "1/0", "(2"]) expect(evalTyped(bad)).toBeNull();
    expect(typedKey("1", "2")).toBe("12");
    expect(typedKey("12", "Backspace")).toBe("1");
    expect(typedKey("", "a")).toBeNull();
  });
});

const SRC = `design "Turns"
part lid {
  body box(40, 30, 3, at: (0, 0, 20))
}
`;

describe("turns the rings write", () => {
  const model = evaluate(SRC);
  const turn = (cmd: QuickCommand) => {
    const r = applyQuick({ ...cmd, target: "lid" } as QuickCommand, { src: SRC, model, target: "lid" });
    if (!r.ok) throw new Error(r.why);
    expect(evaluate(r.src).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    return r.src;
  };

  it("comes to one turn about X, Y or Z, or about the way the turns come to", () => {
    const P = new THREE.Vector3(1, 2, 3);
    expect(turnCommand([{ W: X, deg: 90 }], P)).toEqual({ k: "rotate", angle: 90, axis: 0, pivot: [1, 2, 3] });
    expect(turnCommand([{ W: Y, deg: -30 }], P)).toEqual({ k: "rotate", angle: -30, axis: 1, pivot: [1, 2, 3] });
    expect(turnCommand([{ W: X, deg: 90 }, { W: X, deg: -90 }], P)).toBeNull();
    // 90 about X then 90 about Z: a third of a turn about the cube's diagonal
    const both = turnCommand([{ W: X, deg: 90 }, { W: Z, deg: 90 }], P);
    expect(both).toMatchObject({ k: "rotate", angle: 120 });
    const dir = (both as { dir: number[] }).dir;
    for (const c of dir) expect(c).toBeCloseTo(1 / Math.sqrt(3), 5);
  });

  it("turns a part about a pivot, which stays where it is", () => {
    // about X through the lid's middle: what turning it in place gives
    const mid = turn({ k: "rotate", angle: 90, axis: 0, pivot: [0, 0, 21.5] });
    expect(mid).toContain("rotate: (90, 0, 0)");
    expect(mid).toMatch(/at: \(0, 21\.5, 21\.5\)/);
    // a quarter turn about Z through its corner at (20, 15): the corner stays, the rest swings round it
    const corner = turn({ k: "rotate", angle: 90, axis: 2, pivot: [20, 15, 0] });
    expect(corner).toContain("rotate: (0, 0, 90)");
    expect(corner).toMatch(/at: \(35, -5, 0\)/);
    // the same, given as a way to turn about
    expect(turn({ k: "rotate", angle: 90, axis: 2, dir: [0, 0, 1], pivot: [20, 15, 0] })).toBe(corner);
  });

  it("writes turns about a slanted way in Kerf's rotate order", () => {
    const cmd = turnCommand([{ W: X, deg: 90 }, { W: Z, deg: 90 }], new THREE.Vector3(0, 0, 21.5))!;
    const src = turn(cmd);
    expect(src).toContain("rotate: (90, 0, 90)");
    // the pivot (the lid's middle) stays: its middle was at (0, 0, 21.5) and the turn takes (0, 0, 21.5) to (21.5, 0,
    // 0)
    expect(src).toMatch(/at: \(-21\.5, 0, 21\.5\)/);
  });
});

/** A box's mesh as the kernel hands it over, a face group per side, with a round edge on top (a hole's rim). */
function boxData(w: number, d: number, h: number, rim = 0): MeshData {
  const g = new THREE.BoxGeometry(w, d, h);
  const faceGroups = new Int32Array(g.groups.flatMap((gr, i) => [gr.start, gr.count, i]));
  const pts: number[] = [];
  const n = 24;
  for (let i = 0; i < n && rim > 0; i++) {
    const a = (i / n) * Math.PI * 2;
    const b = ((i + 1) / n) * Math.PI * 2;
    pts.push(rim * Math.cos(a), rim * Math.sin(a), h / 2, rim * Math.cos(b), rim * Math.sin(b), h / 2);
  }
  return {
    positions: new Float32Array(g.getAttribute("position").array),
    normals: new Float32Array(g.getAttribute("normal").array),
    indices: new Uint32Array(g.index!.array),
    edges: new Float32Array(pts),
    faceGroups,
    edgeGroups: new Int32Array(rim > 0 ? [0, pts.length / 3, 0] : []),
  };
}

function part(label: string, data: MeshData, at: [number, number, number]): DragPart {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  g.setIndex(new THREE.BufferAttribute(data.indices, 1));
  const mesh = new THREE.Mesh(g);
  mesh.position.set(...at);
  mesh.updateMatrixWorld(true);
  return { mesh, data, label };
}

describe("what a drag catches on", () => {
  it("brings faces, middles and rims level with the parts round", () => {
    const a = part("A", boxData(10, 10, 10, 2.5), [0, 0, 0]);
    const b = part("B", boxData(10, 10, 10, 2.5), [0, 0, 20]);
    const out = catchesAlong([a], [b], Z);
    const at = (v: number) => out.filter((c) => Math.abs(c.value - v) < 1e-6).map((c) => c.what);
    // A's top on B's bottom: said by the ways they face, the faces before the boxes' sides
    expect(at(10)).toEqual(["top level with B's bottom"]);
    expect(at(20)).toContain("top level with B's top");
    expect(at(20)).toContain("middle level with B's middle");
    expect(at(20)).toContain("rim level with B's Ø5.0 rim");
    expect(at(30).length).toBeGreaterThan(0);
    // sorted, for the nearest to be found quickly
    expect(out.map((c) => c.value)).toEqual([...out.map((c) => c.value)].sort((x, y) => x - y));
  });

  it("brings a pushed face level with the flat faces of its own part and of the parts round", () => {
    const a = part("A", boxData(10, 10, 10), [0, 0, 0]);
    const b = part("B", boxData(10, 10, 14), [20, 0, 2]);
    // A's top, at z 5, pushed up or pulled down
    const out = levelsAlong(new THREE.Vector3(0, 0, 5), [a, b], Z);
    const at = (v: number) => out.filter((c) => Math.abs(c.value - v) < 1e-6).map((c) => c.what);
    // B's top is at 9, A's own bottom (and B's) at -5
    expect(at(4)).toEqual(["level with B's top"]);
    expect(at(-10)).toEqual(["level with A's bottom", "level with B's bottom"]);
    // where it is now is not a catch
    expect(at(0)).toEqual([]);
  });

  it("lines a hole up with the rims of its own part and of the parts round, and with their middles", () => {
    const a = part("A", boxData(10, 10, 10, 2.5), [0, 0, 0]);
    const b = part("B", boxData(10, 10, 10, 2.5), [30, 0, 20]);
    const out = lineUpsOf(a, [b]);
    const rims = out.filter((x) => x.r > 0);
    expect(rims.map((x) => x.what)).toEqual(["A's Ø5.0 rim", "B's Ø5.0 rim"]);
    // where B's rim is in the world, and the way it faces
    expect(rims[1].c.x).toBeCloseTo(30, 6);
    expect(Math.abs(rims[1].n!.z)).toBeCloseTo(1, 6);
    // B's middle, any way; not A's own (its face's middle stands for it)
    expect(out.filter((x) => x.r === 0).map((x) => [x.what, ...x.c.toArray()])).toEqual([["B's middle", 30, 0, 20]]);
  });

  it("tells the gap to the nearest part in line along the way a part moves, between flat faces", () => {
    const a = part("A", boxData(10, 10, 10), [0, 0, 0]);
    const b = part("B", boxData(10, 10, 10), [30, 2, 0]);
    const c = part("C", boxData(10, 10, 10), [0, 40, 0]);
    const gap = gapFinder([a], [b, c]);
    const g = gap(0, new THREE.Vector3(0, 0, 0))!;
    expect(g.gap).toBeCloseTo(20, 9);
    expect(g.label).toBe("B");
    // its ends: on A's side and B's, in the middle of where they overlap across
    expect(g.a.toArray()).toEqual([5, 1, 0]);
    expect(g.b.toArray()).toEqual([25, 1, 0]);
    expect(g.side).toBe(1);
    // moved 5 along X, it is 15 from B; along Y, 30 from C; moved past B, in it, none
    expect(gap(0, new THREE.Vector3(5, 0, 0))!.gap).toBeCloseTo(15, 9);
    expect(gap(1, new THREE.Vector3(0, 0, 0))).toMatchObject({ gap: 30, label: "C", side: 1 });
    // A beyond B, it lies the other way
    expect(gapFinder([b], [a])(0, new THREE.Vector3())).toMatchObject({ gap: 20, label: "A", side: -1 });
    expect(gap(0, new THREE.Vector3(22, 0, 0))).toBeNull();
    // nothing in line along Z
    expect(gap(2, new THREE.Vector3(0, 0, 0))).toBeNull();
    // a part whose box's side is not a face of it (nothing known of its faces) gives none
    expect(gapFinder([a], [{ mesh: b.mesh, label: "Ball" }])(0, new THREE.Vector3())).toBeNull();
  });

  it("looks at the nearest parts first", () => {
    const a = part("A", boxData(10, 10, 10), [0, 0, 0]);
    const far = part("far", boxData(10, 10, 10), [200, 0, 0]);
    const near = part("near", boxData(10, 10, 10), [20, 0, 0]);
    expect(nearestParts([a], [a, far, near], 1).map((p) => p.label)).toEqual(["near"]);
  });
});

describe("parts a drag runs into", () => {
  const box = (w: number, at: [number, number, number]) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, w, w));
    m.position.set(...at);
    m.updateMatrixWorld(true);
    return m;
  };
  const settle = (c: ClashWatch) => {
    for (let i = 0; i < 100 && (c.busy || i === 0); i++) c.work(1000);
    return c.clashing;
  };

  it("shows a part driven into another, not one resting against it or one that was in it from the start", async () => {
    expect(await clashReady()).toBe(true);
    const a = box(10, [0, 0, 0]);
    // B's side against A's: touching, flush
    const b = box(20, [15, 0, 0]);
    // C was in A where the drag began (a screw in its hole)
    const c = box(10, [2, 8, 3]);
    const watch = new ClashWatch([a], [b, c]);
    watch.setMotion(new THREE.Matrix4());
    expect(settle(watch).size).toBe(0);
    // 3 mm into B
    watch.setMotion(new THREE.Matrix4().makeTranslation(3, 0, 0));
    expect([...settle(watch)].sort((p, q) => p.id - q.id)).toEqual([a, b]);
    // back against it
    watch.setMotion(new THREE.Matrix4().makeTranslation(0, 0, 0));
    expect(settle(watch).size).toBe(0);
    // resting on top of B: its top face at 10, so A's bottom (−5) goes to 10
    watch.setMotion(new THREE.Matrix4().makeTranslation(15, 0, 15));
    expect(settle(watch).size).toBe(0);
  });

  it("shows parts lined up with each other pushed together, which cross only on their edges", async () => {
    await clashReady();
    // a plate the size of the base's top, resting on it
    const plate = new THREE.Mesh(new THREE.BoxGeometry(40, 30, 3));
    plate.position.set(0, 0, 11.5);
    plate.updateMatrixWorld(true);
    const base = new THREE.Mesh(new THREE.BoxGeometry(40, 30, 10));
    base.position.set(0, 0, 5);
    base.updateMatrixWorld(true);
    // and one lined up with A where the drag begins, overlapping it: left out
    const a = box(10, [100, 0, 0]);
    const c = box(10, [100, 8, 0]);
    const watch = new ClashWatch([plate, a], [base, c]);
    watch.setMotion(new THREE.Matrix4());
    expect(settle(watch).size).toBe(0);
    watch.setMotion(new THREE.Matrix4().makeTranslation(0, 0, -2));
    expect([...settle(watch)].sort((p, q) => p.id - q.id)).toEqual([plate, base]);
    // lifted off it
    watch.setMotion(new THREE.Matrix4().makeTranslation(0, 0, 0.5));
    expect(settle(watch).size).toBe(0);
  });

  it("tests two parts with large faces flush a piece at a time, and answers for where they are last", async () => {
    await clashReady();
    const { MeshBVH } = await import("three-mesh-bvh");
    // 22,000 and 18,000 triangles, the plate resting flush on the base
    const base = new THREE.Mesh(new THREE.BoxGeometry(40, 40, 10, 60, 60, 4));
    base.position.set(0, 0, 5);
    const plate = new THREE.Mesh(new THREE.BoxGeometry(40, 40, 3, 60, 60, 2));
    plate.position.set(0, 0, 11.5);
    for (const m of [base, plate]) {
      m.updateMatrixWorld(true);
      // (picking has built their trees already)
      (m.geometry as THREE.BufferGeometry & { boundsTree?: unknown }).boundsTree = new MeshBVH(m.geometry);
    }
    const watch = new ClashWatch([plate], [base]);
    const slices: number[] = [];
    const timed = () => {
      for (let i = 0; i < 100_000 && (watch.busy || i === 0); i++) {
        const t = performance.now();
        watch.work(1);
        slices.push(performance.now() - t);
      }
      return watch.clashing;
    };
    // slid across it, still resting on it: every triangle of the faces that touch is looked at, and none crosses
    watch.setMotion(new THREE.Matrix4().makeTranslation(0.3, 0, 0));
    expect(timed().size).toBe(0);
    // in pieces (in one go it was 70 ms and more here), nearly all of them short (one may be held up by the machine)
    expect(slices.length).toBeGreaterThan(5);
    const sorted = [...slices].sort((a, b) => a - b);
    expect(sorted[Math.floor(sorted.length * 0.9)]).toBeLessThan(10);
    // moved on while a test is under way: that one is finished, then the latest motion is tested
    watch.setMotion(new THREE.Matrix4().makeTranslation(0.6, 0, 0));
    watch.work(1);
    watch.setMotion(new THREE.Matrix4().makeTranslation(0.6, 0, -2));
    expect([...timed()].sort((p, q) => p.id - q.id)).toEqual([base, plate]);
    watch.setMotion(new THREE.Matrix4().makeTranslation(0, 0, 0.5));
    expect(timed().size).toBe(0);
  });
});
