// Claude's change over the design as it was (app/proposal.ts): the change as glass in the 3D view
// (viewport/proposalOverlay.ts), and a bar to keep it or discard it, naming the parts it changes (hover one to find
// it) and what it did to the checks: the ones it fixed and the ones it broke.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useMemo } from "react";
import type { SceneController } from "./viewport/scene";
import { ProposalOverlay, type GlassPart } from "./viewport/proposalOverlay";
import { meshes } from "../core/engine";
import { xformMatrix } from "../kernel/recipe";
import { discardProposal, keepProposal, useProposal, type Proposal } from "../app/proposal";
import { openBuildFilm, useBuildFilm } from "../app/buildFilm";
import { useChat } from "../ai/chat";
import { checkShift } from "../core/checkDelta";
import { hoverParts } from "../app/view";
import { useSettings } from "../app/settings";
import { Icon } from "./icons";
import "../styles/proposal.css";

/** the 3D view's change light (partShader uGlow), so the glass reads as the change it will be */
const CHANGE = "#6d8bff";
const MARK = { added: "+", removed: "−", changed: "~", moved: "→" } as const;
const WORD = { added: "added", removed: "taken away", changed: "reshaped", moved: "moved" } as const;
const SHOWN = 6;

const meshOf = (hash: string) => {
  const m = meshes.get(hash);
  return m?.display ?? m?.preview ?? null;
};

export function ProposalLayer({ scene }: { scene: SceneController }) {
  // a replay of the build shows its own steps: the change waits behind it, and comes back when it closes
  const filmOn = useBuildFilm((s) => !!s.film);
  const waiting = useProposal((s) => s.p);
  const p = filmOn ? null : waiting;
  const reduce = useSettings((s) => s.reduceMotion);

  // the glass goes over the parts as they were, which the view draws while the change waits (ui/Viewport.tsx)
  useEffect(() => {
    if (!p) return;
    const after = new Map(p.parts.map((x) => [x.id, x]));
    const was = new Map(p.beforeParts.map((x) => [x.id, x]));
    const glass: GlassPart[] = [];
    const ghosts = new Map<string, number>();
    for (const s of p.shifts) {
      const part = s.kind === "removed" ? was.get(s.id) : after.get(s.id);
      const mesh = part && meshOf(part.hash);
      if (part && mesh) glass.push({ id: s.id, mesh, matrix: xformMatrix(part.xf), kind: s.kind === "removed" ? "gone" : "new" });
      // what it reshapes or moves stays faintly in view as it is now; what it takes away shows through its red glass
      if (s.kind !== "added") ghosts.set(s.id, s.kind === "removed" ? 0.45 : 0.2);
    }
    if (!glass.length) return;
    const fail = getComputedStyle(document.documentElement).getPropertyValue("--fail").trim() || "#f0616d";
    const o = new ProposalOverlay(glass, ghosts, { change: CHANGE, gone: fail }, reduce);
    scene.addOverlay(o);
    scene.requestRender();
    return () => {
      // kept or discarded: the parts come back in full at once, the glass fades over the view's own change transition
      o.leave();
      scene.overlaysChanged();
      scene.requestRender();
      setTimeout(() => {
        scene.removeOverlay(o);
        o.dispose();
        scene.requestRender();
      }, reduce ? 0 : 300);
    };
  }, [p, scene, reduce]);

  return (
    <AnimatePresence>
      {p && (
        <motion.div
          key={p.turn}
          className="vp-float proposal-bar"
          role="region"
          aria-label={`${p.by ?? "Claude"}'s change, waiting for you`}
          style={{ x: "-50%" }}
          initial={{ opacity: 0, y: 12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 12, scale: 0.97 }}
          transition={{ type: "spring", stiffness: 520, damping: 36 }}
        >
          <div className="pp-head">
            <span className="pp-glyph" aria-hidden>
              <Icon.Sparkle size={13} />
            </span>
            <span className="pp-title">{p.by ?? "Claude"}'s change</span>
            <span className="pp-sub">over your design as it was</span>
            <div className="pp-actions">
              <button className="btn sm ghost" onClick={() => openBuildFilm(useChat.getState().items, p.turn)} data-tip={`Watch ${p.by ?? "Claude"} build it, step by step`}>
                <Icon.Play size={12} /> Replay
              </button>
              <button className="btn sm ghost" onClick={discardProposal} data-tip={`Put the design back as it was before ${p.by ? `${p.by}'s change` : "this reply"}`}>
                <Icon.Undo size={13} /> Discard
              </button>
              <button className="btn sm primary" onClick={keepProposal} data-tip="Keep the change: it lands in the design">
                <Icon.Check size={13} /> Keep
              </button>
            </div>
          </div>
          <div className="pp-body">
          <div className="pp-parts">
            {p.shifts.slice(0, SHOWN).map((s) => (
              <span
                key={s.id}
                className={`pp-part ${s.kind}`}
                data-tip={`${s.label}: ${WORD[s.kind]}`}
                onMouseEnter={() => s.kind !== "added" && hoverParts([s.id])}
                onMouseLeave={() => hoverParts([])}
              >
                <span className="pp-mark mono" aria-hidden>
                  {MARK[s.kind]}
                </span>
                {s.label}
                <span className="sr-only"> {WORD[s.kind]}</span>
              </span>
            ))}
            {p.shifts.length > SHOWN && <span className="pp-more mono">+{p.shifts.length - SHOWN} more</span>}
          </div>
          <ChecksLine p={p} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

const names = (list: string[]) => (list.length > 2 ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more` : list.join(" and "));

/** What the change did to the checks: where they stand with it, and the hard checks it fixed and broke. */
function ChecksLine({ p }: { p: Proposal }) {
  const shift = useMemo(() => checkShift(p.was, p.now), [p]);
  if (!p.now) return <div className="pp-checks dim">The checks were still running when Claude finished.</div>;
  const c = p.now.counts;
  return (
    <div className="pp-checks">
      <span className={`pp-state ${c.fail ? "fail" : "pass"}`}>{c.fail ? `${c.fail} failing` : "all hard checks pass"}</span>
      <span className="mono dim">
        {c.pass} pass · {c.warn} warn
      </span>
      {shift.fixed.length > 0 && <span className="pp-fixed">fixes {names(shift.fixed)}</span>}
      {shift.broke.length > 0 && <span className="pp-broke">breaks {names(shift.broke)}</span>}
    </div>
  );
}
