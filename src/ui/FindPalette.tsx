// The find palette (Ctrl+K, /, or the search button in the top bar): one
// box to reach anything in Kerf by name, or by the words people use for it.
// With nothing typed it lists everything, grouped, so it doubles as a map of
// what Kerf can do. Features the design doesn't have yet draft a request for
// Claude to add them, and anything that isn't a feature is asked of Claude
// directly (or, outside a project, starts a new design from it).

import { motion } from "framer-motion";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useUi, showPhonePane } from "../app/ui";
import { useProject } from "../app/project";
import { prepareFindables, rank, readsLikeAsk } from "../app/find";
import { chatKey, startDesign } from "../app/startDesign";
import { quickCommandOf } from "../app/quickRun";
import { sendMessage } from "../ai/chat";
import { useSettings } from "../app/settings";
import { DOCK_TABS } from "./Dock";
import { findItems, GROUP_ORDER, type FindItem } from "./findItems";
import { askClaude } from "./chatDraft";
import { Icon } from "./icons";
import { Kbd, mod } from "./common";
import "../styles/find.css";

const ASK_ID = "ask:typed";
/**
 * Rows drawn for each keystroke: a list's height and more. The rest are drawn only once someone scrolls the list or
 * walks it with the arrow keys, so a keystroke is one small render and one frame (drawing every row, even just after
 * the keystroke, cost each key a second render and a frame of laying out rows nobody could see).
 */
const FIRST_ROWS = 14;
/** about a row's height (px), for the room the rows not drawn yet keep in the list */
const ROW_PX = 40;
const OPENING = { opacity: 0, y: -8, scale: 0.98 };
const OPEN = { opacity: 1, y: 0, scale: 1 };
const QUICK = { duration: 0.14 };

export function FindPalette() {
  const open = useUi((s) => s.findOpen);
  const onWorkspace = useUi((s) => s.screen.name === "workspace");
  const hasProject = useProject((s) => !!s.current);
  const inWorkspace = onWorkspace && hasProject;
  // DOCK_TABS never changes, so these hooks run in the same order every time (as in Dock)
  const shown = DOCK_TABS.map((t) => t.useShown?.() ?? true);
  // what had the focus before the palette opened, to give it back on closing (taken as it opens: by the time an
  // effect runs, the palette's own box has the focus)
  const back = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open !== wasOpen.current) {
    if (open) back.current = document.activeElement;
    wasOpen.current = open;
  }

  // the list is built as the palette opens, from what the design has then
  const items = useMemo(() => (open ? findItems({ inWorkspace, dockShown: Object.fromEntries(DOCK_TABS.map((t, i) => [t.id, shown[i]])) }) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, inWorkspace]);

  // every item's words worked out while the palette waits for the first key, so no keystroke pays for it
  useEffect(() => {
    if (!items.length) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => prepareFindables(items), { timeout: 300 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(() => prepareFindables(items), 50);
    return () => clearTimeout(t);
  }, [items]);

  const close = useCallback((restore = true) => {
    useUi.setState({ findOpen: false });
    if (restore) requestAnimationFrame(() => (back.current as HTMLElement | null)?.focus?.());
  }, []);

  if (!open) return null;
  // the frame and its opening motion stay as they are while typing: only FindBody draws again for a keystroke
  return createPortal(
    <div className="find-layer" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <motion.div className="find" role="dialog" aria-modal="true" aria-label="Find anything" initial={OPENING} animate={OPEN} transition={QUICK}>
        <FindBody items={items} inWorkspace={inWorkspace} close={close} />
      </motion.div>
    </div>,
    document.body,
  );
}

/** What is typed and what it finds: made new each time the palette opens. */
function FindBody({ items, inWorkspace, close }: { items: FindItem[]; inWorkspace: boolean; close: (restore?: boolean) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // every row drawn, for this query: once the list is scrolled or walked with the keys
  const [allFor, setAllFor] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => input.current?.focus());
  }, []);

  const q = query.trim();
  const rows = useMemo(() => {
    if (!q) {
      const order = (g: string) => GROUP_ORDER.indexOf(g as never);
      return items
        .map((it, i) => ({ it, i }))
        .filter((x) => !x.it.searchOnly)
        .sort((a, b) => order(a.it.group) - order(b.it.group) || a.i - b.i)
        .map((x) => x.it);
    }
    const found = rank(q, items, 40);
    const askRow: FindItem = {
      id: ASK_ID,
      group: "Project",
      title: inWorkspace ? `Ask Claude: “${q}”` : `Start a design: “${q}”`,
      detail: inWorkspace ? "Send it to Claude in the chat" : "A new design, with this as the brief for Claude",
      icon: <Icon.Sparkle size={14} />,
      pane: "chat",
      run: () => {
        if (!inWorkspace) return void startDesign(q);
        // a plain command ("fillet 2") is done at once; without a key the words wait in the message box
        if (chatKey() || (useSettings.getState().quickCommands && quickCommandOf(q))) void sendMessage(q);
        else askClaude(q);
      },
    };
    const at = readsLikeAsk(q, found[0]) ? 0 : Math.min(3, found.length);
    return [...found.slice(0, at), askRow, ...found.slice(at)];
  }, [q, items, inWorkspace]);
  const all = allFor === q || rows.length <= FIRST_ROWS;
  const drawn = all ? rows : rows.slice(0, FIRST_ROWS);
  const drawAll = () => {
    if (!all) setAllFor(q);
  };

  // typing starts the list at its top: only moved there when it was scrolled, as asking where rows are makes the
  // keystroke lay the new rows out there and then; moving with the keys or the pointer keeps the active row in view
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    if (scrolled.current && list.current) list.current.scrollTop = 0;
  }, [rows]);
  const moved = useRef(false);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (it: FindItem | undefined) => {
    if (!it) return;
    close(false);
    if (it.pane) showPhonePane(it.pane);
    it.run();
  };
  // the rows' own handlers stay the same from one keystroke to the next, so a row whose item stays is not drawn again
  const latest = useRef({ rows, run });
  useLayoutEffect(() => {
    latest.current = { rows, run };
  });
  const pick = useCallback((i: number) => latest.current.run(latest.current.rows[i]), []);
  const hover = useCallback((i: number) => setActive(i), []);

  let lastGroup = "";
  return (
    <>
      <div className="find-box">
        <Icon.Search size={16} />
        <input
          ref={input}
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={inWorkspace ? "Find a tool, view, analysis or export, or ask Claude…" : "Find a template or setting, or describe a new design…"}
          aria-label="Find anything"
          aria-controls="find-list"
          aria-activedescendant={rows[active] ? `find-${rows[active].id}` : undefined}
          spellCheck={false}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const n = rows.length;
              if (n) {
                moved.current = true;
                drawAll();
                setActive((a) => (a + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
              }
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              run(rows[active]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        />
        <Kbd>Esc</Kbd>
      </div>
      <div
        className="find-list"
        id="find-list"
        role="listbox"
        ref={list}
        onScroll={(e) => {
          // (not for the list put back at its top for a new query)
          scrolled.current = e.currentTarget.scrollTop > 0;
          if (scrolled.current) drawAll();
        }}
      >
        {drawn.map((it, i) => {
          const head = !q && it.group !== lastGroup ? it.group : null;
          lastGroup = it.group;
          // keyed by place: a keystroke changes what the rows say rather than taking rows out and putting new ones in
          return <FindRow key={i} it={it} i={i} of={rows.length} active={i === active} head={head} where={!!q && it.id !== ASK_ID} onPick={pick} onHover={hover} />;
        })}
        {!all && <div className="find-more" style={{ height: (rows.length - drawn.length) * ROW_PX }} aria-hidden />}
        {!rows.length && <div className="find-none">Nothing to find yet.</div>}
      </div>
      <div className="find-foot">
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span>
          <Kbd>Enter</Kbd> {rows[active]?.tag === "ask" ? "draft it for Claude" : "go"}
        </span>
        <div className="grow" />
        <span>
          <Kbd>{mod}</Kbd>
          <Kbd>K</Kbd> or <Kbd>/</Kbd> opens this anywhere
        </span>
      </div>
    </>
  );
}

interface RowProps {
  it: FindItem;
  i: number;
  /** how many rows there are, drawn or not (for screen readers: "3 of 41") */
  of: number;
  active: boolean;
  /** the group's heading above it (the list with nothing typed) */
  head: string | null;
  /** its group named at its end (while searching) */
  where: boolean;
  onPick: (i: number) => void;
  onHover: (i: number) => void;
}

const FindRow = memo(function FindRow({ it, i, of, active, head, where, onPick, onHover }: RowProps): ReactNode {
  return (
    <div role="presentation">
      {head && <div className="find-group">{head}</div>}
      <div
        id={`find-${it.id}`}
        data-i={i}
        role="option"
        aria-selected={active}
        aria-posinset={i + 1}
        aria-setsize={of}
        className={`find-row ${active ? "active" : ""} ${it.id === ASK_ID ? "ask-row" : ""}`}
        onMouseMove={() => !active && onHover(i)}
        onClick={() => onPick(i)}
      >
        <span className="find-icon">{it.icon}</span>
        <span className="find-text">
          <span className="find-title">{it.title}</span>
          {it.detail && <span className="find-detail">{it.detail}</span>}
        </span>
        {it.tag === "ask" && <span className="find-tag ask">Claude adds it</span>}
        {it.tag === "on" && <span className="find-tag on">on</span>}
        {it.tag === "here" && <span className="find-tag here">in this design</span>}
        {where && <span className="find-where">{it.group}</span>}
        {it.keys && (
          <span className="find-keys">
            {it.keys.split(" ").map((k) => (
              <Kbd key={k}>{k === "Ctrl" ? mod : k}</Kbd>
            ))}
          </span>
        )}
      </div>
    </div>
  );
});

/** The top bar's way in, for anyone who doesn't know the shortcut. */
export function FindButton() {
  return (
    <button className="find-btn" onClick={() => useUi.setState({ findOpen: true })} aria-label="Find anything" data-tip={`Find a tool, view, analysis or export, or ask Claude (${mod}K)`}>
      <Icon.Search size={14} />
      <span className="find-btn-label">Find</span>
      <span className="find-btn-keys narrow-hide">
        <Kbd>{mod}</Kbd>
        <Kbd>K</Kbd>
      </span>
    </button>
  );
}
