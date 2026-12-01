// Every modelling tool over its list (app/modelTool.ts TOOLS): what it would do shows on the model before it is
// applied, and each tool with handles has them on that result, each handle setting its value of the tool's form and
// moving with it (app/toolRigs.ts). And the shape a tool that works on a spot shows under the pointer before its
// first click. The view is stood in for by the parts' placements and boxes.

import * as THREE from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/kernel/client", () => {
  const none = () => undefined;
  return { kernel: { onReset: none, subscribe: none }, detailKernel: { onReset: none, subscribe: none } };
});

import { evaluateOnly, useDesign } from "../src/core/engine";
import { useView } from "../src/app/view";
import type { SpotRef } from "../src/app/spot";
import { xformMatrix } from "../src/kernel/recipe";
import { HANDLED, PICKS, TOOLS, TOOL_START, commandFor, cutFor, type ToolForm, type ToolId } from "../src/app/modelTool";
import { toolPlan, type ToolPlan } from "../src/app/toolTrial";
import { ghostOf, sectionRig, tipOf, toolRigs, type RigInputs, type RigView } from "../src/app/toolRigs";

const SRC = `design "Tools"
part plate {
  color: #4f7cff
  body box(60, 40, 10)
}
part peg {
  color: #e0a040
  body cylinder(d: 12, h: 24, at: (15, 0, -4))
}
`;

/** The parts' boxes in their own frames, as the view's meshes give them. */
const BOXES: Record<string, [number[], number[]]> = { plate: [[-30, -20, 0], [30, 20, 10]], peg: [[9, -6, -4], [21, 6, 20]] };

function view(): RigView {
  const model = useDesign.getState().model!;
  return {
    matrixOf: (id) => {
      const p = model.parts.find((q) => q.id === id);
      return p ? new THREE.Matrix4().fromArray(xformMatrix(p.xf)) : null;
    },
    boxOf: (id) => (BOXES[id] ? new THREE.Box3(new THREE.Vector3(...BOXES[id][0]), new THREE.Vector3(...BOXES[id][1])) : null),
    eye: new THREE.Vector3(200, -200, 150),
    right: new THREE.Vector3(1, 1, 0).normalize(),
    // the plate's top edge at the front: across the top (backwards) or down the front, whichever was clicked
    edgeNear: (id, local, normal) => {
      if (id !== "plate") return null;
      const top = !normal || normal.z > -normal.y;
      return { at: new THREE.Vector3(Math.max(-30, Math.min(30, local.x)), -20, 10), across: new THREE.Vector3(0, top ? 1 : 0, top ? 0 : -1) };
    },
  };
}

/** The plate's top, at a point on it. */
const top = (x = 24, y = -12): SpotRef => ({ partId: "plate", label: "plate", local: [x, y, 10], point: [x, y, 10], normal: [0, 0, 1], localNormal: [0, 0, 1] });

/** How each tool is used on the sample: the spot clicked or the parts selected, and its form. */
const USE: Record<ToolId, { spot?: SpotRef; selected?: string[]; form?: Partial<ToolForm> }> = {
  box: { spot: top() },
  cylinder: { spot: top(22, 13) },
  hole: { spot: top(4, -12) },
  fillet: { spot: { ...top(24, -20), local: [24, -20, 9.6] } },
  chamfer: { spot: { ...top(24, -20), local: [24, -20, 9.6] } },
  shell: { spot: top(4, 12) },
  move: { selected: ["peg"], form: { dz: 10 } },
  rotate: { selected: ["peg"], form: { axis: 1 } },
  // the toolbar's Copy starts with no offset: beside the original
  copy: { selected: ["peg"], form: { dx: 0, dy: 0, dz: 0 } },
  pattern: { selected: ["peg"], form: { count: 3, gap: 25, patAxis: 1 } },
  mirror: { selected: ["peg"], form: { mAxis: 0, mAt: 40 } },
  subtract: { selected: ["plate", "peg"] },
  delete: { selected: ["peg"] },
};

let form: ToolForm;
let spot: SpotRef | null;

function setUp(t: ToolId): { plan: ToolPlan; inp: RigInputs } {
  const u = USE[t];
  form = { ...TOOL_START, ...u.form };
  spot = u.spot ?? null;
  useView.setState({ selected: u.selected ?? [] });
  const model = useDesign.getState().model;
  const cmd = commandFor(t, form, spot, cutFor(model, u.selected ?? [], form));
  if (!cmd) throw new Error(`${t}: no command`);
  const plan = toolPlan(cmd, spot);
  if ("why" in plan) throw new Error(`${t}: ${plan.why}`);
  const inp: RigInputs = {
    tool: t,
    plan,
    spot,
    sources: spot ? [spot.partId] : (u.selected ?? []),
    form: () => form,
    setForm: (p) => void (form = { ...form, ...p }),
    setSpot: (s) => void (spot = s),
    view: view(),
  };
  return { plan, inp };
}

beforeEach(() => {
  useDesign.setState({ source: SRC, model: evaluateOnly(SRC) });
  useView.setState({ selected: [] });
});

describe("every tool, over the toolbar's list", () => {
  it.each(TOOLS.map((t) => t.id))("%s shows what it would do before it is applied", (t) => {
    const { plan } = setUp(t);
    expect(plan.parts.length).toBeGreaterThan(0);
  });

  it.each([...HANDLED])("%s has handles on its result, each setting its value and moving with it", (t) => {
    const { inp } = setUp(t);
    const rigs = toolRigs(inp);
    expect(rigs.length).toBeGreaterThan(0);
    for (const r of rigs) {
      if (r.kind === "ball") continue;
      const v0 = r.get();
      const v1 = r.only ? r.only(v0 * 1.6 + 1) : v0 + 7;
      r.set(v1);
      expect(r.get(), r.id).toBeCloseTo(v1, 6);
      if (r.kind === "size") {
        // a size's arrow sits at its value: a bigger value puts it further along its way
        const a = tipOf(r, v0);
        const b = tipOf(r, v1);
        expect(b.clone().sub(a).dot(r.dir), r.id).toBeGreaterThan(0);
      }
      // the tool's command follows the value
      const again = commandFor(t, form, spot, cutFor(useDesign.getState().model, USE[t].selected ?? [], form));
      expect(again, r.id).not.toBeNull();
      r.set(v0);
    }
  });

  it("tools that work on a spot light it, and the others work on the selection", () => {
    for (const t of TOOLS.map((x) => x.id)) {
      if (PICKS[t]) expect(USE[t].spot, t).toBeDefined();
      else expect(USE[t].selected?.length, t).toBeGreaterThan(0);
    }
  });
});

describe("the handles where they sit", () => {
  it("a box on the plate's top: its height arrow on top of it, its sides square to the eye", () => {
    const { inp } = setUp("box");
    const rigs = toolRigs(inp);
    const h = rigs.find((r) => r.id === "box:h")!;
    // stands on the face clicked: the height arrow starts on the plate's top and points up
    expect(h.at().z).toBeCloseTo(10, 6);
    expect(h.dir.z).toBeCloseTo(1, 6);
    expect(tipOf(h, 10).z).toBeCloseTo(20, 6);
    const w = rigs.find((r) => r.id === "box:w")!;
    // the side arrow faces the eye (which looks from +x)
    expect(w.dir.x).toBeGreaterThan(0);
  });

  it("a hole: its diameter steps through screw sizes, and its dot slides it on the face's grid", () => {
    const { inp } = setUp("hole");
    const rigs = toolRigs(inp);
    const d = rigs.find((r) => r.id === "hole:d")!;
    // a size between two screw sizes goes to the nearer
    expect(d.only!(5.4)).toBeCloseTo(d.only!(5.9), 6);
    d.set(d.only!(5.6));
    expect(form.size).toBe("M5");
    const ball = rigs.find((r) => r.id === "hole:at")!;
    ball.slide!(new THREE.Vector3(7.3, -11.1, 10));
    expect(spot?.local).toEqual([7.5, -11, 10]);
    expect(spot?.point).toEqual([7.5, -11, 10]);
  });

  it("a fillet's arrow lies across the face clicked from the edge, ending where the round begins, and stops at the largest", () => {
    const { inp } = setUp("fillet");
    const [r] = toolRigs({ ...inp, largest: (id) => (id === "round:r" ? 3.5 : undefined) });
    expect(r.id).toBe("round:r");
    // clicked on the top by the front edge: from the edge backwards across the top
    expect(r.at().toArray()).toEqual([24, -20, 10]);
    expect(tipOf(r, 2).toArray().map((x) => Math.round(x * 1000) / 1000)).toEqual([24, -18, 10]);
    expect(r.max!()).toBe(3.5);
    expect(r.maxWord).toBe("largest radius");
    // a radius that changes along the edge has no one size to drag
    form = { ...form, roundKind: "grow" };
    expect(toolRigs(inp)).toEqual([]);
  });

  it("a chamfer clicked on the front face: its arrow runs down the front", () => {
    const { inp } = setUp("chamfer");
    spot = { ...spot!, local: [10, -20, 9.5], normal: [0, -1, 0], localNormal: [0, -1, 0] };
    const [r] = toolRigs({ ...inp, spot });
    expect(r.at().toArray()).toEqual([10, -20, 10]);
    expect(r.dir.toArray().map((x) => Math.round(x * 1000) / 1000 + 0)).toEqual([0, 0, -1]);
  });

  it("a hole not through has an arrow for its depth", () => {
    const { inp } = setUp("hole");
    form = { ...form, through: false, depth: 6 };
    expect(toolRigs(inp).map((r) => r.id)).toContain("hole:depth");
  });

  it("a pattern: its spacing arrow at the last copy, + and − for more or fewer", () => {
    const { inp } = setUp("pattern");
    const [gap] = toolRigs(inp);
    // the peg's middle is at y = 0; three copies 25 apart: the last at y = 50
    expect(tipOf(gap, 25).y).toBeCloseTo(50, 6);
    gap.more!(1);
    expect(form.count).toBe(4);
    gap.more!(-5);
    expect(form.count).toBe(2);
  });

  it("a copy with no offset: its arrows where the plan puts it, beside the original", () => {
    const { inp, plan } = setUp("copy");
    const rigs = toolRigs(inp);
    const added = plan.parts.find((x) => x.change === "added")!;
    const m = new THREE.Matrix4().fromArray(xformMatrix(added.part.xf));
    const c = new THREE.Vector3(15, 0, 8).applyMatrix4(m);
    expect(rigs[0].at().distanceTo(c)).toBeLessThan(1e-6);
    // dragging one arrow keeps the offset beside it along the others
    rigs[0].set(rigs[0].get() + 5);
    expect([form.dx, form.dy, form.dz]).toEqual([c.x - 15 + 5, c.y, 0]);
  });

  it("a section's arrow slides its plane, within the model", () => {
    let t = 0.5;
    const grip = () => ({ at: new THREE.Vector3(0, 0, 3), axis: 2 as const, xOf: (s: number) => -4 + 24 * s, tOf: (x: number) => (x + 4) / 24 });
    const r = sectionRig(grip, () => t, (s) => void (t = s))!;
    expect(r.get()).toBeCloseTo(8, 6);
    r.set(14);
    expect(t).toBeCloseTo(0.75, 6);
    r.set(100);
    expect(t).toBe(1);
    expect(sectionRig(() => null, () => t, () => undefined)).toBeNull();
  });
});

describe("the shape under the pointer before the first click", () => {
  const I = new THREE.Matrix4();
  const up = new THREE.Vector3(0, 0, 1);

  it("a box stands on the face", () => {
    const g = ghostOf("box", { ...TOOL_START, w: 20, d: 10, h: 6 }, new THREE.Vector3(5, 5, 10), up, I, null)!;
    expect(g.shape).toBe("box");
    expect(new THREE.Vector3().setFromMatrixPosition(g.matrix).toArray()).toEqual([5, 5, 13]);
  });

  it("a hole goes into the part, right through it when it is through", () => {
    const box = new THREE.Box3(new THREE.Vector3(-30, -20, 0), new THREE.Vector3(30, 20, 10));
    const g = ghostOf("hole", { ...TOOL_START, size: "M3", through: true }, new THREE.Vector3(5, 5, 10), up, I, box)!;
    const mid = new THREE.Vector3().setFromMatrixPosition(g.matrix);
    expect(mid.z).toBeLessThan(10);
    // through the 10 mm plate and a little past, not the length of the plate's box from corner to corner
    expect(g.size[1]).toBeGreaterThan(10);
    expect(g.size[1]).toBeLessThan(12);
    expect(g.open).toBe(true);
    const blind = ghostOf("hole", { ...TOOL_START, size: "M3", through: false, depth: 4 }, new THREE.Vector3(5, 5, 10), up, I, box)!;
    expect(new THREE.Vector3().setFromMatrixPosition(blind.matrix).z).toBeCloseTo(8, 6);
  });

  it("a cylinder stands out of the face; tools that add nothing there show nothing", () => {
    const g = ghostOf("cylinder", { ...TOOL_START, cd: 8, ch: 12 }, new THREE.Vector3(0, 0, 10), up, I, null)!;
    expect(new THREE.Vector3().setFromMatrixPosition(g.matrix).z).toBeCloseTo(16, 6);
    expect(ghostOf("fillet", TOOL_START, new THREE.Vector3(), up, I, null)).toBeNull();
  });
});
