import { useState } from "react";
import { ACCENTS, LAB_TOOLS, updateSettings, useSettings, type LabTool } from "../../app/settings";
import { TASKS, setBar, usePanels } from "../../app/panels";
import {
  STARTERS,
  MAX_WORKSPACES,
  WORKSPACE_KEY,
  applyWorkspace,
  captureWorkspace,
  readWorkspaces,
  startWorkspace,
  workspaceName,
  type Workspace,
} from "../../app/workspaces";
import { Icon } from "../icons";
import { LAB_LABELS } from "./session";
import "./workspace.css";

const glyphs = { Design: Icon.Cube, Wire: Icon.Plug, Build: Icon.Tools, Present: Icon.Sun };
const colours = { Blue: "#779aff", Teal: "#31c1b8", Violet: "#a187ff", Copper: "#ed9362" };

export function StartupChoice() {
  const auto = useSettings((s) => s.benchmarkOnLaunch);
  if (import.meta.env.VITE_KERF_LAB !== "1") return null;
  return (
    <label className="kw-start">
      <input type="checkbox" checked={auto} onChange={(e) => updateSettings({ benchmarkOnLaunch: e.target.checked })} />
      Run benchmarks on launch
    </label>
  );
}

function initialList() {
  try {
    return readWorkspaces(localStorage.getItem(WORKSPACE_KEY));
  } catch {
    return [];
  }
}

type Feedback = { message: string; undo?: () => void; error?: boolean };

export function MyWorkspace() {
  const [saved, setSaved] = useState(initialList);
  const [draft, setDraft] = useState("");
  const [feedback, setFeedback] = useState<Feedback>({ message: "Changes apply immediately on this device." });
  const task = usePanels((s) => s.task);
  const size = usePanels((s) => s.layouts[s.task].bar.size);
  const theme = useSettings((s) => s.theme);
  const accent = useSettings((s) => s.accent);
  const pins = useSettings((s) => s.labPins);
  const lighting = useSettings((s) => s.lighting);
  const name = workspaceName(draft);
  const existing = saved.find((w) => w.name.toLowerCase() === name.toLowerCase());
  const full = saved.length >= MAX_WORKSPACES;
  const label = (id: Workspace["task"]) => TASKS.find((t) => t.id === id)?.label;

  function store(next: Workspace[], message: string, reversible = true) {
    try {
      localStorage.setItem(WORKSPACE_KEY, JSON.stringify(next));
      setSaved(next);
      setDraft("");
      setFeedback({ message, undo: reversible ? () => store(saved, "Change undone.", false) : undefined });
    } catch {
      setFeedback({ message: "Couldn't save on this device. Check available storage.", error: true });
    }
  }
  function apply(w: Workspace) {
    const restore = applyWorkspace(w);
    setFeedback({
      message: w.name + " applied.",
      undo: () => {
        restore();
        setFeedback({ message: "Previous setup restored." });
      },
    });
  }
  function togglePin(id: LabTool) {
    const next = pins.includes(id) ? pins.filter((x) => x !== id) : [...pins, id];
    if (next.length <= 3) updateSettings({ labPins: next });
  }
  return (
    <>
      <div className="kl-body kw-body">
        <section>
          <div className="kw-heading">
            <b>Start with a task</b>
            <small>
              {label(task)} · {lighting}
            </small>
          </div>
          <div className="kw-starters">
            {STARTERS.map((s) => {
              const Glyph = glyphs[s.name as keyof typeof glyphs];
              return (
                <button key={s.name} onClick={() => apply(startWorkspace(s))}>
                  <Glyph size={18} />
                  <b>{s.name}</b>
                  <small>{s.note}</small>
                </button>
              );
            })}
          </div>
        </section>
        <section className="kw-choices">
          <div>
            <b>Theme</b>
            <div className="kw-seg" role="group" aria-label="Theme">
              {(["dark", "light", "system"] as const).map((t) => (
                <button key={t} aria-pressed={theme === t} onClick={() => updateSettings({ theme: t })}>
                  {t}
                </button>
              ))}
            </div>
          </div>
          <div>
            <b>Accent</b>
            <div className="kw-swatches" role="group" aria-label="Accent">
              {ACCENTS.map((a) => (
                <button key={a} title={a} aria-label={a} aria-pressed={accent === a} onClick={() => updateSettings({ accent: a })}>
                  <span style={{ background: colours[a] }}>{accent === a && <Icon.Check size={14} />}</span>
                </button>
              ))}
            </div>
          </div>
          <div>
            <b>Toolbar size</b>
            <div className="kw-seg" role="group" aria-label="Toolbar size">
              {(["compact", "normal", "touch"] as const).map((v) => (
                <button key={v} aria-pressed={size === v} onClick={() => setBar((b) => ({ ...b, size: v }))}>
                  {v}
                </button>
              ))}
            </div>
          </div>
        </section>
        <section>
          <div className="kw-heading">
            <b>Pin to the project bar</b>
            <small>{pins.length} / 3</small>
          </div>
          <div className="kw-tools">
            {LAB_TOOLS.map((id) => {
              const pinned = pins.includes(id);
              return (
                <button key={id} className="btn sm" aria-pressed={pinned} disabled={!pinned && pins.length >= 3} onClick={() => togglePin(id)}>
                  {pinned ? <Icon.Check size={13} /> : <Icon.Plus size={13} />}
                  {LAB_LABELS[id]}
                </button>
              );
            })}
          </div>
          <small>{pins.length === 3 ? "Unpin a tool to choose another. " : ""}On smaller screens, pinned tools appear first in Lab.</small>
        </section>
        <section className="kw-saved">
          <div className="kw-heading">
            <b>Saved workspaces</b>
            <small>
              {saved.length} / {MAX_WORKSPACES}
            </small>
          </div>
          <small>Keep this task’s panels, toolbar, pins, lighting and display settings across projects.</small>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!name || (full && !existing)) return;
              store([captureWorkspace(name), ...saved.filter((w) => w !== existing)], name + (existing ? " updated." : " saved."));
            }}
          >
            <input
              aria-label="Workspace name"
              maxLength={32}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={full ? "Update an existing name or remove a workspace" : "Name this setup, e.g. Bench testing"}
            />
            <button type="submit" className="btn primary" disabled={!name || (full && !existing)}>
              {existing ? "Update saved" : "Save current"}
            </button>
          </form>
          {saved.map((w) => (
            <div className="kw-entry" key={w.name}>
              <span style={{ background: colours[w.display.accent] }} />
              <button className="kw-load" onClick={() => apply(w)} aria-label={"Apply " + w.name}>
                <b>{w.name}</b>
                <small>
                  {label(w.task)} · {w.display.lighting} · {w.layout.bar.size}
                </small>
              </button>
              <button className="btn sm" onClick={() => apply(w)} aria-label={"Restore " + w.name}>
                Use
              </button>
              <button
                className="icon-btn"
                onClick={() =>
                  store(
                    saved.filter((x) => x !== w),
                    w.name + " removed.",
                  )
                }
                aria-label={"Remove " + w.name}
              >
                <Icon.Trash size={15} />
              </button>
            </div>
          ))}
        </section>
      </div>
      <div className="kl-foot kw-foot">
        <div role="status" className="kw-status" data-error={feedback.error}>
          {feedback.message}
        </div>
        {feedback.undo && (
          <button className="btn sm" onClick={feedback.undo}>
            Undo
          </button>
        )}
        <div className="grow" />
        <StartupChoice />
      </div>
    </>
  );
}
