// The radial menu: press and flick. Hold the radial key (Z) or hold the right mouse button still over the 3D view, and
// the likely next actions for what is under the pointer ring it (ui/viewport/contextMenus.tsx says which). Flick
// toward one and let go to run it; let go without flicking and it stays open to be clicked. Esc or a click elsewhere
// closes it, and typing on a part asks Claude about that spot, as the right-click menu does. Each kind of thing keeps
// its actions in the same places, so the hand learns them (app/radial.ts).

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { DEAD, flickPick, nextPlace, onRelease, ringCentre, WEDGES, wedgeSpot } from "../app/radial";
import { reduceMotionNow } from "../app/motion";
import { viewport } from "../app/viewportApi";
import "../styles/radial.css";

export interface RadialItem {
  /** the whole action, said in the middle while it is picked */
  label: string;
  /** on its button */
  short: string;
  icon: ReactNode;
  run: () => void;
  /** a toggle that is on */
  on?: boolean;
  danger?: boolean;
}

export interface RadialOpen {
  /** the press, client px: flicks are read from here */
  x: number;
  y: number;
  /** the ring's centre, moved in from the edges of the view so every place shows */
  cx: number;
  cy: number;
  /** what the ring is for: the part's name, or the view */
  title: string;
  /** WEDGES places, north first and clockwise; null where nothing applies */
  items: (RadialItem | null)[];
  /** opened by a held key (let go of it to pick) or a held right button */
  via: "key" | "mouse";
  /** the key held, for its release */
  key?: string;
  /** let go without a flick: it waits for a click */
  sticky: boolean;
  onType?: (text: string) => void;
  nonce: number;
}

export const useRadial = create<{ open: RadialOpen | null; hot: number | null }>(() => ({ open: null, hot: null }));

/** the ellipse the places sit on: wider than tall, so the labels clear each other */
const RX = 128;
const RY = 98;
/** room the ring needs either side of its centre */
const REACH = { x: RX + 74, y: RY + 26 };

let nonce = 0;

/** Ring the actions around a press (client px), kept inside an area of the window. */
export function openRadial(o: { x: number; y: number; title: string; items: (RadialItem | null)[]; via: "key" | "mouse"; key?: string; onType?: (text: string) => void }, area?: DOMRect) {
  const items = Array.from({ length: WEDGES }, (_, i) => o.items[i] ?? null);
  if (!items.some(Boolean)) return;
  const a = area ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  const box = { left: a.left, top: a.top, right: a.right, bottom: a.bottom };
  const cx = ringCentre(o.x, o.y, box, REACH.x).x;
  const cy = ringCentre(o.x, o.y, box, REACH.y).y;
  // opened with no key or button held (a SpaceMouse's button, the keyboard's menu): it waits for a pick from the start,
  // on the first place, so the arrow keys and Enter can work it as well as the pointer
  const waiting = o.via === "key" && !o.key;
  useRadial.setState({ open: { ...o, items, cx, cy, sticky: waiting, nonce: ++nonce }, hot: waiting ? items.findIndex(Boolean) : null });
  if (waiting) focusPlace(items.findIndex(Boolean));
}

/** Put the keyboard's focus on a place (a screen reader then says it), once it is drawn. */
function focusPlace(i: number | null) {
  if (i === null || i < 0) return;
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`.radial-item[data-i="${i}"]`)?.focus({ preventScroll: true }));
}

export function closeRadial() {
  if (useRadial.getState().open) useRadial.setState({ open: null, hot: null });
}

function run(i: number) {
  const it = useRadial.getState().open?.items[i];
  closeRadial();
  it?.run();
}

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function RadialMenuHost() {
  const open = useRadial((s) => s.open);
  useEffect(() => {
    if (!open) return;
    const on = open.items.map((it) => !!it);
    // while the key or button is held, the flick is read from the press; once it waits for a click, from the ring,
    // and only near it, so a click well away closes it
    const hotAt = (x: number, y: number) => {
      const o = useRadial.getState().open;
      if (!o) return null;
      if (!o.sticky) return flickPick(x - o.x, y - o.y, on);
      const dx = x - o.cx;
      const dy = y - o.cy;
      if ((dx / (RX + 70)) ** 2 + (dy / (RY + 30)) ** 2 > 1) return null;
      return flickPick(dx, dy, on, DEAD + 8);
    };
    const letGo = () => {
      const { hot } = useRadial.getState();
      if (onRelease(hot) === "run" && hot !== null) run(hot);
      else useRadial.setState((s) => (s.open ? { open: { ...s.open, sticky: true } } : s));
    };
    const move = (e: PointerEvent) => {
      const hot = hotAt(e.clientX, e.clientY);
      if (hot !== useRadial.getState().hot) useRadial.setState({ hot });
    };
    const down = (e: PointerEvent) => {
      const o = useRadial.getState().open;
      // the right button is still held: its release picks
      if (!o || (!o.sticky && o.via === "mouse")) return;
      const hot = hotAt(e.clientX, e.clientY);
      if (hot === null) {
        if (!o.sticky) return;
        closeRadial();
        // a click on the view only closes it: it does not also turn the view or pick
        if (e.target === viewport()?.canvas()) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      // a click on a place (or toward it, while the key is held) runs it; the press goes no further, so the view
      // does not turn or pick
      e.preventDefault();
      e.stopPropagation();
      run(hot);
    };
    const up = (e: PointerEvent) => {
      const o = useRadial.getState().open;
      if (o && !o.sticky && o.via === "mouse" && e.button === 2) letGo();
    };
    const keyUp = (e: KeyboardEvent) => {
      const o = useRadial.getState().open;
      if (o && !o.sticky && o.via === "key" && o.key && e.key.toLowerCase() === o.key.toLowerCase()) letGo();
    };
    const keyDown = (e: KeyboardEvent) => {
      const o = useRadial.getState().open;
      if (!o) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return closeRadial();
      }
      if (o.key && e.key.toLowerCase() === o.key.toLowerCase()) {
        // the held key repeating, or pressed again while it waits: nothing more
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key === "Enter" && useRadial.getState().hot !== null) {
        e.preventDefault();
        e.stopPropagation();
        return run(useRadial.getState().hot!);
      }
      // the arrow keys go round the places (right and down clockwise), and the ring waits for Enter or a click
      const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key] as 1 | -1 | undefined;
      if (dir && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const hot = nextPlace(on, useRadial.getState().hot, dir);
        useRadial.setState((s) => (s.open ? { open: { ...s.open, sticky: true }, hot } : s));
        return focusPlace(hot);
      }
      // typing on a part asks Claude about the spot, with what was typed
      if (o.onType && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        const t = o.onType;
        closeRadial();
        t(e.key);
      }
    };
    const menu = (e: Event) => e.preventDefault();
    const away = () => closeRadial();
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("contextmenu", menu, true);
    window.addEventListener("blur", away);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("contextmenu", menu, true);
      window.removeEventListener("blur", away);
      window.removeEventListener("resize", away);
    };
    // the listeners read the store, so they follow the ring as it turns sticky; a new ring sets them up again
  }, [open?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  return createPortal(<AnimatePresence>{open && <Ring key={open.nonce} open={open} />}</AnimatePresence>, document.body);
}

function Ring({ open }: { open: RadialOpen }) {
  const hot = useRadial((s) => s.hot);
  const still = reduceMotionNow();
  const hotItem = hot !== null ? open.items[hot] : null;
  // the needle points from the hub toward the flick
  const angle = hot !== null ? (hot * 360) / WEDGES : null;
  return (
    <motion.div
      className="radial"
      style={{ left: open.cx, top: open.cy }}
      role="menu"
      aria-label={`Actions: ${open.title}`}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.1 } }}
      transition={{ duration: 0.12 }}
    >
      <div className="radial-track" style={{ width: RX * 2, height: RY * 2, marginLeft: -RX, marginTop: -RY }} />
      <motion.div className={`radial-hub ${hotItem ? "on" : ""}`} initial={still ? false : { scale: 0.6 }} animate={{ scale: 1 }} transition={{ type: "spring", stiffness: 700, damping: 34 }}>
        {angle !== null && <span className="radial-needle" style={{ transform: `rotate(${angle}deg)` }} />}
        <span className="radial-title">{hotItem ? hotItem.short : open.title}</span>
      </motion.div>
      {open.items.map((it, i) => {
        if (!it) return null;
        const p = wedgeSpot(i, RX, RY);
        return (
          <motion.button
            key={i}
            type="button"
            role="menuitem"
            data-i={i}
            className={`radial-item ${hot === i ? "hot" : ""} ${it.on ? "on" : ""} ${it.danger ? "danger" : ""}`}
            aria-label={it.label}
            initial={still ? { x: p.x, y: p.y, opacity: 0 } : { x: p.x * 0.35, y: p.y * 0.35, opacity: 0, scale: 0.7 }}
            animate={{ x: p.x, y: p.y, opacity: 1, scale: hot === i ? 1.07 : 1 }}
            transition={still ? { duration: 0.08 } : { type: "spring", stiffness: 640, damping: 32, delay: i * 0.012 }}
            onPointerEnter={() => useRadial.getState().open?.sticky && useRadial.setState({ hot: i })}
            onClick={() => run(i)}
          >
            {it.icon}
            <span>{it.short}</span>
          </motion.button>
        );
      })}
      {hotItem && (
        <div className="radial-say" style={{ top: RY + 34 }}>
          {hotItem.label}
        </div>
      )}
    </motion.div>
  );
}
