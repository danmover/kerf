// Settings → Simulation → Verification: the published benchmarks Kerf's solvers are held to, each with Kerf's answer
// next to the published one, how far off it is, and the bands it is judged by. The answers shown are those recorded
// on today's solvers (CI solves them again on every change); "Solve them again" solves them on this computer.

import { useEffect, useRef, useState } from "react";
import { CASES, SOLVER_NAMES, type VerifyCase, type VerifySolver } from "../analysis/verify/cases";
import { bandsOf, errorText, errors, standing, type Recorded, type Standing } from "../analysis/verify/score";
import recordedJson from "../analysis/verify/recorded.json";
import { solveCases } from "../analysis/verifyRuntime";
import { Icon } from "./icons";

const recorded = recordedJson as Recorded;

type Fresh = Record<string, { values?: number[]; size?: string; seconds?: number; error?: string }>;

const pct = (x: number) => `${+(x * 100).toFixed(2)}%`;

function num(v: number): string {
  const a = Math.abs(v);
  if (a >= 1000) return Math.round(v).toLocaleString("en");
  if (a >= 100) return v.toFixed(1);
  return v.toPrecision(4);
}

function chip(c: VerifyCase, s: Standing, values?: number[]): { cls: string; text: string } {
  switch (s) {
    case "target":
      return { cls: "chip pass", text: `within ${pct(c.target)}` };
    case "plan":
      return { cls: "chip pass", text: `within the plan's ${pct(c.plan)}` };
    case "outside": {
      const e = values ? Math.max(...errors(c, values).map((x, i) => x / bandsOf(c, i).plan)) : 0;
      return { cls: "chip warn", text: e > 0 ? `outside the plan's ${pct(c.plan)}` : "outside its band" };
    }
    case "pending":
      return { cls: "chip", text: c.pending ? `with stage ${c.pending.stage}` : "not yet" };
  }
}

function CaseRow({ c, fresh }: { c: VerifyCase; fresh?: Fresh[string] }) {
  const rec = recorded.cases[c.id];
  const values = fresh?.values ?? rec?.values;
  const s = standing(c, values);
  const ch = chip(c, s, values);
  const e = values ? errors(c, values) : null;
  return (
    <div className="setting verify-case">
      <div className="grow">
        <div className="t">{c.title}</div>
        <div className="d">{c.setup}</div>
        <div className="d verify-source">{c.source}</div>
        {c.pending && (
          <div className="d">
            Comes with stage {c.pending.stage}: {c.pending.why}
          </div>
        )}
        {fresh?.error && <div className="d verify-error">Could not solve it here: {fresh.error}</div>}
      </div>
      <div className="verify-answers">
        <span className={ch.cls}>{ch.text}</span>
        <table className="verify-table">
          <thead>
            <tr>
              <th />
              <th scope="col">Kerf</th>
              <th scope="col">published</th>
              <th scope="col">off by</th>
            </tr>
          </thead>
          <tbody>
            {c.quantities.map((q, i) => (
              <tr key={q.name}>
                <th scope="row">{q.name}</th>
                <td>{values ? `${num(values[i])}${q.unit ? ` ${q.unit}` : ""}` : "–"}</td>
                <td className="muted">{q.absolute ? "none" : `${num(q.reference)}${q.unit ? ` ${q.unit}` : ""}`}</td>
                <td className={e && e[i] > bandsOf(c, i).plan ? "verify-off" : "muted"}>
                  {e ? errorText(c, i, e[i]) : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {values && <div className="verify-size muted">{fresh?.values ? `solved here on ${fresh.size} in ${fresh.seconds!.toFixed(1)} s` : rec?.size}</div>}
      </div>
    </div>
  );
}

export function VerifySection() {
  const [fresh, setFresh] = useState<Fresh>({});
  const [running, setRunning] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const runnable = CASES.filter((c) => c.run);
  const start = () => {
    setFresh({});
    setRunning(runnable[0].id);
    stop.current = solveCases(
      runnable.map((c) => c.id),
      (m) => {
        if (m.type === "start") setRunning(m.id);
        else if (m.type === "done") setFresh((f) => ({ ...f, [m.id]: { values: m.values, size: m.size, seconds: m.seconds } }));
        else if (m.type === "error" && m.id) setFresh((f) => ({ ...f, [m.id]: { error: m.message } }));
        else if (m.type === "end") {
          setRunning(null);
          stop.current = null;
        }
      },
    );
  };
  const cancel = () => {
    stop.current?.();
    stop.current = null;
    setRunning(null);
  };
  const counts = { target: 0, plan: 0, outside: 0, pending: 0 };
  for (const c of CASES) counts[standing(c, fresh[c.id]?.values ?? recorded.cases[c.id]?.values)]++;
  const groups = [...new Set(CASES.map((c) => c.solver))] as VerifySolver[];
  const at = runnable.findIndex((c) => c.id === running);
  return (
    <section style={{ marginBottom: 18 }}>
      <div className="section-label" style={{ marginTop: 0 }}>
        Verification
      </div>
      <div className="setting">
        <div className="grow">
          <div className="t">Published benchmarks, solved by Kerf</div>
          <div className="d">
            Each solver is held to problems with known answers: Kerf's answer sits next to the published one, with how far off it is. The bands are the plan's, and a tighter target for this stage. Every change to Kerf solves them again, and one that makes an answer worse is not let in. {counts.target + counts.plan} of {CASES.length - counts.pending} answered within their band
            {counts.pending ? `; ${counts.pending} more come with the solvers they need` : ""}.
            {recorded.at && ` Answers recorded ${recorded.at}.`}
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {running ? (
            <button className="btn sm danger" onClick={cancel}>
              <Icon.Stop size={12} /> Stop
            </button>
          ) : (
            <button className="btn sm" onClick={start}>
              <Icon.Refresh size={12} /> Solve them again
            </button>
          )}
        </div>
      </div>
      {running && (
        <div className="help" role="status">
          Solving {at + 1} of {runnable.length}: {runnable[at]?.title}
        </div>
      )}
      {groups.map((g) => (
        <div key={g}>
          <div className="verify-group">{SOLVER_NAMES[g]}</div>
          {CASES.filter((c) => c.solver === g).map((c) => (
            <CaseRow key={c.id} c={c} fresh={fresh[c.id]} />
          ))}
        </div>
      ))}
    </section>
  );
}
