// The shapes the strength and heat studies solve on. The checks and the first look at a design use coarse triangles (a
// 4 mm fillet in four flat steps), and the view's fine ones still draw a 0.5 mm fillet in three, which is far too rough
// to find the stress in a rounded corner: a study's parts are meshed for it at 10° a step instead, off the kernel's
// exact faces, with the faces' own normals, on the plain shape the checks use (no threads, knurls or cosmetic steps).
// Kept by geometry, so a part is meshed once however many studies use it.

import { importsLoaded, detailImportsLoaded, recipeUsesImport } from "../core/imports";
import type { EvalPart } from "../core/model";
import type { MeshData } from "../kernel/build";
import { detailKernel, kernel } from "../kernel/client";

type Part = Pick<EvalPart, "hash" | "recipe" | "label">;

const kept = new Map<string, MeshData>();
/** parts the kernel could not mesh finely: their studies solve on the coarse triangles, and say so */
const failed = new Set<string>();
const asked = new Map<string, Promise<void>>();
const KEPT = 600;

function keep(hash: string, mesh: MeshData) {
  kept.delete(hash);
  kept.set(hash, mesh);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
}

/** The fine mesh to solve a part on, if it is made. */
export const solverMesh = (hash: string): MeshData | undefined => kept.get(hash);
/** Whether a part's fine mesh was tried and could not be made. */
export const solverMeshFailed = (hash: string): boolean => failed.has(hash);

/** The parts whose fine mesh is still to be made. */
export function solverMeshesMissing<T extends Part>(parts: T[]): T[] {
  const out = new Map<string, T>();
  for (const p of parts) if (!kept.has(p.hash) && !failed.has(p.hash)) out.set(p.hash, p);
  return [...out.values()];
}

async function make(parts: Part[]): Promise<void> {
  // the detail worker, so that a study's shapes never hold up the next edit's build and checks
  const detail = detailKernel.status !== "error";
  const on = detail ? detailKernel : kernel;
  on.start();
  if (parts.some((p) => recipeUsesImport(p.recipe))) await (detail ? detailImportsLoaded() : importsLoaded());
  const done = await on.build(
    parts.map((p) => ({ hash: p.hash, recipe: p.recipe, label: p.label })),
    "solve",
    (r) => keep(r.hash, r.mesh),
    (hash) => void failed.add(hash),
  ).done;
  // (a worker that stopped on the way made none of the rest)
  if (done.cancelled) for (const p of parts) if (!kept.has(p.hash)) failed.add(p.hash);
}

/** Makes the fine meshes of the parts that have none yet; resolves once each is made or has failed. */
export async function makeSolverMeshes(parts: Part[]): Promise<void> {
  const missing = solverMeshesMissing(parts);
  const fresh = missing.filter((p) => !asked.has(p.hash));
  if (fresh.length) {
    const job = make(fresh)
      // (no kernel to ask, or it would not start: the studies solve on the coarse triangles, and say so)
      .catch(() => fresh.forEach((p) => failed.add(p.hash)))
      .finally(() => fresh.forEach((p) => asked.delete(p.hash)));
    for (const p of fresh) asked.set(p.hash, job);
  }
  await Promise.all(new Set(missing.map((p) => asked.get(p.hash))));
}
