// The pen of Kerf Light: what a hand-drawn stroke is, a rough outline made neat, and what a mark on a real part means
// (looked at through a camera as the 3D view would, on solids built by the kernel), down to the design it leaves.

import { beforeAll, describe, expect, it } from "vitest";
import * as THREE from "three";
import { initKernel } from "./helpers/kernel";
import { buildPart, meshShape, type MeshData } from "../src/kernel/build";
import { applyXformsToDir, xformMatrix, type V3 } from "../src/kernel/recipe";
import type { Model } from "../src/core/model";
import { directEdit } from "../src/core/directEdits";
import { selectorFor } from "../src/app/picks";
import { evaluate } from "../src/lang/evaluator";
import * as R from "replicad";
import type { Shape3D } from "replicad";
import { marksNote, readMark, type Act, type Eye, type Mark } from "../src/light/marks";
import { partLines } from "../src/light/parts";
import { padSource, trimmed } from "../src/light/shapeSource";
import { areaOf, boundsOf, classify, joined, neaten, neatRing, outlineOf, type P2 } from "../src/light/strokes";

const { PI, sin, cos } = Math;
/** a hand's wobble, the same every time */
const shaky = (p: P2[], by: number): P2[] => p.map(([x, y], i) => [x + by * sin(i * 1.7), y + by * cos(i * 2.3)]);
const path = (pts: P2[], per = 24): P2[] => pts.slice(1).flatMap((b, i) => Array.from({ length: per }, (_, k): P2 => [pts[i][0] + ((b[0] - pts[i][0]) * k) / per, pts[i][1] + ((b[1] - pts[i][1]) * k) / per])).concat([pts[pts.length - 1]]);
const ring = (cx: number, cy: number, rx: number, ry = rx, turns = 1.02): P2[] => shaky(Array.from({ length: 60 }, (_, i): P2 => [cx + rx * cos(-2 + (i / 59) * 2 * PI * turns), cy + ry * sin(-2 + (i / 59) * 2 * PI * turns)]), 1);
const scribble = (x0: number, y0: number, x1: number, y1: number, n = 7): P2[] => shaky(path(Array.from({ length: n }, (_, i): P2 => [i % 2 ? x1 : x0, y0 + ((y1 - y0) * i) / (n - 1)]), 12), 0.7);

describe("what a stroke is", () => {
  it("tells rings, scribbles, lines and taps apart", () => {
    expect(classify(ring(200, 200, 60))).toBe("ring");
    expect(classify(ring(200, 200, 90, 30))).toBe("ring");
    // (not quite closed)
    expect(classify(ring(200, 200, 60, 60, 0.94))).toBe("ring");
    expect(classify(scribble(100, 100, 160, 150))).toBe("scribble");
    expect(classify(shaky(path([[0, 0], [120, 30]]), 1))).toBe("line");
    expect(classify(path([[0, 0], [60, 40], [120, 10]]))).toBe("line");
    expect(classify([[5, 5], [6, 5], [6, 6]])).toBe("dot");
  });

  it("makes a ring neat where it was drawn", () => {
    const b = boundsOf(neatRing(ring(200, 120, 80, 40)));
    expect(b.cx).toBeCloseTo(200, -0.5);
    expect(b.w).toBeGreaterThan(154);
    expect(b.w).toBeLessThan(166);
    expect(b.h).toBeLessThan(86);
  });
});

describe("a rough outline made neat", () => {
  const corners = (n: ReturnType<typeof neaten>) => (n && "sides" in n ? n.sides.map((s) => s.from) : []);

  it("squares a wobbly rectangle to whole sizes", () => {
    const n = neaten(shaky(path([[-41, 1], [40, -1], [39, 31], [-40, 29], [-41, 2]]), 0.6));
    const b = boundsOf(corners(n));
    expect(corners(n)).toHaveLength(4);
    expect([b.w, b.h]).toEqual([80, 30]);
  });

  it("knows a circle", () => {
    const n = neaten(ring(10, 20, 15));
    expect(n && "round" in n && n.round.c).toEqual([10, 20]);
    expect(n && "round" in n && n.round.r).toBeCloseTo(15, 0);
  });

  it("keeps a slant and an arc", () => {
    const wedge = neaten(shaky(path([[0, 0], [60, 0], [60, 20], [0, 50], [0, 1]]), 0.5));
    expect(corners(wedge)).toHaveLength(4);
    const arch: P2[] = [...path([[-20, 0], [20, 0], [20, 30]]), ...Array.from({ length: 30 }, (_, i): P2 => [20 * cos((i / 29) * PI), 30 + 20 * sin((i / 29) * PI)]), ...path([[-20, 30], [-20, 1]])];
    const n = neaten(shaky(arch, 0.4));
    expect(n && "sides" in n && n.sides.filter((s) => s.via)).toHaveLength(1);
    expect(boundsOf(outlineOf(n!)).h).toBeCloseTo(50, -0.5);
  });

  it("joins an outline drawn in several goes, either way round", () => {
    const l = joined([path([[0, 0], [50, 0], [50, 30]]), path([[1, 1], [0, 30], [49, 31]])], 6);
    expect(l).toHaveLength(1);
    expect(Math.abs(areaOf(l[0]))).toBeGreaterThan(1300);
  });
});

// ---------------------------------------------------------------------------

/** The 3D view's part in this: a camera, looking at real solids. */
function look(src: string, from: V3, height = 200): { eye: Eye; model: Model; meshOf: (p: Model["parts"][number]) => MeshData | undefined; at: (p: V3) => P2 } {
  const model = evaluate(src);
  expect(model.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const W = 1000;
  const H = 800;
  const cam = new THREE.OrthographicCamera((-height * W) / H / 2, (height * W) / H / 2, height / 2, -height / 2, 0.1, 5000);
  cam.up.set(0, 0, 1);
  if (Math.abs(from[2]) > 0.99) cam.up.set(0, 1, 0);
  cam.position.set(from[0] * 1000, from[1] * 1000, from[2] * 1000);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  const data = new Map<string, MeshData>();
  const meshes = model.parts.map((p) => {
    if (!data.has(p.hash)) data.set(p.hash, meshShape(buildPart(p.recipe), "display"));
    const d = data.get(p.hash)!;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(d.positions, 3));
    g.setIndex(new THREE.BufferAttribute(d.indices, 1));
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    m.matrixAutoUpdate = false;
    m.matrix.fromArray(xformMatrix(p.xf));
    m.updateMatrixWorld(true);
    m.userData.id = p.id;
    return m;
  });
  const rc = new THREE.Raycaster();
  const aim = (x: number, y: number) => rc.setFromCamera(new THREE.Vector2((x / W) * 2 - 1, 1 - (y / H) * 2), cam);
  const tuple = (v: THREE.Vector3): V3 => [v.x, v.y, v.z];
  const eye: Eye = {
    hitAt(x, y) {
      aim(x, y);
      const h = rc.intersectObjects(meshes, false)[0];
      if (!h) return null;
      const p = model.parts.find((q) => q.id === h.object.userData.id)!;
      const n = tuple(h.face!.normal);
      return { id: p.id, local: tuple(h.object.worldToLocal(h.point.clone())), point: tuple(h.point), normal: applyXformsToDir(n, p.xf), localNormal: n };
    },
    sight(x, y, id) {
      aim(x, y);
      const ray = rc.ray.clone();
      const m = meshes.find((q) => q.userData.id === id);
      if (m) ray.applyMatrix4(m.matrixWorld.clone().invert());
      return { from: tuple(ray.origin), dir: tuple(ray.direction) };
    },
    onPage(points, id) {
      const m = meshes.find((q) => q.userData.id === id);
      return points.map((p) => {
        const v = new THREE.Vector3(...p);
        if (m) v.applyMatrix4(m.matrixWorld);
        v.project(cam);
        return [((v.x + 1) / 2) * W, ((1 - v.y) / 2) * H];
      });
    },
  };
  return { eye, model, meshOf: (p) => data.get(p.hash), at: (p) => eye.onPage([p])[0]! };
}
const read = (v: ReturnType<typeof look>, stroke: P2[]): Mark => {
  const m = readMark(stroke, v.eye, { model: v.model, lines: partLines(v.model), meshOf: v.meshOf, findings: [] });
  expect(m).not.toBeNull();
  return m!;
};
const act = <K extends Act["k"]>(m: Mark, k: K) => (m.now?.k === k ? m.now : m.offers.map((o) => o.act).find((a) => a.k === k)) as Extract<Act, { k: K }>;
const volume = (src: string, name: string) => {
  const m = evaluate(src);
  expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return R.measureVolume(buildPart(m.parts.find((p) => p.name === name)!.recipe) as Shape3D);
};

const PLATE = `
part plate { label: "Plate"  material: "PETG"  body box(100, 60, 10)  cut cylinder(d: 12, h: 30, at: (30, 0, 0)) }
part post { label: "Post"  material: "PETG"  at: (-30, 0, 10)  body cylinder(d: 10, h: 40) }
`;
const TOP: V3 = [0, 0, 1];
const FRONT: V3 = [0, -1, 0];
const ISO: V3 = [0.55, -0.7, 0.45];

describe("a mark on the model", { timeout: 60_000 }, () => {
  beforeAll(initKernel, 60_000);

  it("a ring round a part is that part, and one on a part is a place on it", () => {
    const v = look(PLATE, ISO);
    const top = v.at([-30, 0, 50]);
    const foot = v.at([-30, 0, 10]);
    const round = read(v, ring(top[0], (top[1] + foot[1]) / 2, 55, 105));
    expect(round.kind).toBe("circle");
    expect(round.ids).toEqual(["post"]);
    expect(round.says).toContain("the whole of it");
    const here = v.at([0, 15, 10]);
    const spot = read(v, ring(here[0], here[1], 30));
    expect(spot.ids).toEqual(["plate"]);
    expect(spot.spot.local![2]).toBeCloseTo(10, 3);
    expect(spot.offers[0].label).toMatch(/^Put a \d+(\.\d)? mm hole here$/);
    expect(act(spot, "command").command).toMatchObject({ k: "hole", through: true, target: "plate" });
  });

  it("a ring round a hole offers to fill it, and the edit does", () => {
    const v = look(PLATE, TOP);
    const c = v.at([30, 0, 10]);
    const m = read(v, ring(c[0], c[1], 36));
    const fill = act(m, "faces");
    expect(m.offers.map((o) => o.label)).toContain("Fill it in");
    const out = directEdit(PLATE, v.model, fill.ask, [{ block: "plate", faces: selectorFor(fill.picks), count: fill.picks.length }]);
    expect(out.ok && volume(out.src, "plate")).toBeCloseTo(60000, 0);
  });

  it("a ring on a corner offers to round its edges", () => {
    const v = look(PLATE, ISO);
    const c = v.at([50, -30, 10]);
    const m = read(v, ring(c[0], c[1], 40));
    // (rings on a corner catch the middle of an edge only when it is short: the upright one here)
    expect(act(m, "round").picks.length).toBeGreaterThan(0);
    expect(m.offers[0].label).toMatch(/^Round th/);
  });

  it("an arrow off the end of a part makes it longer by as much", () => {
    const v = look(PLATE, FRONT);
    const [a, b] = [v.at([49, -30, 5]), v.at([64, -30, 5])];
    const m = read(v, shaky(path([a, b]), 0.4));
    expect(m.kind).toBe("arrow");
    expect(m.offers.map((o) => o.label)).toEqual(["Make it 15 mm longer", "Move it 15 mm to the right"]);
    const pull = act(m, "faces");
    const out = directEdit(PLATE, v.model, pull.ask, [{ block: "plate", faces: selectorFor(pull.picks), count: 1 }]);
    expect(out.ok && volume(out.src, "plate")).toBeCloseTo(115 * 60 * 10 - PI * 36 * 10, 0);
  });

  it("an arrow up from a post moves it or makes it taller", () => {
    const v = look(PLATE, FRONT);
    const m = read(v, path([v.at([-30, 0, 48]), v.at([-30, 0, 60])]));
    expect(m.offers.map((o) => o.label)).toEqual(["Make it 12 mm taller", "Move it 12 mm up"]);
    expect(act(m, "command").command).toEqual({ k: "move", by: [0, 0, 12] });
  });

  it("an arrow on to a part from beside it points at it", () => {
    const v = look(PLATE, FRONT);
    const m = read(v, path([v.at([-60, 0, 60]), v.at([-31, 0, 30])]));
    expect(m.kind).toBe("arrow");
    expect(m.ids).toEqual(["post"]);
    expect(m.says).toContain("pointing at Post");
  });

  it("a line across a corner is a new edge, and cuts the smaller side off", () => {
    const v = look(PLATE, TOP);
    const m = read(v, shaky(path([v.at([25, 36, 10]), v.at([56, 5, 10])]), 0.4));
    expect(m.kind).toBe("edge");
    const cut = act(m, "trim");
    expect(cut.plane).toBe("XY");
    const out = trimmed(PLATE, evaluate, cut);
    // the corner beyond x + y = 61 (a triangle 19 mm a side), 10 mm deep
    expect(volume(PLATE, "plate") - volume(out, "plate")).toBeGreaterThan(1600);
    expect(volume(PLATE, "plate") - volume(out, "plate")).toBeLessThan(2050);
  });

  it("a curved line across a part is cut along the curve", () => {
    const v = look(PLATE, TOP);
    const curve = Array.from({ length: 40 }, (_, i): P2 => v.at([-54 + (i / 39) * 30, 6 + 28 * Math.sqrt(i / 39), 10]));
    const m = read(v, curve);
    expect(m.kind).toBe("edge");
    const cut = act(m, "trim");
    expect(cut.edge.length).toBeGreaterThan(3);
    const gone = volume(PLATE, "plate") - volume(trimmed(PLATE, evaluate, cut), "plate");
    expect(gone).toBeGreaterThan(500);
    expect(gone).toBeLessThan(6000);
  });

  it("does not offer a cut that would take something else with it", () => {
    // two arms the same way: a line across one runs on into nothing, its box must not reach the other
    const src = `part fork { material: "PETG"  body box(20, 80, 10, at: (-40, 0, 0))  add box(80, 15, 10, at: (0, 30, 0))  add box(80, 15, 10, at: (0, -30, 0)) }`;
    const v = look(src, TOP);
    const m = read(v, path([v.at([20, 20, 10]), v.at([20, 41, 10])]));
    const cut = act(m, "trim");
    const gone = volume(src, "fork") - volume(trimmed(src, evaluate, cut), "fork");
    expect(gone).toBeCloseTo(20 * 15 * 10, -1.5);
  });

  it("a scribble takes a part off, or fills a hole in", () => {
    const v = look(PLATE, ISO);
    const [t, f] = [v.at([-30, 0, 50]), v.at([-30, 0, 10])];
    const off = read(v, scribble(t[0] - 25, t[1] + 6, t[0] + 25, f[1] - 6));
    expect(off.ids).toEqual(["post"]);
    expect(off.now).toEqual({ k: "command", command: { k: "delete" }, ids: ["post"] });
    const w = look(PLATE, TOP);
    const c = w.at([30, 0, 10]);
    const fill = read(w, scribble(c[0] - 34, c[1] - 30, c[0] + 34, c[1] + 30));
    expect(fill.now?.k).toBe("faces");
    // a scribble on a bare stretch of a big part takes nothing by itself
    const bare = w.at([0, 0, 10]);
    expect(read(w, scribble(bare[0] - 25, bare[1] - 20, bare[0] + 25, bare[1] + 20)).now).toBeNull();
  });

  it("says where nothing is, and tells Claude the rest", () => {
    const v = look(PLATE, TOP);
    expect(readMark(ring(60, 60, 30), v.eye, { model: v.model, lines: partLines(v.model), meshOf: v.meshOf, findings: [] })).toBeNull();
    const here = v.at([0, 15, 10]);
    const a = read(v, ring(here[0], here[1], 30));
    expect(marksNote([a])).toMatch(/a mark on the model.*It is a circle on Plate \(`plate`\), about \d+/);
    expect(marksNote([a, a])).toMatch(/2 marks.*1: a circle.*2: a circle/);
  });
});

describe("a part from the sketch pad", { timeout: 60_000 }, () => {
  beforeAll(initKernel, 60_000);

  it("becomes a design with its sizes as sliders", () => {
    const outline = neaten(shaky(path([[-41, 1], [40, -1], [39, 31], [-40, 29], [-41, 2]]), 0.6))!;
    const src = padSource({ outline, holes: [{ c: [-25, 15], r: 3 }, { c: [25, 15], r: 3 }, { c: [0, 15], r: 8 }], thick: 6 }, "Cable clip");
    const m = evaluate(src);
    expect(m.diagnostics).toEqual([]);
    expect(m.name).toBe("Cable clip");
    expect(m.params.map((p) => [p.name, p.value])).toEqual([["width", 80], ["height", 30], ["thickness", 6], ["hole", 6], ["hole_2", 16]]);
    expect(volume(src, "piece")).toBeCloseTo((80 * 30 - 2 * PI * 9 - PI * 64) * 6, 0);
    // twice as wide keeps the holes in their places
    expect(volume(src.replace("param width = 80", "param width = 100"), "piece")).toBeCloseTo((100 * 30 - 2 * PI * 9 - PI * 64) * 6, 0);
    expect(m.sketches[0].dof).toBe(0);
  });

  it("keeps arcs, whichever way they were drawn, and circles", () => {
    const up: P2[] = [...path([[-20, 0], [20, 0], [20, 30]]), ...Array.from({ length: 30 }, (_, i): P2 => [20 * cos((i / 29) * PI), 30 + 20 * sin((i / 29) * PI)]), ...path([[-20, 30], [-20, 1]])];
    const dip: P2[] = [...path([[-30, 0], [30, 0], [30, 30], [18, 30]]), ...Array.from({ length: 30 }, (_, i): P2 => [18 * cos((i / 29) * PI), 30 - 18 * sin((i / 29) * PI)]), ...path([[-18, 30], [-30, 30], [-30, 1]])];
    for (const [drawn, area] of [[up, 40 * 30 + (PI * 400) / 2], [dip, 60 * 30 - (PI * 324) / 2]] as const) {
      const outline = neaten(shaky([...drawn], 0.3))!;
      const src = padSource({ outline, holes: [], thick: 5 }, "Arch");
      expect(evaluate(src).diagnostics).toEqual([]);
      expect(Math.abs(volume(src, "piece") / 5 / area - 1)).toBeLessThan(0.06);
    }
    const disc = padSource({ outline: { round: { c: [40, 12], r: 15 } }, holes: [{ c: [40, 12], r: 4 }], thick: 4 }, "Washer");
    expect(volume(disc, "piece")).toBeCloseTo((PI * 225 - PI * 16) * 4, 0);
  });
});
