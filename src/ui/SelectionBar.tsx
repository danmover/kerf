// A small toolbar beside the selection in the 3D view, with only what applies to it (selectionBarItems in
// ui/viewport/contextMenus.tsx): ask Claude, zoom to it, show only, hide, move, mirror or copy, pattern, material,
// lock, and the rest of the menu. It sits over the selection (below it when there is no room, app/selectionBar.ts),
// steps aside while the selection moves on screen (the view turning, zooming, exploding or playing) and comes back
// where the selection is now. Settings → Mouse and keys turns it off. From the keyboard (Enter in the focused 3D view)
// the arrow keys, Home and End move along it, and Esc goes back to the view.

import { AnimatePresence, motion } from "framer-motion";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useView } from "../app/view";
import { useSettings } from "../app/settings";
import { useDesign } from "../core/engine";
import { viewport } from "../app/viewportApi";
import { barSpot, boxAround, boxMoved, boxOnScreen, type BarSpot, type ScreenBox } from "../app/selectionBar";
import { reduceMotionNow } from "../app/motion";
import { useBuildFilm } from "../app/buildFilm";
import { useModelTool } from "./ModelTools";
import { useMeasure } from "./viewport/MeasureTool";
import { useMarkup } from "./Markup";
import { useContextMenu } from "./ContextMenu";
import { useRadial } from "./RadialMenu";
import { selectionBarItems } from "./viewport/contextMenus";
import { useHandles } from "./viewport/HandlesLayer";
import "../styles/selectionBar.css";

/** The toolbar's keys: the arrows along it, Home and End to its ends, Esc back to the 3D view. */
function barKeys(e: React.KeyboardEvent<HTMLDivElement>) {
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const go = (i: number) => buttons[(i + buttons.length) % buttons.length]?.focus();
  if (e.key === "ArrowRight" || e.key === "ArrowDown") go(at + 1);
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") go(at - 1);
  else if (e.key === "Home") go(0);
  else if (e.key === "End") go(buttons.length - 1);
  else if (e.key === "Escape") viewport()?.canvas().focus({ preventScroll: true });
  else return;
  e.preventDefault();
  e.stopPropagation();
}

/** how long the selection holds still on screen before the bar comes back, ms */
const SETTLE_MS = 160;

export function SelectionBar() {
  const selected = useView((s) => s.selected);
  const on = useSettings((s) => s.selectionBar);
  const tool = useModelTool((s) => s.tool);
  const measuring = useMeasure((s) => s.on);
  const marking = useMarkup((s) => s.on);
  const menu = useContextMenu((s) => !!s.menu);
  const radial = useRadial((s) => !!s.open);
  const film = useBuildFilm((s) => !!s.film);
  // the items follow the parts (a lock, a rename) and what is hidden
  const model = useDesign((s) => s.model);
  const hidden = useView((s) => s.hiddenIds);
  // (a handle being dragged: the bar steps aside until it is let go)
  const handleDrag = useHandles((s) => s.dragging);
  const wanted = on && selected.length > 0 && !tool && !measuring && !marking && !film && !handleDrag && !!model;
  const items = wanted ? selectionBarItems(selected) : [];

  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<ScreenBox | null>(null);
  const [moving, setMoving] = useState(false);
  const [spot, setSpot] = useState<BarSpot | null>(null);
  // whether the bar showed last time: a bar coming back appears where it goes instead of sliding there
  const wasVisible = useRef(false);

  // follow the selection on screen: hide while it moves, come back once it holds still
  useEffect(() => {
    if (!wanted) {
      setBox(null);
      return;
    }
    const api = viewport();
    if (!api) return;
    let last = boxAround(api.screenBox(selected), api.handlesBox());
    setBox(last);
    // (the selection's handles come up with the next frame drawn: a bar that was not showing waits for it, to go above
    // them rather than first over them, and is shown anyway if no frame comes; one showing moves there)
    const was = wasVisible.current;
    setMoving(!was);
    let fresh = true;
    let settle: number | undefined = was ? undefined : window.setTimeout(() => setMoving(false), SETTLE_MS);
    const off = api.onRendered(() => {
      const b = boxAround(api.screenBox(selected), api.handlesBox());
      if (fresh) {
        fresh = false;
        clearTimeout(settle);
        if (boxMoved(b, last)) setBox((last = b));
        setMoving(false);
        return;
      }
      if (!boxMoved(b, last)) return;
      last = b;
      setMoving(true);
      clearTimeout(settle);
      settle = window.setTimeout(() => {
        setBox(last);
        setMoving(false);
      }, SETTLE_MS);
    });
    return () => {
      off();
      clearTimeout(settle);
    };
    // a new selection array means a new selection; the parts and what is hidden change its box too
  }, [wanted, selected, model, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // place it once its size is known
  useLayoutEffect(() => {
    const el = ref.current;
    const host = el?.offsetParent as HTMLElement | null;
    if (!el || !host || !box) return setSpot(null);
    const view = { w: host.clientWidth, h: host.clientHeight };
    if (!boxOnScreen(box, view)) return setSpot(null);
    const bar = host.querySelector(".kb") as HTMLElement | null;
    const top = bar ? bar.offsetTop + bar.offsetHeight + 4 : 56;
    // what else floats on the view stays readable: the selection's card, legends, bars, the 3D and drawings switch,
    // the view cube
    const at = host.getBoundingClientRect();
    const avoid = [...document.querySelectorAll(".vp-float, .dwg-switch, .vp-hud")]
      .filter((e) => e !== el && !e.contains(el) && (e as HTMLElement).offsetParent !== null)
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { x0: r.left - at.left, y0: r.top - at.top, x1: r.right - at.left, y1: r.bottom - at.top };
      })
      .filter((a) => a.x1 > 0 && a.y1 > 0 && a.x0 < view.w && a.y0 < view.h);
    setSpot(barSpot(box, { w: el.offsetWidth, h: el.offsetHeight }, view, { top, bottom: 64 }, 12, 8, avoid));
  }, [box, items.length]);

  const visible = wanted && !moving && !menu && !radial && !!spot;
  const glide = wasVisible.current && visible && !reduceMotionNow();
  useEffect(() => {
    wasVisible.current = visible;
  });

  return (
    <AnimatePresence>
      {wanted && items.length > 0 && (
        <motion.div
          ref={ref}
          className="vp-float sel-bar"
          role="toolbar"
          aria-label={selected.length > 1 ? `The ${selected.length} selected parts` : "The selected part"}
          initial={false}
          animate={{ x: spot?.x ?? 0, y: spot?.y ?? 0, opacity: visible ? 1 : 0, scale: visible ? 1 : 0.96 }}
          exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.1 } }}
          transition={{
            x: glide ? { type: "spring", stiffness: 520, damping: 40 } : { duration: 0 },
            y: glide ? { type: "spring", stiffness: 520, damping: 40 } : { duration: 0 },
            opacity: { duration: visible ? 0.14 : 0.06 },
            scale: { type: "spring", stiffness: 600, damping: 34 },
          }}
          style={{ pointerEvents: visible ? "auto" : "none", transformOrigin: spot?.side === "below" ? "50% 0%" : "50% 100%" }}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={barKeys}
        >
          {items.map((it, i) =>
            it === "sep" ? (
              <span key={`sep${i}`} className="sel-sep" aria-hidden />
            ) : (
              <Fragment key={it.id}>
                <button
                  type="button"
                  className={`btn sm ghost icon sel-btn ${it.on ? "on" : ""} ${it.danger ? "danger" : ""}`}
                  aria-label={it.label}
                  aria-pressed={it.on === undefined ? undefined : it.on}
                  data-tip={it.label}
                  onClick={(e) => {
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    it.run({ x: r.left, y: r.bottom + 6 });
                  }}
                >
                  {it.icon}
                </button>
              </Fragment>
            ),
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
