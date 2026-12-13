import { useState, useEffect, useMemo, useRef } from "react";
import qrcode from "qrcode-generator";
import { useDesign, meshOf } from "../../core/engine";
import { useProject } from "../../app/project";
import { useSettings } from "../../app/settings";
import type { Model } from "../../core/model";
import { download } from "../../persist/files";
import { guideSteps, guideKey, readProgress, stepText, wireText, type GuideStep, type Phase } from "../../machine/buildGuide";
import { wireHex } from "../../machine/wiring";
import { routedRuns, updateHarness, useHarness } from "../../machine/harness/runtime";
import { approachFor } from "../../machine/insertion";
import { guideScene } from "./guideScene";

export function BuildGuide() {
  const model = useDesign((s) => s.model),
    source = useDesign((s) => s.source),
    stage = useDesign((s) => s.stage);
  const project = useProject((s) => s.current?.id ?? "preview");
  const routes = useHarness((s) => s.routes),
    status = useHarness((s) => s.status);
  const ready = stage === "refining" || stage === "done";
  useEffect(() => {
    if (model?.machine && ready) updateHarness(model);
  }, [ready, model]);
  const steps = useMemo(() => (ready && model ? guideSteps(model, meshOf, routedRuns(model)) : []), [model, ready, routes, status]);
  if (!model || !steps.length)
    return (
      <div className="kl-body">{!ready && stage !== "idle" ? "Preparing the assembly…" : "Open a model with visible parts to start a build guide."}</div>
    );
  const id = guideKey(project, source, steps);
  return <Manual key={id} storage={id} model={model} steps={steps} />;
}
function stepQr(text: string) {
  try {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > 1200) return null;
    const qr = qrcode(0, "M");
    qr.addData(String.fromCharCode(...bytes), "Byte");
    qr.make();
    return qr.createDataURL(4, 16);
  } catch {
    return null;
  }
}

function Manual({ storage, model, steps }: { storage: string; model: Model; steps: GuideStep[] }) {
  const [progress, save] = useState(() => {
    try {
      return readProgress(localStorage.getItem(storage), steps.length);
    } catch {
      return readProgress(null, steps.length);
    }
  });
  const [temporary, setTemporary] = useState(false);
  const { at, done, issues } = progress;
  const step = steps[at],
    complete = done.includes(at),
    problem = issues.includes(at);
  const [ghost, setGhost] = useState(true),
    [overview, setOverview] = useState(false),
    [repeat, replay] = useState(0);
  const [missing, setMissing] = useState(false),
    [failed, setFailed] = useState(false),
    [showQr, setQr] = useState(false);
  const reduce = useSettings((s) => s.reduceMotion);
  const report = useDesign((s) => (s.reportRev >= s.rev ? s.report : null));
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof guideScene> | null>(null);
  const side = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const remaining = useRef<HTMLOutputElement>(null);
  const path = useMemo(() => approachFor(model, steps, at, meshOf), [model, steps, at]);
  const checks = report?.items.filter(c => (c.status === "fail" || c.status === "warn") &&
    ["interference", "access", "fit", "assembly", "build", "process"].includes(c.category) &&
    c.parts?.some(id => step.parts.includes(id))) ?? [];
  const obstruction = path?.stop ? "Check assembly order. Possible obstruction by "+path.blockers.map(id=>model.parts.find(p=>p.id===id)?.label??id).join(", ")+". Preview stops "+path.stop.toFixed(1)+" mm before seating." : "";
  const parent = step.move?.from;
  const prerequisite = parent ? steps.findIndex(s => s.parts.includes(parent)) : -1;
  const text = [stepText(step, at, steps.length), obstruction, ...checks.map(c => c.title + " · " + c.detail)].filter(Boolean).join("\n");
  const qr = useMemo(() => (showQr ? stepQr(text) : null), [showQr, text]);
  useEffect(() => {
    try {
      localStorage.setItem(storage, JSON.stringify(progress));
    } catch {
      setTemporary(true);
    }
  }, [progress, storage]);
  useEffect(() => {
    if (!canvas.current) return;
    try {
      scene.current = guideScene(canvas.current, model, steps);
      setFailed(false);
    } catch {
      setFailed(true);
    }
    return () => {
      scene.current?.dispose();
      scene.current = null;
    };
  }, [model, steps]);
  useEffect(() => {
    try {
      setMissing(scene.current?.view(at, ghost, overview, !reduce, path, (t) => {
        if (slider.current) slider.current.value = String(t);
        if (remaining.current && path) remaining.current.value = ((1 - t) * path.travel).toFixed(1) + " mm to seat";
      }) ?? false);
    } catch {
      setFailed(true);
    }
  }, [at, steps, ghost, overview, repeat, reduce, path]);
  useEffect(() => {
    if (side.current) side.current.scrollTop = 0;
  }, [at]);
  const go = (n: number) => save({ ...progress, at: Math.max(0, Math.min(n, steps.length - 1)) });
  function mark(issue: boolean) {
    const d = done.filter((i) => i !== at),
      e = issues.filter((i) => i !== at);
    if (issue && !problem) e.push(at);
    if (!issue && !complete) d.push(at);
    let next = at;
    if (!issue && !complete && d.length < steps.length) {
      do {
        next = (next + 1) % steps.length;
      } while (d.includes(next));
    }
    save({ at: next, done: d, issues: e });
  }
  const exportSteps = () => {
    const content = [
      model.name,
      "Suggested build order. Review paths in 3D and verify fit on the bench.",
      ...(report?.items.filter(c => c.status === "fail").map(c => "Open check · " + c.title + " — " + c.detail) ?? ["Design checks pending."]),
      ...steps.map((s, i) => (done.includes(i) ? "[x] " : issues.includes(i) ? "[!] " : "[ ] ") + stepText(s, i, steps.length)),
    ].join("\n\n");
    download(content, "Kerf-build-guide.txt", "text/plain;charset=utf-8");
  };
  const phases: Phase[] = ["Assemble", "Wire", "Test"];
  const missingParts = step.parts.some((id) => {
    const p = model.parts.find((x) => x.id === id);
    return !p || !meshOf(p.hash);
  });
  return (
    <>
      <div className="kl-layout">
        <div className="kl-scene">
          <canvas ref={canvas} aria-label="Assembly preview" />
          <div className="kl-tools">
            <button className="btn sm" aria-pressed={ghost} onClick={() => setGhost(!ghost)}>
              Ghost parts
            </button>
            <button className="btn sm" aria-pressed={overview} onClick={() => setOverview(!overview)}>
              {overview ? "Focus step" : "Whole model"}
            </button>
            <button className="btn sm" onClick={() => replay((n) => n + 1)}>
              {step.move?.dist && !reduce ? "Replay insertion" : "Refit view"}
            </button>
          </div>
          <div className="kl-caption">
            {failed
              ? "3D preview unavailable on this device. The instructions are still usable."
              : step.phase === "Wire"
                ? "Amber start · Blue end · Drag to orbit · Scroll to zoom"
                : "Current parts in teal · Drag to orbit · Scroll to zoom"}
          </div>
        </div>
        <div className="kl-step" ref={side}>
          <div className="kl-row">
            <b>{model.name}</b>
            <span className="kl-eyebrow">
              {done.length}/{steps.length}
            </span>
          </div>
          <progress value={done.length} max={steps.length} />
          <div className="kl-phase">
            {phases.map((p) => {
              const first = steps.findIndex((s) => s.phase === p);
              return first < 0 ? null : (
                <button key={p} className="btn sm" aria-pressed={step.phase === p} onClick={() => go(first)}>
                  {p}
                </button>
              );
            })}
          </div>
          <select aria-label="Build step" value={at} onChange={(e) => go(+e.target.value)}>
            {steps.map((s, i) => (
              <option key={i} value={i}>
                {done.includes(i) ? "✓ " : issues.includes(i) ? "! " : ""}
                {i + 1} · {s.title}
              </option>
            ))}
          </select>
          <h3>{step.title}</h3>
          {step.phase === "Assemble" && <div className="kl-sub">{step.parts.length > 1 ? `One unit · ${step.parts.length} solids` : step.parts[0]}</div>}
          {path && <div className="kl-path">
            <div className="kl-row"><b>Insertion</b><output ref={remaining} /></div>
            <input ref={slider} type="range" min={0} max={1} step="0.001" aria-label="Insertion progress" defaultValue={1}
              onChange={e => scene.current?.seek(+e.target.value)} disabled={failed}/>
            {obstruction && <p className="kl-notice" data-flag="true">{obstruction} Look for the amber parts.</p>}
            <div className="kl-sub">{path.travel.toFixed(1)} mm · {path.incomplete?"Partial path check":"Sampled straight approach"} · Verify fit by hand.</div>
          </div>}
          {prerequisite >= 0 && prerequisite < at && !done.includes(prerequisite) &&
            <button className="btn sm" onClick={() => go(prerequisite)}>Check step {prerequisite + 1} first</button>}
          {step.required && <p className="kl-eyebrow">REQUIRED PHYSICAL TEST</p>}
          {step.tool && (
            <p>
              <b>Tool</b> · {step.tool}
            </p>
          )}
          {step.wires.map((w) => (
            <div className="kl-wire" key={w.id} style={{ borderLeftColor: wireHex(w.color) }}>
              {wireText(w)}
              <br />
              {w.color} {w.gauge && " · " + w.gauge + " AWG"}
            </div>
          ))}
          {step.instructions.map((p, i) => (
            <p key={i}>{p}</p>
          ))}
          {checks.length > 0 && <details className="kl-step-checks" open>
            <summary>{checks.length} checks involving this step</summary>
            {checks.map(c => <p key={c.id}><b>{c.title}</b><br />{c.detail}</p>)}
          </details>}
          {missing && (
            <p className="kl-notice" data-flag="true">
              Route incomplete or unavailable. Check cable routing and endpoint positions in the wiring view.
            </p>
          )}
          {missingParts && (
            <p className="kl-notice" data-flag="true">
              Part geometry is missing. Review build errors before proceeding.
            </p>
          )}
          {!report || report.counts.fail || report.counts.pending ? (
            <p className="kl-notice" data-flag="true">
              {report?.counts.fail
                ? `${report.counts.fail} checks failed. Review them before building.`
                : "Design checks are still open. Review them before building."}
            </p>
          ) : null}
          {step.phase === "Wire" && <p className="kl-sub">Keep power disconnected while wiring. Check pin labels against the actual hardware.</p>}
          <div className="kl-sub">Suggested order from the model. Confirm access and fit before fastening.</div>
          <button className="btn sm" aria-expanded={showQr} onClick={() => setQr(!showQr)}>
            {showQr ? "Hide QR" : "Step QR"}
          </button>
          {showQr &&
            (qr ? (
              <>
                <img src={qr} alt="QR code for this instruction" />
                <p className="kl-sub">Scan to read this step as text offline.</p>
              </>
            ) : (
              <p>Step too long for a QR code. Save the checklist instead.</p>
            ))}
        </div>
      </div>
      <div className="kl-foot">
        <button className="btn" onClick={() => go(at - 1)} disabled={!at}>
          Back
        </button>
        <span className="kl-sub">
          {at + 1} / {steps.length}
        </span>
        <button className="btn" onClick={() => go(at + 1)} disabled={at === steps.length - 1}>
          Next
        </button>
        <button className="btn" onClick={exportSteps}>
          Save checklist
        </button>
        <div className="grow" />
        <span className="kl-sub">
          {temporary
            ? "Session only"
            : issues.length
              ? `${issues.length} flagged`
              : done.length === steps.length
                ? "Checklist complete"
                : "Progress saved locally"}
        </span>
        <button className="btn" aria-pressed={problem} onClick={() => mark(true)}>
          {problem ? "Clear flag" : "Flag issue"}
        </button>
        <button className="btn primary" onClick={() => mark(false)}>
          {complete ? "Undo check" : step.phase === "Test" ? "Mark passed" : "Mark done"}
        </button>
      </div>
    </>
  );
}
