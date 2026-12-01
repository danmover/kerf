// The bar over the 3D view: modes along its top (Design, Sketch, Assemble, Wire, Inspect, Simulate, Make), and the
// tools for the mode below, each named, with its key. Picking parts brings the tools for them forward and opening a
// sketch brings the sketch tools, with a short slide. A group of tools shares one button showing the one used last,
// with the rest in a flyout. The next-step slot offers the tool that usually comes next. Resting on a tool shows a
// card with a two-second film of what it does. The person sets out their own bar (tools off and on, order, pins,
// size) for each task layout. What the bar holds is app/toolbar.ts; what each tool does is barTools.tsx.

import { AnimatePresence, Reorder, motion } from "framer-motion";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from "react";
import { useDesign } from "../../core/engine";
import { requestCamera, type ViewPreset } from "../../app/view";
import { useSettings } from "../../app/settings";
import { effectiveKeys, keyCaps } from "../../app/keymap";
import { setBar, usePanels } from "../../app/panels";
import { useUi } from "../../app/ui";
import { reduceMotionNow } from "../../app/motion";
import { BAR_BY_ID, DEFAULT_BAR, MODES, barItems, modeForTask, modeTools, nextStep, setMode, useBar, viewTools, type BarItem, type BarSetup, type BarSize, type Mode } from "../../app/toolbar";
import { Icon } from "../icons";
import { Menu, MenuItem, isMac } from "../common";
import { openContextMenu } from "../ContextMenu";
import { ExportMenu } from "../ExportMenu";
import { LightingMenu } from "../LightingMenu";
import { GroupsMenu } from "../ViewGroups";
import { PickFilterMenu } from "../viewport/PickLayer";
import { kindsFor } from "../analysisKinds";
import { askClaude } from "../chatDraft";
import { exitSketch, startPicking, useSketch } from "../sketch/session";
import { TOOL_UI, runTool, useBarFacts, type BarFacts, type BarMenu } from "./barTools";
import { ToolPreviewArt } from "./previewArt";
import "../../styles/toolbar.css";

const ICON_SIZE: Record<BarSize, number> = { compact: 16, normal: 17, touch: 21 };
/** how long the pointer rests on a tool before its card shows, ms (none while a card is already up) */
const CARD_WAIT = 380;

/**
 * The steps a bar is squeezed by when it doesn't fit, from its own size: buttons closer together, then pictures
 * only, then onto more rows. Never scrolled, so every tool stays in sight.
 */
const LADDER: Record<BarSize, string[][]> = {
  normal: [[], ["tight"], ["compact"], ["compact", "wrap"]],
  compact: [[], ["wrap"]],
  touch: [[], ["wrap"]],
};
const SQUEEZES = ["tight", "compact", "wrap"];
/** Narrower than this beside the 3D / Drawings switch, the bar goes under it instead. */
const UNDER_BELOW = 520;
const SKETCH_VIEWS = new Set(["camera", "fit"]);

/** What a card is about: a tool (with the others on its button), or a tab or button of the bar's own. */
interface Card {
  id: string;
  el: HTMLElement;
  also?: string[];
  tip?: { title: string; text: string };
}

type Trigger = (open: boolean, toggle: () => void) => ReactNode;

/** A key binding as it goes in a button's corner (short) and on its card (in full). */
function capsOf(t: { key?: string; sketchKey?: string }, keys: Map<string, string[]>): { short: string; full: string[] } | null {
  if (t.sketchKey) {
    const short = t.sketchKey === "Enter" ? "↵" : t.sketchKey;
    return { short, full: [t.sketchKey] };
  }
  const binding = t.key ? keys.get(t.key)?.[0] : undefined;
  if (!binding) return null;
  const full = keyCaps(binding, isMac);
  const joined = full.join("");
  const short = joined === "Space" ? "␣" : joined.length <= 3 ? joined : "";
  return { short, full };
}

/** Key caps run together as one: ⇧F, Ctrl+K. */
const capsText = (caps: string[]) => caps.map((c, i) => (i < caps.length - 1 && c.length > 1 ? `${c}+` : c)).join("");

export function ToolBar({ photoLook }: { photoLook: boolean }) {
  const mode = useBar((s) => s.mode);
  const editing = useBar((s) => s.editing);
  const last = useBar((s) => s.last);
  const habits = useBar((s) => s.habits);
  const lastTool = useBar((s) => s.lastTool);
  const task = usePanels((s) => s.task);
  const setup = usePanels((s) => s.layouts[s.task].bar) ?? DEFAULT_BAR;
  const userKeys = useSettings((s) => s.keys);
  const keys = useMemo(() => effectiveKeys(userKeys), [userKeys]);
  const facts = useBarFacts();
  const sketching = facts.inSketch || facts.picking;

  // opening a sketch brings up the sketch tools; leaving it, the mode before
  useEffect(() => {
    const s = useBar.getState();
    if (sketching && s.mode !== "sketch") useBar.setState({ mode: "sketch", before: s.mode });
    else if (!sketching && s.mode === "sketch") useBar.setState({ mode: s.before ?? "design", before: null });
  }, [sketching]);
  // a task layout has its mode (not while sketching)
  const firstTask = useRef(true);
  useEffect(() => {
    if (firstTask.current) {
      firstTask.current = false;
      if (useBar.getState().mode !== "design") return;
    }
    if (!useSketch.getState().active && !useSketch.getState().picking) setMode(modeForTask(task));
  }, [task]);

  const pickMode = (m: Mode) => {
    if (m === mode) return;
    if (m === "sketch") return startPicking();
    if (sketching) {
      useBar.setState({ before: m });
      exitSketch();
      return;
    }
    setMode(m);
  };

  // the slide when the tools change: across for a new mode, the way the tabs go (not as the bar first shows)
  const slid = useRef(false);
  useEffect(() => {
    slid.current = true;
  }, []);
  const prevMode = useRef(mode);
  const dir = MODES.findIndex((m) => m.id === mode) >= MODES.findIndex((m) => m.id === prevMode.current) ? 1 : -1;
  useEffect(() => {
    prevMode.current = mode;
  }, [mode]);

  const ctx = { inSketch: facts.inSketch, parts: facts.selected, edges: facts.edges };
  const items = useMemo(() => barItems(mode, ctx, setup, last), [mode, ctx.inSketch, ctx.parts > 0, ctx.edges > 0, setup, last]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = nextStep({ ...ctx, closedOutline: facts.regions > 0, extruding: facts.feature, faces: facts.faces, last: lastTool, plan: facts.plan }, habits);
  const shownIds = useMemo(() => new Set(items.flatMap((i) => (i.kind === "tool" ? [i.id] : i.kind === "group" ? [i.top] : []))), [items]);
  // the next step: marked where it is when the bar shows it at hand, else offered in the slot at the end
  const usableNext = next && !facts.picking && TOOL_UI[next] && !(TOOL_UI[next].why?.(facts) ?? null) && !(TOOL_UI[next].on?.(facts) ?? false) ? next : null;
  const nextHere = usableNext && shownIds.has(usableNext) ? usableNext : null;
  const nextId = usableNext && !nextHere ? usableNext : null;
  // in a sketch the view needs only turning to a side and fitting; the looks wait for the model
  const views = viewTools(setup).filter((id) => !sketching || SKETCH_VIEWS.has(id));

  // ---- where the bar goes and how big: centred, clear of the 3D / Drawings switch, compact when it doesn't fit ----
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number } | null>(null);
  // how far the bar is squeezed to fit, from its own size: closer buttons, then names off, then onto more rows
  const [squeeze, setSqueeze] = useState(0);
  const size: BarSize = setup.size;
  const ladder = LADDER[size];
  const level = ladder[Math.min(squeeze, ladder.length - 1)];
  const compact = size === "compact" || level.includes("compact");
  // measured afresh when what the bar holds changes, and when the view or the bar's own contents change size; never
  // more than a few times a frame, so a size that won't settle can't take the page down
  const fits = useRef({ frame: 0, n: 0, again: 0 });
  const fit = useRef(() => {});
  fit.current = () => {
    const o = outer.current;
    const i = inner.current;
    const host = o?.parentElement;
    if (!o || !i || !host) return;
    const f = fits.current;
    const frame = Math.floor(performance.now() / 16);
    if (f.frame !== frame) Object.assign(f, { frame, n: 0 });
    // past the limit, once more next frame, so the last change is never left unmeasured
    if (++f.n > 6) {
      if (!f.again) f.again = requestAnimationFrame(() => ((f.again = 0), fit.current()));
      return;
    }
    const W = host.clientWidth;
    const hr = host.getBoundingClientRect();
    const sw = document.querySelector(".dwg-switch");
    const swr = sw?.getBoundingClientRect();
    // the switch sits in the view's top left corner when it shares the bar's height; in a narrow view the bar goes
    // under it, and has the width of the view
    const beside = !!swr && !!swr.width && swr.top - hr.top < 60 && swr.left - hr.left < W / 3;
    const under = beside && W - (swr!.right - hr.left + 10) - 12 < UNDER_BELOW;
    const clear = beside && !under ? swr!.right - hr.left + 10 : 12;
    const top = under ? Math.round(swr!.bottom - hr.top + 6) : 10;
    const pad = 3 * 2 + 2;
    const room = W - clear - 12;
    // the first step of the ladder it fits at, measured with each step's look put on for a moment
    const had = SQUEEZES.filter((c) => o.classList.contains(c));
    let fitAt = ladder.length - 1;
    for (let k = 0; k < ladder.length - 1; k++) {
      o.classList.remove(...SQUEEZES);
      o.classList.add(...(size === "compact" ? ["compact"] : []), ...ladder[k]);
      if (i.offsetWidth + pad <= room) {
        fitAt = k;
        break;
      }
    }
    o.classList.remove(...SQUEEZES);
    if (had.length) o.classList.add(...had);
    if (fitAt !== squeeze) return setSqueeze(fitAt);
    const width = Math.round(level.includes("wrap") ? room : Math.min(i.offsetWidth + pad, room));
    const centred = (W - width) / 2;
    const left = Math.round(Math.max(clear, Math.min(centred, W - 12 - width)));
    setPlace((p) => (p && Math.abs(p.left - left) < 1 && Math.abs(p.width - width) < 1 && p.top === top ? p : { left, top, width }));
    // for the cards that sit under the bar, in the view and beside it in the centre (the preview banner)
    const bottom = `${Math.round(o.offsetTop + o.offsetHeight + 8)}px`;
    const at = host.closest<HTMLElement>(".center") ?? host;
    if (at.style.getPropertyValue("--kb-bottom") !== bottom) at.style.setProperty("--kb-bottom", bottom);
  };
  useLayoutEffect(() => fit.current(), [mode, items, nextId, editing, size, squeeze, views.join()]);
  useEffect(() => {
    const o = outer.current;
    const i = inner.current;
    const host = o?.parentElement;
    if (!o || !i || !host) return;
    const ro = new ResizeObserver(() => fit.current());
    ro.observe(host);
    ro.observe(i);
    // the 3D / Drawings switch comes once the design has a part (and widens for its apps): measure again then
    let sw: Element | null = null;
    const watch = () => {
      const now = document.querySelector(".dwg-switch");
      if (now === sw) return;
      if (sw) ro.unobserve(sw);
      sw = now;
      if (sw) ro.observe(sw);
      fit.current();
    };
    watch();
    const mo = new MutationObserver(watch);
    mo.observe(host.closest(".center-stage") ?? host.parentElement ?? host, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  // ---- the card shown on resting on a tool ----
  const [card, setCard] = useState<Card | null>(null);
  const timer = useRef(0);
  const cardUp = useRef(0);
  const hover = (id: string | null, el?: HTMLElement, also?: string[], now = false, tip?: Card["tip"]) => {
    clearTimeout(timer.current);
    if (!id || !el) {
      timer.current = window.setTimeout(() => setCard(null), 140);
      return;
    }
    // straight from one tool to the next while a card is up, or from the keyboard
    if (now || performance.now() - cardUp.current < 300 || card) {
      setCard({ id, el, also, tip });
      cardUp.current = performance.now();
      return;
    }
    timer.current = window.setTimeout(() => {
      setCard({ id, el, also, tip });
      cardUp.current = performance.now();
    }, CARD_WAIT);
  };
  // the bar clips what spills out of it, so its tabs and its own button say what they are on a card too
  const tipOn = (key: string, title: string, text: string) => ({
    onPointerEnter: (e: PointerEvent<HTMLElement>) => !e.buttons && hover(key, e.currentTarget, undefined, false, { title, text }),
    onFocus: (e: FocusEvent<HTMLElement>) => e.currentTarget.matches(":focus-visible") && hover(key, e.currentTarget, undefined, true, { title, text }),
    onBlur: () => hover(null),
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (card) cardUp.current = performance.now();
  });
  // the card goes when its tool leaves the bar
  useEffect(() => {
    if (card && !card.el.isConnected) setCard(null);
  });

  const buttonProps = { facts, keys, size, compact, hover, onMenu: () => setCard(null) };
  const iconSize = ICON_SIZE[compact ? "compact" : size];

  return (
    <>
      <div
        ref={outer}
        className={`kb ${size} ${level.join(" ")} ${editing ? "editing" : ""}`}
        style={place ? { left: place.left, top: place.top, width: place.width } : { left: "50%", transform: "translateX(-50%)", visibility: "hidden" }}
        role="toolbar"
        aria-label="Tools"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerLeave={() => hover(null)}
      >
        <div className="kb-inner" ref={inner}>
          <div className="kb-modes" role="tablist" aria-label="Modes">
            {MODES.map((m) => (
              <button key={m.id} role="tab" aria-selected={m.id === mode} className={`kb-mode ${m.id === mode ? "on" : ""}`} onClick={() => pickMode(m.id)} {...tipOn(`mode:${m.id}`, m.label, m.hint)}>
                {m.id === mode && <motion.span layoutId="kb-mode-bg" className="kb-mode-bg" transition={{ type: "spring", stiffness: 520, damping: 40 }} />}
                <span>{m.label}</span>
              </button>
            ))}
            <span className="kb-grow" />
            <button
              className={`kb-edit ${editing ? "on" : ""}`}
              onClick={() => {
                setCard(null);
                useBar.setState({ editing: !editing });
              }}
              aria-pressed={editing}
              aria-label="Set out this bar"
              {...tipOn("edit", "Set out this bar", "Take tools off and put them back, change their order, pin favourites to every mode, and pick the size. Kept with this task layout.")}
            >
              <Icon.Sliders size={12} />
            </button>
          </div>
          {editing ? (
            <BarEditor mode={mode} setup={setup} iconSize={iconSize} facts={facts} />
          ) : (
            <div className="kb-row">
              <motion.div
                key={mode}
                className="kb-tools"
                initial={slid.current && !reduceMotionNow() ? { opacity: 0, x: 18 * dir } : false}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
              >
                {items.map((it) => (
                  <BarSlot key={it.kind === "sep" ? `sep-${it.section}` : it.kind === "group" ? `g-${it.group}` : it.id} item={it} {...buttonProps} iconSize={iconSize} nextHere={nextHere} />
                ))}
              </motion.div>
              {/* the bar's own width eases to take it (toolbar.css), so the slot itself only fades in */}
              {nextId && (
                <div className="kb-next-wrap">
                  <span className="kb-sep" />
                  <motion.div key={nextId} className="kb-next" initial={{ scale: 0.85, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={reduceMotionNow() ? { duration: 0 } : { type: "spring", stiffness: 500, damping: 30 }}>
                    <ToolButton id={nextId} {...buttonProps} iconSize={iconSize} next photoLook={photoLook} />
                  </motion.div>
                </div>
              )}
              {views.length > 0 && <span className="kb-sep" />}
              <div className="kb-tools kb-view">
                {views.map((id) => (
                  <ToolButton key={id} id={id} {...buttonProps} iconSize={iconSize} photoLook={photoLook} />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      <AnimatePresence>{card && !editing && <ToolCard key="card" card={card} facts={facts} keys={keys} onEnter={() => clearTimeout(timer.current)} onLeave={() => hover(null)} />}</AnimatePresence>
    </>
  );
}

interface ButtonProps {
  facts: BarFacts;
  keys: Map<string, string[]>;
  size: BarSize;
  compact: boolean;
  iconSize: number;
  hover: (id: string | null, el?: HTMLElement, also?: string[], now?: boolean) => void;
  onMenu: () => void;
  photoLook?: boolean;
}

function BarSlot({ item, nextHere, ...p }: ButtonProps & { item: BarItem; nextHere: string | null }) {
  if (item.kind === "sep") return <span className="kb-sep" aria-hidden="true" />;
  if (item.kind === "tool") return <ToolButton id={item.id} {...p} next={item.id === nextHere} />;
  return <GroupButton ids={item.ids} top={item.top} {...p} next={item.top === nextHere} />;
}

/**
 * One tool: its picture, name and key, pressed when on; dimmed (with the reason on its card) when it can't be used.
 */
function ToolButton({ id, facts, keys, iconSize, hover, onMenu, next, grouped, also, photoLook }: ButtonProps & { id: string; next?: boolean; grouped?: boolean; also?: string[] }) {
  const t = BAR_BY_ID.get(id)!;
  const ui = TOOL_UI[id];
  const on = ui.on?.(facts) ?? false;
  const why = ui.why?.(facts) ?? null;
  const caps = capsOf(t, keys);
  const button = (open: boolean, click: () => void) => (
    <button
      className={`kb-tool ${on || open ? "on" : ""} ${why ? "off" : ""} ${t.ai ? "ai" : ""} ${grouped ? "grouped" : ""} ${next ? "next" : ""} ${ui.quiet ? "quiet" : ""} ${id === "sketch.finish" ? "finish" : ""}`}
      data-kb={id}
      aria-label={why ? `${t.label} (${why})` : t.label}
      aria-pressed={ui.menu ? undefined : on}
      aria-haspopup={ui.menu ? "menu" : undefined}
      aria-expanded={ui.menu ? open : undefined}
      aria-disabled={why ? true : undefined}
      aria-keyshortcuts={caps ? caps.full.join("+") : undefined}
      onPointerEnter={(e) => !e.buttons && hover(id, e.currentTarget, also)}
      onFocus={(e) => e.currentTarget.matches(":focus-visible") && hover(id, e.currentTarget, also, true)}
      onBlur={() => hover(null)}
      onPointerDown={() => hover(null)}
      onContextMenu={(e) => {
        e.preventDefault();
        toolMenu(id, { x: e.clientX, y: e.clientY });
      }}
      onClick={() => {
        if (why) return hover(id, document.querySelector<HTMLElement>(`.kb [data-kb="${id}"]`) ?? undefined, also, true);
        if (ui.menu) onMenu();
        click();
      }}
    >
      <span className="kb-ico">{ui.icon(iconSize, facts)}</span>
      <span className="kb-lbl">{t.label}</span>
      {caps?.short && <span className="kb-key">{caps.short}</span>}
      {next && <span className="kb-next-tag">next</span>}
    </button>
  );
  if (ui.menu) return <MenuTool menu={ui.menu} trigger={(open, toggle) => button(open, toggle)} photoLook={!!photoLook} />;
  return button(false, () => runTool(id, { from: next ? "next" : "bar" }));
}

/** Tools sharing a button: the one used last on it, the others in a flyout grid. */
function GroupButton({ ids, top, next, ...p }: ButtonProps & { ids: string[]; top: string; next?: boolean }) {
  const also = ids.filter((x) => x !== top);
  return (
    <div className="kb-group">
      <ToolButton id={top} {...p} grouped also={also} next={next} />
      <Menu
        width={Math.min(3, ids.length) * 92 + 10}
        trigger={(open, toggle) => (
          <button
            className={`kb-caret ${open ? "on" : ""}`}
            onClick={() => {
              p.onMenu();
              toggle();
            }}
            aria-label={`More: ${ids.map((id) => BAR_BY_ID.get(id)!.label).join(", ")}`}
            aria-haspopup="menu"
            aria-expanded={open}
          >
            <Icon.ChevronDown size={10} />
          </button>
        )}
      >
        {(close) => (
          <div className="kb-fly" style={{ gridTemplateColumns: `repeat(${Math.min(3, ids.length)}, 88px)` }}>
            {ids.map((id) => {
              const t = BAR_BY_ID.get(id)!;
              const ui = TOOL_UI[id];
              const caps = capsOf(t, p.keys);
              const why = ui.why?.(p.facts) ?? null;
              return (
                <button
                  key={id}
                  role="menuitem"
                  className={`kb-fly-tile ${ui.on?.(p.facts) ? "on" : ""} ${why ? "off" : ""}`}
                  disabled={!!why}
                  data-tip={why ?? t.hint}
                  onClick={() => {
                    close();
                    runTool(id, { from: "bar" });
                  }}
                >
                  <span className="kb-ico">{ui.icon(20, p.facts)}</span>
                  <span className="kb-lbl">{t.label}</span>
                  {caps && <span className="kb-fly-key">{capsText(caps.full)}</span>}
                </button>
              );
            })}
          </div>
        )}
      </Menu>
    </div>
  );
}

const CAMERA: { p: ViewPreset; key: string }[] = [
  { p: "iso", key: "1" },
  { p: "front", key: "2" },
  { p: "back", key: "⇧2" },
  { p: "left", key: "⇧3" },
  { p: "right", key: "3" },
  { p: "top", key: "4" },
  { p: "bottom", key: "⇧4" },
];

/** The tools that open a menu: the bar's button opens it. */
function MenuTool({ menu, trigger, photoLook }: { menu: BarMenu; trigger: Trigger; photoLook: boolean }) {
  const model = useDesign((s) => s.model);
  switch (menu) {
    case "look":
      return <LightingMenu photoLook={photoLook} trigger={trigger} />;
    case "export":
      return <ExportMenu trigger={trigger} />;
    case "groups":
      return <GroupsMenu trigger={trigger} />;
    case "filter":
      return <PickFilterMenu trigger={trigger} />;
    case "camera":
      return (
        <Menu trigger={trigger} width={190}>
          {(close) => (
            <>
              <div className="menu-label">Look from</div>
              {CAMERA.map(({ p, key }) => (
                <MenuItem
                  key={p}
                  hint={key}
                  onClick={() => {
                    requestCamera(p);
                    close();
                  }}
                >
                  {p[0].toUpperCase() + p.slice(1)}
                </MenuItem>
              ))}
            </>
          )}
        </Menu>
      );
    case "analysis":
      return (
        <Menu trigger={trigger} width={300}>
          {(close) => (
            <>
              <div className="menu-label">Claude sets it up from how the design is used</div>
              {kindsFor(model).map((k) => {
                const KIcon = (Icon as Record<string, (p: { size?: number }) => ReactNode>)[k.icon] ?? Icon.Stress;
                return (
                  <MenuItem
                    key={k.id}
                    icon={<KIcon size={13} />}
                    onClick={() => {
                      close();
                      askClaude(k.ask);
                      requestAnimationFrame(() => document.getElementById("chat-input")?.focus());
                    }}
                  >
                    {k.label}
                  </MenuItem>
                );
              })}
            </>
          )}
        </Menu>
      );
  }
}

/** Right-click on a tool: pin it to every mode, take it off this bar, set the bar out, the keys. */
function toolMenu(id: string, at: { x: number; y: number }) {
  const t = BAR_BY_ID.get(id)!;
  const bar = usePanels.getState().layouts[usePanels.getState().task].bar;
  const pinned = bar.pinned.includes(id);
  openContextMenu(at, [
    { heading: t.label },
    ...(t.view ? [] : [{ label: pinned ? "Unpin from every mode" : "Pin to every mode", icon: <Icon.Pin size={13} />, checked: pinned, run: () => setBar((b) => ({ ...b, pinned: pinned ? b.pinned.filter((x) => x !== id) : [...b.pinned, id] })) }]),
    { label: "Take it off this bar", icon: <Icon.EyeOff size={13} />, run: () => setBar((b) => ({ ...b, hidden: [...b.hidden, id], pinned: b.pinned.filter((x) => x !== id) })) },
    "sep",
    { label: "Set out the bar…", icon: <Icon.Sliders size={13} />, run: () => useBar.setState({ editing: true }) },
    { label: "Keys…", icon: <Icon.Keyboard size={13} />, run: () => useUi.setState({ shortcutsOpen: true }) },
  ]);
}

/** The card on resting on a tool: its name and key, its film, what it does, and why it can't be used now. */
function ToolCard({ card, facts, keys, onEnter, onLeave }: { card: Card; facts: BarFacts; keys: Map<string, string[]>; onEnter: () => void; onLeave: () => void }) {
  const t = BAR_BY_ID.get(card.id);
  const why = (t && TOOL_UI[card.id]?.why?.(facts)) ?? null;
  const caps = t ? capsOf(t, keys) : null;
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const host = ref.current?.offsetParent as HTMLElement | null;
    if (!host || !ref.current) return;
    const h = host.getBoundingClientRect();
    const r = card.el.getBoundingClientRect();
    const w = ref.current.offsetWidth;
    const x = Math.max(8, Math.min(h.width - w - 8, r.left + r.width / 2 - h.left - w / 2));
    setAt({ x, y: r.bottom - h.top + 8 });
  }, [card]);
  const frame = (body: ReactNode, tip = false) => (
    <motion.div
      ref={ref}
      className={`kb-card ${tip ? "tip" : ""}`}
      role="tooltip"
      style={{ left: at?.x ?? 0, top: at?.y ?? 0, visibility: at ? "visible" : "hidden" }}
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4, transition: { duration: 0.1 } }}
      transition={{ duration: 0.14 }}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      {body}
    </motion.div>
  );
  if (card.tip || !t)
    return frame(
      <>
        <div className="kb-card-head">
          <b>{card.tip?.title ?? card.id}</b>
        </div>
        <div className="kb-card-hint">{card.tip?.text}</div>
      </>,
      true,
    );
  return frame(
    <>
      <div className="kb-card-head">
        <b>{t.label}</b>
        {t.ai && <span className="kb-card-ai">Claude</span>}
        <span className="kb-grow" />
        {caps && (
          <span className="kb-caps">
            {caps.full.map((c) => (
              <kbd key={c}>{c}</kbd>
            ))}
          </span>
        )}
      </div>
      <div className="kb-card-art">
        <ToolPreviewArt id={card.id} />
      </div>
      <div className="kb-card-hint">{t.hint}</div>
      {why && <div className="kb-card-why">{why}</div>}
      {card.also && card.also.length > 0 && (
        <div className="kb-card-also">
          Also on this button:{" "}
          {card.also.map((id, i) => {
            const a = BAR_BY_ID.get(id)!;
            const c = capsOf(a, keys);
            return (
              <span key={id}>
                {i > 0 && ", "}
                {a.label}
                {c && <kbd>{capsText(c.full)}</kbd>}
              </span>
            );
          })}
        </div>
      )}
    </>,
  );
}

// ---------- setting out your own bar ----------

const SIZES: { value: BarSize; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "normal", label: "Normal" },
  { value: "touch", label: "Touch" },
];

/**
 * The bar being set out: the mode's tools in their order (drag along to move one, down off the bar to take it off),
 * the ones taken off below (drag one up, or click it, to put it back), a pin on each for every mode, and the size.
 */
function BarEditor({ mode, setup, iconSize, facts }: { mode: Mode; setup: BarSetup; iconSize: number; facts: BarFacts }) {
  const all = modeTools(mode, setup).map((t) => t.id);
  const hidden = new Set(setup.hidden);
  const on = all.filter((id) => !hidden.has(id));
  const off = all.filter((id) => hidden.has(id));
  const hide = (id: string) => setBar((b) => ({ ...b, hidden: [...b.hidden, id], pinned: b.pinned.filter((x) => x !== id) }));
  const unhide = (id: string) => setBar((b) => ({ ...b, hidden: b.hidden.filter((x) => x !== id) }));
  const pin = (id: string) => setBar((b) => ({ ...b, pinned: b.pinned.includes(id) ? b.pinned.filter((x) => x !== id) : [...b.pinned, id] }));
  const order = (ids: string[]) => setBar((b) => ({ ...b, order: { ...b.order, [mode]: [...ids, ...all.filter((x) => !ids.includes(x))] } }));
  return (
    <div className="kb-editor">
      <Reorder.Group axis="x" values={on} onReorder={order} className="kb-tools kb-ed-row" as="div">
        {on.map((id) => {
          const t = BAR_BY_ID.get(id)!;
          const pinned = setup.pinned.includes(id);
          return (
            <Reorder.Item key={id} value={id} as="div" className="kb-tool kb-ed-item" onDragEnd={(_, info) => info.offset.y > 34 && hide(id)} whileDrag={{ scale: 1.06, zIndex: 2 }}>
              <span className="kb-ico">{TOOL_UI[id].icon(iconSize, facts)}</span>
              <span className="kb-lbl">{t.label}</span>
              <button className={`kb-ed-pin ${pinned ? "on" : ""}`} onClick={() => pin(id)} onPointerDownCapture={(e) => e.stopPropagation()} aria-pressed={pinned} aria-label={pinned ? `Unpin ${t.label}` : `Pin ${t.label} to every mode`} title={pinned ? "Pinned: on every mode's bar" : "Pin to every mode"}>
                <Icon.Pin size={10} />
              </button>
              <button className="kb-ed-off" onClick={() => hide(id)} onPointerDownCapture={(e) => e.stopPropagation()} aria-label={`Take ${t.label} off the bar`} title="Take it off the bar">
                <Icon.X size={10} />
              </button>
            </Reorder.Item>
          );
        })}
      </Reorder.Group>
      <div className="kb-ed-foot">
        <span className="kb-ed-label">Off the bar</span>
        <div className="kb-ed-tray">
          {off.length === 0 && <span className="kb-ed-none">none: drag a tool down to take it off</span>}
          {off.map((id) => (
            <motion.button key={id} className="kb-ed-chip" drag="y" dragSnapToOrigin dragConstraints={{ top: -60, bottom: 0 }} onDragEnd={(_, info) => info.offset.y < -20 && unhide(id)} onClick={() => unhide(id)} aria-label={`Put ${BAR_BY_ID.get(id)!.label} back on the bar`} title="Click or drag up to put it back">
              {TOOL_UI[id].icon(13, facts)}
              <span>{BAR_BY_ID.get(id)!.label}</span>
            </motion.button>
          ))}
        </div>
        <span className="kb-grow" />
        <div className="segmented kb-ed-size" role="radiogroup" aria-label="Bar size">
          {SIZES.map((s) => (
            <button key={s.value} role="radio" aria-checked={setup.size === s.value} className={setup.size === s.value ? "active" : ""} onClick={() => setBar((b) => ({ ...b, size: s.value }))}>
              {s.label}
            </button>
          ))}
        </div>
        <button className="btn sm ghost" onClick={() => setBar((b) => ({ ...b, hidden: b.hidden.filter((x) => !all.includes(x)), order: { ...b.order, [mode]: undefined } }))} title="This mode's tools back as Kerf sets them out">
          Reset
        </button>
        <button className="btn sm primary" onClick={() => useBar.setState({ editing: false })}>
          Done
        </button>
      </div>
    </div>
  );
}
