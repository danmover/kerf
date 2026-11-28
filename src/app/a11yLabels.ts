// Icon buttons say what they do to a screen reader. A button (or tab, menu item, link) with no words of its own and no
// label takes its tooltip (data-tip, or title) as its label, and keeps it in step when the tooltip changes (Play
// becoming Pause). It watches the page, since panels and menus come and go; it touches only elements that are added
// or whose tooltip changes, so a busy page costs it little.

const CONTROLS = 'button, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="switch"], a[href]';

/** Whether an element needs a label: no words in it, no label of its own (or only one this file gave it). */
export function needsLabel(el: { textContent: string | null; hasAttribute(n: string): boolean; getAttribute(n: string): string | null }): boolean {
  if ((el.textContent ?? "").trim()) return false;
  if (el.hasAttribute("aria-labelledby")) return false;
  return !el.hasAttribute("aria-label") || el.getAttribute("data-auto-label") === "1";
}

/** The label a control without words takes: its tooltip, or nothing. */
export function labelFrom(el: { getAttribute(n: string): string | null }): string | null {
  const tip = el.getAttribute("data-tip") ?? el.getAttribute("title");
  // a tooltip's key hint ("Pause · Space") is read as words too: keep it, it helps
  return tip && tip.trim() ? tip.trim() : null;
}

function label(el: Element) {
  if (!(el instanceof HTMLElement) || !el.matches(CONTROLS) || !needsLabel(el)) return;
  const tip = labelFrom(el);
  if (!tip) return;
  if (el.getAttribute("aria-label") !== tip) el.setAttribute("aria-label", tip);
  el.setAttribute("data-auto-label", "1");
}

/** Label what is on the page now and whatever comes later. Returns the way to stop. */
export function startLabelling(doc: Document = document): () => void {
  const sweep = (n: Element) => {
    label(n);
    if (n.firstElementChild) n.querySelectorAll(CONTROLS).forEach(label);
  };
  sweep(doc.body);
  const mo = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "attributes") label(m.target as Element);
      else for (const n of m.addedNodes) if (n.nodeType === 1) sweep(n as Element);
    }
  });
  mo.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-tip", "title"] });
  return () => mo.disconnect();
}
