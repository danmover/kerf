// Copies of a part drawn together (src/ui/viewport/render/batches.ts): where each copy is goes into the one buffer
// the solid, the outline and the rounded edges are drawn from, and only what moved is written again.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { CopyBatch, InstancedLines, LookRows, MergedDecor, MergedOutlines, ownLooks, setGeometry, soloMesh, walkWhenMoved, withBevel, type Copy } from "../src/ui/viewport/render/batches";
import { LOOK_ROWS, LOOK_TEXELS, partUniforms, patchPartMaterial, writeLook } from "../src/ui/viewport/render/partShader";

const box = new THREE.BoxGeometry(2, 2, 2);
const ring = new THREE.TorusGeometry(1, 0.1, 4, 12);
const lines = new THREE.EdgesGeometry(box);
const mat = new THREE.MeshStandardMaterial();
const edgeMat = new THREE.LineBasicMaterial();

/** a part as the scene has it: a group placing it, its solid, its outline and maybe rounded edges */
function copy(x: number, bevel = true): Copy & { group: THREE.Group } {
  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  group.matrix.makeTranslation(x, 0, 0);
  const mesh = soloMesh(box, mat);
  const edges = new THREE.LineSegments(lines, edgeMat);
  const b = bevel ? soloMesh(ring, mat) : null;
  group.add(mesh, edges);
  if (b) mesh.add(b);
  return { group, mesh, bevel: b, edges };
}

const xAt = (m: THREE.InstancedMesh, i: number) => {
  const t = new THREE.Matrix4();
  m.getMatrixAt(i, t);
  return new THREE.Vector3().setFromMatrixPosition(t).x;
};

describe("copies drawn together", () => {
  it("draws every copy where its group puts it, solid, outline and rounded edges from one buffer", () => {
    const parent = new THREE.Group();
    const copies = [copy(0), copy(10), copy(20)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], copies.length);
    expect(b.set(copies, true, true)).toBe(true);
    expect(b.count).toBe(3);
    expect(b.mesh.count).toBe(3);
    expect(b.edges.count).toBe(3);
    expect(b.bevel?.count).toBe(3);
    expect([0, 1, 2].map((i) => xAt(b.mesh, i))).toEqual([0, 10, 20]);
    // one buffer of where they are, for all three draws
    expect(b.edges.instanceMatrix).toBe(b.mesh.instanceMatrix);
    expect(b.bevel!.instanceMatrix).toBe(b.mesh.instanceMatrix);
    expect(parent.children).toHaveLength(3);
    // drawn with the parts' own geometry, and never picked
    expect(b.mesh.geometry).toBe(box);
    expect(b.bevel!.geometry).toBe(ring);
    const hits: THREE.Intersection[] = [];
    b.mesh.raycast(new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1)), hits);
    expect(hits).toHaveLength(0);
  });

  it("writes again only when a copy moves, comes or goes", () => {
    const parent = new THREE.Group();
    const copies = [copy(0), copy(10)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], 2);
    b.set(copies, true, false);
    const v = b.mesh.instanceMatrix.version;
    expect(b.set(copies, true, false)).toBe(false);
    expect(b.mesh.instanceMatrix.version).toBe(v);
    copies[1].group.matrix.makeTranslation(15, 0, 0);
    expect(b.set(copies, true, false)).toBe(true);
    expect(xAt(b.mesh, 1)).toBe(15);
    expect(b.mesh.instanceMatrix.version).toBeGreaterThan(v);
    // one left: drawn alone it would be by itself, but the batch can still hold it
    expect(b.set([copies[0]], true, false)).toBe(true);
    expect(b.mesh.count).toBe(1);
  });

  it("makes room for more copies, and keeps the outline and rounded edges as the parts have them", () => {
    const parent = new THREE.Group();
    const copies = [copy(0, false), copy(1, false)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], 2);
    b.set(copies, false, false);
    expect(b.edges.visible).toBe(false);
    expect(b.bevel).toBeNull();
    const more = Array.from({ length: 9 }, (_, i) => copy(i * 3));
    expect(b.set(more, true, true)).toBe(true);
    expect(b.count).toBe(9);
    expect(b.edges.visible).toBe(true);
    expect(b.bevel?.visible).toBe(true);
    expect([...Array(9).keys()].map((i) => xAt(b.mesh, i))).toEqual([...Array(9).keys()].map((i) => i * 3));
    // the old draws went: one solid, one outline, one lot of rounded edges
    expect(parent.children).toHaveLength(3);
    b.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it("bounds the outline's copies for the view's culling, and follows a new mesh", () => {
    const parent = new THREE.Group();
    const copies = [copy(0), copy(100)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], 2);
    b.set(copies, true, true);
    b.edges.computeBoundingSphere();
    const s = b.edges.boundingSphere!;
    expect(s.containsPoint(new THREE.Vector3(-1, -1, -1))).toBe(true);
    expect(s.containsPoint(new THREE.Vector3(101, 1, 1))).toBe(true);
    // the parts' mesh refined: the batch draws the new one, its bounds worked out again
    const fine = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4);
    for (const c of copies) setGeometry(c.mesh, fine);
    b.mesh.computeBoundingSphere();
    b.set(copies, true, true);
    expect(b.mesh.geometry).toBe(fine);
    expect(b.mesh.boundingSphere).toBeNull();
  });

  it("draws a solid and its rounded edges in one draw once they are put together, and none for a lot at rest elsewhere", () => {
    // bands as the bevel builder makes them: normals as normalised 16-bit numbers, and how far each reaches
    const bands = new THREE.BufferGeometry();
    bands.setAttribute("position", new THREE.Float32BufferAttribute([1, 1, 1, 1, -1, 1, -1, 1, 1], 3));
    bands.setAttribute("normal", new THREE.BufferAttribute(new Int16Array([0, 0, 32767, 0, 0, 32767, 0, 0, -32767]), 3, true));
    bands.setAttribute("aBevel", new THREE.Float32BufferAttribute([0.1, 0, 0, 1, 0.1, 0, 0, 1, 0, 0.1, 0, 1], 4));
    bands.setIndex([0, 1, 2]);
    const both = withBevel(box, bands)!;
    const n = box.getAttribute("position").count;
    expect(both.getAttribute("position").count).toBe(n + 3);
    expect(both.getAttribute("position").getX(n + 1)).toBe(1);
    expect(both.getAttribute("normal").getZ(n + 2)).toBeCloseTo(-1);
    // the solid's vertices are no band (as a solid's default is), the bands' are
    expect(both.getAttribute("aBevel").getW(0)).toBe(0);
    expect(both.getAttribute("aBevel").getW(n)).toBe(1);
    expect(Array.from(both.index!.array.slice(-3))).toEqual([n, n + 1, n + 2]);
    expect(both.index!.count).toBe(box.index!.count + 3);
    expect(both.boundingSphere!.radius).toBeCloseTo(box.boundingSphere!.radius);
    // a mesh with colours of its own keeps its bands apart (they have none)
    const coloured = box.clone();
    coloured.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(n * 3), 3));
    expect(withBevel(coloured, bands)).toBeNull();

    const parent = new THREE.Group();
    const copies = [copy(0), copy(10)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], 2);
    b.set(copies, true, true, both);
    expect(b.mesh.geometry).toBe(both);
    expect(b.bevel).toBeNull();
    // a solid and an outline: two draws for all the copies
    expect(parent.children).toHaveLength(2);
    // until they are put together: the rounded edges a draw of their own
    b.set(copies, true, true, null);
    expect(b.mesh.geometry).toBe(box);
    expect(b.bevel?.visible).toBe(true);
    // none at rest: nothing drawn at all
    b.set([], true, true);
    expect(b.mesh.visible).toBe(false);
    expect(b.edges.visible).toBe(false);
    expect(b.bevel!.visible).toBe(false);
    b.set(copies, true, true, both);
    expect(b.mesh.visible).toBe(true);
    expect(b.mesh.geometry).toBe(both);
    expect(b.bevel!.visible).toBe(false);
  });

  it("draws mirror images the right way out: the lot mirrors, and each copy is mirrored back", () => {
    const parent = new THREE.Group();
    const a = copy(5);
    // placed as a mirror image across the yz plane, 5 along x
    a.group.matrix.makeScale(-1, 1, 1).setPosition(5, 0, 0);
    const b = new CopyBatch("k", parent, mat, edgeMat, a, 1, true);
    b.set([a], true, true);
    parent.updateMatrixWorld(true);
    // three.js turns which faces are the front by the drawn object's own matrix: the lot's draws all mirror
    expect(b.mesh.matrixWorld.determinant()).toBeLessThan(0);
    expect(b.edges.matrixWorld.determinant()).toBeLessThan(0);
    expect(b.bevel!.matrixWorld.determinant()).toBeLessThan(0);
    // and what is drawn is where the part is: the box's corner lands where the part's group puts it
    const t = new THREE.Matrix4();
    b.mesh.getMatrixAt(0, t);
    const drawn = new THREE.Vector3(1, 1, 1).applyMatrix4(t).applyMatrix4(b.mesh.matrixWorld);
    expect(drawn.toArray()).toEqual(new THREE.Vector3(1, 1, 1).applyMatrix4(a.group.matrix).toArray());
    // a lot of copies placed plainly draws plainly
    const plain = new CopyBatch("p", parent, mat, edgeMat, copy(0), 1);
    plain.set([copy(0)], true, true);
    parent.updateMatrixWorld(true);
    expect(plain.mesh.matrixWorld.determinant()).toBeGreaterThan(0);
  });

  it("draws every lot's outlines together once copied, a copy at a time, and gives them back when cleared", () => {
    const parent = new THREE.Group();
    const a = [copy(0), copy(10)];
    const b = [copy(100)];
    const la = new CopyBatch("a", parent, mat, edgeMat, a[0], 2);
    const lb = new CopyBatch("b", parent, mat, edgeMat, b[0], 1);
    la.set(a, true, false);
    lb.set(b, true, false);
    const m = new MergedOutlines(parent, new THREE.LineBasicMaterial());
    m.start([la, lb]);
    expect(m.busy).toBe(true);
    // no time at all: a copy a step, and nothing shown until the last
    expect(m.step(0)).toBe(false);
    expect(m.step(0)).toBe(false);
    expect(la.edges.visible).toBe(true);
    expect(m.step(0)).toBe(true);
    expect(m.whole).toBe(true);
    // the lots draw no outline of their own meanwhile, and the one draw holds all three copies' lines where they are
    expect(la.edges.visible).toBe(false);
    expect(lb.edges.visible).toBe(false);
    const pos = m.lines!.geometry.getAttribute("position");
    const n = lines.getAttribute("position").count;
    expect(pos.count).toBe(3 * n);
    const xs = (from: number) => Array.from({ length: n }, (_, i) => pos.getX(from + i));
    expect(Math.min(...xs(0))).toBeCloseTo(-1);
    expect(Math.min(...xs(n))).toBeCloseTo(9);
    expect(Math.min(...xs(2 * n))).toBeCloseTo(99);
    expect(parent.children).toContain(m.lines);
    // never picked
    const hits: THREE.Intersection[] = [];
    (m.lines! as THREE.Object3D).raycast(new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1)), hits);
    expect(hits).toHaveLength(0);
    const drawn = m.lines!;
    m.clear();
    expect(m.whole).toBe(false);
    expect(parent.children).not.toContain(drawn);
    expect(la.edges.visible).toBe(true);
    expect(lb.edges.visible).toBe(true);
    // lots set again since (their outlines shown as that set them) keep them as they are when it is cleared
    m.start([la, lb]);
    while (!m.step(1)) {
      /* copying */
    }
    la.set(a, false, false);
    expect(la.edges.visible).toBe(false);
    m.clear(false);
    expect(m.whole).toBe(false);
    expect(la.edges.visible).toBe(false);
    expect(lb.edges.visible).toBe(false);
  });

  it("draws a lot on the layers it is given, whatever layers its first copy is on", () => {
    const parent = new THREE.Group();
    const a = [copy(0), copy(10)];
    // the first copy is hovered: on a layer of its own besides the plain ones
    a[0].mesh.layers.enable(3);
    const own = new CopyBatch("own", parent, mat, edgeMat, a[0], 2);
    expect(own.mesh.layers.isEnabled(3)).toBe(true);
    const plain = new CopyBatch("plain", parent, mat, edgeMat, a[0], 2, false, 0, 0b11);
    expect(plain.mesh.layers.mask).toBe(0b11);
    // and still so once it grows
    plain.set([...a, copy(20), copy(30), copy(40)], true, false);
    expect(plain.count).toBe(5);
    expect(plain.mesh.layers.mask).toBe(0b11);
  });

  it("a lot's copies carry its row of the looks' table, and a part alone carries none (white)", () => {
    const parent = new THREE.Group();
    const copies = [copy(0), copy(10)];
    const b = new CopyBatch("k", parent, mat, edgeMat, copies[0], copies.length, false, 7);
    b.set(copies, true, true);
    const c = b.mesh.instanceColor!;
    expect(c).not.toBeNull();
    for (let i = 0; i < b.count; i++) expect([c.getX(i), c.getY(i), c.getZ(i)]).toEqual([8, 8, 8]);
    // the rounded edges drawn apart are of the same copies, with the same row
    expect(b.bevel!.instanceColor).toBe(c);
    b.setRow(3);
    expect(c.getX(1)).toBe(4);
    // more copies than it had room for: the row goes with the new draws
    const more = [0, 1, 2, 3, 4, 5].map((k) => copy(k * 10));
    b.set(more, true, true);
    expect(b.mesh.instanceColor!.getX(5)).toBe(4);
    const solo = soloMesh(box, mat) as THREE.InstancedMesh;
    expect([solo.instanceColor!.getX(0), solo.instanceColor!.getY(0), solo.instanceColor!.getZ(0)]).toEqual([1, 1, 1]);
    expect(ownLooks(3).array).toEqual(new Float32Array(9).fill(1));
  });

  it("gives out rows of the looks' table, takes them back, and grows the table when full", () => {
    const rows = new LookRows();
    const a = rows.take();
    const b = rows.take();
    expect([a, b]).toEqual([1, 2]);
    const t = LOOK_ROWS.value!;
    expect(t.image.width).toBe(LOOK_TEXELS);
    rows.give(a);
    expect(rows.take()).toBe(a);
    const taken = Array.from({ length: 40 }, () => rows.take());
    expect(new Set(taken).size).toBe(40);
    // grown: a new texture with the old rows in it
    expect(LOOK_ROWS.value).not.toBe(t);
    expect(LOOK_ROWS.value!.image.height).toBeGreaterThan(Math.max(...taken));
    const m = new THREE.MeshPhysicalMaterial({ color: 0x336699, roughness: 0.4, metalness: 1, sheen: 0.5, sheenColor: 0xffffff, anisotropy: 0.6 });
    const u = partUniforms();
    u.uBevelR.value = 0.25;
    rows.write(b, m, u);
    const d = LOOK_ROWS.value!.image.data as unknown as Float32Array;
    const o = b * LOOK_TEXELS * 4;
    expect(d[o]).toBeCloseTo(m.color.r);
    expect(d[o + 3]).toBe(1);
    expect(d[o + 4]).toBeCloseTo(0.4);
    // the sheen's colour by its strength, as three.js sends it
    expect(d[o + 8]).toBeCloseTo(0.5);
    expect(d[o + 13]).toBeCloseTo(0.6);
    expect(d[o + 35]).toBeCloseTo(0.25);
    const v = LOOK_ROWS.value!.version;
    rows.flush();
    expect(LOOK_ROWS.value!.version).toBe(v + 1);
    rows.flush();
    expect(LOOK_ROWS.value!.version).toBe(v + 1);
    // a row is written as writeLook lays it out
    const e = new Float32Array(LOOK_TEXELS * 4);
    writeLook(e, 0, m, u);
    expect(Array.from(d.subarray(o, o + LOOK_TEXELS * 4))).toEqual(Array.from(e));
  });

  it("the parts' shader reads its look from its own uniforms or its lot's row, three's and Kerf's alike", () => {
    const m = new THREE.MeshPhysicalMaterial();
    const u = partUniforms();
    patchPartMaterial(m, u);
    const shader = {
      uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.physical.uniforms),
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    m.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    const f = shader.fragmentShader;
    for (const [type, name] of [
      ["vec3", "diffuse"],
      ["float", "roughness"],
      ["float", "clearcoat"],
      ["vec3", "sheenColor"],
      ["vec2", "anisotropyVector"],
    ]) {
      expect(f).toContain(`uniform ${type} ${name}Own;\n${type} ${name};`);
      expect(f).not.toContain(`uniform ${type} ${name};`);
      // three.js sends its value under the own name
      expect(shader.uniforms[`${name}Own`]).toBe(shader.uniforms[name]);
    }
    for (const name of ["uDetail", "uTint2", "uPly", "uMake", "uKBox0", "uKBox1", "uEnvBoost"]) {
      expect(f).not.toMatch(new RegExp(`uniform \\w+ ${name};`));
      expect(shader.uniforms[`${name}Own`]).toBe(u[name as keyof typeof u]);
    }
    expect(f).toMatch(/void main\(\) \{\s*kTakeLook\(\);/);
    // the copy's row from its instance colour, never a colour
    const v = shader.vertexShader;
    expect(v).toContain("float kRow = instanceColor.r - 1.0;");
    expect(v).not.toContain("vColor.xyz *= instanceColor.xyz");
    expect(v).toContain("uniform float uBevelROwn;");
    expect(shader.uniforms.uBevelROwn).toBe(u.uBevelR);
    expect(shader.uniforms.tKRows).toBe(LOOK_ROWS);
  });

  it("a part's solid alone is an instanced mesh of one, so the parts' shader is built once", () => {
    const m = soloMesh(box, mat) as THREE.InstancedMesh;
    expect(m.isInstancedMesh).toBe(true);
    expect(m.count).toBe(1);
    const t = new THREE.Matrix4();
    m.getMatrixAt(0, t);
    expect(t.equals(new THREE.Matrix4())).toBe(true);
    // its own bounds go with its geometry
    m.computeBoundingSphere();
    setGeometry(m, ring);
    expect(m.boundingSphere).toBeNull();
    const l = new InstancedLines(lines, edgeMat, m.instanceMatrix, 1);
    expect(l.isInstancedMesh).toBe(true);
    expect(l.isLineSegments).toBe(true);
  });

  it("draws the decorations drawn alike together, each where it is and the right way out, and gives them back when cleared", () => {
    const root = new THREE.Group();
    const parent = new THREE.Group();
    root.add(parent);
    const red = () => new THREE.MeshPhysicalMaterial({ color: 0xff0000, roughness: 0.4 });
    const tri = new THREE.BufferGeometry();
    tri.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    tri.setAttribute("normal", new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    tri.setIndex([0, 1, 2]);
    // three alike (each its own copy of one material, as boards' decorations are), one mirrored; one drawn otherwise
    const at = (x: number, mirror = false, mat: THREE.Material = red()) => {
      const g = new THREE.Group();
      g.position.set(x, 0, 0);
      if (mirror) g.scale.set(-1, 1, 1);
      const m = new THREE.Mesh(tri, mat);
      m.position.set(0, 0, 5);
      g.add(m);
      root.add(g);
      return m;
    };
    const a = at(0);
    const b = at(10);
    const c = at(20, true);
    const blue = at(30, false, new THREE.MeshPhysicalMaterial({ color: 0x0000ff, roughness: 0.4 }));
    root.updateMatrixWorld(true);
    const d = new MergedDecor(parent);
    d.start([a, b, c, blue]);
    expect(d.busy).toBe(true);
    expect(d.whole).toBe(false);
    // a mesh at a time
    expect(d.step(0)).toBe(false);
    expect(d.step(0)).toBe(false);
    expect(d.step(0)).toBe(true);
    expect(d.whole).toBe(true);
    // one draw for the three alike; the one of its kind draws itself
    expect(d.meshes.length).toBe(1);
    expect(d.sources).toEqual([a, b, c]);
    expect(parent.children).toEqual(d.meshes);
    const g = d.meshes[0].geometry;
    const pos = g.getAttribute("position");
    expect(pos.count).toBe(9);
    expect([pos.getX(3), pos.getX(4), pos.getZ(4)]).toEqual([10, 11, 5]);
    // the mirrored one: placed mirrored, its triangle turned the right way out, its normal still facing out
    expect([pos.getX(6), pos.getX(7)]).toEqual([20, 19]);
    expect(Array.from(g.index!.array)).toEqual([0, 1, 2, 3, 4, 5, 6, 8, 7]);
    const n = g.getAttribute("normal");
    expect(n.getZ(6)).toBeCloseTo(1);
    const e = (i: number) => new THREE.Vector3().fromBufferAttribute(pos, i);
    const face = new THREE.Vector3().crossVectors(e(8).sub(e(6)), e(7).sub(e(6)));
    expect(face.z).toBeGreaterThan(0);
    expect(d.meshes[0].material).toBe(a.material);
    // nothing to pick in it: the parts are picked
    const hits: THREE.Intersection[] = [];
    d.meshes[0].raycast(new THREE.Raycaster(), hits);
    expect(hits.length).toBe(0);
    d.clear();
    expect(d.whole).toBe(false);
    expect(d.sources.length).toBe(0);
    expect(parent.children.length).toBe(0);
    // a material with a shader of its own making, or one of a kind, is never drawn with others
    const own = red();
    own.onBeforeCompile = () => {};
    d.start([at(40, false, own), at(50, false, own.clone())]);
    expect(d.busy).toBe(false);
  });

  it("passes over a part at rest in the walk of matrices, and walks it again once it moves or anything is hung on it", () => {
    // the scene never moves (as Kerf's does not): it forces no walk of its own
    const scene = new THREE.Scene();
    scene.matrixAutoUpdate = false;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    const solid = new THREE.Mesh(box, mat);
    solid.matrixAutoUpdate = false;
    group.add(solid);
    scene.add(group);
    let moving = false;
    walkWhenMoved(group, solid, () => moving);
    const x = (o: THREE.Object3D) => new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).x;
    group.matrix.makeTranslation(5, 0, 0);
    group.matrixWorldNeedsUpdate = true;
    scene.updateMatrixWorld();
    expect(x(solid)).toBe(5);
    // at rest: a change nobody flags is not seen (nothing in Kerf moves a part without flagging it)
    group.matrix.makeTranslation(7, 0, 0);
    scene.updateMatrixWorld();
    expect(x(solid)).toBe(5);
    // flagged: walked
    group.matrixWorldNeedsUpdate = true;
    scene.updateMatrixWorld();
    expect(x(solid)).toBe(7);
    // something hung on its solid (its rounded edges): walked, so it is placed with the part
    const bevel = new THREE.Mesh(ring, mat);
    bevel.position.set(0, 0, 1);
    solid.add(bevel);
    scene.updateMatrixWorld();
    expect(x(bevel)).toBe(7);
    // something in it that moves of its own: walked while it does
    const links = new THREE.Object3D();
    group.add(links);
    scene.updateMatrixWorld();
    moving = true;
    links.position.x = 1;
    scene.updateMatrixWorld();
    expect(x(links)).toBe(8);
    moving = false;
    links.position.x = 2;
    scene.updateMatrixWorld();
    expect(x(links)).toBe(8);
    // a forced walk always goes through
    scene.updateMatrixWorld(true);
    expect(x(links)).toBe(9);
  });
});
