// The build as a film (app/buildFilm.ts): a bar over the 3D view to play a reply of Claude's step by step, scrub
// through its steps, change the speed, and save it as a clip with the Kerf outro. Space plays or pauses, the arrow
// keys step, Home and End go to the ends, Esc closes.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useRef } from "react";
import { closeBuildFilm, exportBuildFilm, FILM_SPEEDS, goToFilmStep, pauseFilm, setFilmSpeed, toggleFilm, useBuildFilm, type BuildFilm } from "../app/buildFilm";
import { useChat } from "../ai/chat";
import { useOutside } from "../ai/outside";
import { Icon } from "./icons";
import "../styles/buildFilm.css";

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

const speedLabel = (s: number) => (s === 0.5 ? "½×" : `${s}×`);

export function BuildFilmBar() {
  const film = useBuildFilm((s) => s.film);
  const chatting = useChat((s) => s.busy);
  const outside = useOutside((s) => !!s.client);
  const busy = chatting || outside;
  // Claude starting another reply, or Claude Code starting work, ends the replay: the view shows the live build
  useEffect(() => {
    if (busy && useBuildFilm.getState().film) closeBuildFilm();
  }, [busy]);

  useEffect(() => {
    if (!film) return;
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const s = useBuildFilm.getState();
      if (!s.film) return;
      const last = s.film.steps.length - 1;
      let done = true;
      if (e.key === "Escape") closeBuildFilm();
      else if (s.exporting) done = false;
      else if (e.key === " ") toggleFilm();
      else if (e.key === "ArrowRight") goToFilmStep(s.at + 1);
      else if (e.key === "ArrowLeft") goToFilmStep(s.at - 1);
      else if (e.key === "Home") goToFilmStep(0);
      else if (e.key === "End") goToFilmStep(last);
      else done = false;
      if (done) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [film]);

  return (
    <AnimatePresence>
      {film && (
        <motion.div
          key={film.turn}
          className="vp-float replay-bar"
          role="region"
          aria-label="Replay of Claude's build"
          style={{ x: "-50%" }}
          initial={{ opacity: 0, y: 12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 12, scale: 0.97 }}
          transition={{ type: "spring", stiffness: 520, damping: 36 }}
        >
          <FilmBody film={film} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function FilmBody({ film }: { film: BuildFilm }) {
  const at = useBuildFilm((s) => s.at);
  const playing = useBuildFilm((s) => s.playing);
  const speed = useBuildFilm((s) => s.speed);
  const building = useBuildFilm((s) => s.building);
  const exporting = useBuildFilm((s) => s.exporting);
  const last = film.steps.length - 1;
  const step = film.steps[at];
  const title = at === 0 ? (film.ask ? `You asked: “${film.ask.replace(/\s+/g, " ").trim()}”` : "The design before Claude's reply") : step.title || `Step ${at}`;
  const c = step.checks;

  return (
    <>
      <div className="fb-head">
        <span className="fb-glyph" aria-hidden>
          <Icon.Film size={13} />
        </span>
        <span className="fb-count mono">{at === 0 ? "Start" : `Step ${at} of ${last}`}</span>
        <span className="fb-title" title={title}>
          {title}
        </span>
        {building && <span className="fb-building mono">building</span>}
        <button className="btn sm ghost icon fb-close" onClick={closeBuildFilm} aria-label="Close the replay (Esc)" data-tip="Close the replay · Esc">
          <Icon.X size={13} />
        </button>
      </div>
      {exporting ? (
        <div className="fb-export" role="status">
          <div className="fb-export-line">
            <span className="live-dot" />
            <span className="grow">{exporting.what}</span>
            <span className="mono dim">{Math.round(exporting.k * 100)}%</span>
            <button className="btn sm ghost" onClick={pauseFilm}>
              Stop
            </button>
          </div>
          <div className="fb-export-track">
            <div className="fb-export-fill" style={{ width: `${Math.max(2, exporting.k * 100)}%` }} />
          </div>
        </div>
      ) : (
        <div className="fb-transport">
          <button className="btn sm primary icon fb-play" onClick={toggleFilm} aria-label={playing ? "Pause (Space)" : "Play (Space)"} data-tip={playing ? "Pause · Space" : at >= last ? "Play from the start · Space" : "Play · Space"}>
            {playing ? <Icon.Pause size={13} /> : <Icon.Play size={13} />}
          </button>
          <Track film={film} at={at} />
          <div className="fb-speeds" role="radiogroup" aria-label="Speed">
            {FILM_SPEEDS.map((s) => (
              <button key={s} role="radio" aria-checked={speed === s} className={`fb-speed mono ${speed === s ? "on" : ""}`} onClick={() => setFilmSpeed(s)}>
                {speedLabel(s)}
              </button>
            ))}
          </div>
          <button className="btn sm ghost" onClick={() => void exportBuildFilm()} data-tip="Save the build as a video clip (MP4) that ends with the Kerf outro">
            <Icon.Download size={13} /> Clip
          </button>
        </div>
      )}
      {c && c.pass + c.fail > 0 && !exporting && (
        <div className="fb-checks">
          <span className={`pp-state ${c.fail ? "fail" : "pass"}`}>{c.fail ? `${c.fail} failing` : "all hard checks pass"}</span>
          <span className="mono dim">
            {c.pass} pass · {c.warn} warn
          </span>
          {c.fixed.length > 0 && <span className="pp-fixed">fixed {c.fixed.slice(0, 2).join(", ")}</span>}
          {c.broke.length > 0 && <span className="pp-broke">broke {c.broke.slice(0, 2).join(", ")}</span>}
        </div>
      )}
    </>
  );
}

/** The steps as stops along a line: click one, or drag along it to scrub. */
function Track({ film, at }: { film: BuildFilm; at: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const last = film.steps.length - 1;
  const stepAt = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return at;
    return Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * last);
  };
  const down = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    goToFilmStep(stepAt(e.clientX));
  };
  const move = (e: React.PointerEvent) => {
    if (!e.buttons) return;
    const i = stepAt(e.clientX);
    if (i !== useBuildFilm.getState().at) goToFilmStep(i);
  };
  const tip = (i: number) => (i === 0 ? "Before" : `${i}. ${film.steps[i].title}`);
  return (
    <div
      ref={ref}
      className="fb-track"
      role="slider"
      tabIndex={0}
      aria-label="Step"
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={at}
      aria-valuetext={tip(at)}
      onPointerDown={down}
      onPointerMove={move}
    >
      <div className="fb-rail" />
      <div className="fb-fill" style={{ width: `${last ? (at / last) * 100 : 0}%` }} />
      {film.steps.map((s, i) => (
        <span key={i} className={`fb-stop ${i <= at ? "done" : ""} ${i === at ? "at" : ""} ${s.error ? "error" : ""} ${s.checks?.fail ? "fail" : ""}`} style={{ left: `${last ? (i / last) * 100 : 0}%` }} data-tip={tip(i)} />
      ))}
    </div>
  );
}
