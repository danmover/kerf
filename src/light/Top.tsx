// The bar along the top: the design's name, the three rooms, and what is left to look at.

import { useEffect, useMemo, useRef, useState } from "react";
import { useDesign } from "../core/engine";
import { useProject, undo, redo, renameProject, closeProject } from "../app/project";
import { openFind, openOptions, openSettings, useUi } from "../app/ui";
import { updateSettings } from "../app/settings";
import { toggleTheme, useTheme } from "../app/theme";
import { useChat } from "../ai/chat";
import { useOutside } from "../ai/outside";
import { LogoMark } from "../ui/Logo";
import { ExportMenu } from "../ui/ExportMenu";
import { Icon } from "../ui/icons";
import { Menu, MenuItem, mod } from "../ui/common";
import { Li } from "./icons";
import { ROOMS, enterRoom, openSide, useLight, type Room } from "./state";
import { testRows, verdict } from "./questions";

/** The Test room's rows for the design as it stands. */
export function useTestRows() {
  const report = useDesign((s) => s.report);
  const stage = useDesign((s) => s.stage);
  const running = stage !== "done" && stage !== "idle" && stage !== "refining";
  return useMemo(() => testRows(report, running), [report, running]);
}

export function useWorking() {
  const busy = useChat((s) => s.busy);
  const outside = useOutside((s) => !!s.client);
  return busy || outside;
}

export function Top() {
  const stage = useDesign((s) => s.stage);
  const working = useWorking();
  const building = stage === "evaluating" || stage === "building" || stage === "checking";
  return (
    <header className="kl-top">
      <div className="kl-left">
        <button className="kl-brand" onClick={() => void closeProject()} aria-label="All your designs" data-tip="All your designs">
          <LogoMark size={26} busy={working || building} />
          <span className="kl-word">
            kerf<i>/</i>
            <em>light</em>
          </span>
        </button>
        <Crumb />
      </div>
      <Rooms />
      <div className="kl-right">
        <History />
        <Verdict />
        <div className="kl-send-menu">
          <ExportMenu
            trigger={(open, toggle) => (
              <button className={`kl-b pri ${open ? "on" : ""}`} onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
                Export
              </button>
            )}
          />
        </div>
        <More />
      </div>
    </header>
  );
}

function Crumb() {
  const project = useProject((s) => s.current);
  const save = useProject((s) => s.save);
  const [name, setName] = useState(project?.name ?? "");
  useEffect(() => setName(project?.name ?? ""), [project?.name]);
  const saved = save === "saved";
  const tip = save === "memory" ? "This browser is not keeping data: export the project to keep it" : save === "error" ? "Not saved" : saved ? "Saved" : "Saving";
  return (
    <div className="kl-crumb">
      <span className="kl-path">~/projects /</span>
      <input
        value={name}
        aria-label="Name of this design"
        size={Math.max(6, Math.min(28, name.length + 1))}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => project && name.trim() && name !== project.name && void renameProject(project.id, name)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setName(project?.name ?? "");
          if (e.key === "Enter" || e.key === "Escape") requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
        }}
      />
      <span className={`kl-saved ${save}`} role="status" aria-label={tip} data-tip={tip}>
        {saved ? <Li key="ok" n="check" size={14} /> : save === "memory" || save === "error" ? <Li n="triangle-alert" size={14} /> : <i />}
      </span>
    </div>
  );
}

const NAMES: Record<Room, string> = { design: "design", test: "test", build: "build" };

function Rooms() {
  const room = useLight((s) => s.room);
  const rows = useTestRows();
  const nav = useRef<HTMLElement>(null);
  const [beam, setBeam] = useState<{ x: number; w: number } | null>(null);
  const [go, setGo] = useState(false);
  const count = verdict(rows).count;
  useEffect(() => {
    const place = () => {
      const on = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
      if (on) setBeam({ x: on.offsetLeft + 10, w: on.offsetWidth - 20 });
    };
    place();
    setGo(true);
    const t = setTimeout(() => setGo(false), 700);
    void document.fonts?.ready.then(place);
    return () => clearTimeout(t);
  }, [room, count]);
  return (
    <nav className="kl-rooms" ref={nav} aria-label="Rooms">
      {ROOMS.map((r, i) => (
        <span key={r}>
          {i > 0 && <s aria-hidden="true">/</s>}
          <button aria-current={r === room ? "page" : undefined} onClick={() => enterRoom(r)}>
            {NAMES[r]}
            {r === "test" && count > 0 && <em key={count}>{count > 99 ? "99+" : count}</em>}
          </button>
        </span>
      ))}
      {beam && <div className={`kl-beam ${go ? "go" : ""}`} style={{ width: beam.w, transform: `translateX(${beam.x}px)` }} />}
    </nav>
  );
}

function History() {
  const undoN = useProject((s) => s.undo.length);
  const redoN = useProject((s) => s.redo.length);
  return (
    <>
      <button className="kl-sq undo" disabled={!undoN} onClick={undo} aria-label="Undo" data-tip={`Undo (${mod}Z)`}>
        <Li n="undo-2" />
      </button>
      <button className="kl-sq redo" disabled={!redoN} onClick={redo} aria-label="Redo" data-tip={`Redo (${mod}⇧Z)`}>
        <Li n="redo-2" />
      </button>
    </>
  );
}

/** What is left to look at, or what is going on. */
function Verdict() {
  const rows = useTestRows();
  const stage = useDesign((s) => s.stage);
  const progress = useDesign((s) => s.progress);
  const errors = useDesign((s) => s.model?.diagnostics.filter((d) => d.severity === "error").length ?? 0);
  const parts = useDesign((s) => s.model?.parts.length ?? 0);
  const kernel = useDesign((s) => s.kernelStatus);
  const v = verdict(rows);
  const live = kernel === "loading" ? "Starting" : stage === "evaluating" ? "Reading" : stage === "building" ? (progress.total ? `Building ${progress.done} of ${progress.total}` : "Building") : stage === "checking" ? "Checking" : "";
  if (!parts && !errors) return null;
  if (errors)
    return (
      <button className="kl-pill fail" onClick={() => openSide("code")}>
        <Li n="triangle-alert" size={15} />
        <span>{errors === 1 ? "A line it can't read" : `${errors} lines it can't read`}</span>
      </button>
    );
  if (live)
    return (
      <span className="kl-pill live" role="status">
        <i />
        <span>{live}</span>
      </span>
    );
  return (
    <button key={v.text} className={`kl-pill ${v.tone}`} onClick={() => enterRoom("test")}>
      <Li n={v.tone === "ok" ? "check" : "triangle-alert"} size={15} />
      <span>{v.text}</span>
    </button>
  );
}

function More() {
  const theme = useTheme();
  return (
    <Menu
      align="right"
      width={280}
      trigger={(open, toggle) => (
        <button className={`kl-sq ${open ? "on" : ""}`} onClick={toggle} aria-label="More" aria-haspopup="menu" aria-expanded={open}>
          <Li n="ellipsis" />
        </button>
      )}
    >
      {(close) => {
        const run = (fn: () => void) => () => {
          close();
          fn();
        };
        return (
          <>
            <MenuItem icon={<Icon.Search size={14} />} hint={`${mod}K`} onClick={run(openFind)}>
              Find a part, tool or setting
            </MenuItem>
            <MenuItem icon={<Icon.History size={14} />} onClick={run(() => openSide("history"))}>
              Earlier versions
            </MenuItem>
            <MenuItem icon={<Icon.Chat size={14} />} onClick={run(() => openSide("chat"))}>
              Whole conversation
            </MenuItem>
            <MenuItem icon={<Icon.Code size={14} />} hint="C" onClick={run(() => openSide("code"))}>
              The design as text
            </MenuItem>
            <div className="menu-sep" />
            <MenuItem icon={<Icon.Sliders size={14} />} onClick={run(() => openOptions())}>
              Hole sizes, fits and limits
            </MenuItem>
            <MenuItem icon={<Icon.Settings size={14} />} onClick={run(() => openSettings("ai"))}>
              Settings
            </MenuItem>
            <MenuItem icon={<Icon.Keyboard size={14} />} hint="?" onClick={run(() => useUi.setState({ shortcutsOpen: true }))}>
              Keyboard shortcuts
            </MenuItem>
            <MenuItem icon={<Icon.Sun size={14} />} onClick={run(() => toggleTheme())}>
              {theme === "light" ? "Dark theme" : "Light theme"}
            </MenuItem>
            <div className="menu-sep" />
            <MenuItem icon={<Icon.Layers size={14} />} onClick={run(() => updateSettings({ screen: "classic" }))}>
              Go to the old screen
            </MenuItem>
          </>
        );
      }}
    </Menu>
  );
}
