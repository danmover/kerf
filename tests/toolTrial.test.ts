// Modelling tools tried before they are made (app/toolTrial.ts): the design read with the tool's command in it and
// compared part by part with the design as it is, each part the command reshapes built a step on from the part as it
// is (so the faces it made show), parts added built or taken from a part already built, parts moved or taken away
// drawn from the part as it is. The kernel worker is stood in for by the kernel itself, in this process.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOC } from "./occt";

const h = vi.hoisted(() => ({ asked: [] as { key: string; prev: { key: string; ops: number } | null }[] }));
vi.mock("../src/kernel/client", async () => {
  const { buildStage } = await import("../src/kernel/stages");
  const none = () => undefined;
  return {
    kernel: {
      stage: (req: Parameters<typeof buildStage>[0]) => {
        h.asked.push({ key: req.key, prev: req.prev });
        return { promise: Promise.resolve().then(() => buildStage(req)), cancel: none };
      },
      onReset: none,
      subscribe: none,
    },
    detailKernel: { onReset: none, subscribe: none },
  };
});

import { dropStages } from "../src/kernel/stages";
import { recipeHash, xformMatrix, type PartRecipe } from "../src/kernel/recipe";
import type { MeshData } from "../src/kernel/build";
import { evaluateOnly, meshes, useDesign } from "../src/core/engine";
import { useView } from "../src/app/view";
import type { SpotRef } from "../src/app/spot";
import { HANDLED, PICKS, TOOL_START, commandFor, cutFor, type ToolForm, type ToolId } from "../src/app/modelTool";
import { partsChanged, sharedSteps, toolPlan, tryPlan, type ToolPlan } from "../src/app/toolTrial";
import type { QuickCommand } from "../src/core/quickCommands";

const SRC = `design "Tools"

part plate {
  color: #4f7cff
  body box(40, 30, 10)
}

part lid {
  label: "Top lid"
  color: #888888
  body box(40, 30, 3, at: (0, 0, 20))
}
`;

beforeAll(async () => {
  await loadOC();
}, 120_000);

beforeEach(() => {
  dropStages();
  meshes.clear();
  h.asked = [];
  useDesign.setState({ source: SRC, model: evaluateOnly(SRC) });
  useView.setState({ selected: [] });
});

/** The plate's top, at a point on it. */
const top = (x = 5, y = 0): SpotRef => ({ partId: "plate", label: "plate", local: [x, y, 10], point: [x, y, 10], normal: [0, 0, 1], localNormal: [0, 0, 1] });
const form = (f: Partial<ToolForm> = {}): ToolForm => ({ ...TOOL_START, ...f });

function plan(cmd: QuickCommand | null, spot: SpotRef | null = null): ToolPlan {
  if (!cmd) throw new Error("no command");
  const p = toolPlan(cmd, spot);
  if ("why" in p) throw new Error(p.why);
  return p;
}

describe("the steps two recipes share", () => {
  const box = { t: "box" as const, w: 40, d: 30, h: 10, at: [0, 0, 0] as [number, number, number], r: 0 };
  const hole = { op: "cut" as const, shape: { t: "hole" as const, d: 3.4, depth: 10, at: [5, 0, 10] as [number, number, number], dir: [0, 0, -1] as [number, number, number] } };
  const fillet = { op: "fillet" as const, r: 1, edges: { s: "all" as const } };
  const a: PartRecipe = { base: box, ops: [hole] };

  it("counts the steps alike from the start", () => {
    expect(sharedSteps(a, { base: box, ops: [hole, fillet] })).toBe(1);
    expect(sharedSteps(a, a)).toBe(1);
    expect(sharedSteps(a, { base: box, ops: [fillet, hole] })).toBe(0);
  });

  it("is −1 when the body differs, so nothing is carried on from", () => {
    expect(sharedSteps(a, { base: { ...box, h: 12 }, ops: [hole] })).toBe(-1);
  });
});

describe("the parts a command changes", () => {
  it("tells parts reshaped, added, moved and taken away apart", () => {
    const was = evaluateOnly(SRC);
    const now = evaluateOnly(
      SRC.replace("body box(40, 30, 10)", "body box(40, 30, 10)\n  cut hole(M3, through: true, at: (5, 0, 10))")
        .replace('label: "Top lid"', 'label: "Top lid"\n  at: (0, 0, 10)')
        .concat('\npart foot {\n  body box(10, 10, 4, at: (0, 0, -4))\n}\n'),
    );
    const out = partsChanged(was, now).map((p) => [p.id, p.change, p.at]);
    expect(out).toEqual([
      ["plate", "reshaped", 0],
      ["lid", "moved", -1],
      ["foot", "added", -1],
    ]);
    const gone = partsChanged(now, was).find((p) => p.id === "foot");
    expect(gone?.change).toBe("gone");
  });
});

describe("tools tried on a real solid", () => {
  it("a hole: the plate built on from its body alone, the hole's wall marked as made", async () => {
    const p = plan(commandFor("hole", form({ size: "M3", through: true }), top()), top());
    expect(p.parts.map((x) => [x.id, x.change, x.at])).toEqual([["plate", "reshaped", 0]]);
    const r = await tryPlan(p);
    if (!r?.ok) throw new Error("did not build");
    const [plate] = r.parts;
    // carried on from the plate's body, so only the hole's wall is new
    expect(h.asked[0].prev).toEqual({ key: recipeHash({ ...p.parts[0].part.recipe, ops: [] }), ops: 0 });
    expect(plate.changedFrom).toBeGreaterThan(0);
    expect(plate.changedFrom).toBeLessThan(plate.mesh.indices.length);
    // a size seen before comes back without the kernel
    const again = await tryPlan(plan(commandFor("hole", form({ size: "M3", through: true }), top()), top()));
    expect(again?.ok).toBe(true);
    expect(h.asked.length).toBe(1);
  });

  it("a box on a face: joined, the plate grows; as a part of its own, a new part all made", async () => {
    const joined = plan(commandFor("box", form({ w: 10, d: 10, h: 5, newPart: false }), top(0, 0)), top(0, 0));
    expect(joined.parts.map((x) => [x.id, x.change])).toEqual([["plate", "reshaped"]]);
    const own = plan(commandFor("box", form({ w: 10, d: 10, h: 5, newPart: true }), top(0, 0)), top(0, 0));
    expect(own.parts.map((x) => x.change)).toEqual(["added"]);
    const r = await tryPlan(own);
    if (!r?.ok) throw new Error("did not build");
    expect(r.parts[0].changedFrom).toBe(0);
    expect(h.asked[0].prev).toBeNull();
  });

  it("a pattern: its copies drawn from the part already built, where each goes", async () => {
    useView.setState({ selected: ["lid"] });
    const p = plan(commandFor("pattern", form({ patKind: "line", count: 3, gap: 50, patAxis: 0 }), null));
    expect(p.parts.map((x) => [x.id, x.change])).toEqual([
      ["lid2", "added"],
      ["lid3", "added"],
    ]);
    const lid = useDesign.getState().model!.parts.find((x) => x.id === "lid")!;
    const mesh = { positions: new Float32Array(9), normals: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), edges: new Float32Array(0) } as unknown as MeshData;
    meshes.set(lid.hash, { display: mesh } as never);
    const r = await tryPlan(p);
    if (!r?.ok) throw new Error("did not build");
    expect(h.asked).toEqual([]);
    expect(r.parts.map((x) => x.mesh)).toEqual([mesh, mesh]);
    expect(r.parts[1].matrix).toEqual(xformMatrix([{ op: "translate", v: [100, 0, 0] }]));
  });

  it("a delete: the part taken away, and nothing else", () => {
    useView.setState({ selected: ["lid"] });
    const p = plan(commandFor("delete", form(), null));
    expect(p.parts.map((x) => [x.id, x.change])).toEqual([["lid", "gone"]]);
  });

  it("a command that can't be made says why, and builds nothing", () => {
    // two parts and nothing selected: which to pattern is not known
    const p = toolPlan(commandFor("pattern", form(), null)!, null);
    expect("why" in p).toBe(true);
    expect(h.asked).toEqual([]);
  });

  it("a fillet too big for its part: why it doesn't build, and which part", async () => {
    useView.setState({ selected: ["plate"] });
    const r = await tryPlan(plan(commandFor("fillet", form({ r: 20 }), null)));
    expect(r?.ok).toBe(false);
    if (r && !r.ok) expect(r.id).toBe("plate");
  });
});

describe("each tool's form, as a command", () => {
  it("is null while it is not complete", () => {
    expect(commandFor("box", form({ w: 0 }), null)).toBeNull();
    expect(commandFor("pattern", form({ count: 1 }), null)).toBeNull();
    expect(commandFor("move", form({ dx: 0, dy: 0, dz: 0 }), null)).toBeNull();
    expect(commandFor("subtract", form(), null, { tool: "", target: "plate" })).toBeNull();
  });

  it("takes the spot clicked for edges and openings, else the whole part", () => {
    expect(commandFor("fillet", form({ r: 2 }), top())).toMatchObject({ k: "fillet", r: 2, edges: undefined });
    expect(commandFor("fillet", form({ r: 2 }), null)).toMatchObject({ k: "fillet", r: 2, edges: "all" });
    expect(commandFor("fillet", form({ roundKind: "grow", r: 1, r2: 4 }), top())).toMatchObject({ k: "fillet", r: 1, to: 4 });
    expect(commandFor("shell", form({ t: 2 }), top())).toMatchObject({ k: "shell", t: 2, open: "here" });
    expect(commandFor("shell", form({ t: 2, open: "closed" }), top())).toMatchObject({ k: "shell", open: null });
  });

  it("cuts the second part selected out of the first", () => {
    const model = useDesign.getState().model;
    expect(cutFor(model, ["plate", "lid"], form())).toMatchObject({ target: "plate", tool: "lid" });
  });

  it("every tool that works on a spot or has handles is one the tools know", () => {
    const tools: ToolId[] = ["box", "cylinder", "hole", "fillet", "chamfer", "shell", "move", "rotate", "copy", "pattern", "mirror", "subtract", "delete"];
    for (const t of [...Object.keys(PICKS), ...HANDLED]) expect(tools).toContain(t);
    // every tool's starting form makes a command (cut out needs its two parts, a hole its spot)
    for (const t of tools) {
      const c = commandFor(t, form({ dz: 10 }), t === "hole" ? top() : null, { tool: "lid", target: "plate" });
      expect(c, t).not.toBeNull();
    }
  });
});
