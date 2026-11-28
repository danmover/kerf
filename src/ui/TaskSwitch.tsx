// The top bar's switch between the layouts kept per task: modelling,
// simulation, wiring and making. Each remembers where its panels are, which
// tab each area shows and how big they are; right-click puts one back the
// way Kerf sets it out.

import { motion } from "framer-motion";
import type { ReactNode } from "react";
import { resetTask, setTask, TASKS, usePanels, type TaskId } from "../app/panels";
import { useSettings } from "../app/settings";
import { effectiveKeys } from "../app/keymap";
import { openContextMenu } from "./ContextMenu";
import { Icon } from "./icons";

export const TASK_ICONS: Record<TaskId, ReactNode> = {
  model: <Icon.Cube size={14} />,
  simulate: <Icon.Flask size={14} />,
  wire: <Icon.Plug size={14} />,
  make: <Icon.Factory size={14} />,
};

const keyText = (k: string | undefined) => (k ? k.replace("alt+", "Alt+").replace("mod+", "Ctrl+").replace("shift+", "Shift+") : "");

export function TaskSwitch() {
  const task = usePanels((s) => s.task);
  const keys = effectiveKeys(useSettings((s) => s.keys));
  return (
    <div className="task-switch" role="radiogroup" aria-label="Layout for the task">
      {TASKS.map((t) => {
        const on = t.id === task;
        const key = keyText(keys.get(`layout.${t.id}`)?.[0]);
        return (
          <button
            key={t.id}
            role="radio"
            aria-checked={on}
            aria-label={`${t.label} layout`}
            className={on ? "on" : ""}
            onClick={() => setTask(t.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              openContextMenu({ x: e.clientX, y: e.clientY }, [
                { heading: `${t.label} layout` },
                { label: on ? "Switch to it (it's on)" : "Switch to it", icon: TASK_ICONS[t.id], run: () => setTask(t.id), disabled: on },
                { label: "Put its panels back the way Kerf sets them out", icon: <Icon.Undo size={14} />, run: () => resetTask(t.id) },
              ]);
            }}
            data-tip={`${t.label}: ${t.detail}${key ? ` (${key})` : ""}`}
          >
            {on && <motion.span layoutId="task-pill" className="ts-pill" transition={{ type: "spring", stiffness: 520, damping: 40 }} />}
            <span className="ts-icon">{TASK_ICONS[t.id]}</span>
            <span className="ts-label">{t.label}</span>
          </button>
        );
      })}
    </div>
  );
}
