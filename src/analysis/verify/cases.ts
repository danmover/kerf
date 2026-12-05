// The verification cases: published benchmarks with known answers, set up in code and solved by Kerf's own solvers,
// so the app can show Kerf's answer next to the published one (Settings → Simulation) and CI can fail a solver that
// drifts (tests/verify.test.ts, against what recorded.json holds). Each solver row of the master plan's accuracy table
// has its benchmarks here; those today's solvers cannot set up yet say which stage brings them.
//
// Units are Kerf's: mm, N, MPa, kg, s, °C (W/(m·K) for conductivity, as the materials give it).

import { runStructural, type FeaPart, type StructuralInput, type StructuralResult } from "../fe/structural";
import type { ThermalInput } from "../fe/thermal";
import { JOINT_DAMPING } from "../fe/vibration";
import type { V3 } from "../fe/voxel";
import { mechMaterial, type MechMaterial } from "../materials";
import { JOINTS, thermalMaterial } from "../thermalMaterials";
import { electricMaterial } from "../electricMaterials";
import { RESOLUTION_TARGET, type RegionSpec } from "../spec";
import { MechSystem } from "../../sim/mech/system";
import { FRAME, type MechModel } from "../../sim/mech/model";
import { backwardStep, DUCT, gnielinski, heatedDuct, STEP } from "./flowCases";
import { alongPath, ball, domeMesh, hollowBall, quarterBall, quarterEllipse, rod, roofMesh, stripPlate, turned, type Shape, type V2 } from "./shapes";

export type VerifySolver = "stress" | "shells" | "contact" | "buckling" | "modes" | "heat" | "flow" | "airflow" | "motion";

export const SOLVER_NAMES: Record<VerifySolver, string> = {
  stress: "Stress",
  shells: "Shells",
  contact: "Contact",
  buckling: "Buckling",
  modes: "Vibration",
  heat: "Heat",
  flow: "Cooling flow",
  airflow: "Airflow",
  motion: "Mechanisms",
};

export interface Quantity {
  /** what is read, in words */
  name: string;
  unit: string;
  /** the published answer */
  reference: number;
  /** judged by its difference from the reference in its unit (a drift that should be nil), not as a share of it */
  absolute?: boolean;
  /** bands of its own, where the plan gives this one a different band from the rest of its case */
  plan?: number;
  target?: number;
}

export interface VerifyCase {
  id: string;
  title: string;
  solver: VerifySolver;
  /** where the published answer comes from */
  source: string;
  /** the set-up in a sentence or two */
  setup: string;
  quantities: Quantity[];
  /** the master plan's band and this stage's tighter target: shares of the reference (differences, for absolute ones) */
  plan: number;
  target: number;
  /** solves it on today's solvers; absent while they cannot, and `pending` says which stage brings it, and why */
  run?: () => CaseRun;
  pending?: { stage: string; why: string };
}

export interface CaseRun {
  values: number[];
  /** what it was solved on: elements, steps */
  size: string;
}

const STANDARD = RESOLUTION_TARGET.standard;
/** the Euler column's buckling load factor: π²EI / 4L² over its 1000 N (steel, 10 × 10 mm, 200 mm tall, held at its foot) */
const EULER_COLUMN = (Math.PI ** 2 * 210000 * (10 ** 4 / 12)) / (4 * 200 * 200) / 1000;
/** the NAFEMS benchmarks' steel */
const NAFEMS_STEEL: MechMaterial = { ...mechMaterial("Steel"), name: "NAFEMS steel", E: 210000, nu: 0.3 };

const part = (name: string, s: Shape): FeaPart => ({ id: name, name, mesh: s.mesh, material: 0 });
const faceOf = (name: string, s: Shape, f: string, within?: Extract<RegionSpec, { t: "box" }>): RegionSpec => ({ t: "tris", part: name, tris: s.faces[f], name: f, ...(within ? { within } : {}) });
const sideOf = (name: string, dir: V3): RegionSpec => ({ t: "face", part: name, dir });
/** a slab of space round z = 0: where a plate's middle is held so it stays put without being held flat */
const MIDPLANE: Extract<RegionSpec, { t: "box" }> = { t: "box", at: [0, 0, 0], size: [1e7, 1e7, 0] };

/** the elements a case's solve asks for: the standard setting, unless a study of finer meshes asks for more */
let elementTarget = STANDARD;
export function atResolution<T>(target: number, fn: () => T): T {
  const was = elementTarget;
  elementTarget = target;
  try {
    return fn();
  } finally {
    elementTarget = was;
  }
}

function solve(over: Partial<StructuralInput> & Pick<StructuralInput, "parts">): StructuralResult {
  return runStructural({ label: "verification", materials: [NAFEMS_STEEL], supports: [], loads: [], target: elementTarget, printed: false, buildDir: [0, 0, 1], safety: 2, ...over });
}
const size = (r: StructuralResult) => `${r.mesh.elements.toLocaleString("en")} elements`;
/** the square plate's buckling load factor (simply supported, k = 4): 4π²D/b² per mm of its 200 mm edge over its 1000 N */
const SQUARE_PLATE = ((4 * Math.PI ** 2 * ((70000 * 8) / (12 * (1 - 0.09)))) / 200 ** 2) * (200 / 1000);
/** an aluminium plate 200 × 200 × 2 mm as a thin wall, simply supported all round, pushed on two opposite edges with 1000 N */
function squarePlate(buckling: StructuralInput["buckling"]): Partial<StructuralInput> & Pick<StructuralInput, "parts"> {
  const a = 200,
    t = 2;
  const AL: MechMaterial = { ...NAFEMS_STEEL, name: "aluminium", E: 70000, nu: 0.3 };
  const held = (dir: V3) => ({ region: sideOf("plate", dir), dir: [0, 0, 1] as V3 });
  const pin = (at: V3, dir: V3) => ({ region: { t: "sphere", at, r: 1 } as RegionSpec, dir });
  return {
    parts: [{ id: "plate", name: "plate", mesh: quadBox([0, 0, 0], [a, a, t]), material: 0, shell: { kind: "sheet", t } }],
    materials: [AL],
    elements: "shells",
    supports: [held([-1, 0, 0]), held([1, 0, 0]), held([0, -1, 0]), held([0, 1, 0]), pin([a / 2, a / 2, t], [1, 0, 0]), pin([a / 2, a / 2, t], [0, 1, 0]), pin([a / 2 + 40, a / 2, t], [0, 1, 0])],
    loads: [
      { t: "force", region: sideOf("plate", [1, 0, 0]), f: [-1000, 0, 0] },
      { t: "force", region: sideOf("plate", [-1, 0, 0]), f: [1000, 0, 0] },
    ],
    buckling,
  };
}
/** a study's size, and where its buckling loads or frequencies were found on a coarser mesh of their own, that one's */
const eigSize = (r: StructuralResult, what: string, of?: { elements?: number }) => (of?.elements ? `${size(r)}; ${what} on ${of.elements.toLocaleString("en")}` : size(r));
function probe(r: StructuralResult, i = 0) {
  const p = r.probes?.[i];
  if (!p) throw new Error(`probe ${i + 1} is off the parts`);
  return p;
}

/** The surface vertex of a result nearest a point: its index in the part's fields. */
function nearestVertex(r: StructuralResult, p: V3, pi = 0): number {
  const f = r.parts[pi];
  let best = 0,
    bd = Infinity;
  for (let v = 0; v < f.positions.length / 3; v++) {
    const d = Math.hypot(f.positions[3 * v] - p[0], f.positions[3 * v + 1] - p[1], f.positions[3 * v + 2] - p[2]);
    if (d < bd) [bd, best] = [d, v];
  }
  return best;
}

/** A box's surface with each face split into a grid, so results can be read along it. */
function gridBox(lo: V3, hi: V3, div: V3) {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let a = 0; a < 3; a++)
    for (const side of [0, 1]) {
      const u = (a + 1) % 3,
        v = (a + 2) % 3;
      const nu = div[u],
        nv = div[v];
      const base = pos.length / 3;
      for (let j = 0; j <= nv; j++)
        for (let i = 0; i <= nu; i++) {
          const p = [0, 0, 0];
          p[a] = side ? hi[a] : lo[a];
          p[u] = lo[u] + ((hi[u] - lo[u]) * i) / nu;
          p[v] = lo[v] + ((hi[v] - lo[v]) * j) / nv;
          pos.push(...p);
        }
      for (let j = 0; j < nv; j++)
        for (let i = 0; i < nu; i++) {
          const q = base + i + (nu + 1) * j;
          if (side) idx.push(q, q + 1, q + nu + 2, q, q + nu + 2, q + nu + 1);
          else idx.push(q, q + nu + 2, q + 1, q, q + nu + 1, q + nu + 2);
        }
    }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

/** A box's surface, two triangles a face, outward (as the thin-wall tests build their plates). */
function quadBox(lo: V3, hi: V3) {
  const [x0, y0, z0] = lo,
    [x1, y1, z1] = hi;
  const P: number[] = [];
  const T: number[] = [];
  const quad = (a: V3, b: V3, c: V3, d: V3) => {
    const o = P.length / 3;
    P.push(...a, ...b, ...c, ...d);
    T.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
  quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
  quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
  quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
  quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
  return { positions: new Float32Array(P), indices: new Uint32Array(T) };
}

/** NAFEMS LE1 and LE10's plan: a quarter of an elliptic ring, inner half-axes 2000 × 1000, outer 3250 × 2750. */
const ellipticRing = (z0: number, z1: number) => stripPlate(quarterEllipse(2000, 1000, 64), quarterEllipse(3250, 2750, 64), z0, z1);

/** Peterson's net-section factor for a central hole in a plate of finite width (Howland's solution as fitted). */
const holeKtNet = (dw: number) => 2 + 0.284 * (1 - dw) - 0.6 * (1 - dw) ** 2 + 1.32 * (1 - dw) ** 3;

/** The complete elliptic integral of the first kind, K(k), by the arithmetic-geometric mean. */
function ellipticK(k: number): number {
  let a = 1,
    b = Math.sqrt(1 - k * k);
  for (let i = 0; i < 30 && Math.abs(a - b) > 1e-15; i++) [a, b] = [(a + b) / 2, Math.sqrt(a * b)];
  return Math.PI / (2 * a);
}

const G = 9.80665;
const PENDULUM = { L: 0.5, m: 1, Ic: 1e-6, swing: (20 * Math.PI) / 180, seconds: 60, dt: 1e-3 };

/** Hertz: a sphere of radius R pressed on a flat of the same steel with force F, the peak pressure. */
function hertzPeak(F: number, R: number, E: number, nu: number): number {
  const Es = E / (2 * (1 - nu * nu));
  return ((6 * F * Es * Es) / (Math.PI ** 3 * R * R)) ** (1 / 3);
}

/** and the radius of the round patch it presses over */
function hertzRadius(F: number, R: number, E: number, nu: number): number {
  const Es = E / (2 * (1 - nu * nu));
  return ((3 * F * R) / (4 * Es)) ** (1 / 3);
}

/**
 * VDI 2230 Part 1: the preload a tightening torque M gives a metric thread d × P (VDI's R13 with its flank angle,
 * 0.16·P + μ·(0.58·d2 + Dkm/2)), its head bearing between dW across and the hole dh, friction μ on thread and head.
 */
function vdiPreload(M: number, d: number, P: number, dW: number, dh: number, mu: number): number {
  const d2 = d - 0.6495 * P;
  return M / (0.16 * P + mu * (0.58 * d2 + (dW + dh) / 4));
}

/**
 * and the stiffness of the parts a through bolt and nut clamp (w = 1), lK long, by VDI's deformation cones from each
 * bearing face (tan φ = 0.362 + 0.032·ln(βL/2) + 0.153·ln y), where the parts reach past the cones (DA at least dW +
 * lK·tan φ)
 */
function vdiJoint(dW: number, dh: number, lK: number, DA: number, E: number): number {
  const tan = 0.362 + 0.032 * Math.log(lK / dW / 2) + 0.153 * Math.log(DA / dW);
  const reach = dW + lK * tan;
  if (DA < reach) throw new Error("the parts do not reach past VDI's cones");
  const dP = (2 * Math.log(((dW + dh) * (reach - dh)) / ((dW - dh) * (reach + dh)))) / (E * Math.PI * dh * tan);
  return 1 / dP;
}

/**
 * Oberst's free layer: the share of a beam's bending strain energy that a layer bonded along one face holds, so the
 * beam's loss factor over the layer's where the beam itself loses none; e = E₂/E₁, h = h₂/h₁ (Oberst and Frankenfeld,
 * Acustica 2, 1952; ASTM E756).
 */
function oberstShare(e: number, h: number): number {
  return (e * h * (3 + 6 * h + 4 * h * h + 2 * e * h ** 3 + e * e * h ** 4)) / ((1 + e * h) * (1 + 4 * e * h + 6 * e * h * h + 4 * e * h ** 3 + e * e * h ** 4));
}

/** the Oberst beam: a steel strip and the damping layer along its top (their loss factors) */
const OBERST = { L: 300, w: 20, h1: 4, h2: 8, E2: 7000, loss: 0.4 };

/** the moments the bar cooling over time is read at, as Fourier numbers αt/L² */
const WARM_FO = [0.1, 0.3, 1];
/**
 * the steel wire warming by its own current: 3 A through its R₂₀ = ρL/A, its heat rising α·P₂₀ a degree, still air over
 * its sides' 400 mm²; where it settles, and its time constant ρc·V over what the air takes beyond that rise (s)
 */
const WIRE = (() => {
  const tm = thermalMaterial("Steel");
  const p20 = 9 * ((1.6e-7 * 0.1) / 1e-6);
  const net = 10 * 400e-6 - 0.0045 * p20;
  return { rise: p20 / net, tau: ((tm.density / 1000) * tm.cp * 100) / net, at: [1, 2, 3] };
})();
/**
 * How far the sealed end of a slab has gone from its start towards the temperature its other face is held at, at
 * Fourier number αt/L²: 1 − Σ 4(−1)ⁿ/((2n+1)π)·exp(−((2n+1)π/2)²·Fo).
 */
function sealedEnd(fo: number): number {
  let s = 0;
  for (let n = 0; n < 200; n++) {
    const term = ((4 * (n % 2 ? -1 : 1)) / ((2 * n + 1) * Math.PI)) * Math.exp(-((((2 * n + 1) * Math.PI) / 2) ** 2) * fo);
    s += term;
    if (Math.abs(term) < 1e-16) break;
  }
  return 1 - s;
}

/**
 * The ball inside the hollow ball (mm, W, emissivity): the hollow's inside from conduction through it (its outside at
 * 20 °C), then the ball's surface from the radiation across the gap, in kelvin; its rise above 20 °C.
 */
const SPHERES = {
  r1: 20,
  r2: 40,
  r3: 46,
  q: 5,
  e: 0.8,
  rise(): number {
    const { r1, r2, r3, q, e } = SPHERES;
    const t2 = 293.15 + (q / (4 * Math.PI * (thermalMaterial("Aluminum 6061").k / 1000))) * (1 / r2 - 1 / r3);
    const t1 = (t2 ** 4 + (q * (1 / e + ((1 - e) / e) * (r1 / r2) ** 2)) / (5.670374e-14 * 4 * Math.PI * r1 * r1)) ** 0.25;
    return t1 - 293.15;
  },
};

function heat(over: Partial<ThermalInput>): ThermalInput {
  return { heat: [], fixed: [], cooling: 0, coolingText: "none", films: [], ambient: 20, ...over };
}

/**
 * The bimetal strip: steel under brass, 1 mm each, warmed 100 K; the two given one Poisson's ratio, as Timoshenko's
 * strip has (unlike ones bend a strip several times wider than it is thick a few hundredths of a percent apart along
 * and across); its curvature by his formula (1/mm), κ = 6(α₂ − α₁)ΔT(1 + m)² / (h·(3(1 + m)² + (1 + mn)(m² + 1/(mn)))).
 */
const BIMETAL = (() => {
  const [steel, brass] = [mechMaterial("Steel"), mechMaterial("Brass")].map((m) => ({ ...m, nu: 0.3 }));
  const [a1, a2] = [thermalMaterial("Steel").alpha, thermalMaterial("Brass").alpha];
  const [m, n, h, dt] = [1, steel.E / brass.E, 2, 100];
  return { steel, brass, dt, k: (6 * (a2 - a1) * dt * (1 + m) ** 2) / (h * (3 * (1 + m) ** 2 + (1 + m * n) * (m * m + 1 / (m * n)))) };
})();

/** The curvatures along and across (1/mm, bowing up in the middle) of part k's underside (z = 0) over x0..x1 × y0..y1: a quadratic fitted to how far its vertices move up. */
function undersideBow(r: StructuralResult, k: number, x0: number, x1: number, y0: number, y1: number): [number, number] {
  const f = r.parts[k];
  const A = Array.from({ length: 6 }, () => new Array<number>(7).fill(0));
  for (let v = 0; v < f.positions.length / 3; v++) {
    const [x, y, z] = [f.positions[3 * v], f.positions[3 * v + 1], f.positions[3 * v + 2]];
    if (Math.abs(z) > 1e-9 || x < x0 - 1e-9 || x > x1 + 1e-9 || y < y0 - 1e-9 || y > y1 + 1e-9) continue;
    const row = [1, x, y, x * x, x * y, y * y];
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 6; b++) A[a][b] += row[a] * row[b];
      A[a][6] += row[a] * f.disp[3 * v + 2];
    }
  }
  for (let c = 0; c < 6; c++) {
    let p = c;
    for (let q = c + 1; q < 6; q++) if (Math.abs(A[q][c]) > Math.abs(A[p][c])) p = q;
    [A[c], A[p]] = [A[p], A[c]];
    for (let q = 0; q < 6; q++)
      if (q !== c) {
        const g = A[q][c] / A[c][c];
        for (let b = c; b < 7; b++) A[q][b] -= g * A[c][b];
      }
  }
  return [(-2 * A[3][6]) / A[3][3], (-2 * A[5][6]) / A[5][5]];
}

export const CASES: VerifyCase[] = [
  {
    id: "nafems-le1",
    title: "NAFEMS LE1: elliptic membrane",
    solver: "stress",
    source: "NAFEMS, The Standard NAFEMS Benchmarks (1990), test LE1",
    setup: "A quarter of an elliptic ring 100 mm thick, pulled outward round its outer edge at 10 MPa and held by symmetry along its straight edges. Read: the hoop stress at the narrow end of the hole.",
    quantities: [{ name: "σyy at D (2000, 0)", unit: "MPa", reference: 92.7 }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const s = ellipticRing(-50, 50);
      const r = solve({
        parts: [part("ring", s)],
        supports: [
          { region: faceOf("ring", s, "start"), dir: [0, 1, 0] },
          { region: faceOf("ring", s, "end"), dir: [1, 0, 0] },
          { region: faceOf("ring", s, "start", MIDPLANE), dir: [0, 0, 1] },
          { region: faceOf("ring", s, "end", MIDPLANE), dir: [0, 0, 1] },
        ],
        loads: [{ t: "pressure", region: faceOf("ring", s, "outer"), p: -10 }],
        probes: [[2000, 0, 0]],
      });
      return { values: [probe(r).stress[1]], size: size(r) };
    },
  },
  {
    id: "nafems-le10",
    title: "NAFEMS LE10: thick plate under pressure",
    solver: "stress",
    source: "NAFEMS, The Standard NAFEMS Benchmarks (1990), test LE10",
    setup: "The same elliptic ring 600 mm thick, 1 MPa on its top face, its outer face held across and along at its middle. Read: the stress across the ring at the top of the hole's narrow end.",
    quantities: [{ name: "σyy at D (2000, 0, 300)", unit: "MPa", reference: -5.38 }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const s = ellipticRing(-300, 300);
      const r = solve({
        parts: [part("plate", s)],
        supports: [
          { region: faceOf("plate", s, "start"), dir: [0, 1, 0] },
          { region: faceOf("plate", s, "end"), dir: [1, 0, 0] },
          { region: faceOf("plate", s, "outer"), dir: [1, 0, 0] },
          { region: faceOf("plate", s, "outer"), dir: [0, 1, 0] },
          { region: faceOf("plate", s, "outer", MIDPLANE), dir: [0, 0, 1] },
        ],
        loads: [{ t: "pressure", region: faceOf("plate", s, "top"), p: 1 }],
        probes: [[2000, 0, 300]],
      });
      return { values: [probe(r).stress[1]], size: size(r) };
    },
  },
  {
    id: "hole-kt",
    title: "Plate with a hole in tension",
    solver: "stress",
    source: "Pilkey and Pilkey, Peterson's Stress Concentration Factors, 3rd ed. (2008), finite-width plate with a central hole",
    setup: "A plate 100 mm wide and 5 mm thick with a 25 mm hole, pulled at 100 MPa (a quarter of it, by symmetry). Read: the peak stress at the hole's edge over the pull, its stress concentration factor.",
    quantities: [{ name: "Kt (gross section)", unit: "", reference: holeKtNet(0.25) / 0.75 }],
    plan: 0.05,
    target: 0.03,
    run: () => {
      const r0 = 12.5,
        W = 50,
        L = 150;
      const n = 96;
      const hole = Array.from({ length: n + 1 }, (_, i) => [r0 * Math.cos((Math.PI / 2) * (i / n)), r0 * Math.sin((Math.PI / 2) * (i / n))] as V2);
      // the outline from the far end's foot, round the corner, to the top edge's middle: the corner falls on a step
      const outline = alongPath([[L, 0], [L, W], [0, W]], n);
      const s = stripPlate(hole, outline, -2.5, 2.5, (i) => ((outline[i][0] + outline[i + 1][0]) / 2 > L - 1e-6 ? "far end" : "side"));
      const r = solve({
        parts: [part("plate", s)],
        supports: [
          { region: faceOf("plate", s, "start"), dir: [0, 1, 0] },
          { region: faceOf("plate", s, "end"), dir: [1, 0, 0] },
          { region: faceOf("plate", s, "start", MIDPLANE), dir: [0, 0, 1] },
          { region: faceOf("plate", s, "end", MIDPLANE), dir: [0, 0, 1] },
        ],
        loads: [{ t: "pressure", region: faceOf("plate", s, "far end"), p: -100 }],
        probes: [[0, r0, 0]],
      });
      return { values: [probe(r).stress[0] / 100], size: size(r) };
    },
  },
  {
    id: "cantilever",
    title: "End-loaded cantilever",
    solver: "stress",
    source: "Timoshenko and Gere, Mechanics of Materials: bending PL³/3EI plus shear PL/κGA, κ = 5/6",
    setup: "A steel bar 100 × 10 × 10 mm held at one end, 100 N down on the other. Read: how far its loaded end moves.",
    quantities: [{ name: "end movement", unit: "mm", reference: (100 * 100 ** 3) / (3 * 210000 * (10 ** 4 / 12)) + (100 * 100) / ((5 / 6) * (210000 / 2.6) * 100) }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const r = solve({
        parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
        supports: [{ region: sideOf("bar", [-1, 0, 0]) }],
        loads: [{ t: "force", region: sideOf("bar", [1, 0, 0]), f: [0, 0, -100] }],
        probes: [[100, 5, 5]],
      });
      return { values: [-probe(r).disp[2]], size: size(r) };
    },
  },
  {
    id: "hertz",
    title: "Hertz contact: a ball on a flat",
    solver: "contact",
    source: "Johnson, Contact Mechanics (1985), eq. 4.23",
    setup: "A steel ball 20 mm across pressed on a steel block with 100 N, without friction (a quarter of each, held by symmetry). Read: the peak contact pressure and the radius of the patch they press over.",
    quantities: [
      { name: "peak pressure", unit: "MPa", reference: hertzPeak(100, 10, 210000, 0.3) },
      { name: "contact radius", unit: "mm", reference: hertzRadius(100, 10, 210000, 0.3) },
    ],
    plan: 0.05,
    target: 0.03,
    run: () => {
      const ball = quarterBall(10, 40, 24, 2);
      const r = solve({
        parts: [
          { id: "ball", name: "ball", mesh: ball.mesh, normals: ball.normals, material: 0 },
          { id: "block", name: "block", mesh: gridBox([0, 0, -5], [10, 10, 0], [4, 4, 2]), material: 0 },
        ],
        supports: [
          { region: sideOf("block", [0, 0, -1]) },
          ...(["ball", "block"] as const).flatMap((p) => [
            { region: sideOf(p, [-1, 0, 0]), dir: [1, 0, 0] as V3 },
            { region: sideOf(p, [0, -1, 0]), dir: [0, 1, 0] as V3 },
          ]),
        ],
        loads: [{ t: "force", region: sideOf("ball", [0, 0, 1]), f: [0, 0, -25] }],
        touching: { pairs: [{ a: "ball", b: "block", mu: 0, lift: true }] },
      });
      const t = r.touching?.[0];
      // (the peak from looks round it as fine as the contact needs: the study's elements are wider than where it presses)
      if (!t?.peak.band || t.peak.band.singular || !t.patch) throw new Error("the ball's contact pressure did not settle in finer looks");
      // (a quarter of the round patch)
      return { values: [t.peak.value, Math.sqrt((4 * t.patch.area) / Math.PI)], size: size(r) };
    },
  },
  {
    id: "vdi2230",
    title: "A bolted joint: VDI 2230's M10 through bolt",
    solver: "contact",
    source: "VDI 2230 Part 1 (2015): the tightening torque's preload and the clamped parts' deformation cones (an estimate: finite element studies find the parts softer, Bruzzone, Delprete and Rosso 2019)",
    setup:
      "An M10 8.8 bolt (head 16 mm across) through two steel sleeves 10 mm long, 11 mm bore and 32 mm across, with a nut, done up to 50 N·m with friction 0.14 on its thread and head; the faces it clamps do not slip, as VDI's cones take them. Read: its tension, and the sleeves' stiffness (the tension over how far its head's and nut's bearing faces close).",
    quantities: [
      { name: "bolt tension", unit: "N", reference: vdiPreload(50000, 10, 1.5, 16, 11, 0.14), target: 0.005 },
      { name: "clamped parts' stiffness", unit: "N/mm", reference: vdiJoint(16, 11, 20, 32, 210000) },
    ],
    plan: 0.05,
    target: 0.05,
    run: () => {
      const tube = (ri: number, ro: number, z0: number, z1: number) => turned([[ri, z0], [ro, z0], [ro, z1], [ri, z1]]);
      const parts: FeaPart[] = [
        {
          id: "bolt",
          name: "bolt",
          mesh: turned([[0, -10], [5, -10], [5, 20], [8, 20], [8, 26.4], [0, 26.4]]),
          material: 0,
          joining: true,
          bolt: { headTop: [0, 0, 26.4], outward: [0, 0, 1], size: "M10", headD: 16, headH: 6.4, grade: "8.8" },
        },
        { id: "nut", name: "nut", mesh: tube(5, 8, -8, 0), material: 0, joining: true, threads: "nut" },
        part("upper", { mesh: tube(5.5, 16, 10, 20), faces: {} }),
        part("lower", { mesh: tube(5.5, 16, 0, 10), faces: {} }),
      ];
      const r = solve({
        parts,
        // (held at a point on the lower sleeve's side: tightened, the joint pulls only on itself)
        supports: [{ region: { t: "sphere", at: [16, 0, 5], r: 1.2 } }],
        preload: [{ part: "bolt", torque: 50000 }],
        touching: { pairs: [], all: { mu: "rough", lift: true } },
      });
      const b = r.bolts?.[0];
      if (!b?.stiffness) throw new Error("the bolt's joint stiffness was not read");
      return { values: [b.force, b.stiffness.joint], size: size(r) };
    },
  },
  {
    id: "euler-column",
    title: "Euler column, fixed at its foot",
    solver: "buckling",
    source: "Timoshenko and Gere, Theory of Elastic Stability (1961): P = π²EI / 4L²",
    setup: "A steel column 10 × 10 mm and 200 mm tall, held at its foot, 1000 N down on its top. Read: the load factor it buckles at.",
    quantities: [{ name: "buckling factor", unit: "", reference: EULER_COLUMN }],
    plan: 0.03,
    target: 0.01,
    run: () => {
      const r = solve({
        parts: [{ id: "col", name: "col", mesh: gridBox([0, 0, 0], [10, 10, 200], [4, 4, 20]), material: 0 }],
        supports: [{ region: sideOf("col", [0, 0, -1]) }],
        loads: [{ t: "force", region: sideOf("col", [0, 0, 1]), f: [0, 0, -1000] }],
        buckling: { modes: 1 },
      });
      return { values: [r.buckling!.factors[0]], size: eigSize(r, "buckling", r.buckling) };
    },
  },
  {
    id: "imperfect-column",
    title: "Euler column drawn a thousandth of its length off true",
    solver: "buckling",
    source: "Southwell (1932): a column drawn δ₀ off true in its buckled shape bows a further δ₀·λ/(λcr − λ) under λ times its load, so δ against δ/λ is a line of slope 1/λcr; Timoshenko and Gere (1961) for λcr",
    setup:
      "The Euler column (steel, 10 × 10 mm and 200 mm tall, held at its foot, 1000 N down on its top) drawn 0.2 mm off true in its first buckled shape and loaded on past its buckling load, bending and turning as far as they go. Read: Southwell's buckling load factor from the path up to it, and the load factor at which its top has bowed ten times as far as it was drawn off (10/11 of the buckling load).",
    quantities: [
      { name: "Southwell's buckling factor", unit: "", reference: EULER_COLUMN },
      { name: "load factor at a bow of 2 mm", unit: "", reference: (EULER_COLUMN * 10) / 11 },
    ],
    plan: 0.03,
    target: 0.01,
    run: () => {
      const r = solve({
        parts: [{ id: "col", name: "col", mesh: gridBox([0, 0, 0], [10, 10, 200], [4, 4, 20]), material: 0 }],
        supports: [{ region: sideOf("col", [0, 0, -1]) }],
        loads: [{ t: "force", region: sideOf("col", [0, 0, 1]), f: [0, 0, -1000] }],
        buckling: { modes: 1, imperfection: 0.2 },
      });
      const lg = r.buckling?.large;
      if (!lg?.southwell) throw new Error("the column's path past its buckling load was not followed");
      // the load at a bow of 2 mm, between the path's points round it along Southwell's line (bow / load straight
      // against bow), which the path follows where a straight line between its points would cut the bend short
      const k = lg.path.findIndex((p) => p.along >= 2);
      if (k < 2) throw new Error("the column's path did not bow 2 mm");
      const [a, b] = [lg.path[k - 1], lg.path[k]];
      const q = a.along / a.lam + ((2 - a.along) / (b.along - a.along)) * (b.along / b.lam - a.along / a.lam);
      return { values: [lg.southwell, 2 / q], size: `${eigSize(r, "buckling", r.buckling)}; ${lg.steps} steps past it` };
    },
  },
  {
    id: "plate-buckling",
    title: "Square plate pushed on two edges",
    solver: "buckling",
    source: "Timoshenko and Gere, Theory of Elastic Stability (1961): N = kπ²D / b², k = 4",
    setup: "An aluminium plate 200 × 200 × 2 mm, simply supported all round, pushed on two opposite edges with 1000 N. Read: the load factor it buckles at (as a thin wall).",
    quantities: [{ name: "buckling factor", unit: "", reference: SQUARE_PLATE }],
    plan: 0.03,
    target: 0.01,
    run: () => {
      const r = solve(squarePlate({ modes: 1 }));
      return { values: [r.buckling!.factors[0]], size: eigSize(r, "buckling", r.buckling) };
    },
  },
  {
    id: "imperfect-plate",
    title: "Square plate drawn a hundredth of its thickness off true",
    solver: "buckling",
    source:
      "Timoshenko and Gere (1961) for λcr (k = 4); von Kármán's plate drawn W₀ off true in its buckled shape bows a further W₀·λ/(λcr − λ) while its bow W is small beside its thickness t, and with Marguerre's one term λ/λcr = 1 − W₀/W + β·(W² − W₀²)/t² as it stiffens, which the read-off fits (Southwell's line, β = 0, reads a plate's buckling load high)",
    setup:
      "The square plate (aluminium, 200 × 200 × 2 mm, simply supported all round, pushed on two opposite edges with 1000 N) drawn 0.02 mm off true in its first buckled shape and loaded on past its buckling load as a thin wall, its bending followed as it grows. Read: its buckling load factor read off the path up to a bow of its thickness, and the load factor at which it has bowed as far again as it was drawn off (half its buckling load).",
    quantities: [
      { name: "buckling factor read off its path", unit: "", reference: SQUARE_PLATE },
      { name: "load factor at a further bow of 0.02 mm", unit: "", reference: SQUARE_PLATE / 2 },
    ],
    plan: 0.03,
    target: 0.01,
    run: () => {
      const r = solve(squarePlate({ modes: 1, imperfection: 0.02 }));
      const lg = r.buckling?.large;
      if (!lg?.readOff) throw new Error("the plate's path past its buckling load was not followed");
      // the load at a further bow of 0.02 mm, between the path's points round it along Southwell's line (bow / load
      // straight against bow), which a plate's small bow follows
      const k = lg.path.findIndex((p) => p.along >= 0.02);
      if (k < 2) throw new Error("the plate's path did not bow 0.02 mm");
      const [a, b] = [lg.path[k - 1], lg.path[k]];
      const q = a.along / a.lam + ((0.02 - a.along) / (b.along - a.along)) * (b.along / b.lam - a.along / a.lam);
      return { values: [lg.readOff, 0.02 / q], size: `${eigSize(r, "buckling", r.buckling)}; its path on ${lg.elements.toLocaleString("en")}, ${lg.steps} steps past it` };
    },
  },
  {
    id: "scordelis-lo",
    title: "Scordelis–Lo roof",
    solver: "shells",
    source: "MacNeal and Harder, A proposed standard set of problems to test finite element accuracy (1985)",
    setup: "A cylindrical roof of radius 25 and length 50 spanning 80°, 0.25 thick, under its own weight of 90 per unit area, held by diaphragms at its ends. Read: how far the middle of a free edge sags (the middle of the wall there).",
    quantities: [{ name: "sag at the free edge's middle", unit: "", reference: 0.3024 }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const R = 25,
        L = 50,
        t = 0.25,
        th = (40 * Math.PI) / 180;
      const mat: MechMaterial = { ...NAFEMS_STEEL, name: "roof", E: 4.32e8, nu: 0, density: 90 / (t * 1e-6 * G) };
      const end = (dir: V3) => [{ region: sideOf("roof", dir), dir: [0, 1, 0] as V3 }, { region: sideOf("roof", dir), dir: [0, 0, 1] as V3 }];
      const r = solve({
        parts: [{ id: "roof", name: "roof", mesh: roofMesh(R, L, th, t, 32, 8), material: 0, shell: { kind: "wall" } }],
        materials: [mat],
        elements: "shells",
        supports: [...end([-1, 0, 0]), ...end([1, 0, 0]), { region: { t: "sphere", at: [L / 2, 0, R + t / 2], r: 0.6 }, dir: [1, 0, 0] }],
        accel: [0, 0, -1],
      });
      // the middle of the wall, as the benchmark's shell is: the mean of its outside and inside there
      const at = (rr: number) => nearestVertex(r, [L / 2, rr * Math.sin(th), rr * Math.cos(th)]);
      const [vo, vi] = [at(R + t / 2), at(R - t / 2)];
      return { values: [-(r.parts[0].disp[3 * vo + 2] + r.parts[0].disp[3 * vi + 2]) / 2], size: size(r) };
    },
  },
  {
    id: "pinched-hemisphere",
    title: "Pinched hemisphere with an 18° hole",
    solver: "shells",
    source: "MacNeal and Harder, A proposed standard set of problems to test finite element accuracy (1985)",
    setup: "A hemisphere of radius 10 and wall 0.04 with an 18° hole at its top, pinched in and out by four loads of 2 at its rim. A quarter of it is solved, its cut edges held as the whole one's symmetry holds them. Read: how far a load's point moves (the middle of the wall there).",
    quantities: [{ name: "movement under a load", unit: "", reference: 0.094 }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const R = 10,
        t = 0.04,
        top = (72 * Math.PI) / 180;
      const mat: MechMaterial = { ...NAFEMS_STEEL, name: "hemisphere", E: 6.825e7, nu: 0.3 };
      const at = (p: V3, r = 0.01): RegionSpec => ({ t: "sphere", at: p, r });
      const r = solve({
        parts: [{ id: "dome", name: "dome", mesh: domeMesh(R, t, top, 64, 80, Math.PI / 2), material: 0, shell: { kind: "wall" } }],
        materials: [mat],
        elements: "shells",
        supports: [
          // the cuts: each keeps to its plane and does not turn out of it
          { region: sideOf("dome", [0, -1, 0]), dir: [0, 1, 0] },
          { region: sideOf("dome", [-1, 0, 0]), dir: [1, 0, 0] },
          // one corner of the hole kept from rising: nothing pushes along z, so it carries nothing
          { region: at([R * Math.cos(top), 0, R * Math.sin(top)]), dir: [0, 0, 1] },
        ],
        // the whole one's loads of 2 on the cuts: half of each on the quarter
        loads: [
          { t: "force", region: at([R, 0, 0]), f: [1, 0, 0] },
          { t: "force", region: at([0, R, 0]), f: [0, -1, 0] },
        ],
      });
      // the middle of the wall under each load: the mean of its outside and inside there
      const d = r.parts[0].disp;
      const mid = (p: V3, k: number) => {
        const [o, i] = [nearestVertex(r, [p[0] * (1 + t / (2 * R)), p[1] * (1 + t / (2 * R)), 0]), nearestVertex(r, [p[0] * (1 - t / (2 * R)), p[1] * (1 - t / (2 * R)), 0])];
        return (d[3 * o + k] + d[3 * i + k]) / 2;
      };
      return { values: [(mid([R, 0, 0], 0) - mid([0, R, 0], 1)) / 2], size: size(r) };
    },
  },
  {
    id: "pinched-cylinder",
    title: "Pinched cylinder",
    solver: "shells",
    source: "Belytschko et al., Stress projection for membrane and shear locking in shell finite elements (1985), from Flügge's series solution",
    setup: "A tube of radius 300, length 600 and wall 3 with diaphragms at its ends, pinched across its middle by two opposite loads of 1. An eighth of it is solved, its cut edges held as the whole one's symmetry holds them. Read: how far a load's point moves (the middle of the wall there).",
    quantities: [{ name: "movement under a load", unit: "", reference: 1.8248e-5 }],
    plan: 0.02,
    target: 0.01,
    run: () => {
      const R = 300,
        L = 600,
        t = 3;
      const mat: MechMaterial = { ...NAFEMS_STEEL, name: "tube", E: 3e6, nu: 0.3 };
      const held = (side: V3, dir: V3) => ({ region: sideOf("tube", side), dir });
      const r = solve({
        // from the top round to +Y, from a diaphragm to the middle
        parts: [{ id: "tube", name: "tube", mesh: roofMesh(R, L / 2, Math.PI / 4, t, 48, 24, 0), material: 0, shell: { kind: "wall" } }],
        materials: [mat],
        elements: "shells",
        supports: [held([-1, 0, 0], [0, 1, 0]), held([-1, 0, 0], [0, 0, 1]), held([1, 0, 0], [1, 0, 0]), held([0, -1, 0], [0, 1, 0]), held([0, 0, -1], [0, 0, 1])],
        // the whole one's load of 1 where both cuts meet: a quarter of it on the eighth
        loads: [{ t: "force", region: { t: "sphere", at: [L / 2, 0, R], r: 0.01 }, f: [0, 0, -0.25] }],
      });
      const d = r.parts[0].disp;
      const [o, i] = [nearestVertex(r, [L / 2, 0, R + t / 2]), nearestVertex(r, [L / 2, 0, R - t / 2])];
      return { values: [-(d[3 * o + 2] + d[3 * i + 2]) / 2], size: size(r) };
    },
  },
  {
    id: "nafems-fv32",
    title: "NAFEMS FV32: tapered membrane's modes",
    solver: "modes",
    source: "NAFEMS, Selected Benchmarks for Natural Frequency Analysis (1987), test FV32",
    setup: "A steel plate 10 m long tapering from 5 m to 1 m, clamped along its wide end, free to vibrate in its own plane. Read: its first six natural frequencies.",
    quantities: [44.623, 130.03, 162.7, 246.05, 379.9, 391.44].map((f, i) => ({ name: `mode ${i + 1}`, unit: "Hz", reference: f })),
    plan: 0.01,
    target: 0.005,
    run: () => {
      const lower: V2[] = Array.from({ length: 65 }, (_, i) => [(10000 * i) / 64, (2000 * i) / 64]);
      const upper: V2[] = Array.from({ length: 65 }, (_, i) => [(10000 * i) / 64, 5000 - (2000 * i) / 64]);
      const s = stripPlate(lower, upper, -25, 25);
      const r = solve({
        parts: [part("membrane", s)],
        materials: [{ ...NAFEMS_STEEL, E: 200000, density: 8 }],
        supports: [
          { region: faceOf("membrane", s, "start"), dir: [1, 0, 0] },
          { region: faceOf("membrane", s, "start"), dir: [0, 1, 0] },
          { region: faceOf("membrane", s, "bottom"), dir: [0, 0, 1] },
        ],
        modes: 6,
      });
      return { values: r.modal!.modes.map((m) => m.freq), size: eigSize(r, "frequencies", r.modal) };
    },
  },
  {
    id: "round-rod-modes",
    title: "A round rod's bending modes",
    solver: "modes",
    source: "Blevins, Formulas for Natural Frequency and Mode Shape (1979), table 8-1: f = λ²/(2πL²)·√(EI/ρA), λ = 1.8751, 4.6941",
    setup:
      "A steel rod 10 mm across and 400 mm long, held at its foot (slender enough that shear and the sections' turning, which Timoshenko's beam adds, lower its first two bending frequencies by only 0.04 % and 0.25 %). Read: its first two bending frequencies, of round faces a staircase of cells cannot follow and straight-sided elements cut inside.",
    quantities: [1.875104, 4.694091].map((lam, i) => ({
      name: `bending ${i + 1}`,
      unit: "Hz",
      reference: ((lam * lam) / (2 * Math.PI * 400 ** 2)) * Math.sqrt((210000 * ((Math.PI * 10 ** 4) / 64)) / (7.85e-9 * ((Math.PI * 10 ** 2) / 4))),
    })),
    plan: 0.01,
    target: 0.005,
    run: () => {
      const s = rod(5, 400, 64, 200);
      const r = solve({
        parts: [{ id: "rod", name: "rod", mesh: s.mesh, normals: s.normals, material: 0 }],
        materials: [{ ...NAFEMS_STEEL, density: 7.85 }],
        supports: [{ region: sideOf("rod", [0, 0, -1]) }],
        modes: 4,
      });
      // (each bending frequency twice over, across either way: the first of each pair)
      const f = r.modal!.modes.map((m) => m.freq);
      return { values: [f[0], f[2]], size: eigSize(r, "frequencies", r.modal) };
    },
  },
  {
    id: "ss-plate-modes",
    title: "Square plate's modes, simply supported",
    solver: "modes",
    source: "Leissa, Vibration of Plates (NASA SP-160, 1969), all edges simply supported: f = (π/2)·(m² + n²)/a²·√(D/ρt)",
    setup:
      "A steel plate 200 × 200 × 2 mm, simply supported all round (its edges kept from moving across it, two corners in its plane), free to vibrate. Read: its first six natural frequencies (as a thin wall), the modes of one and two half-waves each way and of one and three.",
    quantities: [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
      [1, 3],
      [3, 1],
    ].map(([m, n]) => ({
      name: `mode ${m},${n}`,
      unit: "Hz",
      reference: (Math.PI / 2) * ((m * m + n * n) / 200 ** 2) * Math.sqrt((210000 * 8) / (12 * (1 - 0.09)) / (7.85e-9 * 2)),
    })),
    plan: 0.01,
    target: 0.005,
    run: () => {
      const a = 200,
        t = 2;
      const held = (dir: V3) => ({ region: sideOf("plate", dir), dir: [0, 0, 1] as V3 });
      // (at corners, which the edges' holds keep from turning: held in the plate's plane on its face, they do not
      // hold the bending too)
      const pin = (at: V3, dir: V3) => ({ region: { t: "sphere", at, r: 4 } as RegionSpec, dir });
      const r = solve({
        parts: [{ id: "plate", name: "plate", mesh: quadBox([0, 0, 0], [a, a, t]), material: 0, shell: { kind: "sheet", t } }],
        materials: [{ ...NAFEMS_STEEL, density: 7.85 }],
        elements: "shells",
        supports: [held([-1, 0, 0]), held([1, 0, 0]), held([0, -1, 0]), held([0, 1, 0]), pin([0, 0, t / 2], [1, 0, 0]), pin([0, 0, t / 2], [0, 1, 0]), pin([a, 0, t / 2], [0, 1, 0])],
        modes: 6,
      });
      return { values: r.modal!.modes.map((m) => m.freq), size: size(r) };
    },
  },
  {
    id: "nafems-5h",
    title: "NAFEMS 5H: a deep beam's load swinging through its first mode",
    solver: "modes",
    source: "NAFEMS, Selected Benchmarks for Forced Vibration (R0016, 1989), test 5H",
    setup:
      "A steel beam 10 m long and 2 × 2 m across, simply supported at its ends (held across it over their whole faces: a beam this deep is about 1.5 % stiffer so than held on its axis, as beam theory's supports are), under 1 MN/m along its length going up and down at 40 to 45 Hz, with 2 % damping in every mode. Read: how far its middle moves and the bending stress at its bottom there, at the worst frequency, and that frequency.",
    quantities: [
      { name: "movement at mid-span", unit: "mm", reference: 13.45 },
      { name: "bending stress at mid-span", unit: "MPa", reference: 241.9 },
      { name: "frequency of the peak", unit: "Hz", reference: 42.65 },
    ],
    // (the plan names no band for answers to shaking: our own 3 %)
    plan: 0.03,
    target: 0.03,
    run: () => {
      const L = 10000,
        b = 2000;
      const r = solve({
        parts: [{ id: "beam", name: "beam", mesh: gridBox([0, 0, 0], [L, b, b], [20, 4, 4]), material: 0 }],
        materials: [{ ...NAFEMS_STEEL, E: 200000, density: 8 }],
        supports: [
          // the ends kept from moving across the beam (so from twisting too), and one end's middle along it
          { region: sideOf("beam", [-1, 0, 0]), dir: [0, 1, 0] },
          { region: sideOf("beam", [-1, 0, 0]), dir: [0, 0, 1] },
          { region: sideOf("beam", [1, 0, 0]), dir: [0, 1, 0] },
          { region: sideOf("beam", [1, 0, 0]), dir: [0, 0, 1] },
          { region: { t: "sphere", at: [0, b / 2, b / 2], r: 200 }, dir: [1, 0, 0] },
        ],
        loads: [{ t: "force", region: sideOf("beam", [0, 1, 0]), f: [0, 1e7, 0] }],
        modes: 8,
        shake: { lo: 40, hi: 45 },
        damping: 0.02,
      });
      // the middle of a side at mid-height (on the beam's axis), and the middle of its bottom
      const d = r.parts[0].disp;
      const mid = nearestVertex(r, [L / 2, b / 2, 0]);
      const bottom = nearestVertex(r, [L / 2, 0, b / 2]);
      return { values: [Math.hypot(d[3 * mid], d[3 * mid + 1], d[3 * mid + 2]), r.parts[0].stress[bottom], r.vibration!.at!], size: size(r) };
    },
  },
  {
    id: "oberst-beam",
    title: "Oberst beam: a damping layer's share of the loss",
    solver: "modes",
    source: "Oberst and Frankenfeld, Acustica 2 (1952), as ASTM E756 uses it: the free layer's share of the bending energy",
    setup:
      "A steel strip 300 × 20 × 4 mm held at one end, with a layer 8 mm thick bonded along its top of a damping plastic thirty times less stiff, loss factor 0.4 (the steel's taken as none), each mode damped as its materials lose. Read: the beam's own loss factor in its first two bending modes, the layer's share of their bending (the second a little lower: the soft layer shears, which Oberst's beam leaves out).",
    quantities: [1, 2].map((i) => ({ name: `loss factor, bending ${i}`, unit: "", reference: OBERST.loss * oberstShare(OBERST.E2 / 210000, OBERST.h2 / OBERST.h1) })),
    // (the plan names no band for damping: our own)
    plan: 0.03,
    target: 0.02,
    run: () => {
      const { L, w, h1, h2, E2, loss } = OBERST;
      const top = h1 + h2;
      const r = solve({
        parts: [
          { id: "strip", name: "strip", mesh: gridBox([0, 0, 0], [L, w, h1], [30, 4, 2]), material: 0 },
          { id: "layer", name: "layer", mesh: gridBox([0, 0, h1], [L, w, top], [30, 4, 2]), material: 1 },
        ],
        materials: [
          { ...NAFEMS_STEEL, loss: 0 },
          { ...NAFEMS_STEEL, name: "damping layer", E: E2, density: 1.4, loss },
        ],
        supports: [{ region: sideOf("strip", [-1, 0, 0]) }, { region: sideOf("layer", [-1, 0, 0]) }],
        modes: 3,
      });
      // each bending mode's loss factor (they swing along Z; the sideways one between them along Y), twice what its
      // materials damp it by
      const bends = r.modal!.modes.filter((m) => m.share[2] > Math.max(m.share[0], m.share[1]));
      if (bends.length < 2) throw new Error("the second bending mode was not found");
      return { values: bends.slice(0, 2).map((m) => 2 * (m.damping! - JOINT_DAMPING)), size: eigSize(r, "frequencies", r.modal) };
    },
  },
  {
    id: "heat-bar",
    title: "Heat along a bar",
    solver: "heat",
    source: "Incropera et al., Fundamentals of Heat and Mass Transfer: Fourier's law, ΔT = QL / kA",
    setup: "5 W into one end of an aluminium bar 100 × 10 × 10 mm, its other end held at 20 °C, its sides sealed. Read: how much hotter the heated end gets.",
    quantities: [{ name: "temperature rise", unit: "K", reference: (5 * 100) / ((thermalMaterial("Aluminum 6061").k / 1000) * 100) }],
    plan: 0.01,
    target: 0.005,
    run: () => {
      const r = solve({
        parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
        materials: [mechMaterial("Aluminum 6061")],
        thermalMaterials: [thermalMaterial("Aluminum 6061")],
        thermal: heat({ heat: [{ region: sideOf("bar", [1, 0, 0]), watts: 5, label: "heater" }], fixed: [{ region: sideOf("bar", [-1, 0, 0]), temp: 20 }] }),
      });
      return { values: [r.thermal!.maxTemp.value - 20], size: size(r) };
    },
  },
  {
    id: "heat-fin",
    title: "Cooling fin",
    solver: "heat",
    source: "Incropera et al., Fundamentals of Heat and Mass Transfer: the fin equation with a cooled tip (table 3.4, case A)",
    setup: "A steel bar 100 × 10 × 10 mm with its base held at 80 °C in 20 °C air, 25 W/m²K on every other face. Read: the heat it draws from its base, and its tip's temperature.",
    quantities: (() => {
      const k = thermalMaterial("Steel").k / 1000,
        h = 25e-6,
        A = 100,
        P = 40,
        L = 100;
      const m = Math.sqrt((h * P) / (k * A));
      const [c, s, b] = [Math.cosh(m * L), Math.sinh(m * L), h / (m * k)];
      return [
        { name: "heat drawn", unit: "W", reference: (Math.sqrt(h * P * k * A) * 60 * (s + b * c)) / (c + b * s) },
        { name: "tip temperature rise", unit: "K", reference: 60 / (c + b * s) },
      ];
    })(),
    plan: 0.01,
    target: 0.005,
    run: () => {
      const r = solve({
        parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
        materials: [mechMaterial("Steel")],
        thermalMaterials: [thermalMaterial("Steel")],
        thermal: heat({ cooling: 25, coolingText: "breeze", fixed: [{ region: sideOf("bar", [-1, 0, 0]), temp: 80 }] }),
      });
      const tip = r.parts[0].temp![nearestVertex(r, [100, 5, 5])];
      return { values: [r.thermal!.balance!.film, tip - 20], size: size(r) };
    },
  },
  {
    id: "heat-radiation",
    title: "A block cooled by radiation alone",
    solver: "heat",
    source: "Incropera et al., Fundamentals of Heat and Mass Transfer: Stefan–Boltzmann, Q = εσA(T⁴ − T∞⁴)",
    setup: "A copper block 20 mm on a side making 10 W, emissivity 0.9, in surroundings at 20 °C with no air cooling. Read: how much hotter than its surroundings it settles.",
    quantities: [{ name: "temperature rise", unit: "K", reference: (10 / (0.9 * 5.670374e-14 * 2400) + 293.15 ** 4) ** 0.25 - 293.15 }],
    plan: 0.01,
    target: 0.005,
    run: () => {
      const r = solve({
        parts: [{ id: "block", name: "block", mesh: gridBox([0, 0, 0], [20, 20, 20], [4, 4, 4]), material: 0 }],
        materials: [mechMaterial("Copper")],
        thermalMaterials: [thermalMaterial("Copper")],
        thermal: heat({ emissivity: 0.9, coolingText: "radiation only", heat: [{ part: "block", watts: 10, label: "chip" }] }),
      });
      return { values: [r.thermal!.maxTemp.value - 20], size: size(r) };
    },
  },
  {
    id: "heat-warm-up",
    title: "A bar cooling over time",
    solver: "heat",
    source: "Carslaw and Jaeger, Conduction of Heat in Solids (1959), §3.3: a slab with one face held and the other sealed, the exact series",
    setup:
      "An aluminium bar 100 × 10 × 10 mm at 100 °C, one end held at 20 °C from the start, its other faces sealed. Read: how far its sealed end has cooled, as a share of the way from 100 °C to 20 °C, at Fourier numbers αt/L² of 0.1, 0.3 and 1 (each a warm-up of its own, read at its end).",
    quantities: WARM_FO.map((fo) => ({ name: `cooled at Fo ${fo}`, unit: "", reference: sealedEnd(fo) })),
    plan: 0.01,
    target: 0.01,
    run: () => {
      const tm = thermalMaterial("Aluminum 6061");
      // mm²/s: W/(mm·K) over J/(mm³·K)
      const alpha = tm.k / 1000 / ((tm.density / 1000) * tm.cp);
      let elements = 0;
      const values = WARM_FO.map((fo) => {
        const r = solve({
          parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
          materials: [mechMaterial("Aluminum 6061")],
          thermalMaterials: [tm],
          thermal: heat({ fixed: [{ region: sideOf("bar", [-1, 0, 0]), temp: 20 }], time: (fo * 100 * 100) / alpha, start: 100 }),
        });
        elements = r.mesh.elements;
        // (the sealed end is the hottest point)
        return (100 - r.thermal!.maxTemp.value) / 80;
      });
      return { values, size: `${elements.toLocaleString("en")} elements` };
    },
  },
  {
    id: "heat-contact",
    title: "Heat through a pressed joint",
    solver: "heat",
    source: "Incropera et al., Fundamentals of Heat and Mass Transfer, §3.1.4: a contact resistance in a series circuit, ΔT = q·R″ₜ,c",
    setup:
      "An aluminium bar and a steel bar, each 50 × 10 × 10 mm, pressed together end to end dry (2000 W/m²K), meshed apart; 5 W into the steel's far end, the aluminium's held at 20 °C, the sides sealed. Read: the temperature jump across the joint, and how much hotter the heated end gets.",
    quantities: (() => {
      const [ka, kb] = [thermalMaterial("Aluminum 6061").k / 1000, thermalMaterial("Steel").k / 1000];
      const jump = 5 / ((JOINTS.dry.h / 1e6) * 100);
      return [
        { name: "jump across the joint", unit: "K", reference: jump },
        { name: "temperature rise", unit: "K", reference: (5 * 50) / (ka * 100) + jump + (5 * 50) / (kb * 100) },
      ];
    })(),
    plan: 0.01,
    target: 0.005,
    run: () => {
      const r = solve({
        parts: [
          { id: "al", name: "al", mesh: gridBox([0, 0, 0], [50, 10, 10], [10, 4, 4]), material: 0 },
          { id: "steel", name: "steel", mesh: gridBox([50, 0, 0], [100, 10, 10], [10, 4, 4]), material: 1 },
        ],
        materials: [mechMaterial("Aluminum 6061"), mechMaterial("Steel")],
        thermalMaterials: [thermalMaterial("Aluminum 6061"), thermalMaterial("Steel")],
        thermal: heat({
          heat: [{ region: sideOf("steel", [1, 0, 0]), watts: 5, label: "heater" }],
          fixed: [{ region: sideOf("al", [-1, 0, 0]), temp: 20 }],
          joints: [{ a: "al", b: "steel", ...JOINTS.dry }],
        }),
      });
      // the two sides of the joint, each on its own bar
      const side = (pi: number) => r.parts[pi].temp![nearestVertex(r, [50, 5, 5], pi)];
      return { values: [side(1) - side(0), r.thermal!.maxTemp.value - 20], size: size(r) };
    },
  },
  {
    id: "radiation-spheres",
    title: "Radiation across the gap round a ball",
    solver: "heat",
    source: "Incropera et al., Fundamentals of Heat and Mass Transfer, Table 13.3: concentric spheres, q = σA₁(T₁⁴ − T₂⁴) / (1/ε₁ + (1 − ε₂)/ε₂·(r₁/r₂)²)",
    setup:
      "A copper ball 40 mm across making 5 W, inside an aluminium hollow ball 80 mm across inside and 92 mm outside, whose outside is held at 20 °C; the gap between them empty and both surfaces of emissivity 0.8, so the heat crosses by radiation alone, the hollow's inside seeing itself as well as the ball. Read: how much the ball's surface rises above 20 °C.",
    quantities: [{ name: "the ball's rise", unit: "K", reference: SPHERES.rise() }],
    plan: 0.01,
    target: 0.005,
    run: () => {
      const { r1, r2, r3, q, e } = SPHERES;
      const inner = ball(r1, 24, 48);
      const outer = hollowBall(r2, r3, 32, 64);
      const r = solve({
        parts: [
          { id: "ball", name: "ball", mesh: inner.mesh, normals: inner.normals, material: 0 },
          { id: "hollow", name: "hollow", mesh: outer.mesh, normals: outer.normals, material: 1 },
        ],
        materials: [mechMaterial("Copper"), mechMaterial("Aluminum 6061")],
        thermalMaterials: [thermalMaterial("Copper"), thermalMaterial("Aluminum 6061")],
        thermal: heat({
          heat: [{ part: "ball", watts: q, label: "heater" }],
          fixed: [{ region: faceOf("hollow", outer, "outside"), temp: 20 }],
          emissivity: e,
        }),
      });
      // the ball's surface: its points all on the sphere, all at one temperature but for a few hundredths of a kelvin
      const t = r.parts[0].temp!;
      let s = 0;
      for (let v = 0; v < t.length; v++) s += t[v];
      return { values: [s / t.length - 20], size: size(r) };
    },
  },
  {
    id: "joule-bar",
    title: "Current through a copper bar",
    solver: "heat",
    source: "Ohm's and Joule's laws, R = ρL/A and P = I²R, with copper's resistivity rising as it warms, ρ = ρ₂₀·(1 + α·θ) (1.72 µΩ·cm and 0.00393/K)",
    setup:
      "100 A along a copper bar 100 × 10 × 2 mm, in at one end and out at the other, in still air at 20 °C (10 W/m²K over all of it). Read: its resistance at 20 °C, and how much it warms as its resistance rises with it, h·A·θ = I²·R₂₀·(1 + α·θ).",
    quantities: (() => {
      const r20 = (1.72e-8 * 0.1) / 20e-6;
      const p20 = 100 * 100 * r20;
      return [
        { name: "resistance at 20 °C", unit: "µΩ", reference: r20 * 1e6, target: 0.005 },
        { name: "temperature rise", unit: "K", reference: p20 / (10 * 2440e-6 - 0.00393 * p20) },
      ];
    })(),
    plan: 0.01,
    target: 0.01,
    run: () => {
      const r = solve({
        parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 2], [20, 4, 2]), material: 0 }],
        materials: [mechMaterial("Copper")],
        thermalMaterials: [thermalMaterial("Copper")],
        electricMaterials: [electricMaterial("Copper")],
        thermal: heat({ cooling: 10, coolingText: "still air", currents: [{ from: sideOf("bar", [-1, 0, 0]), to: sideOf("bar", [1, 0, 0]), amps: 100, label: "busbar" }] }),
      });
      return { values: [r.thermal!.currents![0].cold.ohms * 1e6, r.thermal!.parts[0].mean - 20], size: size(r) };
    },
  },
  {
    id: "joule-warm-up",
    title: "A wire warming by its own current",
    solver: "heat",
    source: "The heat balance of a wire whose resistance rises as it warms, ρc·V·θ′ = I²·R₂₀·(1 + α·θ) − h·A·θ: its exact exponential",
    setup:
      "3 A along a steel wire 100 × 1 × 1 mm from 20 °C, in still air at 20 °C along it (10 W/m²K over its sides; its ends, where the current goes in and out, sealed). Read: how much it has warmed after one, two and three of its time constants τ = ρc·V/(h·A − α·I²·R₂₀) (each a warm-up of its own, read at its end).",
    quantities: WIRE.at.map((n) => ({ name: `rise after ${n}τ`, unit: "K", reference: WIRE.rise * (1 - Math.exp(-n)) })),
    plan: 0.01,
    target: 0.01,
    run: () => {
      let elements = 0;
      const values = WIRE.at.map((n) => {
        const r = solve({
          parts: [{ id: "wire", name: "wire", mesh: gridBox([0, 0, 0], [100, 1, 1], [40, 2, 2]), material: 0 }],
          materials: [mechMaterial("Steel")],
          thermalMaterials: [thermalMaterial("Steel")],
          electricMaterials: [electricMaterial("Steel")],
          thermal: heat({
            films: ([[0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as V3[]).map((d) => ({ region: sideOf("wire", d), h: 10 })),
            coolingText: "still air along it",
            time: n * WIRE.tau,
            currents: [{ from: sideOf("wire", [-1, 0, 0]), to: sideOf("wire", [1, 0, 0]), amps: 3, label: "wire" }],
          }),
        });
        elements = r.mesh.elements;
        return r.thermal!.parts[0].mean - 20;
      });
      return { values, size: `${elements.toLocaleString("en")} elements` };
    },
  },
  {
    id: "bimetal-strip",
    title: "A bimetal strip warmed",
    solver: "heat",
    source: "Timoshenko's bimetal strip (1925): κ = 6(α₂ − α₁)ΔT(1 + m)² / (h·(3(1 + m)² + (1 + mn)(m² + 1/(mn)))), m and n the layers' ratios of thickness and modulus",
    setup:
      "A strip 60 × 12 mm of steel 1 mm thick under brass 1 mm thick (the two given one Poisson's ratio, 0.3, as his strip has), glued, warmed evenly by 100 K from 20 °C and held at three corners only, so it bends freely. Read: its curvature along it and across it, from the shape of its underside away from its ends and sides.",
    quantities: [
      { name: "curvature along it", unit: "1/m", reference: BIMETAL.k * 1000 },
      { name: "curvature across it", unit: "1/m", reference: BIMETAL.k * 1000 },
    ],
    plan: 0.01,
    target: 0.01,
    run: () => {
      const corner = (at: V3): RegionSpec => ({ t: "box", at, size: [0, 0, 0] });
      const r = solve({
        parts: [
          { id: "steel", name: "steel", mesh: gridBox([0, 0, 0], [60, 12, 1], [30, 6, 1]), material: 0 },
          { id: "brass", name: "brass", mesh: gridBox([0, 0, 1], [60, 12, 2], [30, 6, 1]), material: 1 },
        ],
        materials: [BIMETAL.steel, BIMETAL.brass],
        thermalMaterials: [thermalMaterial("Steel"), thermalMaterial("Brass")],
        supports: [
          { region: corner([0, 0, 0]) },
          { region: corner([60, 0, 0]), dir: [0, 1, 0] },
          { region: corner([60, 0, 0]), dir: [0, 0, 1] },
          { region: corner([0, 12, 0]), dir: [0, 0, 1] },
        ],
        uniformTemp: 20 + BIMETAL.dt,
        refTemp: 20,
      });
      return { values: undersideBow(r, 0, 6, 54, 4, 8).map((k) => k * 1000), size: size(r) };
    },
  },
  {
    id: "backward-step",
    title: "Backward-facing step",
    solver: "flow",
    source: "Driver and Seegmiller (1985), as kept by NASA's Turbulence Modeling Resource",
    setup: `Turbulent air at ${STEP.speed} m/s over a step down ${STEP.H * 1000} mm high (a step-height Reynolds number of 36,000), the channel 8 steps high before it and 9 after, between symmetry planes, its top frictionless. The air comes in ${STEP.before} steps before the step with a turbulent boundary layer on the floor (Coles' profile at a momentum thickness Reynolds number of ${STEP.reTheta.toLocaleString("en")}, as measured 4 steps before the step) and leaves ${STEP.after} steps after it; ${STEP.cells} cells to the step's height. Read: where the flow joins the floor again behind the step, in step heights.`,
    quantities: [{ name: "reattachment", unit: "step heights", reference: STEP.reattaches }],
    plan: 0.1,
    target: 0.05,
    run: backwardStep,
  },
  {
    id: "heated-duct",
    title: "Heated duct",
    solver: "flow",
    source: "Gnielinski (1976), as in Incropera et al., Fundamentals of Heat and Mass Transfer: Nu = (f/8)(Re − 1000)Pr / (1 + 12.7√(f/8)(Pr^⅔ − 1)), f Petukhov's (within about 10% of measurements, where Dittus–Boelter's is within about 25%)",
    setup: `Fully developed turbulent air flow in a round duct ${DUCT.cells} cells across, heated evenly through its wall (whose faces to the air count at the circle's true area), at Re ${DUCT.re.toLocaleString("en")} on its hydraulic diameter and Pr ${DUCT.pr}. The air's speed, turbulence and temperature come in as they leave ${DUCT.by} diameters downstream, so it stands for a long duct. Read: the Nusselt number two diameters in.`,
    quantities: [{ name: "Nusselt number", unit: "", reference: gnielinski(DUCT.re, DUCT.pr) }],
    plan: 0.1,
    target: 0.05,
    run: heatedDuct,
  },
  {
    id: "sphere-drag",
    title: "Drag of a sphere",
    solver: "airflow",
    source: "Achenbach (1972), Experiments on the flow past spheres at very high Reynolds numbers",
    setup: "A sphere in a wind tunnel at Re 100,000. Read: its drag coefficient.",
    quantities: [{ name: "drag coefficient", unit: "", reference: 0.5 }],
    plan: 0.1,
    target: 0.05,
    pending: { stage: "5.9", why: "finer cells near walls and a better wall model. The wind tunnel runs on the graphics card, so it is solved in the app." },
  },
  {
    id: "cylinder-drag",
    title: "Drag of a long cylinder",
    solver: "airflow",
    source: "White, Fluid Mechanics: long circular cylinder with a laminar boundary layer",
    setup: "A long cylinder across the flow at Re 100,000. Read: its drag coefficient.",
    quantities: [{ name: "drag coefficient", unit: "", reference: 1.2 }],
    plan: 0.1,
    target: 0.05,
    pending: { stage: "5.9", why: "the same wind tunnel work as the sphere." },
  },
  {
    id: "pendulum",
    title: "Pendulum released at 20°",
    solver: "motion",
    source: "Exact period 4√(I/mgL)·K(sin(θ₀/2)), K the complete elliptic integral; energy kept",
    setup: "A 1 kg bob on a 0.5 m arm, released 20° from hanging, swung for 60 s at the app's 1 ms step. Read: its period, and how far its energy drifts as a share of the swing's.",
    quantities: [
      { name: "period", unit: "s", reference: 4 * Math.sqrt((PENDULUM.m * PENDULUM.L ** 2 + PENDULUM.Ic) / (PENDULUM.m * G * PENDULUM.L)) * ellipticK(Math.sin(PENDULUM.swing / 2)) },
      { name: "energy drift", unit: "", reference: 0, absolute: true, plan: 0.01, target: 0.005 },
    ],
    plan: 0.001,
    target: 0.0005,
    run: () => {
      const { L, m, Ic, swing, seconds, dt } = PENDULUM;
      const model: MechModel = {
        bodies: [{ id: "bob", label: "bob", parts: [], mass: m, com: [L * Math.sin(swing), 0, -L * Math.cos(swing)], inertia: [Ic, 0, 0, 0, Ic, 0, 0, 0, Ic], points: [], boxes: [] }],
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
      const sys = new MechSystem(model);
      const bob = sys.bodies.get("bob")!;
      const e0 = sys.solver.energy();
      const swingEnergy = m * G * L * (1 - Math.cos(swing));
      const crossings: number[] = [];
      let drift = 0;
      let x = bob.x[0];
      const steps = Math.round(seconds / dt);
      for (let i = 1; i <= steps; i++) {
        sys.step(dt);
        const nx = bob.x[0];
        // passing under the pivot, to the step's fraction
        if ((x < 0 && nx >= 0) || (x > 0 && nx <= 0)) crossings.push((i - 1 + x / (x - nx)) * dt);
        x = nx;
        drift = Math.max(drift, Math.abs(sys.solver.energy() - e0) / swingEnergy);
      }
      const period = (2 * (crossings[crossings.length - 1] - crossings[0])) / (crossings.length - 1);
      return { values: [period, drift], size: `${steps.toLocaleString("en")} steps` };
    },
  },
];

export const caseById = (id: string) => CASES.find((c) => c.id === id);
