import { expect, it } from "vitest";
import { Solver, Body, type V3 } from "../src/sim/mech/solver";
import { PointContacts, BodyContacts, type Ground } from "../src/sim/mech/contact";

const body = (s: Solver, x: V3) => s.addBody(new Body("slider", 1, [1, 0, 0, 0, 1, 0, 0, 0, 1], x));
const ground: Ground = { planes: [{ p: [0, 0, 0], n: [0, 0, 1] }], blocks: [], mu: 0.35, roll: 0 };
it("integrates free flight under an arbitrary gravity vector and conserves energy", () => {
  const s = new Solver(),
    b = body(s, [1, 2, 3]);
  s.gravity = [1, 0, -9.80665];
  b.v = [1, -3, 0];
  const E = s.energy();
  for (let i = 0; i < 100; i++) s.step(0.01);
  expect(b.x[0]).toBeCloseTo(2.5, 10);
  expect(b.x[2]).toBeCloseTo(3 - 9.80665 / 2, 10);
  expect(s.energy()).toBeCloseTo(E, 10);
});
it.each([0, 17, 45, 90, 135])("limits the complete sliding impulse to mu N at %d degrees", (deg) => {
  const s = new Solver(),
    b = body(s, [0, 0, 0]);
  const p = s.add(new PointContacts(b, [[0, 0, 0]], ground));
  b.v = [2 * Math.cos((deg * Math.PI) / 180), 2 * Math.sin((deg * Math.PI) / 180), 0];
  for (let i = 0; i < 100; i++) s.step(0.001);
  expect(p.normal).toBeCloseTo(9.80665, 6);
  expect(Math.hypot(...b.v)).toBeCloseTo(2 - 9.80665 * 0.35 * 0.1, 6);
});
it("does not bounce a point above a floor before it reaches it", () => {
  const s = new Solver(),
    b = body(s, [0, 0, 0.003]);
  s.gravity = [0, 0, 0];
  b.v = [0, 0, -1];
  s.add(new PointContacts(b, [[0, 0, 0]], ground, 0.9));
  s.step(0.001);
  expect(b.x[2]).toBeCloseTo(0.002, 8);
  expect(b.v[2]).toBe(-1);
});
it("limits a fast point to the floor from outside the contact margin", () => {
  const s = new Solver(),
    b = body(s, [0, 0, 0.03]);
  b.v = [0, 0, -60];
  s.add(new PointContacts(b, [[0, 0, 0]], ground));
  s.step(0.001);
  expect(b.x[2]).toBeCloseTo(0, 8);
  s.step(0.001);
  expect(b.v[2]).toBeCloseTo(0, 8);
});
it.each([0, 1])("detects a 1 mm obstacle but allows a trajectory past the edge (%d)", (y) => {
  const s = new Solver(),
    b = body(s, [-0.02, y, 0]);
  s.gravity = [0, 0, 0];
  b.v = [12, 0, 0];
  s.add(new PointContacts(b, [[0, 0, 0]], { ...ground, planes: [], blocks: [{ min: [0, -0.1, -0.1], max: [0.001, 0.1, 0.1] }] }));
  s.step(0.005);
  expect(b.x[0]).toBeCloseTo(y === 0 ? 0 : 0.04, 8);
});
it("uses relative motion against a moving box and conserves momentum", () => {
  const s = new Solver(),
    a = body(s, [-0.02, 0, 0]),
    b = body(s, [0.001, 0, 0]);
  s.gravity = [0, 0, 0];
  a.v = [14, 0, 0];
  b.v = [2, 0, 0];
  s.add(new BodyContacts(a, [[0, 0, 0]], [{ body: b, h: [0.001, 0.1, 0.1], c: [0, 0, 0], q: [1, 0, 0, 0] }], 0.3));
  s.step(0.005);
  expect(b.x[0] - a.x[0]).toBeCloseTo(0.001, 8);
  expect(b.v[0] + a.v[0]).toBeCloseTo(16, 8);
});
