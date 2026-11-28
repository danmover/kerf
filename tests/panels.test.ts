// Where panels are: each task's layout (modelling, simulation, wiring, making),
// moving a panel to another area, floating it or giving it a window, asking
// for a panel where it isn't, and what is kept on the device.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};

type Panels = typeof import("../src/app/panels");
let P: Panels;
let useView: typeof import("../src/app/view").useView;

const LEFT = ["structure", "features", "params", "sketches", "decisions", "history"];
const BOTTOM = ["overview", "brief", "checks", "analysis", "wiring", "build", "sim", "apps", "make", "bom", "graph", "scripts", "code"];

beforeAll(async () => {
  P = await import("../src/app/panels");
  useView = (await import("../src/app/view")).useView;
  P.setPanelHomes([...LEFT.map((id) => ({ id, home: "left" as const })), ...BOTTOM.map((id) => ({ id, home: "bottom" as const })), { id: "chat", home: "right" }]);
  P.setPanelsActive(true);
});

beforeEach(() => {
  for (const t of P.TASKS) P.resetTask(t.id);
  P.setTask("model");
  useView.setState({ leftTab: "structure", dockTab: "overview", dockOpen: true });
});

describe("panels: layouts per task", () => {
  it("starts each task where Kerf sets it out", () => {
    const model = P.preset("model");
    expect(P.panelsIn(model, "left")).toEqual(LEFT);
    expect(P.panelsIn(model, "bottom")).toEqual(BOTTOM);
    expect(P.panelsIn(model, "right")).toEqual(["chat"]);
    expect(P.floating(model)).toEqual([]);
    const sim = P.preset("simulate");
    expect(P.floating(sim)).toEqual(["checks"]);
    expect(P.panelsIn(sim, "bottom")).not.toContain("checks");
    expect(sim.shown.left).toBe("params");
    expect(P.panelsIn(P.preset("wire"), "right")).toEqual(["chat", "build"]);
    expect(P.floating(P.preset("make"))).toEqual(["bom"]);
  });

  it("moves a panel to another area, floating, and back where it usually is", () => {
    useView.setState({ dockTab: "checks" });
    P.movePanel("checks", "left");
    let l = P.layoutNow();
    expect(P.panelsIn(l, "left")).toEqual([...LEFT, "checks"]);
    expect(P.panelsIn(l, "bottom")).not.toContain("checks");
    // it shows where it went, and the dock it left shows its first panel
    expect(useView.getState().leftTab).toBe("checks");
    expect(useView.getState().dockTab).toBe("overview");
    P.movePanel("checks", "float", { x: 10, y: 20, w: 300, h: 400 });
    l = P.layoutNow();
    expect(P.placeOf(l, "checks")).toBe("float");
    expect(P.floating(l)).toEqual(["checks"]);
    expect(l.spots.checks).toEqual({ x: 10, y: 20, w: 300, h: 400 });
    expect(useView.getState().leftTab).toBe("structure");
    P.dockHome("checks");
    l = P.layoutNow();
    expect(l.moved).toEqual({});
    expect(P.panelsIn(l, "bottom")).toEqual(BOTTOM);
    // where it floated is kept for next time
    expect(l.spots.checks).toEqual({ x: 10, y: 20, w: 300, h: 400 });
  });

  it("shows a panel asked for where it isn't where it is", () => {
    P.movePanel("bom", "left");
    useView.setState({ leftTab: "params" });
    // Find, a button or a check asks for it in the dock, which keeps what it had
    useView.setState({ dockTab: "graph" });
    useView.setState({ dockTab: "bom", dockOpen: true });
    expect(useView.getState().dockTab).toBe("graph");
    expect(useView.getState().leftTab).toBe("bom");
    P.movePanel("checks", "float");
    useView.setState({ dockOpen: false });
    useView.setState({ dockTab: "checks", dockOpen: true });
    expect(useView.getState().dockTab).toBe("graph");
    expect(useView.getState().dockOpen).toBe(false);
    expect(P.usePanels.getState().raised?.id).toBe("checks");
    P.movePanel("params", "right");
    useView.setState({ leftTab: "params" });
    expect(P.layoutNow().shown.right).toBe("params");
    expect(useView.getState().leftTab).toBe("bom");
  });

  it("keeps each task's layout as it was left, and puts one back on asking", () => {
    P.movePanel("graph", "float");
    useView.setState({ leftTab: "history", dockTab: "brief" });
    P.setSize("dock", 420);
    P.setTask("simulate");
    expect(useView.getState().leftTab).toBe("params");
    expect(useView.getState().dockTab).toBe("analysis");
    expect(P.floating(P.layoutNow())).toEqual(["checks"]);
    expect(P.layoutNow().sizes.dock).toBe(380);
    P.setTask("model");
    expect(useView.getState().leftTab).toBe("history");
    expect(useView.getState().dockTab).toBe("brief");
    expect(P.floating(P.layoutNow())).toEqual(["graph"]);
    expect(P.layoutNow().sizes.dock).toBe(420);
    P.resetTask();
    expect(P.layoutNow()).toEqual(P.preset("model"));
    expect(useView.getState().leftTab).toBe("structure");
  });

  it("brings the floating panel used last to the front", () => {
    P.movePanel("checks", "float");
    P.movePanel("bom", "float");
    expect(P.floating(P.layoutNow())).toEqual(["checks", "bom"]);
    P.raise("checks");
    expect(P.floating(P.layoutNow())).toEqual(["bom", "checks"]);
  });

  it("keeps sizes in range", () => {
    P.setSize("left", 5000);
    P.setSize("right", 10);
    expect(P.layoutNow().sizes.left).toBe(460);
    expect(P.layoutNow().sizes.right).toBe(320);
  });
});

describe("panels: kept on the device", () => {
  it("saves the layouts and reads them back clean", async () => {
    vi.useFakeTimers();
    try {
      P.movePanel("checks", "float", { x: 1, y: 2, w: 333, h: 444 });
      P.setTask("wire");
      vi.advanceTimersByTime(400);
    } finally {
      vi.useRealTimers();
    }
    const saved = JSON.parse(store.get("kerf.panels.v1")!);
    expect(saved.task).toBe("wire");
    expect(saved.layouts.model.moved).toEqual({ checks: "float" });
    // a stored layout is checked: unknown panels and places go, a window floats, a panel at home isn't moved, sizes are clamped
    const clean = P.cleanLayout({ moved: { checks: "window", nope: "left", params: "left", graph: "sideways" }, spots: { checks: { x: 1, y: 2, w: 3, h: Number.NaN } }, shown: { left: "params" }, sizes: { left: 9999, right: 1, dock: "x" }, stack: ["checks", 7] }, "model");
    expect(clean.moved).toEqual({ checks: "float" });
    expect(clean.spots).toEqual({});
    expect(clean.shown.left).toBe("params");
    expect(clean.sizes).toEqual({ left: 460, right: 320, dock: 300 });
    expect(clean.stack).toEqual(["checks"]);
    expect(P.cleanLayout("rubbish", "make")).toEqual(P.preset("make"));
  });
});
