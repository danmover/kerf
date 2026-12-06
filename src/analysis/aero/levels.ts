// Finer levels of cells near the walls. The tunnel's box has one cell size, but a boundary layer a cell or two thick
// needs cells several times finer, and only next to the walls. A finer level halves the cell size where it refines,
// in blocks of 4×4×4 of its cells (2×2×2 of the level above's), and takes two steps of half the time for each step of
// the level above: the lattice speed stays the same, so its viscosity in its own lattice units doubles. The levels
// hand the flow over by its moments (density, velocity and strain rate):
//
// - the level above's cells along the inside edge of the refined region are stepped as usual; their eight children
//   on the finer level are ghosts, rebuilt before each fine step from the moments of the 27 cells round them
//   (quadratic in space, linear in time between the two coarse steps), the strain rate halved for the finer clock;
// - the next layer in is stepped on both levels, and the layer inside that is overwritten after the two fine steps
//   from the moments of the 64 children round each of its cells (cubic weights, strain doubled back); cells deeper
//   in are covered: nothing reads them, so they are not stepped.
//
// Straight-line blending would smooth the flow every time it passes between the levels: a shear wave across a level
// decays as if the viscosity there were some 15 % higher, and more so the lower the viscosity, so the weights both
// ways are exact for quadratic (and cubic) variation.
//
// Populations come back from moments through the same regularised form the collision uses (the equilibrium plus the
// non-equilibrium part the stress carries, with the relaxation time of the level they go to), so what is handed over
// is what that level would hold there itself. A refined region keeps clear of walls by a few cells, so its edges
// only see free flow; the road under a car is the one wall that may run through them.
//
// Coordinates: a cell (i, j, k) of level ℓ has its centre at 2^-ℓ (i, j, k) − (1 − 2^-ℓ)/2 in the box's lattice
// coordinates, so the children of the level above's cell (i, j, k) are (2i + a, 2j + b, 2k + c), a, b, c ∈ {0, 1}.

import type { Records, PartMotion, StartField, LbmCase } from "./case";
import type { Body, CellSpace, V3 } from "./geometry";
import { buildCells } from "./geometry";
import { COVERED, FLUID, GHOST, INDEX_SHIFT, MOMENTS, Q, CX, CY, CZ, SGS_FLOOR, SGS_STRAIN, SOLID, TYPE_MASK, W } from "./lattice";

/** cells per side of a finer level's block */
export const BLOCK = 4;
const B3 = BLOCK * BLOCK * BLOCK;

/** Which blocks a finer level refines, and where each is stored. */
export interface LevelBlocks {
  /** 1 for the first finer level, 2 for the one inside it, … */
  level: number;
  /** the level's whole extent in its cells (2^level times the box's) */
  dims: V3;
  /** and in blocks */
  nb: V3;
  /** block x + nb₀ (y + nb₁ z) → its slot, −1 where not refined */
  table: Int32Array;
  /** each slot's block, xyz */
  blocks: Int32Array;
  /** each slot's 27 neighbouring slots (−1: not refined), at (dx + 1) + 3 (dy + 1) + 9 (dz + 1) */
  nbr: Int32Array;
}

/**
 * A finer level as the solvers take it. Cell n of slot s is s·64 + x + 4y + 16z for its place (x, y, z) in the block.
 * Everything is in this level's lattice units.
 */
export interface SparseLevel extends LevelBlocks {
  flags: Uint32Array;
  rec: Records;
  parts: PartMotion[];
  u: V3;
  tau0: number;
  cs: number;
  wallModel: boolean;
  /** the coarser run's flow to start from, as the box takes it (in the box's lattice coordinates) */
  start?: StartField;
  /** ghost cells rebuilt before each step from the level above */
  ghosts: Int32Array;
  /**
   * each ghost's 27 corners on the level above as records (−1: none): corner (dx, dy, dz) round its parent at
   * (dx + 1) + 3 (dy + 1) + 9 (dz + 1)
   */
  corners: Int32Array;
  /** and their weights */
  cornerW: Float32Array;
  /** cells of the level above overwritten from this one after its steps */
  fill: Int32Array;
  /** each one's 64 children here as records (−1: none): (2x − 1 + a, 2y − 1 + b, 2z − 1 + c) at a + 4b + 16c */
  children: Int32Array;
  /** and their weights */
  childW: Float32Array;
  /** cells of the level above deeper in than the filled layer: nothing reads them, but pictures of the flow do */
  deep: Int32Array;
  /** each one's 8 children here (−1: none) */
  deepKids: Int32Array;
}

/** A level's cells, however stored: the box (level 0) or a finer level. */
export interface LevelCells {
  flags: Uint32Array;
  rec: Records;
  /** storage index of cell (x, y, z), −1 where none */
  at(x: number, y: number, z: number): number;
}

export const levelScale = (level: number) => 2 ** level;

/** A point in the box's lattice coordinates on level ℓ's lattice. */
export function toLevel(level: number, p: V3): V3 {
  const s = levelScale(level);
  const o = (s - 1) / 2;
  return [s * p[0] + o, s * p[1] + o, s * p[2] + o];
}

/** The blocks of a finer level over a box of nx × ny × nz cells, from a list of blocks (xyz each). */
export function levelBlocks(level: number, box: V3, list: ArrayLike<number>): LevelBlocks {
  const s = levelScale(level);
  const dims: V3 = [box[0] * s, box[1] * s, box[2] * s];
  const nb: V3 = [Math.ceil(dims[0] / BLOCK), Math.ceil(dims[1] / BLOCK), Math.ceil(dims[2] / BLOCK)];
  const table = new Int32Array(nb[0] * nb[1] * nb[2]).fill(-1);
  const blocks: number[] = [];
  for (let k = 0; k + 2 < list.length; k += 3) {
    const [x, y, z] = [list[k], list[k + 1], list[k + 2]];
    if (x < 0 || y < 0 || z < 0 || x >= nb[0] || y >= nb[1] || z >= nb[2]) continue;
    const t = x + nb[0] * (y + nb[1] * z);
    if (table[t] >= 0) continue;
    table[t] = blocks.length / 3;
    blocks.push(x, y, z);
  }
  const S = blocks.length / 3;
  const nbr = new Int32Array(27 * S).fill(-1);
  for (let sl = 0; sl < S; sl++)
    for (let dz = -1; dz <= 1; dz++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const x = blocks[3 * sl] + dx,
            y = blocks[3 * sl + 1] + dy,
            z = blocks[3 * sl + 2] + dz;
          if (x < 0 || y < 0 || z < 0 || x >= nb[0] || y >= nb[1] || z >= nb[2]) continue;
          nbr[27 * sl + dx + 1 + 3 * (dy + 1) + 9 * (dz + 1)] = table[x + nb[0] * (y + nb[1] * z)];
        }
  return { level, dims, nb, table, blocks: Int32Array.from(blocks), nbr };
}

/** Storage index of a finer level's cell (x, y, z), −1 where it does not refine. */
export function blockCell(L: LevelBlocks, x: number, y: number, z: number): number {
  if (x < 0 || y < 0 || z < 0) return -1;
  const bx = x >> 2,
    by = y >> 2,
    bz = z >> 2;
  if (bx >= L.nb[0] || by >= L.nb[1] || bz >= L.nb[2]) return -1;
  const s = L.table[bx + L.nb[0] * (by + L.nb[1] * bz)];
  return s < 0 ? -1 : s * B3 + (x & 3) + 4 * (y & 3) + 16 * (z & 3);
}

/** A cell's neighbour (dx, dy, dz each −1, 0 or 1) through the blocks round it: storage index, −1 if not refined. */
export function neighbour(L: LevelBlocks, n: number, dx: number, dy: number, dz: number): number {
  const s = n >> 6;
  const x = (n & 3) + dx,
    y = ((n >> 2) & 3) + dy,
    z = ((n >> 4) & 3) + dz;
  if (((x | y | z) & ~3) === 0) return s * B3 + x + 4 * y + 16 * z;
  const t = L.nbr[27 * s + (x < 0 ? 0 : x > 3 ? 2 : 1) + 3 * (y < 0 ? 0 : y > 3 ? 2 : 1) + 9 * (z < 0 ? 0 : z > 3 ? 2 : 1)];
  return t < 0 ? -1 : t * B3 + (x & 3) + 4 * (y & 3) + 16 * (z & 3);
}

/** A stored cell's coordinates on its level. */
export function blockXyz(L: LevelBlocks, n: number, out: Int32Array | number[]) {
  const s = n >> 6;
  out[0] = BLOCK * L.blocks[3 * s] + (n & 3);
  out[1] = BLOCK * L.blocks[3 * s + 1] + ((n >> 2) & 3);
  out[2] = BLOCK * L.blocks[3 * s + 2] + ((n >> 4) & 3);
}

/** A finer level's blocks as a grid of stored cells, for the voxeliser. */
export function blockSpace(L: LevelBlocks): CellSpace {
  const cols = new Uint8Array(L.nb[0] * L.nb[1]);
  for (let s = 0; s < L.blocks.length / 3; s++) cols[L.blocks[3 * s] + L.nb[0] * L.blocks[3 * s + 1]] = 1;
  return {
    N: (L.blocks.length / 3) * B3,
    nx: L.dims[0],
    ny: L.dims[1],
    nz: L.dims[2],
    at: (x, y, z) => blockCell(L, x, y, z),
    xyz: (n, out) => blockXyz(L, n, out),
    column: (x, y) => x >= 0 && y >= 0 && x < L.dims[0] && y < L.dims[1] && cols[(x >> 2) + L.nb[0] * (y >> 2)] === 1,
  };
}

/** The box as level cells. */
export function boxCells(c: LbmCase): LevelCells {
  const { nx, ny, nz } = c;
  return {
    flags: c.flags,
    rec: c.rec,
    at: (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz ? -1 : x + nx * (y + ny * z)),
  };
}

export function sparseCells(L: SparseLevel): LevelCells {
  return { flags: L.flags, rec: L.rec, at: (x, y, z) => blockCell(L, x, y, z) };
}

/**
 * Voxelise the bodies (and road) on a finer level's blocks, with the box's settings carried to its lattice: bodies,
 * road height and part motions are given in the box's lattice coordinates and units. The level is not yet joined
 * to the one above (refine does that).
 */
export function buildSparse(L: LevelBlocks, base: LbmCase, bodies: Body[], ground: { z: number; part: number } | undefined, nParts: number): SparseLevel {
  const s = levelScale(L.level);
  const lbodies = bodies.map((b) => {
    const P = new Float64Array(b.positions.length);
    for (let k = 0; k < P.length; k += 3) {
      const q = toLevel(L.level, [b.positions[k], b.positions[k + 1], b.positions[k + 2]]);
      P[k] = q[0];
      P[k + 1] = q[1];
      P[k + 2] = q[2];
    }
    return { positions: P, indices: b.indices, part: b.part };
  });
  const g = buildCells(blockSpace(L), { bodies: lbodies, ground: ground && { z: s * ground.z + (s - 1) / 2, part: ground.part } }, nParts);
  const parts = base.parts.map((m) => ({ c: toLevel(L.level, m.c), w: [m.w[0] / s, m.w[1] / s, m.w[2] / s] as V3, v: [...m.v] as V3 }));
  const nu0 = (base.tau0 - 0.5) / 3;
  return {
    ...L,
    flags: g.flags,
    rec: g.rec,
    parts,
    u: [...base.u],
    tau0: s === 1 ? base.tau0 : 0.5 + 3 * nu0 * s,
    cs: base.cs,
    wallModel: base.wallModel,
    start: base.start,
    ghosts: new Int32Array(0),
    corners: new Int32Array(0),
    cornerW: new Float32Array(0),
    fill: new Int32Array(0),
    children: new Int32Array(0),
    childW: new Float32Array(0),
    deep: new Int32Array(0),
    deepKids: new Int32Array(0),
  };
}

/** Give these cells records that write their moments (cells with no record get one past every part's). */
function momentRecords(cells: LevelCells, list: Iterable<number>, nParts: number) {
  const rec = cells.rec;
  const extra: number[] = [];
  const old = rec.count;
  const mom = new Uint8Array(old);
  if (rec.mom) mom.set(rec.mom);
  for (const n of list) {
    const r = (cells.flags[n] >>> INDEX_SHIFT) - 1;
    if (r >= 0) mom[r] = 1;
    else extra.push(n);
  }
  const R = old + extra.length;
  const grow = <T extends Float32Array | Uint32Array | Uint8Array>(a: T, per: number, make: (n: number) => T): T => {
    const b = make(R * per);
    b.set(a);
    return b;
  };
  const out: Records = {
    count: R,
    cell: grow(rec.cell, 1, (n) => new Uint32Array(n)),
    part: grow(rec.part, 1, (n) => new Uint32Array(n)),
    q: grow(rec.q, 18, (n) => new Float32Array(n)),
    nrm: grow(rec.nrm, 3, (n) => new Float32Array(n)),
    dist: grow(rec.dist, 1, (n) => new Float32Array(n)),
    phi: grow(rec.phi, 1, (n) => new Float32Array(n)),
    laminar: rec.laminar ? grow(rec.laminar, 1, (n) => new Uint8Array(n)) : undefined,
    mom: grow(mom, 1, (n) => new Uint8Array(n)),
    partStart: rec.partStart,
  };
  for (const [k, n] of extra.entries()) {
    const r = old + k;
    out.cell[r] = n;
    out.part[r] = nParts;
    out.mom![r] = 1;
    cells.flags[n] = (cells.flags[n] & TYPE_MASK) | ((r + 1) << INDEX_SHIFT);
  }
  Object.assign(rec, out);
}

/** weights along one axis of a ghost's three corners (−1, 0, +1 from its parent) for its side (0: −, 1: +) and order */
function cornerAxis(side: number, order: number): [number, number, number] {
  if (order === 2) return side ? [-3 / 32, 30 / 32, 5 / 32] : [5 / 32, 30 / 32, -3 / 32];
  if (order === 1) return side ? [0, 0.75, 0.25] : [0.25, 0.75, 0];
  return [0, 1, 0];
}

/** weights along one axis of a filled cell's four children (2x − 1 … 2x + 2) for its order */
const childAxis = (order: number): [number, number, number, number] => (order === 2 ? [-1 / 16, 9 / 16, 9 / 16, -1 / 16] : [0, 0.5, 0.5, 0]);

/**
 * Separable weights over a 3 × 3 × 3 or 4 × 4 × 4 stencil, each axis at the highest order whose cells are all usable;
 * where even the lowest leaves an unusable cell (a wall right there), the usable cells of the lowest order's stencil
 * share the weight equally. Returns the weights at x + n y + n² z, or null if no cell is usable.
 */
function stencil(n: number, axis: (a: number, order: number) => number[], usable: (x: number, y: number, z: number) => boolean): Float64Array | null {
  const order = [2, 2, 2];
  const w = new Float64Array(n * n * n);
  const fill = () => {
    const [wx, wy, wz] = [axis(0, order[0]), axis(1, order[1]), axis(2, order[2])];
    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) w[x + n * (y + n * z)] = wx[x] * wy[y] * wz[z];
  };
  const centre = n === 3 ? [1] : [1, 2];
  for (let changed = true; changed; ) {
    changed = false;
    fill();
    for (let a = 0; a < 3; a++) {
      if (order[a] === 0 || (n === 4 && order[a] === 1)) continue;
      let bad = false;
      for (let z = 0; z < n && !bad; z++)
        for (let y = 0; y < n && !bad; y++)
          for (let x = 0; x < n && !bad; x++) {
            const off = [x, y, z][a];
            if (w[x + n * (y + n * z)] !== 0 && !centre.includes(off) && !usable(x, y, z)) bad = true;
          }
      if (bad) {
        order[a]--;
        changed = true;
      }
    }
  }
  fill();
  let ok = true;
  for (let k = 0; k < w.length; k++) if (w[k] !== 0 && !usable(k % n, Math.floor(k / n) % n, Math.floor(k / (n * n)))) ok = false;
  if (ok) return w;
  let cnt = 0;
  for (let k = 0; k < w.length; k++) {
    const u = w[k] !== 0 && usable(k % n, Math.floor(k / n) % n, Math.floor(k / (n * n)));
    w[k] = u ? 1 : 0;
    if (u) cnt++;
  }
  if (!cnt) return null;
  for (let k = 0; k < w.length; k++) w[k] /= cnt;
  return w;
}

/**
 * Join a finer level to the level above: mark the level above's covered cells and this level's ghosts, give the
 * cells each side reads records that write their moments, and list the ghosts' corners and the cells overwritten
 * from below with their weights. Throws if the finer level's edge is not inside cells the level above steps.
 */
export function refine(parent: LevelCells, child: SparseLevel, nParts: number) {
  const S = child.blocks.length / 3;
  // the refined region on the level above, and each of its cells' layer counted in from its edge (99: deeper)
  const region = new Map<number, number>();
  const pxyz = new Map<number, [number, number, number]>();
  for (let s = 0; s < S; s++)
    for (let c = 0; c < 8; c++) {
      const x = 2 * child.blocks[3 * s] + (c & 1),
        y = 2 * child.blocks[3 * s + 1] + ((c >> 1) & 1),
        z = 2 * child.blocks[3 * s + 2] + (c >> 2);
      const n = parent.at(x, y, z);
      if (n < 0) throw new Error("a finer level reaches past the level above");
      region.set(n, 99);
      pxyz.set(n, [x, y, z]);
    }
  for (let layer = 0; layer < 3; layer++)
    for (const [n, l] of region) {
      if (l !== 99) continue;
      const [x, y, z] = pxyz.get(n)!;
      let edge = false;
      for (let dz = -1; dz <= 1 && !edge; dz++)
        for (let dy = -1; dy <= 1 && !edge; dy++)
          for (let dx = -1; dx <= 1 && !edge; dx++) {
            const m = parent.at(x + dx, y + dy, z + dz);
            const lm = m < 0 ? undefined : region.get(m);
            if (lm === undefined || lm < layer) edge = true;
          }
      if (edge) region.set(n, layer);
    }
  const pf = parent.flags;
  const typeOf = (n: number) => pf[n] & TYPE_MASK;
  // the edge and the layer in are stepped (they must be cells the level above steps); deeper cells are not
  for (const [n, l] of region) {
    const t = typeOf(n);
    if (l >= 2) {
      if (t !== SOLID) pf[n] = (pf[n] & ~TYPE_MASK) | COVERED;
    } else if (t !== FLUID && t !== SOLID) throw new Error("a finer level's edge is not inside cells the level above steps");
  }
  // ghosts: the children of the edge cells
  const cf = child.flags;
  const cxyz = new Int32Array(3);
  for (let s = 0; s < S; s++)
    for (let c = 0; c < B3; c++) {
      const n = s * B3 + c;
      blockXyz(child, n, cxyz);
      const p = parent.at(cxyz[0] >> 1, cxyz[1] >> 1, cxyz[2] >> 1);
      if (region.get(p) === 0 && (cf[n] & TYPE_MASK) !== SOLID) cf[n] = (cf[n] & ~TYPE_MASK) | GHOST;
    }
  // the ghosts a stepped cell reads, and their corners on the level above (cells it steps; walls are left out)
  const ghosts: number[] = [];
  const cornerCells: number[] = [];
  const cornerW: number[] = [];
  const need = new Set<number>();
  const around = new Int32Array(27);
  for (let n = 0; n < S * B3; n++) {
    if ((cf[n] & TYPE_MASK) !== GHOST) continue;
    let read = false;
    for (let i = 1; i < Q && !read; i++) {
      const m = neighbour(child, n, CX[i], CY[i], CZ[i]);
      if (m >= 0 && (cf[m] & TYPE_MASK) === FLUID) read = true;
    }
    if (!read) continue;
    blockXyz(child, n, cxyz);
    const [px, py, pz] = [cxyz[0] >> 1, cxyz[1] >> 1, cxyz[2] >> 1];
    for (let k = 0; k < 27; k++) {
      const m = parent.at(px + (k % 3) - 1, py + (Math.floor(k / 3) % 3) - 1, pz + Math.floor(k / 9) - 1);
      if (m < 0) throw new Error("a ghost's corner is past the level above");
      const t = typeOf(m);
      if (t !== FLUID && t !== SOLID) throw new Error("a ghost's corner is not a cell the level above steps");
      around[k] = t === FLUID ? m : -1;
    }
    const w = stencil(3, (a, order) => cornerAxis(cxyz[a] & 1, order), (x, y, z) => around[x + 3 * y + 9 * z] >= 0);
    if (!w) continue;
    ghosts.push(n);
    for (let k = 0; k < 27; k++) {
      const m = w[k] !== 0 ? around[k] : -1;
      cornerCells.push(m);
      cornerW.push(m >= 0 ? w[k] : 0);
      if (m >= 0) need.add(m);
    }
  }
  // the cells overwritten from below: the layer two in, from the stepped children round them
  const fill: number[] = [];
  const kids: number[] = [];
  const kidW: number[] = [];
  const kidNeed = new Set<number>();
  const block = new Int32Array(64);
  for (const [n, l] of region) {
    if (l !== 2 || typeOf(n) === SOLID) continue;
    const [x, y, z] = pxyz.get(n)!;
    for (let k = 0; k < 64; k++) {
      const m = blockCell(child, 2 * x - 1 + (k & 3), 2 * y - 1 + ((k >> 2) & 3), 2 * z - 1 + (k >> 4));
      const t = m < 0 ? -1 : cf[m] & TYPE_MASK;
      if (t !== FLUID && t !== SOLID) throw new Error("a filled cell's child is not stepped");
      block[k] = t === FLUID ? m : -1;
    }
    const w = stencil(4, (_a, order) => childAxis(order), (a, b, c) => block[a + 4 * b + 16 * c] >= 0);
    if (!w) continue;
    fill.push(n);
    for (let k = 0; k < 64; k++) {
      const m = w[k] !== 0 ? block[k] : -1;
      kids.push(m);
      kidW.push(m >= 0 ? w[k] : 0);
      if (m >= 0) kidNeed.add(m);
    }
  }
  // the covered cells deeper in, for pictures of the flow
  const deep: number[] = [];
  const deepKids: number[] = [];
  for (const [n, l] of region) {
    if (l !== 99 || typeOf(n) === SOLID) continue;
    const [x, y, z] = pxyz.get(n)!;
    deep.push(n);
    for (let c = 0; c < 8; c++) {
      const m = blockCell(child, 2 * x + (c & 1), 2 * y + ((c >> 1) & 1), 2 * z + (c >> 2));
      deepKids.push(m >= 0 && (cf[m] & TYPE_MASK) === FLUID ? m : -1);
    }
  }
  child.deep = Int32Array.from(deep);
  child.deepKids = Int32Array.from(deepKids);
  momentRecords(parent, need, nParts);
  momentRecords(sparseCells(child), kidNeed, nParts);
  const recOf = (flags: Uint32Array, n: number) => (n < 0 ? -1 : (flags[n] >>> INDEX_SHIFT) - 1);
  child.ghosts = Int32Array.from(ghosts);
  child.corners = Int32Array.from(cornerCells, (m) => recOf(pf, m));
  child.cornerW = Float32Array.from(cornerW);
  child.fill = Int32Array.from(fill);
  child.children = Int32Array.from(kids, (m) => recOf(cf, m));
  child.childW = Float32Array.from(kidW);
}

/**
 * The blocks of a first finer level over the box: every block (2 × 2 × 2 box cells) with a cell within `margin` cells
 * of a body's wall (the cells holding wall records, the road's left out), kept `clear` cells inside the box's far
 * field and before the outlet's sponge. A road along the box's floor may run through them. None when a wall comes so
 * near the box's edges that the level's edge would cross it (the box and the level would both count its force).
 */
export function wallBlocks(c: LbmCase, margin: number, road = -1, clear = 3): number[] {
  const { nx, ny, nz, rec, flags } = c;
  const nb: V3 = [Math.ceil(nx / 2), Math.ceil(ny / 2), Math.ceil(nz / 2)];
  const mark = new Uint8Array(nb[0] * nb[1] * nb[2]);
  const floor = (flags[(nx >> 1) + nx * (ny >> 1)] & TYPE_MASK) === SOLID ? 0 : clear;
  const x1 = Math.min(nx - clear, c.spongeX - clear);
  const reach: number[] = [];
  for (let dz = -margin; dz <= margin; dz++)
    for (let dy = -margin; dy <= margin; dy++)
      for (let dx = -margin; dx <= margin; dx++) if (dx * dx + dy * dy + dz * dz <= margin * margin) reach.push(dx, dy, dz);
  for (let r = 0; r < rec.count; r++) {
    if (!(rec.dist[r] > 0) || rec.part[r] === road) continue;
    const n = rec.cell[r];
    const x = n % nx,
      y = Math.floor(n / nx) % ny,
      z = Math.floor(n / (nx * ny));
    for (let k = 0; k < reach.length; k += 3) {
      const X = x + reach[k],
        Y = y + reach[k + 1],
        Z = z + reach[k + 2];
      if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
      mark[(X >> 1) + nb[0] * ((Y >> 1) + nb[1] * (Z >> 1))] = 1;
    }
  }
  // the whole block clear of the far field and the sponge
  const kept = (bx: number, by: number, bz: number) => !(2 * bx < clear || 2 * bx + 2 > x1 || 2 * by < clear || 2 * by + 2 > ny - clear || 2 * bz < floor || 2 * bz + 2 > nz - clear);
  // every wall two layers inside the level (the cells within two of it all refined)
  for (let r = 0; r < rec.count; r++) {
    if (!(rec.dist[r] > 0) || rec.part[r] === road) continue;
    const n = rec.cell[r];
    const x = n % nx,
      y = Math.floor(n / nx) % ny,
      z = Math.floor(n / (nx * ny));
    for (let dz = -2; dz <= 2; dz++)
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const X = x + dx,
            Y = y + dy,
            Z = z + dz;
          if (Z < 0 && floor === 0) continue;
          if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz || !kept(X >> 1, Y >> 1, Z >> 1)) return [];
        }
  }
  const out: number[] = [];
  for (let bz = 0; bz < nb[2]; bz++)
    for (let by = 0; by < nb[1]; by++)
      for (let bx = 0; bx < nb[0]; bx++) if (mark[bx + nb[0] * (by + nb[1] * bz)] && kept(bx, by, bz)) out.push(bx, by, bz);
  return out;
}

/**
 * Which of a finer level's walls are laminar, from the level above's: each wall record takes its parent cell's, or
 * failing that the first wall record of the same part among the parent's neighbours (turbulent if none).
 */
export function laminarFromParent(parent: LevelCells, child: SparseLevel) {
  const prec = parent.rec;
  const crec = child.rec;
  const out = new Uint8Array(crec.count);
  if (!prec.laminar) {
    crec.laminar = out;
    return;
  }
  const p = new Int32Array(3);
  const recAt = (x: number, y: number, z: number) => {
    const n = parent.at(x, y, z);
    return n < 0 ? -1 : (parent.flags[n] >>> INDEX_SHIFT) - 1;
  };
  for (let r = 0; r < crec.count; r++) {
    if (!(crec.dist[r] > 0)) continue;
    blockXyz(child, crec.cell[r], p);
    const [x, y, z] = [p[0] >> 1, p[1] >> 1, p[2] >> 1];
    let rp = recAt(x, y, z);
    if (!(rp >= 0 && prec.dist[rp] > 0 && prec.part[rp] === crec.part[r])) {
      rp = -1;
      for (let k = 0; k < 27 && rp < 0; k++) {
        const q = recAt(x + (k % 3) - 1, y + (Math.floor(k / 3) % 3) - 1, z + Math.floor(k / 9) - 1);
        if (q >= 0 && prec.dist[q] > 0 && prec.part[q] === crec.part[r]) rp = q;
      }
    }
    out[r] = rp >= 0 ? prec.laminar[rp] : 0;
  }
  crec.laminar = out;
}

// ---- the hand-over between levels, on the CPU (the GPU kernels do the same sums) ----

/**
 * Post-collision populations (stored shifted, f − w) of a cell from its moments: density change, velocity and the
 * strain rate S (xx yy zz xy xz yz) in its own level's lattice units. The relaxation time comes from S through the
 * Smagorinsky model as the collision has it (with its strain-shape sensor: these cells are away from walls).
 */
export function fromMoments(drho: number, ux: number, uy: number, uz: number, S: ArrayLike<number>, t0: number, cs: number, out: Float64Array | Float32Array, o = 0) {
  const rho = 1 + drho;
  const [sxx, syy, szz, sxy, sxz, syz] = [S[0], S[1], S[2], S[3], S[4], S[5]];
  const mag = Math.sqrt(2 * (sxx * sxx + syy * syy + szz * szz + 2 * (sxy * sxy + sxz * sxz + syz * syz)));
  // the sensor of relaxation(), on the stress −(2/3)ρτS: det and q of its deviator change sign and scale with it
  let sgs = cs * cs;
  const tr = (sxx + syy + szz) / 3;
  const dx = sxx - tr,
    dy = syy - tr,
    dz = szz - tr;
  const q = 0.5 * (dx * dx + dy * dy + dz * dz + 2 * (sxy * sxy + sxz * sxz + syz * syz));
  if (q > 1e-30) {
    const det = dx * (dy * dz - syz * syz) - sxy * (sxy * dz - syz * sxz) + sxz * (sxy * syz - dy * sxz);
    sgs *= Math.min(1, Math.max(SGS_FLOOR, -det / (q * Math.sqrt(q)) / SGS_STRAIN));
  }
  const tau = t0 + 3 * sgs * mag;
  // the stress before collision, −(2/3)ρτS, and its regularised populations, scaled by what the collision keeps
  const k = (-2 / 3) * rho * tau * (1 - 1 / tau);
  const pxx = k * sxx,
    pyy = k * syy,
    pzz = k * szz,
    pxy = k * sxy,
    pxz = k * sxz,
    pyz = k * syz;
  const pt = (pxx + pyy + pzz) / 3;
  const a1 = 4.5 / 18,
    a2 = 4.5 / 36;
  const u2 = 1.5 * (ux * ux + uy * uy + uz * uz);
  for (let i = 0; i < Q; i++) {
    const cu = CX[i] * ux + CY[i] * uy + CZ[i] * uz;
    out[o + i] = W[i] * (drho + rho * (3 * cu + 4.5 * cu * cu - u2));
  }
  out[o] += -1.5 * pt;
  out[o + 1] += a1 * (pxx - pt);
  out[o + 2] += a1 * (pxx - pt);
  out[o + 3] += a1 * (pyy - pt);
  out[o + 4] += a1 * (pyy - pt);
  out[o + 5] += a1 * (pzz - pt);
  out[o + 6] += a1 * (pzz - pt);
  out[o + 7] += a2 * (pxx + pyy + 2 * pxy - pt);
  out[o + 8] += a2 * (pxx + pyy + 2 * pxy - pt);
  out[o + 9] += a2 * (pxx + pzz + 2 * pxz - pt);
  out[o + 10] += a2 * (pxx + pzz + 2 * pxz - pt);
  out[o + 11] += a2 * (pyy + pzz + 2 * pyz - pt);
  out[o + 12] += a2 * (pyy + pzz + 2 * pyz - pt);
  out[o + 13] += a2 * (pxx + pyy - 2 * pxy - pt);
  out[o + 14] += a2 * (pxx + pyy - 2 * pxy - pt);
  out[o + 15] += a2 * (pxx + pzz - 2 * pxz - pt);
  out[o + 16] += a2 * (pxx + pzz - 2 * pxz - pt);
  out[o + 17] += a2 * (pyy + pzz - 2 * pyz - pt);
  out[o + 18] += a2 * (pyy + pzz - 2 * pyz - pt);
}

/**
 * Rebuild a finer level's ghosts into its lattice A from the level above's moments M (two time levels: the state
 * after the level above's step t at ((t & 1)·records + record)·MOMENTS), a share a of the way from step t − 1 to t.
 */
export function prolong(L: SparseLevel, A: Float32Array, M: Float32Array, records: number, t: number, a: number, g0 = 0, g1 = L.ghosts.length) {
  const m = new Float64Array(MOMENTS);
  const f = new Float64Array(Q);
  const o0 = ((t - 1) & 1) * records,
    o1 = (t & 1) * records;
  for (let g = g0; g < g1; g++) {
    m.fill(0);
    for (let k = 27 * g; k < 27 * g + 27; k++) {
      const r = L.corners[k];
      if (r < 0) continue;
      const w0 = L.cornerW[k] * (1 - a),
        w1 = L.cornerW[k] * a;
      const b0 = (o0 + r) * MOMENTS,
        b1 = (o1 + r) * MOMENTS;
      for (let j = 0; j < MOMENTS; j++) m[j] += w0 * M[b0 + j] + w1 * M[b1 + j];
    }
    // the strain rate per step of this level's clock, half the coarse one's
    for (let j = 4; j < MOMENTS; j++) m[j] *= 0.5;
    fromMoments(m[0], m[1], m[2], m[3], m.subarray(4), L.tau0, L.cs, f);
    A.set(f, L.ghosts[g] * Q);
  }
}

/**
 * Overwrite the level above's filled cells in its lattice A (the state after its last step) from this level's
 * moments after its step t; t0 and cs are the level above's.
 */
export function restrict(L: SparseLevel, M: Float32Array, t: number, A: Float32Array, t0: number, cs: number, k0 = 0, k1 = L.fill.length) {
  const m = new Float64Array(MOMENTS);
  const f = new Float64Array(Q);
  const o = (t & 1) * L.rec.count;
  for (let k = k0; k < k1; k++) {
    m.fill(0);
    for (let c = 64 * k; c < 64 * k + 64; c++) {
      const r = L.children[c];
      if (r < 0) continue;
      const w = L.childW[c];
      const b = (o + r) * MOMENTS;
      for (let j = 0; j < MOMENTS; j++) m[j] += w * M[b + j];
    }
    // the strain rate per step of the coarse clock, twice the fine one's
    for (let j = 4; j < MOMENTS; j++) m[j] *= 2;
    fromMoments(m[0], m[1], m[2], m[3], m.subarray(4), t0, cs, f);
    A.set(f, L.fill[k] * Q);
  }
}

/**
 * Set the level above's deep covered cells in its lattice A to the equilibrium of their children's mean flow, from
 * this level's lattice: for pictures of the flow only (nothing steps or reads those cells).
 */
export function fillDeep(L: SparseLevel, childA: Float32Array, A: Float32Array, k0 = 0, k1 = L.deep.length) {
  const f = new Float64Array(Q);
  const zero = [0, 0, 0, 0, 0, 0];
  for (let k = k0; k < k1; k++) {
    let cnt = 0,
      sd = 0,
      su = 0,
      sv = 0,
      sw = 0;
    for (let c = 8 * k; c < 8 * k + 8; c++) {
      const m = L.deepKids[c];
      if (m < 0) continue;
      let d = 0,
        jx = 0,
        jy = 0,
        jz = 0;
      for (let i = 0; i < Q; i++) {
        const v = childA[m * Q + i];
        d += v;
        jx += CX[i] * v;
        jy += CY[i] * v;
        jz += CZ[i] * v;
      }
      cnt++;
      sd += d;
      su += jx / (1 + d);
      sv += jy / (1 + d);
      sw += jz / (1 + d);
    }
    if (!cnt) continue;
    fromMoments(sd / cnt, su / cnt, sv / cnt, sw / cnt, zero, 1, 0, f);
    A.set(f, L.deep[k] * Q);
  }
}
