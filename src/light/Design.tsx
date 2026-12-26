// The Design room: the parts on the left, a card for what is picked (or the sizes that shape the design) on the right,
// and the story strip that steps through how it goes together.

import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { meshes, useDesign } from "../core/engine";
import type { EvalParam, Model } from "../core/model";
import { useProject } from "../app/project";
import { hoverParts, select, useView } from "../app/view";
import { viewport } from "../app/viewportApi";
import { usePlan, planTree } from "../ai/plan";
import { askClaude } from "../ui/chatDraft";
import { useParamEdit, previewParts } from "../ui/left/ParamsTab";
import { autoRange, clampParam, displayUnit, paramImpacts, roundTo, stepFor, type ParamImpact } from "../ui/left/insights";
import { fmtNum } from "../lang/values";
import { Li } from "./icons";
import { asWords, countThings, lineFor, lineOfAll, type PartLine } from "./parts";
import { factsFor, findingsOn } from "./facts";
import { sizeOrigins, type Origin } from "./origins";
import { NOW, hiddenAt, layMarks, storyOf } from "./story";
import { useLight } from "./state";
import { useWorking } from "./Top";

/** how long a value glides from side to side of the strip when the build is played, ms */
const STORY_MS = 7000;

const n = (i: number) => ({ "--n": Math.min(i, 14) }) as CSSProperties;

// ---------- the parts ----------

export function Parts({ lines }: { lines: PartLine[] }) {
  const picked = useView((s) => s.selected);
  const apart = useView((s) => s.explode > 0);
  const [open, setOpen] = useState<string | null>(null);
  // a group folding shut keeps its rows until it has
  const [closing, setClosing] = useState<string | null>(null);
  const was = useRef<string | null>(null);
  useEffect(() => {
    const id = was.current;
    was.current = open;
    if (!id || id === open) return;
    setClosing(id);
    const t = setTimeout(() => setClosing(null), 500);
    return () => clearTimeout(t);
  }, [open]);
  const list = useRef<HTMLDivElement>(null);
  const here = picked.length ? (lineOfAll(lines, picked) ?? lineFor(lines, picked[0])?.line ?? null) : null;
  const group = picked.length ? (lineFor(lines, picked[0])?.group ?? null) : null;
  // a part picked in the 3D view opens its group and comes into the list's view
  useEffect(() => {
    if (group) setOpen(group.id);
  }, [group?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (here) requestAnimationFrame(() => list.current?.querySelector(".kl-item.on")?.scrollIntoView({ block: "nearest" }));
  }, [here?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (l: PartLine) => {
    if (l.kind === "group" && l.kids.length) setOpen((o) => (o === l.id && here?.id === l.id ? null : l.id));
    select(here?.id === l.id ? [] : l.ids);
  };
  const row = (l: PartLine, i: number) => (
    <button key={l.id} className={`kl-item ${here?.id === l.id ? "on" : ""} ${open === l.id ? "open" : ""}`} style={n(i)} aria-expanded={l.kids.length ? open === l.id : undefined} onClick={() => pick(l)} onMouseEnter={() => hoverParts(l.ids)} onMouseLeave={() => hoverParts([])}>
      <Li n={l.icon} size={17} />
      <span title={l.note || undefined}>{l.name}</span>
      {l.kind === "part" && countThings(l.ids) > 1 && <small>× {countThings(l.ids)}</small>}
      {l.kids.length > 0 && <Li n="chevron-right" size={15} className="chev" />}
    </button>
  );
  return (
    <section className="kl-p l kl-panel kl-glass" aria-label="Parts">
      <h2>
        Parts
        <button onClick={() => useView.setState({ explode: apart ? 0 : 1, selected: [] })}>{apart ? "put back" : "take apart"}</button>
      </h2>
      <div className="kl-stag" ref={list}>
        {lines.map((l, i) =>
          l.kids.length ? (
            <div key={l.id} style={n(i)}>
              {row(l, i)}
              <div className={`kl-kids ${open === l.id ? "open" : ""}`}>
                <div>{(open === l.id || closing === l.id) && l.kids.map((k, j) => row(k, j))}</div>
              </div>
            </div>
          ) : (
            row(l, i)
          ),
        )}
      </div>
    </section>
  );
}

/** Claude's plan while it builds, in place of the parts. */
export function Making() {
  const plan = usePlan();
  const steps = useMemo(() => planTree(plan).map((x) => x.step), [plan]);
  const live = steps.filter((s) => s.status !== "skipped");
  const done = live.filter((s) => s.status === "done").length;
  return (
    <section className="kl-p l kl-panel kl-glass" aria-label="What Claude is making">
      <h2>
        Making it <span>{done} of {live.length}</span>
      </h2>
      <div className="kl-stag">
        {live.map((s, i) => (
          <div key={s.id} className={`kl-st ${s.status === "done" ? "done" : s.status === "doing" ? "now" : ""}`} style={n(i)}>
            <i>
              <Li n="check" size={12} />
            </i>
            <span>{s.title}</span>
          </div>
        ))}
      </div>
      <div className="kl-bar">
        <i style={{ width: `${live.length ? (done / live.length) * 100 : 0}%` }} />
      </div>
    </section>
  );
}

export function useMaking() {
  const working = useWorking();
  const steps = usePlan((s) => s.steps.length);
  return working && steps > 1;
}

// ---------- the card ----------

export function Card({ lines, model }: { lines: PartLine[]; model: Model }) {
  const picked = useView((s) => s.selected);
  const isolate = useView((s) => s.isolate);
  const report = useDesign((s) => s.report);
  const built = useDesign((s) => s.meshVersion);
  const at = lineFor(lines, picked[0]);
  const line = lineOfAll(lines, picked) ?? (picked.length === 1 ? at?.line : null) ?? null;
  const facts = useMemo(() => factsFor(model, picked, (h) => meshes.get(h)), [model, picked, built]); // eslint-disable-line react-hooks/exhaustive-deps
  const found = useMemo(() => findingsOn(report, picked), [report, picked]);
  const names = useMemo(() => new Set(model.parts.filter((p) => picked.includes(p.id)).map((p) => p.name)), [model, picked]);
  const impacts = useMemo(() => paramImpacts(model), [model.graph]); // eslint-disable-line react-hooks/exhaustive-deps
  const sizes = useMemo(() => {
    const open = model.params.filter((p) => !p.locked);
    const direct = open.filter((p) => impacts.get(p.name)?.direct.some((x) => names.has(x)));
    return (direct.length ? direct : open.filter((p) => impacts.get(p.name)?.parts.some((x) => names.has(x)))).slice(0, 5);
  }, [model.params, impacts, names]);
  const things = countThings(picked);
  const title = line?.name ?? `${things} parts`;
  const note = line?.note || (line && at?.group && line.id !== at.group.id ? `In ${at.group.name}` : line?.kind === "group" ? `${things} part${things === 1 ? "" : "s"}` : "");
  return (
    <section key={line?.id ?? picked.join()} className="kl-p r kl-panel kl-glass kl-card" aria-label={title}>
      <h3>{title}</h3>
      {note && <p className="kl-sub">{note}</p>}
      <div className="kl-facts kl-stag">
        {facts.map((f, i) => (
          <div key={f.label} style={n(i)}>
            <Li n={f.icon} size={17} />
            <span>
              <small>{f.label}</small>
              {f.text}
            </span>
          </div>
        ))}
      </div>
      {found.length > 0 && (
        <button className={`kl-found ${found[0].status}`} onClick={() => useView.setState({ focusCheck: found[0].id, focusParts: found[0].parts ?? [] })}>
          <Li n="triangle-alert" size={16} />
          <span>
            {found[0].title}
            {found.length > 1 && <small>and {found.length - 1} more</small>}
          </span>
        </button>
      )}
      {sizes.length > 0 && <Sizes params={sizes} impacts={impacts} />}
      <div className="kl-row">
        <button className={`kl-b ${isolate ? "on" : ""}`} aria-pressed={isolate} onClick={() => useView.setState({ isolate: !isolate })}>
          {isolate ? "Show the rest" : "Show alone"}
        </button>
        <button className="kl-b" onClick={() => askClaude("")}>
          Change
        </button>
      </div>
    </section>
  );
}

// ---------- the sizes ----------

export function SizesPanel({ model }: { model: Model }) {
  const impacts = useMemo(() => paramImpacts(model), [model.graph]); // eslint-disable-line react-hooks/exhaustive-deps
  const FEW = 7;
  const [all, setAll] = useState(false);
  // the ones that can be changed first
  const sorted = useMemo(() => [...model.params].sort((a, b) => Number(!!a.locked) - Number(!!b.locked)), [model.params]);
  const list = all ? sorted : sorted.slice(0, FEW);
  return (
    <section className="kl-p r kl-panel kl-glass" aria-label="Sizes">
      <h2>
        Sizes
        {model.params.length > FEW && <button onClick={() => setAll(!all)}>{all ? "fewer" : `all ${model.params.length}`}</button>}
      </h2>
      <Sizes params={list} impacts={impacts} />
    </section>
  );
}

const FROM: Record<Origin, { text: string; cls: string }> = { you: { text: "you set this", cls: "me" }, claude: { text: "Claude chose", cls: "cl" }, start: { text: "", cls: "" } };

function Sizes({ params, impacts }: { params: EvalParam[]; impacts: Map<string, ParamImpact> }) {
  const source = useDesign((s) => s.source);
  const versions = useProject((s) => s.versions);
  // (while a slider moves, the source changes at every step: where the sizes came from waits for it to rest)
  const [settled, setSettled] = useState(source);
  useEffect(() => {
    const t = setTimeout(() => setSettled(source), 300);
    return () => clearTimeout(t);
  }, [source]);
  const origins = useMemo(() => sizeOrigins(settled, versions), [settled, versions]);
  useEffect(() => () => previewParts(null), []);
  return (
    <div className="kl-stag kl-sizes">
      {params.map((p, i) => (
        <Size key={p.name} p={p} i={i} origin={origins.get(p.name) ?? "start"} drives={impacts.get(p.name)?.partIds ?? []} />
      ))}
    </div>
  );
}

/** "Reach: axle to wall, mm" is a name and an explanation; the unit is beside the value already. */
function sizeName(p: EvalParam): { name: string; more: string; unit: string } {
  const tail = /,?\s*\(?\b(mm|N|N·mm|A|V|W|g|kg|rpm|%)\)?\.?$/.exec(p.desc ?? "");
  const desc = (tail ? p.desc!.slice(0, tail.index) : (p.desc ?? "").replace(/,?\s*\(?\bdeg(?:rees)?\)?\.?$/i, "")).trim();
  const unit = tail?.[1] ?? "";
  if (!desc) return { name: asWords(p.name), more: "", unit };
  const m = /^([^:(]{2,34})(?::\s+|\s+\()(.+?)\)?$/.exec(desc);
  return m ? { name: m[1].trim(), more: m[2].trim(), unit } : { name: desc, more: "", unit };
}

function Size({ p, i, origin, drives }: { p: EvalParam; i: number; origin: Origin; drives: string[] }) {
  const edit = useParamEdit(p.name);
  const { name, more, unit: said } = sizeName(p);
  const shows = displayUnit(p);
  const unit = { ...shows, suffix: shows.suffix || said };
  const [typing, setTyping] = useState<string | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const from = FROM[origin];
  if (typeof p.value !== "number")
    return (
      <div className="kl-z" style={n(i)}>
        <b>{name}</b>
        {typeof p.value === "boolean" ? (
          <button className={`toggle ${p.value ? "on" : ""}`} role="switch" aria-checked={p.value} aria-label={name} disabled={p.locked} onClick={() => edit.commit(!p.value)} />
        ) : (
          <u>{p.value}</u>
        )}
        {(more || from.text) && <em className={from.cls}>{from.text || more}</em>}
      </div>
    );
  const [lo, hi] = autoRange(p);
  const step = stepFor(p);
  const v = drag ?? p.value;
  const shown = fmtNum(v * unit.scale, 3);
  const pct = Math.min(100, Math.max(0, ((v - lo) / (hi - lo || 1)) * 100));
  const typed = () => {
    if (typing === null) return;
    const x = Number(typing.replace(/[a-zA-Z°%·\s]+$/, ""));
    setTyping(null);
    if (typing.trim() && Number.isFinite(x)) edit.commit(x / unit.scale);
  };
  const end = () => {
    if (drag === null) return;
    edit.end();
    setDrag(null);
  };
  return (
    <div className={`kl-z ${drag !== null ? "on" : ""} ${p.locked ? "locked" : ""}`} style={n(i)} onMouseEnter={() => previewParts(drives)} onMouseLeave={() => previewParts(null)}>
      <b title={more || undefined}>{name}</b>
      {typing !== null ? (
        <input className="kl-type" autoFocus value={typing} aria-label={name} onFocus={(e) => e.target.select()} onChange={(e) => setTyping(e.target.value)} onBlur={typed} onKeyDown={(e) => (e.key === "Enter" ? typed() : e.key === "Escape" && setTyping(null))} />
      ) : (
        <button className="kl-u" disabled={p.locked} onClick={() => setTyping(shown)} aria-label={`${name}: ${shown} ${unit.suffix}. Type a value`}>
          {shown}
          {unit.suffix && (unit.suffix === "°" ? "°" : ` ${unit.suffix}`)}
        </button>
      )}
      {(p.locked || from.text || more) && (
        <em className={p.locked ? "" : from.cls}>
          {p.locked ? "locked" : from.text || more}
        </em>
      )}
      {!p.locked && (
        <input
          type="range"
          className="kl-range"
          style={{ "--v": `${pct}%` } as CSSProperties}
          min={lo}
          max={hi}
          step={step}
          value={v}
          aria-label={name}
          aria-valuetext={`${shown} ${unit.suffix}`}
          onPointerDown={() => {
            edit.begin();
            setDrag(p.value as number);
          }}
          onChange={(e) => {
            const x = clampParam(p, roundTo(Number(e.target.value), step));
            if (drag !== null) {
              setDrag(x);
              edit.preview(x);
            } else edit.commit(x);
          }}
          onPointerUp={end}
          onPointerCancel={end}
          onBlur={end}
        />
      )}
    </div>
  );
}

// ---------- the story ----------

export function Story({ model }: { model: Model }) {
  const story = useMemo(() => storyOf(model), [model]);
  const track = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(74);
  useEffect(() => {
    if (!track.current) return;
    // letters are about 7 px wide here
    const see = new ResizeObserver(([e]) => setRoom(Math.max(20, Math.round(e.contentRect.width / 7))));
    see.observe(track.current);
    return () => see.disconnect();
  }, []);
  const marks = useMemo(() => layMarks(story, room), [story, room]);
  const names = [...marks.filter((m) => m.named), { name: NOW, at: 1 }];
  const at = useLight((s) => s.story);
  const playing = useLight((s) => s.storyPlaying);
  const seen = useRef(1);
  const show = useCallback(
    (f: number) => {
      const was = new Set(hiddenAt(story, marks, seen.current));
      const hidden = hiddenAt(story, marks, f);
      seen.current = f;
      // going forwards, the parts that come on arrive as new ones do
      const still = new Set(hidden);
      const on = [...was].filter((id) => !still.has(id));
      if (on.length < 160) viewport()?.arriveWhenShown(on);
      useLight.setState({ story: f });
      useView.setState({ hiddenIds: hidden });
    },
    [story, marks],
  );
  // the design changing under it brings every part back
  useEffect(() => {
    seen.current = 1;
    useLight.setState({ story: 1, storyPlaying: false });
    useView.setState({ hiddenIds: [] });
  }, [story]);
  useEffect(() => {
    if (!playing) return;
    const from = seen.current >= 1 ? 0 : seen.current;
    const t0 = performance.now();
    let raf = 0;
    let last = 0;
    const tick = (t: number) => {
      const f = Math.min(1, from + (t - t0) / STORY_MS);
      // (a step at a time: hiding and showing hundreds of parts is work for the view)
      if (t - last > 90 || f >= 1) {
        last = t;
        show(f);
      }
      if (f < 1) raf = requestAnimationFrame(tick);
      else useLight.setState({ storyPlaying: false });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, show]);
  return (
    <section className="kl-p u kl-story kl-glass" aria-label="How it goes together">
      <button
        className="kl-sq"
        onClick={() => {
          select([]);
          useView.setState({ explode: 0 });
          useLight.setState({ storyPlaying: !playing });
        }}
        aria-label={playing ? "Pause" : "Watch it go together"}
        data-tip={playing ? undefined : "Watch it go together"}
        data-tip-pos="top"
      >
        <Li n={playing ? "pause" : "play"} size={17} />
      </button>
      <div className="kl-track" ref={track}>
        <div className="kl-marks">
          {names.map((m, i) => (
            // a step's name brings its parts on: up to where the next one starts
            <button key={m.name} className={(m.at >= 1 ? at >= 1 : at > m.at + 0.0005 && at <= (names[i + 1]?.at ?? 1) && at < 1) ? "on" : ""} style={{ left: `${m.at * 100}%` }} onClick={() => (useLight.setState({ storyPlaying: false }), show(m.at >= 1 ? 1 : Math.min(0.999, names[i + 1].at)))}>
              {m.name}
            </button>
          ))}
        </div>
        <input type="range" className="kl-range hot" style={{ "--v": `${at * 100}%` } as CSSProperties} min={0} max={1} step={0.002} value={at} aria-label="Step through how it goes together" onChange={(e) => (useLight.setState({ storyPlaying: false }), show(Number(e.target.value)))} />
      </div>
    </section>
  );
}

// ---------- the room ----------

export function DesignRoom({ lines, model }: { lines: PartLine[]; model: Model }) {
  const picked = useView((s) => s.selected);
  const side = useLight((s) => s.side);
  const making = useMaking();
  const card = picked.length > 0 && model.parts.some((p) => picked.includes(p.id));
  return (
    <>
      {making ? <Making /> : lines.length > 1 && <Parts lines={lines} />}
      {!side && (card ? <Card lines={lines} model={model} /> : model.params.length > 0 && <SizesPanel model={model} />)}
      <AnimatePresence>
        {!making && lines.length > 1 && (
          <motion.div key="story" exit={{ opacity: 0 }}>
            <Story model={model} />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
