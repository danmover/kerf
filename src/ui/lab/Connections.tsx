import { useEffect, useMemo, useState, useRef } from "react";
import { useDesign } from "../../core/engine";
import type { Model } from "../../core/model";
import { buildHarness } from "../../machine/harness/harness";
import { cableDetails } from "../../machine/harness/details";
import { wireLoss } from "../../machine/harness/loss";
import { updateHarness, useHarness, routedRuns } from "../../machine/harness/runtime";
import type { GuideStep } from "../../machine/buildGuide";
import { showWire, useWiringView } from "../wiringView";
import { guideScene } from "./guideScene";
import { showLab } from "./session";

export function Connections({ dock = false }: { dock?: boolean }) {
  const model = useDesign((s) => s.model),
    stage = useDesign((s) => s.stage);
  const ready = stage === "refining" || stage === "done";
  useEffect(() => {
    if (ready && model?.machine) updateHarness(model);
  }, [ready, model]);
  if (!ready || !model?.machine)
    return (
      <div className="kl-body">{!ready && stage !== "idle" ? "Preparing the model…" : "Open a design with wired components to inspect their connections."}</div>
    );
  return <Viewer model={model} dock={dock} />;
}

function Viewer({ model, dock }: { model: Model; dock: boolean }) {
  const picked = useWiringView((s) => s.picked);
  const h = useMemo(() => buildHarness(model), [model]);
  const [selection, select] = useState(picked);
  const i = Math.max(
      0,
      h.wires.findIndex((w) => w.id === selection),
    ),
    w = h.wires[i];
  const [end, aim] = useState<number>(),
    [ghost, fade] = useState(true),
    [highlight, trace] = useState(true),
    [overview, wide] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null),
    scene = useRef<ReturnType<typeof guideScene> | null>(null);
  const routes = useHarness((s) => s.routes),
    status = useHarness((s) => s.status);
  const runs = useMemo(() => routedRuns(model), [model, status, routes]);
  const info = useMemo(() => (w ? cableDetails(model.machine!, h, w, runs?.get(w.id)) : null), [model, h, w, runs]);
  const steps = useMemo<GuideStep[]>(
    () => [
      { phase: "Assemble", title: "", instructions: [], parts: model.parts.filter((p) => !p.hidden).map((p) => p.id), wires: [] },
      ...h.wires.map((w) => ({ phase: "Wire" as const, title: w.id, instructions: [], parts: [], wires: [w.row] })),
    ],
    [h, model],
  );
  useEffect(() => {
    if (!canvas.current) return;
    const s = guideScene(canvas.current, model, steps);
    scene.current = s;
    return () => {
      s.dispose();
      scene.current = null;
    };
  }, [model, steps]);
  useEffect(() => {
    if (!canvas.current || !w) return;
    scene.current?.view(
      i + 1,
      ghost,
      overview,
      false,
      null,
      undefined,
      end,
      Array.from(canvas.current.parentElement!.querySelectorAll<HTMLElement>(".kc-pin")),
      highlight,
    );
  }, [steps, i, w, end, ghost, overview, runs, highlight]);
  if (!info || !w) return <div className="kl-body">No positioned cables yet. Place both components and connect a pair of pins to see the route here.</div>;
  const change = (id: string) => {
    select(id);
    aim(undefined);
    wide(false);
    if (dock) useWiringView.setState({ picked: id });
  };
  const short = info.run !== undefined && w.row.fixedMm !== undefined && w.row.fixedMm < info.run;
  const loss = !short && info.run !== undefined && info.wires.length === 1 ? wireLoss(info.gauge, info.cut, info.amps, info.volts) : undefined;
  const tools = (
    <div className={dock ? "kc-dock-tools" : "kl-tools"}>
      <button
        className="btn sm"
        aria-pressed={!overview && end === undefined}
        onClick={() => {
          wide(false);
          aim(undefined);
        }}
      >
        Cable
      </button>
      <button
        className="btn sm"
        aria-pressed={overview && end === undefined}
        onClick={() => {
          wide(true);
          aim(undefined);
        }}
      >
        Assembly
      </button>
      <button className="btn sm" aria-pressed={highlight} onClick={() => trace(!highlight)}>
        Highlight
      </button>
      <button className="btn sm" aria-pressed={ghost} onClick={() => fade(!ghost)}>
        See through
      </button>
    </div>
  );
  return (
    <div className="kc">
      <div className="kl-layout">
        <div className="kl-scene">
          <canvas ref={canvas} aria-label="Orbit the selected cable and its plugs" />
          {info.ends.map((e, k) => (
            <span key={k} className={"kc-pin kc-" + k}>
              {k ? "B" : "A"}
              <span>
                {" "}
                · {e.comp} / {e.label}
              </span>
            </span>
          ))}
          {!dock && tools}
        </div>
        <div className="kc-panel">
          <div className="kl-row">
            <button className="btn sm" aria-label="Previous cable" disabled={!i} onClick={() => change(h.wires[i - 1].id)}>
              ←
            </button>
            <strong>
              Cable {i + 1} of {h.wires.length}
            </strong>
            <button className="btn sm" aria-label="Next cable" disabled={i === h.wires.length - 1} onClick={() => change(h.wires[i + 1].id)}>
              →
            </button>
          </div>
          <select aria-label="Select cable" value={w.id} onChange={(e) => change(e.target.value)}>
            {h.wires.map((x) => (
              <option key={x.id} value={x.id}>
                {x.id} · {x.row.from.comp} / {x.row.from.label} → {x.row.to.comp} / {x.row.to.label}
              </option>
            ))}
          </select>
          {dock && tools}
          <strong>{info.signal}</strong>
          {info.ends.map((e, k) => (
            <button
              key={k}
              className={"kc-end kc-" + k}
              onClick={() => {
                aim(end === k ? undefined : k);
                wide(false);
              }}
              aria-pressed={end === k}
              title="Zoom to this connector"
            >
              <b>
                {k ? "B" : "A"} · {e.comp} / {e.label}
              </b>
              <span>
                {e.part} · {e.role}
                {e.firmware ? " · " + e.firmware : ""}
              </span>
              <span>
                {e.connector} · {e.approach}
                {e.latch ? " · " + e.latch : ""}
              </span>
              {e.contacts.length > 1 && (
                <span className="kc-contacts">
                  {e.contacts.map((c) => (
                    <span key={c.slot} data-mine={c.mine} title={c.label}>
                      {c.slot + 1}
                      {c.mine ? " " + c.label : ""}
                    </span>
                  ))}
                </span>
              )}
            </button>
          ))}
          <div className="kc-readout">
            <span>
              {info.wires.map((c, k) => (
                <span key={k}>
                  <i style={{ background: c.color }} />
                  {c.name}{" "}
                </span>
              ))}
            </span>
            {info.run === undefined ? (
              <strong>{status === "routing" ? "Calculating the route…" : "No verified route. Only the contacts are shown."}</strong>
            ) : (
              <span>
                {Math.ceil(info.run)} mm routed · {w.row.fixedMm !== undefined ? "Supplied length" : w.row.cable ? "Cable allowance" : "Cut with slack"}{" "}
                {info.cut} mm
              </span>
            )}
            {w.row.note && <span>{w.row.note}</span>}
            {info.lead && <span>{info.lead}</span>}
            {short && <strong>Fixed lead is too short for this route.</strong>}
            <span>
              {[
                info.gauge ? info.gauge + " AWG" + (info.gaugeSuggested ? " suggested" : "") : "",
                info.volts !== undefined ? info.volts + " V" : "",
                info.amps !== undefined ? +info.amps.toFixed(3) + " A running" : "",
                info.rating !== undefined ? info.rating + " A wire rating" : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {loss && (
              <span>
                Estimated per conductor · {(1000 * loss.drop).toFixed(1)} mV drop · {(1000 * loss.watts).toFixed(1)} mW loss
              </span>
            )}
          </div>
          <button
            className="btn primary"
            onClick={() => {
              showLab(null);
              showWire(w.id);
            }}
          >
            Trace in model
          </button>
        </div>
      </div>
    </div>
  );
}
