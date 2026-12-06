// The page bench/aero.cjs opens: it runs one wind tunnel case with a known answer and leaves what came out, how
// long each level took and how fast the solver stepped, in window.__aero. The case comes from the address:
//   ?case=sphere&re=1e4&quality=standard[&cells=n][&wall=0][&levels=0][&backend=cpu][&half=0][&minutes=30]
// A sphere's drag is compared with Clift, Grace and Weber's correlation of the measured data (as
// scripts/aero/validate.ts does on the CPU in Node); the Ahmed body's (case=ahmed25 or ahmed35, the slant's angle,
// at 60 m/s on a fixed floor as measured; the Reynolds number is ignored) with Ahmed, Ramm and Faltin's measurements.

import { CpuSolver, GpuSolver, runAirflow, type Solver } from "../src/analysis/aero/solve";
import { gpuAdapter } from "../src/analysis/aero/gpu";
import { sphereMesh } from "../src/analysis/aero/geometry";
import { cellCount } from "../src/analysis/aero/case";
import { AHMED, AHMED_CD, ahmedBody } from "../src/analysis/aero/bodies";
import type { V3 } from "../src/analysis/aero/geometry";
import type { AeroBody, AeroQuality } from "../src/analysis/aero/types";

interface Level {
  dims: [number, number, number];
  cells: number;
  /** cells of its finer level near the walls (each stepped twice per step) */
  fine: number;
  /** ms from the page's start when its solver was made, and when the next one was (or the run ended) */
  from: number;
  to: number;
  solver: Solver;
  msPerStep: number;
}

const out: { done: boolean; result?: unknown; error?: string } = { done: false };
(window as unknown as { __aero: typeof out }).__aero = out;

/** Sphere drag coefficient from Clift, Grace and Weber (1978), by Reynolds number range (scripts/aero/validate.ts). */
function sphereCd(re: number): number {
  const w = Math.log10(re);
  if (re <= 20) return (24 / re) * (1 + 0.1315 * re ** (0.82 - 0.05 * w));
  if (re <= 260) return (24 / re) * (1 + 0.1935 * re ** 0.6305);
  if (re <= 1500) return 10 ** (1.6435 - 1.1242 * w + 0.1558 * w * w);
  if (re <= 1.2e4) return 10 ** (-2.4571 + 2.5558 * w - 0.9295 * w * w + 0.1049 * w ** 3);
  if (re <= 4.4e4) return 10 ** (-1.9181 + 0.637 * w - 0.0636 * w * w);
  return 10 ** (-4.339 + 1.5809 * w - 0.1546 * w * w);
}

async function main() {
  const q = new URLSearchParams(location.search);
  const name = q.get("case") ?? "sphere";
  const re = Number(q.get("re") ?? 1e4);
  const quality = (q.get("quality") ?? "standard") as AeroQuality;
  const cells = Number(q.get("cells") ?? 0);
  const wall = q.get("wall") !== "0";
  const fineLevels = Number(q.get("levels") ?? 1);
  const half = q.get("half") !== "0";
  const minutes = Number(q.get("minutes") ?? 30);
  const adapter = q.get("backend") === "cpu" ? null : await gpuAdapter();
  const backend = adapter ? "gpu" : "cpu";
  const slant = /^ahmed(\d+)$/.exec(name);
  if (name !== "sphere" && !(slant && AHMED_CD[+slant[1]])) throw new Error(`no case called ${name}`);
  // the case: its bodies, air, which way it faces, the area its drag coefficient is on (m²) and the measured value
  let bodies: AeroBody[];
  let U: number;
  let nu: number;
  let facing: V3 = [1, 0, 0];
  let ground = false;
  let area: number;
  let ref: number;
  // the size the cells across are counted on: the sphere's diameter, the Ahmed body's height (mm)
  let across: number;
  if (slant) {
    const a = ahmedBody(+slant[1]);
    bodies = [
      { id: "ahmed", name: "Ahmed body", ...a.body },
      { id: "stilts", name: "Stilts", ...a.stilts },
    ];
    U = 60;
    // Re 4.29 million on the length, as measured
    nu = (U * AHMED.L * 1e-3) / 4.29e6;
    facing = [-1, 0, 0];
    ground = true;
    area = AHMED.W * AHMED.H * 1e-6;
    ref = AHMED_CD[+slant[1]];
    across = AHMED.H;
  } else {
    const D = 100;
    const m = sphereMesh([0, 0, 0], D / 2, 64);
    bodies = [{ id: "sphere", name: "Sphere", positions: Float32Array.from(m.positions), indices: m.indices }];
    U = 10;
    nu = (U * D * 1e-3) / re;
    area = Math.PI * (D / 2000) ** 2;
    ref = sphereCd(re);
    across = D;
  }
  const t0 = performance.now();
  const levels: Level[] = [];
  const close = () => {
    const l = levels.at(-1);
    if (l) {
      l.to = performance.now() - t0;
      l.msPerStep = l.solver.msPerStep;
    }
  };
  let lastNote = 0;
  const r = await runAirflow(
    { label: name, bodies, speed: U, density: 1.2, nu, facing, up: [0, 0, 1], yaws: [0], ground, quality, cells, backend, half, maxMinutes: minutes, levels: fineLevels },
    {
      solverBackend: backend,
      levels: fineLevels > 0,
      solver: async (c, fine) => {
        close();
        c.wallModel &&= wall;
        // the Ahmed body was measured over a fixed floor: the road (the last part) stands still
        if (slant && ground) c.parts[c.parts.length - 1] = { c: [0, 0, 0], w: [0, 0, 0], v: [0, 0, 0] };
        for (const L of fine) {
          L.wallModel &&= wall;
          if (slant && ground) L.parts[L.parts.length - 1] = { c: [0, 0, 0], w: [0, 0, 0], v: [0, 0, 0] };
        }
        const s = adapter ? await GpuSolver.create(c, half, adapter, fine) : new CpuSolver(c, fine);
        const nf = fine.reduce((a, L) => a + (L.blocks.length / 3) * 64, 0);
        levels.push({ dims: [c.nx, c.ny, c.nz], cells: cellCount(c), fine: nf, from: performance.now() - t0, to: 0, solver: s, msPerStep: 0 });
        return s;
      },
      onProgress: (p) => {
        const t = performance.now();
        if (t - lastNote < 5000) return;
        lastNote = t;
        console.log(`${p.stage} ${Math.round(100 * p.frac)} %${p.drag !== undefined ? `, drag ${p.drag.toFixed(4)} N` : ""}${p.mlups ? `, ${Math.round(p.mlups)} Mcell updates/s` : ""}`);
      },
    },
  );
  close();
  const y = r.yaws[0];
  // the first body's drag (the stilts' is left out, as in the measurements)
  const cd = y.parts[0].drag / (0.5 * 1.2 * U * U * area);
  out.result = {
    case: name,
    re,
    quality,
    backend: r.backend,
    adapter: r.adapter,
    half,
    wall,
    cd: +cd.toFixed(4),
    measured: +ref.toFixed(4),
    error: +(100 * (cd / ref - 1)).toFixed(1),
    cell: +r.h.toFixed(2),
    cellsAcross: +(across / r.h).toFixed(1),
    dims: r.dims,
    cells: r.cells,
    steps: y.steps,
    seconds: +(r.ms / 1e3).toFixed(1),
    fineLevels,
    levels: levels.map((l) => ({
      dims: l.dims,
      cells: l.cells,
      fine: l.fine,
      seconds: +((l.to - l.from) / 1e3).toFixed(1),
      msPerStep: +l.msPerStep.toFixed(3),
      // cell updates per second, the finer level's two steps per step counted
      mlups: l.msPerStep > 0 ? Math.round((l.cells + 2 * l.fine) / (l.msPerStep * 1e3)) : 0,
    })),
    converged: y.converged,
    stderr: +((100 * y.stderr) / Math.abs(y.drag)).toFixed(2),
    yPlus: +y.yPlus.toFixed(1),
    friction: +y.parts[0].friction.toFixed(3),
    warnings: r.warnings,
  };
}

main()
  .catch((e) => {
    out.error = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
  })
  .finally(() => {
    out.done = true;
  });
