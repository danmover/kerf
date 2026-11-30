// Shared UI primitives.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";
import { reduceMotionNow } from "../app/motion";

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`toggle ${on ? "on" : ""}`} onClick={() => onChange(!on)} />;
}

/** Where each sliding mark is on show, by its id (one for each row of tabs or choices). */
const marks = new Map<string, HTMLElement>();
let springEase: string | null = null;
const slideEase = () => (springEase ??= getComputedStyle(document.documentElement).getPropertyValue("--spring-settle").trim() || "cubic-bezier(0.2, 0.8, 0.2, 1)");

/**
 * The mark of the picked tab or choice: the line under an open tab, the pill behind a picked option. When the pick
 * moves, the mark glides there from the one before as a transform animation the compositor plays, so it stays smooth
 * while the page is busy drawing what was picked (framer's shared layout moved it from script, a frame at a time).
 */
export function Slide({ id, className, as: Tag = "span" }: { id: string; className: string; as?: "span" | "div" }) {
  const ref = useRef<HTMLElement>(null);
  // where the mark it takes over from stands: read as this one is drawn, before the page changes (laid out already,
  // so it costs nothing)
  const from = useRef<DOMRect | null | undefined>(undefined);
  if (from.current === undefined) {
    const old = marks.get(id);
    from.current = old?.isConnected ? old.getBoundingClientRect() : null;
  }
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    marks.set(id, el);
    const was = from.current;
    let raf = 0;
    if (was && was.width + was.height > 0 && !reduceMotionNow()) {
      // where it lands is read in the frame that draws it: asked for now, the page would be laid out there and then
      el.style.visibility = "hidden";
      raf = requestAnimationFrame(() => {
        el.style.visibility = "";
        const now = el.getBoundingClientRect();
        const dx = was.left - now.left;
        const dy = was.top - now.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(was.width - now.width) < 0.5 && Math.abs(was.height - now.height) < 0.5) return;
        const sx = now.width ? was.width / now.width : 1;
        const sy = now.height ? was.height / now.height : 1;
        try {
          el.animate([{ transformOrigin: "0 0", transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` }, { transformOrigin: "0 0", transform: "none" }], { duration: 380, easing: slideEase() });
        } catch {
          // an easing this browser does not take: the mark is simply there
        }
      });
    }
    return () => {
      cancelAnimationFrame(raf);
      el.style.visibility = "";
      if (marks.get(id) === el) marks.delete(id);
    };
  }, [id]);
  return <Tag ref={ref as never} className={className} />;
}

/** Where a list's items stood (by their data-glide), from the list's corner, and when that was read (ms). */
export interface Standings {
  at: Map<string, [number, number]>;
  when: number;
}

/**
 * Where a list's items stand, read on a click before the change that moves them, so that they glide to where they
 * land after it (glideFrom). Framer's `layout` read every item as the list was first drawn, and everything else
 * layout-animated on the page with it: the brief's list of assumptions to confirm, a third of its opening on dan's PC.
 */
export function standings(list: HTMLElement | null): Standings | null {
  if (!list || reduceMotionNow()) return null;
  const box = list.getBoundingClientRect();
  const at = new Map<string, [number, number]>();
  for (const c of list.children) {
    const id = (c as HTMLElement).dataset.glide;
    if (!id) continue;
    const r = c.getBoundingClientRect();
    at.set(id, [r.left - box.left, r.top - box.top]);
  }
  return { at, when: performance.now() };
}

/**
 * Once the change is drawn (from a layout effect): each item still there glides from where it stood, a transform the
 * compositor plays. Standings older than 2 s are let go: the change they were read for never came.
 */
export function glideFrom(list: HTMLElement | null, was: Standings | null) {
  if (!list || !was || performance.now() - was.when > 2000) return;
  const box = list.getBoundingClientRect();
  for (const c of list.children) {
    const el = c as HTMLElement;
    const from = el.dataset.glide ? was.at.get(el.dataset.glide) : undefined;
    if (!from) continue;
    const r = el.getBoundingClientRect();
    const dx = from[0] - (r.left - box.left);
    const dy = from[1] - (r.top - box.top);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    try {
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 280, easing: slideEase() });
    } catch {
      // an easing this browser does not take: the item is simply there
    }
  }
}

export function Segmented<T extends string>({ value, options, onChange, id }: { value: T; options: { value: T; label: ReactNode; title?: string }[]; onChange: (v: T) => void; id: string }) {
  return (
    <div className="segmented" role="tablist">
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={value === o.value} className={value === o.value ? "active" : ""} onClick={() => onChange(o.value)} data-tip={o.title}>
          {value === o.value && <Slide id={`seg-${id}`} className="seg-bg" as="div" />}
          <span>{o.label}</span>
        </button>
      ))}
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer, width = 720, icon }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; width?: number; icon?: ReactNode }) {
  // Presence is handled here rather than by AnimatePresence so a closing
  // dialog can never linger invisibly over the page and swallow clicks.
  const [mounted, setMounted] = useState(open);
  // opening shows it in the same commit (a frame sooner than from an effect); closing keeps it for its exit animation
  if (open && !mounted) setMounted(true);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(t);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // a field with an edit in it takes Escape first, to put its text back; the next one closes the dialog
      if (e.key === "Escape" && !(e.target instanceof Element && e.target.closest("[data-own-escape]"))) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);
  if (!mounted) return null;
  return createPortal(
    <motion.div
      className="overlay"
      initial={{ opacity: 0 }}
      animate={{ opacity: open ? 1 : 0 }}
      transition={{ duration: 0.16 }}
      style={{ pointerEvents: open ? "auto" : "none" }}
      aria-hidden={!open}
      onMouseDown={(e) => open && e.target === e.currentTarget && onClose()}
    >
      <motion.div
        className="modal"
        role="dialog"
        aria-modal="true"
        style={{ width: `min(${width}px, 100%)` }}
        initial={{ opacity: 0, y: 14, scale: 0.98 }}
        animate={open ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 8, scale: 0.98 }}
        transition={open ? { type: "spring", stiffness: 420, damping: 34 } : { duration: 0.15 }}
      >
        <div className="modal-head">
          {icon}
          <h2>{title}</h2>
          <div className="grow" />
          <button className="icon-btn" onClick={onClose} aria-label="Close" tabIndex={open ? 0 : -1}>
            <Icon.X />
          </button>
        </div>
        {children}
        {footer && <div className="modal-foot">{footer}</div>}
      </motion.div>
    </motion.div>,
    document.body,
  );
}

export const menuItems = (root: HTMLElement | null) => [...(root?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)') ?? [])];

/** Arrow keys between menu items: up and down in order, left and right to the nearest item in the next column. */
export function menuKey(e: ReactKeyboardEvent<HTMLElement>) {
  const items = menuItems(e.currentTarget);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next: HTMLElement | undefined;
  if (e.key === "ArrowDown") next = items[(at + 1) % items.length];
  else if (e.key === "ArrowUp") next = items[(at - 1 + items.length) % items.length];
  else if (e.key === "Home") next = items[0];
  else if (e.key === "End") next = items[items.length - 1];
  else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && at >= 0) {
    const r = items[at].getBoundingClientRect();
    const side = e.key === "ArrowRight" ? 1 : -1;
    let best = Infinity;
    for (const it of items) {
      const q = it.getBoundingClientRect();
      if ((q.left - r.left) * side < r.width / 2) continue;
      const d = Math.abs(q.top - r.top) + Math.abs(q.left - r.left) / 4;
      if (d < best) [best, next] = [d, it];
    }
  } else return;
  e.preventDefault();
  next?.focus();
}

/** Dropdown menu anchored to a trigger; closes on outside click and Escape. Focus moves into it on open and back to the trigger on close. */
export function Menu({ trigger, children, align = "left", width, className }: { trigger: (open: boolean, toggle: () => void) => ReactNode; children: (close: () => void) => ReactNode; align?: "left" | "right"; width?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // the window the trigger is in: a panel in a window of its own opens its menus there
  const doc = () => ref.current?.ownerDocument ?? document;
  const win = () => doc().defaultView ?? window;
  /** close, and give focus back to the trigger unless something else (a dialog, a field) has taken it */
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      const a = doc().activeElement;
      if (!a || a === doc().body || menuRef.current?.contains(a)) ref.current?.querySelector<HTMLElement>("button, [tabindex]")?.focus();
    });
  };
  const [pos, setPos] = useState<{ top: number; left: number; width: number; up: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const W = win();
    // wide menus shrink to fit a narrow window
    const w = Math.min(width ?? 240, W.innerWidth - 16);
    const left = align === "right" ? Math.max(8, r.right - w) : Math.max(8, Math.min(W.innerWidth - w - 8, r.left));
    // a trigger low on the screen (the dock, the message box) opens its menu upward when there is more room above
    const below = W.innerHeight - r.bottom;
    const up = below < 280 && r.top > below;
    setPos({ top: up ? r.top - 6 : r.bottom + 6, left, width: w, up });
  }, [open, align, width]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const W = win();
    W.addEventListener("mousedown", onDown);
    W.addEventListener("keydown", onKey);
    return () => {
      W.removeEventListener("mousedown", onDown);
      W.removeEventListener("keydown", onKey);
    };
  }, [open]);
  // into the menu as it opens, so arrow keys and Tab start inside it
  useEffect(() => {
    if (open && pos) menuItems(menuRef.current)[0]?.focus({ preventScroll: true });
  }, [open, !!pos]);
  return (
    <div ref={ref} className={className} style={{ display: "inline-flex" }}>
      {trigger(open, () => setOpen((o) => !o))}
      {createPortal(
        <AnimatePresence>
          {open && pos && (
            <motion.div
              ref={menuRef}
              className="menu"
              role="menu"
              style={{
                position: "fixed",
                ...(pos.up ? { bottom: win().innerHeight - pos.top, maxHeight: Math.round(pos.top) - 10 } : { top: pos.top, maxHeight: `calc(100dvh - ${Math.round(pos.top) + 10}px)` }),
                left: pos.left,
                width: pos.width,
                overflowY: "auto",
                transformOrigin: `${pos.up ? "bottom" : "top"} ${align === "right" ? "right" : "left"}`,
              }}
              initial={{ opacity: 0, y: pos.up ? 6 : -6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: pos.up ? 4 : -4 }}
              transition={{ duration: 0.14 }}
              onKeyDown={menuKey}
            >
              {children(close)}
            </motion.div>
          )}
        </AnimatePresence>,
        doc().body,
      )}
    </div>
  );
}

export function MenuItem({ icon, children, hint, onClick, disabled, danger }: { icon?: ReactNode; children: ReactNode; hint?: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button className="menu-item" role="menuitem" onClick={onClick} disabled={disabled} style={danger ? { color: "var(--fail-ink)" } : undefined}>
      <span style={{ width: 16, display: "inline-grid", color: "var(--text-3)" }}>{icon}</span>
      <span>{children}</span>
      {hint && <span className="hint">{hint}</span>}
    </button>
  );
}

/**
 * A number that counts up (or down) to its value when it changes, over about half a second, slowing as it lands: a
 * check count, a result. Shown at once with reduced motion, and the first time it appears.
 */
export function CountUp({ value, format = (n) => String(Math.round(n)), ms = 520 }: { value: number; format?: (n: number) => string; ms?: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  const raf = useRef(0);
  useEffect(() => {
    cancelAnimationFrame(raf.current);
    const start = from.current;
    if (start === value || !Number.isFinite(start) || !Number.isFinite(value) || reduceMotionNow()) {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      const v = start + (value - start) * (1 - Math.pow(1 - k, 3));
      from.current = v;
      setShown(v);
      if (k < 1) raf.current = requestAnimationFrame(step);
      else from.current = value;
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [value, ms]);
  return <span className="count-up">{format(shown)}</span>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>;
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const mod = isMac ? "⌘" : "Ctrl";

export function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 8) return `${d} d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Re-render every interval (for relative times). */
export function useTick(ms = 30000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export function Splitter({ dir, onDrag, style, onEnd }: { dir: "v" | "h"; onDrag: (delta: number) => void; style?: React.CSSProperties; onEnd?: () => void }) {
  const [drag, setDrag] = useState(false);
  // the handlers change as the size they move changes: a drag calls the current ones
  const handlers = useRef({ onDrag, onEnd });
  handlers.current = { onDrag, onEnd };
  return (
    <div
      className={`splitter ${dir} ${drag ? "dragging" : ""}`}
      style={style}
      role="separator"
      aria-orientation={dir === "v" ? "vertical" : "horizontal"}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        setDrag(true);
        let last = dir === "v" ? e.clientX : e.clientY;
        const move = (ev: PointerEvent) => {
          const cur = dir === "v" ? ev.clientX : ev.clientY;
          handlers.current.onDrag(cur - last);
          last = cur;
        };
        const up = () => {
          setDrag(false);
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", up);
          handlers.current.onEnd?.();
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
      }}
    />
  );
}

export function usePersistentNumber(key: string, initial: number, min: number, max: number) {
  const [v, setV] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : initial;
    } catch {
      return initial;
    }
  });
  // persist reads the latest value: a drag's end handler was made when the drag began
  const latest = useRef(v);
  latest.current = v;
  const set = (n: number) => setV((latest.current = Math.min(max, Math.max(min, n))));
  const persist = () => {
    try {
      localStorage.setItem(key, String(Math.round(latest.current)));
    } catch {
      /* ignore */
    }
  };
  return [v, set, persist] as const;
}
