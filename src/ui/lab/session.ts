import { create } from "zustand";
import { useSettings, type LabTool } from "../../app/settings";

export const LAB_LABELS: Record<LabTool, string> = {
  planner: "Build planner",
  guide: "Build guide",
  connections: "3D connections",
  sweep: "Load sweep",
  benchmark: "Performance lab",
};

export const useLab = create<{ panel: LabTool | "workspace" | null }>(() => ({
  panel: import.meta.env.VITE_KERF_LAB === "1" && useSettings.getState().benchmarkOnLaunch ? "benchmark" : null,
}));
export function showLab(panel: ReturnType<typeof useLab.getState>["panel"]) {
  useLab.setState({ panel });
}
