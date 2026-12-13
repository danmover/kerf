import { create } from "zustand";

export const useLab = create<{ panel: "benchmark" | "sweep" | "guide" | "connections" | "planner" | null }>(() => ({
  panel: import.meta.env.VITE_KERF_LAB === "1" ? "benchmark" : null,
}));
export function showLab(panel: ReturnType<typeof useLab.getState>["panel"]) {
  useLab.setState({ panel });
}
