import { MechSystem } from "../../sim/mech/system";
import { FRAME, type MechModel } from "../../sim/mech/model";
const G = 9.80665;
export const PENDULUM = { L: 0.5, m: 1, Ic: 1e-6, swing: (20 * Math.PI) / 180, seconds: 60, dt: 1e-3 };
export function pendulumTrial(fast: boolean, overrides: Partial<typeof PENDULUM> = {}) {
  const { L, m, Ic, swing, seconds, dt } = { ...PENDULUM, ...overrides };
  const model: MechModel = {
    bodies: [
      {
        id: "bob",
        label: "bob",
        parts: [],
        mass: m,
        com: [L * Math.sin(swing), 0, -L * Math.cos(swing)],
        inertia: [Ic, 0, 0, 0, Ic, 0, 0, 0, Ic],
        points: [],
        boxes: [],
      },
    ],
    joints: [{ kind: "pivot", name: "arm", body: "bob", on: FRAME, at: [0, 0, 0], axis: [0, 1, 0] }],
    drives: [],
    links: [],
    springs: [],
    loads: [],
    wheels: [],
    tracks: [],
    loose: [],
    ground: null,
    base: "fixed",
    gravity: [0, 0, -G],
    mounts: {},
    power: {},
    notes: [],
  };
  const sys = new MechSystem(model, undefined, fast);
  const bob = sys.bodies.get("bob")!;
  const e0 = sys.solver.energy();
  const swingEnergy = m * G * L * (1 - Math.cos(swing));
  const crossings: number[] = [];
  let gap = 0;
  let drift = 0;
  const arm = sys.joints.get("arm")!;
  let x = bob.x[0];
  const steps = Math.round(seconds / dt);
  for (let i = 1; i <= steps; i++) {
    sys.step(dt);
    gap = Math.max(gap, Math.hypot(...arm.anchorB()) * 1000);
    const nx = bob.x[0];
    // passing under the pivot, to the step's fraction
    if ((x < 0 && nx >= 0) || (x > 0 && nx <= 0)) crossings.push((i - 1 + x / (x - nx)) * dt);
    x = nx;
    drift = Math.max(drift, Math.abs(sys.solver.energy() - e0) / swingEnergy);
  }
  const period = (2 * (crossings[crossings.length - 1] - crossings[0])) / (crossings.length - 1);
  return { period, drift, gap, steps, fast: sys.usingIdealPivots };
}
