// Copies of a part drawn together.
//
// A design is full of the same part many times over: the robot dog's 560 parts are 137 different ones, and 479 of
// them are copies. Drawn one by one, each part is a draw for its solid, one for its outline and one for its rounded
// edges, and again for the floor's mirror image, each with a material of its own whose uniforms three.js works out
// and sends again at every draw. On a large design a turned frame was then mostly three.js setting up draws (about
// 2,500 of them on the dog, 46 ms a frame on dan's PC against the plan's 8.3).
//
// Copies at rest (solid, no effect playing on them, neither selected nor hovered, drawn the same way: one mesh, one
// look, made the same way) are drawn here as one instanced draw for their solids, one for their outlines and one for
// their rounded edges, with one material. Anything else is drawn on its own as before. The scene (scene.ts) decides
// which parts go together and hides their own draws only while it draws the scene (before each draw, shown again
// after it): they are still there to be picked, measured and traced. Once the lots have been still a moment, all
// their outlines are drawn together in one draw as well (MergedOutlines).
//
// Every part's solid is an instanced mesh, of one when it is drawn on its own: the card then builds the parts' large
// shader once, for instanced drawing. A plain mesh among instanced ones would need a second build of it, which on
// Direct3D takes seconds (see partShader.ts).

import * as THREE from "three";
import { LOOK_ROWS, LOOK_TEXELS, writeLook, type PartUniforms } from "./partShader";

/** What a part draws of itself: where it is (its group's matrix, in the frame of the batches' parent), its solid, its rounded edges and its outline. */
export interface Copy {
  readonly group: THREE.Object3D;
  readonly mesh: THREE.Mesh;
  readonly bevel: THREE.Mesh | null;
  readonly edges: THREE.LineSegments;
}

const _m = new THREE.Matrix4();
const _sphere = new THREE.Sphere();

/** The sphere round `count` copies of `geometry` placed by `matrices`. */
function copiesSphere(geometry: THREE.BufferGeometry, matrices: THREE.InstancedBufferAttribute, count: number, into: THREE.Sphere): THREE.Sphere {
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  into.makeEmpty();
  const a = matrices.array as Float32Array;
  for (let i = 0; i < count; i++) {
    _m.fromArray(a, i * 16);
    _sphere.copy(geometry.boundingSphere!).applyMatrix4(_m);
    into.union(_sphere);
  }
  return into;
}

/**
 * Lines drawn once for each instance matrix. three.js draws any object that says it is instanced and carries the
 * matrices with one instanced draw, lines as well as meshes, and builds its material's shader for instanced drawing.
 */
export class InstancedLines extends THREE.LineSegments {
  readonly isInstancedMesh = true;
  instanceMatrix: THREE.InstancedBufferAttribute;
  readonly instanceColor = null;
  readonly morphTexture = null;
  count: number;
  boundingSphere: THREE.Sphere | null = null;

  constructor(geometry: THREE.BufferGeometry, material: THREE.Material, matrices: THREE.InstancedBufferAttribute, count: number) {
    super(geometry, material);
    this.instanceMatrix = matrices;
    this.count = count;
  }

  /** what three's frustum test reads */
  computeBoundingSphere() {
    this.boundingSphere = copiesSphere(this.geometry, this.instanceMatrix, this.count, this.boundingSphere ?? new THREE.Sphere());
  }

  raycast() {}

  /** let the renderer free the matrices' buffer */
  dispose() {
    (this as unknown as THREE.EventDispatcher<{ dispose: object }>).dispatchEvent({ type: "dispose" });
  }
}

/** The matrix a lot of mirrored copies is drawn with (CopyBatch.flip): its own inverse, mirroring across x. */
const FLIP = new THREE.Matrix4().makeScale(-1, 1, 1);

/** A draw that never moves in its group: its matrix worked out once, where it is put, and not again each draw. */
function still(o: THREE.Object3D) {
  o.matrixAutoUpdate = false;
  o.matrixWorldNeedsUpdate = true;
}

/** True when `m` places nothing anywhere else (a part's solid sits in its group as it is). */
function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  for (let k = 0; k < 16; k++) if (e[k] !== (k % 5 === 0 ? 1 : 0)) return false;
  return true;
}

/** Meshes with more vertices than this (solid and rounded edges together) keep their rounded edges a draw of their own. */
export const WITH_BEVEL_MAX = 240_000;

/**
 * A part's solid and its rounded edges in one geometry, for its copies to be drawn with in one draw instead of two:
 * the solid's vertices first, as they are (no band: aBevel zero, as its default is), then the bands' (no thread:
 * aThread zero). Null for a mesh with colours of its own (the bands have none) or too big to copy in a frame.
 */
export function withBevel(solid: THREE.BufferGeometry, bevel: THREE.BufferGeometry): THREE.BufferGeometry | null {
  const sp = solid.getAttribute("position");
  const sn = solid.getAttribute("normal");
  const bp = bevel.getAttribute("position");
  const bn = bevel.getAttribute("normal");
  const bb = bevel.getAttribute("aBevel");
  const si = solid.index;
  const bi = bevel.index;
  if (!sp || !sn || !bp || !bn || !bb || !si || !bi || solid.getAttribute("color")) return null;
  const flat = (a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) => !(a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute && a.array instanceof Float32Array;
  if (!flat(sp) || !flat(sn) || !flat(bp) || !flat(bb) || (bn as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) return null;
  const ns = sp.count;
  const nb = bp.count;
  if (ns + nb > WITH_BEVEL_MAX) return null;
  const n = ns + nb;
  const pos = new Float32Array(n * 3);
  pos.set(sp.array as Float32Array);
  pos.set(bp.array as Float32Array, ns * 3);
  const nor = new Float32Array(n * 3);
  nor.set(sn.array as Float32Array);
  const B = bn.array;
  if (B instanceof Float32Array) nor.set(B, ns * 3);
  else if (B instanceof Int16Array && bn.normalized) for (let k = 0; k < nb * 3; k++) nor[ns * 3 + k] = Math.max(B[k] / 32767, -1);
  else for (let k = 0; k < nb; k++) nor.set([bn.getX(k), bn.getY(k), bn.getZ(k)], (ns + k) * 3);
  const band = new Float32Array(n * 4);
  band.set(bb.array as Float32Array, ns * 4);
  const idx = new Uint32Array(si.count + bi.count);
  idx.set(si.array as ArrayLike<number>);
  const I = bi.array;
  for (let k = 0, o = si.count; k < bi.count; k++) idx[o + k] = I[k] + ns;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  g.setAttribute("aBevel", new THREE.BufferAttribute(band, 4));
  const st = solid.getAttribute("aThread");
  if (st) {
    if (!flat(st) || st.itemSize !== 4) return null;
    const thr = new Float32Array(n * 4);
    thr.set(st.array as Float32Array);
    g.setAttribute("aThread", new THREE.BufferAttribute(thr, 4));
  }
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  // the bands lie on the solid's faces: its bounds are theirs
  if (!solid.boundingBox) solid.computeBoundingBox();
  if (!solid.boundingSphere) solid.computeBoundingSphere();
  g.boundingBox = solid.boundingBox!.clone();
  g.boundingSphere = solid.boundingSphere!.clone();
  return g;
}

/**
 * Instance colours for `count` copies that each have their own look (white): every part's solid has instance colours,
 * so that one shader draws it alone and with its copies (in a lot, a copy's colour names its lot's look, LOOK_ROWS).
 */
export function ownLooks(count: number): THREE.InstancedBufferAttribute {
  return new THREE.InstancedBufferAttribute(new Float32Array(count * 3).fill(1), 3);
}

/** A part's solid, alone: an instanced mesh of one, so it is drawn with the shader its copies are drawn with (see above). */
export function soloMesh(geometry: THREE.BufferGeometry, material: THREE.Material): THREE.Mesh {
  const m = new THREE.InstancedMesh(geometry, material, 1);
  m.instanceColor = ownLooks(1);
  return m;
}

/** Give a solid made by soloMesh (or any mesh) another geometry: an instanced mesh keeps its own bounds, which go with it. */
export function setGeometry(mesh: THREE.Mesh, geometry: THREE.BufferGeometry) {
  if (mesh.geometry === geometry) return;
  mesh.geometry = geometry;
  const im = mesh as THREE.InstancedMesh;
  if (im.isInstancedMesh) {
    im.boundingSphere = null;
    im.boundingBox = null;
  }
}

/**
 * The copies of one part drawn together: a solid, an outline and (once the mesh has them) rounded edges, each one
 * instanced draw of all of them, sharing one buffer of where each copy is. Kept between frames, and told each time
 * which copies it draws now.
 */
export class CopyBatch {
  mesh!: THREE.InstancedMesh;
  edges!: InstancedLines;
  bevel: THREE.InstancedMesh | null = null;
  private matrices!: THREE.InstancedBufferAttribute;
  /** each copy's look: its lot's row of the looks' table (see LOOK_ROWS), or its own */
  private looks!: THREE.InstancedBufferAttribute;
  /** room for this many copies before the draws are made again, bigger */
  private room = 0;
  /** each copy's matrix as last written, exactly (the buffer holds single precision) */
  private at = new Float64Array(0);
  private n = 0;
  private wantBevel = false;

  /**
   * `flip`: its copies are mirror images (their matrices turn the mesh inside out). three.js turns which faces are
   * the front by the drawn object's own matrix, not each copy's: such a lot is drawn by a mirroring matrix of its own
   * (FLIP) with every copy's matrix mirrored back, so what is drawn is where each copy is, and the right way out.
   */
  constructor(
    readonly key: string,
    private parent: THREE.Object3D,
    readonly mat: THREE.Material,
    readonly edgeMat: THREE.Material,
    first: Copy,
    count: number,
    readonly flip = false,
    /** its row of the looks' table, LOOK_ROWS (0: none, each copy drawn with the lot's own material's look) */
    private row = 0,
    /** the layers its solid is drawn on (null: its first copy's), whatever layers a copy has of its own */
    private readonly layers: number | null = null,
  ) {
    this.make(first, Math.max(2, Math.ceil(count * 1.25)));
  }

  /** Draw its copies with this row of the looks' table (0: the lot's material's own look). */
  setRow(row: number) {
    if (row === this.row) return;
    this.row = row;
    this.looks.array.fill(row + 1);
    this.looks.needsUpdate = true;
  }

  /** how many copies it draws */
  get count(): number {
    return this.n;
  }

  /** each copy's matrix as its part places it (never mirrored back): copy `i`'s sixteen numbers from `i * 16` */
  get placed(): Float64Array {
    return this.at;
  }

  private make(first: Copy, room: number) {
    this.drop();
    this.room = room;
    this.matrices = new THREE.InstancedBufferAttribute(new Float32Array(room * 16), 16);
    this.matrices.setUsage(THREE.DynamicDrawUsage);
    this.at = new Float64Array(room * 16).fill(NaN);
    this.n = 0;
    this.looks = new THREE.InstancedBufferAttribute(new Float32Array(room * 3).fill(this.row + 1), 3);
    const mesh = new THREE.InstancedMesh(first.mesh.geometry, this.mat, room);
    mesh.instanceMatrix = this.matrices;
    mesh.instanceColor = this.looks;
    mesh.count = 0;
    mesh.castShadow = first.mesh.castShadow;
    mesh.receiveShadow = first.mesh.receiveShadow;
    mesh.layers.mask = this.layers ?? first.mesh.layers.mask;
    mesh.raycast = () => {};
    mesh.userData.batch = "solids";
    this.place(mesh);
    const edges = new InstancedLines(first.edges.geometry, this.edgeMat, this.matrices, 0);
    edges.renderOrder = first.edges.renderOrder;
    edges.layers.mask = first.edges.layers.mask;
    edges.userData.batch = "outlines";
    this.place(edges);
    this.mesh = mesh;
    this.edges = edges;
    this.parent.add(mesh, edges);
    if (this.wantBevel && first.bevel) this.makeBevel(first.bevel);
  }

  private makeBevel(of: THREE.Mesh) {
    const b = new THREE.InstancedMesh(of.geometry, this.mat, this.room);
    b.instanceMatrix = this.matrices;
    b.instanceColor = this.looks;
    b.count = this.n;
    b.castShadow = of.castShadow;
    b.receiveShadow = of.receiveShadow;
    b.layers.mask = of.layers.mask;
    b.raycast = () => {};
    b.userData.batch = "rounded edges";
    this.place(b);
    this.bevel = b;
    this.parent.add(b);
  }

  /** a draw of the lot: never moved, and mirroring when its copies are mirror images (see flip) */
  private place(o: THREE.Object3D) {
    if (this.flip) o.matrix.copy(FLIP);
    still(o);
    // where it is from its first draw, before any walk of the scene's matrices (its parents never move)
    o.matrixWorld.copy(o.matrix);
  }

  /** take the draws out of the scene and let the renderer free what they had (the materials stay: the caller's) */
  private drop() {
    if (!this.mesh) return;
    this.parent.remove(this.mesh, this.edges);
    this.mesh.dispose();
    this.edges.dispose();
    if (this.bevel) {
      this.parent.remove(this.bevel);
      this.bevel.dispose();
      this.bevel = null;
    }
  }

  /**
   * Draw these copies (all of one part: one mesh, one look), their outline if `edges`, their rounded edges if
   * `bevel`: with the solid in one draw when `together` is given (the solid and its rounded edges in one geometry,
   * see withBevel), else a draw of their own. Where each one is comes from its group (and its solid within it).
   * True when a copy moved, came or went.
   */
  set(copies: readonly Copy[], edges: boolean, bevel: boolean, together: THREE.BufferGeometry | null = null): boolean {
    const first = copies[0];
    if (!first) {
      // none for now: nothing drawn (an instanced draw of none is a draw all the same), and every slot written
      // afresh by the next copies
      const had = this.n > 0;
      this.n = 0;
      this.mesh.count = 0;
      this.edges.count = 0;
      this.mesh.visible = false;
      this.edges.visible = false;
      if (this.bevel) {
        this.bevel.count = 0;
        this.bevel.visible = false;
      }
      this.at.fill(NaN);
      return had;
    }
    const one = bevel && !!together && !!first.bevel;
    this.wantBevel = bevel && !one;
    if (copies.length > this.room) this.make(first, Math.ceil(copies.length * 1.5));
    this.mesh.visible = true;
    setGeometry(this.mesh, one ? together! : first.mesh.geometry);
    if (this.edges.geometry !== first.edges.geometry) {
      this.edges.geometry = first.edges.geometry;
      this.edges.boundingSphere = null;
    }
    this.edges.visible = edges;
    const bg = this.wantBevel ? (first.bevel?.geometry ?? null) : null;
    if (bg && first.bevel) {
      if (!this.bevel) this.makeBevel(first.bevel);
      else setGeometry(this.bevel, bg);
      this.bevel!.visible = true;
    } else if (this.bevel) this.bevel.visible = false;

    let moved = copies.length !== this.n;
    const a = this.matrices.array as Float32Array;
    const at = this.at;
    for (let i = 0; i < copies.length; i++) {
      const c = copies[i];
      let e = c.group.matrix.elements;
      if (!isIdentity(c.mesh.matrix)) e = _m.multiplyMatrices(c.group.matrix, c.mesh.matrix).elements;
      const o = i * 16;
      let same = true;
      for (let k = 0; k < 16; k++) {
        if (at[o + k] !== e[k]) {
          same = false;
          break;
        }
      }
      if (same) continue;
      for (let k = 0; k < 16; k++) {
        at[o + k] = e[k];
        // mirrored back across x for a lot drawn mirroring (FLIP × FLIP is no turn at all): its first row negated
        a[o + k] = this.flip && k % 4 === 0 ? -e[k] : e[k];
      }
      moved = true;
    }
    if (moved) {
      this.n = copies.length;
      this.matrices.needsUpdate = true;
      this.mesh.count = this.n;
      this.edges.count = this.n;
      this.mesh.boundingSphere = null;
      this.mesh.boundingBox = null;
      this.edges.boundingSphere = null;
      if (this.bevel) {
        this.bevel.count = this.n;
        this.bevel.boundingSphere = null;
        this.bevel.boundingBox = null;
      }
      // a slot no copy uses any more is written afresh by the next that does
      at.fill(NaN, this.n * 16);
    }
    return moved;
  }

  dispose() {
    this.drop();
  }
}

/**
 * The looks' table the parts' shader reads a lot's look from (LOOK_ROWS): a row for each lot drawn with a material it
 * shares with other lots. One for every view (the side by side compare has two), each drawing from its own rows.
 * Rows are given out and taken back; the table doubles when it is full (its texture made again), and goes to the
 * card when a row was written.
 */
export class LookRows {
  private data = new Float32Array(0);
  private size = 0;
  private free: number[] = [];
  /** row 0 is nobody's */
  private next = 1;
  private written = false;

  /** a row for a lot, written before it is drawn (write) */
  take(): number {
    const row = this.free.pop() ?? this.next++;
    if (row >= this.size) this.grow(Math.max(16, this.size * 2));
    return row;
  }

  /** the row back, for another lot */
  give(row: number) {
    if (row > 0 && row < this.next && !this.free.includes(row)) this.free.push(row);
  }

  /** Put a part's look as its material draws it in a row (sent to the card at the next flush). */
  write(row: number, mat: THREE.MeshPhysicalMaterial, u: PartUniforms) {
    writeLook(this.data, row * LOOK_TEXELS * 4, mat, u);
    this.written = true;
  }

  /** Send what was written to the card (with the next draw that reads it). */
  flush() {
    if (!this.written || !LOOK_ROWS.value) return;
    this.written = false;
    LOOK_ROWS.value.needsUpdate = true;
  }

  private grow(size: number) {
    const data = new Float32Array(size * LOOK_TEXELS * 4);
    data.set(this.data);
    this.data = data;
    this.size = size;
    LOOK_ROWS.value?.dispose();
    const t = new THREE.DataTexture(data, LOOK_TEXELS, size, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    LOOK_ROWS.value = t;
  }
}

/** The one table of looks every view's lots draw from. */
export const lookRows = new LookRows();

/** At most this many outline vertices go in one draw (MergedOutlines): lots past it keep drawing their own. */
export const OUTLINES_MAX = 4_000_000;

/**
 * Every lot's outlines in one draw while the parts are at rest. Each lot's outline is otherwise a draw of its own,
 * over a hundred on a large design, every one with a material of its own whose uniforms three.js sends again. The
 * lots' lines are copied where each of their copies is, into one set of lines in the lots' frame, a little at a
 * time between frames (`step`); once it is whole the lots stop drawing theirs. Anything sorted again (`clear`) gives
 * them back their own at once, and it is copied again once all is still.
 */
export class MergedOutlines {
  lines: InstancedLines | null = null;
  /** the lots whose outlines it draws */
  lots: CopyBatch[] = [];
  busy = false;
  private out: Float32Array | null = null;
  private filled = 0;
  private lot = 0;
  private next = 0;
  /** where the one set of lines is: as the lots' frame has it */
  private readonly one = new THREE.InstancedBufferAttribute(new Float32Array(new THREE.Matrix4().elements), 16);

  constructor(
    private parent: THREE.Object3D,
    readonly mat: THREE.LineBasicMaterial,
  ) {}

  /** drawn: the lots it holds draw no outline of their own */
  get whole(): boolean {
    return !!this.lines;
  }

  /** Begin copying these lots' outlines (as many as OUTLINES_MAX lets in). */
  start(lots: readonly CopyBatch[]) {
    this.clear();
    let total = 0;
    for (const b of lots) {
      const n = b.edges.geometry.getAttribute("position")?.count ?? 0;
      if (!n || !b.count || total + n * b.count > OUTLINES_MAX) continue;
      total += n * b.count;
      this.lots.push(b);
    }
    if (!total) {
      this.lots = [];
      return;
    }
    this.out = new Float32Array(total * 3);
    this.busy = true;
  }

  /** Copy for about `ms` (a copy's lines at least); true when it is whole and drawn. */
  step(ms: number): boolean {
    const out = this.out;
    if (!this.busy || !out) return false;
    const end = performance.now() + ms;
    let first = true;
    while (this.lot < this.lots.length) {
      if (!first && performance.now() >= end) return false;
      first = false;
      const b = this.lots[this.lot];
      const pos = b.edges.geometry.getAttribute("position");
      const m = b.placed;
      const o = this.next * 16;
      const [m0, m1, m2, m4, m5, m6, m8, m9, m10, m12, m13, m14] = [m[o], m[o + 1], m[o + 2], m[o + 4], m[o + 5], m[o + 6], m[o + 8], m[o + 9], m[o + 10], m[o + 12], m[o + 13], m[o + 14]];
      let f = this.filled;
      const flat = !(pos as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (pos.array as ArrayLike<number>) : null;
      for (let v = 0; v < pos.count; v++) {
        const x = flat ? flat[v * 3] : pos.getX(v);
        const y = flat ? flat[v * 3 + 1] : pos.getY(v);
        const z = flat ? flat[v * 3 + 2] : pos.getZ(v);
        out[f++] = m0 * x + m4 * y + m8 * z + m12;
        out[f++] = m1 * x + m5 * y + m9 * z + m13;
        out[f++] = m2 * x + m6 * y + m10 * z + m14;
      }
      this.filled = f;
      if (++this.next >= b.count) {
        this.next = 0;
        this.lot++;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(out, 3));
    g.computeBoundingSphere();
    const l = new InstancedLines(g, this.mat, this.one, 1);
    l.renderOrder = this.lots[0].edges.renderOrder;
    l.layers.mask = this.lots[0].edges.layers.mask;
    l.userData.batch = "outlines together";
    l.matrixAutoUpdate = false;
    this.parent.add(l);
    this.lines = l;
    this.busy = false;
    this.out = null;
    for (const b of this.lots) b.edges.visible = false;
    return true;
  }

  /**
   * Stop drawing them together: the lots draw their own outlines again (as they did before it was whole), unless
   * `giveBack` is false: the lots were set since, and show their outlines as that set them.
   */
  clear(giveBack = true) {
    if (this.lines) {
      this.parent.remove(this.lines);
      this.lines.geometry.dispose();
      this.lines.dispose();
      this.lines = null;
      if (giveBack) for (const b of this.lots) b.edges.visible = true;
    }
    this.lots = [];
    this.busy = false;
    this.out = null;
    this.filled = 0;
    this.lot = 0;
    this.next = 0;
  }
}

/**
 * A part's group in the walk of matrices before each draw (three.js walks every object of the scene, every draw): passed
 * over while it is where it was last walked, as is everything in it. It is walked again once it moves (whoever moves
 * it flags it, `matrixWorldNeedsUpdate`), once anything is hung on it or on its solid or taken off (a decoration, a
 * finding's marks, its rounded edges), when the walk is forced, and always while `moves` says something in it moves of
 * its own.
 */
export function walkWhenMoved(group: THREE.Object3D, solid: THREE.Object3D, moves: () => boolean) {
  let walked = false;
  const stale = () => {
    walked = false;
  };
  for (const o of [group, solid]) {
    o.addEventListener("childadded", stale);
    o.addEventListener("childremoved", stale);
  }
  group.updateMatrixWorld = function (force?: boolean) {
    if (walked && !force && !this.matrixWorldNeedsUpdate && !moves()) return;
    THREE.Object3D.prototype.updateMatrixWorld.call(this, force);
    walked = true;
  };
}

/** At most this many vertices go in the decorations drawn together (MergedDecor): the rest keep drawing their own. */
export const DECOR_MAX = 3_000_000;

/** a number for each cutting plane met, the same plane always the same number (planes have no name of their own) */
const planeIds = new WeakMap<THREE.Plane, number>();
let planeCount = 0;
function planeId(p: THREE.Plane): number {
  let id = planeIds.get(p);
  if (id === undefined) planeIds.set(p, (id = ++planeCount));
  return id;
}

/** What of a material decides how a decoration drawn with it looks, as text: two drawn alike draw as one. */
function lookOfMaterial(m: THREE.Material): string | null {
  // a material with a shader of its own making is its own
  if (m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile) return null;
  const x = m as THREE.MeshPhysicalMaterial;
  const col = (c: THREE.Color | undefined) => (c ? c.getHexString() + (c.r > 1 || c.g > 1 || c.b > 1 ? `:${c.r},${c.g},${c.b}` : "") : "-");
  const tex = (t: THREE.Texture | null | undefined) => (t ? t.uuid : "-");
  const planes = (m.clippingPlanes ?? []).map(planeId).join(",");
  return [
    m.type,
    col(x.color),
    col(x.emissive),
    x.emissiveIntensity,
    x.roughness,
    x.metalness,
    x.clearcoat,
    x.clearcoatRoughness,
    x.sheen,
    x.sheenRoughness,
    col(x.sheenColor),
    x.transmission,
    x.ior,
    x.specularIntensity,
    x.iridescence,
    x.anisotropy,
    x.envMapIntensity,
    tex(x.map),
    tex(x.bumpMap),
    x.bumpScale,
    tex(x.normalMap),
    tex(x.alphaMap),
    tex(x.roughnessMap),
    tex(x.metalnessMap),
    tex(x.emissiveMap),
    tex(x.aoMap),
    x.flatShading,
    x.vertexColors,
    x.wireframe,
    m.opacity,
    m.transparent,
    m.alphaTest,
    m.side,
    m.blending,
    m.depthTest,
    m.depthWrite,
    m.colorWrite,
    m.polygonOffset,
    m.polygonOffsetFactor,
    m.polygonOffsetUnits,
    m.visible,
    m.clipShadows,
    m.clipIntersection,
    planes,
    m.customProgramCacheKey(),
    JSON.stringify(m.defines ?? {}),
    JSON.stringify(m.userData ?? {}),
  ].join("|");
}

/** The attributes a geometry is drawn from, as text: geometries alike in this go into one. */
function layoutOf(g: THREE.BufferGeometry): string | null {
  if (g.morphAttributes.position || g.groups.length > 1 || !g.getAttribute("position")) return null;
  // a part of it drawn only: drawn as it is
  if (g.drawRange.start !== 0 || g.drawRange.count !== Infinity) return null;
  const names = Object.keys(g.attributes).sort();
  return names.map((n) => {
    const a = g.getAttribute(n);
    return `${n}:${a.itemSize}:${a.normalized ? 1 : 0}`;
  }).join(",") + (g.index ? "|i" : "|n");
}

const _rel = new THREE.Matrix4();
const _nm = new THREE.Matrix3();
const _v = new THREE.Vector3();

/** One kind of decoration drawn together: its meshes, and what is copied of them so far. */
interface DecorLot {
  key: string;
  meshes: THREE.Mesh[];
  verts: number;
  tris: number;
  names: string[];
  out: Record<string, Float32Array>;
  index: Uint32Array;
  /** vertices and index entries filled so far, and the next mesh */
  v: number;
  i: number;
  next: number;
}

/**
 * The decorations of the parts at rest drawn together while all is still. A bought part's decoration (a board's
 * components, copper and print, a motor's leads, plug and label) is a few meshes of its own, a draw each with a
 * material of its own: some ninety draws on the robot dog, every one of them three.js setting a material up again.
 * Those drawn alike (materials of one kind with the same values, geometries with the same attributes) are copied where
 * each one is, into one geometry in the lots' frame, a little at a time between frames (`step`); once all of them are
 * whole they are drawn instead of the meshes, which the scene hides while it draws (`sources`). Anything sorted again
 * (`clear`) gives the meshes back at once, and they are copied again once all is still.
 */
export class MergedDecor {
  /** the draws made, once whole */
  meshes: THREE.Mesh[] = [];
  /** the meshes they draw, hidden while the scene draws once whole */
  sources: THREE.Mesh[] = [];
  busy = false;
  private lots: DecorLot[] = [];
  private lot = 0;
  private toLocal = new THREE.Matrix4();

  constructor(private parent: THREE.Object3D) {}

  /** drawn: its sources draw nothing of their own while the scene draws */
  get whole(): boolean {
    return this.meshes.length > 0;
  }

  /**
   * Begin copying these meshes (each drawn as its matrixWorld places it, now): those alike go into one draw, kinds
   * with one mesh only, and meshes past DECOR_MAX, are left to draw themselves.
   */
  start(meshes: readonly THREE.Mesh[]) {
    this.clear();
    const byKey = new Map<string, THREE.Mesh[]>();
    for (const m of meshes) {
      if (Array.isArray(m.material) || (m as THREE.InstancedMesh).isInstancedMesh || (m as THREE.SkinnedMesh).isSkinnedMesh) continue;
      // one that does something of its own as it is drawn draws itself
      if (m.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender || m.onAfterRender !== THREE.Object3D.prototype.onAfterRender) continue;
      const look = lookOfMaterial(m.material);
      const layout = layoutOf(m.geometry);
      if (look === null || layout === null) continue;
      const key = `${look}#${layout}#${m.layers.mask}|${m.castShadow ? 1 : 0}${m.receiveShadow ? 1 : 0}|${m.renderOrder}|${m.frustumCulled ? 1 : 0}`;
      let l = byKey.get(key);
      if (!l) byKey.set(key, (l = []));
      l.push(m);
    }
    let total = 0;
    for (const [key, ms] of byKey) {
      if (ms.length < 2) continue;
      let verts = 0;
      let tris = 0;
      for (const m of ms) {
        verts += m.geometry.getAttribute("position").count;
        tris += m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute("position").count;
      }
      if (total + verts > DECOR_MAX) continue;
      total += verts;
      const names = Object.keys(ms[0].geometry.attributes);
      const out: Record<string, Float32Array> = {};
      for (const n of names) out[n] = new Float32Array(verts * ms[0].geometry.getAttribute(n).itemSize);
      this.lots.push({ key, meshes: ms, verts, tris, names, out, index: new Uint32Array(tris), v: 0, i: 0, next: 0 });
    }
    if (!this.lots.length) return;
    this.parent.updateWorldMatrix(true, false);
    this.toLocal.copy(this.parent.matrixWorld).invert();
    this.busy = true;
  }

  /** Copy for about `ms` (a mesh at least); true when it is whole and drawn. */
  step(ms: number): boolean {
    if (!this.busy) return false;
    const end = performance.now() + ms;
    let first = true;
    while (this.lot < this.lots.length) {
      if (!first && performance.now() >= end) return false;
      first = false;
      const l = this.lots[this.lot];
      this.copy(l, l.meshes[l.next]);
      if (++l.next >= l.meshes.length) this.lot++;
    }
    for (const l of this.lots) {
      const g = new THREE.BufferGeometry();
      const src = l.meshes[0].geometry;
      for (const n of l.names) {
        const a = src.getAttribute(n);
        g.setAttribute(n, new THREE.BufferAttribute(l.out[n], a.itemSize, a.normalized && !(l.out[n] instanceof Float32Array)));
      }
      g.setIndex(new THREE.BufferAttribute(l.index, 1));
      g.computeBoundingBox();
      g.computeBoundingSphere();
      const f = l.meshes[0];
      const m = new THREE.Mesh(g, f.material);
      m.castShadow = f.castShadow;
      m.receiveShadow = f.receiveShadow;
      m.layers.mask = f.layers.mask;
      m.renderOrder = f.renderOrder;
      m.frustumCulled = f.frustumCulled;
      m.raycast = () => {};
      m.matrixAutoUpdate = false;
      m.userData.batch = "decorations together";
      m.userData.shadow = f.userData.shadow;
      this.parent.add(m);
      this.meshes.push(m);
      this.sources.push(...l.meshes);
    }
    this.busy = false;
    this.lots = [];
    return true;
  }

  /** One mesh into its lot: where it is, in the lots' frame (a mirrored one turned the right way out). */
  private copy(l: DecorLot, m: THREE.Mesh) {
    const g = m.geometry;
    const rel = _rel.multiplyMatrices(this.toLocal, m.matrixWorld);
    _nm.getNormalMatrix(rel);
    const flip = rel.determinant() < 0;
    const n = g.getAttribute("position").count;
    const base = l.v;
    for (const name of l.names) {
      const a = g.getAttribute(name);
      const o = l.out[name];
      const k = a.itemSize;
      if (name === "position") {
        for (let i = 0; i < n; i++) {
          _v.fromBufferAttribute(a, i).applyMatrix4(rel);
          o[(base + i) * 3] = _v.x;
          o[(base + i) * 3 + 1] = _v.y;
          o[(base + i) * 3 + 2] = _v.z;
        }
      } else if (name === "normal") {
        for (let i = 0; i < n; i++) {
          _v.fromBufferAttribute(a, i).applyMatrix3(_nm).normalize();
          o[(base + i) * 3] = _v.x;
          o[(base + i) * 3 + 1] = _v.y;
          o[(base + i) * 3 + 2] = _v.z;
        }
      } else {
        for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) o[(base + i) * k + c] = a.getComponent(i, c);
      }
    }
    const idx = g.index;
    const count = idx ? idx.count : n;
    const out = l.index;
    for (let t = 0; t + 2 < count; t += 3) {
      const a = idx ? idx.getX(t) : t;
      const b = idx ? idx.getX(t + 1) : t + 1;
      const c = idx ? idx.getX(t + 2) : t + 2;
      out[l.i++] = base + a;
      out[l.i++] = base + (flip ? c : b);
      out[l.i++] = base + (flip ? b : c);
    }
    l.v += n;
  }

  /** Stop drawing them together: the meshes draw themselves again at once. */
  clear() {
    for (const m of this.meshes) {
      this.parent.remove(m);
      m.geometry.dispose();
    }
    this.meshes = [];
    this.sources = [];
    this.lots = [];
    this.lot = 0;
    this.busy = false;
  }
}

/** a number for each kind of shader a material is drawn with, given out as they are met */
const shaderRanks = new Map<string, number>();
type Ranked = THREE.Material & { kerfShaderRank?: number; customProgramCacheKey?: () => string; vertexColors?: boolean; map?: unknown };

/** Which shader a material is drawn with, roughly: its kind, its own additions to three's shader, and what changes it. */
function shaderRank(m: Ranked): number {
  if (m.kerfShaderRank !== undefined) return m.kerfShaderRank;
  const key = `${m.type}|${m.customProgramCacheKey?.() ?? ""}|${m.vertexColors ? 1 : 0}|${m.map ? 1 : 0}`;
  let r = shaderRanks.get(key);
  if (r === undefined) shaderRanks.set(key, (r = shaderRanks.size));
  m.kerfShaderRank = r;
  return r;
}

interface Item {
  id: number;
  object: THREE.Object3D & { isInstancedMesh?: boolean };
  material: THREE.Material;
  groupOrder: number;
  renderOrder: number;
  z: number;
}

/**
 * The order opaque draws are made in: three.js's own (render order, then material), but draws with one shader kept
 * together. Every change of shader has three.js send the lights and the rest of the shader's uniforms again, and
 * with materials made one after another for each part and its decorations, its own order changed shader at most
 * draws. Opaque draws cover each other by depth, so the order changes nothing in the picture, but for the stencil
 * the parts write where they are drawn (partShader's PART_STENCIL): they come after the rest at their render order,
 * so that it says where a part is the nearest thing drawn, not where one was before something drawn later hid it.
 */
export function byShader(a: Item, b: Item): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  const sa = a.material.stencilWrite ? 1 : 0;
  const sb = b.material.stencilWrite ? 1 : 0;
  if (sa !== sb) return sa - sb;
  const ra = shaderRank(a.material as Ranked) * 2 + (a.object.isInstancedMesh ? 1 : 0);
  const rb = shaderRank(b.material as Ranked) * 2 + (b.object.isInstancedMesh ? 1 : 0);
  if (ra !== rb) return ra - rb;
  if (a.material.id !== b.material.id) return a.material.id - b.material.id;
  if (a.z !== b.z) return a.z - b.z;
  return a.id - b.id;
}
