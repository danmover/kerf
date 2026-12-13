// Relaxes routed cables together, as a real harness settles: each run is a
// chain of points that keeps its ends at the plugs, smooths its bends, keeps
// its own radius clear of every part, and pushes apart from the cables
// around it, so bundles sit side by side and crossings pass over each other
// instead of through. Each point is pushed from the nearest place on the
// cables around it (between their points, so a run is moved evenly along
// its length and stays smooth). The parts are felt through the router's
// signed distance field, then exactly (nearest point on the meshes) for the
// last rounds. Plain arithmetic: it runs in the cable worker and in Node tests.

import type { V3 } from "../../kernel/recipe";
import type { Solids } from "./solids";

/** Distance to the parts' surfaces at a point (positive outside them), from the router's grid. */
export interface SignedField {
  /** the grid's cell size, mm */
  h: number;
  phi(x: number, y: number, z: number): number;
  /** whether a point is outside the assembly (out in the open, not inside an enclosure) */
  outside?(x: number, y: number, z: number): boolean;
  /** which closed-off space inside the assembly a point is in (0 outside it, or in a part) */
  region?(x: number, y: number, z: number): number;
  /** whether a point is in a fan's intake or jet */
  flow?(x: number, y: number, z: number): boolean;
}

export interface RelaxInput {
  id: string;
  pts: V3[];
  /** outer radius, mm */
  r: number;
}

/** Room left between a cable and a part, and between two cables, mm. */
const CLEAR = 0.25;
const GAP = 0.1;
const ROUNDS = 36;
/** the last rounds measure the parts exactly */
const EXACT = 8;
const FAIR = 0.35;

/** A cell's key, wrapping every 1024 cells: far-apart cells that share one only cost a few extra distance checks. */
const cellKey = (x: number, y: number, z: number) => (x & 1023) | ((y & 1023) << 10) | ((z & 1023) << 20);

/**
 * The cables' points by cell key, made again every round: each cell's points side by side, in the order they were
 * added, with their places. A Map of arrays for it took most of the relaxing's time on the robot dog.
 */
class CellTable {
  /** the points in cell order: each one's cable, its index on the cable, and where it is */
  readonly chainOf: Int32Array;
  readonly pointOf: Int32Array;
  readonly at: Float64Array;
  /** the points as added, before they are put in cell order */
  private addKey: Int32Array;
  private addChain: Int32Array;
  private addPoint: Int32Array;
  private addAt: Float64Array;
  private size = 0;
  /** an open-addressed table of cell keys, each with its run of points */
  private keys: Int32Array;
  private first: Int32Array;
  private count: Int32Array;
  private mask: number;

  constructor(points: number) {
    this.chainOf = new Int32Array(points);
    this.pointOf = new Int32Array(points);
    this.at = new Float64Array(points * 3);
    this.addKey = new Int32Array(points);
    this.addChain = new Int32Array(points);
    this.addPoint = new Int32Array(points);
    this.addAt = new Float64Array(points * 3);
    let cap = 16;
    while (cap < 2 * points) cap *= 2;
    this.mask = cap - 1;
    this.keys = new Int32Array(cap).fill(-1);
    this.first = new Int32Array(cap);
    this.count = new Int32Array(cap);
  }

  clear() {
    this.keys.fill(-1);
    this.size = 0;
  }

  private slot(key: number): number {
    let h = Math.imul(key, 0x9e3779b1) & this.mask;
    while (this.keys[h] !== -1 && this.keys[h] !== key) h = (h + 1) & this.mask;
    return h;
  }

  add(key: number, chain: number, point: number, x: number, y: number, z: number) {
    const e = this.size++;
    this.addKey[e] = key;
    this.addChain[e] = chain;
    this.addPoint[e] = point;
    this.addAt[e * 3] = x;
    this.addAt[e * 3 + 1] = y;
    this.addAt[e * 3 + 2] = z;
  }

  /** Put the points added in cell order, keeping the order they came in within each cell. */
  finish() {
    const { keys, first, count } = this;
    const slots = new Int32Array(this.size);
    for (let e = 0; e < this.size; e++) {
      const h = this.slot(this.addKey[e]);
      if (keys[h] === -1) {
        keys[h] = this.addKey[e];
        count[h] = 0;
      }
      count[h]++;
      slots[e] = h;
    }
    let run = 0;
    for (let h = 0; h <= this.mask; h++)
      if (keys[h] !== -1) {
        first[h] = run;
        run += count[h];
        count[h] = 0;
      }
    for (let e = 0; e < this.size; e++) {
      const h = slots[e];
      const m = first[h] + count[h]++;
      this.chainOf[m] = this.addChain[e];
      this.pointOf[m] = this.addPoint[e];
      this.at[m * 3] = this.addAt[e * 3];
      this.at[m * 3 + 1] = this.addAt[e * 3 + 1];
      this.at[m * 3 + 2] = this.addAt[e * 3 + 2];
    }
  }

  /** a cell's points: the first one's place in cell order, and the one after its last (both 0 when it has none) */
  from = 0;
  to = 0;
  find(key: number) {
    const h = this.slot(key);
    if (this.keys[h] === -1) this.from = this.to = 0;
    else {
      this.from = this.first[h];
      this.to = this.from + this.count[h];
    }
  }
}

interface Chain {
  p: Float64Array;
  n: number;
  r: number;
  ends: [V3, V3];
}

/** Points along a polyline about `step` apart, keeping both ends. */
function resample(pts: V3[], step: number): Float64Array {
  if (pts.length < 2) return new Float64Array(pts.flat());
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
  const L = cum[cum.length - 1];
  const n = Math.max(2, Math.ceil(L / step) + 1);
  const out = new Float64Array(n * 3);
  let seg = 1;
  for (let k = 0; k < n; k++) {
    const s = (L * k) / (n - 1);
    while (seg < pts.length - 1 && cum[seg] < s) seg++;
    const a = pts[seg - 1];
    const b = pts[seg];
    const t = cum[seg] > cum[seg - 1] ? (s - cum[seg - 1]) / (cum[seg] - cum[seg - 1]) : 0;
    for (let c = 0; c < 3; c++) out[k * 3 + c] = a[c] + (b[c] - a[c]) * Math.max(0, Math.min(1, t));
  }
  return out;
}

/** Relax every cable together and return their new centre lines, in the order given. */
export function relaxCables(cables: RelaxInput[], field: SignedField, solids: Solids | null): V3[][] {
  if (!cables.length) return [];
  const h = field.h;
  const chains: Chain[] = cables.map((c) => {
    const step = Math.max(0.7, Math.min(c.r * 1.2, h * 0.5));
    const p = resample(c.pts, step);
    return { p, n: p.length / 3, r: c.r, ends: [c.pts[0], c.pts[c.pts.length - 1]] };
  });
  const rMax = Math.max(...chains.map((c) => c.r));
  const cell = 2 * rMax + GAP + 0.01;
  // two cables that start at the same place (wires on one terminal, a splice) may touch there
  const sharedEnd = (a: Chain, b: Chain): V3[] => {
    const out: V3[] = [];
    for (const ea of a.ends) for (const eb of b.ends) if (Math.hypot(ea[0] - eb[0], ea[1] - eb[1], ea[2] - eb[2]) < a.r + b.r + 1) out.push(ea);
    return out;
  };
  const shared = new Map<number, V3[]>();
  const sharedOf = (i: number, j: number) => {
    const key = i < j ? i * chains.length + j : j * chains.length + i;
    let s = shared.get(key);
    if (!s) shared.set(key, (s = sharedEnd(chains[i], chains[j])));
    return s;
  };
  const delta = chains.map((c) => new Float64Array(c.p.length));
  // the nearest point of each cable around the point being moved (bestJ, bestD2), and those cables in the order found
  const bestJ = new Int32Array(chains.length);
  const bestD2 = new Float64Array(chains.length);
  const bestAt = new Int32Array(chains.length);
  const found = new Int32Array(chains.length);
  let asked = 0;
  // the points by cell, made again each round, and the runs of them in the cells round a point
  const cells = new CellTable(chains.reduce((a, c) => a + Math.max(0, c.n - 2), 0));
  const runFrom = new Int32Array(27);
  const runTo = new Int32Array(27);
  const g: V3 = [0, 0, 0];
  // where each point was at the end of the last round, and whether that was clear of the parts:
  // a point that was clear never moves into one (a thin wall would let it out the other side)
  const prev = chains.map((c) => c.p.slice());
  const clear = chains.map((c) => {
    const out = new Uint8Array(c.n);
    for (let i = 0; i < c.n; i++) out[i] = field.phi(c.p[i * 3], c.p[i * 3 + 1], c.p[i * 3 + 2]) >= 0 ? 1 : 0;
    return out;
  });
  // likewise a point out of a fan's intake or jet stays out of it: smoothing a bend must not pull the cable back in
  const flow = field.flow;
  const calm = chains.map((c) => {
    const out = new Uint8Array(c.n);
    for (let i = 0; i < c.n; i++) out[i] = flow?.(c.p[i * 3], c.p[i * 3 + 1], c.p[i * 3 + 2]) ? 0 : 1;
    return out;
  });

  for (let round = 0; round < ROUNDS; round++) {
    // fair the bends
    for (const c of chains) {
      const q = c.p.slice();
      for (let i = 1; i < c.n - 1; i++) for (let k = 0; k < 3; k++) c.p[i * 3 + k] = q[i * 3 + k] + FAIR * (0.5 * (q[(i - 1) * 3 + k] + q[(i + 1) * 3 + k]) - q[i * 3 + k]);
    }
    // apart from each other
    cells.clear();
    chains.forEach((c, ci) => {
      for (let i = 1; i < c.n - 1; i++) {
        const x = c.p[i * 3],
          y = c.p[i * 3 + 1],
          z = c.p[i * 3 + 2];
        cells.add(cellKey(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell)), ci, i, x, y, z);
      }
    });
    cells.finish();
    const { chainOf, pointOf, at } = cells;
    // the runs of the 27 cells round the last point's cell: the next point is often in the same one
    let ox = NaN,
      oy = NaN,
      oz = NaN;
    for (const d of delta) d.fill(0);
    chains.forEach((a, ai) => {
      for (let i = 1; i < a.n - 1; i++) {
        const x = a.p[i * 3],
          y = a.p[i * 3 + 1],
          z = a.p[i * 3 + 2];
        const cx = Math.floor(x / cell),
          cy = Math.floor(y / cell),
          cz = Math.floor(z / cell);
        // the nearest point of each cable around this one
        if (cx !== ox || cy !== oy || cz !== oz) {
          ox = cx;
          oy = cy;
          oz = cz;
          let q = 0;
          for (let dx = -1; dx <= 1; dx++)
            for (let dy = -1; dy <= 1; dy++)
              for (let dz = -1; dz <= 1; dz++, q++) {
                cells.find(cellKey(cx + dx, cy + dy, cz + dz));
                runFrom[q] = cells.from;
                runTo[q] = cells.to;
              }
        }
        asked++;
        let nFound = 0;
        for (let q = 0; q < 27; q++)
          for (let m = runFrom[q], e = runTo[q]; m < e; m++) {
            const bi = chainOf[m];
            if (bi === ai) continue;
            const ex = x - at[m * 3],
              ey = y - at[m * 3 + 1],
              ez = z - at[m * 3 + 2];
            const d2 = ex * ex + ey * ey + ez * ez;
            if (bestAt[bi] !== asked) {
              bestAt[bi] = asked;
              found[nFound++] = bi;
            } else if (!(d2 < bestD2[bi])) continue;
            bestJ[bi] = pointOf[m];
            bestD2[bi] = d2;
          }
        for (let f = 0; f < nFound; f++) {
          const bi = found[f];
          const b = chains[bi];
          const need = a.r + b.r + GAP;
          // the nearest place on that cable's centre line, between its points
          const j = bestJ[bi];
          let qx = b.p[j * 3],
            qy = b.p[j * 3 + 1],
            qz = b.p[j * 3 + 2];
          let d2 = bestD2[bi];
          for (const o of [-1, 1]) {
            const k = j + o;
            if (k < 0 || k > b.n - 1) continue;
            const sx = b.p[k * 3] - b.p[j * 3],
              sy = b.p[k * 3 + 1] - b.p[j * 3 + 1],
              sz = b.p[k * 3 + 2] - b.p[j * 3 + 2];
            const l2 = sx * sx + sy * sy + sz * sz;
            if (l2 < 1e-12) continue;
            const t = Math.max(0, Math.min(1, ((x - b.p[j * 3]) * sx + (y - b.p[j * 3 + 1]) * sy + (z - b.p[j * 3 + 2]) * sz) / l2));
            const px = b.p[j * 3] + sx * t,
              py = b.p[j * 3 + 1] + sy * t,
              pz = b.p[j * 3 + 2] + sz * t;
            const e2 = (x - px) ** 2 + (y - py) ** 2 + (z - pz) ** 2;
            if (e2 < d2) {
              d2 = e2;
              qx = px;
              qy = py;
              qz = pz;
            }
          }
          if (d2 >= need * need) continue;
          const near = sharedOf(ai, bi);
          if (near.length && near.some((e) => Math.hypot(x - e[0], y - e[1], z - e[2]) < 4 * need + 4 && Math.hypot(qx - e[0], qy - e[1], qz - e[2]) < 4 * need + 4)) continue;
          const d = Math.sqrt(d2);
          const tx = a.p[(i + 1) * 3] - a.p[(i - 1) * 3],
            ty = a.p[(i + 1) * 3 + 1] - a.p[(i - 1) * 3 + 1],
            tz = a.p[(i + 1) * 3 + 2] - a.p[(i - 1) * 3 + 2];
          let ux: number, uy: number, uz: number;
          if (d > 1e-6) {
            ux = (x - qx) / d;
            uy = (y - qy) / d;
            uz = (z - qz) / d;
          } else {
            // on top of each other: split them across the run, the same way every round (the later cable gives way to +s)
            const s = Math.abs(tz) < 0.9 * Math.hypot(tx, ty, tz) ? [ty, -tx, 0] : [0, tz, -ty];
            const l = (Math.hypot(s[0], s[1], s[2]) || 1) * (ai < bi ? 1 : -1);
            ux = s[0] / l;
            uy = s[1] / l;
            uz = s[2] / l;
          }
          const push = (need - d) / 2;
          delta[ai][i * 3] += ux * push;
          delta[ai][i * 3 + 1] += uy * push;
          delta[ai][i * 3 + 2] += uz * push;
        }
      }
    });
    chains.forEach((c, ci) => {
      const d = delta[ci];
      for (let i = 1; i < c.n - 1; i++) {
        const l = Math.hypot(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]);
        if (!l) continue;
        // a point squeezed from several sides moves no more than one cable's width a round
        const s = Math.min(1, (2 * c.r) / l) * 0.8;
        for (let k = 0; k < 3; k++) c.p[i * 3 + k] += d[i * 3 + k] * s;
      }
    });
    // out of the parts, last, so they win over everything else
    const exact = solids && round >= ROUNDS - EXACT;
    chains.forEach((c, ci) => {
      const need = c.r + CLEAR;
      const was = prev[ci];
      const ok = clear[ci];
      const still = calm[ci];
      const back = (i: number) => {
        for (let k = 0; k < 3; k++) c.p[i * 3 + k] = was[i * 3 + k];
      };
      // whether a move from one place to another goes through a part's own surface
      const crosses = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
        const len = Math.hypot(bx - ax, by - ay, bz - az);
        return len > 1e-6 && !!solids!.raycast([ax, ay, az], [(bx - ax) / len, (by - ay) / len, (bz - az) / len], len);
      };
      for (let i = 1; i < c.n - 1; i++) {
        const x = c.p[i * 3],
          y = c.p[i * 3 + 1],
          z = c.p[i * 3 + 2];
        if (flow && still[i] && flow(x, y, z)) {
          back(i);
          continue;
        }
        // a point in a place the field calls solid (a socket in the gap behind a board, a plug inside a bought part's
        // filled box) has no field to hold it there: it never goes through a part's own surface on its way out
        if (solids && !ok[i] && crosses(was[i * 3], was[i * 3 + 1], was[i * 3 + 2], x, y, z)) {
          back(i);
          continue;
        }
        const f = field.phi(x, y, z);
        if (f >= need + (exact ? h : 0)) continue;
        if (f < 0 && ok[i]) {
          back(i);
          continue;
        }
        if (exact) {
          const hit = solids!.nearest([x, y, z], need + h);
          if (!hit) continue;
          if (hit.inside) {
            // moved in this round from a place that was truly clear: back there
            const before = ok[i] ? solids!.nearest([was[i * 3], was[i * 3 + 1], was[i * 3 + 2]], need + h) : null;
            if (ok[i] && !before?.inside) {
              back(i);
              continue;
            }
            // it was in already. Grazing a face the grid's field is too coarse to see (the rounded side of a part,
            // a sharp edge): out through that face. Deep in, where the search had to cut through a part: left there
            if (hit.d > Math.max(1, need)) continue;
          } else if (hit.d >= need) continue;
          let ux = hit.inside ? hit.at[0] - x : x - hit.at[0];
          let uy = hit.inside ? hit.at[1] - y : y - hit.at[1];
          let uz = hit.inside ? hit.at[2] - z : z - hit.at[2];
          const l = Math.hypot(ux, uy, uz);
          if (l < 1e-9) continue;
          ux /= l;
          uy /= l;
          uz /= l;
          c.p[i * 3] = hit.at[0] + ux * need;
          c.p[i * 3 + 1] = hit.at[1] + uy * need;
          c.p[i * 3 + 2] = hit.at[2] + uz * need;
          continue;
        }
        const e = 0.3 * h;
        g[0] = field.phi(x + e, y, z) - field.phi(x - e, y, z);
        g[1] = field.phi(x, y + e, z) - field.phi(x, y - e, z);
        g[2] = field.phi(x, y, z + e) - field.phi(x, y, z - e);
        const l = Math.hypot(g[0], g[1], g[2]);
        if (l < 1e-9) continue;
        const move = Math.min(h, need - f);
        if (solids && !ok[i] && crosses(x, y, z, x + (g[0] / l) * move, y + (g[1] / l) * move, z + (g[2] / l) * move)) continue;
        for (let k = 0; k < 3; k++) c.p[i * 3 + k] += (g[k] / l) * move;
      }
      // Two samples clear of adjacent faces can still cut a corner between them.
      // For samples at "need", a chord of length L clears at least
      // sqrt(need² - L²/4). Check longer chords against the actual mesh
      // and move their free ends together, preserving both plug seats.
      if (exact) {
        const p = c.p;
        const limit2 = 4 * (need * need - (c.r + CLEAR / 2) ** 2);
        for (let i = 1; i < c.n - 2; i++) {
          const a = 3 * i, b = a + 3;
          const len2 = (p[a] - p[b]) ** 2 + (p[a+1] - p[b+1]) ** 2 + (p[a+2] - p[b+2]) ** 2;
          if (len2 <= limit2) continue;
          const x=(p[a]+p[b])/2, y=(p[a+1]+p[b+1])/2, z=(p[a+2]+p[b+2])/2;
          if (field.phi(x,y,z) > need+h) continue;
          const hit=solids!.nearest([x,y,z],need);
          if (!hit || hit.inside || hit.d < 1e-8 || hit.d >= need) continue;
          const k = Math.min(need-hit.d, CLEAR*2)/hit.d;
          const dx=(x-hit.at[0])*k, dy=(y-hit.at[1])*k, dz=(z-hit.at[2])*k;
          if (flow && ((still[i] && flow(p[a]+dx,p[a+1]+dy,p[a+2]+dz)) ||
                       (still[i+1] && flow(p[b]+dx,p[b+1]+dy,p[b+2]+dz)))) continue;
          if (crosses(p[a],p[a+1],p[a+2],p[a]+dx,p[a+1]+dy,p[a+2]+dz) ||
              crosses(p[b],p[b+1],p[b+2],p[b]+dx,p[b+1]+dy,p[b+2]+dz)) continue;
          for (const j of [a,b]) { p[j]+=dx; p[j+1]+=dy; p[j+2]+=dz; }
        }
      }
      for (let i = 0; i < c.n; i++) {
        if (!ok[i]) ok[i] = field.phi(c.p[i * 3], c.p[i * 3 + 1], c.p[i * 3 + 2]) >= 0 ? 1 : 0;
        if (flow && !still[i]) still[i] = flow(c.p[i * 3], c.p[i * 3 + 1], c.p[i * 3 + 2]) ? 0 : 1;
      }
      was.set(c.p);
    });
  }
  return chains.map((c) => {
    const out: V3[] = [];
    for (let i = 0; i < c.n; i++) out.push([c.p[i * 3], c.p[i * 3 + 1], c.p[i * 3 + 2]]);
    return out;
  });
}
