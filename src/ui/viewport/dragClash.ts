// Whether parts being dragged run into others, live, while the drag goes on. Each moved part is tested against the
// parts whose boxes it reaches, triangle against triangle through bounding volume trees (three-mesh-bvh, already
// bundled for picking and photoreal). Parts that only touch (a plate resting on another, faces flush, an edge on a
// face) do not count: two triangles in one plane are passed over, and so is a crossing on a triangle's own edge.
// Parts lined up with each other and pushed together cross only on their edges, so where their boxes overlap the
// middles of one's triangles are also looked for inside the other. A pair that already ran into each other where the
// drag began is left out (a screw in its tapped hole): the drag is not what made it. The work is spread over frames
// in slices, so a drag stays smooth on a big design: one pair's test comes a piece of the moved part at a time too
// (in one go, two parts with large faces flush took up to 60 ms of a frame on the robot dog on dan's PC), and so are the
// middles looked for inside the other. A test under way is finished for where the parts were when it began, then made
// again for where they are now.

import * as THREE from "three";

type Bvh = typeof import("three-mesh-bvh");
type Tree = InstanceType<Bvh["MeshBVH"]>;
type Tri = InstanceType<Bvh["ExtendedTriangle"]>;
type WithTree = THREE.BufferGeometry & { boundsTree?: Tree };

let lib: Bvh | null = null;
let loading: Promise<Bvh | null> | null = null;
function loadLib(): Promise<Bvh | null> {
  loading ??= import("three-mesh-bvh")
    .then((m) => (lib = m))
    .catch(() => null);
  return loading;
}

/** Loads the triangle tests; false when they could not be had. */
export const clashReady = (): Promise<boolean> => loadLib().then((l) => !!l);

/** how deep a crossing has to be before it counts, mm */
const DEEP = 0.02;

const n1 = new THREE.Vector3();
const n2 = new THREE.Vector3();
const seg = new THREE.Line3();
const mid = new THREE.Vector3();
const bary = new THREE.Vector3();

/** How far a point in a triangle is from the triangle's edges, mm. */
function inset(t: THREE.Triangle, p: THREE.Vector3): number {
  t.getBarycoord(p, bary);
  const a = t.a.distanceTo(t.b);
  const b = t.b.distanceTo(t.c);
  const c = t.c.distanceTo(t.a);
  // each barycentric weight times the height over the edge opposite that corner
  const area = t.getArea();
  if (area <= 0) return 0;
  return Math.min(bary.x * ((2 * area) / (b || 1)), bary.y * ((2 * area) / (c || 1)), bary.z * ((2 * area) / (a || 1)));
}

/** Two triangles that cross through each other, not just touch. */
function crossing(t1: Tri, t2: THREE.Triangle): boolean {
  t1.getNormal(n1);
  t2.getNormal(n2);
  // in one plane: flush, facing either way
  if (Math.abs(n1.dot(n2)) > 0.9995 && Math.abs(n1.dot(t2.a) - n1.dot(t1.a)) < DEEP) return false;
  if (!t1.intersectsTriangle(t2, seg)) return false;
  // where they cross, well inside both: through, not on an edge of either
  seg.getCenter(mid);
  return seg.distance() > DEEP && inset(t1, mid) > DEEP && inset(t2, mid) > DEEP;
}

/** the most triangle middles of one part looked for inside another, per test */
const SAMPLES = 48;
/** the middles looked for in one piece of a test (each a search of the other's tree) */
const SAMPLES_AT_ONCE = 8;
const mp = new THREE.Vector3();
const nrm = new THREE.Vector3();
const ta = new THREE.Vector3();
const tb = new THREE.Vector3();
const tc = new THREE.Vector3();
const near = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };

/**
 * Whether the middle of one of `a`'s triangles lies deeper than DEEP inside the solid `b` (`gb` its geometry): with
 * `toB` taking a's frame to b's, and only the triangles whose middles are in `region` (a's frame) looked at. Inside
 * is behind the face nearest it, for a closed mesh. The middles are found at once (only boxes and middles are looked
 * at), then looked for in b a few at a time.
 */
function* sunk(a: Tree, b: Tree, gb: THREE.BufferGeometry, toB: THREE.Matrix4, region: THREE.Box3): Generator<void, boolean> {
  const I = gb.index;
  const P = gb.getAttribute("position");
  if (!I || !P) return false;
  const mids: THREE.Vector3[] = [];
  a.shapecast({
    intersectsBounds: (box: THREE.Box3) => region.intersectsBox(box),
    intersectsTriangle: (t: THREE.Triangle) => {
      t.getMidpoint(mp);
      if (!region.containsPoint(mp)) return false;
      mids.push(mp.clone().applyMatrix4(toB));
      return mids.length >= SAMPLES;
    },
  } as Parameters<Tree["shapecast"]>[0]);
  for (let i = 0; i < mids.length; i++) {
    if (i && i % SAMPLES_AT_ONCE === 0) yield;
    const m = mids[i];
    // (anything nearer than DEEP ends the search there: that middle is not deep enough)
    const c = b.closestPointToPoint(m, near, DEEP);
    if (!c || c.distance <= DEEP) continue;
    const f = c.faceIndex * 3;
    THREE.Triangle.getNormal(ta.fromBufferAttribute(P, I.getX(f)), tb.fromBufferAttribute(P, I.getX(f + 1)), tc.fromBufferAttribute(P, I.getX(f + 2)), nrm);
    if (m.sub(c.point).dot(nrm) < 0) return true;
  }
  return false;
}

/** the moved part's triangles of one leaf of its tree, in the other part's frame, and their box */
const leafTris: Tri[] = [];
const leafBox = new THREE.Box3();

/**
 * Whether any triangle of the moved part (`tm`, geometry `gm`) crosses one of the other's (`to`), with `toOther`
 * taking the moved part's frame to the other's and `near` the other's box in the moved part's frame. A leaf of the
 * moved part's tree at a time: each against the other's tree.
 */
function* crossings(tm: Tree, gm: THREE.BufferGeometry, to: Tree, toOther: THREE.Matrix4, near: THREE.Box3): Generator<void, boolean> {
  const I = gm.index;
  const P = gm.getAttribute("position");
  if (!I || !P || !lib) return false;
  // the leaves near the other, found at once: only boxes are looked at
  const leaves: number[] = [];
  tm.shapecast({
    intersectsBounds: (box: THREE.Box3) => box.intersectsBox(near),
    intersectsRange: (offset: number, count: number, _contained: boolean, _depth: number, _node: number, box: THREE.Box3) => {
      if (box.intersectsBox(near)) leaves.push(offset, count);
      return false;
    },
  } as unknown as Parameters<Tree["shapecast"]>[0]);
  for (let k = 0; k < leaves.length; k += 2) {
    yield;
    const offset = leaves[k];
    const count = leaves[k + 1];
    leafBox.makeEmpty();
    for (let j = 0; j < count; j++) {
      // (a tree of its own keeps the geometry's triangles where they are, and says where each of its own is)
      const f = 3 * (tm as Tree & { resolveTriangleIndex(i: number): number }).resolveTriangleIndex(offset + j);
      const t = (leafTris[j] ??= new lib.ExtendedTriangle());
      t.a.fromBufferAttribute(P, I.getX(f)).applyMatrix4(toOther);
      t.b.fromBufferAttribute(P, I.getX(f + 1)).applyMatrix4(toOther);
      t.c.fromBufferAttribute(P, I.getX(f + 2)).applyMatrix4(toOther);
      t.needsUpdate = true;
      leafBox.expandByPoint(t.a).expandByPoint(t.b).expandByPoint(t.c);
    }
    leafBox.expandByScalar(DEEP);
    let hit = false;
    to.shapecast({
      intersectsBounds: (box: THREE.Box3) => box.intersectsBox(leafBox),
      intersectsTriangle: (t2: THREE.Triangle) => {
        for (let j = 0; j < count; j++) if (crossing(leafTris[j], t2)) return (hit = true);
        return false;
      },
    } as Parameters<Tree["shapecast"]>[0]);
    if (hit) return true;
  }
  return false;
}

function treeOf(g: WithTree): Tree | null {
  if (g.boundsTree) return g.boundsTree;
  if (!lib || !g.index) return null;
  g.boundsTree = new lib.MeshBVH(g, { indirect: true } as ConstructorParameters<Bvh["MeshBVH"]>[1]);
  return g.boundsTree;
}

interface Pair {
  moved: THREE.Mesh;
  other: THREE.Mesh;
  /** they ran into each other where the drag began (null: not known yet) */
  before: boolean | null;
  now: boolean;
  /** the motion `now` was found for (setMotion's count; 0: none yet) */
  at: number;
  /** a test under way, for where the drag began or for a motion */
  run: { steps: Generator<void, boolean>; start: boolean; at: number } | null;
}

export class ClashWatch {
  private pairs: Pair[] = [];
  private next = 0;
  private boxes = new Map<THREE.Mesh, THREE.Box3>();
  private start = new Map<THREE.Mesh, THREE.Matrix4>();
  private pose = new Map<THREE.Mesh, THREE.Matrix4>();
  private stamp = 0;
  /** the meshes running into each other now, moved and other */
  clashing = new Set<THREE.Mesh>();

  constructor(
    private moved: readonly THREE.Mesh[],
    private others: readonly THREE.Mesh[],
  ) {
    void loadLib();
    for (const m of moved) {
      m.updateWorldMatrix(true, false);
      this.start.set(m, m.matrixWorld.clone());
      this.pose.set(m, m.matrixWorld.clone());
    }
    for (const o of others) {
      o.updateWorldMatrix(true, false);
      const g = o.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      this.boxes.set(o, g.boundingBox!.clone().applyMatrix4(o.matrixWorld));
    }
  }

  /** Where the moved parts are now: a motion in world space applied to where each began. */
  setMotion(m: THREE.Matrix4) {
    for (const mesh of this.moved) this.pose.set(mesh, m.clone().multiply(this.start.get(mesh)!));
    this.stamp++;
    // the pairs to look at: boxes that reach each other now
    const keep = new Map(this.pairs.map((p) => [`${p.moved.id}|${p.other.id}`, p]));
    this.pairs = [];
    for (const mesh of this.moved) {
      const g = mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      const box = g.boundingBox!.clone().applyMatrix4(this.pose.get(mesh)!).expandByScalar(DEEP);
      for (const o of this.others) {
        if (!this.boxes.get(o)!.intersectsBox(box)) continue;
        this.pairs.push(keep.get(`${mesh.id}|${o.id}`) ?? { moved: mesh, other: o, before: null, now: false, at: 0, run: null });
      }
    }
    this.next = 0;
    // pairs whose boxes no longer reach each other may have left what is clashing
    this.regroup = true;
  }

  /** what is clashing is to be worked out again from the pairs */
  private regroup = false;

  /**
   * Take a pair's tests on while `more` says there is time: true once it is answered for the latest motion. A test
   * under way for an earlier one is finished first, and its answer shown meanwhile.
   */
  private advance(p: Pair, more: () => boolean): boolean {
    for (;;) {
      if (p.before === false && p.at === this.stamp) return true;
      if (p.before === true) {
        p.now = false;
        p.at = this.stamp;
        return true;
      }
      if (!p.run) {
        const start = p.before === null;
        p.run = { steps: this.test(p, start ? this.start.get(p.moved)! : this.pose.get(p.moved)!), start, at: this.stamp };
      }
      let step = p.run.steps.next();
      while (!step.done && more()) step = p.run.steps.next();
      if (!step.done) return false;
      const run = p.run;
      p.run = null;
      if (run.start) p.before = step.value;
      else {
        if (p.now !== step.value) this.regroup = true;
        p.now = step.value;
        p.at = run.at;
      }
    }
  }

  /** Whether the moved part where `at` puts it runs into the other, a piece at a time. */
  private *test(p: Pair, at: THREE.Matrix4): Generator<void, boolean> {
    const tm = treeOf(p.moved.geometry as WithTree);
    const to = treeOf(p.other.geometry as WithTree);
    if (!tm || !to) return false;
    // the other's frame to the moved part's, and back
    const toLocal = at.clone().invert().multiply(p.other.matrixWorld);
    const toOther = p.other.matrixWorld.clone().invert().multiply(at);
    const go = p.other.geometry;
    if (!go.boundingBox) go.computeBoundingBox();
    const near = go.boundingBox!.clone().applyMatrix4(toLocal).expandByScalar(DEEP);
    if (yield* crossings(tm, p.moved.geometry, to, toOther, near)) return true;
    yield;
    // lined up and pushed together: where their boxes overlap by more than a touch, one's faces sunk in the other
    const gm = p.moved.geometry;
    if (!gm.boundingBox) gm.computeBoundingBox();
    const both = gm.boundingBox!.clone().applyMatrix4(at).intersect(this.boxes.get(p.other)!);
    if (both.isEmpty()) return false;
    const size = both.getSize(mp);
    if (Math.min(size.x, size.y, size.z) <= 2 * DEEP) return false;
    const inMoved = both.clone().applyMatrix4(at.clone().invert()).expandByScalar(DEEP);
    const inOther = both.clone().applyMatrix4(p.other.matrixWorld.clone().invert()).expandByScalar(DEEP);
    if (yield* sunk(tm, to, go, toOther, inMoved)) return true;
    yield;
    return yield* sunk(to, tm, gm, toLocal, inOther);
  }

  /** Test pairs for up to `budget` ms. True when what is clashing changed. */
  work(budget: number): boolean {
    if (!lib) return false;
    const t0 = performance.now();
    const more = () => performance.now() - t0 < budget;
    while (this.next < this.pairs.length && more()) {
      if (!this.advance(this.pairs[this.next], more)) break;
      this.next++;
    }
    if (this.regroup) {
      this.regroup = false;
      const next = new Set<THREE.Mesh>();
      for (const p of this.pairs)
        if (p.now) {
          next.add(p.moved);
          next.add(p.other);
        }
      if (next.size !== this.clashing.size || [...next].some((m) => !this.clashing.has(m))) {
        this.clashing = next;
        return true;
      }
    }
    return false;
  }

  /** Still pairs to test for where the parts are now. */
  get busy(): boolean {
    return this.next < this.pairs.length;
  }
}
