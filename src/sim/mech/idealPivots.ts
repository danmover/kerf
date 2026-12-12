// Independent fixed-axis pivots have one free coordinate each. Integrate
// that angle with velocity Verlet and enforce the anchor geometrically.
import type { MechSystem } from "./system";
import { Pivot } from "./joints";
import { addScaled, cross, dot, len, mulM3, norm, qaxis, qmul, qnorm, qrot, scale, sub, type V3, type M3, type Body } from "./solver";

export function idealPivots(sys: MechSystem) {
  const s = sys.solver,
    joints = [...sys.joints.values()];
  const moving = s.bodies.filter((b) => !b.fixed);
  if (
    s.t !== 0 ||
    !joints.length ||
    sys.model.drives.length ||
    sys.model.ground ||
    moving.length !== joints.length ||
    new Set(joints.map((j) => j.B)).size !== moving.length ||
    s.constraints.length !== joints.length
  )
    return null;
  const bodies = new Map(sys.model.bodies.map((b) => [b.id, b]));
  const channels: { j: Pivot; b: Body; a: V3; o: V3; accel: (r: V3) => number; original: M3; padded: M3; mass: number }[] = [];
  for (const [i, j] of joints.entries()) {
    const b = j.B,
      def = bodies.get(b.id);
    if (
      !(j instanceof Pivot) ||
      !j.A.fixed ||
      b.fixed ||
      s.constraints[i] !== j ||
      !def ||
      b.mass !== def.mass ||
      !(b.mass > 0) ||
      Math.abs(len(j.axis()) - 1) > 1e-10 ||
      len(sub(j.anchorA(), j.anchorB())) > 1e-10
    )
      return null;
    const a = norm(j.axis()),
      o = j.anchorA(),
      tangent = cross(a, sub(b.x, o));
    const inertia = dot(j.aB, mulM3(def.inertia, j.aB)) + b.mass * dot(tangent, tangent);
    if (!(inertia > 1e-15) || !Number.isFinite(inertia)) return null;
    const accel = (r: V3) => (b.mass * dot(cross(a, r), s.gravity)) / inertia;
    channels.push({ j, b, a, o, accel, original: def.inertia, padded: b.inertia, mass: b.mass });
  }
  // The general solver's inertia floor is unnecessary for a single coordinate.
  for (const c of channels) c.b.setMass(c.mass, c.original);
  const count = s.bodies.length;
  return (dt: number) => {
    // Validate the entire set before advancing any body. Late inputs such as
    // an applied force must reach the ordinary solver on this same step.
    if (
      !(dt > 0) ||
      s.constraints.length !== channels.length ||
      count !== s.bodies.length ||
      channels.some(
        ({ b, j, mass, original, a, o }, i) =>
          s.constraints[i] !== j ||
          b.fixed ||
          !j.A.fixed ||
          b.mass !== mass ||
          b.inertia !== original ||
          dot(b.f, b.f) !== 0 ||
          dot(b.t, b.t) !== 0 ||
          len(sub(j.anchorA(), o)) > 1e-10 ||
          len(sub(j.axis(), a)) > 1e-10 ||
          len(sub(j.anchorB(), o)) > 1e-8 ||
          len(sub(b.v, cross(b.w, sub(b.x, o)))) > 1e-8 ||
          len(cross(b.w, a)) > 1e-8,
      )
    ) {
      for (const c of channels) if (c.b.mass === c.mass && c.b.inertia === c.original) c.b.setMass(c.mass, c.padded);
      return false;
    }
    for (const { j, b, a, o, accel } of channels) {
      const oldV = b.v;
      const half = dot(a, b.w) + 0.5 * dt * accel(sub(b.x, o));
      b.q = qnorm(qmul(qaxis(a, dt * half), b.q));
      const r = scale(qrot(b.q, j.rB), -1);
      b.x = addScaled(o, r, 1);
      b.w = scale(a, half + 0.5 * dt * accel(r));
      b.v = cross(b.w, r);
      b.updateInertia();
      j.setAnchorImpulse(scale(addScaled(sub(b.v, oldV), s.gravity, -dt), b.mass));
      j.after(s, dt);
    }
    s.t += dt;
    return true;
  };
}
