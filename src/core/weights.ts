// What each part weighs, worked out the same way wherever Kerf weighs a design: the mass report and its centre of
// gravity, the brief's weight limits, the parts list's totals, the tipping, gravity and rope checks, the bike rules,
// studies, comparisons, drawings and the build pack.
//
// - a part's own mass: (a hollow carbon frame, a foam-filled shell) is what it weighs;
// - a bought part weighs what its catalogue says, shared over its solids by volume (its model is a stand-in: a
//   battery drawn as a block of ABS, a motor's bell, stator and windings);
// - anything else weighs its volume times its material's density, a printed (FDM) part as printed: its walls, its
//   solid top and bottom layers and its infill (printedShare.ts), not its solid.

import type { EvalPart } from "./model";
import { catalogPart } from "../machine/catalog";
import { materialDensity } from "../library/standards";
import { printedShare, type PrintMesh } from "../mfg/printedShare";

/** What weighing a part needs of its built solid: its volume (mm³) and, for a printed part, its mesh. */
export interface Solid {
  volume: number;
  mesh?: PrintMesh;
}

const instanceOf = (p: EvalPart) => p.id.split(".")[0];

/** A bought part's catalogue weight in grams, when the catalogue gives one. */
export function catalogGrams(p: EvalPart): number | undefined {
  if (p.kind !== "component" || !p.bom?.catalogId) return undefined;
  const g = catalogPart(p.bom.catalogId)?.specs.mass_g;
  return typeof g === "number" && Number.isFinite(g) && g > 0 ? g : undefined;
}

/**
 * Weighs the parts of `parts` (grams): undefined while a part, or another solid of the bought part it belongs to,
 * is not built. A bought part's weight is shared over its solids in `parts`.
 */
export function weigher(parts: readonly EvalPart[], solid: (p: EvalPart) => Solid | undefined): (p: EvalPart) => number | undefined {
  // the solid that carries the catalogue id names the whole bought part (its others have none)
  const cat = new Map<string, number>();
  for (const p of parts) {
    const g = catalogGrams(p);
    if (g !== undefined) cat.set(instanceOf(p), g);
  }
  const members = new Map<string, EvalPart[]>();
  for (const p of parts) {
    const k = instanceOf(p);
    if (cat.has(k)) members.set(k, [...(members.get(k) ?? []), p]);
  }
  const instVolume = new Map<string, number | null>();
  return (p) => {
    if (p.mass !== undefined) return p.mass;
    const s = solid(p);
    if (!s) return undefined;
    const k = instanceOf(p);
    const g = cat.get(k);
    if (g === undefined) return (s.volume / 1000) * materialDensity(p.material) * printedShare(p.process, s.mesh);
    let v = instVolume.get(k);
    if (v === undefined) {
      let sum = 0;
      for (const q of members.get(k) ?? [p]) {
        const qs = q === p ? s : solid(q);
        if (!qs) {
          sum = NaN;
          break;
        }
        sum += qs.volume;
      }
      v = Number.isNaN(sum) ? null : sum;
      if (v !== null) instVolume.set(k, v);
    }
    if (v === null) return undefined;
    // solids with no volume between them (a bought part drawn as a sketch): its first solid takes it all
    return v > 0 ? (g * s.volume) / v : members.get(k)?.[0] === p ? g : 0;
  };
}
