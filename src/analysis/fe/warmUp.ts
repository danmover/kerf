// Two small strength studies the analysis worker runs when the page starts it ahead of the design's first study. The
// browser runs new code unoptimised at first and optimises what has run a while, so without them a session's first
// study runs part of its time on slow code (tests/feTimes.test.ts, FE_WARM). One part on the tetrahedra and two
// glued parts on the voxels, so both kinds of strength study are ready.

import { mechMaterial } from "../materials";
import type { FeCore } from "./core";
import { useFeCore } from "./solver";
import { runStructural, type StructuralInput } from "./structural";
import type { TriMesh, V3 } from "./voxel";

/** A box with each face cut in a grid of squares, facing out. */
function gridBox(lo: V3, hi: V3, div: V3): TriMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let a = 0; a < 3; a++)
    for (const side of [0, 1]) {
      const u = (a + 1) % 3,
        v = (a + 2) % 3;
      const base = pos.length / 3;
      for (let j = 0; j <= div[v]; j++)
        for (let i = 0; i <= div[u]; i++) {
          const p = [0, 0, 0];
          p[a] = side ? hi[a] : lo[a];
          p[u] = lo[u] + ((hi[u] - lo[u]) * i) / div[u];
          p[v] = lo[v] + ((hi[v] - lo[v]) * j) / div[v];
          pos.push(...p);
        }
      for (let j = 0; j < div[v]; j++)
        for (let i = 0; i < div[u]; i++) {
          const q = base + i + (div[u] + 1) * j;
          if (side) idx.push(q, q + 1, q + div[u] + 2, q, q + div[u] + 2, q + div[u] + 1);
          else idx.push(q, q + div[u] + 2, q + 1, q, q + div[u] + 1, q + div[u] + 2);
        }
    }
  return { positions: new Float64Array(pos), indices: new Uint32Array(idx) };
}

/** The two studies: a steel bar held at one end and pushed down at the other (about 6,000 tetrahedra), and an
 * L-bracket of two glued parts, one held and the other pushed down (about 6,000 voxels). */
export function warmUpInputs(): StructuralInput[] {
  const common = { materials: [{ ...mechMaterial("Steel"), E: 210000, nu: 0.3 }], printed: false, buildDir: [0, 0, 1] as V3, safety: 2 };
  return [
    {
      label: "warm-up bar",
      parts: [{ id: "bar", name: "bar", mesh: gridBox([0, 0, 0], [100, 10, 10], [20, 4, 4]), material: 0 }],
      supports: [{ region: { t: "face", part: "bar", dir: [-1, 0, 0] } }],
      loads: [{ t: "force", region: { t: "face", part: "bar", dir: [1, 0, 0] }, f: [0, 0, -100] }],
      target: 1_000,
      ...common,
    },
    {
      label: "warm-up bracket",
      parts: [
        { id: "up", name: "upright", mesh: gridBox([0, 0, 0], [20, 40, 100], [4, 8, 20]), material: 0 },
        { id: "foot", name: "foot", mesh: gridBox([20, 0, 0], [120, 40, 20], [20, 8, 4]), material: 0 },
      ],
      supports: [{ region: { t: "face", part: "upright", dir: [0, 0, 1] } }],
      loads: [{ t: "force", region: { t: "face", part: "foot", dir: [1, 0, 0] }, f: [0, 0, -2000] }],
      target: 5_000,
      ...common,
    },
  ];
}

/** Runs the two studies, each on a core of its own from `core`, as a real study would; a failure changes nothing. */
export async function warmUp(core: () => Promise<FeCore | null>): Promise<void> {
  for (const input of warmUpInputs()) {
    useFeCore(await core());
    try {
      runStructural(input);
    } catch {
      // (only a head start is lost)
    } finally {
      useFeCore(null);
    }
  }
}
