// Kernel-side runner for process checks: meshes each built solid once for
// analysis, keeps the analysis context so several processes can be checked
// against the same part cheaply, and caches results by geometry and rules.

import type { Shape3D } from "replicad";
import { analysisMesh } from "./brep";
import { analyzeSolid, prepareSolid, type Ctx } from "./analyze";
import { stableStringify, type V3 } from "../kernel/recipe";
import type { ProcessProbe, ProcessResult } from "./types";

/** What a probe's answer is kept under: the part's geometry and the rules it is checked against. */
export const probeKey = (p: ProcessProbe): string => `${p.hash}|${stableStringify(p.rules)}`;

export class ProcessAnalyzer {
  private solids = new Map<string, { ctx: Ctx; used: number }>();
  private results = new Map<string, { result: ProcessResult; used: number }>();
  private tick = 0;
  maxSolids = 40;
  maxResults = 2000;

  /** Whether a probe's answer is here already. */
  knows(probe: ProcessProbe): boolean {
    return this.results.has(probeKey(probe));
  }

  /** Take an answer worked out before. */
  know(result: ProcessResult) {
    if (!result.key || result.error || this.results.has(result.key)) return;
    this.results.set(result.key, { result, used: ++this.tick });
    trim(this.results, this.maxResults);
  }

  run(probe: ProcessProbe, built: { shape: Shape3D; bbox: [V3, V3] } | undefined): ProcessResult {
    const key = probeKey(probe);
    const hit = this.results.get(key);
    if (hit) {
      hit.used = ++this.tick;
      return hit.result;
    }
    // not cached: the part may simply not be built yet, and the next run should check it
    if (!built) return { key, findings: [], stats: { triangles: 0, samples: 0 }, ms: 0, error: "The part has not been built" };
    const t0 = performance.now();
    let result: ProcessResult;
    try {
      const ctx = this.context(probe.hash, built);
      const { findings, stats } = analyzeSolid(ctx, probe.rules);
      result = { key, findings, stats, ms: performance.now() - t0 };
    } catch (e) {
      result = { key, findings: [], stats: { triangles: 0, samples: 0 }, ms: performance.now() - t0, error: e instanceof Error ? e.message : String(e) };
    }
    this.results.set(key, { result, used: ++this.tick });
    trim(this.results, this.maxResults);
    return result;
  }

  private context(hash: string, built: { shape: Shape3D; bbox: [V3, V3] }): Ctx {
    const hit = this.solids.get(hash);
    if (hit) {
      hit.used = ++this.tick;
      return hit.ctx;
    }
    const [lo, hi] = built.bbox;
    const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    // fine enough to follow small fillets and holes, coarse enough for large parts
    const tolerance = Math.min(0.1, Math.max(0.02, diag / 3000));
    const mesh = built.shape.mesh({ tolerance, angularTolerance: 10 });
    const ctx = prepareSolid(analysisMesh(built.shape, mesh), { tolerance });
    this.solids.set(hash, { ctx, used: ++this.tick });
    trim(this.solids, this.maxSolids);
    return ctx;
  }

  evict(keep: Set<string>) {
    for (const h of this.solids.keys()) if (!keep.has(h)) this.solids.delete(h);
    for (const k of this.results.keys()) if (!keep.has(k.slice(0, k.indexOf("|")))) this.results.delete(k);
  }
}

function trim<T extends { used: number }>(m: Map<string, T>, max: number) {
  if (m.size <= max) return;
  const sorted = [...m.entries()].sort((a, b) => a[1].used - b[1].used);
  for (const [k] of sorted.slice(0, m.size - max)) m.delete(k);
}
