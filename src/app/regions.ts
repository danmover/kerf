// F6 moves between the window's main parts (the top bar, the panel rail, the left panel, the 3D view, the chat and
// the panels beside it, the dock), as it does in browsers and other desktop programs; Shift+F6 goes back. Each part is
// also named as a landmark, so a screen reader can list them and jump straight to one.

export interface Region {
  sel: string;
  role: string;
  label: string;
}

export const REGIONS: Region[] = [
  { sel: ".topbar", role: "banner", label: "Top bar" },
  { sel: ".lp-rail", role: "navigation", label: "Panel rail" },
  { sel: ".panel-left", role: "complementary", label: "Model panel" },
  { sel: ".viewport", role: "main", label: "3D view" },
  { sel: ".panel-right", role: "complementary", label: "Chat and panels" },
  { sel: ".dock", role: "complementary", label: "Dock" },
];

/** The region after `at` (or before, with -1) among `count`, round and round; the first (or last) when focus is in none. */
export function nextRegion(count: number, at: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (at < 0) return dir > 0 ? 0 : count - 1;
  return (at + dir + count) % count;
}

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function shown(el: Element): el is HTMLElement {
  return el instanceof HTMLElement && el.offsetParent !== null && el.getClientRects().length > 0;
}

/** The regions on screen now, in order (a panel moved to its own window, or a layout without one, is left out). */
export function presentRegions(doc: Document = document): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const r of REGIONS) for (const el of doc.querySelectorAll(r.sel)) if (shown(el) && !out.some((o) => o.contains(el) || el.contains(o))) out.push(el);
  return out;
}

/** Move focus to the next region (or the one before): to what it had focused last, else what it starts on, else its first control, else itself. */
export function cycleRegion(dir: 1 | -1, doc: Document = document): HTMLElement | null {
  const regions = presentRegions(doc);
  const active = doc.activeElement;
  const at = regions.findIndex((r) => active && r.contains(active));
  const i = nextRegion(regions.length, at, dir);
  const region = regions[i];
  if (!region) return null;
  const remembered = lastFocus.get(region);
  // a region may name what it starts on (the 3D view: its canvas, not the first button over it)
  const first = region.querySelector<HTMLElement>("[data-focus-first]");
  const target = (remembered?.isConnected && region.contains(remembered) && shown(remembered) ? remembered : null) ?? (first && shown(first) ? first : null) ?? [...region.querySelectorAll(FOCUSABLE)].find(shown) ?? region;
  if (target === region && !region.hasAttribute("tabindex")) region.tabIndex = -1;
  (target as HTMLElement).focus({ preventScroll: true });
  return target as HTMLElement;
}

const lastFocus = new WeakMap<HTMLElement, HTMLElement>();

/** Name the regions as landmarks where they are not named yet, and remember what each had focused (for F6 coming back). */
export function startRegions(doc: Document = document): () => void {
  const mark = () => {
    for (const r of REGIONS)
      for (const el of doc.querySelectorAll(r.sel)) {
        if (!el.hasAttribute("role")) el.setAttribute("role", r.role);
        if (!el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby")) el.setAttribute("aria-label", r.label);
      }
  };
  mark();
  // regions come and go with layouts and screens, rarely: look again a moment after the page settles, not on every change
  let later = 0;
  const mo = new MutationObserver(() => {
    if (!later)
      later = window.setTimeout(() => {
        later = 0;
        mark();
      }, 300);
  });
  mo.observe(doc.body, { childList: true, subtree: true });
  const onFocus = (e: FocusEvent) => {
    const t = e.target as HTMLElement | null;
    if (!t || !(t instanceof HTMLElement)) return;
    for (const r of presentRegions(doc)) if (r.contains(t)) lastFocus.set(r, t);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "F6" || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    cycleRegion(e.shiftKey ? -1 : 1, doc);
  };
  doc.addEventListener("focusin", onFocus);
  doc.addEventListener("keydown", onKey);
  return () => {
    mo.disconnect();
    clearTimeout(later);
    doc.removeEventListener("focusin", onFocus);
    doc.removeEventListener("keydown", onKey);
  };
}
