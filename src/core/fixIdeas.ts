// Moves a finding can expect to cure it, for the checks to hand on as CheckItem.tryFix (tried before any is offered:
// fixTrials.ts). Only parts a move is the right kind of fix for: not hardware drawn into a part (that wants a hole),
// nothing a mechanism carries, nothing locked, one placed copy (a block placing several moves them all).

import type { MeshData } from "../kernel/build";
import { applyXforms, type V3 } from "../kernel/recipe";
import type { FixIdea } from "./checks";
import type { EvalPart } from "./model";
import type { GeomLookup } from "./briefChecks";

/** Library kinds that go into holes: drawn into a part, they want a hole there, not a move (a standoff is stood on). */
const INTO_HOLES = new Set(["screw", "nut", "washer", "insert", "dowel", "circlip", "bearing", "usb_c", "connector"]);

/** Hardware that goes into a hole in what it is drawn into. */
export const intoHole = (p: EvalPart) => (!!p.libKind && INTO_HOLES.has(p.libKind)) || (!!p.fastener && p.libKind !== "standoff");

/** A part whose block can be moved on its own: not hardware, not carried by a mechanism, not locked, one copy. */
export function movable(p: EvalPart | undefined): p is EvalPart {
  return !!p && !p.locked && !p.motion && !p.frame && !p.split && !p.insert && !p.gear && !p.fastener && p.libKind !== "standoff" && !intoHole(p) && !/#\d/.test(p.id);
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** A part's box in the assembly. */
function worldBox(p: EvalPart, geom: GeomLookup): [V3, V3] | null {
  const b = geom(p.hash)?.bbox;
  if (!b) return null;
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const w = applyXforms([c & 1 ? b[1][0] : b[0][0], c & 2 ? b[1][1] : b[0][1], c & 4 ? b[1][2] : b[0][2]], p.xf);
    for (let ax = 0; ax < 3; ax++) {
      lo[ax] = Math.min(lo[ax], w[ax]);
      hi[ax] = Math.max(hi[ax], w[ax]);
    }
  }
  return [lo, hi];
}

/**
 * Two parts drawn into each other where neither goes into a hole in the other: one moved off the other along an axis
 * the overlap is thin across, the smaller part first, away from the other's bulk. The move is the overlap's thickness
 * that way, so the parts then just touch (a part sunk into what it stands on comes up onto it); where the other part
 * reaches further (a standoff through a board drawn too low) the trial says by how much and the move grows by it
 * (fixTrials.ts). Not along an axis the other part runs right through the overlap on (a shaft through a plate wants a
 * hole), nor a move much thicker than the overlap is deep: that is a redesign, not a fix.
 */
export function moveOutIdeas(overlap: MeshData | undefined, depth: number, a: EvalPart | undefined, b: EvalPart | undefined, geom: GeomLookup): FixIdea[] {
  if (!overlap || !a || !b || intoHole(a) || intoHole(b)) return [];
  const pos = overlap.positions;
  if (pos.length < 9) return [];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < pos.length; k += 3) {
    for (let ax = 0; ax < 3; ax++) {
      lo[ax] = Math.min(lo[ax], pos[k + ax]);
      hi[ax] = Math.max(hi[ax], pos[k + ax]);
    }
  }
  const size = (p: EvalPart) => geom(p.hash)?.volume ?? Infinity;
  const axes = [0, 1, 2].sort((x, y) => hi[x] - lo[x] - (hi[y] - lo[y]));
  const out: FixIdea[] = [];
  for (const p of [a, b].filter(movable).sort((x, y) => size(x) - size(y))) {
    const own = worldBox(p, geom);
    const other = worldBox(p === a ? b : a, geom);
    if (!own || !other) continue;
    for (const ax of axes) {
      const thick = hi[ax] - lo[ax];
      if (thick > Math.max(1, 3 * depth + 0.1)) continue;
      // either part right through the overlap this way (a shaft through a plate, the plate round the shaft): no small
      // move clears it
      const room = Math.max(1, 2 * thick);
      const through = (box: [V3, V3]) => lo[ax] - box[0][ax] > room && box[1][ax] - hi[ax] > room;
      if (through(other) || through(own)) continue;
      // away from the other part's bulk
      const side = (lo[ax] + hi[ax]) / 2 - (other[0][ax] + other[1][ax]) / 2;
      if (Math.abs(side) < 0.05) continue;
      const by: V3 = [0, 0, 0];
      by[ax] = Math.sign(side) * round2(thick + 0.02);
      out.push({ k: "move", block: p.name, by });
      if (out.length >= 3) return out;
    }
  }
  return out;
}

/**
 * A part that does not move, hit by one turning about an axis: moved `by` mm straight out from the axis at the place
 * they meet.
 */
export function moveOffAxisIdea(p: EvalPart | undefined, at: V3, origin: V3, axis: V3, by: number): FixIdea[] {
  if (!movable(p) || !(by > 0)) return [];
  const al = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const u: V3 = [axis[0] / al, axis[1] / al, axis[2] / al];
  const d: V3 = [at[0] - origin[0], at[1] - origin[1], at[2] - origin[2]];
  const z = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
  const r: V3 = [d[0] - z * u[0], d[1] - z * u[1], d[2] - z * u[2]];
  const rl = Math.hypot(r[0], r[1], r[2]);
  if (rl < 1e-6) return [];
  return [{ k: "move", block: p.name, by: [round2((r[0] / rl) * by), round2((r[1] / rl) * by), round2((r[2] / rl) * by)] }];
}
