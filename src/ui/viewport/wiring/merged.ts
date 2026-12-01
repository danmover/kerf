// The wiring drawn as one mesh for each of its materials while it is at rest.
//
// Every run of a cable, every plug, header and cable tie is a mesh of its own, so that each can move with its part,
// stretch between parts pulled apart, fade or light up on its own: on the robot dog 314 draws a frame, a third of
// all the view draws. While none of it moves and every cable is drawn alike (nothing picked, lit or filtered, no
// colours by kind), they are drawn from one mesh for each material instead: their geometry copied together in the
// overlay's frame, a few meshes at a time between frames so that no frame waits for it, and shown in their place
// once it is whole. The overlay lets it go, and the pieces draw themselves again, the moment anything takes a look of
// its own (overlay.ts). When parts move (one dragged by its handles), only the pieces that move with them are left
// out and draw themselves, the rest stays drawn together; they are copied back in where they are once all is still.

import * as THREE from "three";

/** One piece of the wiring and the material it is drawn with at rest (its own, or the one its own was copied from). */
export interface Piece {
  mesh: THREE.Mesh;
  mat: THREE.Material;
}

/** Where a piece is in the mesh it was copied into: its indices (from i0, n of them) and points (from v0). */
interface Span {
  piece: THREE.Mesh;
  i0: number;
  n: number;
  v0: number;
  count: number;
}

interface Lot {
  mat: THREE.Material;
  pieces: THREE.Mesh[];
  pos: Float32Array;
  nor: Float32Array;
  col: Float32Array;
  idx: Uint32Array;
  spans: Span[];
  /** pieces copied so far, and where the next one's vertices and indices go */
  done: number;
  v: number;
  i: number;
  box: THREE.Box3;
}

/** A mesh made of pieces: every piece's indices, and while some are left out, those of the rest (see leaveOut). */
interface Made {
  mesh: THREE.Mesh;
  full: THREE.BufferAttribute;
  drawn: THREE.BufferAttribute | null;
  spans: Span[];
  box: THREE.Box3;
}

const _m = new THREE.Matrix4();
const _n = new THREE.Matrix3();
const _box = new THREE.Box3();

export class MergedWiring {
  /** the meshes drawn together, once whole, in the frame of the object the pieces are in */
  readonly group = new THREE.Group();
  private lots: Lot[] = [];
  private made: Made[] = [];
  private where = new Map<THREE.Object3D, { made: Made; span: Span }>();
  /** pieces left out (they move), and those still to be copied back in (see takeBack) */
  private out = new Set<THREE.Object3D>();
  private back: THREE.Object3D[] | null = null;
  private root: THREE.Object3D | null = null;
  private inv = new THREE.Matrix4();
  /** being copied together */
  busy = false;
  /** copied, and its meshes made */
  whole = false;

  constructor() {
    this.group.name = "wiring drawn together";
    this.group.matrixAutoUpdate = false;
  }

  /** how many draws the pieces are drawn with once whole */
  get draws(): number {
    return this.group.children.length;
  }

  /** Some pieces are left out, drawn by themselves (see leaveOut). */
  get leftOut(): boolean {
    return this.out.size > 0;
  }

  /** Start copying these pieces together, each into the mesh of its material at rest (anything copied before is let go). */
  start(pieces: readonly Piece[], root: THREE.Object3D) {
    this.clear();
    this.root = root;
    root.updateWorldMatrix(true, false);
    this.inv.copy(root.matrixWorld).invert();
    const byMat = new Map<THREE.Material, THREE.Mesh[]>();
    for (const p of pieces) {
      let l = byMat.get(p.mat);
      if (!l) byMat.set(p.mat, (l = []));
      l.push(p.mesh);
    }
    for (const [mat, list] of byMat) {
      let verts = 0;
      let indices = 0;
      for (const m of list) {
        const n = m.geometry.getAttribute("position")?.count ?? 0;
        verts += n;
        indices += m.geometry.index ? m.geometry.index.count : n;
      }
      if (!verts) continue;
      this.lots.push({ mat, pieces: list, pos: new Float32Array(verts * 3), nor: new Float32Array(verts * 3), col: new Float32Array(verts * 3), idx: new Uint32Array(indices), spans: [], done: 0, v: 0, i: 0, box: new THREE.Box3() });
    }
    this.busy = true;
  }

  /** Copy for at most `ms` milliseconds (a piece at least). True once whole: its meshes are made, in `group`. */
  step(ms: number): boolean {
    if (!this.busy) return this.whole;
    const end = performance.now() + ms;
    let first = true;
    for (const l of this.lots) {
      while (l.done < l.pieces.length) {
        if (!first && performance.now() > end) return false;
        first = false;
        this.copy(l, l.pieces[l.done++]);
      }
    }
    for (const l of this.lots) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(l.pos, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(l.nor, 3));
      g.setAttribute("color", new THREE.BufferAttribute(l.col, 3));
      const full = new THREE.BufferAttribute(l.idx, 1);
      g.setIndex(full);
      g.boundingBox = l.box;
      g.boundingSphere = l.box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, l.mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrixWorldNeedsUpdate = true;
      // picked as before: by the pieces, which are still there (hidden)
      mesh.raycast = () => {};
      mesh.userData.merged = true;
      this.group.add(mesh);
      const made: Made = { mesh, full, drawn: null, spans: l.spans, box: l.box };
      this.made.push(made);
      for (const span of l.spans) this.where.set(span.piece, { made, span });
    }
    this.lots = [];
    this.busy = false;
    this.whole = true;
    return true;
  }

  /**
   * Leave these pieces out of what is drawn together: they move (with a part being dragged) and draw themselves
   * meanwhile, while the rest is drawn as before, a draw for each material (each of the robot dog's 314 pieces drew
   * itself, frame after frame, while any part with a cable on it was dragged). Their triangles are left out of the
   * meshes' indices; their points stay where they were until they are copied back in (takeBack). False when there
   * is nothing whole to leave them out of.
   */
  leaveOut(pieces: Iterable<THREE.Object3D>): boolean {
    if (!this.whole) return false;
    const touched = new Set<Made>();
    for (const p of pieces) {
      const at = this.where.get(p);
      if (!at || this.out.has(p)) continue;
      this.out.add(p);
      touched.add(at.made);
    }
    // (moving again: whatever was being copied back in waits until all is still once more)
    this.back = null;
    for (const m of touched) this.drawWithout(m);
    return true;
  }

  /** The mesh draws every piece's triangles but those left out. */
  private drawWithout(m: Made) {
    const full = m.full.array as Uint32Array;
    m.drawn ??= new THREE.BufferAttribute(new Uint32Array(full.length), 1);
    const to = m.drawn.array as Uint32Array;
    let k = 0;
    for (const s of m.spans) {
      if (this.out.has(s.piece)) continue;
      to.set(full.subarray(s.i0, s.i0 + s.n), k);
      k += s.n;
    }
    const g = m.mesh.geometry;
    if (g.index !== m.drawn) g.setIndex(m.drawn);
    m.drawn.clearUpdateRanges();
    m.drawn.addUpdateRange(0, k);
    m.drawn.needsUpdate = true;
    g.setDrawRange(0, k);
    m.mesh.visible = k > 0;
  }

  /**
   * Copy the pieces left out back in, where they are now, for at most `ms` milliseconds (a piece at least): "done"
   * once every piece is drawn together again, "more" while some are still to be copied, "lost" when one is no longer
   * the piece that was copied (made again with another number of points), and all has to be copied anew.
   */
  takeBack(ms: number): "done" | "more" | "lost" {
    if (!this.whole || !this.out.size) return "done";
    if (!this.back) {
      this.back = [...this.out];
      if (this.root) {
        this.root.updateWorldMatrix(true, false);
        this.inv.copy(this.root.matrixWorld).invert();
      }
    }
    const end = performance.now() + ms;
    let first = true;
    while (this.back.length) {
      if (!first && performance.now() > end) return "more";
      first = false;
      const piece = this.back[this.back.length - 1] as THREE.Mesh;
      const at = this.where.get(piece)!;
      const s = at.span;
      if ((piece.geometry.getAttribute("position")?.count ?? -1) !== s.count) return "lost";
      const g = at.made.mesh.geometry;
      const pos = g.getAttribute("position") as THREE.BufferAttribute;
      const nor = g.getAttribute("normal") as THREE.BufferAttribute;
      const col = g.getAttribute("color") as THREE.BufferAttribute;
      place(piece, this.inv, pos.array as Float32Array, nor.array as Float32Array, col.array as Float32Array, s.v0);
      for (const a of [pos, nor, col]) {
        a.addUpdateRange(s.v0 * 3, s.count * 3);
        a.needsUpdate = true;
      }
      if (!piece.geometry.boundingBox) piece.geometry.computeBoundingBox();
      at.made.box.union(_box.copy(piece.geometry.boundingBox!).applyMatrix4(_m));
      this.back.pop();
    }
    // every piece back where it is: each mesh draws all its triangles again
    const touched = new Set([...this.out].map((p) => this.where.get(p)!.made));
    for (const m of touched) {
      const g = m.mesh.geometry;
      g.setIndex(m.full);
      g.setDrawRange(0, Infinity);
      g.boundingSphere = m.box.getBoundingSphere(g.boundingSphere ?? new THREE.Sphere());
      m.mesh.visible = true;
    }
    this.out.clear();
    this.back = null;
    return "done";
  }

  /** One piece into its lot, where it is in the root's frame. */
  private copy(l: Lot, mesh: THREE.Mesh) {
    const g = mesh.geometry;
    const p = g.getAttribute("position");
    if (!p) return;
    const count = p.count;
    place(mesh, this.inv, l.pos, l.nor, l.col, l.v);
    const index = g.index;
    const v0 = l.v;
    const i0 = l.i;
    if (index) {
      const I = index.array;
      for (let k = 0; k < index.count; k++) l.idx[l.i + k] = I[k] + v0;
      l.i += index.count;
    } else {
      for (let k = 0; k < count; k++) l.idx[l.i + k] = v0 + k;
      l.i += count;
    }
    l.v += count;
    l.spans.push({ piece: mesh, i0, n: l.i - i0, v0, count });
    if (!g.boundingBox) g.computeBoundingBox();
    l.box.union(_box.copy(g.boundingBox!).applyMatrix4(_m));
  }

  /** Let go of what was copied and its meshes (the materials are the overlay's). */
  clear() {
    for (const m of this.made) {
      // (the index not in use goes with the geometry too, as an attribute of it)
      const other = m.mesh.geometry.index === m.full ? m.drawn : m.full;
      if (other) m.mesh.geometry.setAttribute("spareIndex", other);
    }
    for (const c of [...this.group.children]) {
      (c as THREE.Mesh).geometry.dispose();
      this.group.remove(c);
    }
    this.lots = [];
    this.made = [];
    this.where.clear();
    this.out.clear();
    this.back = null;
    this.busy = false;
    this.whole = false;
  }
}

/**
 * A piece's points, normals and colours where it is now in the frame `inv` takes the world to, written from point
 * `v0` on (leaves the piece's placement in the frame in _m).
 */
function place(mesh: THREE.Mesh, inv: THREE.Matrix4, pos: Float32Array, nor: Float32Array, col: Float32Array, v0: number) {
  const g = mesh.geometry;
  const p = g.getAttribute("position");
  const n = g.getAttribute("normal");
  const c = g.getAttribute("color");
  mesh.updateWorldMatrix(true, false);
  _m.multiplyMatrices(inv, mesh.matrixWorld);
  _n.getNormalMatrix(_m);
  const e = _m.elements;
  const ne = _n.elements;
  const P = p.array;
  const N = n?.array;
  const C = c?.array;
  const count = p.count;
  let o = v0 * 3;
  for (let k = 0; k < count; k++, o += 3) {
    const s = k * 3;
    const x = P[s];
    const y = P[s + 1];
    const z = P[s + 2];
    pos[o] = e[0] * x + e[4] * y + e[8] * z + e[12];
    pos[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    pos[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    if (N) {
      const a = N[s];
      const b = N[s + 1];
      const d = N[s + 2];
      nor[o] = ne[0] * a + ne[3] * b + ne[6] * d;
      nor[o + 1] = ne[1] * a + ne[4] * b + ne[7] * d;
      nor[o + 2] = ne[2] * a + ne[5] * b + ne[8] * d;
    }
    if (C) {
      col[o] = C[s];
      col[o + 1] = C[s + 1];
      col[o + 2] = C[s + 2];
    } else col.fill(1, o, o + 3);
  }
}
