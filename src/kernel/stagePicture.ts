// The feature tree's pictures: a small drawing of a part as it is after one step, with the faces that step made
// picked out in the colour the 3D view lights changes with. Drawn here in a few milliseconds from the coarse mesh
// the kernel keeps for the step (kernel/stages.ts), so a long tree costs no graphics context and no shader: each
// triangle is filled into a depth buffer at twice the size, softly lit, outlined where the part's outline and its
// folds are, and the picture is averaged down. Every step of one part is drawn from the same corner, at the same
// scale, chosen so that what the steps made faces the eye (bestCorner), so the pictures read as one build.

import type { V3 } from "./recipe";

export interface ThumbMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** indices from here on are the triangles of the faces the step made */
  changedFrom: number;
  /** the part's edges as line segments (pairs of points), drawn as thin lines where they show */
  edges?: Float32Array;
}

export interface ThumbLook {
  /** the part's colour, each 0 to 1 */
  base: [number, number, number];
  /** what the step made */
  accent: [number, number, number];
  /** outlines */
  ink: [number, number, number];
  /** pick out what the step made (not for a part's first step: all of it is new) */
  mark: boolean;
}

/** From the part toward the eye, and the box (part coordinates) every picture of the part fits. */
export interface ThumbFrame {
  dir: V3;
  box: [V3, V3];
}

const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The eight corners a part is seen from, the four from above first (Z is up). */
export const CORNERS: V3[] = [
  norm([1, -1, 0.85]),
  norm([-1, -1, 0.85]),
  norm([1, 1, 0.85]),
  norm([-1, 1, 0.85]),
  norm([1, -1, -0.85]),
  norm([-1, -1, -0.85]),
  norm([1, 1, -0.85]),
  norm([-1, 1, -0.85]),
];

/** Screen axes for a view from `dir`: right and up on the picture, Z up in the world where it can be. */
export function basis(dir: V3): { right: V3; up: V3; eye: V3 } {
  const eye = norm(dir);
  const worldUp: V3 = Math.abs(eye[2]) > 0.98 ? [0, 1, 0] : [0, 0, 1];
  const right = norm(cross(worldUp, eye));
  const up = cross(eye, right);
  return { right, up, eye };
}

export const hexRgb = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return [0.6, 0.64, 0.68];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

interface Raster {
  w: number;
  h: number;
  depth: Float32Array;
  /** 0 nothing, 1 the part, 2 what the step made */
  cls: Uint8Array;
  shade: Float32Array;
  /** what the step made lies here, seen or hidden behind the rest (a shell's inside, a pocket underneath) */
  ghost: Uint8Array;
  /** an edge of the part shows here */
  line: Uint8Array;
}

/**
 * Fill the mesh into buffers w × h: depth (larger is nearer), what each pixel shows and how lit it is. `lit` false
 * skips the lighting (counting what shows from a corner only needs the classes).
 */
function raster(mesh: ThumbMesh, frame: ThumbFrame, w: number, h: number, lit: boolean, margin = 0.08): Raster {
  const { right, up, eye } = basis(frame.dir);
  const [lo, hi] = frame.box;
  // fit the box's outline as the view sees it
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (let k = 0; k < 8; k++) {
    const c: V3 = [k & 1 ? hi[0] : lo[0], k & 2 ? hi[1] : lo[1], k & 4 ? hi[2] : lo[2]];
    const x = dot(c, right),
      y = dot(c, up);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const s = Math.min((w * (1 - 2 * margin)) / Math.max(x1 - x0, 1e-6), (h * (1 - 2 * margin)) / Math.max(y1 - y0, 1e-6));
  const cx = (x0 + x1) / 2,
    cy = (y0 + y1) / 2;
  const P = mesh.positions,
    N = mesh.normals;
  const nv = P.length / 3;
  const sx = new Float32Array(nv),
    sy = new Float32Array(nv),
    sz = new Float32Array(nv),
    facing = new Float32Array(nv),
    light = lit ? new Float32Array(nv) : null;
  // a key light from the upper left, a weaker fill from the right, and a rim where the surface turns away
  const key = norm([right[0] * -0.5 + up[0] * 0.75 + eye[0] * 0.55, right[1] * -0.5 + up[1] * 0.75 + eye[1] * 0.55, right[2] * -0.5 + up[2] * 0.75 + eye[2] * 0.55]);
  const fill = norm([right[0] * 0.7 - up[0] * 0.15 + eye[0] * 0.5, right[1] * 0.7 - up[1] * 0.15 + eye[1] * 0.5, right[2] * 0.7 - up[2] * 0.15 + eye[2] * 0.5]);
  const toX = (x: number, y: number, z: number) => (x * right[0] + y * right[1] + z * right[2] - cx) * s + w / 2;
  const toY = (x: number, y: number, z: number) => h / 2 - (x * up[0] + y * up[1] + z * up[2] - cy) * s;
  const toZ = (x: number, y: number, z: number) => x * eye[0] + y * eye[1] + z * eye[2];
  for (let i = 0; i < nv; i++) {
    const px = P[i * 3],
      py = P[i * 3 + 1],
      pz = P[i * 3 + 2];
    sx[i] = toX(px, py, pz);
    sy[i] = toY(px, py, pz);
    sz[i] = toZ(px, py, pz);
    const n: V3 = [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]];
    const f = dot(n, eye);
    facing[i] = f;
    if (light) {
      const k = 0.5 + 0.5 * dot(n, key);
      const fl = Math.max(0, dot(n, fill));
      const rim = Math.pow(1 - Math.max(0, f), 3);
      light[i] = 0.3 + 0.62 * k * k + 0.16 * fl + 0.22 * rim;
    }
  }
  const depth = new Float32Array(w * h).fill(-Infinity);
  const cls = new Uint8Array(w * h);
  const shade = new Float32Array(lit ? w * h : 0);
  const ghost = new Uint8Array(lit ? w * h : 0);
  const line = new Uint8Array(lit ? w * h : 0);
  const I = mesh.indices;
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t],
      b = I[t + 1],
      c = I[t + 2];
    const made = t >= mesh.changedFrom;
    // turned away from the eye on all three corners: behind the part's front, never seen (what the step made is
    // still drawn faintly through the part, so it is drawn into the ghost)
    const away = facing[a] < -0.05 && facing[b] < -0.05 && facing[c] < -0.05;
    if (away && !(made && lit)) continue;
    const ax = sx[a],
      ay = sy[a],
      bx = sx[b],
      by = sy[b],
      qx = sx[c],
      qy = sy[c];
    const area = (bx - ax) * (qy - ay) - (qx - ax) * (by - ay);
    if (Math.abs(area) < 1e-9) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, qx))),
      maxX = Math.min(w - 1, Math.ceil(Math.max(ax, bx, qx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, qy))),
      maxY = Math.min(h - 1, Math.ceil(Math.max(ay, by, qy)));
    if (minX > maxX || minY > maxY) continue;
    const kind = t >= mesh.changedFrom ? 2 : 1;
    const inv = 1 / area;
    const za = sz[a],
      zb = sz[b],
      zc = sz[c];
    const la = light ? light[a] : 0,
      lb = light ? light[b] : 0,
      lc = light ? light[c] : 0;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        // barycentric weights; all three the same sign (either winding) means inside
        const w0 = ((bx - px) * (qy - py) - (qx - px) * (by - py)) * inv;
        const w1 = ((qx - px) * (ay - py) - (ax - px) * (qy - py)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const i = y * w + x;
        if (made && lit) ghost[i] = 1;
        if (away) continue;
        const z = w0 * za + w1 * zb + w2 * zc;
        if (z <= depth[i]) continue;
        depth[i] = z;
        cls[i] = kind;
        if (lit) shade[i] = w0 * la + w1 * lb + w2 * lc;
      }
    }
  }
  // the part's edges, where they are in front (a little allowance: an edge lies on the faces it bounds)
  const E = lit ? mesh.edges : undefined;
  if (E) {
    const bias = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 0.006;
    for (let k = 0; k + 5 < E.length; k += 6) {
      const x0 = toX(E[k], E[k + 1], E[k + 2]),
        y0 = toY(E[k], E[k + 1], E[k + 2]),
        z0 = toZ(E[k], E[k + 1], E[k + 2]);
      const x1 = toX(E[k + 3], E[k + 4], E[k + 5]),
        y1 = toY(E[k + 3], E[k + 4], E[k + 5]),
        z1 = toZ(E[k + 3], E[k + 4], E[k + 5]);
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
      // two pixels wide across the line, so it holds up when the picture is averaged down
      const wide = Math.abs(x1 - x0) > Math.abs(y1 - y0) ? w : 1;
      for (let j = 0; j <= n; j++) {
        const f = j / n;
        const x = Math.floor(x0 + (x1 - x0) * f),
          y = Math.floor(y0 + (y1 - y0) * f);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const z = z0 + (z1 - z0) * f;
        const i = y * w + x;
        if (cls[i] && z >= depth[i] - bias) {
          line[i] = 1;
          const i2 = i + wide;
          if (i2 < w * h && cls[i2] && z >= depth[i2] - bias) line[i2] = 1;
        }
      }
    }
  }
  return { w, h, depth, cls, shade, ghost, line };
}

/**
 * A step's picture, RGBA bytes (straight alpha) width × height. Drawn ss times larger and averaged down, so its
 * outlines are smooth.
 */
export function renderThumb(mesh: ThumbMesh, frame: ThumbFrame, look: ThumbLook, width: number, height: number, ss = 2): Uint8ClampedArray {
  const W = width * ss,
    H = height * ss;
  const r = raster(mesh, frame, W, H, true);
  const [lo, hi] = frame.box;
  // an edge in front of a face further back: a jump in depth (part units) of this much of the part's size
  const jump = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 0.035 || 1;
  const big = new Float32Array(W * H * 4);
  const mark = look.mark;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const k = r.cls[i];
      // outline: on the part where a neighbour is empty, much further back, or the other side of what the step made
      let edge = false;
      let edgeOut = false;
      const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
      for (const j of nb) {
        if (j < 0) continue;
        const kj = r.cls[j];
        if (k && !kj) edge = true;
        else if (!k && kj) edgeOut = true;
        else if (k && kj) {
          if (Math.abs(r.depth[i] - r.depth[j]) > jump) edge = true;
          else if (mark && k !== kj) edge = true;
        }
      }
      const o = i * 4;
      if (!k) {
        // the outline drawn a pixel outside the part too, so it holds up when averaged down
        if (edgeOut) {
          big[o] = look.ink[0] * 0.85;
          big[o + 1] = look.ink[1] * 0.85;
          big[o + 2] = look.ink[2] * 0.85;
          big[o + 3] = 0.85;
        }
        continue;
      }
      const l = r.shade[i];
      let cr: number, cg: number, cb: number;
      if (k === 2 && mark) {
        // what the step made: the change colour, lit, and glowing a little
        cr = look.accent[0] * (0.42 + 0.55 * l) + 0.08;
        cg = look.accent[1] * (0.42 + 0.55 * l) + 0.08;
        cb = look.accent[2] * (0.42 + 0.55 * l) + 0.1;
      } else {
        cr = look.base[0] * l;
        cg = look.base[1] * l;
        cb = look.base[2] * l;
        // what the step made, hidden behind this: shown through it, faintly
        if (mark && r.ghost[i]) {
          const g = 0.34;
          cr = cr * (1 - g) + look.accent[0] * (0.5 + 0.4 * l) * g;
          cg = cg * (1 - g) + look.accent[1] * (0.5 + 0.4 * l) * g;
          cb = cb * (1 - g) + look.accent[2] * (0.5 + 0.4 * l) * g;
        }
      }
      if (edge || r.line[i]) {
        const m = edge ? (k === 2 && mark ? 0.45 : 0.72) : k === 2 && mark ? 0.3 : 0.42;
        cr = cr * (1 - m) + look.ink[0] * m;
        cg = cg * (1 - m) + look.ink[1] * m;
        cb = cb * (1 - m) + look.ink[2] * m;
      }
      big[o] = Math.min(1, cr);
      big[o + 1] = Math.min(1, cg);
      big[o + 2] = Math.min(1, cb);
      big[o + 3] = 1;
    }
  }
  // average each ss × ss block (colour weighted by coverage)
  const out = new Uint8ClampedArray(width * height * 4);
  const n = ss * ss;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r0 = 0,
        g0 = 0,
        b0 = 0,
        a0 = 0;
      for (let dy = 0; dy < ss; dy++)
        for (let dx = 0; dx < ss; dx++) {
          const o = ((y * ss + dy) * W + (x * ss + dx)) * 4;
          const a = big[o + 3];
          r0 += big[o] * a;
          g0 += big[o + 1] * a;
          b0 += big[o + 2] * a;
          a0 += a;
        }
      const o = (y * width + x) * 4;
      if (a0 > 0) {
        out[o] = Math.round((r0 / a0) * 255);
        out[o + 1] = Math.round((g0 / a0) * 255);
        out[o + 2] = Math.round((b0 / a0) * 255);
      }
      out[o + 3] = Math.round((a0 / n) * 255);
    }
  }
  return out;
}

/**
 * How much of what a step made each corner shows: the made pixels left showing when the stage is drawn small from
 * that corner (hidden faces hidden). Worked out by the kernel as it builds the stage (kernel/stages.ts).
 */
export function cornerViews(mesh: ThumbMesh, box: [V3, V3], size = 40): number[] {
  if (mesh.changedFrom <= 0 || mesh.changedFrom >= mesh.indices.length) return CORNERS.map(() => 0);
  return CORNERS.map((dir) => {
    const r = raster(mesh, { dir, box }, size, Math.round(size * 0.75), false, 0.04);
    let n = 0;
    for (let i = 0; i < r.cls.length; i++) if (r.cls[i] === 2) n++;
    return n;
  });
}

/**
 * The corner that shows what a part's steps made best: each step's views as a share of the most any corner shows of
 * it, summed over the steps so each counts the same. The corners from above win unless one from below clearly shows
 * more, and steps that made nothing to see (the body: all of it) are left out.
 */
export function pickCorner(views: (number[] | null | undefined)[]): V3 {
  const scores = CORNERS.map(() => 0);
  let counted = 0;
  for (const v of views) {
    if (!v) continue;
    const most = Math.max(...v);
    if (!(most > 0)) continue;
    counted++;
    v.forEach((n, k) => (scores[k] += n / most));
  }
  if (!counted) return CORNERS[0];
  const weigh = (k: number) => scores[k] * (k < 4 ? 1.15 : 1);
  let best = 0;
  for (let k = 1; k < CORNERS.length; k++) if (weigh(k) > weigh(best) + 1e-9) best = k;
  return CORNERS[best];
}

/** The corner for a set of stages, worked out here (tests; the app has the kernel's views). */
export function bestCorner(meshes: ThumbMesh[], box: [V3, V3], size = 40): V3 {
  return pickCorner(meshes.map((m) => cornerViews(m, box, size)));
}
