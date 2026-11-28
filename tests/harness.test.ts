// The 3D wiring is drawn from the same wire list as the build pack: every wire
// in the demos must get a real plug at each end, the router must take cables
// round parts rather than through them, and routed runs must become the wire
// list's cut lengths.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../src/lang/evaluator";
import { buildHarness, routeRequests } from "../src/machine/harness/harness";
import { endsSee, routeCables, type RouteGeometry } from "../src/machine/harness/route";
import { Solids } from "../src/machine/harness/solids";
import { cutLength, wireList } from "../src/machine/wiring";

const demo = (name: string) => evaluate(readFileSync(join(__dirname, `../src/demos/${name}.kerf`), "utf8"));

/** A closed box mesh from lo to hi. */
function boxGeo(lo: [number, number, number], hi: [number, number, number]): RouteGeometry {
  const p: number[] = [];
  for (let c = 0; c < 8; c++) p.push(c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]);
  const quads = [
    [0, 1, 3, 2],
    [4, 6, 7, 5],
    [0, 4, 5, 1],
    [2, 3, 7, 6],
    [0, 2, 6, 4],
    [1, 5, 7, 3],
  ];
  const idx = quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]);
  return { positions: new Float32Array(p), indices: new Uint32Array(idx) };
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

describe("wiring harness", () => {
  it("puts a real plug on both ends of every printer wire", () => {
    const model = demo("printer");
    const h = buildHarness(model);
    expect(h.wires.length).toBe(wireList(model.machine!).length);
    const kinds = new Map(h.wires.flatMap((w) => w.ends.map((e) => [`${e.comp}.${e.pin}`, e.spec.kind] as const)));
    // the board's headers, the motors' sockets and the supply's barrier strip
    expect(kinds.get("skr.XM")).toBe("xh");
    expect(kinds.get("x_motor.PLUG")).toBe("ph");
    expect(kinds.get("psu.V_PLUS")).toBe("fork");
    expect(kinds.get("skr.POWER")).toBe("ferrule");
    expect(kinds.get("pi.USB")).toBe("usb_micro");
    // a stepper cable has four conductors in the usual colours
    const xm = h.wires.find((w) => w.ends.some((e) => e.pin === "XM"))!;
    expect(xm.wires.map((w) => w.name)).toEqual(["black", "green", "red", "blue"]);
    // the supply's −V takes its wires on its separate screws
    const minus = h.wires.flatMap((w) => w.ends).filter((e) => e.comp === "psu" && e.pin === "V_MINUS");
    expect(new Set(minus.map((e) => e.frame.o.join())).size).toBe(3);
  });

  it("solders the amp's jacks at their lugs and plugs the brick into the DC jack", () => {
    const h = buildHarness(demo("practice-amp"));
    const end = (comp: string, pin: string, other: string) => h.wires.flatMap((w) => (w.ends.some((e) => e.comp === other) ? w.ends : [])).find((e) => e.comp === comp && e.pin === pin)!;
    expect(end("jack_in", "TIP", "j_in").spec.kind).toBe("lug");
    expect(end("dc_in", "PIN", "psu").spec.kind).toBe("barrel");
    expect(end("dc_in", "PIN", "j_dc").spec.kind).toBe("lug");
    expect(end("spk", "PLUS", "amp").spec.kind).toBe("spade");
    expect(end("amp", "OUT_P", "spk").spec.kind).toBe("ferrule");
  });

  it("solders the tunneller's wires to its modules' pads, and takes the battery's leads from the pack", () => {
    const h = buildHarness(demo("sand-tunneller"));
    const ends = h.wires.flatMap((w) => w.ends);
    const nano = ends.filter((e) => e.comp === "ctrl");
    expect(nano.length).toBeGreaterThan(10);
    // on the top of the board, leaving upwards, where a Dupont plug would point down into the shelf
    for (const e of nano) {
      expect(e.spec.kind).toBe("solder");
      expect(e.frame.z[2]).toBeCloseTo(1);
    }
    expect(ends.filter((e) => e.comp === "bat").map((e) => e.spec.kind)).toEqual(["lead", "lead"]);
  });

  it("routes a cable round a wall instead of through it", () => {
    const wall = boxGeo([-5, -60, 0], [5, 60, 80]);
    const floor = boxGeo([-120, -120, -10], [120, 120, 0]);
    const res = routeCables({
      geos: [wall, floor],
      placed: [
        { geo: 0, m: IDENTITY },
        { geo: 1, m: IDENTITY },
      ],
      wires: [{ id: "W1", a: { p: [-60, 0, 10], dir: [0, 0, 1] }, b: { p: [60, 0, 10], dir: [0, 0, 1] }, d: 2 }],
    });
    const w = res.wires[0];
    expect(w.straight).toBe(false);
    expect(w.through).toBe(0);
    // over the top or round an end: well over the 120 mm straight line
    expect(w.length).toBeGreaterThan(160);
    for (const p of w.points) expect(Math.abs(p[0]) > 5 || Math.abs(p[1]) > 60 || p[2] > 80).toBe(true);
  });

  it("does not gather wires into one cable when a shelf stands between their ends", () => {
    // two boards 20 mm apart, one on a shelf and one under it, each with a wire to the same far plug: as one cable,
    // one of the two would have to pass through the shelf to join the other
    const lo: [number, number, number] = [-60, -25, 0];
    const hi: [number, number, number] = [60, 25, 1.5];
    const res = routeCables({
      geos: [boxGeo(lo, hi)],
      placed: [{ geo: 0, m: IDENTITY }],
      wires: [
        { id: "over", a: { p: [0, 0, 12], dir: [0, 0, 1] }, b: { p: [-150, 0, 2], dir: [1, 0, 0] }, d: 1.3 },
        { id: "under", a: { p: [0, 4, -8], dir: [0, 0, 1] }, b: { p: [-150, 3, 2], dir: [1, 0, 0] }, d: 1.3 },
      ],
    });
    expect(res.wires.map((w) => w.id).sort()).toEqual(["over", "under"]);
    for (const w of res.wires) {
      expect(w.through).toBe(0);
      for (let i = 1; i < w.points.length; i++) {
        const [a, b] = [w.points[i - 1], w.points[i]];
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.25));
        for (let k = 0; k <= n; k++) {
          const q = [0, 1, 2].map((j) => a[j] + ((b[j] - a[j]) * k) / n);
          const inside = [0, 1, 2].every((j) => q[j] > lo[j] + 0.05 && q[j] < hi[j] - 0.05);
          expect(inside, `${w.id} passes through the shelf at ${q.map((x) => x.toFixed(1)).join(", ")}`).toBe(false);
        }
      }
    }
  });

  it("lets ends see each other over a low part between them, but not through a shelf", () => {
    const up: [number, number, number] = [0, 0, 1];
    // a motor's two tabs either side of a 3 mm rib on its end cap: one cable
    const rib = new Solids([boxGeo([-1, -10, 0], [1, 10, 3]), boxGeo([-20, -20, -6], [20, 20, 0])], [
      { geo: 0, m: IDENTITY },
      { geo: 1, m: IDENTITY },
    ]);
    expect(endsSee(rib)({ p: [-4, 0, 2], dir: up }, { p: [4, 0, 2], dir: up })).toBe(true);
    // nothing between them at all
    expect(endsSee(rib)({ p: [-4, 8, 6], dir: up }, { p: [4, 8, 6], dir: up })).toBe(true);
    // one on a shelf, one 6 mm under it
    const shelf = new Solids([boxGeo([-60, -25, 0], [60, 25, 1.5])], [{ geo: 0, m: IDENTITY }]);
    expect(endsSee(shelf)({ p: [0, 0, 12], dir: up }, { p: [0, 4, -8], dir: up })).toBe(false);
    // and one under it with room above its lead: still the shelf between them
    expect(endsSee(shelf)({ p: [0, 0, 12], dir: up }, { p: [0, 4, -14], dir: up })).toBe(false);
    // side by side under the shelf
    expect(endsSee(shelf)({ p: [0, 0, -8], dir: up }, { p: [0, 4, -8], dir: up })).toBe(true);
  });

  it("routes every printer cable and the wire list takes the routed lengths", () => {
    const model = demo("printer");
    const h = buildHarness(model);
    const req = routeRequests(h);
    // thick cables are routed first so thin ones follow them
    expect(req[0].d).toBeGreaterThanOrEqual(req[req.length - 1].d);
    const runs = new Map(h.wires.map((w, i) => [w.id, 300 + i]));
    const rows = wireList(model.machine!, undefined, runs);
    for (const r of rows) {
      expect(r.lengthRouted).toBe(true);
      expect(r.lengthMm).toBe(cutLength(runs.get(r.id)!));
    }
    expect(cutLength(300)).toBe(450);
    expect(cutLength(301)).toBe(500);
  });
});
