// The make panel's advice keeps a part the part it was drawn as: a machined aluminium crank is not printed in PC, a
// carbon plate is not cast in steel, a rubber foot is not printed rigid. A brief's look is read part by part, a
// waterjet cuts the carbon plate a laser would char, and bought stock is not planned as a made part.

import { describe, expect, it } from "vitest";
import { adviseMaterials, type BriefFacts, type PartFacts } from "../src/materials/advise";
import { defaultTiers, planManufacturing, type PlanRequest } from "../src/mfg/advisor";
import { fullAccess } from "../src/mfg/availability";
import { PROCESS_IDS } from "../src/mfg/profiles";
import { madeBlocks } from "../src/mfg/plan";
import { materialRecord } from "../src/library/materialDb";
import { evaluate } from "../src/lang/evaluator";
import type { CostGeometry } from "../src/mfg/cost";
import type { ProcessResult } from "../src/mfg/types";
import type { V3 } from "../src/kernel/recipe";

const box = (x: number, y: number, z: number): [V3, V3] => [
  [0, 0, 0],
  [x, y, z],
];

/** A 60 × 40 × 20 mm crank machined from a block, 60 % of it left. */
const crank: CostGeometry = { volume: 60 * 40 * 20 * 0.6, area: 2 * (60 * 40 + 40 * 20 + 60 * 20), bbox: box(60, 40, 20), projected: [800, 1200, 2400] };

/** A 2.5 mm plate, 211 × 80 mm. */
const plate: CostGeometry = { volume: 211 * 80 * 2.5, area: 2 * 211 * 80 + 2 * 2.5 * (211 + 80), bbox: box(211, 80, 2.5), projected: [200, 528, 16880], holes: 6 };

const part = (o: Partial<PartFacts> = {}): PartFacts => ({
  name: "crank",
  label: "Knee crank",
  count: 1,
  material: "Aluminum 7075",
  materialOwn: true,
  color: "#24272c",
  process: "cnc_mill",
  processOwn: true,
  volume: crank.volume,
  bbox: crank.bbox,
  loads: [],
  ...o,
});

const pass = (): ProcessResult => ({ key: "x|y", findings: [{ rule: "wall", status: "pass", title: "Walls are thick enough", detail: "" }], stats: {}, ms: 1 }) as unknown as ProcessResult;
const fits = (): PlanRequest["fits"] => Object.fromEntries(PROCESS_IDS.map((id) => [id, pass()]));
const request = (o: Partial<PlanRequest> = {}): PlanRequest => ({ part: part(), geometry: crank, brief: null, access: fullAccess({}), fits: fits(), tiers: defaultTiers(), labour: 20, ...o });

const kind = (material: string) => materialRecord(material)?.category;
const option = (a: ReturnType<typeof adviseMaterials>, name: string) => a.options.find((o) => o.name === name)!;
const criterion = (a: ReturnType<typeof adviseMaterials>, name: string, key: string) => option(a, name).criteria.find((k) => k.key === key);

describe("a part with no stated loads", () => {
  it("is held to the strength and stiffness of the metal it is drawn in", () => {
    const a = adviseMaterials({ brief: null, part: part(), keepProcess: false });
    expect(option(a, "PC").verdict).toBe("poor");
    const strength = criterion(a, "PC", "strength")!;
    expect(strength.grade).toBe("poor");
    expect(strength.why).toMatch(/\d % of the .*7075.* it is drawn in\. Nothing says what the part carries/);
    expect(criterion(a, "PC", "stiffness")!.grade).toBe("poor");
    // the further short, the more it counts; being stronger earns nothing more than matching it
    expect(strength.weight).toBeGreaterThan(criterion(a, "Aluminum 6061", "strength")!.weight);
    expect(criterion(a, "Steel 4140", "strength")!.score).toBe(1);
    expect(criterion(a, "Aluminum 7075", "strength")!.score).toBe(1);
    expect(a.options.findIndex((o) => o.name === "Aluminum 7075")).toBeLessThan(a.options.findIndex((o) => o.name === "PC"));
  });

  it("is held to the brief's material too, but not to a process's usual one nobody chose", () => {
    const brief: BriefFacts = { exposure: [], priorities: [], material: "Aluminum 6061" };
    const briefs = adviseMaterials({ brief, part: part({ material: "Aluminum 6061", materialOwn: false }), keepProcess: false });
    expect(criterion(briefs, "PETG", "strength")!.grade).toBe("poor");
    const loose = adviseMaterials({ brief: null, part: part({ material: "PLA", materialOwn: false, process: "fdm" }) });
    expect(criterion(loose, "PETG", "strength")!.weight).toBe(0);
    expect(criterion(loose, "PETG", "stiffness")!.weight).toBe(0);
  });

  it("is not printed in plastic when it is machined in metal, and the print says why it is weak", () => {
    const plan = planManufacturing(request());
    for (const t of plan.tiers) {
      expect(t.recommended).toBeDefined();
      expect(kind(t.recommended!.material)).not.toBe("plastic");
      expect(kind(t.cheapest!.material)).not.toBe("plastic");
    }
    const fdm = plan.routes.find((r) => r.process === "fdm")!;
    expect(fdm.materialScore).toBeLessThan(0.5);
    expect(fdm.cons.join("; ")).toMatch(/is a weak fit for the use \(weaker/);
    expect(fdm.pros.join("; ")).not.toMatch(/suits the use/);
  });

  it("keeps a rubber part soft", () => {
    const a = adviseMaterials({ brief: null, part: part({ name: "foot", label: "Foot", material: "TPU", process: "fdm" }) });
    expect(a.recommended).toBe("TPU");
    expect(a.basis.join(" ")).toContain("soft (from its material)");
    const rigid = criterion(a, "PETG", "need:soft")!;
    expect(rigid.grade).toBe("poor");
    expect(option(a, "PETG").verdict).not.toBe("unsuitable");
  });
});

describe("another kind of material", () => {
  it("is only recommended when it is rated as well as the part's own", () => {
    const belly = part({ name: "belly", label: "Belly plate", material: "Carbon fiber", process: "laser_cut", cutter: "waterjet", volume: plate.volume, bbox: plate.bbox });
    const plan = planManufacturing(request({ part: belly, geometry: plate }));
    const kept = Math.max(...plan.routes.filter((r) => !r.materialChange && r.materialVerdict !== "none").map((r) => r.materialScore));
    for (const t of plan.tiers) {
      const r = t.recommended!;
      if (kind(r.material) !== "composite") expect(r.materialScore).toBeGreaterThanOrEqual(kept);
    }
    expect(plan.tiers[0].recommended!.material).toBe("Carbon fiber");
  });
});

describe("a part cut on a named cutter", () => {
  it("cuts carbon plate on a waterjet, which a laser would char", () => {
    const facts = (cutter?: string) => part({ name: "belly", label: "Belly plate", material: "Carbon fiber", process: "laser_cut", cutter, volume: plate.volume, bbox: plate.bbox });
    const water = adviseMaterials({ brief: null, part: facts("waterjet"), keepProcess: true });
    expect(option(water, "Carbon fiber").verdict).not.toBe("unsuitable");
    expect(criterion(water, "Carbon fiber", "making")!.grade).toBe("good");
    const laser = adviseMaterials({ brief: null, part: facts("co2"), keepProcess: true });
    expect(option(laser, "Carbon fiber").verdict).toBe("unsuitable");
    // the shop picks the cutter: the material's own caution stands
    const shop = adviseMaterials({ brief: null, part: facts(), keepProcess: true });
    expect(option(shop, "Carbon fiber").verdict).toBe("unsuitable");
    // and the plan offers the waterjet route in the part's own carbon
    const plan = planManufacturing(request({ part: facts("waterjet"), geometry: plate }));
    expect(plan.routes.find((r) => r.process === "laser_cut")!.material).toBe("Carbon fiber");
  });
});

describe("the brief's look", () => {
  const brief: BriefFacts = { exposure: [], priorities: [], look: "Black anodised body with white printed covers, clear anodised thighs, carbon shanks and black rubber feet" };
  const look = (o: Partial<PartFacts>, name: string) => criterion(adviseMaterials({ brief, part: part(o), keepProcess: false }), name, "look")!;

  it("is read for each part from the words that name it", () => {
    const cover = { name: "cover", label: "Top cover", material: "ASA", process: "fdm" as const };
    expect(look(cover, "ASA").grade).toBe("good");
    expect(look(cover, "Aluminum 6061").grade).toBe("ok");
    const shank = { name: "fl_tube", label: "Shank tube, front left", material: "Carbon fiber", process: "cnc_mill" as const };
    expect(look(shank, "Carbon fiber").grade).toBe("good");
    expect(look(shank, "Aluminum 7075").why).toMatch(/carbon fibre; .* would only imitate it/);
    expect(look({ name: "fl_foot", label: "Foot", material: "TPU", process: "fdm" }, "TPU").grade).toBe("good");
  });

  it("reads clear anodising as a finish, not a see-through part", () => {
    const thigh = { name: "fr_thigh", label: "Thigh plate, front right" };
    expect(look(thigh, "Aluminum 7075").grade).toBe("good");
    expect(look(thigh, "PC").grade).toBe("ok");
  });

  it("takes the whole look for a part it does not name", () => {
    const belly = { name: "belly", label: "Belly plate", material: "Carbon fiber", process: "cnc_mill" as const };
    expect(look(belly, "Aluminum 7075").grade).toBe("good");
    expect(look(belly, "Carbon fiber").grade).toBe("good");
  });
});

describe("the make panel's parts", () => {
  it("leaves out bought stock marked process: false, as the parts list and build pack do", () => {
    const model = evaluate(`
design "stock"
part arm { material: "Aluminum 6061"  process: mfg.cnc_mill(tool_d: 6)  body box(80, 20, 10) }
part tube { material: "Carbon fiber"  process: false  body tube(od: 20, id: 17, h: 120, at: (0, 40, 0)) }
`);
    expect(madeBlocks(model).map((b) => b.name)).toEqual(["arm"]);
  });
});
