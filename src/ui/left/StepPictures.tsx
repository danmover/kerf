// The feature tree's pictures (FeaturesTab.tsx): each step's thumbnail, drawn from its stage (app/stages.ts) in idle
// moments, and the bar that scrubs or plays a part's build in the 3D view.

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { endScrub, pauseBuild, playBuild, scrubTo, stageResult, stagesBox, useScrub, useStages, type PartPlan } from "../../app/stages";
import { CORNERS, hexRgb, pickCorner, renderThumb, type ThumbFrame } from "../../kernel/stagePicture";
import type { V3 } from "../../kernel/recipe";
import { Icon } from "../icons";

export const THUMB_W = 44;
export const THUMB_H = 32;
/** the 3D view's change light (partShader uGlow), so a picture marks what changed as the view does */
const CHANGE = hexRgb("#6d8bff");
const INK = hexRgb("#0b0e16");

// ---------------------------------------------------------------------------
// One frame for all of a part's pictures

interface Frame extends ThumbFrame {
  final: boolean;
}
const frames = new Map<string, Frame>();
const firstSeen = new Map<string, number>();
/** how long the pictures wait for a part's last stages before choosing where to see it from without them, ms */
const WAIT_MS = 2000;

const grew = (a: [V3, V3], b: [V3, V3]) => {
  const size = Math.hypot(a[1][0] - a[0][0], a[1][1] - a[0][1], a[1][2] - a[0][2]) || 1;
  for (let k = 0; k < 3; k++) if (b[0][k] < a[0][k] - 0.02 * size || b[1][k] > a[1][k] + 0.02 * size) return true;
  return false;
};

/**
 * The corner and box a part's pictures are drawn from: chosen once its stages are built (or after WAIT_MS of them
 * arriving), from where what its steps made shows best, and then kept, so the pictures do not turn as more arrive.
 * The box grows if a later stage reaches outside it.
 */
export function usePlanFrame(plan: PartPlan | null, partBox: [V3, V3] | undefined): ThumbFrame | null {
  useStages((s) => s.v);
  const [, wake] = useState(0);
  const id = plan ? `${plan.block}:${plan.hash}` : "";
  let frame: Frame | null = null;
  let waitFor = 0;
  if (plan) {
    const built = plan.stages.filter((s) => stageResult(s.key));
    const box = stagesBox(plan, partBox);
    const known = frames.get(id);
    if (known && box) {
      frame = grew(known.box, box) ? { ...known, box } : known;
      if (frame !== known) frames.set(id, frame);
    } else if (built.length && box) {
      const now = performance.now();
      const first = firstSeen.get(id) ?? now;
      firstSeen.set(id, first);
      if (built.length === plan.stages.length || now - first >= WAIT_MS) {
        frame = { dir: pickCorner(built.map((s) => stageResult(s.key)?.views)), box, final: true };
        frames.set(id, frame);
      } else waitFor = WAIT_MS - (now - first);
    }
  }
  useEffect(() => {
    if (!waitFor) return;
    const t = setTimeout(() => wake((n) => n + 1), waitFor + 20);
    return () => clearTimeout(t);
  }, [id, waitFor > 0]);
  return frame;
}

/**
 * The frame one step's picture is drawn from: the part's, unless what the step made hardly shows from there (a lip
 * under a lid, a pocket in the underside) and shows well from another corner, which it is then drawn from instead.
 * `views`: how much of what the step made shows from each corner (StageResult.views).
 */
export function stepFrame(frame: ThumbFrame, views: number[] | null | undefined): ThumbFrame {
  if (!views?.length) return frame;
  const k = CORNERS.indexOf(frame.dir);
  let best = 0;
  for (let i = 1; i < views.length; i++) if (views[i] > views[best]) best = i;
  if (k < 0 || !(views[best] > 0) || views[k] >= 0.3 * views[best]) return frame;
  return { dir: CORNERS[best], box: frame.box };
}

// ---------------------------------------------------------------------------
// Drawing the pictures when the page is idle

const pictures = new Map<string, ImageData>();
const PICTURES_KEPT = 400;
const queue: { live: () => boolean; run: () => void }[] = [];
let idle = false;

type IdleDeadline = { timeRemaining(): number };
const onIdle: (cb: (d: IdleDeadline) => void) => void =
  typeof window !== "undefined" && "requestIdleCallback" in window ? (cb) => window.requestIdleCallback(cb, { timeout: 400 }) : (cb) => setTimeout(() => cb({ timeRemaining: () => 8 }), 16);

function drain() {
  if (idle) return;
  idle = true;
  onIdle((d) => {
    idle = false;
    // a picture takes a few milliseconds: draw while the frame has time, at least one each time round
    let first = true;
    while (queue.length && (first || d.timeRemaining() > 4)) {
      const job = queue.shift()!;
      if (!job.live()) continue;
      job.run();
      first = false;
    }
    if (queue.length) drain();
  });
}

function keep(id: string, img: ImageData) {
  pictures.set(id, img);
  while (pictures.size > PICTURES_KEPT) pictures.delete(pictures.keys().next().value!);
}

/** A step's picture: the part as it is after the step, what the step made lit in the change colour. */
export function StepThumb({ stageKey, frame, color, mark, label }: { stageKey: string; frame: ThumbFrame; color: string; mark: boolean; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));
  const w = THUMB_W * dpr;
  const h = THUMB_H * dpr;
  const id = `${stageKey}|${CORNERS.indexOf(frame.dir)}|${frame.box.flat().map((n) => n.toFixed(2)).join(",")}|${color}|${mark ? 1 : 0}|${dpr}`;
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    let live = true;
    const show = (img: ImageData) => {
      const ctx = ref.current?.getContext("2d");
      if (!ctx || !live) return;
      ctx.putImageData(img, 0, 0);
      setDrawn(true);
    };
    const hit = pictures.get(id);
    if (hit) {
      show(hit);
      return () => void (live = false);
    }
    queue.push({
      live: () => live,
      run: () => {
        const r = stageResult(stageKey);
        if (!r) return;
        const px = renderThumb({ positions: r.mesh.positions, normals: r.mesh.normals, indices: r.mesh.indices, changedFrom: r.changedFrom }, frame, { base: hexRgb(color), accent: CHANGE, ink: INK, mark }, w, h);
        const img = new ImageData(new Uint8ClampedArray(px), w, h);
        keep(id, img);
        show(img);
      },
    });
    drain();
    return () => void (live = false);
  }, [id]);
  return <canvas ref={ref} className={`ft-thumb ${drawn ? "drawn" : ""}`} width={w} height={h} style={{ width: THUMB_W, height: THUMB_H }} role="img" aria-label={label} />;
}

// ---------------------------------------------------------------------------
// The scrub bar

/** Scrub or play a part's build: drag along the steps (or use the arrow keys) and the 3D view follows. */
export function StepScrub({ plan, titles }: { plan: PartPlan; titles: string[] }) {
  const scrub = useScrub();
  const v = useStages((s) => s.v);
  const n = plan.stages.length;
  const on = !!scrub.plan && scrub.plan.block === plan.block && scrub.plan.hash === plan.hash;
  const at = on ? scrub.at : n - 1;
  const playing = on && scrub.playing;
  const track = useRef<HTMLDivElement>(null);
  const built = plan.stages.map((s) => !!stageResult(s.key));
  const ready = built.filter(Boolean).length;
  void v;

  const stageAt = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(r.width, 1)));
    return Math.round(f * (n - 1));
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.focus();
    scrubTo(plan, stageAt(e.clientX));
    const move = (ev: globalThis.PointerEvent) => scrubTo(plan, stageAt(ev.clientX));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const go = (i: number) => {
      e.preventDefault();
      e.stopPropagation();
      scrubTo(plan, i);
    };
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") go(at - 1);
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") go(at + 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(n - 1);
    else if (e.key === "Escape" && on) {
      e.preventDefault();
      e.stopPropagation();
      endScrub();
    } else if (e.key === " ") {
      e.preventDefault();
      if (playing) pauseBuild();
      else playBuild(plan);
    }
  };
  const pos = (i: number) => `${n > 1 ? (i / (n - 1)) * 100 : 0}%`;
  return (
    <div className={`ft-scrub ${on ? "on" : ""}`}>
      <button
        className="lp-icon-btn"
        aria-label={playing ? "Pause the build" : "Play the build, step by step"}
        data-tip={playing ? "Pause" : "Play the build in the 3D view, a step at a time (Space)"}
        onClick={(e) => {
          e.stopPropagation();
          if (playing) pauseBuild();
          else playBuild(plan);
        }}
      >
        {playing ? <Icon.Pause size={12} /> : <Icon.Play size={12} />}
      </button>
      <div
        ref={track}
        className="ft-track"
        role="slider"
        tabIndex={0}
        aria-label="Scrub through the part's build"
        aria-valuemin={1}
        aria-valuemax={n}
        aria-valuenow={at + 1}
        aria-valuetext={`Step ${at + 1} of ${n}: ${titles[at] ?? ""}`}
        onPointerDown={onDown}
        onKeyDown={onKey}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="ft-rail" />
        <span className="ft-fill" style={{ width: pos(at) }} />
        {plan.stages.map((s, i) => (
          <span key={s.key} className={`ft-tick ${built[i] ? "built" : ""} ${i <= at ? "past" : ""}`} style={{ left: pos(i) }} />
        ))}
        <span className="ft-knob" style={{ left: pos(at) }} />
      </div>
      <span className="ft-scrub-at mono" aria-hidden>
        {ready < n && !on ? `${ready}/${n}` : `${at + 1}/${n}`}
      </span>
      {on && (
        <button
          className="lp-icon-btn"
          aria-label="Show the part as it is"
          data-tip="Back to the part as it is (Esc)"
          onClick={(e) => {
            e.stopPropagation();
            endScrub();
          }}
        >
          <Icon.X size={12} />
        </button>
      )}
    </div>
  );
}
