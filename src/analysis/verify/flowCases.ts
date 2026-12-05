// The cooling flow's benchmarks (cases.ts: the backward-facing step and the heated duct), set up cell by cell on the
// core in Rust's flow as the experiments were: a channel one cell deep between symmetry planes whose air comes in with
// the boundary layer the experiment measured, and a round duct whose flow and heat come in as they leave a stretch
// downstream, so it stands for one long enough that both have settled. Each is solved on the core the worker has (the
// TypeScript solver has neither the turbulence nor the inflows these need).

import { feCoreNow } from "../fe/solver";
import { CoreFlow, CoreHeat, hasCoreFlow, INLET, OMEGA, SLIP, TURB_K } from "../flow/core";
import { AMBIENT, FLUID, SOLID, type Grid } from "../flow/grid";
import type { V3 } from "../flow/types";
import type { CaseRun } from "./cases";

const NO_CORE = "the cooling flow's benchmarks are solved on the core in Rust, which did not load";

/** the core's wall law (kerf_fe::flow::walls) */
const KAPPA = 0.41;
const B = 5.2;
const BETA_STAR = 0.09;

/** y⁺ for a u⁺ on Spalding's profile, and dy⁺/du⁺ − 1 there (the eddy viscosity over the air's own) */
const spaldingY = (up: number) => {
  const ku = KAPPA * up;
  return up + Math.exp(-KAPPA * B) * (Math.exp(ku) - 1 - ku - (ku * ku) / 2 - (ku * ku * ku) / 6);
};
const spaldingNut = (up: number) => {
  const ku = KAPPA * up;
  return KAPPA * Math.exp(-KAPPA * B) * (Math.exp(ku) - 1 - ku - (ku * ku) / 2);
};

/** u⁺ at y⁺ on Spalding's profile (Newton on y⁺(u⁺)) */
function spaldingU(yp: number): number {
  let up = yp < 10 ? yp : Math.log(yp) / KAPPA + B;
  for (let i = 0; i < 60; i++) up -= (spaldingY(up) - yp) / (1 + spaldingNut(up));
  return up;
}

/**
 * A turbulent boundary layer with no pressure gradient, Coles' wake of strength Π over Spalding's wall, for a momentum
 * thickness Reynolds number: its speed at a height (m/s), and the eddy viscosity a mixing length gives it there.
 */
function colesLayer(reTheta: number, ue: number, nu: number, pi: number) {
  const of = (delta: number) => {
    // the friction speed that puts the profile's edge at the free stream: Ue⁺ = ln(δ⁺)/κ + B + 2Π/κ
    let ut = ue / 25;
    for (let i = 0; i < 100; i++) ut = ue / (Math.log((delta * ut) / nu) / KAPPA + B + (2 * pi) / KAPPA);
    const speed = (y: number) => {
      if (y >= delta) return ue;
      const w = Math.sin((Math.PI * y) / (2 * delta)) ** 2;
      return Math.min(ue, ut * (spaldingU((y * ut) / nu) + ((2 * pi) / KAPPA) * w));
    };
    return { delta, ut, speed };
  };
  const theta = (l: ReturnType<typeof of>) => {
    const m = 4000;
    let t = 0;
    for (let i = 0; i < m; i++) {
      const u = l.speed(((i + 0.5) / m) * l.delta) / ue;
      t += (u * (1 - u) * l.delta) / m;
    }
    return t;
  };
  // the thickness that gives the momentum thickness asked for
  let lo = 1e-5,
    hi = 1;
  for (let i = 0; i < 80; i++) {
    const mid = Math.sqrt(lo * hi);
    if ((theta(of(mid)) * ue) / nu < reTheta) lo = mid;
    else hi = mid;
  }
  const l = of(Math.sqrt(lo * hi));
  const shear = (y: number) => {
    const dy = 1e-3 * Math.min(l.delta, Math.max(y, 1e-7));
    const y0 = Math.max(y - dy, 0);
    return Math.abs((l.speed(y + dy) - l.speed(y0)) / (y + dy - y0));
  };
  /** the eddy viscosity by mixing length: κy damped by van Driest's, at most 0.09δ, on the profile's shear */
  const nut = (y: number) => {
    if (y >= l.delta) return 0;
    const len = Math.min(KAPPA * y * (1 - Math.exp(-(y * l.ut) / nu / 26)), 0.09 * l.delta);
    return len * len * shear(y);
  };
  return { ...l, nut, shear };
}

/** A box of cells for the core alone: no parts or fans, its solid cells (if any) one body of conductivity k (W/(m·K)). */
function boxGrid(n: V3, h: number, kind: Uint8Array, k = 0, walls?: Grid["walls"]): Grid {
  const N = n[0] * n[1] * n[2];
  const body = new Int32Array(N).fill(-1);
  let solid = 0;
  for (let c = 0; c < N; c++)
    if (kind[c] === SOLID) {
      body[c] = 0;
      solid++;
    }
  return {
    nx: n[0],
    ny: n[1],
    nz: n[2],
    hmm: h * 1000,
    h,
    origin: [0, 0, 0],
    kind,
    body,
    fan: new Int16Array(N).fill(-1),
    wall: new Float64Array(N),
    pockets: [],
    pocket: new Int32Array(N).fill(-1),
    bodyCells: Int32Array.of(solid),
    bodies: [{ id: "wall", name: "wall", positions: new Float32Array(0), indices: new Uint32Array(0), k, watts: 0, emissivity: 0, material: "", component: false }],
    frames: [],
    leaky: [],
    walls: walls ?? { axes: new Uint8Array(0), faces: new Uint32Array(0), shares: new Float64Array(0) },
  };
}

/** whether the core solves the face between cells of kinds lo and hi for its velocity (kerf_fe::flow's FREE faces) */
const solved = (lo: number, hi: number) => lo !== SOLID && hi !== SOLID && lo !== SLIP && hi !== SLIP && lo !== INLET && hi !== INLET && !(lo === AMBIENT && hi === AMBIENT);

/** the core's x faces as it numbers them: the face below cell (i, j, k) */
const xFace = (n: V3, i: number, j: number, k: number) => i + (n[0] + 1) * (j + n[1] * k);

/** the turbulence the core starts from at an intensity of a speed and an eddy viscosity ratio (as Flow::start_turbulence) */
const startKw = (speed: number, ti: number, ratio: number, nu: number): [number, number] => {
  const k = Math.max(1.5 * (ti * speed) ** 2, 1e-14);
  return [k, Math.max(k / (Math.max(ratio, 1e-6) * nu), 1e-8)];
};

/**
 * Iterates the flow until its mass imbalance is a millionth of the flow through (kg/s) and no x velocity moves by
 * more than 1e-5 of the speed in an iteration, or `max` iterations; `after` runs after each (an inflow recycled).
 */
function settle(flow: CoreFlow, rhoQ: number, speed: number, max: number, after?: () => void): number {
  let last = flow.get(0);
  for (let it = 1; it <= max; it++) {
    const imb = flow.iterate();
    if (!Number.isFinite(imb)) throw new Error(`the flow came apart at iteration ${it}`);
    after?.();
    const now = flow.get(0);
    let moved = 0;
    for (let f = 0; f < now.length; f++) moved = Math.max(moved, Math.abs(now[f] - last[f]));
    last = now;
    if (it > 10 && imb < 1e-6 * rhoQ && moved < 1e-5 * speed) return it;
  }
  return max;
}

/** Driver and Seegmiller's step (1985): its height (m), the free stream (m/s), the air's viscosity (m²/s) */
export const STEP = { H: 0.0127, speed: 44.2, nu: 1.559e-5, reTheta: 5000, wake: 0.55, cells: 16, before: 10, after: 30, reattaches: 6.26 };

/**
 * The step: `cells` cells to a step height, the channel 8 steps high before it and 9 after, the air coming in `before`
 * steps upstream with a boundary layer on the floor (Coles' at the momentum thickness Reynolds number measured 4 steps
 * before the step, which it keeps that far) and leaving `after` steps downstream, the top a frictionless wall. Read:
 * where the air along the floor behind the step turns forward again, in step heights.
 */
export function backwardStep(): CaseRun {
  const core = feCoreNow();
  if (!hasCoreFlow(core)) throw new Error(NO_CORE);
  const { H, speed, nu, reTheta, wake, cells: s, before, after } = STEP;
  const n: V3 = [(before + after) * s + 2, 9 * s + 2, 3];
  const h = H / s;
  const kind = new Uint8Array(n[0] * n[1] * n[2]);
  const edge = before * s; // the last cell before the step
  let air = 0;
  for (let k = 0; k < n[2]; k++)
    for (let j = 0; j < n[1]; j++)
      for (let i = 0; i < n[0]; i++) {
        const c = i + n[0] * (j + n[1] * k);
        kind[c] = k !== 1 || j === n[1] - 1 ? SLIP : j === 0 || (i <= edge && j <= s) ? SOLID : i === 0 ? INLET : i === n[0] - 1 ? AMBIENT : FLUID;
        if (kind[c] === FLUID) air++;
      }
  const flow = new CoreFlow(core, boxGrid(n, h, kind), { rho: 1, nu, gravity: null, beta: 0, ambient: 20 });
  try {
    const [ti, ratio] = [0.001, 1];
    flow.start({ speed, intensity: ti, ratio, ambientIntensity: ti, ambientRatio: ratio });
    const u = flow.get(0),
      kk = flow.get(TURB_K),
      w = flow.get(OMEGA);
    // every face the flow solves starts at the free stream's speed
    for (let k = 0; k < n[2]; k++)
      for (let j = 0; j < n[1]; j++)
        for (let i = 1; i < n[0]; i++) {
          const c = i + n[0] * (j + n[1] * k);
          if (solved(kind[c - 1], kind[c])) u[xFace(n, i, j, k)] = speed;
        }
    // the boundary layer coming in, and the whole stretch before the step started from it
    const bl = colesLayer(reTheta, speed, nu, wake);
    const [kf, wf] = startKw(speed, ti, ratio, nu);
    for (let j = s + 1; j < n[1] - 1; j++) {
      const y = (j - s - 0.5) * h;
      const v = bl.speed(y),
        nut = bl.nut(y);
      const kc = nut > 0 ? Math.max((nut * bl.shear(y)) / Math.sqrt(BETA_STAR), kf) : kf;
      const wc = nut > 0 ? Math.max(kc / nut, wf) : wf;
      for (let i = 0; i <= edge; i++) {
        u[xFace(n, i + 1, j, 1)] = v;
        const c = i + n[0] * (j + n[1]);
        kk[c] = kc;
        w[c] = wc;
      }
    }
    flow.put(0, u);
    flow.put(TURB_K, kk);
    flow.put(OMEGA, w);
    const its = settle(flow, speed * 8 * H * h, speed, 5000);
    // the first row of x velocities behind the step: the last change from back to forward
    const ux = flow.get(0);
    const first = edge + 1; // the face at the step
    let xr = NaN,
      prev = NaN;
    for (let i = first; i < n[0] - 1; i++) {
      const v = ux[xFace(n, i, 1, 1)];
      if (prev < 0 && v >= 0) xr = (i - 1 - first + -prev / (v - prev)) / s;
      prev = v;
    }
    return { values: [xr], size: `${air.toLocaleString("en")} cells of air, ${its.toLocaleString("en")} iterations` };
  } finally {
    flow.drop();
  }
}

/** The heated duct: Re and Pr, the air's, its wall's conductivity (W/(m·K)) and the heat through it (W/m²) */
export const DUCT = { re: 50_000, pr: 0.7, cells: 16, lengths: 6, by: 4, dia: 0.02, rho: 1.2, nu: 1.5e-5, cp: 1006, ks: 100, qw: 1000 };

/** Gnielinski's Nusselt number for a fully developed turbulent flow in a smooth duct, with Petukhov's friction factor */
export function gnielinski(re: number, pr: number): number {
  const f = (0.79 * Math.log(re) - 1.64) ** -2;
  return ((f / 8) * (re - 1000) * pr) / (1 + 12.7 * Math.sqrt(f / 8) * (pr ** (2 / 3) - 1));
}

/**
 * The duct: `cells` cells across, `lengths` diameters long, a wall a cell thick round it whose faces to the air count
 * at the circle's true area; the air's speed, turbulence and temperature coming in copied from `by` diameters
 * downstream (the speed set so the Reynolds number on the grid duct's own hydraulic diameter is `re`), the wall
 * heated evenly. Read: the Nusselt number on the hydraulic diameter two diameters in, from the wall's mean
 * temperature and the air's bulk (flow-weighted) temperature there.
 */
export function heatedDuct(): CaseRun {
  const core = feCoreNow();
  if (!hasCoreFlow(core)) throw new Error(NO_CORE);
  const { re, pr, cells: d, lengths, by: byD, dia, rho, nu, cp, ks, qw } = DUCT;
  const h = dia / d,
    long = lengths * d,
    by = byD * d;
  const n: V3 = [long + 2, d + 4, d + 4];
  const r = 0.5 * d * h,
    mid = 0.5 * n[1] * h;
  const inside = (j: number, k: number) => ((j + 0.5) * h - mid) ** 2 + ((k + 0.5) * h - mid) ** 2 < r * r;
  const N = n[0] * n[1] * n[2];
  const cs: V3 = [1, n[0], n[0] * n[1]];
  const cell = (i: number, j: number, k: number) => i + n[0] * (j + n[1] * k);
  const kind = new Uint8Array(N);
  for (let k = 0; k < n[2]; k++)
    for (let j = 0; j < n[1]; j++) {
      const ring = !inside(j, k) && (inside(j + 1, k) || inside(j - 1, k) || inside(j, k + 1) || inside(j, k - 1));
      for (let i = 0; i < n[0]; i++) kind[cell(i, j, k)] = ring ? SOLID : !inside(j, k) ? SLIP : i === 0 ? INLET : i === n[0] - 1 ? AMBIENT : FLUID;
    }
  // the wall's true area: each face between air and the wall 1/(|ny| + |nz|) of its own, for the circle's normal
  const fd = (a: number): V3 => [n[0] + (a === 0 ? 1 : 0), n[1] + (a === 1 ? 1 : 0), n[2] + (a === 2 ? 1 : 0)];
  const share = [0, 1, 2].map((a) => new Float64Array(fd(a)[0] * fd(a)[1] * fd(a)[2]).fill(1));
  const axes: number[] = [],
    faces: number[] = [],
    shares: number[] = [];
  for (let a = 1; a < 3; a++) {
    const D = fd(a);
    for (let k = 0; k < D[2]; k++)
      for (let j = 0; j < D[1]; j++)
        for (let i = 0; i < D[0]; i++) {
          const x = [i, j, k];
          if (x[a] === 0 || x[a] === n[a]) continue;
          const up = cell(i, j, k),
            kl = kind[up - cs[a]],
            ku = kind[up];
          if (!((kl === FLUID && ku === SOLID) || (kl === SOLID && ku === FLUID))) continue;
          const p = [(j + 0.5) * h - mid, (k + 0.5) * h - mid];
          p[a - 1] = x[a] * h - mid;
          const face = i + D[0] * (j + D[1] * k);
          share[a][face] = Math.hypot(p[0], p[1]) / (Math.abs(p[0]) + Math.abs(p[1]));
          axes.push(a);
          faces.push(face);
          shares.push(share[a][face]);
        }
  }
  // the grid duct's own hydraulic diameter, halfway along: its air's area, the wall's true length round it
  const half = long >> 1;
  let area = 0,
    round = 0,
    air = 0;
  for (let k = 0; k < n[2]; k++)
    for (let j = 0; j < n[1]; j++) {
      const c = cell(half, j, k);
      if (kind[c] !== FLUID) continue;
      area += h * h;
      for (let b = 1; b < 3; b++) {
        const below = half + fd(b)[0] * (j + fd(b)[1] * k);
        if (kind[c - cs[b]] === SOLID) round += h * share[b][below];
        if (kind[c + cs[b]] === SOLID) round += h * share[b][below + (b === 1 ? fd(b)[0] : fd(b)[0] * fd(b)[1])];
      }
    }
  for (let c = 0; c < N; c++) if (kind[c] === FLUID) air++;
  const dh = (4 * area) / round;
  const speed = (re * nu) / dh;
  const walls = { axes: Uint8Array.from(axes), faces: Uint32Array.from(faces), shares: Float64Array.from(shares) };
  const ambient = 20;
  const flow = new CoreFlow(core, boxGrid(n, h, kind, ks, walls), { rho, nu, gravity: null, beta: 0, ambient });
  try {
    const [ti, ratio] = [0.05, 10];
    flow.start({ speed, intensity: ti, ratio, ambientIntensity: ti, ambientRatio: ratio });
    const u = flow.get(0);
    for (let k = 0; k < n[2]; k++)
      for (let j = 0; j < n[1]; j++)
        for (let i = 1; i < n[0]; i++) {
          const c = cell(i, j, k);
          if (solved(kind[c - 1], kind[c]) || (i === 1 && kind[c - 1] === INLET)) u[xFace(n, i, j, k)] = speed;
        }
    flow.put(0, u);
    const its = settle(flow, rho * speed * area, speed, 5000, () => flow.recycle(0, by));
    // the heat: through the wall evenly, the air coming in at a bulk temperature of the surroundings'
    const kAir = (rho * cp * nu) / pr;
    const heat = new CoreHeat(flow, { name: "air", rho, nu, cp, k: kAir, beta: 0 }, ambient);
    const fdx = [fd(0), fd(1), fd(2)];
    const step = (b: number) => (b === 1 ? fdx[1][0] : fdx[2][0] * fdx[2][1]);
    for (let k = 0; k < n[2]; k++)
      for (let j = 0; j < n[1]; j++)
        for (let i = 1; i < n[0] - 1; i++) {
          const c = cell(i, j, k);
          if (kind[c] !== SOLID) continue;
          for (let b = 1; b < 3; b++) {
            const below = i + fdx[b][0] * (j + fdx[b][1] * k);
            if (kind[c - cs[b]] === FLUID) heat.q[c] += qw * h * h * share[b][below];
            if (kind[c + cs[b]] === FLUID) heat.q[c] += qw * h * h * share[b][below + step(b)];
          }
        }
    flow.sync();
    const nusselt = (i: number) => {
      let ut = 0,
        us = 0,
        tw = 0,
        aw = 0;
      for (let k = 0; k < n[2]; k++)
        for (let j = 0; j < n[1]; j++) {
          const c = cell(i, j, k);
          if (kind[c] !== FLUID) continue;
          const v = 0.5 * (flow.U[0][xFace(n, i, j, k)] + flow.U[0][xFace(n, i + 1, j, k)]);
          ut += v * flow.T[c];
          us += v;
          for (let b = 1; b < 3; b++) {
            const below = i + fdx[b][0] * (j + fdx[b][1] * k);
            for (const [nb, face] of [
              [c - cs[b], below],
              [c + cs[b], below + step(b)],
            ])
              if (kind[nb] === SOLID) {
                // the wall's face, half a cell of its conduction from its cell's middle
                tw += share[b][face] * (flow.T[nb] - (qw * 0.5 * h) / ks);
                aw += share[b][face];
              }
          }
        }
      return (qw * dh) / (kAir * (tw / aw - ut / us));
    };
    // the heat and the temperatures coming in in turn, until the Nusselt number settles
    let nuNow = NaN,
      rounds = 0;
    for (; rounds < 60; ) {
      heat.solve(null, { tol: 1e-10, maxIter: 300, radiation: false });
      flow.recycle(0, by, ambient);
      rounds++;
      const was = nuNow;
      nuNow = nusselt(2 * d);
      if (rounds > 3 && Math.abs(nuNow - was) < 1e-5 * nuNow) break;
    }
    return { values: [nuNow], size: `${air.toLocaleString("en")} cells of air, ${its.toLocaleString("en")} iterations, ${rounds} heat solves` };
  } finally {
    flow.drop();
  }
}
