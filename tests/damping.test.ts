// Damping from material data (vibration.ts modeDampings): every mode damped 2 % of critical for the joints and supports
// plus half each material's loss factor by the share of the mode's strain energy it holds (the modal strain energy
// method), on the voxels, the parts' own shapes (one part and glued) and thin walls; damping: overrides it, and shaking
// answers each mode at its own. (The verify suite's Oberst beam checks the shares against Oberst's formula.)

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dampingWords, shakingText } from "../src/analysis/dynamics";
import { useFeCore } from "../src/analysis/fe/solver";
import { runStructural, useTetMesh, type FeaPart, type StructuralInput, type StructuralResult } from "../src/analysis/fe/structural";
import { dampingsOf, JOINT_DAMPING, modeDampings } from "../src/analysis/fe/vibration";
import { boxMesh, type V3 } from "../src/analysis/fe/voxel";
import { mechMaterial, type MechMaterial } from "../src/analysis/materials";
import type { StructuralSpec } from "../src/analysis/spec";
import { MATERIAL_DB } from "../src/library/materialDb";
import { evaluate } from "../src/lang/evaluator";
import { startHelpers, stopHelpers, threadedCore } from "./feThreads";

const STEEL: MechMaterial = { ...mechMaterial("Steel"), E: 210000, nu: 0.3, density: 7.85 };
/** the same steel, but losing as a damping plastic does (only how it damps differs: the shapes are the steel's) */
const LOSSY: MechMaterial = { ...STEEL, name: "lossy steel", loss: 0.2 };
const PLA = mechMaterial("PLA");

const part = (id: string, lo: V3, hi: V3, material = 0): FeaPart => ({ id, name: id, mesh: boxMesh(lo, hi), material });
const study = (over: Partial<StructuralInput>): StructuralInput => ({
  label: "ring",
  parts: [part("beam", [0, 0, 0], [200, 10, 6])],
  materials: [STEEL],
  supports: [{ region: { t: "face", part: "beam", dir: [-1, 0, 0] } }],
  loads: [],
  target: 9000,
  printed: false,
  buildDir: [0, 0, 1],
  safety: 1.5,
  modes: 3,
  ...over,
});

/** the share of a cantilever's bending energy (∫φ''²) its far half holds in the mode of βL = b (Euler–Bernoulli) */
function tipShare(b: number): number {
  const sg = (Math.cosh(b) + Math.cos(b)) / (Math.sinh(b) + Math.sin(b));
  const k = (x: number) => (Math.cosh(b * x) + Math.cos(b * x) - sg * (Math.sinh(b * x) + Math.sin(b * x))) ** 2;
  let all = 0,
    tip = 0;
  const n = 4000;
  for (let i = 0; i < n; i++) {
    const x = (i + 0.5) / n;
    all += k(x);
    if (x > 0.5) tip += k(x);
  }
  return tip / all;
}

/** the modes that bend across the beam's depth (Z), in order */
const bends = (r: StructuralResult) => r.modal!.modes.filter((m) => m.share[2] > Math.max(m.share[0], m.share[1]));
const spec = (over: Partial<StructuralSpec["modal"]> = {}) => ({ label: "ring", modal: { modes: 3, excite: [], ...over } }) as unknown as StructuralSpec;

describe("each mode's damping from its materials", () => {
  it("adds half each material's loss factor by its share of the strain energy to the joints' 2 %", () => {
    expect(JOINT_DAMPING).toBe(0.02);
    // all of it in one material, a quarter of it in the lossy one, and half
    expect(modeDampings(undefined, [[1]], [0.1])[0]).toBeCloseTo(0.07, 12);
    const z = modeDampings(undefined, [[3, 1], [1, 1]], [0, 0.4]);
    expect(z[0]).toBeCloseTo(0.02 + (0.4 * 0.25) / 2, 12);
    expect(z[1]).toBeCloseTo(0.02 + (0.4 * 0.5) / 2, 12);
    // damping: given holds for every mode; a mode with no energy has the joints' alone
    expect(modeDampings(0.05, [[3, 1], [1, 1]], [0, 0.4])).toEqual([0.05, 0.05]);
    expect(modeDampings(undefined, [[0, 0]], [0, 0.4])).toEqual([0.02]);
    // one for all, or each mode's own (one past the list takes the last)
    expect(dampingsOf(undefined, 2)).toEqual([0.02, 0.02]);
    expect(dampingsOf(0.05, 2)).toEqual([0.05, 0.05]);
    expect(dampingsOf([0.03, 0.04], 3)).toEqual([0.03, 0.04, 0.04]);
  });

  it("knows every material's loss factor: metals lose least, plastics more, rubbers most", () => {
    for (const m of MATERIAL_DB) {
      expect(m.mech.loss, m.name).toBeGreaterThan(0);
      expect(m.mech.loss, m.name).toBeLessThan(0.3);
    }
    const loss = (n: string) => mechMaterial(n).loss!;
    expect(loss("Steel")).toBeLessThan(0.001);
    expect(loss("Aluminum 6061")).toBeLessThan(0.001);
    expect(loss("Cast iron")).toBeGreaterThan(10 * loss("Steel"));
    expect(loss("PLA")).toBe(0.02);
    expect(loss("TPU")).toBe(0.1);
    expect(loss("Nitrile")).toBeGreaterThan(loss("TPU"));
  });

  it("damps a cantilever whose far half loses by that half's share of each mode's bending, as beam theory shares it (voxels)", { timeout: 60_000 }, () => {
    const r = runStructural(study({ parts: [part("root", [0, 0, 0], [100, 10, 6]), part("tip", [100, 0, 0], [200, 10, 6], 1)], materials: [STEEL, LOSSY], supports: [{ region: { t: "face", part: "root", dir: [-1, 0, 0] } }] }));
    expect(r.modal!.dampedBy).toBe("materials");
    const [b1, b2] = bends(r);
    // the first bends near its foot (5 % of it out past half way), the second further out (44 %)
    expect((b1.damping! - 0.02) / 0.1 - tipShare(1.875104), `${b1.damping}`).toBeLessThan(0.01);
    expect((b1.damping! - 0.02) / 0.1 - tipShare(1.875104), `${b1.damping}`).toBeGreaterThan(-0.01);
    expect(Math.abs((b2.damping! - 0.02) / 0.1 - tipShare(4.694091)), `${b2.damping}`).toBeLessThan(0.02);
    // and it says so, mode by mode
    expect(dampingWords(spec(), r)).toMatch(/^Damped 2\.\d % to 6\.\d % of critical, mode by mode: 2 % for the joints and supports/);
  });

  it("damps a part of one material by the joints' 2 % and half its loss factor, or as given, and shakes it so (voxels)", { timeout: 60_000 }, () => {
    const own = runStructural(study({ materials: [PLA] }));
    for (const m of own.modal!.modes) expect(m.damping).toBeCloseTo(0.03, 12);
    expect(dampingWords(spec(), own)).toBe("Damped 3 % of critical in every mode: 2 % for the joints and supports, plus half each material's loss factor by the share of the mode's strain energy it holds.");
    const given = runStructural(study({ materials: [PLA], damping: 0.05 }));
    expect(given.modal!.dampedBy).toBe("given");
    for (const m of given.modal!.modes) expect(m.damping).toBe(0.05);
    expect(dampingWords(spec({ damping: 0.05 }), given)).toBe("Damped 5 % of critical in every mode, as given.");
    // shaken: the materials' 3 % answers as 3 % given does
    const sweep = { shake: { lo: 20, hi: 400, accel: 1, dir: [0, 0, 1] as V3 }, modes: 4 };
    const a = runStructural(study({ materials: [PLA], ...sweep }));
    const b = runStructural(study({ materials: [PLA], ...sweep, damping: 0.03 }));
    expect(a.vibration!.damping).toBeCloseTo(0.03, 12);
    expect(a.vibration!.dampings).toBeUndefined();
    expect(a.maxDisp.value).toBeCloseTo(b.maxDisp.value, 9);
    expect(a.maxStress.value).toBeCloseTo(b.maxStress.value, 6);
  });

  it("shakes each mode at its own damping, and says the range", { timeout: 60_000 }, () => {
    const sweep = { shake: { lo: 20, hi: 2000, accel: 1, dir: [0, 0, 1] as V3 }, modes: 4 };
    const two: Partial<StructuralInput> = { parts: [part("root", [0, 0, 0], [100, 10, 6]), part("tip", [100, 0, 0], [200, 10, 6], 1)], materials: [STEEL, LOSSY], supports: [{ region: { t: "face", part: "root", dir: [-1, 0, 0] } }] };
    const r = runStructural(study({ ...two, ...sweep }));
    const z = r.modal!.modes.map((m) => m.damping!);
    expect(r.vibration!.dampings).toEqual(z);
    // the worst is the first mode's resonance: it answers at that mode's damping, about 1/(2ζ) times its slow answer
    expect(r.vibration!.damping).toBe(z[0]);
    const lessDamped = runStructural(study({ ...two, ...sweep, damping: z[0] }));
    expect(Math.abs(r.maxDisp.value / lessDamped.maxDisp.value - 1)).toBeLessThan(0.01);
    const text = shakingText({ ...spec(), modal: { modes: 4, excite: [], shake: { ...sweep.shake, label: "" } } } as unknown as StructuralSpec, r)!.detail;
    expect(text).toMatch(/damping 2\.\d % to \d\.\d % by mode \(2\.\d % in the one that answers most\)/);
  });

  it("leaves damping: out of a study that does not give it, and reads it where it does", () => {
    const parse = (extra: string) => {
      const m = evaluate(`design "d"\npart bracket {\n  material: "PLA"\n  body box(40, 20, 5)\n}\nanalysis "Ring" {\n  fix: face(bracket, -X)\n  modes: 3\n${extra}}\n`);
      expect(m.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      return (m.analyses.find((a) => a.kind === "structural") as StructuralSpec).modal!;
    };
    expect(parse("").damping).toBeUndefined();
    expect(parse("  damping: 3%\n").damping).toBe(0.03);
  });
});

describe("each mode's damping on the parts' own shapes", () => {
  beforeAll(async () => {
    await startHelpers(3);
    useFeCore(threadedCore(4));
    useTetMesh(true);
  });
  afterAll(() => {
    useTetMesh(false);
    useFeCore(null);
    return stopHelpers();
  });

  it("damps one part by the joints' 2 % and half its loss factor, and shakes it so", { timeout: 120_000 }, () => {
    const r = runStructural(study({ materials: [PLA], target: 20000 }));
    expect(r.mesh.elements).toBeGreaterThan(0);
    expect(r.modal!.dampedBy).toBe("materials");
    for (const m of r.modal!.modes) expect(m.damping).toBeCloseTo(0.03, 12);
    const sweep = { shake: { lo: 20, hi: 400, accel: 1, dir: [0, 0, 1] as V3 }, modes: 4, target: 20000 };
    const a = runStructural(study({ materials: [PLA], ...sweep }));
    const b = runStructural(study({ materials: [PLA], ...sweep, damping: 0.03 }));
    expect(a.vibration!.damping).toBeCloseTo(0.03, 12);
    expect(a.maxDisp.value).toBeCloseTo(b.maxDisp.value, 9);
  });

  it("splits glued parts' damping by the strain energy each part holds: half each, for halves either side of the middle", { timeout: 120_000 }, () => {
    // a bar in two halves side by side, glued along its length: every mode is even or odd about the joint, so each half
    // holds half its energy
    const r = runStructural(study({ parts: [part("a", [0, 0, 0], [200, 5, 6]), part("b", [0, 5, 0], [200, 10, 6], 1)], materials: [STEEL, LOSSY], supports: [{ region: { t: "face", part: "a", dir: [-1, 0, 0] } }, { region: { t: "face", part: "b", dir: [-1, 0, 0] } }], target: 20000, modes: 4 }));
    expect(r.modal!.dampedBy).toBe("materials");
    for (const m of r.modal!.modes) expect(Math.abs(m.damping! - (0.02 + 0.2 / 4)), `${m.freq} Hz: ${m.damping}`).toBeLessThan(0.002);
    // and in two halves end to end, as beam theory shares each mode's bending
    const e = runStructural(study({ parts: [part("root", [0, 0, 0], [100, 10, 6]), part("tip", [100, 0, 0], [200, 10, 6], 1)], materials: [STEEL, LOSSY], supports: [{ region: { t: "face", part: "root", dir: [-1, 0, 0] } }], target: 20000 }));
    const [b1, b2] = bends(e);
    expect(Math.abs((b1.damping! - 0.02) / 0.1 - tipShare(1.875104)), `${b1.damping}`).toBeLessThan(0.005);
    expect(Math.abs((b2.damping! - 0.02) / 0.1 - tipShare(4.694091)), `${b2.damping}`).toBeLessThan(0.01);
  });

  it("damps thin walls by their materials too: half each for a plate of two strips glued down its middle", { timeout: 120_000 }, () => {
    const sheet = (id: string, lo: V3, hi: V3, material = 0): FeaPart => ({ ...part(id, lo, hi, material), shell: { kind: "sheet", t: hi[2] - lo[2] } });
    const r = runStructural(
      study({
        parts: [sheet("a", [0, 0, 0], [200, 20, 1]), sheet("b", [0, 20, 0], [200, 40, 1], 1)],
        materials: [STEEL, LOSSY],
        supports: [{ region: { t: "face", part: "a", dir: [-1, 0, 0] } }, { region: { t: "face", part: "b", dir: [-1, 0, 0] } }],
        elements: "shells",
        target: 4000,
        modes: 4,
      }),
    );
    expect(r.shells).toBeDefined();
    expect(r.modal!.dampedBy).toBe("materials");
    for (const m of r.modal!.modes) expect(Math.abs(m.damping! - (0.02 + 0.2 / 4)), `${m.freq} Hz: ${m.damping}`).toBeLessThan(0.003);
    // one material: the joints' 2 % and half its loss factor
    const one = runStructural(study({ parts: [sheet("a", [0, 0, 0], [200, 40, 1])], materials: [PLA], supports: [{ region: { t: "face", part: "a", dir: [-1, 0, 0] } }], elements: "shells", target: 4000 }));
    for (const m of one.modal!.modes) expect(m.damping).toBeCloseTo(0.03, 12);
  });
});
