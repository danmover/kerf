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

/** A closed mesh's volume (mm³, below zero when its triangles face in) and each triangle's area and unit normal. */
function facesOf(P: ArrayLike<number>, I: ArrayLike<number>) {
  const n = Math.floor(I.length / 3);
  const area = new Float64Array(n);
  const normal = new Float64Array(n * 3);
  let volume = 0;
  for (let t = 0; t < n; t++) {
    const a = I[3 * t] * 3;
    const b = I[3 * t + 1] * 3;
    const c = I[3 * t + 2] * 3;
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
    const l = Math.hypot(nx, ny, nz);
    area[t] = l / 2;
    if (l > 0) {
      normal[3 * t] = nx / l;
      normal[3 * t + 1] = ny / l;
      normal[3 * t + 2] = nz / l;
    }
  }
  return { volume, area, normal };
}

/**
 * The plastic a shell this deep puts behind some of a part's faces, mm³. Behind a thin wall it only reaches halfway,
 * where it meets the shell of the other side, so the wall is measured at places spread evenly over those faces.
 */
function shellBehind(faces: number[], depth: number, mesh: PrintMesh, f: ReturnType<typeof facesOf>): number {
  const { positions: P, indices: I } = mesh;
  const { area, normal: N } = f;
  let whole = 0;
  for (const t of faces) whole += area[t];
  if (!(whole > 0) || !(depth > 0)) return 0;
  const n = area.length;
  const out = f.volume < 0 ? -1 : 1;
  const looks = Math.max(60, Math.min(400, Math.round(4e6 / n)));
  let full = 0;
  let k = 0;
  let gone = area[faces[0]];
  for (let s = 0; s < looks; s++) {
    const at = ((s + 0.5) / looks) * whole;
    while (gone < at && k < faces.length - 1) gone += area[faces[++k]];
    const t = faces[k];
    const a = I[3 * t] * 3;
    const b = I[3 * t + 1] * 3;
    const c = I[3 * t + 2] * 3;
    // somewhere on that triangle, a different place each time
    let u = (s * 0.7548776662466927) % 1;
    let v = (s * 0.5698402909980532) % 1;
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    const x = P[a] + u * (P[b] - P[a]) + v * (P[c] - P[a]);
    const y = P[a + 1] + u * (P[b + 1] - P[a + 1]) + v * (P[c + 1] - P[a + 1]);
    const z = P[a + 2] + u * (P[b + 2] - P[a + 2]) + v * (P[c + 2] - P[a + 2]);
    // straight in from there to the first face looking the other way
    const dx = -out * N[3 * t];
    const dy = -out * N[3 * t + 1];
    const dz = -out * N[3 * t + 2];
    let far = 2 * depth;
    for (let j = 0; j < n; j++) {
      const nx = N[3 * j];
      const ny = N[3 * j + 1];
      const nz = N[3 * j + 2];
      const facing = dx * nx + dy * ny + dz * nz;
      if (facing * out < 1e-6) continue;
      const q = I[3 * j] * 3;
      const h = ((P[q] - x) * nx + (P[q + 1] - y) * ny + (P[q + 2] - z) * nz) / facing;
      if (h < 1e-4 || h >= far) continue;
      const hx = x + h * dx;
      const hy = y + h * dy;
      const hz = z + h * dz;
      let inside = true;
      for (let e = 0; e < 3 && inside; e++) {
        const g = I[3 * j + e] * 3;
        const w = I[3 * j + ((e + 1) % 3)] * 3;
        const ex = P[w] - P[g];
        const ey = P[w + 1] - P[g + 1];
        const ez = P[w + 2] - P[g + 2];
        const rx = hx - P[g];
        const ry = hy - P[g + 1];
        const rz = hz - P[g + 2];
        inside = (ey * rz - ez * ry) * nx + (ez * rx - ex * rz) * ny + (ex * ry - ey * rx) * nz > -1e-9;
      }
      if (inside) far = h;
    }
    full += far / (2 * depth);
  }
  return (whole * depth * full) / looks;
}

/**
 * A closed mesh's volume and how much of it is solid shell once printed, mm³: `wall` deep behind the sides and `skin`
 * deep behind the tops and bottoms (faces within 45° of flat to the layers), with `up` the build direction.
 */
export function shellOf(mesh: PrintMesh, up: V3, wall: number, skin: number): { volume: number; shell: number } {
  const f = facesOf(mesh.positions, mesh.indices);
  const flat: number[] = [];
  const steep: number[] = [];
  for (let t = 0; t < f.area.length; t++) {
    if (!(f.area[t] > 0)) continue;
    const level = Math.abs(f.normal[3 * t] * up[0] + f.normal[3 * t + 1] * up[1] + f.normal[3 * t + 2] * up[2]);
    (level > 0.7071 ? flat : steep).push(t);
  }
  const volume = Math.abs(f.volume);
  return { volume, shell: Math.min(volume, shellBehind(steep, wall, mesh, f) + shellBehind(flat, skin, mesh, f)) };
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
  const { volume, shell } = shellOf(mesh, up, pr.walls * pr.line, pr.top * pr.layer);
  // a part thinner than its walls and skins prints solid
  const share = volume > 1e-9 ? (shell + pr.infill * (volume - shell)) / volume : 1;
  const byKey = cache.get(mesh) ?? new Map<string, number>();
  byKey.set(key, share);
  cache.set(mesh, byKey);
  return share;
}
