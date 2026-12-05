// Bolts tightened on the parts' own shapes (src/analysis/fe/tetStructural.ts with bolts.ts tetBoltLayout, on
// crates/kerf-fe/src/tet/joined.rs contacts): an M8 through two steel sleeves with a nut, done up by torque as VDI 2230
// relates them; its tension clamps the sleeves, its joint is stiffer than it, a pull past its preload opens the joint
// and the bolt then carries it, low friction under the head still settles, and what it cannot tighten it says.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FeCore, joinedLive, tetModelsLive } from "../src/analysis/fe/core";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { mechMaterial } from "../src/analysis/materials";
import { turned } from "../src/analysis/verify/shapes";

const mod = new WebAssembly.Module(readFileSync(new URL("../src/geom/kerf_geom.wasm", import.meta.url)));

const tube = (ri: number, ro: number, z0: number, z1: number) => turned([[ri, z0], [ro, z0], [ro, z1], [ri, z1]], 48);
// an M8 8.8 hex bolt (head 13 across, 5.3 high) through two sleeves 10 mm long with a 9 mm bore, and its nut
const parts: FeaPart[] = [
  {
    id: "bolt",
    name: "bolt",
    mesh: turned([[0, -7], [4, -7], [4, 20], [6.5, 20], [6.5, 25.3], [0, 25.3]], 48),
    material: 0,
    joining: true,
    bolt: { headTop: [0, 0, 25.3], outward: [0, 0, 1], size: "M8", headD: 13, headH: 5.3, grade: "8.8" },
  },
  { id: "nut", name: "nut", mesh: tube(4, 6.5, -6.5, 0), material: 0, joining: true, threads: "nut" },
  { id: "upper", name: "upper", mesh: tube(4.5, 12, 10, 20), material: 0 },
  { id: "lower", name: "lower", mesh: tube(4.5, 12, 0, 10), material: 0 },
];

// (held at a point on the lower sleeve's side: tightened, the joint pulls only on itself)
const input = (rest: Partial<StructuralInput>): StructuralInput => ({
  label: "b",
  parts,
  materials: [mechMaterial("Steel")],
  supports: [{ region: { t: "sphere", at: [12, 0, 5], r: 1 } }],
  loads: [],
  target: 4000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 2,
  preload: [{ part: "bolt", torque: 10000 }],
  ...rest,
});

function run(rest: Partial<StructuralInput>): StructuralResult {
  useFeCore(FeCore.of(mod));
  try {
    return runStructural(input(rest));
  } finally {
    useFeCore(null);
  }
}

// VDI 2230's torque for an M8 (pitch 1.25) bearing on 13 mm over its 9 mm hole, friction 0.14 on thread and head
const M8_10NM = 10000 / (0.16 * 1.25 + 0.14 * (0.58 * (8 - 0.6495 * 1.25) + (13 + 9) / 4));
const between = (r: StructuralResult, a: string, b: string) => r.touching!.find((t) => (t.a === a && t.b === b) || (t.a === b && t.b === a))!;

beforeAll(() => useTetMesh(true));
afterAll(() => useTetMesh(false));

describe("bolts tightened on the parts' own shapes", { timeout: 300_000 }, () => {
  it("does a bolt up by its torque as VDI 2230 has it, and its tension clamps the sleeves; its joint is stiffer than it", () => {
    const r = run({});
    const b = r.bolts![0];
    expect(M8_10NM).toBeCloseTo(6436, 0);
    expect(b.preload).toBeCloseTo(M8_10NM, 6);
    expect(b.why).toMatch(/VDI 2230, friction 0\.14/);
    expect(b.into).toBe("nut");
    expect([...b.clamps].sort()).toEqual(["lower", "upper"]);
    expect(Math.abs(b.force / b.preload - 1)).toBeLessThan(0.002);
    // the sleeves press on each other with what the bolt pulls, their faces drawn touching found and pressed
    const t = between(r, "upper", "lower");
    expect(t.auto).toBe(true);
    expect(t.pressed).toBeGreaterThan(0.9);
    expect(Math.abs(t.force / b.force - 1)).toBeLessThan(0.02);
    // as VDI 2230 reads a joint: the sleeves several times stiffer than the bolt, so it takes a fifth or so of a pull
    const s = b.stiffness!;
    expect(s.joint / s.bolt).toBeGreaterThan(2.5);
    expect(s.joint / s.bolt).toBeLessThan(6);
    expect(s.factor).toBeCloseTo(s.bolt / (s.bolt + s.joint), 9);
    expect(r.warnings.join(" ")).not.toMatch(/preload:|settled/);
  });

  it("opens the joint once a pull beats the preload, and the bolt then carries it", () => {
    const pull = (f: number) => run({ supports: [{ region: { t: "face", part: "lower", dir: [0, 0, -1] } }], loads: [{ t: "force", region: { t: "face", part: "upper", dir: [0, 0, 1] }, f: [0, 0, f] }] });
    // pulled a quarter as hard as it is tightened: the sleeves press less by most of it, and the bolt hardly feels it
    const light = pull(0.25 * M8_10NM);
    const b1 = light.bolts![0];
    expect(b1.force / M8_10NM - 1).toBeGreaterThan(0);
    expect(b1.force / M8_10NM - 1).toBeLessThan(0.1);
    expect(Math.abs(between(light, "upper", "lower").force + 0.25 * M8_10NM - b1.force) / M8_10NM).toBeLessThan(0.01);
    // pulled twice as hard: the sleeves part and the bolt carries it all
    const twice = pull(2 * M8_10NM);
    const b2 = twice.bolts![0];
    expect(between(twice, "upper", "lower").open).toBeGreaterThan(0.95);
    expect(Math.abs(b2.force / (2 * M8_10NM) - 1)).toBeLessThan(0.02);
  });

  it("settles where the faces slip easily", () => {
    const r = run({ touching: { pairs: [], all: { mu: 0.1, lift: true } } });
    const b = r.bolts![0];
    expect(Math.abs(b.force / b.preload - 1)).toBeLessThan(0.002);
    expect(r.warnings.join(" ")).not.toMatch(/settled/);
  });

  it("says what it cannot tighten, and tightens the rest", () => {
    const r = run({ preload: [{ part: "bolt", torque: 10000 }, { part: "upper" }] });
    expect(r.warnings.join(" ")).toMatch(/preload: upper is not a screw or bolt/);
    expect(r.bolts!.map((b) => b.part)).toEqual(["bolt"]);
    expect(Math.abs(r.bolts![0].force / M8_10NM - 1)).toBeLessThan(0.002);
  });

  it("leaves no models behind", () => {
    expect(tetModelsLive()).toBe(0);
    expect(joinedLive()).toBe(0);
  });
});
