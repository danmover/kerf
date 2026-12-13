// Tiny deterministic fixtures for the portable build. No open model, network or worker needed.
import { Body, Solver, type V3 } from "../../sim/mech/solver";
import { PointContacts } from "../../sim/mech/contact";
import { DCMotor } from "../../sim/engine/devices";
import { catalogPart } from "../../machine/catalog";
import { wireLoss } from "../../machine/harness/loss";
import { routeWithField, type RouteWire } from "../../machine/harness/route";
import { Solids } from "../../machine/harness/solids";

function blockClearance() {
  const p: number[] = [];
  for (let c = 0; c < 8; c++) p.push(c & 1 ? 10 : -10, c & 2 ? 12 : -12, c & 4 ? 18 : -18);
  const geos = [
    {
      positions: new Float32Array(p),
      indices: new Uint32Array([0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 6, 7, 2, 7, 3, 0, 4, 6, 0, 6, 2, 1, 3, 7, 1, 7, 5]),
    },
  ];
  const placed = [{ id: "block", geo: 0, m: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }];
  const w: RouteWire = { id: "W1", a: { p: [-60, 0, 0], dir: [1, 0, 0] }, b: { p: [60, 0, 0], dir: [-1, 0, 0] }, d: 1.5 };
  const r = routeWithField({ geos, placed, wires: [w] }, new Solids(geos, placed)).result.wires[0];
  if (!r || r.straight || r.through || r.points.length < 2) return -1;
  // Independently bound the insulation clearance between samples. Distance
  // to the box can fall by at most half a sample spacing.
  let min = Infinity;
  const points = [w.a.p, ...r.points, w.b.p];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    const length = Math.hypot(...a.map((x, k) => x - b[k])),
      n = Math.max(1, Math.ceil(length / 0.05));
    for (let j = 0; j <= n; j++)
      min = Math.min(min, Math.hypot(...a.map((x, k) => Math.max(0, Math.abs(x + ((b[k] - x) * j) / n) - [10, 12, 18][k]))) - w.d / 2 - length / (2 * n));
  }
  return min;
}

export function referenceChecks() {
  const checks: { name: string; value: number; unit: string; expected: number; tolerance: number; minimum: boolean; pass: boolean }[] = [];
  function test(name: string, unit: string, expected: number, calc: () => number, tolerance = 1e-6, minimum = false) {
    let value = NaN;
    try {
      value = calc();
    } catch {
      /* Keep measuring the independent cases. */
    }
    checks.push({
      name,
      unit,
      expected,
      value,
      tolerance,
      minimum,
      pass: Number.isFinite(value) && (minimum ? value >= expected : Math.abs(value - expected) <= tolerance),
    });
  }
  const add = (s: Solver, x: V3) => s.addBody(new Body("sample", 1, [1, 0, 0, 0, 1, 0, 0, 0, 1], x));
  test("Free fall in 1 s", "m", 4.903325, () => {
    const s = new Solver(),
      b = add(s, [0, 0, 0]);
    for (let i = 0; i < 100; i++) s.step(0.01);
    return -b.x[2];
  });
  test("Diagonal slide after 100 ms", "m/s", 2 - 0.35 * 9.80665 * 0.1, () => {
    const s = new Solver(),
      b = add(s, [0, 0, 0]);
    b.v = [Math.SQRT2, Math.SQRT2, 0];
    s.add(new PointContacts(b, [[0, 0, 0]], { planes: [{ p: [0, 0, 0], n: [0, 0, 1] }], blocks: [], mu: 0.35, roll: 0 }));
    for (let i = 0; i < 100; i++) s.step(0.001);
    return Math.hypot(...b.v);
  });
  test("Stop at a 1 mm wall", "mm", 0, () => {
    const s = new Solver(),
      b = add(s, [-0.02, 0, 0]);
    s.gravity = [0, 0, 0];
    b.v = [12, 0, 0];
    s.add(new PointContacts(b, [[0, 0, 0]], { planes: [], blocks: [{ min: [0, -0.1, -0.1], max: [0.001, 0.1, 0.1] }], mu: 0, roll: 0 }));
    s.step(0.005);
    return 1000 * b.x[0];
  });
  test("Cable clearance around a block", "mm", 0, blockClearance, 0, true);
  test("22 AWG copper at 2 A over 1 m", "mV", 106, () => 1000 * wireLoss(22, 1000, 2, 12)!.drop);
  test("Stalled motor power balance", "W", 0, () => {
    const m = new DCMotor("test", catalogPart("jga25_370_12v_enc_78")!, 20, 0.4);
    m.follow(12, 99, 0, 0.001, 20, 1);
    return 12 * m.current - m.current * m.current * m.r20 - m.wireWatts;
  });
  return checks;
}
