// A small mesh builder for the wiring overlay: boxes, cylinders and tubes
// with per-vertex colours, written straight into one buffer per mesh so a
// whole cable or plug is a single draw.

import * as THREE from "three";
import type { V3 } from "../../../kernel/recipe";
import type { Frame } from "../../../machine/harness/harness";

export class MeshBuilder {
  // written straight into typed buffers that grow as needed (a cable is thousands of vertices, each its own few
  // numbers: kept in arrays and copied over at the end, a vertex took several small allocations)
  private pos = new Float32Array(3 * 512);
  private nor = new Float32Array(3 * 512);
  private col = new Float32Array(3 * 512);
  /** extra per-vertex value (a cable's position along its length, 0 to 1) */
  private span = new Float32Array(512);
  private idx = new Uint32Array(1536);
  private nv = 0;
  private ni = 0;
  private c = new THREE.Color();

  get vertexCount() {
    return this.nv;
  }

  /** room for `v` more vertices and `i` more indices */
  private room(v: number, i: number) {
    if (this.nv + v > this.span.length) {
      const n = Math.max(this.span.length * 2, this.nv + v);
      const grow = (a: Float32Array, k: number) => {
        const b = new Float32Array(n * k);
        b.set(a.subarray(0, this.nv * k));
        return b;
      };
      this.pos = grow(this.pos, 3);
      this.nor = grow(this.nor, 3);
      this.col = grow(this.col, 3);
      this.span = grow(this.span, 1);
    }
    if (this.ni + i > this.idx.length) {
      const b = new Uint32Array(Math.max(this.idx.length * 2, this.ni + i));
      b.set(this.idx.subarray(0, this.ni));
      this.idx = b;
    }
  }

  /** one vertex (room made for it) */
  private v(px: number, py: number, pz: number, nx: number, ny: number, nz: number, color: THREE.Color, span = 0) {
    const k = this.nv++;
    const o = 3 * k;
    const { pos, nor, col } = this;
    pos[o] = px;
    pos[o + 1] = py;
    pos[o + 2] = pz;
    nor[o] = nx;
    nor[o + 1] = ny;
    nor[o + 2] = nz;
    col[o] = color.r;
    col[o + 1] = color.g;
    col[o + 2] = color.b;
    this.span[k] = span;
    return k;
  }

  private vert(p: V3, n: V3, color: THREE.Color, span = 0) {
    this.room(1, 0);
    return this.v(p[0], p[1], p[2], n[0], n[1], n[2], color, span);
  }

  /** indices (room made for them) */
  private tri(a: number, b: number, c: number) {
    const i = this.ni;
    this.idx[i] = a;
    this.idx[i + 1] = b;
    this.idx[i + 2] = c;
    this.ni = i + 3;
  }

  private push(...k: number[]) {
    this.room(0, k.length);
    this.idx.set(k, this.ni);
    this.ni += k.length;
  }

  /** A box between two corners, in a frame (x, y, z axes of the frame). */
  box(f: Frame, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, color: string | number) {
    const c = this.c.set(color);
    const P = (x: number, y: number, z: number): V3 => at(f, x, y, z);
    const faces: [V3, [number, number, number][]][] = [
      [f.x, [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]]],
      [neg(f.x), [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]]],
      [f.y, [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]]],
      [neg(f.y), [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]],
      [f.z, [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]],
      [neg(f.z), [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]]],
    ];
    for (const [n, q] of faces) {
      const a = this.vert(P(...q[0]), n, c);
      const b = this.vert(P(...q[1]), n, c);
      const d = this.vert(P(...q[2]), n, c);
      const e = this.vert(P(...q[3]), n, c);
      this.push(a, b, d, a, d, e);
    }
  }

  /** A cylinder along the frame's z (or y when `axis` is "y"), centred at (cx, cy) in the other two axes. */
  cyl(f: Frame, cx: number, cy: number, z0: number, z1: number, r: number, color: string | number, seg = 12, axis: "z" | "y" = "z", r1 = r) {
    const c = this.c.set(color);
    const u = axis === "z" ? f.x : f.z;
    const v = axis === "z" ? f.y : f.x;
    const w = axis === "z" ? f.z : f.y;
    // along y the cylinder is centred at x = cx, z = cy
    const base = (along: number): V3 => (axis === "z" ? at(f, cx, cy, along) : at(f, cx, along, cy));
    const ring = (along: number, rad: number) => {
      const o = base(along);
      const out: { p: V3; n: V3 }[] = [];
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * Math.PI * 2;
        const n: V3 = [u[0] * Math.cos(a) + v[0] * Math.sin(a), u[1] * Math.cos(a) + v[1] * Math.sin(a), u[2] * Math.cos(a) + v[2] * Math.sin(a)];
        out.push({ p: [o[0] + n[0] * rad, o[1] + n[1] * rad, o[2] + n[2] * rad], n });
      }
      return out;
    };
    const lo = ring(z0, r);
    const hi = ring(z1, r1);
    const s = lo.map((q) => this.vert(q.p, q.n, c));
    const t = hi.map((q) => this.vert(q.p, q.n, c));
    for (let i = 0; i < seg; i++) this.push(s[i], s[i + 1], t[i + 1], s[i], t[i + 1], t[i]);
    // end caps
    for (const [rg, along, n] of [
      [lo, z0, neg(w)],
      [hi, z1, w],
    ] as const) {
      const centre = this.vert(base(along), n, c);
      const rim = rg.map((q) => this.vert(q.p, n, c));
      for (let i = 0; i < seg; i++) n === w ? this.push(centre, rim[i], rim[i + 1]) : this.push(centre, rim[i + 1], rim[i]);
    }
  }

  /** A sphere squashed along the frame's z. */
  blob(f: Frame, cx: number, cy: number, cz: number, r: number, squash: number, color: string | number) {
    const c = this.c.set(color);
    const rows = 6;
    const seg = 10;
    const grid: number[][] = [];
    for (let i = 0; i <= rows; i++) {
      const th = (i / rows) * Math.PI;
      const line: number[] = [];
      for (let j = 0; j <= seg; j++) {
        const ph = (j / seg) * Math.PI * 2;
        const lx = Math.sin(th) * Math.cos(ph);
        const ly = Math.sin(th) * Math.sin(ph);
        const lz = Math.cos(th);
        const p = at(f, cx + lx * r, cy + ly * r, cz + lz * r * squash);
        const n = norm(lin(f, lx, ly, lz / Math.max(0.2, squash)));
        line.push(this.vert(p, n, c));
      }
      grid.push(line);
    }
    for (let i = 0; i < rows; i++) for (let j = 0; j < seg; j++) this.push(grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j], grid[i + 1][j + 1], grid[i][j + 1]);
  }

  /**
   * A tube along points with a frame per point (normal and binormal), radius r.
   * `span` gives each ring's place along the cable for the explode stretch.
   */
  tube(pts: V3[], nrm: V3[], bin: V3[], r: number, color: string | number, seg: number, span: number[]) {
    const c = this.c.set(color);
    const n = pts.length;
    const ring = seg + 1;
    // (each cap: its centre and a rim of its own)
    this.room(n * ring + 2 * (seg + 2), (n - 1) * seg * 6 + 2 * seg * 3);
    const cos: number[] = [];
    const sin: number[] = [];
    for (let j = 0; j <= seg; j++) {
      const a = (j / seg) * Math.PI * 2;
      cos.push(Math.cos(a));
      sin.push(Math.sin(a));
    }
    // ring i, vertex j is vertex first + i * ring + j
    const first = this.nv;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const u = nrm[i];
      const b = bin[i];
      for (let j = 0; j <= seg; j++) {
        const ca = cos[j];
        const sa = sin[j];
        const nx = u[0] * ca + b[0] * sa;
        const ny = u[1] * ca + b[1] * sa;
        const nz = u[2] * ca + b[2] * sa;
        this.v(p[0] + nx * r, p[1] + ny * r, p[2] + nz * r, nx, ny, nz, c, span[i]);
      }
    }
    // bin = tangent × nrm, so this winding faces outward
    for (let i = 0; i < n - 1; i++) {
      const a = first + i * ring;
      const b = a + ring;
      for (let j = 0; j < seg; j++) {
        this.tri(a + j, b + j + 1, b + j);
        this.tri(a + j, a + j + 1, b + j + 1);
      }
    }
    // ends: a flat cap is enough at this size
    for (const [i, sign] of [
      [0, -1],
      [n - 1, 1],
    ] as const) {
      const t = tangent(pts, i);
      const nx = t[0] * sign;
      const ny = t[1] * sign;
      const nz = t[2] * sign;
      const centre = this.v(pts[i][0], pts[i][1], pts[i][2], nx, ny, nz, c, span[i]);
      const rim = this.nv;
      const from = first + i * ring;
      for (let j = 0; j <= seg; j++) {
        const o = 3 * (from + j);
        this.v(this.pos[o], this.pos[o + 1], this.pos[o + 2], nx, ny, nz, c, span[i]);
      }
      for (let j = 0; j < seg; j++) sign > 0 ? this.tri(centre, rim + j, rim + j + 1) : this.tri(centre, rim + j + 1, rim + j);
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    const nv = this.nv;
    g.setAttribute("position", new THREE.BufferAttribute(this.pos.slice(0, nv * 3), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(this.nor.slice(0, nv * 3), 3));
    g.setAttribute("color", new THREE.BufferAttribute(this.col.slice(0, nv * 3), 3));
    g.setAttribute("span", new THREE.BufferAttribute(this.span.slice(0, nv), 1));
    const idx = this.idx.subarray(0, this.ni);
    g.setIndex(nv > 65535 ? new THREE.BufferAttribute(idx.slice(), 1) : new THREE.BufferAttribute(Uint16Array.from(idx), 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

export function at(f: Frame, x: number, y: number, z: number): V3 {
  return [f.o[0] + f.x[0] * x + f.y[0] * y + f.z[0] * z, f.o[1] + f.x[1] * x + f.y[1] * y + f.z[1] * z, f.o[2] + f.x[2] * x + f.y[2] * y + f.z[2] * z];
}

function lin(f: Frame, x: number, y: number, z: number): V3 {
  return [f.x[0] * x + f.y[0] * y + f.z[0] * z, f.x[1] * x + f.y[1] * y + f.z[1] * z, f.x[2] * x + f.y[2] * y + f.z[2] * z];
}

const neg = (v: V3): V3 => [-v[0], -v[1], -v[2]];

export function norm(v: V3): V3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function tangent(pts: V3[], i: number): V3 {
  const a = pts[Math.max(0, i - 1)];
  const b = pts[Math.min(pts.length - 1, i + 1)];
  return norm([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
}
