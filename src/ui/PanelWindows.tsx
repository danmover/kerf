// Panels in windows of their own, for a second monitor. Each is a window this
// one opens and draws into (React draws the panel there, sharing everything
// with the workspace), with the app's styles and theme kept in step. Keys
// that aren't typing go on to the workspace, so undo or a view key still work
// from it. Closing the window docks the panel back where it usually is.

import { createContext, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { dockHome, homeOf, layoutNow, movePanel, onFocusWindow, placeOf, usePanels } from "../app/panels";
import { panelDef, useShownPanels, type PanelDef } from "./panelDefs";
import { PanelCount, PanelFrame } from "./FloatPanels";
import { AREA_NAMES } from "./panelDrag";
import { toast } from "../app/ui";
import { Icon } from "./icons";

/** The document a panel is drawn in: menus and pop-ups open in it, not in the workspace's window. */
export const PanelDocument = createContext<Document | null>(null);
export const usePanelDocument = () => useContext(PanelDocument) ?? document;

const open = new Map<string, Window>();

onFocusWindow((id) => open.get(id)?.focus());

// a reload or a closed workspace takes its panel windows with it
if (typeof window !== "undefined") window.addEventListener("pagehide", () => open.forEach((w) => w.close()));

export function PanelWindows() {
  const layout = usePanels((s) => s.layouts[s.task]);
  const shown = useShownPanels();
  const ids = Object.keys(layout.moved).filter((id) => layout.moved[id] === "window" && shown[id] !== false && panelDef(id));
  return (
    <>
      {ids.map((id) => (
        <PanelWindow key={id} id={id} />
      ))}
    </>
  );
}

const isTyping = (t: EventTarget | null) => t instanceof Element && !!t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .cm-content");

/** Makes an empty window a home for a panel: the app's styles (kept in step), its theme and a root to draw in. */
function prepare(w: Window, title: string): { root: HTMLElement; stop: () => void } {
  const d = w.document;
  const html = d.documentElement;
  const syncRoot = () => {
    // (a window of its own has no Mica or vibrancy behind it: it stays solid)
    for (const a of Array.from(document.documentElement.attributes)) if (a.name !== "data-material") html.setAttribute(a.name, a.value);
    d.body.className = document.body.className;
  };
  for (const n of Array.from(d.head.childNodes)) n.remove();
  const meta = d.createElement("meta");
  meta.setAttribute("charset", "utf-8");
  d.head.appendChild(meta);
  d.title = `${title} · Kerf`;
  // the app's stylesheets: copied now, and as more load (a lazily loaded part brings its own) or change (while developing)
  const copies = new Map<Node, Node>();
  const isStyle = (n: Node): n is HTMLStyleElement | HTMLLinkElement => n.nodeName === "STYLE" || (n.nodeName === "LINK" && (n as HTMLLinkElement).rel === "stylesheet");
  const copy = (n: Node) => {
    if (!isStyle(n) || copies.has(n)) return;
    const c = n.nodeName === "LINK" ? Object.assign(d.createElement("link"), { rel: "stylesheet", href: (n as HTMLLinkElement).href }) : Object.assign(d.createElement("style"), { textContent: n.textContent });
    copies.set(n, c);
    d.head.appendChild(c);
  };
  document.head.querySelectorAll("style, link[rel=stylesheet]").forEach(copy);
  const heads = new MutationObserver((list) => {
    for (const m of list) {
      m.addedNodes.forEach(copy);
      m.removedNodes.forEach((n) => {
        (copies.get(n) as ChildNode | undefined)?.remove();
        copies.delete(n);
      });
      const style = m.target.nodeName === "STYLE" ? m.target : m.target.parentNode;
      if (style && copies.has(style)) (copies.get(style) as HTMLStyleElement).textContent = style.textContent;
    }
  });
  heads.observe(document.head, { childList: true, subtree: true, characterData: true });
  // the theme and anything else set on the page's root follow the workspace
  syncRoot();
  const roots = new MutationObserver(syncRoot);
  roots.observe(document.documentElement, { attributes: true });
  roots.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  d.body.replaceChildren();
  const root = d.createElement("div");
  root.className = "panel-window";
  d.body.appendChild(root);
  // keys that aren't typing run the workspace's shortcuts
  const onKey = (e: KeyboardEvent) => {
    if (isTyping(e.target) && !(e.ctrlKey || e.metaKey)) return;
    const k = new KeyboardEvent("keydown", { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, repeat: e.repeat, bubbles: true, cancelable: true });
    window.dispatchEvent(k);
    if (k.defaultPrevented) e.preventDefault();
  };
  w.addEventListener("keydown", onKey);
  return {
    root,
    stop: () => {
      heads.disconnect();
      roots.disconnect();
      w.removeEventListener("keydown", onKey);
    },
  };
}

/**
 * A window whose panel let go of it closes a moment later, unless the panel is drawn again straight away (React runs
 * effects twice while developing): then it keeps its window instead of opening another, which the browser would
 * block, since a window may only be opened straight after a click.
 */
const closing = new Map<string, ReturnType<typeof setTimeout>>();

function PanelWindow({ id }: { id: string }) {
  const def = panelDef(id)!;
  const [doc, setDoc] = useState<{ root: HTMLElement; w: Window } | null>(null);
  useEffect(() => {
    const later = closing.get(id);
    if (later) {
      clearTimeout(later);
      closing.delete(id);
    }
    let w = open.get(id);
    if (!w || w.closed) {
      const spot = layoutNow().spots[id];
      const width = Math.round(spot?.w ?? 520);
      const height = Math.round(spot?.h ?? 680);
      w = window.open("", `kerf-panel-${id}`, `popup,width=${width},height=${height}`) ?? undefined;
      if (!w) {
        toast({ kind: "warn", title: "The window didn't open", detail: "Something blocked it, so the panel floats over the view instead." }, 5000);
        movePanel(id, "float");
        return;
      }
    }
    const win = w;
    const { root, stop } = prepare(win, def.label);
    open.set(id, win);
    setDoc({ root, w: win });
    // closed by the person: the panel docks back where it usually is
    const gone = () => {
      if (open.get(id) === win) open.delete(id);
      if (placeOf(layoutNow(), id) === "window") dockHome(id);
    };
    win.addEventListener("pagehide", gone);
    return () => {
      win.removeEventListener("pagehide", gone);
      stop();
      setDoc(null);
      closing.set(
        id,
        setTimeout(() => {
          closing.delete(id);
          if (open.get(id) === win) open.delete(id);
          if (!win.closed) win.close();
        }, 0),
      );
    };
  }, [id, def.label]);
  if (!doc) return null;
  return createPortal(
    <PanelDocument.Provider value={doc.root.ownerDocument}>
      <WindowPanel def={def} />
    </PanelDocument.Provider>,
    doc.root,
  );
}

function WindowPanel({ def }: { def: PanelDef }) {
  const home = homeOf(def.id)!;
  return (
    <div className="pw">
      <header className="pw-head">
        <span className="fp-icon">{def.icon}</span>
        <span className="fp-title">{def.label}</span>
        <PanelCount def={def} />
        <span className="grow" />
        <button className="btn ghost sm" onClick={() => dockHome(def.id)} data-tip={`Back to the ${AREA_NAMES[home]} in the Kerf window`}>
          <Icon.DockIn size={13} /> Back in Kerf
        </button>
      </header>
      <div className="pw-body">
        <PanelFrame def={def} />
      </div>
    </div>
  );
}
