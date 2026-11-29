// Engineering check results, with the conflict solver's proposals on top.

import { motion } from "framer-motion";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useProgressive } from "./useProgressive";
import { useDesign, setHold, evaluateOnly } from "../core/engine";
import { useView, revealSpan } from "../app/view";
import { commitSource, endPreview, previewSource, realSource, useProject } from "../app/project";
import { setParamValue } from "../core/sourceEdit";
import { StatusIcon, Icon } from "./icons";
import { CountUp, Segmented } from "./common";
import type { CheckItem, CheckReport } from "../core/checks";
import type { Model } from "../core/model";
import { PROCESSES } from "../mfg/profiles";
import type { FixOption } from "../core/feasibility";
import { fmtNum } from "../lang/values";
import { useChatDraft } from "./chatDraft";
import { CheckFix, FixAction, ManufacturingCard } from "./ManufacturingCard";
import { useChat, sendMessage } from "../ai/chat";
import { openSpot } from "../app/spot";
import { useApiKey } from "./ChatPanel";
import { openAnalysis } from "./AnalysisPanel";
import { TriedFix, triedWords } from "./TriedFix";
import { openOptions } from "../app/ui";
import { formatOption, optionValue, optionsForFinding, type OptionDef } from "../core/options";
import { reduceMotionNow } from "../app/motion";

export const CATEGORY_LABEL: Record<string, string> = {
  brief: "Brief",
  requirement: "Requirements",
  interference: "Interference",
  access: "Tool access",
  motion: "Motion",
  gears: "Gears",
  analysis: "Analysis",
  simulation: "Simulations",
  process: "Manufacturing",
  assembly: "Assembly",
  fit: "Real-world fit",
  vibration: "Vibration",
  knocks: "Drops and heat",
  springs: "Springs, clips and bands",
  build: "Build",
  electrical: "Wiring",
  engineering: "Calculations",
  testing: "Physical tests",
  info: "Needs analysis",
};

const BASIS_LABEL: Record<string, string> = {
  "needs analysis": "analysis",
  geometry: "geometry",
  parameters: "params",
  simulation: "fea",
  "virtual test": "sim",
  calculation: "calc",
  "electrical rules": "wiring rules",
  "physical test": "test",
};

/** The chat message behind "Ask Claude to fix": the check, its process and the suggested fix. */
function fixRequest(i: CheckItem, model: Model | null) {
  const part = i.category === "process" ? model?.parts.find((p) => p.id === i.parts?.[0]) : undefined;
  const how = part?.process ? ` for ${PROCESSES[part.process.id].label}` : "";
  const at = i.at && !/near \(/.test(i.detail) ? ` It is at (${i.at.map((v) => fmtNum(v, 1)).join(", ")})${i.deg !== undefined ? " with the mechanism at that moment" : ""}.` : "";
  return `Fix this ${i.status === "fail" ? "failing check" : "warning"}${how}: ${i.title} (${i.detail}).${at}${i.fix ? ` Suggested fix: ${i.fix}` : ""}${triedWords(i)}`;
}

/** rows drawn with the click that opens the panel (a tall panel's worth); the rest follow a batch at a time when the
 * page is idle, so a design with hundreds of checks opens as fast as one with ten */
const FIRST_ROWS = 24;
const MORE_ROWS = 40;

/** Picks a check (or puts it down): the parts it is about light up in the 3D view, and its line in the code shows. */
function focusItem(i: CheckItem) {
  const same = useView.getState().focusCheck === i.id;
  useView.setState({ focusCheck: same ? null : i.id, focusParts: same ? [] : i.parts ?? [] });
  if (!same && i.span) revealSpan(i.span);
  // a stress result opens on the model
  const fea = /^fea:(.*):(strength|stiffness|notes)$/.exec(i.id);
  if (!same && fea) openAnalysis(fea[1]);
}

/** Where the rows in sight stand, from the top of the list (so scrolling is not a move); only those in `only` if given. */
function rowTops(box: HTMLElement, only?: Map<string, number>): Map<string, number> {
  const top0 = box.getBoundingClientRect().top;
  const h = window.innerHeight;
  const out = new Map<string, number>();
  for (const el of box.querySelectorAll<HTMLElement>(".check-item[data-id]")) {
    const id = el.dataset.id!;
    if (only && !only.has(id)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > h) continue;
    out.set(id, r.top - top0);
  }
  return out;
}

export function ChecksPanel() {
  const report = useDesign((s) => s.report);
  const reportRev = useDesign((s) => s.reportRev);
  const rev = useDesign((s) => s.rev);
  const stage = useDesign((s) => s.stage);
  const checksError = useDesign((s) => s.checksError);
  const [filter, setFilter] = useState<"all" | "issues">("all");
  const stale = reportRev < rev;
  // results that are new to this panel cascade in, one after another (the ones it opened with are just there)
  const seen = useRef<Set<string> | null>(null);
  const order = new Map<string, number>();
  if (seen.current) for (const i of report?.items ?? []) if (!seen.current.has(i.id)) order.set(i.id, order.size);
  useEffect(() => {
    seen.current = new Set((report?.items ?? []).map((i) => i.id));
  }, [report]);

  const groups = useMemo(() => {
    const items = (report?.items ?? []).filter((i) => filter === "all" || i.status === "fail" || i.status === "warn" || i.status === "pending");
    const m = new Map<string, CheckItem[]>();
    for (const i of items) m.set(i.category, [...(m.get(i.category) ?? []), i]);
    return [...m.entries()];
  }, [report, filter]);

  return (
    <div className="checks">
      <div className="checks-summary">
        {report ? (
          <>
            <motion.span key={report.counts.fail ? "fail" : "pass"} className={`chip ${report.counts.fail ? "fail" : "pass"}`} initial={{ scale: 0.85, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: "spring", stiffness: 520, damping: 26 }}>
              {report.counts.fail ? (
                <>
                  <CountUp value={report.counts.fail} /> failing
                </>
              ) : (
                "all hard checks pass"
              )}
            </motion.span>
            <span className="mono dim" style={{ fontSize: 11 }}>
              <CountUp value={report.counts.pass} /> pass · <CountUp value={report.counts.warn} /> warn · <CountUp value={report.counts.info} /> notes
            </span>
          </>
        ) : (
          <span className="mono dim" style={{ fontSize: 11 }}>
            {stage === "idle" ? "No checks yet" : "Building geometry before checking…"}
          </span>
        )}
        {stale && report && (
          <span className="row mono" style={{ fontSize: 11, color: "var(--accent-2)", gap: 6 }}>
            <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} /> updating
          </span>
        )}
        <div className="grow" />
        <Segmented id="checks-filter" value={filter} onChange={setFilter} options={[{ value: "all", label: "All" }, { value: "issues", label: "Issues" }]} />
      </div>

      {checksError && (
        <div className="banner error" style={{ borderRadius: 0 }}>
          <Icon.Alert size={14} /> The kernel could not finish the checks: {checksError}
        </div>
      )}

      <ConflictCard />
      <ManufacturingCard />

      <CheckList report={report} groups={groups} order={order} stale={stale}>
        {report && groups.length === 0 && (
          <div className="empty-state" style={{ margin: 16 }}>
            {filter === "issues" ? "No issues. Every check passes." : "This design has no checks yet. Add require statements, or ask Claude to add them."}
          </div>
        )}
      </CheckList>
    </div>
  );
}

/**
 * The checks by kind. A long list is drawn a batch at a time after the first rows, each batch when the page is idle
 * (and at a low priority, so it gives way to anything the user does); only the list draws again for a batch, or for a
 * check picked, not the summary and cards above it.
 */
function CheckList({ report, groups, order, stale, children }: { report: CheckReport | null; groups: [string, CheckItem[]][]; order: Map<string, number>; stale: boolean; children?: ReactNode }) {
  const focusCheck = useView((s) => s.focusCheck);
  const total = useMemo(() => groups.reduce((n, [, l]) => n + l.length, 0), [groups]);
  const limit = useProgressive(total, FIRST_ROWS, MORE_ROWS);

  // when new results move rows about, the rows in sight glide from where they were: where they stand is read just
  // before the new results go in (the page is laid out then, so it costs nothing) and again once they are in
  const list = useRef<HTMLDivElement>(null);
  const shownReport = useRef(report);
  const before = useRef<Map<string, number> | null>(null);
  if (report !== shownReport.current) {
    shownReport.current = report;
    before.current = list.current ? rowTops(list.current) : null;
  }
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was?.size || !list.current || reduceMotionNow()) return;
    const now = rowTops(list.current, was);
    for (const [id, top] of now) {
      const dy = was.get(id)! - top;
      if (Math.abs(dy) < 0.5) continue;
      list.current.querySelector<HTMLElement>(`.check-item[data-id="${CSS.escape(id)}"]`)?.animate?.([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    }
  }, [report]);

  let left = limit;
  return (
    <div ref={list} style={{ opacity: stale ? 0.6 : 1, transition: "opacity .2s" }}>
      {groups.map(([cat, items]) => {
        if (left <= 0) return null;
        const drawn = items.length > left ? items.slice(0, left) : items;
        left -= drawn.length;
        return (
          <div key={cat}>
            <div className="tree-group-head" style={{ padding: "10px 14px 4px", cursor: "default" }}>
              {CATEGORY_LABEL[cat] ?? cat} <span className="dim">{items.length}</span>
            </div>
            {drawn.map((i) => (
              <CheckRow key={i.id} item={i} focused={focusCheck === i.id} enter={order.get(i.id)} />
            ))}
          </div>
        );
      })}
      {children}
    </div>
  );
}

/** The option whose value decides this finding (an overlap's clash depth, a supply's margin), when one does. */
/**
 * One check. Drawn plainly: a list of hundreds of animated rows took the robot dog's panel 200 ms to open. A check new
 * to the open panel slides in (one after another when several land), and its mark pops in when its result changes (a
 * failure with a shake); as the panel opens they are simply there.
 */
const CheckRow = memo(function CheckRow({ item: i, focused, enter: enterNow }: { item: CheckItem; focused: boolean; enter: number | undefined }) {
  // a row keeps the entrance it came in with: the next report (often a moment later) must not cut it short
  const entered = useRef(enterNow);
  const enter = entered.current;
  const delay = enter === undefined ? 0 : Math.min(enter, 16) * 0.035;
  return (
    <div
      data-id={i.id}
      className={`check-item ${focused ? "focused" : ""} ${enter !== undefined ? "enter" : ""}`}
      style={delay ? { animationDelay: `${delay}s` } : undefined}
      onClick={() => focusItem(i)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === "Enter" && focusItem(i)}
    >
      <CheckMark status={i.status} enter={enter === undefined ? undefined : delay + 0.05} />
      <div style={{ minWidth: 0 }}>
        <div className="title">
          {i.title}
          {i.level === "soft" && <span className="chip" style={{ marginLeft: 6, height: 16, fontSize: 9.5 }}>soft</span>}
          {i.at && (i.status === "fail" || i.status === "warn") && (
            <span className="check-where" data-tip="Shows where in the 3D view">
              <Icon.Pin size={11} />
              {i.figure && <span className="mono">{i.figure}</span>}
            </span>
          )}
        </div>
        <div className="detail">{i.detail}</div>
        {i.fix && <CheckFix item={i} />}
        {focused && (i.status === "fail" || i.status === "warn") && <TriedFix item={i} />}
        {i.category === "requirement" && i.uses && (
          <div className="row" style={{ gap: 4, marginTop: 3, flexWrap: "wrap" }}>
            {i.uses.map((u) => (
              <span key={u} className="chip" style={{ height: 16, fontSize: 9.5 }} title="Brief use this requirement checks">
                for {u}
              </span>
            ))}
          </div>
        )}
        {focused && <CheckActions item={i} />}
      </div>
      <div className="basis">{BASIS_LABEL[i.basis] ?? i.basis}</div>
    </div>
  );
});

/** A check's mark: still as the panel opens, popping in when the result changes while it is open (or with a new row). */
function CheckMark({ status, enter }: { status: CheckItem["status"]; enter: number | undefined }) {
  const first = useRef(status);
  const changed = status !== first.current;
  const pop = changed || enter !== undefined;
  return (
    <span key={changed ? status : "first"} className={`check-mark ${pop ? "pop" : ""} ${pop && status === "fail" ? "shake" : ""}`} style={!changed && enter ? { animationDelay: `${enter}s` } : undefined}>
      <StatusIcon status={status} />
    </span>
  );
}

/** The picked check's buttons: its one-click fix, its limit, and asking Claude. */
function CheckActions({ item: i }: { item: CheckItem }) {
  const busy = useChat((s) => s.busy);
  const hasKey = !!useApiKey();
  const model = useDesign((s) => s.model);
  const bad = i.status === "fail" || i.status === "warn";
  if (!(i.action || (bad && (hasKey || limitFor(i))))) return null;
  return (
    <div className="row" style={{ gap: 4, marginTop: 6, flexWrap: "wrap" }} onClick={(e) => e.stopPropagation()}>
      {i.action && <FixAction action={i.action} />}
      {bad && limitFor(i) && <LimitButton item={i} />}
      {bad && hasKey && (
        <>
          <button className="btn sm" disabled={busy} onClick={() => void sendMessage(fixRequest(i, model), { design: true })}>
            <Icon.Sparkle size={12} /> Ask Claude to fix
          </button>
          {i.parts?.[0] && model?.parts.some((p) => p.id === i.parts![0]) && (
            <button className="btn sm ghost" onClick={() => openSpot({ partId: i.parts![0], label: model.parts.find((p) => p.id === i.parts![0])!.label })}>
              <Icon.Pin size={12} /> Talk about it
            </button>
          )}
        </>
      )}
    </div>
  );
}

function limitFor(i: CheckItem): OptionDef | undefined {
  const found = optionsForFinding(i.id);
  return found.find((d) => d.group === "limits") ?? found[0];
}

/** Opens the Options window at the value that decides the finding, with what it is now. */
function LimitButton({ item }: { item: CheckItem }) {
  const model = useDesign((s) => s.model);
  const d = limitFor(item)!;
  return (
    <button className="btn sm ghost" onClick={() => openOptions(d.group, d.id)} data-tip={`${d.label}: ${d.defaultText && !model?.options?.values[d.id] ? d.defaultText : formatOption(d, optionValue(model?.options, d.id))}. Change it for this design or as your default.`}>
      <Icon.Sliders size={12} /> {d.group === "limits" ? "Check limit" : d.group === "fits" ? "Print gaps" : d.group === "screws" ? "Screw rules" : "Tolerances"}
    </button>
  );
}

function ConflictCard() {
  const conflict = useDesign((s) => s.conflict);
  const state = useDesign((s) => s.conflictState);
  const hold = useDesign((s) => s.hold);
  const setDraft = useChatDraft((s) => s.set);
  if (state === "idle") return null;
  if (state === "solving" && !conflict)
    return (
      <div className="conflict">
        <div className="row">
          <div className="spinner" /> <span>Hard requirements conflict. Searching for the smallest parameter changes…</span>
        </div>
      </div>
    );
  if (!conflict) return null;
  const fixedSource = (o: FixOption) => {
    // always from the real design, even while a fix is being previewed
    const source = realSource();
    const m = evaluateOnly(source);
    let src = source;
    // apply from the end of the file backwards so spans stay valid
    const changes = [...o.changes].sort((a, b) => {
      const pa = m.params.find((p) => p.name === a.param)?.valueSpan.start ?? 0;
      const pb = m.params.find((p) => p.name === b.param)?.valueSpan.start ?? 0;
      return pb - pa;
    });
    for (const c of changes) {
      const p = m.params.find((q) => q.name === c.param);
      if (p) src = setParamValue(src, p, c.to);
    }
    return src;
  };
  const apply = (o: FixOption) => commitSource(fixedSource(o), "you", `Applied fix: ${o.summary}`);
  const toggleHold = (name: string) => setHold(hold.includes(name) ? hold.filter((h) => h !== name) : [...hold, name]);
  const candidates = [...new Set([...conflict.adjustable, ...hold])];
  return (
    <motion.div className={`conflict ${conflict.infeasible ? "infeasible" : ""}`} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <span style={{ color: conflict.infeasible ? "var(--fail)" : "var(--warn)", marginTop: 1 }}>
          <Icon.Alert size={16} />
        </span>
        <div className="grow">
          <div style={{ fontWeight: 600 }}>{conflict.infeasible ? "These requirements cannot all be met" : "Requirements conflict"}</div>
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            {conflict.failing.map((f) => `${f.label} (${f.detail})`).join(" · ")}
          </div>
        </div>
        {state === "solving" && <div className="spinner" />}
      </div>
      {conflict.infeasible ? (
        <div style={{ fontSize: 12.5, marginTop: 10 }} className="muted">
          No change to the adjustable parameters satisfies every hard requirement. Relax a requirement, release a held value, or change the concept.
        </div>
      ) : (
        conflict.options.map((o, i) => (
          <div key={i} className="fix-option">
            <span className="chip accent">{i === 0 ? "gentlest" : `option ${i + 1}`}</span>
            <span className="grow" style={{ minWidth: 0 }}>
              {o.changes.map((c) => (
                <span key={c.param} style={{ marginRight: 10 }}>
                  {c.param} <span className="dim">{fmtNum(c.from)}</span> → <span style={{ color: "var(--accent-2)" }}>{fmtNum(c.to)}</span>
                </span>
              ))}
            </span>
            <FixPreviewButton index={i} label={o.summary} source={() => fixedSource(o)} apply={() => apply(o)} />
            <button className="btn sm primary" onClick={() => apply(o)}>
              Apply
            </button>
          </div>
        ))
      )}
      {candidates.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div className="field-label" style={{ marginBottom: 4 }}>
            Keep fixed
          </div>
          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
            {candidates.map((n) => (
              <button key={n} className={`chip ${hold.includes(n) ? "accent" : ""}`} style={{ cursor: "pointer" }} onClick={() => toggleHold(n)} aria-pressed={hold.includes(n)}>
                {hold.includes(n) ? <Icon.Lock size={10} /> : null} {n}
              </button>
            ))}
          </div>
        </div>
      )}
      <button className="btn sm ghost" style={{ marginTop: 8 }} onClick={() => setDraft(`The requirements conflict (${conflict.failing.map((f) => f.label).join(", ")}). What are my options?`)}>
        <Icon.Sparkle size={13} /> Ask Claude for other options
      </button>
    </motion.div>
  );
}

/** Show a proposed fix in the 3D view before applying it. */
function FixPreviewButton({ index, label, source, apply }: { index: number; label: string; source: () => string; apply: () => void }) {
  const key = `fix:${index}`;
  const showing = useProject((s) => s.preview?.key === key);
  // while Claude works it edits the real design, so a preview would only flash
  const busy = useChat((s) => s.busy);
  return (
    <button className={`btn sm ${showing ? "" : "ghost"}`} aria-pressed={showing} disabled={busy && !showing} onClick={() => (showing ? endPreview(key) : previewSource({ key, label: `Fix: ${label}`, apply }, source()))}>
      <Icon.Eye size={12} /> {showing ? "Stop" : "Preview"}
    </button>
  );
}
