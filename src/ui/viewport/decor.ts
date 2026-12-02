import * as THREE from "three";
import { MADE_COLOR } from "./toolPreview";
import type { SceneOverlay } from "./scene";

/**
 * A shape drawn over the model, see-through: the one a tool would make under the pointer, a mirror's plane, the plane
 * a sketch would start on, the solid a sketch's region makes pulled out.
 */
export class Decor implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces = new Set<string>();
  private fill = new THREE.MeshBasicMaterial({ color: MADE_COLOR, transparent: true, opacity: 0.22, depthWrite: false, depthTest: false, side: THREE.DoubleSide, forceSinglePass: true });
  private line = new THREE.LineBasicMaterial({ color: MADE_COLOR, transparent: true, opacity: 0.9, depthWrite: false, depthTest: false });
  private geos: THREE.BufferGeometry[] = [];

  constructor(name: string) {
    this.object.name = name;
    this.object.matrixAutoUpdate = false;
  }

  /** A shape (its geometry, made about its own middle) placed by a world matrix, with its edges or these lines. */
  show(geo: THREE.BufferGeometry | null, matrix?: THREE.Matrix4, lines?: THREE.BufferGeometry) {
    this.clear();
    if (!geo || !matrix) return;
    const edges = lines ?? new THREE.EdgesGeometry(geo, 25);
    this.geos.push(geo, edges);
    for (const o of [new THREE.Mesh(geo, this.fill), new THREE.LineSegments(edges, this.line)]) {
      o.matrixAutoUpdate = false;
      o.matrix.copy(matrix);
      o.matrixWorld.copy(matrix);
      o.renderOrder = 880;
      o.frustumCulled = false;
      this.object.add(o);
    }
  }

  private clear() {
    for (const o of [...this.object.children]) this.object.remove(o);
    for (const g of this.geos) g.dispose();
    this.geos = [];
  }

  dispose() {
    this.clear();
    this.fill.dispose();
    this.line.dispose();
  }
}
