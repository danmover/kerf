// A tool's result shown on the model before it is made (a fillet, a hole, a box on a face, a pattern of copies): each
// part it reshapes drawn as it would be in place of the part as it is (every copy of it), the faces the tool made
// tinted; each part it adds or moves drawn where it goes, tinted all over, with the part it moves left faintly where
// it was; each part it takes away as red glass over its faded self. A scene overlay (scene.ts) that stands in for the
// parts while the preview lasts; the faces a step made come last in the kernel's mesh (kernel/stages.ts), which is
// how they are told apart.

import * as THREE from "three";
import type { MeshData } from "../../kernel/build";
import type { SceneOverlay } from "./scene";

/** One part as the tool would leave it. */
export interface PreviewPart {
  /** every copy of the part in the view it stands in for, by its id and the mesh it is drawn with now */
  copies: { id: string; mesh: THREE.Mesh }[];
  /** or where a part the view doesn't show there sits (a part added or moved): column-major, as xformMatrix gives */
  at?: number[];
  mesh: MeshData;
  /** where the new faces' triangles begin in `mesh.indices` (0: all of it) */
  changedFrom: number;
  /** its colour, when no copy in the view gives it */
  color?: string;
  /** a part the tool takes away: red glass over each copy, which stays faintly in view */
  gone?: boolean;
  /** a part moved: its copies stay faintly where they are */
  leaves?: string[];
}

/** The tint of the faces a tool makes. */
export const MADE_COLOR = 0x37c6e0;
const MADE = new THREE.Color(MADE_COLOR);
/** The colour of what a tool takes away. */
export const GONE_COLOR = 0xf0616d;
/** how long the tint takes to come up, ms */
const TINT_MS = 140;
/** how faint a part stays where a tool takes it from */
const LEFT = 0.28;

interface Drawn {
  geo: THREE.BufferGeometry;
  lines: THREE.BufferGeometry;
  mats: THREE.Material[];
  body?: THREE.MeshStandardMaterial;
  made?: THREE.MeshStandardMaterial;
  objects: THREE.Object3D[];
}

export class ToolPreview implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces = new Set<string>();
  readonly ghosts = new Map<string, number>();
  private drawn: Drawn[] = [];
  private lineMat = new THREE.LineBasicMaterial({ color: 0x0b0f17, transparent: true, opacity: 0.45, depthWrite: false });
  private goneLines = new THREE.LineBasicMaterial({ color: GONE_COLOR, transparent: true, opacity: 0.85, depthWrite: false });
  private tint = 0;
  private shownAt = 0;

  /** `changed` tells the view the parts stood in for are others now (scene.overlaysChanged). */
  constructor(
    private view: { invalidate(): void; changed(): void },
    name = "tool preview",
  ) {
    this.object.name = name;
    this.object.visible = false;
  }

  /** Show these parts as they would be, or none (the parts as they are come back). */
  show(parts: readonly PreviewPart[] | null) {
    const was = this.drawn.length > 0;
    this.clear();
    const ids = new Set<string>();
    const ghosts = new Map<string, number>();
    for (const p of parts ?? []) {
      const d = p.mesh;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(d.positions, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(d.normals, 3));
      geo.setIndex(new THREE.BufferAttribute(d.indices, 1));
      const n = d.indices.length;
      geo.addGroup(0, p.changedFrom, 0);
      if (p.changedFrom < n) geo.addGroup(p.changedFrom, n - p.changedFrom, 1);
      geo.computeBoundingSphere();
      const lines = new THREE.BufferGeometry();
      lines.setAttribute("position", new THREE.BufferAttribute(d.edges, 3));
      const objects: THREE.Object3D[] = [];
      const add = (m: THREE.Object3D, matrix: THREE.Matrix4, order: number) => {
        m.matrixAutoUpdate = false;
        m.matrix.copy(matrix);
        m.matrixWorld.copy(matrix);
        m.frustumCulled = false;
        m.renderOrder = order;
        this.object.add(m);
        objects.push(m);
      };
      if (p.gone) {
        // red glass over each copy, which stays faintly in view
        const glass = new THREE.MeshBasicMaterial({ color: GONE_COLOR, transparent: true, opacity: 0.32, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
        for (const c of p.copies) {
          ghosts.set(c.id, LEFT);
          c.mesh.updateWorldMatrix(true, false);
          add(new THREE.Mesh(geo, glass), c.mesh.matrixWorld, 702);
          add(new THREE.LineSegments(lines, this.goneLines), c.mesh.matrixWorld, 703);
        }
        this.drawn.push({ geo, lines, mats: [glass], objects });
        continue;
      }
      // in the colour the part has in the view
      const was = p.copies[0]?.mesh.material as THREE.MeshStandardMaterial | undefined;
      const color = was?.color ? was.color.clone() : new THREE.Color(p.color ?? 0xb8c0cc);
      const offset = { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
      const body = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05, ...offset });
      const made = new THREE.MeshStandardMaterial({ color: color.clone(), roughness: 0.45, metalness: 0.05, emissive: new THREE.Color(MADE_COLOR), emissiveIntensity: 0, ...offset });
      const where: THREE.Matrix4[] = [];
      if (p.at) where.push(new THREE.Matrix4().fromArray(p.at));
      else
        for (const c of p.copies) {
          ids.add(c.id);
          c.mesh.updateWorldMatrix(true, false);
          where.push(c.mesh.matrixWorld.clone());
        }
      for (const id of p.leaves ?? []) ghosts.set(id, LEFT);
      for (const m of where) {
        add(new THREE.Mesh(geo, [body, made]), m, 700);
        add(new THREE.LineSegments(lines, this.lineMat), m, 701);
      }
      this.drawn.push({ geo, lines, mats: [body, made], body, made, objects });
    }
    const same = ids.size === this.replaces.size && [...ids].every((id) => this.replaces.has(id));
    const sameGhosts = ghosts.size === this.ghosts.size && [...ghosts].every(([id, a]) => this.ghosts.get(id) === a);
    if (!same) {
      this.replaces.clear();
      for (const id of ids) this.replaces.add(id);
    }
    if (!sameGhosts) {
      this.ghosts.clear();
      for (const [id, a] of ghosts) this.ghosts.set(id, a);
    }
    if (!same || !sameGhosts) this.view.changed();
    this.object.visible = this.drawn.length > 0;
    // the tint comes up once, when the preview begins or moves to other parts; a new size keeps it
    if (!same || !was) {
      this.tint = 0;
      this.shownAt = performance.now();
    }
    this.paint();
    this.view.invalidate();
  }

  get showing(): boolean {
    return this.drawn.length > 0;
  }

  private paint() {
    for (const d of this.drawn) {
      if (!d.made || !d.body) continue;
      d.made.emissiveIntensity = 0.38 * this.tint;
      d.made.color.copy(d.body.color).lerp(MADE, 0.3 * this.tint);
    }
  }

  tick(now: number): boolean {
    if (!this.drawn.length || this.tint >= 1) return false;
    const k = Math.min(1, (now - this.shownAt) / TINT_MS);
    this.tint = k * k * (3 - 2 * k);
    if (k >= 1) this.tint = 1;
    this.paint();
    return this.tint < 1;
  }

  still() {
    this.tint = this.drawn.length ? 1 : 0;
    this.paint();
  }

  private clear() {
    for (const d of this.drawn) {
      for (const o of d.objects) this.object.remove(o);
      d.geo.dispose();
      d.lines.dispose();
      for (const m of d.mats) m.dispose();
    }
    this.drawn = [];
  }

  dispose() {
    this.show(null);
    this.lineMat.dispose();
    this.goneLines.dispose();
  }
}
