// How deep two parts are into each other is the widest ball that fits inside their overlap: the thickness of a film,
// the wall of a tube-shaped overlap, the smallest side of a block. Meshes here are built by hand, closed and wound
// outward (and once inward, which must not matter).
import { describe, expect, it } from "vitest";
import { overlapDepth } from "../src/kernel/overlapDepth";

type Mesh = { positions: number[]; indices: number[] };

/** A box from lo to hi, each face cut into n × n squares (two triangles each). */
function box(lo: number[], hi: number[], n = 1): Mesh {
  const positions: number[] = [];
  const indices: number[] = [];
  const quad = (o: number[], u: number[], v: number[]) => {
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        const at = (a: number, b: number) => o.map((x, k) => x + (u[k] * a) / n + (v[k] * b) / n);
        const base = positions.length / 3;
        positions.push(...at(i, j), ...at(i + 1, j), ...at(i + 1, j + 1), ...at(i, j + 1));
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
  };
  const d = hi.map((x, k) => x - lo[k]);
  const X = [d[0], 0, 0];
  const Y = [0, d[1], 0];
  const Z = [0, 0, d[2]];
  quad(lo, Y, X); // bottom, facing -Z
  quad([lo[0], lo[1], hi[2]], X, Y); // top
  quad(lo, X, Z); // front, facing -Y
  quad([lo[0], hi[1], lo[2]], Z, X); // back
  quad(lo, Z, Y); // left, facing -X
  quad([hi[0], lo[1], lo[2]], Y, Z); // right
  return { positions, indices };
}

/** A tube about Z: outer radius ro, inner ri, from z = 0 to h, in `seg` flat strips. */
function tube(ro: number, ri: number, h: number, seg: number): Mesh {
  const positions: number[] = [];
  const indices: number[] = [];
  const p = (r: number, k: number, z: number) => {
    const a = (2 * Math.PI * k) / seg;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const quad = (a: number[], b: number[], c: number[], d: number[]) => {
    const base = positions.length / 3;
    positions.push(...a, ...b, ...c, ...d);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  for (let k = 0; k < seg; k++) {
    quad(p(ro, k, 0), p(ro, k + 1, 0), p(ro, k + 1, h), p(ro, k, h)); // outside, facing out
    quad(p(ri, k + 1, 0), p(ri, k, 0), p(ri, k, h), p(ri, k + 1, h)); // bore, facing the axis
    quad(p(ri, k, h), p(ro, k, h), p(ro, k + 1, h), p(ri, k + 1, h)); // top ring
    quad(p(ro, k, 0), p(ri, k, 0), p(ri, k + 1, 0), p(ro, k + 1, 0)); // bottom ring
  }
  return { positions, indices };
}

const join = (...ms: Mesh[]): Mesh => {
  const out: Mesh = { positions: [], indices: [] };
  for (const m of ms) {
    const base = out.positions.length / 3;
    out.positions.push(...m.positions);
    out.indices.push(...m.indices.map((i) => i + base));
  }
  return out;
};
const depth = (m: Mesh) => overlapDepth(m.positions, m.indices);

describe("how deep an overlap is", () => {
  it("is a film's thickness, however wide the film", () => {
    expect(depth(box([0, 0, 0], [100, 100, 0.01], 8))).toBeCloseTo(0.01, 4);
    expect(depth(box([0, 0, 0], [120, 90, 0.01]))).toBeCloseTo(0.01, 4);
    // lying at an angle
    const tilted = box([0, 0, 0], [40, 30, 0.05], 4);
    const c = Math.cos(0.6);
    const s = Math.sin(0.6);
    for (let i = 0; i < tilted.positions.length; i += 3) {
      const [x, z] = [tilted.positions[i], tilted.positions[i + 2]];
      tilted.positions[i] = c * x - s * z;
      tilted.positions[i + 2] = s * x + c * z;
    }
    expect(depth(tilted)).toBeCloseTo(0.05, 4);
  });

  it("is a block's smallest side", () => {
    expect(depth(box([0, 0, 0], [10, 4, 2], 3))).toBeCloseTo(2, 2);
    expect(depth(box([-1, -1, -1], [1, 1, 1], 4))).toBeCloseTo(2, 2);
    // a screw's tip 0.15 mm into the bottom of its hole
    expect(depth(tube(0.8, 1e-6, 0.15, 24))).toBeCloseTo(0.15, 2);
  });

  it("is the wall of a tube-shaped overlap, not its diameter", () => {
    // a shaft drawn 0.1 mm larger than its 8 mm hole, 10 mm long
    expect(depth(tube(4.05, 4, 10, 180))).toBeGreaterThan(0.045);
    expect(depth(tube(4.05, 4, 10, 180))).toBeLessThan(0.055);
  });

  it("finds a lug that stands deep in a film", () => {
    // a 100 × 100 film 0.01 mm thick and, apart from it, a 2 mm cube: by volume and by area the film is nearly all of it
    const both = join(box([0, 0, 0], [100, 100, 0.01], 6), box([200, 0, 0], [202, 2, 2], 2));
    expect(depth(both)).toBeCloseTo(2, 2);
  });

  it("does not depend on which way the triangles are wound", () => {
    const b = box([0, 0, 0], [30, 20, 0.4], 3);
    const flipped = { positions: b.positions, indices: b.indices.flatMap((_, k) => (k % 3 === 0 ? [b.indices[k], b.indices[k + 2], b.indices[k + 1]] : [])) };
    expect(depth(flipped)).toBeCloseTo(0.4, 3);
  });

  it("is nothing for no mesh, and is not set by one stray triangle", () => {
    expect(overlapDepth([], [])).toBe(0);
    // a wedge 0.2 mm thick at its thick end: the answer is near that, never the wedge's length
    const wedge: Mesh = {
      positions: [0, 0, 0, 20, 0, 0, 20, 0, 0.2, 0, 5, 0, 20, 5, 0, 20, 5, 0.2],
      indices: [0, 1, 2, 3, 5, 4, 0, 3, 4, 0, 4, 1, 1, 4, 5, 1, 5, 2, 0, 2, 5, 0, 5, 3],
    };
    expect(depth(wedge)).toBeGreaterThan(0.05);
    expect(depth(wedge)).toBeLessThanOrEqual(0.2);
  });
});
