import { useEffect, useState } from "react";
import { projectBranches, openBranch, branchVersions, createBranch, switchBranch, commitSource, flushPending, useProject } from "../../app/project";
import { compareWith, stopComparing } from "../../app/compare";
import { useSettings } from "../../app/settings";
import { designStats, massText } from "../../app/designStats";
import { toast } from "../../app/ui";
import { nextBranchName } from "../../core/branches";
import { partChanges } from "../../core/changes";
import { meshes, trialReport, useDesign } from "../../core/engine";
import { samples, paramUnit, type Choice } from "../../core/buildChoices";
import type { Model, EvalParam } from "../../core/model";
import { dfaFor } from "../../mfg/dfaRuntime";
import { bomRows, bomTotal } from "../../persist/files";
import { showLab } from "./session";

type Candidate = Choice & { branch?: string };
export function Iterations({ model, source, staged }: { model: Model; source: string; staged?: Choice }) {
  const params = model.params.filter((p) => paramUnit(p));
  const branches = projectBranches().filter((b) => b.id !== openBranch());
  const versions = branchVersions()
    .filter((v) => v.source !== source)
    .reverse();
  const [id, pick] = useState(
    staged
      ? "staged"
      : params.length
        ? "param:" + params[0].name
        : branches.length
          ? "branch:" + branches[0].id
          : versions.length
            ? "version:" + versions[0].id
            : "",
  );
  const param = params.find((p) => id === "param:" + p.name),
    branch = branches.find((b) => id === "branch:" + b.id),
    version = versions.find((v) => id === "version:" + v.id);
  const [batch, run] = useState<Candidate[]>(staged ? [staged] : []);
  const candidate: Candidate | undefined = branch
    ? { label: branch.name, source: branch.head, branch: branch.id }
    : version
      ? { label: version.message || "Previous version", source: version.source }
      : id === "staged"
        ? staged
        : undefined;
  return (
    <div className="kp-scroll">
      <h3>Compare iterations</h3>
      {id ? (
        <>
          <div className="kp-line">
            <label className="kp-select">
              Alternative
              <select
                value={id}
                onChange={(e) => {
                  pick(e.target.value);
                  run([]);
                }}
              >
                {staged && <option value="staged">{staged.label}</option>}
                {params.length > 0 && (
                  <optgroup label="Parameter range">
                    {params.map((p) => (
                      <option key={p.name} value={"param:" + p.name}>
                        {p.name} · {p.text}
                      </option>
                    ))}
                  </optgroup>
                )}
                {branches.length > 0 && (
                  <optgroup label="Project branches">
                    {branches.map((b) => (
                      <option key={b.id} value={"branch:" + b.id}>
                        {b.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {versions.length > 0 && (
                  <optgroup label="Earlier versions">
                    {versions.map((v) => (
                      <option key={v.id} value={"version:" + v.id}>
                        {new Date(v.ts).toLocaleString()} · {v.message}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            {param && <Range key={param.name} p={param} source={source} run={run} />}
            {candidate && (
              <button className="btn primary" onClick={() => run([candidate])}>
                Check versions
              </button>
            )}
          </div>
          <p>
            Trials check geometry, manufacturing, fit and available motion checks. Assembly times and purchase costs are estimates. Run cable routing,
            simulations and structural studies on the chosen iteration.
          </p>
          {batch.length > 0 && <Results batch={batch} source={source} model={model} />}
        </>
      ) : (
        <p>Try a different part, save another version or expose an unlocked numeric parameter to compare designs.</p>
      )}
    </div>
  );
}
function Range({ p, source, run }: { p: EvalParam; source: string; run: (choices: Choice[]) => void }) {
  const { unit, scale } = paramUnit(p)!;
  const val = Number(p.value),
    pad = Math.abs(val) * 0.2 || scale;
  const [from, low] = useState(String(+((p.min ?? val - pad) / scale).toFixed(5))),
    [to, high] = useState(String(+((p.max ?? val + pad) / scale).toFixed(5))),
    [n, set] = useState(3);
  const trials = from && to ? samples(source, p, +from, +to, n) : [];
  return (
    <>
      <label>
        From {unit}
        <input
          aria-label="From"
          type="number"
          step="any"
          value={from}
          onChange={(e) => {
            low(e.target.value);
            run([]);
          }}
        />
      </label>
      <label>
        To {unit}
        <input
          aria-label="To"
          type="number"
          step="any"
          value={to}
          onChange={(e) => {
            high(e.target.value);
            run([]);
          }}
        />
      </label>
      <label>
        Samples
        <select
          value={n}
          onChange={(e) => {
            set(+e.target.value);
            run([]);
          }}
        >
          {[2, 3, 4, 5, 6].map((i) => (
            <option key={i}>{i}</option>
          ))}
        </select>
      </label>
      <button className="btn primary" disabled={!trials.length} onClick={() => run(trials)}>
        Run comparison
      </button>
      {!trials.length && (
        <p role="alert">
          Enter distinct values between {p.min !== undefined ? p.min / scale : "−∞"} and {p.max !== undefined ? p.max / scale : "∞"} {unit}.
        </p>
      )}
    </>
  );
}

async function assess(c: Candidate, base: Model, have: string[], alive: () => boolean) {
  const trial = await trialReport(c.source, alive);
  if (!trial) return null;
  const { model, report } = trial,
    stats = designStats(model, (h) => meshes.get(h)),
    assembly = dfaFor(model),
    cost = bomTotal(bomRows(model, have));
  const minutes = (s: number) => Math.round(s / 6) / 10;
  const issues = report.items.filter((item) => item.status === "fail" || item.status === "warn");
  return {
    mass: stats.pending ? "Incomplete" : massText(stats.mass),
    items: assembly.counts.items,
    assembly: minutes(assembly.time.low) + "–" + minutes(assembly.time.high) + " min",
    cost,
    issues,
    counts: report.counts,
    changes: partChanges(base, model),
  };
}
type Result = Awaited<ReturnType<typeof assess>>;
function Results({ batch, source, model }: { batch: Candidate[]; source: string; model: Model }) {
  const [rows, show] = useState<Result[]>([]),
    [index, select] = useState(1),
    [error, fail] = useState(""),
    [busy, setBusy] = useState(false);
  const [name, rename] = useState(() => nextBranchName(projectBranches(), "Iteration"));
  const project = useProject((s) => s.current?.id),
    have = useSettings((s) => s.onHand);
  const cases: Candidate[] = [{ label: "Current", source }, ...batch];
  const subject = cases[index],
    data = rows[index];
  useEffect(() => {
    let cancelled = false;
    const alive = () => !cancelled && useProject.getState().current?.id === project && useDesign.getState().source === source;
    show([]);
    select(1);
    fail("");
    void (async () => {
      for (const c of [{ label: "Current", source }, ...batch]) {
        if (!alive()) return;
        let result: Result = null;
        try {
          result = await assess(c, model, have, alive);
        } catch {
          /* Incomplete row, continue with the other trials. */
        }
        if (!alive()) return;
        show((prev) => [...prev, result]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, model, batch, project, have]);
  const complete = rows.length === cases.length;
  async function keep() {
    if (!data || busy || !complete || useProject.getState().current?.id !== project || useDesign.getState().source !== source) return;
    setBusy(true);
    try {
      if (subject.branch && projectBranches().find((b) => b.id === subject.branch)?.head !== subject.source)
        return fail("This iteration has changed. Check it again.");
      const why = subject.branch ? await switchBranch(subject.branch) : await createBranch(name);
      if (why) return fail(why);
      stopComparing();
      if (!subject.branch) {
        if (useDesign.getState().source !== source || project !== useProject.getState().current?.id)
          return fail("The project changed. The trial was not applied.");
        commitSource(subject.source, "you", "Selected " + subject.label);
      }
      await flushPending();
      if (useProject.getState().save === "error") return fail(useProject.getState().saveError);
      showLab(null);
      toast({
        kind: "success",
        title: subject.branch ? "Opened " + subject.label : "Created " + name,
        detail: "The previous branch is still available under Iterations.",
      });
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  const existing = new Set(rows[0]?.issues.map((x) => x.status + " " + x.id));
  return (
    <>
      <div className="kp-table">
        <table>
          <thead>
            <tr>
              <th>Design</th>
              <th>Items</th>
              <th>Mass</th>
              <th>Assembly</th>
              <th>Buy · USD</th>
              <th>Checks</th>
            </tr>
          </thead>
          <tbody>
            {cases.map((c, i) => {
              const r = rows[i];
              return (
                <tr key={i} aria-selected={i === index}>
                  <td>
                    {i ? (
                      <button className="btn sm" aria-pressed={i === index} onClick={() => select(i)}>
                        {c.label}
                      </button>
                    ) : (
                      c.label
                    )}
                  </td>
                  {r ? (
                    <>
                      <td>{r.items}</td>
                      <td>{r.mass}</td>
                      <td>{r.assembly}</td>
                      <td>
                        {"$" + r.cost.total.toFixed(2)}
                        {r.cost.unpriced ? " + " + r.cost.unpriced + " unpriced" : ""}
                      </td>
                      <td>
                        {r.counts.fail} fail · {r.counts.warn} warn{r.counts.pending ? " · " + r.counts.pending + " pending" : ""}
                      </td>
                    </>
                  ) : (
                    <td colSpan={5}>{r === null ? "Unable to build or check" : i === rows.length ? "Checking…" : "Queued"}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {data && subject && (
        <>
          <footer>
            <strong>{subject.label}</strong>
            <button
              className="btn"
              onClick={() => {
                compareWith({ kind: "design", source: subject.source, label: subject.label });
                showLab(null);
              }}
            >
              Compare in 3D
            </button>
          </footer>
          <p>
            {data.changes.length} solids changed
            {data.changes.length
              ? " · " +
                data.changes
                  .slice(0, 6)
                  .map((p) => p.label + " " + p.kind)
                  .join(", ")
              : ""}
          </p>
          {!!data.issues.length && (
            <details open={data.issues.some((x) => !existing.has(x.status + " " + x.id))}>
              <summary>Review {data.issues.length} findings</summary>
              {data.issues.map((issue, i) => (
                <p key={i}>
                  <strong>
                    {existing.has(issue.status + " " + issue.id) ? "" : "New "}
                    {issue.status} · {issue.title}
                  </strong>{" "}
                  {issue.detail}
                </p>
              ))}
            </details>
          )}
          <footer>
            <p>Keeping an iteration preserves the current branch. Check any failures before building.</p>
            <div className="kp-line">
              {!subject.branch && (
                <label>
                  Iteration name
                  <input value={name} onChange={(e) => rename(e.target.value)} />
                </label>
              )}
              <button
                className="btn primary"
                disabled={busy || !complete || (!subject.branch && (!name.trim() || subject.source === source))}
                onClick={() => void keep()}
              >
                {subject.branch ? "Open iteration" : "Keep as iteration"}
              </button>
            </div>
          </footer>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
