// The SpaceMouse wired to Kerf (app/spaceMouse.ts reads the device): its cap flies the 3D view, its left button rings
// the radial menu at the middle of the view (on the selection, when there is one) and its right button fits the
// model in view. Settings → Mouse and keys shows which cap is connected and connects one the first time.

import { create } from "zustand";
import { connectSpaceMouse, watchSpaceMouse, type CapHandlers } from "../../app/spaceMouse";
import { viewport } from "../../app/viewportApi";
import { requestCamera, useView } from "../../app/view";
import { useSettings } from "../../app/settings";
import { openSelectionRadial } from "./contextMenus";

export const useSpaceMouse = create<{ name: string | null }>(() => ({ name: null }));

/** The radial menu where the selection is on screen, or in the middle of the view. */
function ringAtView() {
  const api = viewport();
  if (!api) return;
  const r = api.canvas().getBoundingClientRect();
  const ids = useView.getState().selected;
  const b = ids.length ? api.screenBox(ids) : null;
  const x = r.left + (b ? Math.min(Math.max((b.x0 + b.x1) / 2, 0), r.width) : r.width / 2);
  const y = r.top + (b ? Math.min(Math.max((b.y0 + b.y1) / 2, 0), r.height) : r.height / 2);
  openSelectionRadial(api.hitAt(x, y), x, y, "key");
}

const handlers: CapHandlers = {
  drive: (d) => viewport()?.drive(d),
  button: (i) => {
    if (i === 0) ringAtView();
    else if (i === 1) requestCamera("fit");
  },
  changed: (name) => useSpaceMouse.setState({ name }),
  prefs: () => useSettings.getState().spaceMouse,
};

/** Find a cap connected before and watch for one being plugged in. Returns the way to stop. */
export const startSpaceMouse = () => watchSpaceMouse(handlers);

/** Connect a cap (from a click in Settings). Returns its name, or null when none was picked. */
export const pickSpaceMouse = () => connectSpaceMouse(handlers);
