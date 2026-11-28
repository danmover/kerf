// High contrast: on, off, or following the system (its "more contrast" setting, or a Windows contrast theme). It lives
// on <html data-contrast="high">, so the CSS follows it (styles/contrast.css): stronger text and lines, solid panels,
// focus rings that always show.

import { useLayoutEffect, useSyncExternalStore } from "react";
import { useSettings, type ContrastPref } from "./settings";
import "../styles/contrast.css";

const QUERY = "(prefers-contrast: more), (forced-colors: active)";

export function resolveContrast(pref: ContrastPref, systemMore: boolean): boolean {
  return pref === "on" || (pref === "auto" && systemMore);
}

const systemMore = () => typeof matchMedia !== "undefined" && matchMedia(QUERY).matches;

function subscribe(cb: () => void) {
  if (typeof matchMedia === "undefined") return () => {};
  const mq = matchMedia(QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}

/** Keep <html data-contrast> in step with the setting and the system. Mounted once, in App. */
export function useContrastSync(): boolean {
  const pref = useSettings((s) => s.contrast);
  const sys = useSyncExternalStore(subscribe, systemMore, () => false);
  const high = resolveContrast(pref, sys);
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (high) root.dataset.contrast = "high";
    else delete root.dataset.contrast;
  }, [high]);
  return high;
}
