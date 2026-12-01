// Claude Code at work in Kerf (ai/outside.ts): its line in the chat where each stretch of its work starts, the Pause
// and Stop buttons, and a strip over the 3D view while it works, so the person sees and steers it from Kerf.

import { AnimatePresence, motion } from "framer-motion";
import type { ChatItem } from "../ai/chat";
import { pauseOutside, stopOutside, useOutside } from "../ai/outside";
import { Icon } from "./icons";
import { useTick } from "./common";
import "../styles/outside.css";

type Line = Extract<ChatItem, { kind: "outside" }>;

function fmtDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Pause or resume Claude Code's next calls, and stop it. */
export function OutsideControls({ small }: { small?: boolean }) {
  const paused = useOutside((s) => s.paused);
  const stopped = useOutside((s) => !!s.stopped);
  const client = useOutside((s) => s.client);
  if (!client || stopped) return null;
  return (
    <>
      <button
        className={`btn sm ${paused ? "primary" : "ghost"}`}
        onClick={() => pauseOutside(!paused)}
        aria-pressed={paused}
        data-tip={paused ? `Let ${client} go on` : `Hold ${client}'s next step until you resume (a step already running finishes)`}
      >
        {paused ? <Icon.Play size={11} /> : <Icon.Pause size={11} />}
        {!small && (paused ? " Resume" : " Pause")}
      </button>
      <button className="btn sm danger" onClick={() => stopOutside()} data-tip={`Stop ${client}: its next step is refused, and it tells you what it did. Its work so far stays.`}>
        <Icon.Stop size={11} />
        {!small && " Stop"}
      </button>
    </>
  );
}

/** Where a stretch of Claude Code's work starts in the chat: live while it works, then how long it took. */
export function OutsideLine({ it }: { it: Line }) {
  const live = useOutside((s) => s.client !== null && s.since === it.started);
  const st = useOutside();
  useTick(live ? 1000 : 600_000);
  if (live) {
    return (
      <div className="oc-line live feed-in" role="status">
        <span className={`oc-dot ${st.paused ? "held" : ""}`} aria-hidden />
        <span className="oc-text">
          <b>{it.client}</b> {st.stopped ? "is stopping" : st.paused ? "is paused" : "is working"}
          <span className="dim mono"> · {fmtDuration(Date.now() - it.started)} · {st.steps} step{st.steps === 1 ? "" : "s"}</span>
        </span>
        <span className="oc-actions">
          <OutsideControls small />
        </span>
      </div>
    );
  }
  return (
    <div className="oc-line feed-in">
      <Icon.Code size={12} />
      <span className="oc-text">
        <b>{it.client}</b> worked on the design
        <span className="dim mono">
          {it.ended ? ` · ${fmtDuration(it.ended - it.started)}` : ""}
          {it.steps ? ` · ${it.steps} step${it.steps === 1 ? "" : "s"}` : ""}
          {it.stopped ? " · stopped by you" : ""}
        </span>
      </span>
    </div>
  );
}

/** Over the 3D view while Claude Code works: what it is doing, for how long, and Pause and Stop. */
export function OutsideStrip() {
  const st = useOutside();
  useTick(st.client ? 1000 : 600_000);
  return (
    <AnimatePresence>
      {st.client && (
        <motion.div
          key={st.since}
          className="vp-float oc-strip"
          role="status"
          aria-label={`${st.client} is working on the design`}
          style={{ x: "-50%" }}
          initial={{ opacity: 0, y: 10, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.97 }}
          transition={{ type: "spring", stiffness: 520, damping: 36 }}
        >
          <span className={`oc-dot ${st.paused ? "held" : ""}`} aria-hidden />
          <button className="oc-strip-text" onClick={() => document.getElementById("chat-input")?.focus()} data-tip={`Write to ${st.client} in the chat: it reads your message with its next step`}>
            <b>{st.client}</b>
            <span className="oc-now">{st.stopped ? "Stopping" : st.paused ? "Paused: waits for you" : st.now || "Thinking"}</span>
            <span className="dim mono">
              {fmtDuration(Date.now() - st.since)} · {st.steps}
            </span>
          </button>
          <OutsideControls small />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
