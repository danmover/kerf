// How much of a printed part's solid is plastic. A slicer lays walls round every layer's outline, solid layers over
// the tops and under the bottoms, and the infill share of what is left inside, so a part printed at 40 % infill
// weighs well under its solid. The mass report, the balance and tipping checks and the simulation weigh printed
// parts this way (the print plan's estimate in printPlan.ts counts the plastic the same way).

import type { ProcessSpec } from "./types";
import { fdmPrint } from "./infill";

type V3 = [number, number, number];

/** what the share is worked out from: a mesh's triangles (a MeshData, or a copy's) */
export interface PrintMesh {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
}

const cache = new WeakMap<PrintMesh, Map<string, number>>();

/** The build direction an FDM process gives (build: X), else Z, in the part's own coordinates. */
function upOf(spec: ProcessSpec): V3 {
  const b = spec.settings.build;
  if (Array.isArray(b) && typeof b[0] === "number") {
    const [x, y, z] = b as V3;
    const l = Math.hypot(x, y, z);
    if (l > 1e-9) return [x / l, y / l, z / l];
  }
  return [0, 0, 1];
}

/**
 * The share of the solid's volume an FDM print fills (1 for any other process): walls and skins at the depth the
 * part's print settings give them (Kerf's defaults where it gives none), and the infill share of the rest.
 */
export function printedShare(process: ProcessSpec | undefined, mesh: PrintMesh | undefined): number {
  if (!process || process.id !== "fdm" || !mesh) return 1;
  const pr = fdmPrint(process);
  if (pr.infill >= 1) return 1;
  const up = upOf(process);
  const key = `${pr.walls}|${pr.top}|${pr.infill}|${pr.layer}|${pr.line}|${up.join(",")}`;
  const kept = cache.get(mesh)?.get(key);
  if (kept !== undefined) return kept;
  const wall = pr.walls * pr.line;
  const skin = pr.top * pr.layer;
  const P = mesh.positions;
  const I = mesh.indices;
  let volume = 0;
  let shell = 0;
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t] * 3;
    const b = I[t + 1] * 3;
    const c = I[t + 2] * 3;
    volume += (P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c])) / 6;
    const ux = P[b] - P[a],
      uy = P[b + 1] - P[a + 1],
      uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a],
      vy = P[c + 1] - P[a + 1],
      vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    const a2 = Math.hypot(nx, ny, nz);
    // faces within 45° of flat to the layers get the solid layers, the rest the walls
    shell += (a2 / 2) * (Math.abs(nx * up[0] + ny * up[1] + nz * up[2]) > 0.7071 * a2 ? skin : wall);
  }
  volume = Math.abs(volume);
  // a part thinner than its walls and skins prints solid
  const share = volume > 1e-9 ? Math.min(1, (Math.min(volume, shell) + pr.infill * Math.max(0, volume - shell)) / volume) : 1;
  const byKey = cache.get(mesh) ?? new Map<string, number>();
  byKey.set(key, share);
  cache.set(mesh, byKey);
  return share;
}
