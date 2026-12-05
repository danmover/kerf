// Bolts tightened before the loads (a preload). Each screw's shank is freed from the parts it passes through, as a
// clearance hole leaves it, while its head and the thread it holds by stay bonded; the free length between them is
// stretched by a prestress along its axis, which the solver tunes until the bolt carries the tension it is tightened
// to. The parts it clamps then press together under it, and the loads can open or slide them.

import { GRADES, gradeFrom, type Grade } from "../../library/fasteners";
import { parseThreadName } from "../../library/standards";
import type { V3 } from "./voxel";

/** A fastener's place and size, world frame. */
export interface BoltInfo {
  /** the top of its head, and the way the head faces (out of the joint) */
  headTop: V3;
  outward: V3;
  /** thread size, like "M5" */
  size: string;
  headD: number;
  /** from the head's top to where its shank starts, mm (the library's head height; a countersunk head's cone) */
  headH?: number;
  grade?: string;
}

export interface BoltGrid {
  n: V3;
  h: V3;
  origin: V3;
  owner: Int16Array;
  active: Uint8Array;
  fill: Float32Array;
}

export interface BoltPart {
  name: string;
  bolt?: BoltInfo;
  /** a nut, a threaded insert or a standoff: what a screw's thread holds in */
  threads?: "nut" | "insert";
  /** a metal part: a tapped thread in it takes a full tightening */
  metal: boolean;
  /** a fastener, nut, washer or insert (never one of the parts a bolt clamps) */
  joining?: boolean;
}

/** A bolt to tighten, by its part's name: to a tension in N, by a torque in N·mm, or (neither) as it usually is. */
export interface BoltWant {
  part: string;
  force?: number;
  torque?: number;
}

export interface Bolt {
  /** index of its part */
  part: number;
  /** its part's name, with "#2" for a second instance of the same block */
  label: string;
  size: string;
  grade?: Grade;
  /** into the joint, unit length */
  axis: V3;
  /** the cells of its free length, between the head and where the thread holds */
  grip: Int32Array;
  /** that length along its axis, mm */
  length: number;
  /** what its thread holds in (a part index), and whether that is soft (plastic, wood or an insert in them) */
  into: number;
  soft: boolean;
  /** the parts it clamps between its head and its thread, the one it holds in among them */
  clamps: number[];
  /** the tension it is tightened to, N, and how that was chosen */
  target: number;
  why: string;
  /** tensile stress area, mm², and proof load, N */
  area: number;
  proof: number;
  /** the prestress along its free length that gives target, MPa (tuned as the solver goes) */
  p: number;
}

export interface BoltLayout {
  bolts: Bolt[];
  /** cells of the parts the bolts pass through that touch a shank: they go, so each shank stands free in its hole */
  freed: Int32Array;
  warnings: string[];
}

/** How hard a screw is usually done up into plastic, wood or an insert in them, N·mm, by thread size. */
const SOFT_TORQUE: Record<string, number> = { "2": 120, "2.5": 200, "3": 300, "4": 600, "5": 1000, "6": 1500, "8": 3000 };
/**
 * the friction in the thread and under the head when a torque does a bolt up: VDI 2230's friction class B (steel,
 * black or zinc-plated, dry or lightly oiled), the class it takes when nothing else is known
 */
export const BOLT_FRICTION = 0.14;
/** medium clearance holes (ISO 273), mm, by thread size: the inside of the ring a head bears on */
const CLEARANCE: Record<string, number> = { "1.6": 1.8, "2": 2.4, "2.5": 2.9, "3": 3.4, "4": 4.5, "5": 5.5, "6": 6.6, "8": 9, "10": 11, "12": 13.5, "14": 15.5, "16": 17.5, "20": 22, "24": 26, "30": 33 };
/** a full tightening into metal: this share of the proof load */
export const METAL_SHARE = 0.75;

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Tensile stress area, mm² (ISO 898-1). */
export function stressAreaOf(d: number, pitch: number): number {
  const d2 = d - 0.6495 * pitch;
  const d3 = d - 1.2269 * pitch;
  return (Math.PI / 4) * ((d2 + d3) / 2) ** 2;
}

/** The usual torque for a screw done up in plastic or an insert, N·mm. */
export function softTorque(d: number): number {
  return SOFT_TORQUE[String(d)] ?? 300 * (d / 3) ** 2.5;
}

/**
 * The tension a torque on its nut or head does a bolt up to, N, by VDI 2230 Part 1: M = F·(0.16·P + 0.58·d2·μ +
 * μ·Dk/2), the thread's lead, its flanks' friction and the head's, Dk midway across the ring the head bears on (its
 * rim to a medium clearance hole).
 */
export function torqueTension(torque: number, d: number, pitch: number, headD: number): number {
  const d2 = d - 0.6495 * pitch;
  const hole = CLEARANCE[String(d)] ?? 1.1 * d;
  const dk = (Math.max(headD, hole) + hole) / 2;
  return torque / (0.16 * pitch + BOLT_FRICTION * (0.58 * d2 + dk / 2));
}

/** The tension a bolt is tightened to, N, and how it was chosen. */
export function tighten(want: BoltWant, d: number, pitch: number, headD: number, grade: Grade | undefined, proof: number, soft: boolean): { target: number; why: string } {
  const nm = (t: number) => `${+(t / 1000).toPrecision(2)} N·m`;
  if (want.force !== undefined) return { target: want.force, why: "as given" };
  if (want.torque !== undefined) return { target: torqueTension(want.torque, d, pitch, headD), why: `${nm(want.torque)} on its thread (VDI 2230, friction ${BOLT_FRICTION})` };
  if (soft) {
    const t = softTorque(d);
    const f = torqueTension(t, d, pitch, headD);
    return proof > 0 && f > METAL_SHARE * proof ? { target: METAL_SHARE * proof, why: `${Math.round(METAL_SHARE * 100)} % of its proof load` } : { target: f, why: `done up to the usual ${nm(t)} for an ${d} mm screw in plastic` };
  }
  return { target: METAL_SHARE * proof, why: `${Math.round(METAL_SHARE * 100)} % of its proof load${grade ? ` (${grade})` : ""}` };
}

/**
 * Finds each bolt to tighten in the voxel grid: its head (the cells well outside its shank), its shank past the head,
 * the part its thread holds in (a nut or insert it reaches, or else the deepest part it goes into), and the free
 * length between them. The other parts' cells that share a node with the shank are freed, so it slides in its hole.
 */
export function boltLayout(g: BoltGrid, parts: BoltPart[], wants: BoltWant[]): BoltLayout {
  const [nx, ny, nz] = g.n;
  const [hx, hy, hz] = g.h;
  const warnings: string[] = [];
  const freed = new Set<number>();
  const bolts: Bolt[] = [];
  const byName = new Map<string, BoltWant>();
  for (const w of wants) byName.set(w.part, w);
  const cellsOf: number[][] = parts.map(() => []);
  for (let e = 0; e < g.active.length; e++) if (g.active[e] && g.owner[e] >= 0) cellsOf[g.owner[e]].push(e);
  const centre = (e: number): V3 => [g.origin[0] + ((e % nx) + 0.5) * hx, g.origin[1] + ((Math.floor(e / nx) % ny) + 0.5) * hy, g.origin[2] + (Math.floor(e / (nx * ny)) + 0.5) * hz];
  /** every active cell of another part that shares a node with cell e */
  const around = (e: number, self: number, f: (c: number, o: number) => void) => {
    const i = e % nx,
      j = Math.floor(e / nx) % ny,
      k = Math.floor(e / (nx * ny));
    for (let dk = -1; dk <= 1; dk++)
      for (let dj = -1; dj <= 1; dj++)
        for (let di = -1; di <= 1; di++) {
          const ii = i + di,
            jj = j + dj,
            kk = k + dk;
          if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= nz) continue;
          const c = ii + nx * (jj + ny * kk);
          const o = g.owner[c];
          if (g.active[c] && o >= 0 && o !== self) f(c, o);
        }
  };
  const seen = new Map<string, number>();
  parts.forEach((pt, pi) => {
    const want = byName.get(pt.name);
    if (!want) return;
    const k = (seen.get(pt.name) ?? 0) + 1;
    seen.set(pt.name, k);
    const label = k > 1 ? `${pt.name} #${k}` : pt.name;
    const b = pt.bolt;
    if (!b) {
      warnings.push(`preload: ${label} is not a screw or bolt, so there is nothing to tighten.`);
      return;
    }
    const th = parseThreadName(b.size);
    if (!th) {
      warnings.push(`preload: ${label} is a ${b.size} thread, which Kerf has no sizes for, so it is left as it is.`);
      return;
    }
    const d = th.d;
    const ol = Math.hypot(...b.outward) || 1;
    const axis: V3 = [-b.outward[0] / ol, -b.outward[1] / ol, -b.outward[2] / ol];
    /** a cell's length along the axis */
    const ha = Math.abs(axis[0]) * hx + Math.abs(axis[1]) * hy + Math.abs(axis[2]) * hz;
    const cells = cellsOf[pi];
    const tOf = new Float64Array(cells.length);
    // the head: from its top to where the shank starts (the library says how tall it is), or else down to the last
    // cell well outside the shank (half way to the head's rim)
    let seat = b.headH ?? -Infinity;
    const rHead = (d / 2 + Math.max(b.headD, 1.3 * d) / 2) / 2;
    cells.forEach((e, q) => {
      const v = sub(centre(e), b.headTop);
      const t = dot(v, axis);
      tOf[q] = t;
      if (b.headH === undefined && Math.hypot(v[0] - t * axis[0], v[1] - t * axis[1], v[2] - t * axis[2]) > rHead) seat = Math.max(seat, t + ha / 2);
    });
    if (!(seat > 0)) {
      warnings.push(`preload: ${label} has no head to tighten against${b.headH === undefined ? " at this element size" : ""} (a set screw, or too few elements across it), so it is left as it is.`);
      return;
    }
    const isHead = new Uint8Array(cells.length);
    cells.forEach((_, q) => {
      if (tOf[q] < seat) isHead[q] = 1;
    });
    // the head must bear on something: what it touches stays, so it has that to bear on
    const bearing = new Set<number>();
    const under = new Set<number>();
    cells.forEach((e, q) => {
      if (isHead[q])
        around(e, pi, (c, o) => {
          bearing.add(c);
          under.add(o);
        });
    });
    if (!bearing.size) {
      warnings.push(`preload: ${label}'s head does not bear on any analysed part, so there is nothing for it to clamp; it is left as it is.`);
      return;
    }
    const shank: number[] = [];
    const shankT: number[] = [];
    cells.forEach((e, q) => {
      if (!isHead[q]) {
        shank.push(e);
        shankT.push(tOf[q]);
      }
    });
    // what the shank touches, from how near the head to how deep
    const first = new Map<number, number>();
    const last = new Map<number, number>();
    shank.forEach((e, q) =>
      around(e, pi, (_, o) => {
        first.set(o, Math.min(first.get(o) ?? Infinity, shankT[q]));
        last.set(o, Math.max(last.get(o) ?? -Infinity, shankT[q]));
      }),
    );
    if (!last.size) {
      warnings.push(`preload: ${label}'s shank goes into no analysed part, so it holds nothing to tighten against; it is left as it is.`);
      return;
    }
    // its thread holds in a nut or insert it reaches, or else in the deepest part it goes into
    let engaged = [...last.keys()].filter((o) => parts[o].threads);
    if (!engaged.length) {
      let best = -1,
        bt = -Infinity;
      for (const [o, t] of last)
        if (!parts[o].joining && t > bt) {
          bt = t;
          best = o;
        }
      if (best < 0) for (const [o, t] of last) if (t > bt) [bt, best] = [t, o];
      engaged = [best];
    }
    const eng = new Set(engaged);
    const tEng = Math.min(...engaged.map((o) => first.get(o)!));
    // free the shank from every other part it passes through (but what the head bears on); it clamps those, what
    // the head bears on (through a hole too wide for the shank to touch) and what it holds in
    const clamps = new Set<number>(engaged);
    for (const o of under) if (!parts[o].joining) clamps.add(o);
    const mine = new Set<number>();
    for (const e of shank)
      around(e, pi, (c, o) => {
        if (eng.has(o) || bearing.has(c)) return;
        mine.add(c);
        if (!parts[o].joining) clamps.add(o);
      });
    // The free length: the whole shank between the last of it that still touches what the head bears on and the
    // first of it that the thread holds in. It must be whole slices of the shank: a prestress in part of a slice only
    // pulls against the rest of it.
    let tTop = -Infinity;
    shank.forEach((e, q) => {
      if (shankT[q] < tEng) around(e, pi, (c) => !mine.has(c) && (tTop = Math.max(tTop, shankT[q])));
    });
    const grip: number[] = [];
    let t0 = Infinity,
      t1 = -Infinity;
    shank.forEach((e, q) => {
      if (shankT[q] <= tTop || shankT[q] >= tEng) return;
      grip.push(e);
      t0 = Math.min(t0, shankT[q]);
      t1 = Math.max(t1, shankT[q]);
    });
    const into = engaged[0];
    if (!grip.length) {
      warnings.push(`preload: ${label} has no free length between its head and where it holds in ${parts[into].name} at this element size, so it is left as it is; a finer resolution: lets it stretch.`);
      return;
    }
    for (const c of mine) freed.add(c);
    const soft = parts[into].threads === "insert" || (!parts[into].threads && !parts[into].metal);
    const grade = gradeFrom(b.grade);
    const area = stressAreaOf(d, th.pitch);
    const proof = area * GRADES[grade ?? "8.8"].proof;
    const { target, why } = tighten(want, d, th.pitch, b.headD, grade, proof, soft);
    if (!(target > 0)) {
      warnings.push(`preload: ${label} is tightened to nothing, so it is left as it is.`);
      return;
    }
    const length = t1 - t0 + ha;
    let vol = 0;
    for (const e of grip) vol += g.fill[e] * hx * hy * hz;
    bolts.push({
      part: pi,
      label,
      size: th.name,
      ...(grade ? { grade } : {}),
      axis,
      grip: Int32Array.from(grip),
      length,
      into,
      soft,
      clamps: [...clamps],
      target,
      why: grade ? why : `${why}, taken as steel 8.8`,
      area,
      proof,
      // a first guess: the joint as stiff as the bolt halves what the prestress makes
      p: (2 * target) / Math.max(vol / length, 1e-9),
    });
  });
  // a part the clearance round its bolts takes much of
  const lost = new Map<number, number>();
  for (const e of freed) lost.set(g.owner[e], (lost.get(g.owner[e]) ?? 0) + 1);
  for (const [o, n] of lost)
    if (n > 0.25 * cellsOf[o].length)
      warnings.push(`preload: freeing the bolts in their holes takes ${Math.round((100 * n) / cellsOf[o].length)} % of ${parts[o].name}'s elements, so it is weaker here than it is; a finer resolution: keeps more of it.`);
  return { bolts, freed: Int32Array.from(freed), warnings };
}

/** The prestress a bolt's free length carries, as a stress (Voigt xx, yy, zz, xy, yz, zx): p·(a⊗a). */
export function boltStress(b: Bolt, out: Float64Array): Float64Array {
  const [a0, a1, a2] = b.axis;
  out[0] = b.p * a0 * a0;
  out[1] = b.p * a1 * a1;
  out[2] = b.p * a2 * a2;
  out[3] = b.p * a0 * a1;
  out[4] = b.p * a1 * a2;
  out[5] = b.p * a2 * a0;
  return out;
}

// ---------- bolts on the parts' own shapes (tetrahedra) ----------
// The same bolts found on the parts' meshes (tetStructural.ts): the head where the library says (or the nodes well
// outside the shank), what it bears on and what its shank goes into from where the parts are glued to it (node by
// node), its thread in a nut or insert it reaches or else the deepest part, and the parts it clamps between (those
// and the parts its axis passes through between its head and its thread, through clearance holes). Its free length is
// made shorter than the grip (TetModel.shrink): that leaves no stress of its own anywhere, so the bolt carries exactly
// what a bolt drawn that much short and pulled into place does, however the mesh crosses it.

/** A part of a study in tetrahedra, as its bolts are found (tetBoltLayout). */
export interface TetBoltPiece {
  info: BoltPart;
  /** its nodes (3 a node), where they start over all the parts' nodes, and its lattice spacing, mm */
  X: Float64Array;
  node0: number;
  h: number;
  /** its surface, world frame (which parts a bolt passes through) */
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Young's modulus, MPa */
  E: number;
}

/** A bolt to tighten in a study in tetrahedra: as Bolt, by the pieces' places, its free length by where along its axis. */
export interface TetBolt {
  piece: number;
  label: string;
  size: string;
  grade?: Grade;
  /** the top of its head, and into the joint (unit length) */
  c: V3;
  axis: V3;
  /** along the axis from c, mm: where its head bears (its shank starts), and where its thread starts to hold */
  seat: number;
  eng: number;
  /** what its thread holds in (a piece), whether that is soft (plastic, wood or an insert in them), and the pieces it clamps (that one among them) */
  into: number;
  soft: boolean;
  clamps: number[];
  /** the pieces its shank is glued to along its free length as drawn (a hole as wide as it): they touch it as contacts instead */
  rub: number[];
  /** the pieces its head bears on (not a washer glued to it): it presses on them as a contact */
  under: number[];
  /** its head's width, mm */
  headD: number;
  target: number;
  why: string;
  /** tensile stress area, mm², and proof load, N */
  area: number;
  proof: number;
  /** how much shorter its free length is made, mm (tuned till it carries target) */
  delta: number;
}

export interface TetBoltLayout {
  bolts: TetBolt[];
  warnings: string[];
  /** why the tetrahedra cannot tighten them as drawn (the voxels clear a hole round a shank drawn inside a part), or null */
  cannot: string | null;
}

/** The length the line o + t·a runs inside the closed surface P, I between t = lo and hi (its crossings in turn). */
function insideLength(P: ArrayLike<number>, I: ArrayLike<number>, o: V3, a: V3, lo: number, hi: number): number {
  const ts: number[] = [];
  for (let k = 0; k < I.length; k += 3) {
    const i0 = 3 * I[k],
      i1 = 3 * I[k + 1],
      i2 = 3 * I[k + 2];
    const e1: V3 = [P[i1] - P[i0], P[i1 + 1] - P[i0 + 1], P[i1 + 2] - P[i0 + 2]];
    const e2: V3 = [P[i2] - P[i0], P[i2 + 1] - P[i0 + 1], P[i2 + 2] - P[i0 + 2]];
    const q: V3 = [a[1] * e2[2] - a[2] * e2[1], a[2] * e2[0] - a[0] * e2[2], a[0] * e2[1] - a[1] * e2[0]];
    const det = dot(e1, q);
    if (Math.abs(det) < 1e-14) continue;
    const s: V3 = [o[0] - P[i0], o[1] - P[i0 + 1], o[2] - P[i0 + 2]];
    const u = dot(s, q) / det;
    if (u < 0 || u > 1) continue;
    const r: V3 = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = dot(a, r) / det;
    if (v < 0 || u + v > 1) continue;
    ts.push(dot(e2, r) / det);
  }
  ts.sort((x, y) => x - y);
  let len = 0;
  for (let k = 0; k + 1 < ts.length; k += 2) len += Math.max(0, Math.min(hi, ts[k + 1]) - Math.max(lo, ts[k]));
  return len;
}

/**
 * Finds each bolt to tighten among the pieces (each a part, or an instance of one: "#2"), from where the joined model
 * glues them (ties: each tied node over all the pieces' nodes, the piece it is glued to, and whether it is inside it).
 */
export function tetBoltLayout(pieces: TetBoltPiece[], ties: { node: Int32Array; part: Int32Array; inside: Uint8Array }, wants: BoltWant[]): TetBoltLayout {
  const warnings: string[] = [];
  const bolts: TetBolt[] = [];
  const byName = new Map<string, BoltWant>();
  for (const w of wants) byName.set(w.part, w);
  const pieceAt = (n: number) => {
    let lo = 0,
      hi = pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pieces[mid].node0 <= n) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const pos = (n: number): V3 => {
    const p = pieces[pieceAt(n)];
    const i = 3 * (n - p.node0);
    return [p.X[i], p.X[i + 1], p.X[i + 2]];
  };
  // each piece's ties, both ways: the node, the piece on the other side, and whether one is drawn inside the other
  const tiesOf: { n: number; other: number; inside: boolean }[][] = pieces.map(() => []);
  for (let i = 0; i < ties.node.length; i++) {
    const n = ties.node[i],
      q = ties.part[i],
      p = pieceAt(n);
    if (p === q) continue;
    tiesOf[p].push({ n, other: q, inside: !!ties.inside[i] });
    tiesOf[q].push({ n, other: p, inside: !!ties.inside[i] });
  }
  const seen = new Map<string, number>();
  let cannot: string | null = null;
  pieces.forEach((pc, pi) => {
    const pt = pc.info;
    const want = byName.get(pt.name);
    if (!want || cannot) return;
    const k = (seen.get(pt.name) ?? 0) + 1;
    seen.set(pt.name, k);
    const label = k > 1 ? `${pt.name} #${k}` : pt.name;
    const b = pt.bolt;
    if (!b) {
      warnings.push(`preload: ${label} is not a screw or bolt, so there is nothing to tighten.`);
      return;
    }
    const th = parseThreadName(b.size);
    if (!th) {
      warnings.push(`preload: ${label} is a ${b.size} thread, which Kerf has no sizes for, so it is left as it is.`);
      return;
    }
    const d = th.d;
    const ol = Math.hypot(...b.outward) || 1;
    const axis: V3 = [-b.outward[0] / ol, -b.outward[1] / ol, -b.outward[2] / ol];
    const along = (p: V3) => dot(sub(p, b.headTop), axis);
    const across = (p: V3) => {
      const v = sub(p, b.headTop);
      const t = dot(v, axis);
      return Math.hypot(v[0] - t * axis[0], v[1] - t * axis[1], v[2] - t * axis[2]);
    };
    // the head: from its top to where the shank starts (the library says how tall it is), or else down to the last of
    // it well outside the shank (half way to the head's rim)
    const headD = Math.max(b.headD, 1.3 * d);
    let seat = b.headH ?? -Infinity;
    if (b.headH === undefined) {
      const rHead = (d / 2 + headD / 2) / 2;
      for (let i = 0; i < pc.X.length; i += 3) {
        const p: V3 = [pc.X[i], pc.X[i + 1], pc.X[i + 2]];
        if (across(p) > rHead) seat = Math.max(seat, along(p));
      }
    }
    if (!(seat > 0)) {
      warnings.push(`preload: ${label} has no head to tighten against (a set screw, or too few elements across it), so it is left as it is.`);
      return;
    }
    // what its head bears on (drawn glued to it there: it presses on those as a contact, but a washer stays glued), and
    // what its shank is glued to, from how near the head to how deep
    const near = 0.25 * pc.h;
    const under = new Set<number>();
    const first = new Map<number, number>();
    const last = new Map<number, number>();
    for (const tie of tiesOf[pi]) {
      const t = along(pos(tie.n));
      if (t <= seat + near) {
        under.add(tie.other);
        continue;
      }
      first.set(tie.other, Math.min(first.get(tie.other) ?? Infinity, t));
      last.set(tie.other, Math.max(last.get(tie.other) ?? -Infinity, t));
    }
    if (!under.size) {
      warnings.push(`preload: ${label}'s head does not bear on any analysed part, so there is nothing for it to clamp; it is left as it is.`);
      return;
    }
    if (!last.size) {
      warnings.push(`preload: ${label}'s shank goes into no analysed part, so it holds nothing to tighten against; it is left as it is.`);
      return;
    }
    // its thread holds in a nut or insert it reaches, or else in the deepest part it goes into
    let engaged = [...last.keys()].filter((o) => pieces[o].info.threads);
    if (!engaged.length) {
      let best = -1,
        bt = -Infinity;
      for (const [o, t] of last)
        if (!pieces[o].info.joining && t > bt) {
          bt = t;
          best = o;
        }
      if (best < 0) for (const [o, t] of last) if (t > bt) [bt, best] = [t, o];
      engaged = [best];
    }
    const eng = Math.min(...engaged.map((o) => first.get(o)!));
    const free = eng - seat;
    const into = engaged[0];
    if (!(free > 0.1 * d)) {
      warnings.push(`preload: ${label} has no free length between its head and where it holds in ${pieces[into].info.name}, so it is left as it is.`);
      return;
    }
    // what its shank is glued to along its free length (a hole drawn as wide as it): those touch it as contacts, free
    // to part from it; one it is drawn inside (no hole round it) only the voxels can clear a hole in
    const rub = new Set<number>();
    for (const tie of tiesOf[pi]) {
      if (engaged.includes(tie.other)) continue;
      const t = along(pos(tie.n));
      if (t <= seat + near || t >= eng) continue;
      if (tie.inside) {
        cannot = `${label}'s shank is drawn inside ${pieces[tie.other].info.name}, with no hole round it`;
        return;
      }
      rub.add(tie.other);
    }
    // it clamps what its head bears on, what its thread holds in, and every part in between: those its shank touches
    // and those its axis passes through (clearance holes), looked for along four lines round it under the head's rim
    const clamps = new Set<number>(engaged);
    for (const o of under) if (!pieces[o].info.joining) clamps.add(o);
    for (const o of rub) if (!pieces[o].info.joining) clamps.add(o);
    const rp = 0.55 * (d / 2 + headD / 2);
    const e1 = norm3(Math.abs(axis[0]) < 0.9 ? cross3(axis, [1, 0, 0]) : cross3(axis, [0, 1, 0]));
    const e2 = cross3(axis, e1);
    const lines: V3[] = [0.1, 1.67, 3.24, 4.81].map((w) => {
      const [cw, sw] = [Math.cos(w), Math.sin(w)];
      return [0, 1, 2].map((i) => b.headTop[i] + rp * (cw * e1[i] + sw * e2[i])) as V3;
    });
    pieces.forEach((q, o) => {
      if (o === pi || clamps.has(o) || q.info.joining) return;
      let len = 0;
      for (const l of lines) len += insideLength(q.positions, q.indices, l, axis, seat, eng);
      if (len > 0.25 * lines.length * free) clamps.add(o);
    });
    const soft = pieces[into].info.threads === "insert" || (!pieces[into].info.threads && !pieces[into].info.metal);
    const grade = gradeFrom(b.grade);
    const area = stressAreaOf(d, th.pitch);
    const proof = area * GRADES[grade ?? "8.8"].proof;
    const { target, why } = tighten(want, d, th.pitch, b.headD, grade, proof, soft);
    if (!(target > 0)) {
      warnings.push(`preload: ${label} is tightened to nothing, so it is left as it is.`);
      return;
    }
    bolts.push({
      piece: pi,
      label,
      size: th.name,
      ...(grade ? { grade } : {}),
      c: [...b.headTop],
      axis,
      seat,
      eng,
      into,
      soft,
      clamps: [...clamps],
      rub: [...rub],
      under: [...under].filter((o) => !pieces[o].info.joining),
      headD,
      target,
      why: grade ? why : `${why}, taken as steel 8.8`,
      area,
      proof,
      // a first guess: the joint as stiff as the shank between its head and its thread
      delta: (2 * target * free) / (pc.E * (Math.PI / 4) * d * d),
    });
  });
  return { bolts, warnings, cannot };
}

const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
