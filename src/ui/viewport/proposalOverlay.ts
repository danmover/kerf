// Claude's change over the design as it was (ui/ProposalLayer.tsx, app/proposal.ts): each part the change adds,
// reshapes or moves drawn as glass in the change colour where it will be, and each part it takes away as red glass
// over itself, while the parts it changes stay faintly in view as they are now. The glass rises into place once,
// from the bottom of the change up, a bright front leading it, then holds still so the view can rest.

import * as THREE from "three";
import type { SceneOverlay } from "./scene";
import type { MeshData } from "../../kernel/build";

export interface GlassPart {
  id: string;
  mesh: MeshData;
  /** where the part sits (column-major, as xformMatrix gives it) */
  matrix: number[];
  /** new: what the change makes (a part added, reshaped or moved); gone: a part it takes away */
  kind: "new" | "gone";
}

const VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vW;
#include <clipping_planes_pars_vertex>
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vec4 mvPosition = viewMatrix * w;
  gl_Position = projectionMatrix * mvPosition;
  #include <clipping_planes_vertex>
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uFade;
// the rise: the lowest and highest point (world z), how far up the front is (0 to 1; 1 when risen)
uniform vec3 uRise;
varying vec3 vN;
varying vec3 vW;
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  float span = max(uRise.y - uRise.x, 1e-3);
  float front = mix(uRise.x - 0.08 * span, uRise.y + 0.08 * span, uRise.z);
  if (uRise.z < 1.0 && vW.z > front) discard;
  vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0);
  // towards the eye: an orthographic camera looks along its own axis everywhere
  vec3 v = isOrthographic ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(cameraPosition - vW);
  float facing = clamp(abs(dot(n, v)), 0.0, 1.0);
  float rim = pow(1.0 - facing, 2.4);
  // the front as it rises: a bright band just under it
  float band = uRise.z < 1.0 ? smoothstep(0.07 * span, 0.0, front - vW.z) : 0.0;
  float a = (0.13 + 0.5 * rim) * (gl_FrontFacing ? 1.0 : 0.5) + 0.55 * band;
  vec3 c = uColor * (0.7 + 0.9 * rim) + vec3(0.9) * band;
  gl_FragColor = vec4(c, clamp(a, 0.0, 0.92) * uFade);
  #include <colorspace_fragment>
}
`;

/** how long the glass takes to rise, ms; and how long it takes to fade when the change is kept or discarded */
const RISE_MS = 760;
const FADE_MS = 260;

export class ProposalOverlay implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces = new Set<string>();
  readonly ghosts: Map<string, number>;
  private mats: THREE.ShaderMaterial[] = [];
  private lines: THREE.LineBasicMaterial[] = [];
  private disposables: { dispose(): void }[] = [];
  private t0 = performance.now();
  private leaving: number | null = null;
  private risen = false;
  private zSpan: [number, number] = [0, 1];

  /**
   * `ghosts`: the parts the change reshapes, moves or takes away, faded as they are now. `colors`: the change colour
   * and the colour of what it takes away, as CSS colours. `still`: no rise (reduced motion).
   */
  constructor(parts: GlassPart[], ghosts: Map<string, number>, colors: { change: string; gone: string }, still: boolean) {
    this.ghosts = ghosts;
    this.object.name = "Claude's change";
    const box = new THREE.Box3();
    const make = (color: string) => {
      const m = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(color) }, uFade: { value: 1 }, uRise: { value: new THREE.Vector3(0, 1, still ? 1 : 0) } },
        vertexShader: VERT,
        fragmentShader: FRAG,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        clipping: true,
      });
      this.mats.push(m);
      this.disposables.push(m);
      const l = new THREE.LineBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity: still ? 0.9 : 0, depthWrite: false });
      this.lines.push(l);
      this.disposables.push(l);
      return { m, l };
    };
    const looks = { new: make(colors.change), gone: make(colors.gone) };
    for (const p of parts) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(p.mesh.positions, 3));
      if (p.mesh.normals.length === p.mesh.positions.length) g.setAttribute("normal", new THREE.BufferAttribute(p.mesh.normals, 3));
      else g.computeVertexNormals();
      g.setIndex(new THREE.BufferAttribute(p.mesh.indices, 1));
      const at = new THREE.Matrix4().fromArray(p.matrix);
      const mesh = new THREE.Mesh(g, looks[p.kind].m);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(at);
      mesh.renderOrder = 4;
      this.object.add(mesh);
      this.disposables.push(g);
      g.computeBoundingBox();
      box.union(g.boundingBox!.clone().applyMatrix4(at));
      if (p.mesh.edges.length) {
        const eg = new THREE.BufferGeometry();
        eg.setAttribute("position", new THREE.BufferAttribute(p.mesh.edges, 3));
        const edges = new THREE.LineSegments(eg, looks[p.kind].l);
        edges.matrixAutoUpdate = false;
        edges.matrix.copy(at);
        edges.renderOrder = 5;
        this.object.add(edges);
        this.disposables.push(eg);
      }
    }
    if (!box.isEmpty()) this.zSpan = [box.min.z, box.max.z];
    for (const m of this.mats) m.uniforms.uRise.value.set(this.zSpan[0], this.zSpan[1], still ? 1 : 0);
    this.risen = still;
  }

  /** where the change is, in the world */
  bounds(): THREE.Box3 {
    const b = new THREE.Box3();
    this.object.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      o.geometry.boundingBox ?? o.geometry.computeBoundingBox();
      b.union(o.geometry.boundingBox!.clone().applyMatrix4(o.matrix));
    });
    return b;
  }

  /** The change is kept or discarded: the glass fades (the layer takes it away once it has). */
  leave(now = performance.now()) {
    this.leaving ??= now;
    // the parts come back in full at once (the scene is told by the layer), under the fading glass
    this.ghosts.clear();
  }

  /** gone: faded out after leave() */
  get gone() {
    return this.leaving !== null && performance.now() - this.leaving >= FADE_MS;
  }

  tick(now: number): boolean {
    let more = false;
    if (!this.risen) {
      const t = Math.min(1, (now - this.t0) / RISE_MS);
      const e = 1 - Math.pow(1 - t, 3);
      for (const m of this.mats) m.uniforms.uRise.value.z = t >= 1 ? 1 : e;
      for (const l of this.lines) l.opacity = 0.9 * Math.max(0, (t - 0.55) / 0.45);
      this.risen = t >= 1;
      more = !this.risen;
    }
    if (this.leaving !== null) {
      const f = Math.max(0, 1 - (now - this.leaving) / FADE_MS);
      for (const m of this.mats) m.uniforms.uFade.value = f;
      for (const l of this.lines) l.opacity = 0.9 * f;
      more ||= f > 0;
    }
    return more;
  }

  still() {
    this.risen = true;
    for (const m of this.mats) m.uniforms.uRise.value.z = 1;
    for (const l of this.lines) l.opacity = this.leaving === null ? 0.9 : 0;
  }

  setClipping(planes: THREE.Plane[] | null) {
    for (const m of [...this.mats, ...this.lines]) m.clippingPlanes = planes;
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
