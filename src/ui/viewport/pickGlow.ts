// Picked and hovered edges, faces and corners drawn on the model in the 3D view: an edge as a line a few pixels wide
// with a soft glow round it, a face tinted with its outline lit, a corner as a ring. They are part of the scene's own
// picture (a SceneOverlay), so they keep up with the view at the screen's rate, sit on the model (hidden behind what
// is in front of them), and fade in and out. The edges a fillet on a hovered edge would run on to show faintly.

import * as THREE from "three";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { SceneOverlay } from "./scene";
import { cssSize } from "./cssSize";

/** hover: under the pointer; pick: picked; chain: what a fillet would run on to; fail: at fault, pulsing red */
export type GlowState = "hover" | "pick" | "chain" | "fail";

/** What to draw for one part in one state, in the part's own frame. */
export interface GlowGroup {
  key: string;
  /** the part's mesh, whose place it follows */
  mesh: THREE.Mesh;
  state: GlowState;
  /** edges: pairs of points */
  lines?: Float32Array;
  /** faces: their triangles, nine numbers each, and their outlines as pairs of points */
  tris?: Float32Array;
  outline?: Float32Array;
  /** corners */
  points?: Float32Array;
}

export interface GlowColors {
  hover: number;
  pick: number;
  fail: number;
  /** a light backdrop, where a glow that adds light would not show: halos are laid on instead */
  light?: boolean;
}

/**
 * How far lines and dots are drawn towards the eye, so that what lies on a face is not lost in it: a share of their
 * distance from the eye in a perspective view (along the eye's ray, so they stay on the same pixels), mm in a flat
 * one. (A step in clip space would not do: there the same step is a few mm near the eye and many cm a little way
 * off.)
 */
const LIFT = 0.002;
const FLAT_LIFT = 0.05;
const LIFT_GLSL = (v: string) =>
  `if (isPerspectiveMatrix(projectionMatrix)) ${v}.xyz *= ${(1 - LIFT).toFixed(5)}; else ${v}.z += ${FLAT_LIFT.toFixed(3)};`;
const WHITE = new THREE.Color(0xffffff);
const FADE_IN = 90;
const FADE_OUT = 140;

/** A line material a set number of screen pixels wide, drawn a hair towards the eye. */
function lineMaterial(width: number, additive: boolean): LineMaterial {
  const m = new LineMaterial({ color: 0xffffff, linewidth: width, worldUnits: false, transparent: true, depthTest: true, depthWrite: false });
  if (additive) m.blending = THREE.AdditiveBlending;
  m.onBeforeCompile = (s) => {
    const at = "vec4 end = modelViewMatrix * vec4( instanceEnd, 1.0 );";
    s.vertexShader = s.vertexShader.replace(at, `${at}\n${LIFT_GLSL("start")}\n${LIFT_GLSL("end")}`);
  };
  m.customProgramCacheKey = () => "kerf-lifted-line-2";
  return m;
}

const DOT_VERT = /* glsl */ `
#include <common>
uniform float uSize;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  ${LIFT_GLSL("mv")}
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize;
}`;
const DOT_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
void main() {
  float r = length(gl_PointCoord * 2.0 - 1.0);
  if (r > 1.0) discard;
  float ring = smoothstep(0.5, 0.66, r) * (1.0 - smoothstep(0.86, 1.0, r));
  gl_FragColor = vec4(uColor, uAlpha * max(ring, 0.4 * (1.0 - r)));
}`;

/** Whether the object and all it sits in are shown. */
function shown(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (!p.visible) return false;
  return true;
}

interface Drawn {
  group: GlowGroup;
  root: THREE.Group;
  /** what each piece's full opacity is, by state */
  parts: { obj: THREE.Object3D; mat: THREE.Material & { opacity: number }; alpha: number; halo?: boolean; core?: boolean }[];
  geos: (THREE.BufferGeometry | LineSegmentsGeometry)[];
  amt: number;
  going: boolean;
}

export class PickGlow implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces: ReadonlySet<string> = new Set();
  private drawn = new Map<string, Drawn>();
  private colors: GlowColors = { hover: 0x9fb2ff, pick: 0x4fd1c5, fail: 0xff4d5e };
  private size = new THREE.Vector2(1, 1);
  private last = 0;

  constructor(private view: { canvas: HTMLCanvasElement; invalidate(): void; pixelRatio(): number }) {
    this.object.name = "picked edges and faces";
  }

  setColors(c: GlowColors) {
    if (c.hover === this.colors.hover && c.pick === this.colors.pick && c.fail === this.colors.fail && !!c.light === !!this.colors.light) return;
    this.colors = c;
    for (const d of this.drawn.values()) this.paint(d);
    this.view.invalidate();
  }

  /**
   * What to show: groups kept by key (the same arrays: nothing is made again), new ones fade in, the rest fade out.
   */
  set(groups: readonly GlowGroup[]) {
    const keep = new Set<string>();
    for (const g of groups) {
      keep.add(g.key);
      const d = this.drawn.get(g.key);
      if (d && d.group.lines === g.lines && d.group.tris === g.tris && d.group.points === g.points && d.group.outline === g.outline && d.group.mesh === g.mesh) {
        d.going = false;
        if (d.group.state !== g.state) {
          d.group = g;
          this.paint(d);
        }
        continue;
      }
      if (d) this.drop(d);
      this.drawn.set(g.key, this.make(g));
    }
    for (const d of this.drawn.values()) if (!keep.has(d.group.key)) d.going = true;
    this.view.invalidate();
  }

  private make(g: GlowGroup): Drawn {
    const root = new THREE.Group();
    root.matrixAutoUpdate = false;
    const d: Drawn = { group: g, root, parts: [], geos: [], amt: 0, going: false };
    const strong = g.state !== "chain";
    const lines = (pairs: Float32Array, core: number, halo: number, coreAlpha: number, haloAlpha: number) => {
      if (pairs.length < 6) return;
      const geo = new LineSegmentsGeometry().setPositions(pairs);
      d.geos.push(geo);
      if (halo > 0) {
        const m = lineMaterial(halo, true);
        const o = new LineSegments2(geo, m);
        o.renderOrder = 870;
        root.add(o);
        d.parts.push({ obj: o, mat: m, alpha: haloAlpha, halo: true });
      }
      const m = lineMaterial(core, false);
      const o = new LineSegments2(geo, m);
      o.renderOrder = 872;
      root.add(o);
      d.parts.push({ obj: o, mat: m, alpha: coreAlpha, core: g.state !== "chain" });
    };
    if (g.tris && g.tris.length >= 9) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(g.tris, 3));
      d.geos.push(geo);
      const m = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthTest: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
      // drawn a hair towards the eye, so that it is not lost in the face it lies on
      Object.assign(m, { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
      const o = new THREE.Mesh(geo, m);
      o.renderOrder = 868;
      root.add(o);
      d.parts.push({ obj: o, mat: m, alpha: g.state === "hover" ? 0.2 : g.state === "chain" ? 0.1 : 0.26 });
    }
    if (g.outline) lines(g.outline, strong ? 1.6 : 1.2, 0, strong ? 0.9 : 0.45, 0);
    if (g.lines) lines(g.lines, strong ? 2.8 : 1.6, strong ? 10 : 0, strong ? 1 : 0.5, 0.3);
    if (g.points && g.points.length >= 3) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(g.points, 3));
      d.geos.push(geo);
      const uniforms = { uColor: { value: new THREE.Color() }, uAlpha: { value: 1 }, uSize: { value: 14 } };
      const m = new THREE.ShaderMaterial({ vertexShader: DOT_VERT, fragmentShader: DOT_FRAG, uniforms, transparent: true, depthTest: true, depthWrite: false });
      const o = new THREE.Points(geo, m);
      o.renderOrder = 874;
      root.add(o);
      d.parts.push({ obj: o, mat: m as unknown as THREE.Material & { opacity: number }, alpha: 1 });
    }
    for (const p of d.parts) p.obj.frustumCulled = false;
    this.object.add(root);
    this.paint(d);
    return d;
  }

  /** Colours for the group's state: on a dark backdrop a line's core is lit nearly white, its halo in the colour. */
  private paint(d: Drawn) {
    const c = this.colors;
    const s = d.group.state;
    const col = new THREE.Color(s === "pick" ? c.pick : s === "fail" ? c.fail : c.hover);
    const lit = c.light ? col : col.clone().lerp(WHITE, 0.45);
    for (const p of d.parts) {
      const m = p.mat as THREE.Material & { color?: THREE.Color; uniforms?: Record<string, THREE.IUniform> };
      const use = p.core ? lit : col;
      if (m.uniforms?.uColor) (m.uniforms.uColor.value as THREE.Color).copy(use);
      else m.color?.copy(use);
      if (p.halo) m.blending = c.light ? THREE.NormalBlending : THREE.AdditiveBlending;
    }
  }

  private drop(d: Drawn) {
    this.object.remove(d.root);
    for (const g of d.geos) g.dispose();
    for (const p of d.parts) p.mat.dispose();
    this.drawn.delete(d.group.key);
  }

  tick(now: number): boolean {
    const dt = this.last ? Math.min(100, now - this.last) : 16;
    this.last = now;
    const css = cssSize(this.view.canvas);
    this.size.set(css.w || 1, css.h || 1);
    const ratio = this.view.pixelRatio();
    let busy = false;
    const pulse = 0.55 + 0.45 * Math.sin(now / 140);
    for (const d of [...this.drawn.values()]) {
      d.amt = d.going ? Math.max(0, d.amt - dt / FADE_OUT) : Math.min(1, d.amt + dt / FADE_IN);
      if (d.going && d.amt <= 0) {
        this.drop(d);
        continue;
      }
      if (d.amt > 0 && d.amt < 1) busy = true;
      const mesh = d.group.mesh;
      mesh.updateWorldMatrix(true, false);
      d.root.matrix.copy(mesh.matrixWorld);
      d.root.matrixWorld.copy(mesh.matrixWorld);
      d.root.visible = shown(mesh);
      const fail = d.group.state === "fail";
      if (fail) busy = true;
      const k = d.amt * d.amt * (3 - 2 * d.amt) * (fail ? pulse : 1);
      for (const p of d.parts) {
        const m = p.mat as THREE.Material & { opacity: number; uniforms?: Record<string, THREE.IUniform>; resolution?: THREE.Vector2 };
        if (m instanceof LineMaterial) m.resolution.copy(this.size);
        if (m.uniforms?.uAlpha) {
          m.uniforms.uAlpha.value = p.alpha * k;
          m.uniforms.uSize.value = 14 * ratio;
        } else m.opacity = p.alpha * k;
      }
    }
    this.object.visible = this.drawn.size > 0;
    return busy;
  }

  dispose() {
    for (const d of [...this.drawn.values()]) this.drop(d);
  }
}
