// A fillet or chamfer shown on the model before it is made: each part it goes on drawn as it would be, in place of
// the part as it is (every copy of it), the rounded faces tinted. A scene overlay (scene.ts) that stands in for the
// parts, so what the view shows of them is the result while the preview lasts; the faces the step made come last in
// the kernel's mesh (kernel/stages.ts), which is how they are told apart.

import * as THREE from "three";
import type { MeshData } from "../../kernel/build";
import type { SceneOverlay } from "./scene";

/** One part as it would be. */
export interface PreviewPart {
  /** every copy of the part in the view, by its id and the mesh it is drawn with now */
  copies: { id: string; mesh: THREE.Mesh }[];
  mesh: MeshData;
  /** where the new faces' triangles begin in `mesh.indices` */
  changedFrom: number;
}

/** The tint of the faces a fillet or chamfer makes. */
export const MADE_COLOR = 0x37c6e0;
const MADE = new THREE.Color(MADE_COLOR);
/** how long the tint takes to come up, ms */
const TINT_MS = 140;

interface Drawn {
  geo: THREE.BufferGeometry;
  lines: THREE.BufferGeometry;
  body: THREE.MeshStandardMaterial;
  made: THREE.MeshStandardMaterial;
  objects: THREE.Object3D[];
}

export class RoundPreview implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces = new Set<string>();
  private drawn: Drawn[] = [];
  private lineMat = new THREE.LineBasicMaterial({ color: 0x0b0f17, transparent: true, opacity: 0.45, depthWrite: false });
  private tint = 0;
  private shownAt = 0;

  /** `changed` tells the view the parts stood in for are others now (scene.overlaysChanged). */
  constructor(private view: { invalidate(): void; changed(): void }) {
    this.object.name = "round preview";
    this.object.visible = false;
  }

  /** Show these parts as they would be, or none (the parts as they are come back). */
  show(parts: readonly PreviewPart[] | null) {
    this.clear();
    const ids = new Set<string>();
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
      // in the colour the part has in the view
      const was = p.copies[0]?.mesh.material as THREE.MeshStandardMaterial | undefined;
      const color = was?.color ? was.color.clone() : new THREE.Color(0xb8c0cc);
      const offset = { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
      const body = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05, ...offset });
      const made = new THREE.MeshStandardMaterial({ color: color.clone(), roughness: 0.45, metalness: 0.05, emissive: new THREE.Color(MADE_COLOR), emissiveIntensity: 0, ...offset });
      const objects: THREE.Object3D[] = [];
      for (const c of p.copies) {
        ids.add(c.id);
        c.mesh.updateWorldMatrix(true, false);
        const m = new THREE.Mesh(geo, [body, made]);
        const l = new THREE.LineSegments(lines, this.lineMat);
        for (const o of [m, l]) {
          o.matrixAutoUpdate = false;
          o.matrix.copy(c.mesh.matrixWorld);
          o.matrixWorld.copy(c.mesh.matrixWorld);
          o.frustumCulled = false;
          this.object.add(o);
          objects.push(o);
        }
        m.renderOrder = 700;
        l.renderOrder = 701;
      }
      this.drawn.push({ geo, lines, body, made, objects });
    }
    const same = ids.size === this.replaces.size && [...ids].every((id) => this.replaces.has(id));
    if (!same) {
      this.replaces.clear();
      for (const id of ids) this.replaces.add(id);
      this.view.changed();
    }
    this.object.visible = this.drawn.length > 0;
    // the tint comes up once, when the preview begins; a new size keeps it
    if (!same) {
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
      d.body.dispose();
      d.made.dispose();
    }
    this.drawn = [];
  }

  dispose() {
    this.show(null);
    this.lineMat.dispose();
  }
}
