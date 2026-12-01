// Advanced mode: modelling tools beside the 3D view, for doing the plain work
// yourself. Each tool is a small form that runs the same commands as typing
// "fillet 2" in the chat (see core/quickCommands), so every change is one
// ordinary, undoable edit to the design's text. Click the model to pick the
// spot a tool works on. When the shape is roughly right, "Fix it up" and
// "Make it buildable" hand it to Claude to finish properly. Every tool's panel is
// the same: its fields take a number or a sum (w/2 + 3) and drag by their names,
// its settings can be saved and used again, and Claude can be asked to do what
// the tool can't.

import { AnimatePresence, motion } from "framer-motion";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { sendMessage, useChat } from "../ai/chat";
import { useAgents, isLive } from "../agents/progress";
import { useDesign } from "../core/engine";
import type { EvalParam } from "../core/model";
import { describeQuick } from "../core/quickCommands";
import { runQuick, runQuickCommand, type QuickOutcome } from "../app/quickRun";
import { realSource, undo } from "../app/project";
import type { SpotRef } from "../app/spot";
import { useView } from "../app/view";
import { PICKS, TOOLS, commandFor, cutFor, setToolForm, useModelTool, type ToolForm, type ToolId } from "../app/modelTool";
import { restToolPreview, toolActions, useToolShown } from "../app/toolTrial";
import { PRESET_KEYS, presetOf, removePreset, savePreset, useToolPresets, type ToolPreset } from "../app/toolPresets";
import { evalTyped } from "../app/handleMath";
import { viewport } from "../app/viewportApi";
import { fmtNum } from "../lang/values";
import { useApiKey } from "./ChatPanel";
import { Menu, MenuItem } from "./common";
import { Icon } from "./icons";

export { openModelTool, useModelTool, type ToolId } from "../app/modelTool";

/** Each tool's picture, at the head of its panel (the bar over the view has the same, toolbar/barTools.tsx). */
const ICONS: Record<ToolId, (p: { size?: number }) => ReactNode> = {
  box: (p) => <Icon.Box {...p} />,
  cylinder: (p) => <Icon.Cylinder {...p} />,
  hole: (p) => <Icon.Hole {...p} />,
  fillet: (p) => <Icon.Fillet {...p} />,
  chamfer: (p) => <Icon.Chamfer {...p} />,
  shell: (p) => <Icon.Shell {...p} />,
  move: (p) => <Icon.Move {...p} />,
  rotate: (p) => <Icon.Refresh {...p} />,
  copy: (p) => <Icon.Copy {...p} />,
  pattern: (p) => <Icon.Pattern {...p} />,
  mirror: (p) => <Icon.Mirror {...p} />,
  subtract: (p) => <Icon.Subtract {...p} />,
  delete: (p) => <Icon.Trash {...p} />,
};

export const FIX_IT_UP =
  "I modelled this by hand with the modelling tools. Fix it up so it works: keep the shapes, sizes and positions I chose and what the design is for, but make the parts fit and hold together, fix anything that no longer builds or passes the checks, and tidy the code (parameters and named features instead of loose numbers). Tell me what you changed.";
export const MAKE_BUILDABLE =
  "Make this an actual buildable product: real fasteners and fits, parts that can be made with the processes I have, wiring and electronics if it needs them, an assembly order, and a parts list with where to buy each part. Keep the design's shape and purpose, and fix every failing check.";

type Done = Extract<QuickOutcome, { ok: true }> & { failed?: string };

/** Tools whose size stops at the largest that builds (ui/viewport/ToolLayer.tsx): what it is called, its field. */
const MOST: Partial<Record<ToolId, { word: string; key: "t" | "r" }>> = {
  shell: { word: "thickest wall", key: "t" },
  fillet: { word: "largest radius", key: "r" },
  chamfer: { word: "largest chamfer", key: "r" },
};

export function ModelTools({ host }: { host: RefObject<HTMLDivElement | null> }) {
  const tool = useModelTool((s) => s.tool);
  const setTool = (t: ToolId | null) => useModelTool.setState({ tool: t });
  // the spot the tool works at and its form live in app/modelTool, where the 3D view's handles change them too
  const pick = useModelTool((s) => s.spot);
  const setPick = (spot: SpotRef | null) => useModelTool.setState({ spot });
  const form = useModelTool((s) => s.form);
  const [done, setDone] = useState<Done | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [cmd, setCmd] = useState("");
  const busy = useChat((s) => s.busy);
  const building = useAgents((s) => isLive(s.run));
  const hasKey = !!useApiKey();
  const model = useDesign((s) => s.model);
  const selected = useView((s) => s.selected);
  const source = useDesign((s) => s.source);
  const working = busy || building;
  const pin = useRef<HTMLDivElement>(null);
  const set = <K extends keyof ToolForm>(k: K, v: ToolForm[K]) => setToolForm({ [k]: v } as Partial<ToolForm>);
  const params = useDesign((s) => s.model?.params);
  // what a field's sum can name: the tool's own sizes and the design's number parameters
  const names = useMemo(() => fieldNames(tool, form, params), [tool, form, params]);

  const picking = tool ? PICKS[tool] : undefined;

  // clicking the model picks the spot the tool works on (the click still selects the part as usual)
  useEffect(() => {
    const el = host.current;
    if (!el || !picking) return;
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => {
      down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
    };
    const onUp = (e: PointerEvent) => {
      // a press the 3D view's handles took never reaches here, so the last press is forgotten whatever this one was
      const d = down;
      down = null;
      if (!d || e.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
      const hit = viewport()?.hitAt(e.clientX, e.clientY);
      const part = hit && useDesign.getState().model?.parts.find((p) => p.id === hit.id);
      setPick(hit && part ? { partId: hit.id, label: part.label, local: hit.local, point: hit.point, normal: hit.normal, localNormal: hit.localNormal } : null);
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointerup", onUp);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointerup", onUp);
    };
  }, [host, picking]);

  // the picked spot follows the camera
  useLayoutEffect(() => {
    if (!pick?.local) return;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const a = viewport()?.anchor(pick.partId, pick.local);
      if (!pin.current) return;
      pin.current.style.opacity = a && a.front ? "1" : "0";
      if (a) pin.current.style.transform = `translate3d(${a.x}px, ${a.y}px, 0)`;
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [pick]);

  // a picked spot on a part that is gone, or a different tool, starts afresh
  useEffect(() => {
    if (pick && !model?.parts.some((p) => p.id === pick.partId)) setPick(null);
  }, [model, pick]);
  // the tools open from the bar over the view (toolbar/ToolBar.tsx): a tool opened afresh has nothing to report yet
  useEffect(() => {
    setWhy(null);
    setDone(null);
  }, [tool]);
  useEffect(() => {
    if (!tool) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA") && !t.closest(".mt-panel")) return;
      setTool(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tool]);

  const report = (r: QuickOutcome | null, text?: string) => {
    if (!r) {
      // not a plain command: Claude does it, quickly when it is a small change
      if (text && hasKey) {
        void sendMessage(text, { spot: pick ?? undefined });
        setWhy(null);
        setDone(null);
        setCmd("");
      } else setWhy(hasKey ? "Type a command such as “fillet 2” or “move 10 up”." : "That isn't a command Kerf knows. Add a Claude key in Settings to ask for anything else.");
      return;
    }
    if (!r.ok) {
      setWhy(r.why);
      setDone(null);
      return;
    }
    setWhy(null);
    setDone(r);
    setCmd("");
    restToolPreview();
    void r.built.then((err) => err && setDone((d) => (d === r || d?.after === r.after ? { ...r, failed: err } : d)));
  };

  // cut out: the part to cut is the first one selected, the one cut out of it the second (or picked in the form)
  const cut = useMemo(() => cutFor(model, selected, form), [model, selected, form]);
  const blocks = cut.target ? [cut.target] : [];
  const others = cut.others;
  const cutTool = cut.tool;
  const command = (t: ToolId) => commandFor(t, form, pick, cut);

  const apply = () => {
    const c = command(tool!);
    if (!c) return;
    report(runQuickCommand(c, pick));
  };
  // the tool can't do it: Claude is told what was tried, where, and why it didn't work, and does it another way
  const askClaude = (because: string) => {
    if (!tool) return;
    const label = TOOLS.find((t) => t.id === tool)!.label;
    const c = command(tool);
    const what = c ? `“${describeQuick(c)}”` : `the ${label.toLowerCase()} tool`;
    const where = targetText ? ` on ${targetText}` : "";
    void sendMessage(`I tried ${what}${where} with the ${label} tool, but ${because.replace(/\.$/, "")}. Do what I was after another way that works, keeping the rest of the design as it is, and tell me what you did differently.`, { spot: pick ?? undefined, design: true });
    setWhy(null);
  };
  // Enter on the model, or a handle let go with Enter, applies the tool as the button does
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => {
    if (!tool) return;
    const go = () => applyRef.current();
    toolActions.apply = go;
    return () => {
      if (toolActions.apply === go) toolActions.apply = undefined;
    };
  }, [tool]);
  const shown = useToolShown((s) => s);

  const targetText = pick ? `${pick.label}${pick.normal ? ` · ${faceWord(pick.normal)}` : ""}` : selected.length ? `${selected.length === 1 ? (model?.parts.find((p) => p.id === selected[0])?.label ?? selected[0]) : `${selected.length} selected parts`}` : null;
  const cutFrom = tool === "subtract" && blocks[0] ? `Cut from ${model?.parts.find((p) => p.name === blocks[0])?.label ?? blocks[0]}` : null;
  const needsPick = picking === "needs" && !pick;
  // with nothing selected, a design of one part means that part
  const onlyPart = new Set(model?.parts.filter((p) => p.kind === "part").map((p) => p.name)).size === 1;
  const needsTarget = tool && !PICKS[tool] && !selected.length && !pick && (!onlyPart || tool === "subtract");
  // a tool that works on a spot, with nothing clicked or selected yet: the line above says to click
  const waitsForClick = !!picking && !pick && !selected.length && !onlyPart;
  const preview = tool ? command(tool) : null;

  return (
    <>
      {pick?.local && tool && (
        <div className="spot-pin" ref={pin} aria-hidden="true">
          <span className="ring" />
          <span className="dot" />
        </div>
      )}
      <AnimatePresence>
        {tool && (
          <motion.div key="panel" className="vp-float mt-panel" initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }} transition={{ type: "spring", stiffness: 480, damping: 36 }} onPointerDown={(e) => e.stopPropagation()}>
            <div className="mt-head">
              <span className="mt-head-ico">{ICONS[tool]({ size: 14 })}</span>
              <span className="grow">{TOOLS.find((t) => t.id === tool)!.label}</span>
              {PRESET_KEYS[tool] && <PresetMenu tool={tool} form={form} suggested={preview ? describeQuick(preview) : TOOLS.find((t) => t.id === tool)!.label} />}
              <button className="icon-btn sm" onClick={() => setTool(null)} aria-label="Close" data-tip="Close (Esc)">
                <Icon.X size={12} />
              </button>
            </div>

            <div className={`mt-target ${needsPick || needsTarget ? "wait" : ""}`}>
              <Icon.Target size={11} />
              <span className="grow">
                {cutFrom ?? (picking ? (pick ? targetText : picking === "needs" ? "Click the model where it goes" : tool === "box" || tool === "cylinder" ? "Click a face to put it there, or it goes beside the model" : `Click an edge or face, or it works on ${targetText ?? "the selected part"}`) : (targetText ?? (tool === "subtract" ? "Select the part to cut from" : "Select the parts first")))}
              </span>
              {pick && (
                <button className="link-btn" onClick={() => setPick(null)}>
                  clear
                </button>
              )}
            </div>

            <ToolFields tool={tool} form={form} set={set} pick={pick} others={others} cutTool={cutTool} names={names} />

            <div className="row" style={{ gap: 6, marginTop: 10 }}>
              <button className={`btn sm ${tool === "delete" ? "danger" : "primary"}`} disabled={!preview || needsPick || !!needsTarget || working} onClick={apply} style={{ flex: 1 }}>
                <Icon.Bolt size={11} /> {preview ? describeQuick(preview) : "Apply"}
              </button>
            </div>
            <div className={`mt-shown ${shown.state}`} aria-live="polite">
              {shown.state === "shown"
                ? shown.handles
                  ? "Shown on the model: drag its handles, Enter applies it"
                  : "Shown on the model: Enter applies it"
                : shown.state === "trying"
                  ? "Working out the result…"
                  : ""}
            </div>

            {(shown.state === "failed" || shown.state === "cant") && !why && !needsPick && !needsTarget && !waitsForClick && (
              <div className="mt-msg warn" role="status">
                {shown.state === "failed" ? <>Doesn&apos;t build like this: {shown.why}</> : shown.why}
                {shown.state === "failed" && typeof shown.most === "number" && MOST[tool] && (
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <span className="grow">
                      The {MOST[tool]!.word} that builds is {fmtNum(shown.most, shown.most < 1 ? 2 : 1)} mm.
                    </span>
                    <button className="btn sm ghost" onClick={() => set(MOST[tool]!.key, shown.most as number)}>
                      Use it
                    </button>
                  </div>
                )}
                {hasKey && <AskClaude disabled={working} onClick={() => askClaude(shown.state === "failed" ? `it doesn't build: ${shown.why ?? "the shape fails"}` : (shown.why ?? "the tool can't do it here"))} />}
              </div>
            )}
            {why && (
              <div className="mt-msg warn">
                {why}
                {hasKey && tool !== "delete" && <AskClaude disabled={working} onClick={() => askClaude(why)} />}
              </div>
            )}
            {done && done.after === source && (
              <div className={`mt-msg ${done.failed ? "fail" : "ok"}`}>
                <div className="row" style={{ gap: 6 }}>
                  <span className="grow">{done.failed ? `It no longer builds: ${done.failed}` : done.title}</span>
                  <button
                    className="btn sm ghost"
                    onClick={() => {
                      if (realSource() === done.after) undo();
                      setDone(null);
                    }}
                  >
                    <Icon.Undo size={11} /> Undo
                  </button>
                </div>
                {done.failed && hasKey && (
                  <button className="btn sm" style={{ marginTop: 6 }} disabled={working} onClick={() => void sendMessage(`I used the modelling tools (${done.title}) and the part no longer builds: ${done.failed}. Fix it, keeping what I did as far as it can work.`, { design: true })}>
                    <Icon.Sparkle size={11} /> Ask Claude to fix it
                  </button>
                )}
              </div>
            )}

            <div className="mt-cmd">
              <input
                className="input mono"
                value={cmd}
                placeholder={hasKey ? "Or type a command, or ask Claude…" : "Or type: fillet 2, hole M4, wall 3…"}
                onChange={(e) => setCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && cmd.trim() && !working) report(runQuick(cmd, pick), cmd);
                  if (e.key === "Escape") setTool(null);
                }}
                aria-label="Type a command"
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function faceWord(n: [number, number, number]) {
  const i = [0, 1, 2].reduce((a, b) => (Math.abs(n[b]) > Math.abs(n[a]) ? b : a), 0);
  if (Math.abs(n[i]) < 0.92) return "angled face";
  const words: Record<string, string> = { "0+": "right", "0-": "left", "1+": "back", "1-": "front", "2+": "top", "2-": "bottom" };
  return `${words[`${i}${n[i] > 0 ? "+" : "-"}`]} face`;
}

/**
 * What a field's sum can name (w/2 + 3): the design's number parameters, and the tool's sizes by their fields' names.
 */
function fieldNames(tool: ToolId | null, f: ToolForm, params: readonly EvalParam[] | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of params ?? []) if (typeof p.value === "number" && Number.isFinite(p.value)) out[p.name] = p.value;
  const own: Partial<Record<ToolId, Record<string, number>>> = {
    box: { w: f.w, d: f.d, h: f.h },
    cylinder: { d: f.cd, h: f.ch },
    hole: { d: f.holeD, depth: f.depth },
    fillet: { r: f.r, r2: f.r2 },
    chamfer: { size: f.r },
    shell: { wall: f.t },
    move: { x: f.dx, y: f.dy, z: f.dz },
    copy: { x: f.dx, y: f.dy, z: f.dz },
    rotate: { angle: f.angle },
    pattern: { copies: f.count, apart: f.gap, over: f.spread },
    mirror: { at: f.mAt },
  };
  // the tool's own win over a parameter of the same name, written either way (w or W)
  for (const [k, v] of Object.entries((tool && own[tool]) || {})) out[k] = out[k.toUpperCase()] = v;
  return out;
}

/** Pixels of drag for one step of a field. */
const DRAG_PX = 4;

/**
 * A number in a tool's form: typed (a sum such as w/2 + 3 works, naming the tool's sizes and the design's
 * parameters), dragged by its name, or stepped with the arrow keys; Shift steps finer and Alt coarser, as the
 * handles in the 3D view do. The model shows each value as it changes, and Escape takes back what was typed.
 */
function Num({ label, value, onChange, unit = "mm", step = 0.5, min, int }: { label: string; value: number; onChange: (v: number) => void; unit?: string; step?: number; min?: number; int?: boolean }) {
  const names = useContext(Names);
  const [text, setText] = useState(fmtNum(value, 3));
  const [bad, setBad] = useState(false);
  // while typing, a sum is worked out with the values as they were when the field was entered (w/2 halves it once)
  const typing = useRef<{ names: Record<string, number>; from: number } | null>(null);
  const drag = useRef<{ x: number; v: number; mod: string; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const keep = (v: number) => {
    const r = int ? Math.round(v) : +v.toFixed(6);
    return min !== undefined ? Math.max(min, r) : r;
  };
  const fit = (v: number, inc = step) => keep(Math.round(v / inc) * inc);
  const valueOf = (t: string) => {
    const v = evalTyped(t, typing.current?.names ?? names);
    return v === null ? null : int ? Math.round(v) : min !== undefined ? Math.max(min, v) : v;
  };
  // a value changed elsewhere (a handle dragged, a preset used) shows here, unless it is what the typed sum comes to
  useEffect(() => {
    const now = typing.current ? valueOf(text) : null;
    if (now === null || Math.abs(now - value) > 1e-9) setText(fmtNum(value, 3));
  }, [value]);
  useEffect(() => {
    if (!bad) return;
    const t = setTimeout(() => setBad(false), 700);
    return () => clearTimeout(t);
  }, [bad]);
  const done = () => {
    if (!typing.current) return;
    const v = valueOf(text);
    if (v === null) setBad(true);
    else if (Math.abs(v - value) > 1e-9) onChange(v);
    typing.current = null;
    setText(fmtNum(v ?? value, 3));
  };
  const inc = (e: { shiftKey: boolean; altKey: boolean }) => (int ? 1 : step) * (e.shiftKey && !int ? 0.1 : e.altKey ? 10 : 1);
  const sum = typing.current && !/^\s*[-+]?(\d+\.?\d*|\.\d+)\s*$/.test(text) ? valueOf(text) : null;
  return (
    <label className="mt-num">
      <span
        className="mono mt-scrub"
        data-tip="Drag to change it (Shift finer, Alt coarser), or type a sum such as w/2 + 3"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, v: value, mod: `${e.shiftKey}${e.altKey}`, moved: false };
          dragged.current = false;
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          // a change of Shift or Alt mid-drag carries on from where the value is, at the new step
          const mod = `${e.shiftKey}${e.altKey}`;
          if (mod !== d.mod) Object.assign(d, { x: e.clientX, v: value, mod });
          const dx = e.clientX - d.x;
          if (!d.moved && Math.abs(dx) < 3) return;
          d.moved = dragged.current = true;
          const step = inc(e);
          const v = fit(d.v + Math.round(dx / DRAG_PX) * step, step);
          if (Math.abs(v - value) > 1e-9) onChange(v);
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        // a drag is not a click on the field's name, which would put the caret in it
        onClick={(e) => dragged.current && e.preventDefault()}
      >
        {label}
      </span>
      <input
        className={`input mono ${bad ? "bad" : ""}`}
        spellCheck={false}
        autoComplete="off"
        value={text}
        aria-label={label}
        onFocus={(e) => {
          typing.current = { names, from: value };
          e.currentTarget.select();
        }}
        onChange={(e) => {
          if (!typing.current) typing.current = { names, from: value };
          setText(e.target.value);
          // shown on the model as it is typed, once it comes to a number
          const v = valueOf(e.target.value);
          if (v !== null && Math.abs(v - value) > 1e-9) onChange(v);
        }}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            done();
            e.currentTarget.blur();
          } else if (e.key === "Escape" && typing.current && (text !== fmtNum(typing.current.from, 3) || value !== typing.current.from)) {
            // the first Escape takes back what was typed; the next closes the tool
            e.stopPropagation();
            const from = typing.current.from;
            typing.current = null;
            if (from !== value) onChange(from);
            setText(fmtNum(from, 3));
            e.currentTarget.blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            // a step from where it is (a drag lands on whole steps instead)
            const step = inc(e);
            const v = keep((valueOf(text) ?? value) + (e.key === "ArrowUp" ? step : -step));
            typing.current = { names, from: typing.current?.from ?? value };
            setText(fmtNum(v, 3));
            if (Math.abs(v - value) > 1e-9) onChange(v);
          }
        }}
      />
      <span className="dim mono">{sum !== null ? `= ${fmtNum(sum, 3)}${unit && unit !== "°" ? ` ${unit}` : unit}` : unit}</span>
    </label>
  );
}

/** A tool's saved settings: used again in a click, saved under a name, taken off with the cross. */
function PresetMenu({ tool, form, suggested }: { tool: ToolId; form: ToolForm; suggested: string }) {
  const list = useToolPresets((s) => s.presets[tool]) ?? NO_PRESETS;
  const [name, setName] = useState("");
  const now = JSON.stringify(presetOf(tool, form));
  const at = list.findIndex((p) => JSON.stringify(p.form) === now);
  return (
    // it opens over the view, away from the panel's side
    <Menu
      width={260}
      trigger={(open, toggle) => (
        <button
          className={`icon-btn sm ${open || at >= 0 ? "on" : ""}`}
          onClick={() => {
            setName("");
            toggle();
          }}
          aria-label="Saved settings"
          data-tip={open ? "" : at >= 0 ? `Saved settings: ${list[at].name}` : "Saved settings for this tool"}
        >
          <Icon.Bookmark size={12} />
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="menu-label">Saved settings</div>
          {list.length ? (
            list.map((p, i) => (
              <div key={`${i}:${p.name}`} className="mt-preset">
                <MenuItem
                  icon={i === at ? <Icon.Check size={12} /> : undefined}
                  onClick={() => {
                    setToolForm(p.form);
                    close();
                  }}
                >
                  {p.name}
                </MenuItem>
                <button className="icon-btn sm" aria-label={`Forget ${p.name}`} data-tip="Forget these settings" onClick={() => removePreset(tool, i)}>
                  <Icon.X size={10} />
                </button>
              </div>
            ))
          ) : (
            <div className="mt-preset-none dim">None yet. Save the settings you use often, and they are a click away on every design.</div>
          )}
          <div className="menu-sep" />
          <form
            className="mt-preset-save"
            onSubmit={(e) => {
              e.preventDefault();
              savePreset(tool, form, name.trim() || suggested);
              close();
            }}
          >
            <input className="input sm" value={name} placeholder={suggested} onChange={(e) => setName(e.target.value)} aria-label="A name for these settings" />
            <button className="btn sm" type="submit" disabled={at >= 0 && !name.trim()}>
              Save
            </button>
          </form>
        </>
      )}
    </Menu>
  );
}
const NO_PRESETS: ToolPreset[] = [];

function AskClaude({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button className="btn sm mt-ask" disabled={disabled} onClick={onClick} data-tip="Claude does it another way, and says what it changed">
      <Icon.Sparkle size={11} /> Ask Claude to do it
    </button>
  );
}

function Pick<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <label className="mt-num">
      <span className="mono">{label}</span>
      <select className="select" value={String(value)} onChange={(e) => onChange(options.find((o) => String(o.value) === e.target.value)!.value)}>
        {options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const SIZES = ["M2", "M2.5", "M3", "M4", "M5", "M6", "M8", "M10"];
const EDGE_OPTIONS: { value: ToolForm["edges"]; label: string }[] = [
  { value: "picked", label: "The edge or face I click" },
  { value: "all", label: "All edges" },
  { value: "top", label: "Top edges" },
  { value: "bottom", label: "Bottom edges" },
  { value: "vertical", label: "Vertical edges (corners)" },
  { value: "convex", label: "Outside edges" },
  { value: "concave", label: "Inside corners" },
];
const ROUND_KINDS: { value: ToolForm["roundKind"]; label: string }[] = [
  { value: "even", label: "Same radius all along" },
  { value: "grow", label: "Radius changes along the edge" },
  { value: "full", label: "Full round (the face I click)" },
];
const OPEN_OPTIONS: { value: ToolForm["open"]; label: string }[] = [
  { value: "picked", label: "The face I click (else the top)" },
  { value: "Z", label: "Top" },
  { value: "-Z", label: "Bottom" },
  { value: "-Y", label: "Front" },
  { value: "Y", label: "Back" },
  { value: "-X", label: "Left" },
  { value: "X", label: "Right" },
  { value: "closed", label: "Closed all round" },
];

const AXIS_OPTIONS: { value: 0 | 1 | 2; label: string }[] = [
  { value: 0, label: "X" },
  { value: 1, label: "Y" },
  { value: 2, label: "Z (up)" },
];

function ToolFields({ names, ...p }: { tool: ToolId; form: ToolForm; set: <K extends keyof ToolForm>(k: K, v: ToolForm[K]) => void; pick: SpotRef | null; others: [string, string][]; cutTool: string; names: Record<string, number> }) {
  // every number field's sum can name the tool's sizes and the design's parameters
  return (
    <Names.Provider value={names}>
      <Fields {...p} />
    </Names.Provider>
  );
}
const Names = createContext<Record<string, number>>({});

function Fields({ tool, form: f, set, pick, others, cutTool }: { tool: ToolId; form: ToolForm; set: <K extends keyof ToolForm>(k: K, v: ToolForm[K]) => void; pick: SpotRef | null; others: [string, string][]; cutTool: string }) {
  switch (tool) {
    case "pattern":
      return (
        <div className="mt-form">
          <Pick
            label="Kind"
            value={f.patKind}
            options={[
              { value: "line", label: "In a row" },
              { value: "round", label: "Round an axis" },
            ]}
            onChange={(v) => {
              set("patKind", v);
              if (v === "round") set("patAxis", 2);
            }}
          />
          <Num label="Copies" value={f.count} onChange={(v) => set("count", v)} unit="" step={1} min={2} int />
          {f.patKind === "line" ? (
            <>
              <Num label="Apart" value={f.gap} onChange={(v) => set("gap", v)} step={1} min={0.1} />
              <Pick label="Along" value={f.patAxis} options={AXIS_OPTIONS} onChange={(v) => set("patAxis", v)} />
            </>
          ) : (
            <>
              <Num label="Over" value={f.spread} onChange={(v) => set("spread", v)} unit="°" step={15} />
              <Pick label="Round" value={f.patAxis} options={AXIS_OPTIONS} onChange={(v) => set("patAxis", v)} />
              <Num label="At X" value={f.cx} onChange={(v) => set("cx", v)} step={1} />
              <Num label="At Y" value={f.cy} onChange={(v) => set("cy", v)} step={1} />
              <Num label="At Z" value={f.cz} onChange={(v) => set("cz", v)} step={1} />
            </>
          )}
          <div className="dim" style={{ fontSize: 11 }}>The original counts as the first copy. Each copy is a part of its own.</div>
        </div>
      );
    case "mirror":
      return (
        <div className="mt-form">
          <Pick
            label="Across"
            value={f.mAxis}
            options={[
              { value: 0, label: "YZ plane (flip left and right)" },
              { value: 1, label: "XZ plane (flip front and back)" },
              { value: 2, label: "XY plane (flip up and down)" },
            ]}
            onChange={(v) => set("mAxis", v)}
          />
          <Num label={`At ${"XYZ"[f.mAxis]}`} value={f.mAt} onChange={(v) => set("mAt", v)} step={1} />
          <div className="dim" style={{ fontSize: 11 }}>A new part that is the mirror image, linked: change the original and it follows.</div>
        </div>
      );
    case "subtract":
      return (
        <div className="mt-form">
          {others.length ? (
            <Pick label="Cut out" value={cutTool} options={others.map(([value, label]) => ({ value, label }))} onChange={(v) => set("cutTool", v)} />
          ) : (
            <div className="dim" style={{ fontSize: 11.5 }}>Add the part to cut out first.</div>
          )}
          <div className="dim" style={{ fontSize: 11 }}>Cuts it out of the selected part where it sits, and stays linked. The other part is kept.</div>
        </div>
      );
    case "box":
    case "cylinder":
      return (
        <div className="mt-form">
          {tool === "box" ? (
            <>
              <Num label="W" value={f.w} onChange={(v) => set("w", v)} min={0.1} />
              <Num label="D" value={f.d} onChange={(v) => set("d", v)} min={0.1} />
              <Num label="H" value={f.h} onChange={(v) => set("h", v)} min={0.1} />
            </>
          ) : (
            <>
              <Num label="⌀" value={f.cd} onChange={(v) => set("cd", v)} min={0.1} />
              <Num label="H" value={f.ch} onChange={(v) => set("ch", v)} min={0.1} />
            </>
          )}
          {pick && (
            <label className="mt-check">
              <input type="checkbox" checked={f.newPart} onChange={(e) => set("newPart", e.target.checked)} /> A separate part (not joined to {pick.label})
            </label>
          )}
        </div>
      );
    case "hole":
      return (
        <div className="mt-form">
          <Pick label="Size" value={f.size} options={[...SIZES.map((s) => ({ value: s, label: `${s} screw` })), { value: "custom", label: "Diameter…" }]} onChange={(v) => set("size", v)} />
          {f.size === "custom" ? (
            <Num label="⌀" value={f.holeD} onChange={(v) => set("holeD", v)} min={0.1} step={0.1} />
          ) : (
            <Pick
              label="Fit"
              value={f.fit}
              options={[
                { value: "clearance", label: "Clearance (screw passes)" },
                { value: "tap", label: "Tapping (screw cuts its thread)" },
                { value: "insert", label: "Heat-set insert" },
                { value: "thread", label: "Threaded" },
              ]}
              onChange={(v) => set("fit", v)}
            />
          )}
          <label className="mt-check">
            <input type="checkbox" checked={f.through} onChange={(e) => set("through", e.target.checked)} /> Right through
          </label>
          {!f.through && <Num label="Depth" value={f.depth} onChange={(v) => set("depth", v)} min={0.1} />}
        </div>
      );
    case "fillet":
    case "chamfer":
      return (
        <div className="mt-form">
          {tool === "fillet" && <Pick label="Kind" value={f.roundKind} options={ROUND_KINDS} onChange={(v) => set("roundKind", v)} />}
          {(tool !== "fillet" || f.roundKind !== "full") && <Num label={tool === "fillet" ? (f.roundKind === "grow" ? "R at the end clicked" : "R") : "Size"} value={f.r} onChange={(v) => set("r", v)} step={0.25} min={0.05} />}
          {tool === "fillet" && f.roundKind === "grow" && <Num label="R at the far end" value={f.r2} onChange={(v) => set("r2", v)} step={0.25} min={0.05} />}
          {(tool !== "fillet" || f.roundKind !== "full") && <Pick label="Edges" value={f.edges} options={EDGE_OPTIONS} onChange={(v) => set("edges", v)} />}
          {tool === "fillet" && f.roundKind === "full" && <div className="dim" style={{ fontSize: 11.5 }}>Click the face to round over: the top of a rib or wall, a rim, a plate&apos;s edge. It becomes a half-round between its two long sides.</div>}
        </div>
      );
    case "shell":
      return (
        <div className="mt-form">
          <Num label="Wall" value={f.t} onChange={(v) => set("t", v)} step={0.2} min={0.1} />
          <Pick label="Open" value={f.open} options={OPEN_OPTIONS} onChange={(v) => set("open", v)} />
        </div>
      );
    case "move":
    case "copy":
      return (
        <div className="mt-form">
          <Num label="X" value={f.dx} onChange={(v) => set("dx", v)} step={1} />
          <Num label="Y" value={f.dy} onChange={(v) => set("dy", v)} step={1} />
          <Num label="Z" value={f.dz} onChange={(v) => set("dz", v)} step={1} />
          {tool === "copy" && <div className="dim" style={{ fontSize: 11 }}>All zero puts the copy beside the original.</div>}
        </div>
      );
    case "rotate":
      return (
        <div className="mt-form">
          <Num label="Angle" value={f.angle} onChange={(v) => set("angle", v)} unit="°" step={15} />
          <Pick
            label="About"
            value={f.axis}
            options={[
              { value: 0, label: "X" },
              { value: 1, label: "Y" },
              { value: 2, label: "Z (up)" },
            ]}
            onChange={(v) => set("axis", v)}
          />
        </div>
      );
    case "delete":
      return <div className="mt-form dim" style={{ fontSize: 11.5 }}>Removes the selected parts. Undo brings them back.</div>;
  }
}
