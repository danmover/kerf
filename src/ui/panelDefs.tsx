// Every panel Kerf has, wherever it is: the model panel's tabs (LEFT_TABS),
// the dock's (DOCK_TABS) and the chat, with where each usually sits. Areas,
// floating panels and panel windows draw them from here, so a panel moved
// anywhere keeps its icon, count, filter and body.

import type { FC, ReactNode } from "react";
import { panelsIn, setPanelHomes, reloadLayouts, usePanels, type Area } from "../app/panels";
import { useProject } from "../app/project";
import { LEFT_TABS } from "./LeftPanel";
import { DOCK_TABS } from "./Dock";
import { ChatPanel } from "./ChatPanel";
import { CodeEditor } from "./CodeEditor";
import { Icon } from "./icons";

export interface PanelDef {
  id: string;
  label: string;
  icon: ReactNode;
  /** where it sits unless moved */
  home: Area;
  /** a count after the label (the model panel's tabs) */
  Count?: FC;
  /** a count and its tone after the label (the dock's tabs) */
  useBadge?: () => { count?: number; tone?: "fail" | "warn" } | null;
  /** hidden while this returns false (a hook) */
  useShown?: () => boolean;
  /** the filter field's placeholder, for panels that filter */
  filter?: string;
  /** replaces the filter field */
  Tools?: FC;
  Body: FC<{ filter: string }>;
  /** design.kerf: drawn as a file tab at the end of the dock's row */
  file?: boolean;
  /** has its own title row (the chat), so a floating window or area draws no tab for it */
  ownHead?: boolean;
}

/** design.kerf anywhere but the dock (the dock keeps its own editor mounted, so its undo history lasts). */
function CodeBody() {
  const project = useProject((s) => s.current?.id);
  return project ? <CodeEditor key={project} shown /> : null;
}

const ChatBody: FC<{ filter: string }> = () => <ChatPanel />;

let defs: PanelDef[] | null = null;

/** Every panel, in the order their tabs show. Built on first use (the panel lists import their own bodies). */
export function panelDefs(): PanelDef[] {
  if (!defs) {
    defs = [
      ...LEFT_TABS.map((t): PanelDef => ({ id: t.id, label: t.label, icon: t.icon, home: "left", Count: t.Count, filter: t.filter, Tools: t.Tools, Body: t.Body })),
      ...DOCK_TABS.map((t): PanelDef => ({ id: t.id, label: t.label, icon: t.icon, home: "bottom", useBadge: t.useBadge, useShown: t.useShown, Body: t.file ? CodeBody : (t.Body as FC<{ filter: string }>), file: t.file })),
      { id: "chat", label: "chat", icon: <Icon.Chat size={13} />, home: "right", Body: ChatBody, ownHead: true },
    ];
    setPanelHomes(defs.map((d) => ({ id: d.id, home: d.home })));
    reloadLayouts();
  }
  return defs;
}

export const panelDef = (id: string) => panelDefs().find((d) => d.id === id);

/**
 * The panels docked in an area that this design shows, in tab order. On a phone (homeOnly) each area keeps
 * its own panels, whatever the desktop layouts did with them.
 */
export function useAreaIds(area: Area, homeOnly = false): string[] {
  // where the panels are, only: which one an area shows changes with every tab picked, and reading the whole layout
  // here re-drew the workspace, and every row of the parts tree, each time
  const moved = usePanels((s) => s.layouts[s.task].moved);
  const shown = useShownPanels();
  const ids = homeOnly ? panelDefs().filter((d) => d.home === area).map((d) => d.id) : panelsIn({ moved }, area);
  return ids.filter((id) => shown[id] !== false && !!panelDef(id));
}

/** Which panels are shown for this design, by id. Calls every panel's own hook, always in the same order. */
export function useShownPanels(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  // panelDefs() never changes once built, so the hooks run in the same order every time
  for (const d of panelDefs()) out[d.id] = d.useShown?.() ?? true;
  return out;
}
