// A fix Kerf has tried before offering it. Under a focused finding that has a change to try (core/fixTrials.ts), the
// change is made to a copy of the design and the copy checked in the background, the way the design itself is; the
// fix is offered with what it did, and Apply makes the change (one undo takes it back). When nothing tried works, the
// line says what each attempt did instead, so neither the user nor Claude tries it again.

import { useEffect, useReducer, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { trialReport, useDesign } from "../core/engine";
import { tryFixes, whyNot, type FixTried } from "../core/fixTrials";
import type { CheckItem } from "../core/checks";
import { commitSource, realSource } from "../app/project";
import { useView } from "../app/view";
import { Icon } from "./icons";

/** What was tried, by report revision and finding: kept while the design stays as it is. */
const done = new Map<string, FixTried[]>();
const keyOf = (rev: number, id: string) => `${rev}|${id}`;

/** What was tried for a finding in the report on show, if it has been: for "Ask Claude to fix". */
export function triedFor(item: CheckItem): FixTried[] | undefined {
  return done.get(keyOf(useDesign.getState().reportRev, item.id));
}

/** The words for Claude: the fix that worked, or why each attempt did not. */
export function triedWords(item: CheckItem): string {
  const tried = triedFor(item);
  if (!tried?.length) return "";
  const ok = tried.find((t) => t.ok);
  if (ok) return ` Kerf tried "${ok.title}" on a copy of the design: this check then passes and no other check gets worse${ok.shows.length ? ` (it then shows: ${ok.shows.map((i) => i.title).join("; ")})` : ""}. Make that change unless you see a better one.`;
  return ` Kerf tried ${tried.map((t) => `"${t.title}" (${whyNot(t)})`).join(" and ")}, so look for another fix.`;
}

/** The report is whole: not waiting on the build, the checks or the sweep through the motion. */
const settled = (s: ReturnType<typeof useDesign.getState>) => (s.stage === "done" || s.stage === "refining") && !!s.report && !s.report.items.some((i) => i.id === "sweep:partial");

function apply(t: FixTried) {
  commitSource(t.src, "you", t.title);
  useView.setState({ focusCheck: null, focusParts: [] });
}

export function TriedFix({ item }: { item: CheckItem }) {
  const rev = useDesign((s) => s.reportRev);
  const ready = useDesign(settled);
  const key = keyOf(rev, item.id);
  const [trying, setTrying] = useState<string | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const has = !!item.tryFix?.length;

  useEffect(() => {
    if (!has || !ready || done.has(key)) return;
    const { model, report } = useDesign.getState();
    if (!model || !report) return;
    let on = true;
    const wanted = () => on;
    void tryFixes(item, { src: realSource(), model, items: report.items }, (src) => trialReport(src, wanted), wanted, (t) => on && setTrying(t)).then((tried) => {
      if (tried) {
        done.set(key, tried);
        // a few findings' worth is plenty: the oldest go
        while (done.size > 40) done.delete(done.keys().next().value as string);
      }
      if (on) {
        setTrying(null);
        redraw();
      }
    });
    return () => {
      on = false;
      setTrying(null);
    };
    // the key says when the design or the finding changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, has]);

  if (!has) return null;
  const tried = done.get(key);
  const ok = tried?.find((t) => t.ok);
  return (
    <AnimatePresence initial={false} mode="wait">
      {!tried ? (
        <motion.div key="trying" className="tried-fix trying" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <span className="spinner sm" />
          <span>{trying ? `Trying it out: ${trying}` : ready ? "Trying a fix on a copy of the design" : "Waiting for the checks to finish to try a fix"}</span>
        </motion.div>
      ) : ok ? (
        <motion.div key="ok" className="tried-fix ok" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} onClick={(e) => e.stopPropagation()}>
          <span className="tried-fix-label">Tried</span>
          <span className="tried-fix-text">
            <b>{ok.title}.</b> On a copy of the design this check then passes
            {ok.cleared.length ? `, ${ok.cleared.length} other finding${ok.cleared.length === 1 ? "" : "s"} clear with it,` : ""} and no other check gets worse.
            {ok.shows.length > 0 && <span className="tried-fix-shows"> Still to see to: {ok.shows.map((i) => i.title).join("; ")}.</span>}
          </span>
          <button className="btn sm primary" onClick={() => apply(ok)} data-tip="Make this change (undo takes it back)">
            <Icon.Check size={12} /> Apply
          </button>
        </motion.div>
      ) : tried.length ? (
        <motion.div key="no" className="tried-fix no" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <span className="tried-fix-label">Tried</span>
          <span className="tried-fix-text">
            {tried.slice(0, 2).map((t, n) => (
              <span key={n}>
                {n ? " " : ""}
                {t.title}: {whyNot(t)}.
              </span>
            ))}
            {tried.length > 2 ? ` And ${tried.length - 2} more like it.` : ""}
          </span>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
