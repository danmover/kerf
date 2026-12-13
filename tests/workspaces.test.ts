import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureWorkspace, applyWorkspace, readWorkspaces, STARTERS, startWorkspace, MAX_WORKSPACES } from "../src/app/workspaces";
import { layoutNow, movePanel, resetTask, setTask, setPanelHomes, setPanelsActive, setSize, setBar, TASKS, usePanels } from "../src/app/panels";
import { cleanPins, resetSettings, updateSettings, useSettings } from "../src/app/settings";
import { useView } from "../src/app/view";

beforeAll(() => {
  setPanelHomes([
    { id: "structure", home: "left" },
    { id: "chat", home: "right" },
    ...["overview", "wiring", "build", "bom", "checks", "analysis", "make"].map((id) => ({ id, home: "bottom" as const })),
  ]);
  setPanelsActive(true);
});
beforeEach(() => {
  resetSettings();
  for (const t of TASKS) resetTask(t.id);
  setTask("model");
});

describe("My workspace", () => {
  it("round-trips a task, panel, toolbar, pin order, lights and cable appearance", () => {
    setTask("wire");
    movePanel("checks", "right");
    setSize("left", 408);
    setBar((b) => ({ ...b, size: "compact", pinned: ["box"] }));
    updateSettings({
      theme: "light",
      accent: "Teal",
      labPins: ["connections", "guide"],
      lighting: "inspection",
      wiringLook: "see",
      look: { ...useSettings.getState().look, reflection: 0.42 },
    });
    const saved = captureWorkspace("  Wire   review ");
    const [restored] = readWorkspaces(JSON.stringify([saved]));
    expect(restored).toEqual(saved);
    expect(saved.name).toBe("Wire review");
    resetTask("wire");
    setTask("simulate");
    updateSettings({ accent: "Blue", wiringLook: "ghost" });
    const undo = applyWorkspace(restored);
    expect(usePanels.getState().task).toBe("wire");
    expect(layoutNow()).toEqual(saved.layout);
    expect(useView.getState().dockTab).toBe("wiring");
    expect(useSettings.getState()).toMatchObject({ accent: "Teal", wiringLook: "see", look: { reflection: 0.42 } });
    undo();
    expect(usePanels.getState().task).toBe("simulate");
    expect(usePanels.getState().layouts.wire.sizes.left).toBe(300);
    expect(useView.getState().dockTab).toBe("analysis");
    expect(useSettings.getState().accent).toBe("Blue");
  });
  it("keeps other preferences, materials and project settings out of saved data", () => {
    updateSettings({ lessons: ["private"], onHand: ["private"], agentBudget: 44, photoreal: true, benchmarkOnLaunch: false });
    const saved = captureWorkspace("Home");
    expect(JSON.stringify(saved)).not.toMatch(/private|agentBudget|photoreal|benchmarkOnLaunch|modelId/);
    const untrusted = {
      ...saved,
      display: { ...saved.display, photoreal: true, agentBudget: 1, benchmarkOnLaunch: true, model: "gpt-6-astra" },
    };
    updateSettings({ photoreal: false });
    applyWorkspace(untrusted);
    expect(useSettings.getState()).toMatchObject({ photoreal: false, agentBudget: 44, benchmarkOnLaunch: false, lessons: ["private"] });
  });
  it("rejects corrupt data, clamps imported preferences and drops duplicates", () => {
    expect(readWorkspaces("{")).toEqual([]);
    const w = captureWorkspace("Timber");
    const broken = {
      ...w,
      display: { accent: "bad", labPins: ["sweep", "sweep", "x"], look: { exposure: 99 } },
      layout: { sizes: { dock: -1 }, moved: { checks: "window" } },
    };
    const result = readWorkspaces(JSON.stringify([null, {}, { ...w, task: "bad" }, broken, { ...w, name: "timber" }]));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      display: { accent: "Blue", labPins: ["sweep"], look: { exposure: 2 } },
      layout: { sizes: { dock: 140 }, moved: { checks: "float" } },
    });
    expect(readWorkspaces(JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ ...w, name: "test" + i }))))).toHaveLength(MAX_WORKSPACES);
    expect(cleanPins(["guide", "guide", "planner", false, "connections", "sweep"])).toEqual(["guide", "planner", "connections"]);
  });
  it("can recall focus without destroying panels and leaves focus when a panel is requested", () => {
    setSize("right", 400);
    const before = layoutNow();
    applyWorkspace(startWorkspace(STARTERS.find((s) => s.name === "Present")!));
    expect(usePanels.getState().focusView).toBe(true);
    expect(layoutNow()).toEqual(before);
    expect(useSettings.getState()).toMatchObject({ lighting: "product", edges: false, grid: false, photoreal: false });
    const w = captureWorkspace("Preview");
    useView.setState({ dockTab: "checks", dockOpen: true });
    expect(usePanels.getState().focusView).toBe(false);
    applyWorkspace(w);
    expect(usePanels.getState().focusView).toBe(true);
    setTask("wire");
    expect(usePanels.getState().focusView).toBe(false);
  });
  it("respects a wiring tab moved to another area and keeps unrelated layouts intact", () => {
    setTask("wire");
    movePanel("wiring", "right");
    setTask("model");
    const previous = layoutNow();
    applyWorkspace(startWorkspace(STARTERS.find((s) => s.name === "Wire")!));
    expect(layoutNow().shown.right).toBe("wiring");
    expect(usePanels.getState().layouts.model).toEqual(previous);
    expect(useSettings.getState()).toMatchObject({ cablesInModel: true, labPins: ["connections", "guide"] });
  });
});
