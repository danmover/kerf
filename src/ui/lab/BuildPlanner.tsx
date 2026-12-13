import { useState } from "react";
import { useProject, openBranch, projectBranches } from "../../app/project";
import { useSettings } from "../../app/settings";
import { useCompare } from "../../app/compare";
import { useDesign } from "../../core/engine";
import type { Choice } from "../../core/buildChoices";
import { briefData, emptyBrief, PRIORITIES, FIELDS, slugId, type BriefData } from "../../core/brief";
import { PROCESS_IDS, PROCESSES } from "../../mfg/profiles";
import { processFromText } from "../../mfg/spec";
import { availability, ACCESS_LABEL, type Access } from "../../mfg/availability";
import { materialFit, suggestMaterials, defaultMaterial } from "../../mfg/materials";
import { editBrief } from "../briefEdit";
import { askClaude } from "../chatDraft";
import { showLab } from "./session";
import { Parts } from "./Parts";
import { Iterations } from "./Iterations";
import "./planner.css";

type Page = "Purpose" | "Parts" | "Iterations";
const presets: Record<string, string[]> = {
  "Quick prototype": ["low cost", "print time", "easy assembly"],
  "Working mechanism": ["strength", "precision", "durability"],
  "Repairable kit": ["serviceability", "easy assembly", "durability"],
  "Small run": ["low cost", "easy assembly", "precision"],
};

export function BuildPlanner() {
  const project = useProject((s) => s.current),
    preview = useProject((s) => s.preview);
  const model = useDesign((s) => s.model),
    source = useDesign((s) => s.source),
    rev = useDesign((s) => s.rev);
  const compare = useCompare((s) => s.with);
  const [page, go] = useState<Page>(compare?.kind === "design" ? "Iterations" : "Purpose");
  const [trial, stage] = useState<{ base: string; choice: Choice } | null>(() => (compare?.kind === "design" ? { base: source, choice: compare } : null));
  const [dirty, mark] = useState(false);
  if (!project || !model || preview) return <div className="kl-body">Open a project and finish any preview to plan the build.</div>;
  const branch = projectBranches().find((b) => b.id === openBranch());
  const key = project.id + ":" + rev;
  return (
    <div className="kp">
      <nav>
        <div className="kp-line">
          {(["Purpose", "Parts", "Iterations"] as const).map((p) => (
            <button key={p} className="btn" aria-pressed={page === p} disabled={dirty && page !== p} onClick={() => go(p)}>
              {p}
            </button>
          ))}
        </div>
        <span>
          {project.name} · {branch?.name}
        </span>
        <button className="btn sm" disabled={dirty || !model.parts.length} onClick={() => showLab("guide")}>
          Build guide →
        </button>
      </nav>
      {page === "Purpose" ? (
        <Plan key={key} initial={briefData(model.brief) ?? emptyBrief()} mark={mark} proceed={() => go("Parts")} />
      ) : page === "Parts" ? (
        <Parts
          key={key}
          model={model}
          source={source}
          stage={(choice) => {
            stage({ base: source, choice });
            go("Iterations");
          }}
        />
      ) : (
        <Iterations key={key} model={model} source={source} staged={trial?.base === source ? trial.choice : undefined} />
      )}
    </div>
  );
}

function Plan({ initial, mark, proceed }: { initial: BriefData; mark: (b: boolean) => void; proceed: () => void }) {
  const saved = useSettings((s) => s.processAccess);
  const [d, set] = useState(initial),
    [useText, task] = useState(""),
    [load, force] = useState(""),
    [cycles, count] = useState("");
  const [volume, dims] = useState(() => initial.buildVolume?.map(String) ?? ["", "", ""]);
  const [error, fail] = useState(""),
    [concepts, num] = useState(3);
  const method = processFromText(d.process ?? ""),
    access = availability(d, saved).access;
  const fit = method && d.material ? materialFit(d.material, method) : null;
  function change(patch: Partial<BriefData>) {
    set({ ...d, ...patch });
    mark(true);
    fail("");
  }
  const changed =
    !!(load || cycles || useText) || JSON.stringify(d) !== JSON.stringify(initial) || volume.some((v, i) => v !== String(initial.buildVolume?.[i] ?? ""));
  function save(draft: boolean) {
    if (fit?.status === "fail") return fail(fit.detail);
    if (method && access[method] === "none") return fail("Choose a process you can use, or change how it will be sourced.");
    if (d.quantity !== undefined && (!Number.isSafeInteger(d.quantity) || d.quantity < 1)) return fail("Enter a whole quantity of at least one.");
    if (volume.some(Boolean) && !volume.every((v) => Number.isFinite(Number(v)) && Number(v) > 0))
      return fail("Enter all three positive dimensions, or leave them all blank.");
    if ((load || cycles) && !useText.trim()) return fail("Describe when the force or cycling applies.");
    if ((load && (!Number.isFinite(+load) || +load <= 0)) || (cycles && (!Number.isSafeInteger(+cycles) || +cycles < 1)))
      return fail("Use a positive force and a whole number of cycles.");
    const updated = { ...d, buildVolume: volume.every(Boolean) ? (volume.map(Number) as [number, number, number]) : undefined };
    if (useText.trim())
      updated.uses = [
        ...d.uses,
        {
          id: slugId(
            useText,
            d.uses.map((u) => u.id),
          ),
          text: useText.trim(),
          assumed: false,
          load: load ? +load : undefined,
          cycles: cycles ? +cycles : undefined,
        },
      ];
    const modified = FIELDS.filter((f) => JSON.stringify(updated[f.prop]) !== JSON.stringify(initial[f.prop])).map((f) => f.key as string);
    updated.assumed = d.assumed.filter((k) => !modified.includes(k));
    if (changed) {
      const why = editBrief((b) => Object.assign(b, updated), "Updated the build plan", { quiet: true });
      if (why) return fail(why);
    }
    mark(false);
    if (draft) {
      askClaude(
        "Read the project brief and the current design. Propose " +
          concepts +
          " distinct build approaches for " +
          (d.purpose || "this project") +
          ". Compare parts I have and parts to buy, manufacturing constraints, mounting and assembly sequence, power and wiring where applicable, and how to test each use. State assumptions and tradeoffs. Wait for my choice before editing the design.",
      );
      showLab(null);
    } else proceed();
  }
  function reset() {
    set(initial);
    dims(initial.buildVolume?.map(String) ?? ["", "", ""]);
    force("");
    task("");
    count("");
    mark(false);
    fail("");
  }
  return (
    <div className="kp-scroll">
      <div className="kp-grid">
        <section>
          <h3>What should it do?</h3>
          <label>
            Purpose
            <textarea
              rows={3}
              placeholder="A tabletop ride that can run repeatedly at a school fair"
              value={d.purpose ?? ""}
              onChange={(e) => change({ purpose: e.target.value || undefined })}
            />
          </label>
          <div className="kp-fields">
            <label>
              Where it will run
              <input value={d.setting ?? ""} onChange={(e) => change({ setting: e.target.value || undefined })} placeholder="Workshop, classroom…" />
            </label>
            <label>
              Environment
              <select value={String(d.outdoor ?? "")} onChange={(e) => change({ outdoor: e.target.value === "" ? undefined : e.target.value === "true" })}>
                <option value="">Unspecified</option>
                <option value="false">Indoors</option>
                <option value="true">Outdoors</option>
              </select>
            </label>
          </div>
          <h4>Choose a starting point</h4>
          <div className="kp-line">
            {Object.entries(presets).map(([k, v]) => (
              <button className="btn sm" key={k} aria-pressed={JSON.stringify(v) === JSON.stringify(d.priorities)} onClick={() => change({ priorities: v })}>
                {k}
              </button>
            ))}
          </div>
          <p>Adjust the priorities in order of importance.</p>
          <div className="kp-line">
            {[...new Set([...PRIORITIES, ...d.priorities])].map((x) => {
              const k = d.priorities.indexOf(x);
              return (
                <button
                  className="btn sm"
                  key={x}
                  aria-pressed={k >= 0}
                  onClick={() => change({ priorities: k >= 0 ? d.priorities.filter((a) => a !== x) : [...d.priorities, x] })}
                >
                  {k >= 0 ? k + 1 + " · " : ""}
                  {x}
                </button>
              );
            })}
          </div>
        </section>
        <section>
          <h3>How will you build it?</h3>
          <div className="kp-fields">
            <label>
              Default process
              <select
                value={method ?? ""}
                onChange={(e) => {
                  const id = processFromText(e.target.value);
                  change({
                    process: id ?? undefined,
                    material: id ? (d.material && materialFit(d.material, id).status !== "fail" ? d.material : defaultMaterial(id)) : d.material,
                  });
                }}
              >
                <option value="">{d.process && !method ? d.process : "Decide per part"}</option>
                {PROCESS_IDS.map((id) => (
                  <option key={id} value={id}>
                    {PROCESSES[id].label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Source
              <select
                disabled={!method}
                value={method ? access[method] : ""}
                onChange={(e) => {
                  if (!method) return;
                  const a = { ...access, [method]: e.target.value as Access };
                  change({ workshop: PROCESS_IDS.filter((id) => a[id] === "own"), canOrder: PROCESS_IDS.filter((id) => a[id] === "order") });
                }}
              >
                {!method && <option value="">Per part</option>}
                {Object.entries(ACCESS_LABEL).map(([id, text]) => (
                  <option key={id} value={id}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="kp-fields">
            <label>
              Material
              <input
                list="kp-materials"
                value={d.material ?? ""}
                placeholder="Choose or type"
                onChange={(e) => change({ material: e.target.value || undefined })}
              />
            </label>
            <datalist id="kp-materials">{method && suggestMaterials(method).map((m) => <option key={m}>{m}</option>)}</datalist>
            <label>
              Quantity
              <input
                type="number"
                min={1}
                placeholder="1"
                value={d.quantity ?? ""}
                onChange={(e) => change({ quantity: e.target.value ? +e.target.value : undefined })}
              />
            </label>
          </div>
          {fit && fit.status !== "pass" && <p>{fit.detail}</p>}
          <div className="kp-fields">
            {volume.map((v, i) => (
              <label key={i}>
                Build {"XYZ"[i]} (mm)
                <input
                  type="number"
                  min={0}
                  value={v}
                  placeholder="Optional"
                  onChange={(e) => {
                    mark(true);
                    dims(volume.map((x, j) => (i === j ? e.target.value : x)));
                  }}
                />
              </label>
            ))}
          </div>
          <h4>What needs to hold up?</h4>
          {d.uses.map((u) => (
            <p key={u.id}>
              {u.text}
              {u.load ? " · " + u.load + " N" : ""}
              {u.cycles ? " · " + u.cycles + " cycles" : ""}
            </p>
          ))}
          <label>
            New requirement
            <input
              placeholder="For example, lift the platform at full travel"
              value={useText}
              onChange={(e) => {
                task(e.target.value);
                mark(true);
              }}
            />
          </label>
          <div className="kp-fields">
            <label>
              Load (N)
              <input
                type="number"
                placeholder="Optional"
                value={load}
                onChange={(e) => {
                  force(e.target.value);
                  mark(true);
                }}
              />
            </label>
            <label>
              Cycles
              <input
                type="number"
                placeholder="Optional"
                value={cycles}
                onChange={(e) => {
                  count(e.target.value);
                  mark(true);
                }}
              />
            </label>
          </div>
          <p>Loads and cycles are requirements. Set up a study to apply forces and check the design.</p>
        </section>
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <div className="kp-line">
          <label>
            Concepts
            <select aria-label="Concepts" value={concepts} onChange={(e) => num(+e.target.value)}>
              {[2, 3, 4, 5, 6].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <button className="btn" onClick={() => save(true)}>
            Save &amp; draft AI request
          </button>
        </div>
        <div className="kp-line">
          <button className="btn" onClick={reset}>
            Reset
          </button>
          <button className="btn primary" onClick={() => save(false)}>
            Save &amp; choose parts →
          </button>
        </div>
      </footer>
      <p>The brief sets defaults for parts without their own process. Drafting a request leaves it unsent.</p>
    </div>
  );
}
