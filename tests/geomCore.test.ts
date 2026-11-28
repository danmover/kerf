// The geometry core (crates/kerf-geom, built to src/geom/kerf_geom.wasm) inside the kernel's checks: what it
// proves about two parts has to agree with the kernel's exact test, and the checks have to give the same answers
// with it as without it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as R from "replicad";
import { evaluate } from "../src/lang/evaluator";
import { KernelCore } from "../src/kernel/core";
import { buildChecksRequest } from "../src/core/checks";
import { geomCore, poseKey } from "../src/geom/core";
import { xformMatrix, type Xform } from "../src/kernel/recipe";
import type { ChecksResult } from "../src/kernel/protocol";
import { initKernel } from "./helpers/kernel";

beforeAll(async () => {
  await initKernel();
}, 120_000);

const IDENTITY = xformMatrix([]);

describe("the committed build", () => {
  it("was made from the Rust sources in this checkout", () => {
    // fails when crates/ changed without `npm run geom`
    expect(() => execFileSync(process.execPath, ["scripts/build-geom.mjs", "--check"], { stdio: "pipe" })).not.toThrow();
  });
});

describe("the geometry core on its own", () => {
  it("proves a cylinder clear of one beside it and not of one through it", () => {
    const core = geomCore()!;
    const a = core.cylinder(5, 20);
    const b = core.cylinder(5, 20);
    expect(core.info(a)).toMatchObject({ closed: true, pieces: 1, mismatched: 0, flat: 2, round: 1 });
    const at = (x: number, y = 0, z = 0) => xformMatrix([{ op: "translate", v: [x, y, z] }]);
    // side by side with a hair between them, then touching, then pushed together
    expect(core.classify(a, b, IDENTITY, at(10.001))).toMatchObject({ clear: true, atMost: 0 });
    expect(core.classify(a, b, IDENTITY, at(10))).toMatchObject({ clear: true, atMost: 0 });
    expect(core.classify(a, b, IDENTITY, at(9)).atMost).toBeNull();
    // end to end, and one wholly inside a wider one
    expect(core.classify(a, b, IDENTITY, at(0, 0, 20)).clear).toBe(true);
    const wide = core.cylinder(9, 40);
    expect(core.classify(wide, a, IDENTITY, at(0, 0, 10))).toMatchObject({ clear: false, atMost: null, why: "inside" });
    for (const h of [a, b, wide]) core.drop(h);
    expect(core.info(a)).toBeNull();
  });

  it("says which of two touching parts rests on the other", () => {
    const core = geomCore()!;
    const a = core.cylinder(5, 20);
    const b = core.cylinder(5, 20);
    const up = xformMatrix([{ op: "translate", v: [0, 0, 20] }]);
    // b stands on a
    expect(core.touch(a, b, IDENTITY, up, 0.3)).toEqual({ aOnB: false, bOnA: true });
    expect(core.touch(b, a, up, IDENTITY, 0.3)).toEqual({ aOnB: true, bOnA: false });
    expect(core.touch(a, b, IDENTITY, xformMatrix([{ op: "translate", v: [0, 0, 21] }]), 0.3)).toBeNull();
    core.drop(a);
    core.drop(b);
  });

  it("gives one key to a pair wherever the pair is moved as a whole", () => {
    const a: Xform[] = [{ op: "translate", v: [3, 0, 1] }];
    const b: Xform[] = [{ op: "rotate", origin: [0, 0, 0], axis: [0, 0, 1], angle: 30 }, { op: "translate", v: [0, 7, 0] }];
    const moved: Xform[] = [{ op: "rotate", origin: [5, 5, 0], axis: [1, 2, 3], angle: 71 }, { op: "translate", v: [100, -40, 12] }, { op: "mirror", origin: [0, 0, 0], normal: [1, 0, 0] }];
    const key = poseKey(xformMatrix(a), xformMatrix(b));
    expect(poseKey(xformMatrix([...a, ...moved]), xformMatrix([...b, ...moved]))).toBe(key);
    // and another to the pair when one of the two moves on its own
    expect(poseKey(xformMatrix(a), xformMatrix([...b, { op: "translate", v: [0, 0, 0.001] }]))).not.toBe(key);
  });
});

/** What the checks found, in an order that does not depend on how they were worked out. */
function findings(r: ChecksResult) {
  return {
    interferences: r.interferences.map((i) => `${i.a} x ${i.b} ${i.volume.toFixed(2)}`).sort(),
    contacts: (r.contacts ?? []).map((c) => `${c.a} x ${c.b} ${+c.aOnB}${+c.bOnA}`).sort(),
    access: r.access.map((a) => `${a.id}: ${[...a.blockedBy].sort().join(",")}`).sort(),
    envelopes: r.envelopes.map((e) => `${e.id}: ${[...e.hits].sort().join(",")}`).sort(),
  };
}

describe("the kernel's checks with the geometry core", () => {
  // built-in designs with screws in holes, bearings on shafts, gears and tool access between them
  for (const name of ["enclosure", "reducer", "printer"]) {
    it(`agrees with the exact kernel on the ${name} template`, () => {
      const model = evaluate(readFileSync(new URL(`../src/demos/${name}.kerf`, import.meta.url), "utf8"));
      const core = new KernelCore();
      const built = new Set<string>();
      for (const p of model.parts) {
        if (built.has(p.hash)) continue;
        core.build({ hash: p.hash, recipe: p.recipe, label: p.label });
        built.add(p.hash);
      }
      const req = buildChecksRequest(model, built);
      // with the core, every answer it gives also put to the kernel
      core.audit = [];
      const fast = core.checks(req);
      expect(core.audit).toEqual([]);
      expect(fast.settled!.proved).toBeGreaterThan(0);
      // a second check of the same design asks nothing again
      core.audit = null;
      const again = core.checks(req);
      expect(again.settled).toEqual({ proved: 0, film: 0, reused: again.settled!.reused, exact: 0 });
      expect(findings(again)).toEqual(findings(fast));
      // and without the core, as the checks were before it
      const old = new KernelCore();
      old.useGeomCore = false;
      for (const p of model.parts) if (!old.has(p.hash)) old.build({ hash: p.hash, recipe: p.recipe, label: p.label });
      const slow = old.checks(req);
      expect(findings(fast)).toEqual(findings(slow));
      expect(fast.settled!.exact).toBeLessThan(slow.settled!.exact);
      // the printer's T-nuts in their slots, its chamfered parts on flat ones and the rail screws under its carriages
      // (a driver's path straight through a part) are all settled without the kernel: what is left is a dozen grazes
      if (name === "printer") expect(fast.settled!.exact).toBeLessThan(20);
    }, 600_000);
  }
});

describe("what the checks settle without the exact kernel", () => {
  const check = (src: string) => {
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const core = new KernelCore();
    const built = new Set<string>();
    for (const p of model.parts) {
      if (built.has(p.hash)) continue;
      core.build({ hash: p.hash, recipe: p.recipe, label: p.label });
      built.add(p.hash);
    }
    const req = buildChecksRequest(model, built);
    core.audit = [];
    const result = core.checks(req);
    expect(core.audit).toEqual([]);
    return { model, core, req, result };
  };

  it("measures how far a spring's triangles are from its wire, and proves it clear of the pocket it stands in", () => {
    const { model, core, result } = check(`design "spring in a pocket"
part seat {
  body box(12, 12, 10, at: (0, 0, 0))
  cut hole(4, depth: 8, at: (0, 0, 10), dir: -Z)
}
component spring = lib.spring(d: 0.35, od: 2.5, free: 8.8, coils: 10, installed: 7.9, working: 5.2) { at: (0, 0, 3), axis: Z }
`);
    const mesh = core.mesh(model.parts.find((p) => p.id === "spring")!.hash, "preview");
    // the wire is a swept spline: no plane or cylinder to hold its triangles to, so it is measured
    const strays = [...(mesh.faceStray ?? [])].filter((x) => x > 0);
    expect(strays.length).toBeGreaterThan(0);
    // within what the mesher is asked for (a quarter of a millimetre) and the half again allowed on top
    for (const x of strays) expect(x).toBeLessThan(0.4);
    expect(mesh.faceStray!.every((x) => !Number.isNaN(x))).toBe(true);
    // the seat is all flat and round faces: nothing to measure
    expect(core.mesh(model.parts.find((p) => p.id === "seat")!.hash, "preview").faceStray).toBeUndefined();
    // three quarters of a millimetre from the pocket's wall all round and a millimetre off its floor: clear, with no
    // exact cut (taken to be up to a millimetre from its triangles, as it was, the kernel had to be asked)
    expect(result.interferences).toEqual([]);
    expect(result.settled!.exact).toBe(0);
    expect(result.settled!.proved).toBeGreaterThan(0);
  }, 120_000);

  it("knows a driver's path through a plate over the screw is blocked", () => {
    const { result } = check(`design "screw under a cover"
part base {
  body box(30, 30, 6, at: (0, 0, 0))
  cut hole(M3, depth: 5, at: (0, 0, 6), dir: -Z)
}
part cover { body box(30, 30, 3, at: (0, 0, 20)) }
component screw = lib.screw(M3, 6) { at: (0, 0, 8), axis: -Z }
part washer_stack {
  body box(10, 10, 2, at: (0, 0, 6))
  cut hole(M3, through: true, at: (0, 0, 8), dir: -Z)
}
`);
    expect(result.access.find((a) => a.id === "screw")?.blockedBy).toEqual(["cover"]);
    expect(result.settled!.exact).toBe(0);
  }, 120_000);

  it("works out the distance between two parts once, however often it is asked", () => {
    const { core, req, result } = check(`design "a gap to keep"
part left { body box(10, 10, 10, at: (0, 0, 0)) }
part right { body sphere(8, at: (20, 0, 5)) }
require "Room between them": min_distance(left, right) >= 10
`);
    const asked = Object.values(result.geo);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeCloseTo(11, 6);
    const tool = vi.spyOn(R.DistanceTool.prototype, "distanceBetween");
    try {
      expect(Object.values(core.checks(req).geo)).toEqual(asked);
      expect(tool).not.toHaveBeenCalled();
    } finally {
      tool.mockRestore();
    }
  }, 120_000);
});

describe("answers kept between sessions", () => {
  // the geometry core is left out, so every close pair, tool path and distance goes to the exact kernel
  const SRC = `design "opened again"
part base {
  body box(30, 30, 6, at: (0, 0, 0))
  cut hole(M3, depth: 5, at: (0, 0, 6), dir: -Z)
}
part cover { body box(30, 30, 3, at: (0, 0, 20)) }
part post { body box(6, 6, 14, at: (10, 10, 6)) }
component screw = lib.screw(M3, 6) { at: (0, 0, 8), axis: -Z }
part ball { body sphere(8, at: (POS, 0, 5)) }
require "Room for the ball": min_distance(base, ball) >= 5
`;
  const session = (src: string, kept?: ReturnType<KernelCore["learnt"]>) => {
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    const core = new KernelCore();
    core.useGeomCore = false;
    if (kept) core.recall(kept);
    const built = new Set<string>();
    for (const p of model.parts) {
      if (built.has(p.hash)) continue;
      core.build({ hash: p.hash, recipe: p.recipe, label: p.label });
      built.add(p.hash);
    }
    const result = core.checks(buildChecksRequest(model, built));
    return { core, result };
  };
  const same = (r: ChecksResult) => ({ interferences: r.interferences.map((i) => [i.a, i.b]), access: r.access, geo: r.geo });

  it("a design opened again is answered from what the kernel worked out before", () => {
    const src = SRC.replace("POS", "45");
    const first = session(src);
    expect(first.result.settled!.exact).toBeGreaterThan(0);
    const kept = first.core.learnt();
    expect(new Set(kept.map((k) => k.kind))).toEqual(new Set(["o", "g", "s"]));
    // handed out once
    expect(first.core.learnt()).toEqual([]);

    const tool = vi.spyOn(R.DistanceTool.prototype, "distanceBetween");
    try {
      const again = session(src, kept);
      expect(again.result.settled!.exact).toBe(0);
      expect(tool).not.toHaveBeenCalled();
      expect(same(again.result)).toEqual(same(first.result));
      // nothing new to keep
      expect(again.core.learnt()).toEqual([]);
    } finally {
      tool.mockRestore();
    }
  }, 120_000);

  it("what was moved is worked out again", () => {
    const first = session(SRC.replace("POS", "45"));
    const tool = vi.spyOn(R.DistanceTool.prototype, "distanceBetween");
    try {
      const moved = session(SRC.replace("POS", "50"), first.core.learnt());
      // the ball is elsewhere: its distance is asked for again; the rest is as it was
      expect(tool).toHaveBeenCalledTimes(1);
      expect(Object.values(moved.result.geo)[0]).toBeCloseTo(Object.values(first.result.geo)[0] + 5, 6);
      expect(moved.core.learnt().map((k) => k.kind)).toEqual(["g"]);
    } finally {
      tool.mockRestore();
    }
  }, 120_000);
});
