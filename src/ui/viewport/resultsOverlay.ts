// Draws a structural analysis result on the model: a banded colour map of
// the chosen field on the real CAD surface, the deformed shape (exaggerated,
// optionally animated between unloaded and loaded), a ghost of the original
// outline, load arrows, support markers and labelled hot spots. Parts the
// analysed ones carry (a number clicked into a bracket) move with them. Plugs
// into the scene through SceneOverlay and knows nothing else about it.

import * as THREE from "three";
import type { StructuralResult } from "../../analysis/fe/structural";
import { sampleVolume, type ResultVolume } from "../../analysis/fe/volume";
import { lifeT, safetyT, type ScaleMode } from "../../analysis/colormap";
import { degC } from "../../analysis/thermalSummary";
import type { ResultField } from "../../analysis/runtime";
import type { SceneOverlay } from "./scene";
import { fmtNum } from "../../lang/values";
import type { Theme } from "../../app/theme";
import type { Follower, RigidMotion } from "../../analysis/carried";

export interface OverlayConfig {
  field: ResultField;
  /** displacement multiplier applied to the shape (1 = true scale) */
  scale: number;
  animate: boolean;
  safetyTarget: number;
  /** a natural frequency's mode shape to draw swinging (index into result.modal.modes), instead of the static result */
  mode?: number | null;
  /** the colour scale's span in place of the result's own: two results side by side on one scale */
  range?: [number, number];
}

/** Parts the analysed ones carry, and how to move them in the scene (null: back where they were). */
export interface Carried {
  followers: Follower[];
  pose(motions: Map<string, THREE.Matrix4> | null): void;
}

export interface ProbeHit {
  value: number;
  field: ResultField;
  part: string;
  point: THREE.Vector3;
}

// Marker and label colours. The light theme's backdrop is pale, so its markers
// are deeper and its labels sit on white instead of near-black.
const LOOK = {
  dark: {
    load: 0xffb454,
    gravity: 0xc792ff,
    support: 0x4fd1c5,
    ghost: 0x8fa8ff,
    ghostOpacity: 0.22,
    spots: [0xffffff, 0xdde3f0],
    pill: "rgba(10, 13, 19, 0.82)",
    text: { load: "#ffb454", gravity: "#c792ff", support: "#4fd1c5", value: "#ffffff" },
  },
  light: {
    load: 0xf08c1a,
    gravity: 0x9358e0,
    support: 0x13a194,
    ghost: 0x4763e6,
    ghostOpacity: 0.32,
    spots: [0x141c30, 0x434c5f],
    pill: "rgba(255, 255, 255, 0.9)",
    text: { load: "#b45f00", gravity: "#7a3fcc", support: "#0b7f75", value: "#141924" },
  },
};
const BANDS = 12;

interface PartMesh {
  mesh: THREE.Mesh;
  ghost: THREE.LineSegments;
  tAttr: THREE.BufferAttribute;
  name: string;
  index: number;
}

/** A fatigue life in words: "4.2e6 cycles", "about 3,000 repeats". */
export function lifeWords(v: number, unit: "cycles" | "repeats"): string {
  if (!Number.isFinite(v)) return "no limit";
  const n = v >= 1e5 ? v.toExponential(1).replace("e+", "e") : fmtNum(v, v < 10 ? 1 : 0);
  return `${n} ${unit === "cycles" ? "cycles" : v === 1 ? "pass of the history" : "passes of the history"}`;
}

export function fieldMode(field: ResultField): ScaleMode {
  return field === "safety" || field === "life" ? "safety" : field === "strain" ? "diverging" : "sequential";
}

/** The value range a field's colour scale spans. */
export function fieldRange(r: StructuralResult, field: ResultField): [number, number] {
  if (field === "stress") return [0, Math.max(r.ranges.stress[1], 1e-9)];
  if (field === "disp") return [0, Math.max(r.ranges.disp[1], 1e-12)];
  if (field === "strain") {
    const a = Math.max(Math.abs(r.ranges.strain[0]), Math.abs(r.ranges.strain[1]), 1e-12);
    return [-a, a];
  }
  if (field === "temp") {
    const [lo, hi] = r.ranges.temp ?? [0, 0];
    return [lo, Math.max(hi, lo + 0.1)];
  }
  if (field === "life") return r.ranges.life ?? [0, 0];
  if (field === "current") return [0, Math.max(r.ranges.current?.[1] ?? 0, 1e-9)];
  return [0, 0];
}

/**
 * One colour scale for two results side by side, so a colour means the same value on both: the span of both together.
 * Safety and fatigue life are drawn on fixed scales already.
 */
export function sharedRange(a: StructuralResult, b: StructuralResult, field: ResultField): [number, number] {
  const [a0, a1] = fieldRange(a, field);
  const [b0, b1] = fieldRange(b, field);
  if (field === "safety" || field === "life") return [a0, a1];
  return [Math.min(a0, b0), Math.max(a1, b1)];
}

/** how faintly the parts a topology shape was cut from stay in view */
export const TOPOLOGY_GHOST = 0.13;

export class ResultsOverlay implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces: Set<string>;
  /** a topology optimisation draws the shape it found inside the parts as designed, which stay faintly in view */
  readonly ghosts?: ReadonlyMap<string, number>;
  private parts: PartMesh[] = [];
  private material: THREE.MeshStandardMaterial;
  /** the lowest and highest the result reaches (world z), for its sweep in */
  private zSpan: [number, number] = [0, 1];
  /** ms of frames drawn so far (at most 50 a frame, so a frame held up by a shader compile slows it rather than skipping it) */
  private sweep: { t: number; dur: number } | null = null;
  private ghostMat: THREE.LineBasicMaterial;
  private uniforms = {
    uScale: { value: 0 },
    /** a new result sweeping up over the model as it lands: the lowest height (world z), how far up it runs, how far the front has got (0 to 1), on */
    uReveal: { value: new THREE.Vector4(0, 0, 0, 0) },
    uMode: { value: 0 },
    uBands: { value: BANDS },
    // a section cut: the face it leaves is coloured by the field inside, read from a 3D texture of the result (the
    // shader only has that code while a cut shows the inside: see KERF_CAP)
    uPlane: { value: new THREE.Vector4(1, 0, 0, 0) },
    uVolT: { value: null as THREE.Data3DTexture | null },
    uVolD: { value: null as THREE.Data3DTexture | null },
    uVolHasD: { value: 0 },
    uVolO: { value: new THREE.Vector3() },
    uVolS: { value: new THREE.Vector3(1, 1, 1) },
    uVolN: { value: new THREE.Vector3(1, 1, 1) },
  };
  /** the result inside the parts as textures: each sample's place on the colour scale, and its displacement */
  private vol: { t: Uint8Array; tTex: THREE.Data3DTexture; dTex: THREE.Data3DTexture | null } | null = null;
  /** the section plane while a section is on (the scene moves it; it is read each frame) */
  private cut: THREE.Plane | null = null;
  private cfg: OverlayConfig = { field: "stress", scale: 1, animate: false, safetyTarget: 2 };
  private t0 = performance.now();
  private markers = new THREE.Group();
  private labels = new THREE.Group();
  private spots: THREE.Sprite[] = [];
  private disposables: { dispose(): void }[] = [];
  private size: number;
  private look: (typeof LOOK)["dark"];

  constructor(
    private result: StructuralResult,
    theme: Theme = "dark",
    private carried?: Carried,
  ) {
    this.look = LOOK[theme];
    this.ghostMat = new THREE.LineBasicMaterial({ color: this.look.ghost, transparent: true, opacity: this.look.ghostOpacity, depthWrite: false });
    this.replaces = result.topology ? new Set() : new Set(result.parts.map((p) => p.id));
    if (result.topology) this.ghosts = new Map(result.parts.map((p) => [p.id, TOPOLOGY_GHOST]));
    const lo = new THREE.Vector3(Infinity, Infinity, Infinity);
    const hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    for (const p of result.parts)
      for (let i = 0; i < p.positions.length; i += 3) {
        lo.min(new THREE.Vector3(p.positions[i], p.positions[i + 1], p.positions[i + 2]));
        hi.max(new THREE.Vector3(p.positions[i], p.positions[i + 1], p.positions[i + 2]));
      }
    this.size = Math.max(hi.distanceTo(lo), 1);

    this.material = new THREE.MeshStandardMaterial({ metalness: 0, roughness: 0.62, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute vec3 aDisp;\nattribute float aT;\nuniform float uScale;\nvarying float vT;\nvarying vec3 vWorldR;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\ntransformed += aDisp * uScale;\nvT = aT;")
        .replace("#include <project_vertex>", "#include <project_vertex>\nvWorldR = (modelMatrix * vec4(transformed, 1.0)).xyz;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float uMode;\nuniform float uBands;\nuniform vec4 uReveal;\nvarying float vT;\n" + GLSL_COLORMAPS + GLSL_CAP)
        .replace(
          "vec4 diffuseColor = vec4( diffuse, opacity );",
          // ahead of a new result's front the model is still plain grey; a bright line runs up where the colours arrive
          "vec4 diffuseColor = vec4( kerfResultColor(vT, uMode, uBands, 1.0), opacity );\n" + GLSL_CAP_MAIN + "\nfloat kerfFront = 0.0;\nif (uReveal.w > 0.5) {\n  float kerfAhead = (vWorldR.z - uReveal.x) / max(uReveal.y, 1e-3) - uReveal.z;\n  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42), step(0.0, kerfAhead));\n  kerfFront = 1.0 - smoothstep(0.0, 0.05, abs(kerfAhead));\n}",
        )
        .replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\n#ifdef KERF_CAP\nnormal = normalize(mix(normal, (viewMatrix * vec4(-uPlane.xyz, 0.0)).xyz, kerfCap));\n#endif")
        // the cut face is drawn on the far wall behind it, so that wall's shadows would speckle it: it takes none
        .replace("#include <lights_fragment_begin>", THREE.ShaderChunk.lights_fragment_begin.replaceAll("&& receiveShadow )", "&& receiveShadow && kerfCap < 0.5 )"))
        .replace("vec3 totalEmissiveRadiance = emissive;", "vec3 totalEmissiveRadiance = emissive + diffuseColor.rgb * 0.22 + (diffuseColor.rgb + 0.4) * kerfFront * 1.6;");
    };
    // KERF_CAP is in the material's defines, which three keys its programs by as well
    this.material.customProgramCacheKey = () => "kerf-results-v4";
    this.zSpan = [lo.z, hi.z];
    this.buildVolume();
    this.disposables.push(this.material, this.ghostMat);

    result.parts.forEach((p, index) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(p.positions, 3));
      if (p.normals && p.normals.length === p.positions.length) g.setAttribute("normal", new THREE.BufferAttribute(p.normals, 3));
      else g.computeVertexNormals();
      g.setIndex(new THREE.BufferAttribute(p.indices, 1));
      g.setAttribute("aDisp", new THREE.BufferAttribute(p.disp, 3));
      const tAttr = new THREE.BufferAttribute(new Float32Array(p.stress.length), 1);
      g.setAttribute("aT", tAttr);
      g.computeBoundingSphere();
      const mesh = new THREE.Mesh(g, this.material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.partIndex = index;
      mesh.onBeforeRender = () => this.syncCut();
      const eg = new THREE.EdgesGeometry(g, 28);
      const ghost = new THREE.LineSegments(eg, this.ghostMat);
      ghost.renderOrder = 2;
      this.object.add(mesh, ghost);
      this.parts.push({ mesh, ghost, tAttr, name: p.name, index });
      this.disposables.push(g, eg);
    });

    this.buildMarkers();
    this.object.add(this.markers, this.labels);
    this.configure(this.cfg);
  }

  /** the mode shape drawn, when there is one for every part */
  private modeShown(cfg = this.cfg): number | null {
    const m = cfg.mode;
    return m !== null && m !== undefined && this.result.parts.every((p) => p.modes?.[m]) ? m : null;
  }

  /** how far a mode shape swings: about 6% of the model's size (shapes are scaled so their largest movement is 1) */
  private get modeAmp() {
    return 0.06 * this.size;
  }

  configure(cfg: OverlayConfig) {
    const mode = this.modeShown(cfg);
    const modeChanged = mode !== this.modeShown();
    const rangeChanged = cfg.range?.[0] !== this.cfg.range?.[0] || cfg.range?.[1] !== this.cfg.range?.[1];
    const fieldChanged = cfg.field !== this.cfg.field || cfg.safetyTarget !== this.cfg.safetyTarget || modeChanged || rangeChanged;
    this.cfg = cfg;
    if (modeChanged || !this.filled)
      for (const p of this.parts) p.mesh.geometry.setAttribute("aDisp", new THREE.BufferAttribute(mode !== null ? this.result.parts[p.index].modes![mode] : this.result.parts[p.index].disp, 3));
    this.syncCap();
    if (mode !== null) {
      this.uniforms.uMode.value = 0;
      if (fieldChanged || !this.filled) this.fill();
      this.uniforms.uScale.value = cfg.animate ? this.uniforms.uScale.value : this.modeAmp;
      for (const p of this.parts) p.ghost.visible = true;
      this.placeSpotLabels();
      this.moveCarried();
      return;
    }
    this.uniforms.uMode.value = cfg.field === "safety" || cfg.field === "life" ? 1 : cfg.field === "strain" ? 2 : 0;
    if (fieldChanged || !this.filled) this.fill();
    this.uniforms.uScale.value = cfg.animate ? this.uniforms.uScale.value : cfg.scale;
    if (!cfg.animate) for (const s of this.spots) s.scale.setScalar(s.userData.base);
    for (const p of this.parts) p.ghost.visible = cfg.scale > 0;
    this.placeSpotLabels();
    this.moveCarried();
  }
  private filled = false;
  private posed: { k: number; mode: number | null } | null = null;

  /** carried parts turn and shift with the bit of their host they sit on, by the same scale as the shape drawn */
  private moveCarried() {
    const c = this.carried;
    if (!c?.followers.length) return;
    const k = this.uniforms.uScale.value;
    const mode = this.modeShown();
    if (this.posed && this.posed.k === k && this.posed.mode === mode) return;
    this.posed = { k, mode };
    const out = new Map<string, THREE.Matrix4>();
    for (const f of c.followers) {
      const r = mode !== null ? f.modes[mode] : f.disp;
      if (r && k !== 0) out.set(f.id, rigidMatrix(r, k));
    }
    c.pose(out.size ? out : null);
  }

  /** normalised colour position per vertex for the current field */
  private fill() {
    this.filled = true;
    const r = this.result;
    const [lo, hi] = this.span();
    const mode = this.modeShown();
    for (const p of this.parts) {
      const f = r.parts[p.index];
      const out = p.tAttr.array as Float32Array;
      const shape = mode !== null ? f.modes![mode] : null;
      for (let v = 0; v < out.length; v++) {
        let t: number;
        if (shape) {
          // coloured by how far each point swings in the mode
          out[v] = Math.min(1, Math.hypot(shape[3 * v], shape[3 * v + 1], shape[3 * v + 2]));
          continue;
        }
        if (this.cfg.field === "safety") t = safetyT(f.safety[v], this.cfg.safetyTarget);
        else if (this.cfg.field === "disp") t = Math.hypot(f.disp[3 * v], f.disp[3 * v + 1], f.disp[3 * v + 2]) / hi;
        else if (this.cfg.field === "strain") t = 0.5 + (0.5 * f.strain[v]) / hi;
        else if (this.cfg.field === "temp") t = f.temp ? (f.temp[v] - lo) / (hi - lo) : 0;
        else if (this.cfg.field === "current") t = f.current ? f.current[v] / hi : 0;
        else if (this.cfg.field === "life") t = f.life ? lifeT(f.life[v]) : 1;
        else t = (f.stress[v] - lo) / (hi - lo);
        out[v] = Math.min(1, Math.max(0, t));
      }
      p.tAttr.needsUpdate = true;
    }
    this.fillVolume();
  }

  /** the result inside the parts, as 3D textures for the section's face */
  private buildVolume() {
    const v = this.result.interior;
    if (!v) return;
    const [nx, ny, nz] = v.n;
    const nv = nx * ny * nz;
    const tex = (data: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>, format: THREE.PixelFormat, type: THREE.TextureDataType) => {
      const t = new THREE.Data3DTexture(data, nx, ny, nz);
      t.format = format;
      t.type = type;
      t.minFilter = t.magFilter = THREE.LinearFilter;
      t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
      t.unpackAlignment = 1;
      t.needsUpdate = true;
      this.disposables.push(t);
      return t;
    };
    const t = new Uint8Array(nv);
    const tTex = tex(t, THREE.RedFormat, THREE.UnsignedByteType);
    let dTex: THREE.Data3DTexture | null = null;
    let dMax = 0;
    if (v.disp) {
      // half floats keep about 3 figures and lose tiny numbers, so store each displacement as a share of the largest
      for (let i = 0; i < v.disp.length; i++) dMax = Math.max(dMax, Math.abs(v.disp[i]));
      const h = new Uint16Array(4 * nv);
      if (dMax > 0) for (let q = 0; q < nv; q++) for (let c = 0; c < 3; c++) h[4 * q + c] = THREE.DataUtils.toHalfFloat(v.disp[3 * q + c] / dMax);
      dTex = tex(h, THREE.RGBAFormat, THREE.HalfFloatType);
    }
    this.vol = { t, tTex, dTex };
    const u = this.uniforms;
    u.uVolT.value = tTex;
    u.uVolD.value = dTex;
    u.uVolHasD.value = dTex && dMax > 0 ? dMax : 0;
    u.uVolO.value.set(...v.origin);
    u.uVolS.value.set(...v.step);
    u.uVolN.value.set(nx, ny, nz);
  }

  /** each sample's place on the colour scale of the field on show, as fill() does on the surface */
  private fillVolume() {
    const v = this.result.interior;
    const vol = this.vol;
    if (!v || !vol || this.modeShown() !== null) return;
    const field = this.cfg.field;
    const [lo, hi] = this.span();
    const out = vol.t;
    for (let q = 0; q < out.length; q++) {
      const t = volumeT(v, field, q, lo, hi, this.cfg.safetyTarget);
      out[q] = Math.round(255 * Math.min(1, Math.max(0, t)));
    }
    vol.tTex.needsUpdate = true;
  }

  /** the section plane into the shader, as the scene has moved it */
  private syncCut() {
    const c = this.cut;
    if (c) this.uniforms.uPlane.value.set(c.normal.x, c.normal.y, c.normal.z, c.constant);
  }

  /** The colour scale's span: the one asked for (two results side by side), else the result's own. */
  private span(): [number, number] {
    return this.cfg.range ?? fieldRange(this.result, this.cfg.field);
  }

  /** The field's value at a point inside the parts, undoing the drawn displacement (x = x₀ + scale·d(x₀)). */
  valueInside(x: THREE.Vector3): number | null {
    return this.valueAtRest(this.restPoint(x));
  }

  /** Where a point of the shape as drawn was before the load (x = x₀ + scale·d(x₀)), from the result inside the parts. */
  restPoint(x: THREE.Vector3): THREE.Vector3 {
    const v = this.result.interior;
    const k = this.uniforms.uScale.value;
    let p: [number, number, number] = [x.x, x.y, x.z];
    if (v?.disp && k)
      for (let it = 0; it < 3; it++) {
        const d = [0, 1, 2].map((c) => sampleVolume(v, (q) => v.disp![3 * q + c], p));
        p = [x.x - k * d[0], x.y - k * d[1], x.z - k * d[2]];
      }
    return new THREE.Vector3(...p);
  }

  /** Where a point of the parts before the load is drawn now, with the shape as drawn. */
  drawnPoint(p: THREE.Vector3): THREE.Vector3 {
    const v = this.result.interior;
    const k = this.uniforms.uScale.value;
    if (!v?.disp || !k) return p.clone();
    const at: [number, number, number] = [p.x, p.y, p.z];
    const d = [0, 1, 2].map((c) => sampleVolume(v, (q) => v.disp![3 * q + c], at));
    return new THREE.Vector3(p.x + k * d[0], p.y + k * d[1], p.z + k * d[2]);
  }

  /** Whether the result covers a part (by name): another result's point on a part this one did not analyse has no value here. */
  hasPart(name: string): boolean {
    return this.result.parts.some((p) => p.name === name);
  }

  /** The field's value at a point of the parts before the load; null without the result inside, or well outside it. */
  valueAtRest(x: THREE.Vector3): number | null {
    const v = this.result.interior;
    if (!v) return null;
    const p: [number, number, number] = [x.x, x.y, x.z];
    // more than a sample's spacing outside the samples: not in the parts this result covers
    for (let d = 0; d < 3; d++) if (p[d] < v.origin[d] - v.step[d] || p[d] > v.origin[d] + v.step[d] * v.n[d]) return null;
    const f = this.cfg.field;
    if (f === "disp") {
      if (!v.disp) return null;
      const d = [0, 1, 2].map((c) => sampleVolume(v, (q) => v.disp![3 * q + c], p));
      return Math.hypot(d[0], d[1], d[2]);
    }
    const arr = f === "stress" ? v.stress : f === "strain" ? v.strain : f === "safety" ? v.util : f === "temp" ? v.temp : f === "current" ? v.current : v.life;
    if (!arr) return null;
    const val = sampleVolume(v, (q) => arr[q], p);
    return f === "safety" ? 1 / Math.max(val, 1e-9) : val;
  }

  /** Sweep the result's colours up over the model, as it lands (not with reduced motion). */
  sweepIn(dur = 950) {
    this.sweep = { t: 0, dur };
    const pad = (this.zSpan[1] - this.zSpan[0]) * 0.04 + 0.5;
    this.uniforms.uReveal.value.set(this.zSpan[0] - pad, this.zSpan[1] - this.zSpan[0] + 2 * pad, 0, 1);
  }

  tick(now: number, dt = 0): boolean {
    // the section plane moves as it slides in: marks on the side it cuts away go with it
    let active = this.cut ? this.hideCutMarks() : false;
    if (this.sweep) {
      // back on after a still picture (still)
      this.uniforms.uReveal.value.w = 1;
      this.sweep.t += Math.min(50, Math.max(0, dt * 1000));
      const k = this.sweep.t / this.sweep.dur;
      if (k >= 1) {
        this.sweep = null;
        this.uniforms.uReveal.value.w = 0;
      } else this.uniforms.uReveal.value.z = k <= 0 ? 0 : k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      active = true;
    }
    if (this.modeShown() !== null) {
      // a mode swings both ways about the rest shape
      const target = this.cfg.animate ? this.modeAmp * Math.sin(((now - this.t0) / 1400) * Math.PI * 2) : this.modeAmp;
      active = active || this.cfg.animate || this.uniforms.uScale.value !== target;
      this.uniforms.uScale.value = target;
    } else if (this.cfg.animate && this.cfg.scale > 0) {
      const k = 0.5 - 0.5 * Math.cos(((now - this.t0) / 2400) * Math.PI * 2);
      this.uniforms.uScale.value = this.cfg.scale * k;
      active = true;
    } else if (this.uniforms.uScale.value !== this.cfg.scale) {
      this.uniforms.uScale.value = this.cfg.scale;
      active = true;
    }
    // hot spot rings breathe, only while animation is on (it is off with reduced motion)
    if (this.cfg.animate && this.spots.length) {
      const pulse = 1 + 0.18 * Math.sin(now / 260);
      for (const s of this.spots) s.scale.setScalar(s.userData.base * pulse);
      active = true;
    }
    this.moveCarried();
    return active;
  }

  /** A result still sweeping in jumps to its end (Esc); true when one was. */
  finishArrival(): boolean {
    const was = !!this.sweep;
    this.sweep = null;
    this.uniforms.uReveal.value.w = 0;
    return was;
  }

  still() {
    // the finished look for the picture; a sweep still going carries on next frame
    this.uniforms.uReveal.value.w = 0;
    this.uniforms.uScale.value = this.modeShown() !== null ? this.modeAmp : this.cfg.scale;
    for (const s of this.spots) s.scale.setScalar(s.userData.base);
    this.moveCarried();
  }

  setClipping(planes: THREE.Plane[] | null) {
    this.material.clippingPlanes = planes;
    this.ghostMat.clippingPlanes = planes;
    this.material.needsUpdate = true;
    this.ghostMat.needsUpdate = true;
    this.cut = planes?.[0] ?? null;
    this.syncCap();
    this.syncCut();
    this.clipMarks();
  }

  /** Load arrows and support markers are cut with the model; labels and hot spot rings on the side cut away go. */
  private clipMarks() {
    const planes = this.cut ? [this.cut] : null;
    this.markers.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (!m || o instanceof THREE.Sprite || !!m.clippingPlanes?.length === !!planes) return;
      m.clippingPlanes = planes;
      m.needsUpdate = true;
    });
    this.hideCutMarks();
  }

  /** Labels and rings whose point the section cuts away are hidden (they are drawn over everything); true when any changed. */
  private hideCutMarks(): boolean {
    const c = this.cut;
    let changed = false;
    for (const g of [this.markers, this.labels])
      for (const o of g.children) {
        if (!(o instanceof THREE.Sprite)) continue;
        const show = !c || c.distanceToPoint(o.position) >= -1e-3;
        if (o.visible !== show) changed = true;
        o.visible = show;
      }
    return changed;
  }

  /**
   * The cut face's code goes into the shader only while a section shows the inside of a result that has one. On
   * Direct3D (Windows) the graphics driver took about 6 s to compile the shader with it, long enough for the card to
   * drop the 3D view's drawing context every time a result was shown; without it the shader compiles in a tenth of a
   * second. Switching it on or off makes the material compile again, once per state.
   */
  private syncCap() {
    const on = !!this.cut && !!this.vol && this.modeShown() === null;
    const defines = { ...this.material.defines };
    if (on === "KERF_CAP" in defines) return;
    if (on) defines.KERF_CAP = "";
    else delete defines.KERF_CAP;
    this.material.defines = defines;
    this.material.needsUpdate = true;
  }

  /** whether the shader has the cut face's code (tests) */
  get capCompiled(): boolean {
    return "KERF_CAP" in (this.material.defines ?? {});
  }

  /** The field value under a ray, interpolated inside the triangle hit. */
  probe(ray: THREE.Raycaster, section: THREE.Plane | null): ProbeHit | null {
    // a mode shape has no values of its own to read, only a shape
    if (this.modeShown() !== null) return null;
    const hits = ray.intersectObjects(
      this.parts.map((p) => p.mesh),
      false,
    );
    for (const h of hits) {
      if (section && section.distanceToPoint(h.point) < 0) continue;
      if (!h.face) continue;
      const pi = h.object.userData.partIndex as number;
      const f = this.result.parts[pi];
      // through a section, the first face left is the inside of the far wall: read the cut face, where the ray meets the plane
      if (section && this.result.interior && h.face.normal.dot(ray.ray.direction) > 0) {
        const at = ray.ray.intersectPlane(section, new THREE.Vector3());
        const value = at ? this.valueInside(at) : null;
        if (at && value !== null) return { value, field: this.cfg.field, part: `${f.name}, inside`, point: at };
      }
      const { a, b, c } = h.face;
      const P = f.positions;
      const pa = new THREE.Vector3(P[3 * a], P[3 * a + 1], P[3 * a + 2]);
      const pb = new THREE.Vector3(P[3 * b], P[3 * b + 1], P[3 * b + 2]);
      const pc = new THREE.Vector3(P[3 * c], P[3 * c + 1], P[3 * c + 2]);
      const bary = new THREE.Triangle(pa, pb, pc).getBarycoord(h.point, new THREE.Vector3());
      if (!bary) continue;
      const pick = (arr: Float32Array) => arr[a] * bary.x + arr[b] * bary.y + arr[c] * bary.z;
      let value: number;
      if (this.cfg.field === "disp") {
        const d = (i: number) => Math.hypot(f.disp[3 * i], f.disp[3 * i + 1], f.disp[3 * i + 2]);
        value = d(a) * bary.x + d(b) * bary.y + d(c) * bary.z;
      } else if (this.cfg.field === "safety") {
        // interpolate utilisation, as the solver does, so near-zero stress does not blow up
        const u = (i: number) => 1 / Math.max(f.safety[i], 1e-6);
        value = 1 / Math.max(u(a) * bary.x + u(b) * bary.y + u(c) * bary.z, 1e-9);
      } else if (this.cfg.field === "temp") {
        if (!f.temp) return null;
        value = pick(f.temp);
      } else if (this.cfg.field === "current") {
        if (!f.current) return null;
        value = pick(f.current);
      } else if (this.cfg.field === "life") {
        if (!f.life) return null;
        value = pick(f.life);
      } else value = pick(this.cfg.field === "strain" ? f.strain : f.stress);
      return { value, field: this.cfg.field, part: f.name, point: h.point.clone() };
    }
    return null;
  }

  dispose() {
    if (this.carried?.followers.length) this.carried.pose(null);
    for (const d of this.disposables) d.dispose();
    this.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry && !this.disposables.includes(m.geometry)) m.geometry.dispose();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      if (mat && !Array.isArray(mat) && !this.disposables.includes(mat)) {
        const tex = (mat as THREE.SpriteMaterial).map;
        tex?.dispose();
        mat.dispose();
      }
    });
  }

  // ---------- loads, supports and hot spots ----------

  private buildMarkers() {
    const r = this.result;
    const s = this.size;
    const mk = s * 0.016;
    // supports: small cones pressing into the surface (spheres for rollers)
    const supportLabels = new Set<string>();
    for (const sup of r.supports) {
      // keep markers about two marker-widths apart so a dense zone reads as dots, not a slab
      const keep: number[] = [];
      const seen = new Set<string>();
      const cell = mk * 2.2;
      for (let i = 0; i < sup.markers.length / 6; i++) {
        const k = `${Math.floor(sup.markers[6 * i] / cell)},${Math.floor(sup.markers[6 * i + 1] / cell)},${Math.floor(sup.markers[6 * i + 2] / cell)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        keep.push(i);
      }
      const n = keep.length;
      if (!n) continue;
      // fixed and moved regions press cones into the surface; rollers, pins and springs, which let it move some way, are balls
      const ball = sup.kind === "pin" || sup.kind === "spring" || (!!sup.dir && sup.kind !== "move");
      const geo = ball ? new THREE.SphereGeometry(mk * 0.45, 10, 8) : new THREE.ConeGeometry(mk * 0.5, mk, 10);
      if (!ball) geo.translate(0, -mk / 2, 0); // tip at the origin
      const mat = new THREE.MeshStandardMaterial({ color: this.look.support, emissive: this.look.support, emissiveIntensity: 0.35, roughness: 0.4 });
      const inst = new THREE.InstancedMesh(geo, mat, n);
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, -1, 0);
      for (let i = 0; i < n; i++) {
        const o = 6 * keep[i];
        const pos = new THREE.Vector3(sup.markers[o], sup.markers[o + 1], sup.markers[o + 2]);
        const nrm = new THREE.Vector3(sup.markers[o + 3], sup.markers[o + 4], sup.markers[o + 5]);
        if (nrm.lengthSq() < 1e-9) nrm.set(0, 0, 1);
        nrm.normalize();
        // the cone's tip points along -Y in its own frame: turn it to point into the surface
        q.setFromUnitVectors(up, nrm.clone().negate());
        m.compose(ball ? pos.clone().addScaledVector(nrm, mk * 0.45) : pos, q, new THREE.Vector3(1, 1, 1));
        inst.setMatrixAt(i, m);
      }
      this.markers.add(inst);
      this.disposables.push(geo, mat);
      // one label per kind of support: several screw zones all saying "fixed" only crowd the view
      const text =
        sup.kind === "pin"
          ? `pin${sup.pin?.tight ? " (tight)" : ""}`
          : sup.kind === "spring"
            ? `spring ${sup.spring?.rate !== undefined ? `${fmtNum(sup.spring.rate, 0)} N/mm` : "pad"}`
            : sup.kind === "move"
              ? `moved ${fmtNum(Math.hypot(...(sup.moved ?? [0, 0, 0])), 3)} mm`
              : sup.dir
                ? `roller ${axisName(sup.dir)}`
                : "fixed";
      if (!supportLabels.has(text)) {
        supportLabels.add(text);
        this.label(text, new THREE.Vector3(...sup.at), this.look.text.support, 0.8, false, "left");
      }
    }
    // loads: arrows that end on the loaded surface
    for (const ld of r.loads) {
      const at = new THREE.Vector3(...ld.at);
      if (ld.kind === "torque") {
        this.torqueArrow(at, ld);
        continue;
      }
      const v = new THREE.Vector3(...ld.vector);
      if (v.lengthSq() < 1e-18) continue;
      const dir = v.clone().normalize();
      const len = s * 0.16;
      this.arrow(at.clone().addScaledVector(dir, -len), dir, len, this.look.load);
      const text =
        ld.kind === "pressure"
          ? `${fmtNum(ld.magnitude / Math.max(ld.area, 1e-9), 3)} MPa · ${fmtNum(ld.magnitude, 1)} N`
          : ld.kind === "bearing"
            ? `${fmtNum(ld.magnitude, 1)} N bearing · ${fmtNum(ld.pressure ?? 0, 2)} MPa peak`
            : ld.kind === "air"
              ? `${fmtNum(ld.magnitude, ld.magnitude < 10 ? 2 : 1)} N of air`
              : `${fmtNum(ld.magnitude, 1)} N`;
      this.label(text, at.clone().addScaledVector(dir, -len * 0.6), this.look.text.load, 1);
    }
    // self-weight gets an arrow only when it matters next to the other loads
    const applied = r.loads.reduce((sum, l) => sum + l.magnitude, 0);
    if (r.gravity) {
      const at = new THREE.Vector3(...r.gravity.at);
      const v = new THREE.Vector3(...r.gravity.vector);
      if (v.lengthSq() > 0 && (applied === 0 || v.length() >= 0.05 * applied)) {
        const dir = v.clone().normalize();
        const len = s * 0.12;
        this.arrow(at, dir, len, this.look.gravity);
        this.label(`weight ${fmtNum(v.length(), 2)} N`, at.clone().addScaledVector(dir, len * 1.15), this.look.text.gravity, 0.9);
      }
    }
    // hot spots
    r.hotSpots.forEach((h, i) => {
      const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringTexture(), color: this.look.spots[i === 0 ? 0 : 1], depthTest: false, transparent: true, sizeAttenuation: false }));
      ring.position.set(...h.at);
      ring.userData.base = i === 0 ? 0.05 : 0.038;
      ring.renderOrder = 20;
      this.markers.add(ring);
      this.spots.push(ring);
    });
  }

  private spotLabels: THREE.Sprite[] = [];

  /** labels for the extremes of the field on show */
  private placeSpotLabels() {
    for (const l of this.spotLabels) {
      this.labels.remove(l);
      l.material.map?.dispose();
      l.material.dispose();
    }
    this.spotLabels = [];
    const r = this.result;
    const add = (text: string, at: number[]) => this.spotLabels.push(this.label(text, new THREE.Vector3(at[0], at[1], at[2]), this.look.text.value, 1, true));
    const mode = this.modeShown();
    if (mode !== null) {
      const m = r.modal?.modes[mode];
      const b = r.buckling;
      if (m) add(`moves most here · ${fmtNum(m.freq, m.freq < 100 ? 1 : 0)} Hz`, m.peak.at);
      else if (b?.peaks[mode]) add(`buckles here · ${fmtNum(b.factors[mode], 2)}× the loads`, b.peaks[mode]);
    } else if (this.cfg.field === "temp") {
      if (r.thermal) add(`hottest ${degC(r.thermal.maxTemp.value)}`, r.thermal.maxTemp.at);
    } else if (this.cfg.field === "current") {
      const pk = r.thermal?.currentPeak;
      if (pk && pk.value >= 1.2 * pk.typical) add(`densest ${fmtNum(pk.value, pk.value < 10 ? 2 : 1)} A/mm²`, pk.at);
    } else if (this.cfg.field === "stress") {
      add(`peak ${fmtNum(r.maxStress.value, 1)} MPa`, r.maxStress.at);
    } else if (this.cfg.field === "safety") add(`safety ${fmtNum(r.minSafety.value, 2)}${r.minSafety.mode === "layers" || r.minSafety.mode === "layer fatigue" ? " (layers)" : ""}${r.minSafety.mode === "fatigue" || r.minSafety.mode === "layer fatigue" ? " (fatigue)" : ""}${r.minSafety.mode === "ply" && r.minSafety.ply ? ` (ply ${r.minSafety.ply.index}, ${r.minSafety.ply.angle}°)` : ""}`, r.minSafety.at);
    else if (this.cfg.field === "life") {
      const f = r.fatigue;
      if (f) add(Number.isFinite(f.life.value) ? `shortest life ${lifeWords(f.life.value, f.unit)}` : "no fatigue limit", f.life.at);
    }
    else if (this.cfg.field === "disp") add(`${fmtNum(r.maxDisp.value, 3)} mm`, r.maxDisp.at);
    else add(`${fmtNum(r.maxStrain.value * 100, 3)} % strain`, r.maxStrain.at);
    this.hideCutMarks();
  }

  private arrow(from: THREE.Vector3, dir: THREE.Vector3, len: number, color: number) {
    const head = len * 0.24;
    const shaftGeo = new THREE.CylinderGeometry(len * 0.022, len * 0.022, len - head, 10);
    shaftGeo.translate(0, (len - head) / 2, 0);
    const headGeo = new THREE.ConeGeometry(len * 0.075, head, 16);
    headGeo.translate(0, len - head / 2, 0);
    const mat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.45, roughness: 0.35 });
    const g = new THREE.Group();
    g.add(new THREE.Mesh(shaftGeo, mat), new THREE.Mesh(headGeo, mat));
    g.position.copy(from);
    g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    this.markers.add(g);
    this.disposables.push(shaftGeo, headGeo, mat);
  }

  private torqueArrow(at: THREE.Vector3, ld: StructuralResult["loads"][number]) {
    // counter-clockwise looking down the axis (right-hand rule); a negative torque arrives with its axis flipped
    const ax = new THREE.Vector3(...(ld.axis ?? [0, 0, 1])).normalize();
    const rad = this.size * 0.07;
    const tube = rad * 0.07;
    const arc = Math.PI * 1.5;
    const geo = new THREE.TorusGeometry(rad, tube, 8, 48, arc);
    const head = new THREE.ConeGeometry(tube * 2.6, tube * 7, 14);
    // the cone points along +Y: the counter-clockwise tangent at angle 0, then carried to the arc's end
    head.translate(rad, 0, 0);
    head.rotateZ(arc);
    const mat = new THREE.MeshStandardMaterial({ color: this.look.load, emissive: this.look.load, emissiveIntensity: 0.45, roughness: 0.35 });
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, mat), new THREE.Mesh(head, mat));
    g.position.copy(at);
    g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), ax);
    this.markers.add(g);
    this.disposables.push(geo, head, mat);
    this.label(`${fmtNum(ld.magnitude / 1000, 3)} N·m`, at.clone().add(new THREE.Vector3(rad, rad, 0).applyQuaternion(g.quaternion)), this.look.text.load, 1);
  }

  /** a flat label that keeps its size on screen; it sits to the right of its point, or the left so support labels and result labels don't cover each other */
  private label(text: string, at: THREE.Vector3, color: string, weight: number, strong = false, side: "right" | "left" = "right"): THREE.Sprite {
    const dpr = 2;
    const font = `${strong ? 600 : 500} ${12 * dpr}px 'IBM Plex Mono', ui-monospace, monospace`;
    const c = document.createElement("canvas");
    const ctx = c.getContext("2d")!;
    ctx.font = font;
    const w = Math.ceil(ctx.measureText(text).width) + 14 * dpr;
    const h = 22 * dpr;
    c.width = w;
    c.height = h;
    ctx.font = font;
    ctx.fillStyle = this.look.pill;
    roundRect(ctx, 0.5, 0.5, w - 1, h - 1, 6 * dpr);
    ctx.fill();
    ctx.strokeStyle = color + "66";
    ctx.lineWidth = dpr;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.fillText(text, 7 * dpr, h / 2 + dpr);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false, opacity: weight }));
    const hgt = 0.025;
    sp.scale.set((hgt * w) / h, hgt, 1);
    sp.center.set(side === "right" ? -0.08 : 1.08, -0.35);
    sp.position.copy(at);
    sp.renderOrder = 30;
    this.labels.add(sp);
    return sp;
  }
}

/** A carried part's motion at scale k: turned by k·|w| about w through c, then shifted by k·t. */
function rigidMatrix(r: RigidMotion, k: number): THREE.Matrix4 {
  const w = new THREE.Vector3(...r.w);
  const m = new THREE.Matrix4().makeTranslation(r.c[0] + k * r.t[0], r.c[1] + k * r.t[1], r.c[2] + k * r.t[2]);
  const a = k * w.length();
  if (Math.abs(a) > 1e-12) m.multiply(new THREE.Matrix4().makeRotationAxis(w.normalize(), a));
  return m.multiply(new THREE.Matrix4().makeTranslation(-r.c[0], -r.c[1], -r.c[2]));
}

function axisName(d: number[]): string {
  const k = d.findIndex((v) => Math.abs(v) > 0.5);
  return k >= 0 ? "XYZ"[k] : "";
}

let ringTex: THREE.Texture | null = null;
function ringTexture(): THREE.Texture {
  // shared across overlays; never disposed with one
  if (ringTex) return ringTex.clone();
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const ctx = c.getContext("2d")!;
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.arc(64, 64, 50, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(64, 64, 60, 0, Math.PI * 2);
  ctx.stroke();
  ringTex = new THREE.CanvasTexture(c);
  return ringTex.clone();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** A sample's place on the colour scale of a field, as the surface's fill() works it out. */
function volumeT(v: ResultVolume, field: ResultField, q: number, lo: number, hi: number, target: number): number {
  switch (field) {
    case "safety":
      return v.util ? safetyT(1 / Math.max(v.util[q], 1e-9), target) : 1;
    case "disp":
      return v.disp ? Math.hypot(v.disp[3 * q], v.disp[3 * q + 1], v.disp[3 * q + 2]) / hi : 0;
    case "strain":
      return v.strain ? 0.5 + (0.5 * v.strain[q]) / hi : 0.5;
    case "temp":
      return v.temp ? (v.temp[q] - lo) / (hi - lo) : 0;
    case "current":
      return v.current ? v.current[q] / hi : 0;
    case "life":
      return v.life ? lifeT(v.life[q]) : 1;
    default:
      return v.stress ? (v.stress[q] - lo) / (hi - lo) : 0;
  }
}

// The face a section cut leaves: a back face seen through the cut is coloured by the field where the view ray meets
// the plane, read from the result's 3D texture after undoing the drawn displacement, and lit as the flat cut face.
// Only compiled in while a section shows the inside (KERF_CAP), and written without branches, early returns or
// derivatives (textureLod, a fixed three steps): Direct3D's shader compiler takes seconds over each of those.
const GLSL_CAP = /* glsl */ `
varying vec3 vWorldR;
#ifdef KERF_CAP
uniform vec4 uPlane;
uniform highp sampler3D uVolT;
uniform highp sampler3D uVolD;
uniform float uVolHasD; // the largest displacement, which the texture's values are shares of (0 when none)
uniform vec3 uVolO;
uniform vec3 uVolS;
uniform vec3 uVolN;
uniform float uScale;
vec3 kerfVolUV(vec3 x) { return ((x - uVolO) / uVolS + 0.5) / uVolN; }
vec3 kerfCapColor() {
  vec3 ray = vWorldR - cameraPosition;
  float den = dot(uPlane.xyz, ray);
  den = abs(den) < 1e-9 ? 1e-9 : den;
  vec3 xp = cameraPosition - ((dot(uPlane.xyz, cameraPosition) + uPlane.w) / den) * ray;
  vec3 k = vec3(uScale * uVolHasD);
  vec3 x0 = xp - k * textureLod(uVolD, kerfVolUV(xp), 0.0).xyz;
  x0 = xp - k * textureLod(uVolD, kerfVolUV(x0), 0.0).xyz;
  x0 = xp - k * textureLod(uVolD, kerfVolUV(x0), 0.0).xyz;
  return kerfResultColor(textureLod(uVolT, kerfVolUV(x0), 0.0).r, uMode, uBands, 0.0);
}
#endif
`;

// In main(): kerfCap is 1 on a back face seen through the cut (then coloured by the field inside), else 0. Without the
// cut's code (no section, or a result with no inside to show: beams, shells), a back face (the inside of a tube's wall
// seen through a section) keeps the field's colour, darker.
const GLSL_CAP_MAIN = /* glsl */ `
float kerfCap = 0.0;
#ifdef KERF_CAP
kerfCap = gl_FrontFacing ? 0.0 : 1.0;
diffuseColor.rgb = mix(diffuseColor.rgb, kerfCapColor(), kerfCap);
#else
diffuseColor.rgb = gl_FrontFacing ? diffuseColor.rgb : diffuseColor.rgb * 0.45;
#endif
`;

// GLSL copies of src/analysis/colormap.ts; colours are converted to linear for lighting
const GLSL_COLORMAPS = /* glsl */ `
vec3 kerfToLinear(vec3 c) { return pow(c, vec3(2.2)); }
vec3 kerfTurbo(float x) {
  x = clamp(x, 0.0, 1.0);
  vec4 v4 = vec4(1.0, x, x * x, x * x * x);
  vec2 v2 = v4.zw * v4.z;
  return clamp(vec3(
    dot(v4, vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2(-152.94239396, 59.28637943)),
    dot(v4, vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2(4.27729857, 2.82956604)),
    dot(v4, vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2(-89.90310912, 27.34824973))
  ), 0.0, 1.0);
}
vec3 kerfSafety(float t) {
  if (t < 0.25) return mix(vec3(0.557, 0.043, 0.149), vec3(1.0, 0.302, 0.369), t / 0.25);
  if (t < 0.5) return mix(vec3(1.0, 0.541, 0.239), vec3(1.0, 0.824, 0.369), (t - 0.25) / 0.25);
  return mix(vec3(0.239, 0.863, 0.592), vec3(0.157, 0.659, 0.784), min(1.0, (t - 0.5) / 0.5));
}
vec3 kerfDiverging(float t) {
  vec3 neg = vec3(0.231, 0.424, 1.0), mid = vec3(0.91, 0.925, 0.961), pos = vec3(1.0, 0.302, 0.369);
  return t < 0.5 ? mix(neg, mid, t / 0.5) : mix(mid, pos, min(1.0, (t - 0.5) / 0.5));
}
vec3 kerfMap(float t, float mode) {
  if (mode > 1.5) return kerfDiverging(t);
  if (mode > 0.5) return kerfSafety(t);
  return kerfTurbo(t);
}
// lines: 1 draws thin contour lines between the bands (they need the screen derivative of t), 0 leaves them out
vec3 kerfResultColor(float t, float mode, float bands, float lines) {
  t = clamp(t, 0.0, 1.0);
  vec3 c;
  if (mode > 0.5 && mode < 1.5) {
    c = kerfMap(t, mode);
  } else {
    float tb = (floor(min(t, 0.9999) * bands) + 0.5) / bands;
    c = mix(kerfMap(t, mode), kerfMap(tb, mode), 0.7);
    if (lines > 0.5) {
      float f = fract(t * bands);
      float w = fwidth(t * bands);
      float line = 1.0 - smoothstep(0.0, w * 1.3, min(f, 1.0 - f));
      c *= 1.0 - 0.28 * line;
    }
  }
  return kerfToLinear(c);
}
`;
