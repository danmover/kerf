// The 3D view without a mouse. Tab reaches it like any other control (or F6, region by region); while it has focus,
// the arrow keys turn the model, Shift and the arrows slide it, + and - zoom, ] and [ select the next and previous
// part, Enter moves into the toolbar beside the selection, Shift+F10 (or the menu key) opens the menu for the
// selection where it is on screen, and the radial menu's key (Z) rings it there too, to work with the arrow keys and
// Enter. Holding a key keeps the view moving; every move glides, or jumps with reduced motion. Menus opened this way
// hand the focus back to the view when they close.

import { useDesign } from "../../core/engine";
import { useView, select } from "../../app/view";
import { viewport } from "../../app/viewportApi";
import { openContextMenu, useContextMenu } from "../ContextMenu";
import { openSelectionRadial, openViewportMenu, selectionMenuEntries, spaceMenuEntries } from "./contextMenus";
import { useRadial } from "../RadialMenu";
import { cyclePart, viewKeyAction } from "../../app/viewKeyMap";
import { commandOf } from "../../app/shortcuts";

/** The parts showing, in the order of the parts list. */
function showingParts(): string[] {
  const model = useDesign.getState().model;
  if (!model) return [];
  const hidden = new Set(useView.getState().hiddenIds);
  return model.parts.filter((p) => !p.hidden && !hidden.has(p.id)).map((p) => p.id);
}

/** Where the selection is on screen (its middle), or the middle of the view. */
function selectionSpot(canvas: HTMLElement, ids: string[]): { x: number; y: number } {
  const r = canvas.getBoundingClientRect();
  const b = ids.length ? viewport()?.screenBox(ids) : null;
  if (!b) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  const x = Math.min(Math.max((b.x0 + b.x1) / 2, 0), r.width);
  const y = Math.min(Math.max((b.y0 + b.y1) / 2, 0), r.height);
  return { x: r.left + x, y: r.top + y };
}

function openMenuFor(canvas: HTMLElement) {
  const ids = useView.getState().selected;
  const at = selectionSpot(canvas, ids);
  if (!ids.length) return openContextMenu(at, spaceMenuEntries());
  const hit = viewport()?.hitAt(at.x, at.y);
  if (hit && ids.includes(hit.id)) return openViewportMenu(hit, at.x, at.y);
  const entries = selectionMenuEntries(ids);
  if (entries.length) openContextMenu(at, entries);
}

/** Make the 3D view's canvas a control the keyboard reaches and drives. Returns the way to stop. */
export function attachViewKeys(canvas: HTMLCanvasElement): () => void {
  canvas.tabIndex = 0;
  // F6 to the 3D view lands here, not on a button over it (app/regions.ts)
  canvas.dataset.focusFirst = "";
  canvas.setAttribute("role", "application");
  canvas.setAttribute("aria-roledescription", "3D view");
  canvas.setAttribute("aria-label", "3D view. Arrow keys turn the model, Shift and arrows slide it, plus and minus zoom, right and left brackets pick the next and previous part, Enter goes to the selection's toolbar, Shift F10 opens its menu.");
  let menuFromKeys = false;
  let ringFromKeys = false;
  const onKey = (e: KeyboardEvent) => {
    if (e.target !== canvas) return;
    // the radial menu's key, when the view was reached by the keyboard (a click on the view leaves it to the pointer,
    // which rings it where the pointer is)
    if (commandOf(e) === "radial" && canvas.matches(":focus-visible") && !e.repeat && !useRadial.getState().open) {
      e.preventDefault();
      e.stopPropagation();
      const at = selectionSpot(canvas, useView.getState().selected);
      ringFromKeys = true;
      openSelectionRadial(viewport()?.hitAt(at.x, at.y) ?? null, at.x, at.y, "key", e.key);
      return;
    }
    const a = viewKeyAction(e);
    if (!a) return;
    const v = viewport();
    e.preventDefault();
    e.stopPropagation();
    switch (a.kind) {
      case "turn":
        return v?.turnBy(a.yaw, a.pitch);
      case "slide":
        return v?.slideBy(a.x, a.y);
      case "zoom":
        return v?.zoomStep(a.steps);
      case "cycle": {
        const id = cyclePart(showingParts(), useView.getState().selected, a.dir);
        if (id) select([id]);
        return;
      }
      case "toolbar": {
        const first = document.querySelector<HTMLElement>(".sel-bar button:not(:disabled)");
        first?.focus();
        return;
      }
      case "menu":
        menuFromKeys = true;
        return openMenuFor(canvas);
    }
  };
  // a menu opened from the keys hands focus back to the view when it closes, unless it moved on (a panel, a dialog)
  const back = () =>
    requestAnimationFrame(() => {
      const a = document.activeElement;
      // dropped to the page, or still on the menu as it fades out
      if (!a || a === document.body || a.closest(".ctx-menu, .radial")) canvas.focus({ preventScroll: true });
    });
  const unsubMenu = useContextMenu.subscribe((s, prev) => {
    if (prev.menu && !s.menu && menuFromKeys) {
      menuFromKeys = false;
      back();
    }
  });
  const unsubRing = useRadial.subscribe((s, prev) => {
    if (prev.open && !s.open && ringFromKeys) {
      ringFromKeys = false;
      back();
    }
  });
  canvas.addEventListener("keydown", onKey);
  return () => {
    canvas.removeEventListener("keydown", onKey);
    unsubMenu();
    unsubRing();
  };
}
