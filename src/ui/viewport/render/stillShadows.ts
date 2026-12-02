// The lamps' shadows while a few parts are dragged.
//
// Each frame that moves a part draws every lamp's shadow map again, with every part in it: on the robot dog, two maps
// of all its parts, about a quarter of a dragged frame's drawing on dan's PC (round s42). While nothing moves but the
// posed parts, the rest of each map is as it was: it is drawn once without them and kept, and each frame after puts
// it back and draws only the moving parts over it. The scene says which parts move and when anything else changed
// (scene.ts, stillMoving and stillStamp); it draws every map whole otherwise.

import * as THREE from "three";

/** three.js's own shadow pass (WebGLShadowMap.render), for these lights */
export type ShadowPass = (lights: THREE.Light[], scene: THREE.Object3D, camera: THREE.Camera) => void;

interface Kept {
  rt: THREE.WebGLRenderTarget;
  /** what it is a map of: the lamp and its aim, the shadow's projection, and the still parts (the scene's stamp) */
  at: THREE.Vector3;
  aim: THREE.Vector3;
  proj: THREE.Matrix4;
  stamp: number;
  /** it holds a map drawn for these */
  ok: boolean;
}

type Props = { get(o: object): { __webglFramebuffer?: WebGLFramebuffer } };

export class StillShadows {
  private readonly kept = new Map<THREE.Light, Kept>();
  /** the moving parts, as the children of a root of their own (they stay where they hang in the scene) */
  private readonly root = new THREE.Object3D();
  private readonly noClear = () => {};
  /** the scene's stamp at the last pass: a map is kept only of parts that stood still a frame (see render) */
  private lastStamp = NaN;

  constructor(private readonly r: THREE.WebGLRenderer) {
    this.root.matrixAutoUpdate = false;
    this.root.matrixWorldAutoUpdate = false;
  }

  /**
   * The shadow pass for `lights` (own: three.js's), with `moving` (the posed parts' groups, all of them shown) drawn
   * alone over the map of the rest kept for a lamp as it stands, of the still parts as they were at `stamp`. A lamp
   * with none kept has its map drawn whole, in two steps: the rest, kept, then the moving parts over it. Where the
   * still parts changed since the last pass too (something plays on them), it is drawn whole as three.js does.
   */
  render(own: ShadowPass, lights: THREE.Light[], scene: THREE.Object3D, camera: THREE.Camera, moving: THREE.Object3D[], stamp: number) {
    const r = this.r;
    // (three.js's pass draws only while the renderer's maps are due, and marks them done: each pass here is due)
    const maps = r.shadowMap;
    const pass = (ls: THREE.Light[], what: THREE.Object3D) => {
      maps.needsUpdate = true;
      own(ls, what, camera);
    };
    const steady = stamp === this.lastStamp;
    this.lastStamp = stamp;
    const target = r.getRenderTarget();
    const face = r.getActiveCubeFace();
    const level = r.getActiveMipmapLevel();
    const whole: THREE.Light[] = [];
    try {
      for (const l of lights) {
        const s = (l as THREE.DirectionalLight).shadow;
        if (!s || (!s.autoUpdate && !s.needsUpdate)) continue;
        const map = s.map;
        let k = this.kept.get(l);
        const aim = (l as THREE.DirectionalLight).target?.position;
        const fresh = !!map && !!k && k.ok && k.stamp === stamp && k.at.equals(l.position) && (!aim || k.aim.equals(aim)) && k.proj.equals(s.camera.projectionMatrix) && k.rt.width === map.width && k.rt.height === map.height;
        if (fresh) {
          if (!copyTarget(r, k!.rt, map!)) {
            k!.ok = false;
            whole.push(l);
            continue;
          }
        } else {
          if (!steady || !map) {
            whole.push(l);
            continue;
          }
          // the rest, drawn as three.js draws it, and kept
          const cast: THREE.Object3D[] = [];
          for (const g of moving)
            g.traverse((o) => {
              if (o.castShadow) {
                o.castShadow = false;
                cast.push(o);
              }
            });
          try {
            s.needsUpdate = true;
            pass([l], scene);
          } finally {
            for (const o of cast) o.castShadow = true;
          }
          if (!k || k.rt.width !== map.width || k.rt.height !== map.height) {
            k?.rt.dispose();
            k = { rt: new THREE.WebGLRenderTarget(map.width, map.height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }), at: new THREE.Vector3(), aim: new THREE.Vector3(), proj: new THREE.Matrix4(), stamp: NaN, ok: false };
            k.rt.texture.name = `${l.name}.stillShadowMap`;
            this.kept.set(l, k);
          }
          k.ok = copyTarget(r, map, k.rt);
          k.at.copy(l.position);
          if (aim) k.aim.copy(aim);
          k.proj.copy(s.camera.projectionMatrix);
          k.stamp = stamp;
        }
        // the moving parts over it (the pass clears the map first: not this time)
        this.root.children = moving;
        const clear = r.clear;
        r.clear = this.noClear;
        try {
          s.needsUpdate = true;
          pass([l], this.root);
        } finally {
          r.clear = clear;
          this.root.children = [];
        }
      }
    } finally {
      r.setRenderTarget(target, face, level);
    }
    if (whole.length) pass(whole, scene);
    maps.needsUpdate = false;
  }

  /** Nothing is posed now: the maps kept are of nothing that will be drawn again. */
  forget() {
    for (const k of this.kept.values()) k.ok = false;
    this.lastStamp = NaN;
  }

  dispose() {
    for (const k of this.kept.values()) k.rt.dispose();
    this.kept.clear();
  }
}

/** Copy a render target's colour and depth into another of the same size and kind (a shadow map's). */
export function copyTarget(r: THREE.WebGLRenderer, from: THREE.WebGLRenderTarget, to: THREE.WebGLRenderTarget): boolean {
  const gl = r.getContext();
  if (!(typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext)) return false;
  // (set as the target, each has its framebuffer made if it had none)
  r.setRenderTarget(from);
  r.setRenderTarget(to);
  const props = r.properties as unknown as Props;
  const a = props.get(from).__webglFramebuffer;
  const b = props.get(to).__webglFramebuffer;
  if (!a || !b) return false;
  r.state.bindFramebuffer(gl.READ_FRAMEBUFFER, a);
  r.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, b);
  // (a scissor would cut the copy short; setting a target puts the scissor back as that target has it)
  r.state.setScissorTest(false);
  gl.blitFramebuffer(0, 0, from.width, from.height, 0, 0, to.width, to.height, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);
  r.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  return true;
}
