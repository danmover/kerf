// Two takes side by side in the 3D view: what goes on the right when the user asks without saying (another study, else
// the version before), which study the left shows, how two values read in words, one colour scale for both halves,
// the probe's way between the shape as drawn and the parts before the load, and Claude's set_view compare.

import * as THREE from "three";
import { beforeEach, describe, expect, it } from "vitest";
import { besideWords, compareWith, defaultWith, differenceWords, leftStudy, previousVersion, sameWith, setSplit, SPLIT_MAX, SPLIT_MIN, stopComparing, useCompare, versionWith } from "../src/app/compare";
import { ResultsOverlay, fieldRange, sharedRange } from "../src/ui/viewport/resultsOverlay";
import type { StructuralResult } from "../src/analysis/fe/structural";
import type { VersionRecord } from "../src/persist/db";
import { evaluate } from "../src/lang/evaluator";
import { useDesign } from "../src/core/engine";
import { useProject } from "../src/app/project";
import { useAnalysis } from "../src/analysis/runtime";
import { runViewTool, VIEW_TOOL_DEFS } from "../src/ai/viewTools";

const version = (id: string, ts: number, source: string, message = ""): VersionRecord => ({ id, projectId: "p", ts, author: "you", message, source });

describe("what goes beside the design", () => {
  const versions = [version("v1", 1, "a", "First go"), version("v2", 2, "b", "Thicker arm"), version("v3", 3, "c")];

  it("takes the newest saved version that differs from the design as it is", () => {
    expect(previousVersion(versions, "c")?.id).toBe("v2");
    expect(previousVersion(versions, "z")?.id).toBe("v3");
    expect(previousVersion([version("v1", 1, "c")], "c")).toBeNull();
    expect(previousVersion([], "c")).toBeNull();
  });

  it("prefers another study when one is shown, else the version before, else another study", () => {
    expect(defaultWith(["Push", "Twist"], "Push", versions, "c")).toEqual({ kind: "study", label: "Twist" });
    expect(defaultWith(["Push", "Twist"], null, versions, "c")).toEqual({ kind: "design", label: "Thicker arm", source: "b", version: "v2" });
    expect(defaultWith(["Push", "Twist"], null, [], "c")).toEqual({ kind: "study", label: "Push" });
    expect(defaultWith(["Push"], "Push", versions, "c")).toMatchObject({ kind: "design", version: "v2" });
    expect(defaultWith(["Push"], "Push", [], "c")).toBeNull();
    expect(defaultWith([], null, [], "c")).toBeNull();
    // a version saved without a message still has a name beside the design
    expect(versionWith(version("v9", 9, "q")).label).toBe("An earlier version");
  });

  it("shows a study on the left that is not the one on the right", () => {
    const twist = { kind: "study" as const, label: "Twist" };
    expect(leftStudy(twist, ["Push", "Twist"], "Push")).toBe("Push");
    expect(leftStudy(twist, ["Push", "Twist"], "Twist")).toBe("Push");
    expect(leftStudy(twist, ["Push", "Twist"], null)).toBe("Push");
    expect(leftStudy(twist, ["Twist"], null)).toBeNull();
    expect(leftStudy(twist, ["Push", "Twist", "Drop"], null, "Drop")).toBe("Drop");
    // another version keeps the study shown (or none), and solves it on the version too
    const before = versionWith(version("v2", 2, "b"));
    expect(leftStudy(before, ["Push", "Twist"], "Twist")).toBe("Twist");
    expect(leftStudy(before, ["Push", "Twist"], null)).toBeNull();
  });

  it("knows two picks show the same thing: a study by its label, a design by its source", () => {
    expect(sameWith({ kind: "study", label: "Push" }, { kind: "study", label: "Push" })).toBe(true);
    expect(sameWith({ kind: "study", label: "Push" }, { kind: "study", label: "Twist" })).toBe(false);
    expect(sameWith({ kind: "design", label: "A", source: "x" }, { kind: "design", label: "B", source: "x", version: "v1" })).toBe(true);
    expect(sameWith({ kind: "study", label: "x" }, { kind: "design", label: "x", source: "x" })).toBe(false);
    expect(sameWith(null, null)).toBe(true);
    expect(sameWith(null, { kind: "study", label: "Push" })).toBe(false);
  });

  it("keeps the line between the halves inside the view, and forgets the right half's result when it closes", () => {
    setSplit(0.05);
    expect(useCompare.getState().split).toBe(SPLIT_MIN);
    setSplit(2);
    expect(useCompare.getState().split).toBe(SPLIT_MAX);
    setSplit(Number.NaN);
    expect(useCompare.getState().split).toBe(0.5);
    compareWith({ kind: "study", label: "Twist" });
    useCompare.setState({ result: {} as StructuralResult });
    stopComparing();
    expect(useCompare.getState()).toMatchObject({ with: null, result: null });
  });
});

describe("how two values read in words", () => {
  it("says how much higher or lower, as a share or as times", () => {
    expect(differenceWords(10, 7.2)).toBe("28% lower");
    expect(differenceWords(10, 13)).toBe("30% higher");
    expect(differenceWords(10, 10.15)).toBe("about the same");
    expect(differenceWords(0, 0)).toBe("about the same");
    expect(differenceWords(0, 5)).toBe("higher");
    expect(differenceWords(2, 23)).toBe("12× higher");
    expect(differenceWords(100, 4)).toBe("96% lower");
    expect(differenceWords(1, 25)).toBe("25× higher");
    expect(differenceWords(Number.NaN, 1)).toBe("");
  });

  it("calls a value near nothing on the colour scale much higher or lower, not hundreds of times", () => {
    expect(differenceWords(0.02, 2.89, 23.96)).toBe("much higher");
    expect(differenceWords(2.89, 0.02, 23.96)).toBe("much lower");
    expect(differenceWords(0.02, 0.1, 23.96)).toBe("about the same");
    expect(differenceWords(5, 7, 23.96)).toBe("40% higher");
    expect(differenceWords(0.02, 0.21, 6.86)).toBe("a little higher");
    // the right half's probe says it of the right against the left
    expect(besideWords(0.21, 0.23)).toBe("10% higher than the left");
    expect(besideWords(0.21, 0.212)).toBe("About the same as the left");
    expect(besideWords(2.5, 0.02, 23.96)).toBe("Much lower than the left");
  });
});

/** a result with just its ranges, for the colour scale */
const ranged = (ranges: StructuralResult["ranges"]) => ({ ranges }) as unknown as StructuralResult;

describe("one colour scale for both halves", () => {
  const a = ranged({ stress: [0, 30], disp: [0, 0.2], strain: [-1e-3, 2e-3], safety: [1.5, 9], temp: [20, 60] } as StructuralResult["ranges"]);
  const b = ranged({ stress: [0, 50], disp: [0, 0.1], strain: [-3e-3, 1e-3], safety: [0.8, 4], temp: [25, 90] } as StructuralResult["ranges"]);

  it("spans both results, so a colour means the same value on each side", () => {
    expect(sharedRange(a, b, "stress")).toEqual([0, 50]);
    expect(sharedRange(a, b, "disp")).toEqual([0, 0.2]);
    expect(sharedRange(a, b, "strain")).toEqual([-3e-3, 3e-3]);
    expect(sharedRange(a, b, "temp")).toEqual([20, 90]);
    // safety and fatigue life are drawn on fixed scales already
    expect(sharedRange(a, b, "safety")).toEqual(fieldRange(a, "safety"));
  });
});

/** a one-triangle result with a volume inside, as the overlay draws it */
function plate(): StructuralResult {
  const n = 2 * 2 * 2;
  const at: [number, number, number] = [0, 0, 0];
  return {
    parts: [
      {
        id: "p",
        name: "plate",
        positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
        disp: new Float32Array(9),
        stress: new Float32Array([1, 2, 3]),
        strain: new Float32Array(3),
        safety: new Float32Array([5, 4, 3]),
      },
    ],
    supports: [],
    loads: [],
    gravity: null,
    hotSpots: [],
    ranges: { stress: [0, 3], disp: [0, 1], strain: [0, 0], safety: [3, 5] },
    maxStress: { value: 3, at },
    maxDisp: { value: 1, at },
    maxStrain: { value: 0, at },
    minSafety: { value: 3, at },
    // every sample inside moved 1 mm along +X
    interior: { origin: [0, 0, 0], step: [5, 5, 5], n: [2, 2, 2], stress: new Float32Array(n).fill(2), util: new Float32Array(n), disp: new Float32Array(3 * n).map((_, i) => (i % 3 === 0 ? 1 : 0)) },
  } as unknown as StructuralResult;
}

describe("the results drawn beside each other", () => {
  // labels are drawn on 2D canvases; a stand-in is enough here
  const ctx = new Proxy({}, { get: (_t, k) => (k === "measureText" ? () => ({ width: 40 }) : () => undefined), set: () => true });
  (globalThis as { document?: unknown }).document ??= { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
  const shades = (o: ResultsOverlay) => [...((o as unknown as { parts: { tAttr: THREE.BufferAttribute }[] }).parts[0].tAttr.array as Float32Array)];

  it("colours by the shared scale when one is given, and by its own when it is taken away", () => {
    const o = new ResultsOverlay(plate());
    // no sweep running: the colours show from the start (a result drawn without one was grey all over)
    expect((o as unknown as { uniforms: { uReveal: { value: THREE.Vector4 } } }).uniforms.uReveal.value.w).toBe(0);
    const cfg = { field: "stress" as const, scale: 0, animate: false, safetyTarget: 2 };
    o.configure(cfg);
    expect(shades(o).map((t) => +t.toFixed(4))).toEqual([0.3333, 0.6667, 1]);
    // the other side reached 6 MPa: this side's 3 MPa is halfway up the scale, not at its top
    o.configure({ ...cfg, range: [0, 6] });
    expect(shades(o).map((t) => +t.toFixed(4))).toEqual([0.1667, 0.3333, 0.5]);
    o.configure(cfg);
    expect(shades(o)[2]).toBe(1);
    o.dispose();
  });

  it("finds a point of the shape as drawn on the parts before the load and back, and reads the value there", () => {
    const o = new ResultsOverlay(plate());
    o.configure({ field: "stress", scale: 10, animate: false, safetyTarget: 2 });
    const rest = new THREE.Vector3(5, 5, 5);
    const drawn = o.drawnPoint(rest);
    expect(drawn.toArray().map((x) => +x.toFixed(6))).toEqual([15, 5, 5]);
    expect(o.restPoint(drawn).distanceTo(rest)).toBeLessThan(1e-6);
    expect(o.valueInside(drawn)).toBeCloseTo(2, 6);
    expect(o.valueAtRest(rest)).toBeCloseTo(2, 6);
    // well outside the parts this result covers: no value, rather than the nearest sample's
    expect(o.valueAtRest(new THREE.Vector3(40, 0, 0))).toBeNull();
    expect(o.hasPart("plate")).toBe(true);
    expect(o.hasPart("arm")).toBe(false);
    o.dispose();
  });
});

const SRC = `design "Beam"
part beam { body box(100, 10, 10) }
analysis "Push down" {
  parts: [beam]
  fix: face(beam, -X)
  load: force(face(beam, +X), (0, 0, -100N))
}
analysis "Push sideways" {
  parts: [beam]
  fix: face(beam, -X)
  load: force(face(beam, +X), (0, 100N, 0))
}
`;

describe("Claude sets two takes side by side", () => {
  beforeEach(() => {
    useDesign.setState({ source: SRC, model: evaluate(SRC) });
    useProject.setState({ current: null, versions: [version("v1", 1, SRC.replace("100, 10, 10", "100, 8, 8"), "Slimmer beam"), version("v2", 2, SRC)] });
    useAnalysis.setState({ shown: null });
    stopComparing();
  });

  it("puts another study on the right and shows a study on the left", async () => {
    const r = await runViewTool("set_view", { compare: { study: "push sideways" } });
    expect(r?.isError).toBeFalsy();
    expect(useCompare.getState().with).toEqual({ kind: "study", label: "Push sideways" });
    expect(useAnalysis.getState().shown).toBe("Push down");
    expect(String(r?.content)).toContain(`"Push down" on the left`);
    // with nothing named, the other study goes beside the one shown
    stopComparing();
    useAnalysis.setState({ shown: "Push sideways" });
    expect((await runViewTool("set_view", { compare: {} }))?.isError).toBeFalsy();
    expect(useCompare.getState().with).toEqual({ kind: "study", label: "Push down" });
    expect(useAnalysis.getState().shown).toBe("Push sideways");
  });

  it("sets the version before beside the design, with the study shown solved on it", async () => {
    useAnalysis.setState({ shown: "Push down" });
    const r = await runViewTool("set_view", { compare: { version: "previous" } });
    expect(r?.isError).toBeFalsy();
    expect(useCompare.getState().with).toMatchObject({ kind: "design", version: "v1", label: "Slimmer beam" });
    expect(String(r?.content)).toContain("solved on it as well");
    expect(String(r?.content)).toContain("parts that differ are marked");
    expect((await runViewTool("set_view", { compare: { version: "v1" } }))?.isError).toBeFalsy();
    expect((await runViewTool("set_view", { compare: { version: "v404" } }))?.isError).toBe(true);
  });

  it("says what is wrong when it cannot, and goes back to one view", async () => {
    const missing = await runViewTool("set_view", { compare: { study: "Drop" } });
    expect(missing?.isError).toBe(true);
    expect(String(missing?.content)).toContain(`"Push down", "Push sideways"`);
    expect((await runViewTool("set_view", { compare: { study: "Push down", left: "Push down" } }))?.isError).toBe(true);
    expect((await runViewTool("set_view", { compare: { study: "Push down", version: "previous" } }))?.isError).toBe(true);
    // no compare_designs has run: no alternatives to show
    expect((await runViewTool("set_view", { compare: { alternative: "Thicker" } }))?.isError).toBe(true);
    expect((await runViewTool("set_view", { compare: { bogus: 1 } }))?.isError).toBe(true);
    expect(useCompare.getState().with).toBeNull();
    await runViewTool("set_view", { compare: { study: "Push sideways" } });
    const off = await runViewTool("set_view", { compare: { off: true } });
    expect(off?.isError).toBeFalsy();
    expect(useCompare.getState().with).toBeNull();
  });

  it("offers compare in set_view's input", () => {
    const def = VIEW_TOOL_DEFS.find((t) => t.name === "set_view")!;
    expect(Object.keys(def.input_schema.properties)).toContain("compare");
  });
});
