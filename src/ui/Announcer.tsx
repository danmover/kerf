// What a screen reader hears without asking (app/announce.ts): how the checks came out when a build settles, what is
// selected, and the gist of Claude's reply when it finishes. Toasts have their own live region, so this does not say
// them again. It also starts the label filler for icon buttons (app/a11yLabels.ts), the F6 regions and landmarks
// (app/regions.ts), and keeps <html data-contrast> in step with the high contrast setting (app/contrast.ts).

import { useEffect } from "react";
import { useDesign } from "../core/engine";
import { useView } from "../app/view";
import { useChat } from "../ai/chat";
import { announce, checksWords, replyWords, selectionWords } from "../app/announce";
import { startLabelling } from "../app/a11yLabels";
import { startRegions } from "../app/regions";
import { useContrastSync } from "../app/contrast";

const WORKING = new Set(["evaluating", "building", "checking"]);

/** how long the selection holds still before it is said (stepping through parts says only where it stops) */
const SELECTION_MS = 350;

export function Announcer() {
  useContrastSync();
  useEffect(() => startLabelling(), []);
  useEffect(() => startRegions(), []);

  // a build settling: its errors, else how the checks came out
  useEffect(
    () =>
      useDesign.subscribe((s, prev) => {
        if (!WORKING.has(prev.stage) || WORKING.has(s.stage)) return;
        const errors = s.model?.diagnostics.filter((d) => d.severity === "error").length ?? 0;
        if (errors) return announce(`The design has ${errors} ${errors === 1 ? "error" : "errors"}`);
        const c = s.report?.counts;
        if (c) announce(checksWords(c.pass ?? 0, c.fail ?? 0, c.warn ?? 0));
      }),
    [],
  );

  // the selection, once it holds still
  useEffect(() => {
    let timer = 0;
    const unsub = useView.subscribe((s, prev) => {
      if (s.selected === prev.selected) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const parts = useDesign.getState().model?.parts ?? [];
        const labels = useView.getState().selected.map((id) => parts.find((p) => p.id === id)?.label ?? id);
        announce(selectionWords(labels));
      }, SELECTION_MS);
    });
    return () => {
      clearTimeout(timer);
      unsub();
    };
  }, []);

  // Claude finishing a reply
  useEffect(
    () =>
      useChat.subscribe((s, prev) => {
        if (!prev.busy || s.busy) return;
        const last = [...s.items].reverse().find((i) => i.kind === "assistant");
        if (last && last.kind === "assistant") announce(replyWords(last.text));
      }),
    [],
  );

  return null;
}
