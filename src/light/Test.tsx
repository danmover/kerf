// The Test room: plain questions on the left, the open one's answer on the right with what to look at. "Not tested"
// is as plain as a failure. Findings light up their parts on the model.

import { useEffect, useMemo, type CSSProperties } from "react";
import { useDesign } from "../core/engine";
import type { CheckItem } from "../core/checks";
import { useView } from "../app/view";
import { askClaude } from "../ui/chatDraft";
import { Li } from "./icons";
import { lookAt, lookBack, openSide, useLight } from "./state";
import { inWords } from "./parts";
import type { TestRow } from "./questions";
import { useTestRows } from "./Top";

const tone = (r: TestRow) => (r.answer === "no" ? "no" : r.answer === "not-tested" ? "open" : r.findings.length ? "warn" : "ok");
const icon = { no: "octagon-x", open: "circle-dashed", warn: "triangle-alert", ok: "check" } as const;

export function TestRoom() {
  const rows = useTestRows();
  const model = useDesign((s) => s.model);
  const say = useMemo(() => inWords(model?.parts ?? []), [model]);
  const open = useLight((s) => s.question);
  const side = useLight((s) => s.side);
  // the question that most needs an answer is open when the room is entered
  const first = rows.find((r) => r.answer === "no") ?? rows.find((r) => r.findings.length) ?? rows.find((r) => r.answer === "not-tested") ?? rows[0];
  const row = rows.find((r) => r.id === open) ?? first;
  useEffect(() => {
    useLight.setState((s) => (s.question ? s : { question: first.id }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const look = (r: TestRow) => {
    useLight.setState({ question: r.id });
    lookBack();
    useView.setState({ focusCheck: null, focusParts: [], selected: [] });
  };
  return (
    <>
      <section className="kl-p l kl-panel kl-glass" aria-label="Questions">
        <h2>
          Questions <button onClick={() => openSide("checks")}>every check</button>
        </h2>
        <div className="kl-stag">
          {rows.map((r, i) => (
            <button key={r.id} className={`kl-item kl-q ${tone(r)} ${row.id === r.id ? "on" : ""}`} style={{ "--n": i } as CSSProperties} onClick={() => look(r)}>
              {r.running ? <i className="kl-spin" /> : <Li key={tone(r)} n={icon[tone(r)]} size={17} />}
              <b>{r.question}</b>
              <small>{r.answer === "not-tested" ? `Not tested. ${say(r.why)}` : say(r.why)}</small>
            </button>
          ))}
        </div>
      </section>
      {!side && <Answer key={row.id} row={row} />}
    </>
  );
}

const SAY = { no: "Not yet", open: "Not tested", warn: "Yes, but look at this", ok: "Yes" } as const;

function Answer({ row }: { row: TestRow }) {
  const focus = useView((s) => s.focusCheck);
  const model = useDesign((s) => s.model);
  const FEW = 6;
  const show = row.findings.slice(0, FEW);
  const names = useMemo(() => new Map((model?.parts ?? []).map((p) => [p.id, p.label.replace(/\s*#\d+$/, "").replace(/:\s.*$/, "")])), [model]);
  const see = (i: CheckItem) => {
    const off = focus === i.id;
    useView.setState({ focusCheck: off ? null : i.id, focusParts: off ? [] : (i.parts ?? []) });
    if (off) lookBack();
    else if (i.parts?.length) lookAt(i.parts);
  };
  const say = useMemo(() => inWords(model?.parts ?? []), [model]);
  const open = show.find((i) => i.id === focus);
  return (
    <section className={`kl-p r kl-panel kl-glass kl-answer ${tone(row)}`} aria-label={row.question}>
      <h3>{SAY[tone(row)]}</h3>
      <p className="kl-sub">
        {row.question} {row.tested > 0 ? `${row.tested} check${row.tested === 1 ? "" : "s"}, ${row.sure === "calculated" ? "worked out" : "a rough estimate"}.` : `${row.why}.`}
      </p>
      <div className="kl-stag kl-finds">
        {show.map((i, k) => (
          <button key={i.id} className={`kl-find ${i.status} ${focus === i.id ? "on" : ""}`} style={{ "--n": k } as CSSProperties} aria-pressed={focus === i.id} onClick={() => see(i)}>
            <b>{say(i.title)}</b>
            {i.figure && <u>{i.figure}</u>}
            {focus === i.id && (
              <small>
                {say(i.detail)}
                {i.fix ? ` ${say(i.fix)}` : ""}
              </small>
            )}
            {focus !== i.id && !!i.parts?.length && <small>{[...new Set(i.parts.map((p) => names.get(p) ?? p))].slice(0, 2).join(", ")}</small>}
          </button>
        ))}
      </div>
      {row.findings.length > FEW && (
        <button className="kl-link" onClick={() => openSide("checks")}>
          {row.findings.length - FEW} more
        </button>
      )}
      <div className="kl-row">
        {row.findings.length > 0 && (
          <button className="kl-b pri" onClick={() => askClaude(open ? `Fix this: ${open.title}. ${open.detail}` : `Fix what is wrong with "${row.question}": ${show.map((i) => i.title).join("; ")}.`)}>
            {open ? "Fix this" : "Fix these"}
          </button>
        )}
        {(row.id === "load" || row.answer === "not-tested") && (
          <button className="kl-b" onClick={() => openSide(row.id === "asked" ? "brief" : row.id === "load" ? "analysis" : "checks")}>
            {row.id === "asked" ? "Say what it has to do" : row.id === "load" ? "Set up a load" : "See the checks"}
          </button>
        )}
      </div>
    </section>
  );
}
