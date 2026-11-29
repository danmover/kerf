// The wiring drawn as one mesh for each of its materials while it is at rest.
//
// Every run of a cable, every plug, header and cable tie is a mesh of its own, so that each can move with its part,
// stretch between parts pulled apart, fade or light up on its own: on the robot dog 314 draws a frame, a third of
// all the view draws. While none of it moves and every cable is drawn alike (nothing picked, lit or filtered, no
// colours by kind), they are drawn from one mesh for each material instead: their geometry copied together in the
// overlay's frame, a few meshes at a time between frames so that no frame waits for it, and shown in their place
// once it is whole. The overlay lets it go, and the pieces draw themselves again, the moment anything moves or takes
// a look of its own (overlay.ts).

import * as THREE from "three";

/** One piece of the wiring and the material it is drawn with at rest (its own, or the one its own was copied from). */
export interface Piece {
  mesh: THREE.Mesh;
  mat: THREE.Material;
}

interface Lot {
  mat: THREE.Material;
  pieces: THREE.Mesh[];
  pos: Float32Array;
  nor: Float32Array;
  col: Float32Array;
  idx: Uint32Array;
  /** pieces copied so far, and where the next one's vertices and indices go */
  done: number;
  v: number;
  i: number;
  box: THREE.Box3;
}

const _m = new THREE.Matrix4();
const _n = new THREE.Matrix3();
const _box = new THREE.Box3();

export class MergedWiring {
  /** the meshes drawn together, once whole, in the frame of the object the pieces are in */
  readonly group = new THREE.Group();
  private lots: Lot[] = [];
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

  /** Start copying these pieces together, each into the mesh of its material at rest (anything copied before is let go). */
  start(pieces: readonly Piece[], root: THREE.Object3D) {
    this.clear();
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
      this.lots.push({ mat, pieces: list, pos: new Float32Array(verts * 3), nor: new Float32Array(verts * 3), col: new Float32Array(verts * 3), idx: new Uint32Array(indices), done: 0, v: 0, i: 0, box: new THREE.Box3() });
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
      g.setIndex(new THREE.BufferAttribute(l.idx, 1));
      g.boundingBox = l.box;
      g.boundingSphere = l.box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, l.mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrixWorldNeedsUpdate = true;
      // picked as before: by the pieces, which are still there (hidden)
      mesh.raycast = () => {};
      mesh.userData.merged = true;
      this.group.add(mesh);
    }
    this.lots = [];
    this.busy = false;
    this.whole = true;
    return true;
  }

  /** One piece into its lot, where it is in the root's frame. */
  private copy(l: Lot, mesh: THREE.Mesh) {
    const g = mesh.geometry;
    const p = g.getAttribute("position");
    if (!p) return;
    const n = g.getAttribute("normal");
    const c = g.getAttribute("color");
    mesh.updateWorldMatrix(true, false);
    _m.multiplyMatrices(this.inv, mesh.matrixWorld);
    _n.getNormalMatrix(_m);
    const e = _m.elements;
    const ne = _n.elements;
    const P = p.array;
    const N = n?.array;
    const C = c?.array;
    const { pos, nor, col } = l;
    const count = p.count;
    let o = l.v * 3;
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
    const index = g.index;
    const v0 = l.v;
    if (index) {
      const I = index.array;
      for (let k = 0; k < index.count; k++) l.idx[l.i + k] = I[k] + v0;
      l.i += index.count;
    } else {
      for (let k = 0; k < count; k++) l.idx[l.i + k] = v0 + k;
      l.i += count;
    }
    l.v += count;
    if (!g.boundingBox) g.computeBoundingBox();
    l.box.union(_box.copy(g.boundingBox!).applyMatrix4(_m));
  }

  /** Let go of what was copied and its meshes (the materials are the overlay's). */
  clear() {
    for (const c of [...this.group.children]) {
      (c as THREE.Mesh).geometry.dispose();
      this.group.remove(c);
    }
    this.lots = [];
    this.busy = false;
    this.whole = false;
  }
}
