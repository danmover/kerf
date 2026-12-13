import { useState, useRef, useEffect, useMemo } from "react";
import { useDesign } from "../../core/engine";
import { structuralInput } from "../../analysis/runtime";
import { sweepForce, type SweepStudy, type Comparison, type SweepRow, type SweepSeries } from "../../analysis/fe/sweepRequest";
import { download } from "../../persist/files";
import { MyWorkspace, StartupChoice } from "./MyWorkspace";
import { LAB_LABELS, showLab, useLab } from "./session";
import { benchmarkStudy, runWorker } from "./benchmark";
import { BuildGuide } from "./BuildGuide";
import { Connections } from "./Connections";
import "./lab.css";
import { BuildPlanner } from "./BuildPlanner";
import { referenceChecks } from "./referenceChecks";

export function Lab() {
  const panel = useLab((s) => s.panel);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (!d || !panel) return;
    d.showModal();
    return () => d.close();
  }, [panel]);
  if (!panel) return null;
  return (
    <dialog
      ref={dialog}
      className={"kl " + (panel === "guide" || panel === "connections" ? "kl-guide" : panel === "planner" ? "kl-planner" : "")}
      aria-label="Kerf Lab"
      onCancel={() => showLab(null)}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="kl-head">
        <div>
          <div className="kl-eyebrow">KERF / LAB</div>
          <h2>
            {
              { ...LAB_LABELS, workspace: "My workspace", benchmark: "Performance on this computer" }[
                panel
              ]
            }
          </h2>
        </div>
        <div className="grow" />
        <button className="btn" onClick={() => showLab(null)} aria-label="Close lab">
          Close
        </button>
      </div>
      {panel === "workspace" ? (
        <MyWorkspace />
      ) : panel === "planner" ? (
        <BuildPlanner />
      ) : panel === "connections" ? (
        <Connections />
      ) : panel === "guide" ? (
        <BuildGuide />
      ) : (
        <Experiment key={panel} compare={panel === "benchmark"} />
      )}
    </dialog>
  );
}
const elapsed = (ms: number) => (ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s");
const iters = (s: SweepSeries) => s.rows.reduce((a, r) => a + r.iterations, 0);
const pct = (x: number) => (x * 100).toPrecision(3) + "%";
function Metric({ title, before, after, children }: { title: string; before: number; after: number; children: React.ReactNode }) {
  const max = Math.max(before, after, 0.1);
  return (
    <div className="kl-metric">
      <div className="kl-row">
        <b>{title}</b>
        <strong>{after > 0 ? (before / after).toFixed(2) + "×" : "—"}</strong>
      </div>
      {[before, after].map((ms, i) => (
        <div className="kl-bar" key={i}>
          {i ? "Lab" : "Original"}
          <span style={{ width: (ms / max) * 100 + "%" }} />
          {elapsed(ms)}
        </div>
      ))}
      <div className="kl-sub">{children}</div>
    </div>
  );
}

function Results({ report }: { report: Comparison }) {
  const { reference, result, motion } = report;
  if (!reference || !motion) return null;
  const diff = Math.max(...result.rows.map((r, i) => Math.abs(r.displacement - reference.rows[i].displacement)));
  const matched = result.rows.filter((r, i) => r.verdict === reference.rows[i].verdict).length;
  const first = result.rows[0];
  return (
    <>
      <div className="kl-grid">
        <Metric title="Hinge · 60,000 steps" before={motion.before.ms} after={motion.after.ms}>
          Energy drift {pct(motion.before.drift)} → {pct(motion.after.drift)}
          <br />
          Anchor gap {motion.before.gap.toFixed(3)} → {motion.after.gap.toFixed(3)} mm
        </Metric>
        <Metric title="Bracket · 20 loads" before={reference.ms} after={result.ms}>
          {iters(reference)} → {iters(result)} solver iterations
          <br />
          {first.rust ? "Rust / WebAssembly" : "TypeScript"} · {first.threads} {first.threads === 1 ? "thread" : "threads"}
        </Metric>
      </div>
      <div className="kl-notice" data-flag={matched !== result.rows.length || diff > 1e-5 || !motion.after.fast || motion.after.drift > 0.001}>
        <b>
          {matched}/{result.rows.length} verdicts match
        </b>{" "}
        · Largest deflection difference {diff.toExponential(2)} mm
        {!motion.after.fast || motion.after.drift > 0.001 ? <div>Review the hinge benchmark.</div> : null}
      </div>
    </>
  );
}

function LoadPlot({
  rows,
  index,
  pick,
  limit,
  kg,
  disabled,
}: {
  rows: SweepRow[];
  index: number;
  pick: (i: number) => void;
  limit?: number;
  kg: boolean;
  disabled: boolean;
}) {
  const current = rows[index];
  const force = (r: SweepRow) => (r.force / (kg ? 9.81 : 1)).toFixed(kg ? 1 : 2) + (kg ? " kg" : " N");
  const max = Math.max(0.000001, limit ?? 0, ...rows.map((r) => r.displacement));
  const x = (i: number) => 15 + (610 * i) / Math.max(1, rows.length - 1);
  const y = (d: number) => 119 - (103 * d) / max;
  const failed = rows.find((r) => r.verdict === "fail");
  return (
    <div className="kl-plot">
      <div className="kl-row">
        <b>Deflection · mm</b>
        <span className="kl-sub">{failed ? "First failed sample at " + force(failed) : "No failed samples"}</span>
      </div>
      <svg viewBox="0 0 640 145" role="img" aria-label="Predicted deflection by load">
        {[0, 0.25, 0.5, 0.75, 1].map((t) => (
          <line key={t} x1="15" x2="625" y1={y(max * t)} y2={y(max * t)} stroke="var(--line)" />
        ))}
        {limit !== undefined && (
          <>
            <line x1="15" x2="625" y1={y(limit)} y2={y(limit)} stroke="var(--warn)" strokeDasharray="4 4" />
            <text x="15" y={y(limit) - 5}>
              {limit} mm limit
            </text>
          </>
        )}
        <polyline points={rows.map((r, i) => x(i) + "," + y(r.displacement)).join(" ")} fill="none" stroke="var(--accent-2)" strokeWidth="2" />
        <line x1={x(index)} x2={x(index)} y1={y(current.displacement)} y2="119" stroke="var(--text-2)" strokeDasharray="3 3" />
        {rows.map((r, i) => (
          <g key={i} onClick={() => !disabled && pick(i)} style={{ cursor: "pointer" }}>
            <circle
              cx={x(i)}
              cy={y(r.displacement)}
              r={i === index ? 6 : 3.8}
              fill={`var(--${r.verdict})`}
              stroke={i === index ? "var(--text)" : "var(--bg-1)"}
              strokeWidth={2}
            />
            <circle cx={x(i)} cy={y(r.displacement)} r="12" fill="transparent" />
            <title>
              {force(r)} · {r.verdict}
            </title>
          </g>
        ))}
        <text x="15" y="139">
          {force(rows[0])}
        </text>
        <text x="625" y="139" textAnchor="end">
          {force(rows[rows.length - 1])}
        </text>
      </svg>
      <input type="range" disabled={disabled} min={0} max={rows.length - 1} value={index} aria-label="Inspect a load" onChange={(e) => pick(+e.target.value)} />
      <div className="kl-stats">
        {[
          ["Load", force(current)],
          ["Deflection", current.displacement.toFixed(4) + " mm"],
          ["Peak stress", current.stress.toFixed(2) + " MPa"],
          ["Min. safety", current.safety.toFixed(2)],
        ].map(([name, value]) => (
          <div key={name}>
            {name}
            <b>{value}</b>
          </div>
        ))}
        <b style={{ color: `var(--${current.verdict})` }}>{current.verdict.toUpperCase()}</b>
      </div>
      {!!current.warnings.length && (
        <details>
          <summary>{current.warnings.length} analysis notes</summary>
          {current.warnings.map((w, i) => (
            <p key={i}>{w}</p>
          ))}
        </details>
      )}
    </div>
  );
}

function Experiment({ compare }: { compare: boolean }) {
  const fixtures = useMemo(() => (compare ? referenceChecks() : []), [compare]);
  const passed = fixtures.filter((c) => c.pass).length;
  const model = useDesign((s) => s.model),
    rev = useDesign((s) => s.rev),
    meshVersion = useDesign((s) => s.meshVersion);
  const [studyIndex, select] = useState(0);
  const studies = useMemo(() => (compare ? [] : (model?.analyses.filter((a) => a.kind === "structural") ?? [])), [model, compare]);
  const study = studies[studyIndex];
  const prepared = useMemo(
    () =>
      study && model
        ? structuralInput(
            study,
            model.parts.filter((p) => study.parts.includes(p.name)),
            false,
            useDesign.getState().buildErrors,
          )
        : undefined,
    [model, study, meshVersion],
  );
  const original = prepared?.input && sweepForce(prepared.input);
  const [low, setLow] = useState(50),
    [high, setHigh] = useState(150),
    [count, setCount] = useState(11);
  const [status, setStatus] = useState(""),
    [frac, progress] = useState(0),
    [error, setError] = useState("");
  const [data, save] = useState<{ report: Comparison; study: SweepStudy; rev: number; time: string } | null>(null);
  const [check, checked] = useState<SweepRow | null>(null);
  const [index, setIndex] = useState(0);
  const live = useRef<AbortController | null>(null);
  const choose = (i: number) => {
    setIndex(i);
    checked(null);
  };
  const start = async (single = false) => {
    live.current?.abort();
    const c = new AbortController();
    live.current = c;
    const update = (s: string, n: number) => {
      setStatus(s);
      progress(n);
    };
    setError("");
    checked(null);
    if (!single) save(null);
    update(single ? "Checking selected load" : compare ? "Building the PETG shelf bracket" : "Preparing the model", 0);
    try {
      let sweep: SweepStudy;
      if (single && data) sweep = { ...data.study, low: data.report.result.rows[index].force, count: 1 };
      else if (compare) sweep = await benchmarkStudy(c.signal);
      else if (prepared?.input && original && study && count >= 2)
        sweep = { input: prepared.input, spec: study, low: (original * low) / 100, high: (original * high) / 100, count };
      else throw Error("Choose a supported study and 2 to 40 loads.");
      const report = await runWorker({ sweep, mode: single ? "check" : compare ? "compare" : "sweep" }, c.signal, update);
      if (c.signal.aborted) return;
      if (single) checked(report.result.rows[0]);
      else {
        choose(Math.floor(report.result.rows.length / 2));
        save({ report, study: sweep, rev, time: new Date().toISOString() });
      }
    } catch (e) {
      if (!c.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!c.signal.aborted) setStatus("");
    }
  };
  useEffect(() => {
    const id = compare ? window.setTimeout(() => void start(), 100) : undefined;
    return () => {
      clearTimeout(id);
      live.current?.abort();
    };
  }, [compare]);
  const stale = data && !compare && (data.rev !== rev || data.study.spec !== study);
  const exportReport = () => {
    if (!data) return;
    const payload = {
      build: __BUILD_ID__,
      date: data.time,
      threadsAvailable: navigator.hardwareConcurrency,
      study: data.study.input.label,
      forceUnit: "N",
      displacementUnit: "mm",
      stressUnit: "MPa",
      ...data.report,
      independentCheck: check,
      referenceChecks: compare ? fixtures : undefined,
    };
    download(
      JSON.stringify(payload, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? String(v) : v), 2),
      "Kerf-Lab-" + data.time.slice(0, 10) + ".json",
      "application/json",
    );
  };
  return (
    <>
      <div className="kl-body">
        {compare ? (
          <>
            <div className="kl-sub">60 seconds of pendulum motion and 20 shelf loads from 3 to 12.5 kg. Results stay on this device.</div>
            <details className="kl-notice" data-flag={passed !== fixtures.length} open={passed !== fixtures.length}>
              <summary style={{ cursor: "pointer" }}>
                {passed} of {fixtures.length} reference checks passed · gravity, contact, wiring and power
              </summary>
              {fixtures.map((c) => (
                <div className="kl-row" key={c.name} style={{ color: "var(--text)", marginTop: 8 }}>
                  <span>
                    {c.pass ? "✓" : "Review"} · {c.name}
                  </span>
                  <span>
                    {Number.isFinite(c.value) ? +c.value.toFixed(6) : "Unavailable"} {c.unit} · {c.minimum ? "minimum" : "expected"} {+c.expected.toFixed(6)}{" "}
                    {c.unit}
                  </span>
                </div>
              ))}
              <p>These are small numerical tests. Check your own parts and loads separately.</p>
            </details>
          </>
        ) : (
          <>
            <div className="kl-row kl-options">
              <label>
                Study
                <select
                  value={studyIndex}
                  disabled={!!status}
                  onChange={(e) => {
                    select(+e.target.value);
                    save(null);
                  }}
                >
                  {studies.map((a, i) => (
                    <option value={i} key={i}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
              {(
                [
                  ["From %", low, setLow],
                  ["To %", high, setHigh],
                  ["Loads", count, setCount],
                ] as const
              ).map(([label, n, set]) => (
                <label key={label}>
                  {label}
                  <input
                    type="number"
                    value={n || ""}
                    min={1}
                    max={label === "Loads" ? 40 : undefined}
                    disabled={!!status}
                    onChange={(e) => {
                      set(+e.target.value);
                      save(null);
                    }}
                  />
                </label>
              ))}
            </div>
            <div className="kl-sub">
              {original
                ? `100% is ${original.toFixed(2)} N. Gravity, geometry and supports stay fixed.`
                : prepared?.error ||
                  prepared?.wait ||
                  "Open Wall Shelf Bracket or a static study with one force on a single printed part. Contact, thermal and nonlinear studies use the normal solver."}
            </div>
          </>
        )}
        {status && (
          <div className="kl-running" role="status">
            <div className="kl-row">
              <b>{status}</b>
              <b>{Math.round(frac * 100)}%</b>
            </div>
            <progress max={1} value={frac} />
          </div>
        )}
        {error && (
          <div className="kl-notice" data-flag="true" role="alert">
            {error}
          </div>
        )}
        {stale ? (
          <div className="kl-notice" data-flag="true">
            The design changed. Run a fresh sweep.
          </div>
        ) : (
          data && (
            <>
              <Results report={data.report} />
              <LoadPlot rows={data.report.result.rows} index={index} pick={choose} limit={data.study.input.maxDeflection} kg={compare} disabled={!!status} />
              {check && (
                <div className="kl-notice" data-flag={check.verdict !== data.report.result.rows[index].verdict}>
                  Independent solve · {check.force.toFixed(2)} N · {check.verdict} · {check.displacement.toFixed(5)} mm · {check.iterations} iterations
                </div>
              )}
              <div className="kl-sub">
                {compare ? "One timed run per solver. " : ""}Sampled estimates only. Check the final design and test the part before relying on it.
              </div>
            </>
          )
        )}
      </div>
      <div className="kl-foot">
        {compare && <StartupChoice />}
        {status ? (
          <button
            className="btn"
            onClick={() => {
              live.current?.abort();
              setStatus("");
            }}
          >
            Stop run
          </button>
        ) : (
          <>
            <button className="btn" disabled={!compare && !original} onClick={() => void start()}>
              {compare ? "Run again" : "Run sweep"}
            </button>
            {data && !stale && (
              <>
                <button className="btn" onClick={() => void start(true)}>
                  Check selected load
                </button>
                <div className="grow" />
                <button className="btn primary" onClick={exportReport}>
                  Save results
                </button>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}
