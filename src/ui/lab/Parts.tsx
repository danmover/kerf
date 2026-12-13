import { useState, useMemo } from "react";
import { useSettings } from "../../app/settings";
import { findHolds } from "../../core/holds";
import { useDesign, meshOf, evaluateOnly } from "../../core/engine";
import type { Model, EvalPart } from "../../core/model";
import { briefData, slugId } from "../../core/brief";
import { makeChoice, screwChoices, substitute, type Choice, type Method } from "../../core/buildChoices";
import { CATALOG, CATALOG_KINDS, searchCatalog, catalogOfKind, catalogPart, isHad } from "../../machine/catalog";
import type { CatalogPart, MachineComponent } from "../../machine/types";
import { materialFit, defaultMaterial, suggestMaterials } from "../../mfg/materials";
import { PROCESS_IDS, PROCESSES, isProcessId } from "../../mfg/profiles";
import { ACCESS_LABEL, availability } from "../../mfg/availability";
import { editBrief } from "../briefEdit";
import { showLab } from "./session";

type Props = { source: string; model: Model; stage: (choice: Choice) => void };
export function Parts(props: Props) {
  const { model } = props;
  const [target, set] = useState(model.parts.find((p) => !p.hidden)?.name ?? "");
  const parts = useMemo(() => Array.from(new Map(model.parts.filter((p) => !p.hidden).map((p) => [p.name, p])).values()), [model]);
  const p = parts.find((p) => p.name === target),
    c = model.machine?.components.find((c) => c.name === target);
  const qty = p ? model.parts.filter((x) => x.name === p.name && !x.hidden).length : 0;
  return (
    <div className="kp-scroll">
      <div className="kp-grid">
        <section>
          <h3>Choose a part</h3>
          <label>
            Design block
            <select value={target} onChange={(e) => set(e.target.value)}>
              <option value="">Browse the catalog</option>
              {parts.map((x) => (
                <option key={x.name} value={x.name}>
                  {x.name} · {x.kind === "part" ? "custom" : (x.fastener?.size ?? x.libKind ?? "component")}
                </option>
              ))}
            </select>
          </label>
          {p ? (
            <>
              <h4>
                {p.label} · {qty} visible {qty === 1 ? "solid" : "solids"}
              </h4>
              <p>Changes apply to every instance of this block. Review the trial before keeping an iteration.</p>
              {c && catalogPart(c.catalogId) ? (
                <Overview item={catalogPart(c.catalogId)!} />
              ) : (
                <p>
                  {[
                    p.material,
                    p.process ? PROCESSES[p.process.id].label : undefined,
                    p.fastener?.length ? p.fastener.size + " × " + p.fastener.length + " mm" : undefined,
                    p.fastener?.tool,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              <button className="btn sm" onClick={() => set("")}>
                Find a required part
              </button>
              {c && model.machine?.wires.length !== 0 && (
                <button className="btn sm" onClick={() => showLab("connections")}>
                  View 3D connections
                </button>
              )}
            </>
          ) : (
            <>
              <p>Search by name, part number or specification. A requirement goes into the brief for placement and fit checks later.</p>
              {model.brief?.uses.map((u) => (
                <p key={u.id}>{u.text}</p>
              ))}
            </>
          )}
        </section>
        <section key={target}>
          {!p ? (
            <Browse model={model} />
          ) : p.locked ? (
            <p>Unlock the part in the editor to change it.</p>
          ) : p.kind === "part" ? (
            <Make {...props} part={p} />
          ) : c && catalogPart(c.catalogId) ? (
            <Swap {...props} component={c} />
          ) : p.fastener ? (
            <Stock {...props} part={p} />
          ) : (
            <p>This component has no direct catalog substitute. Set its dimensions in the source or try an exposed parameter in Iterations.</p>
          )}
        </section>
      </div>
    </div>
  );
}
function Overview({ item }: { item: CatalogPart }) {
  const have = useSettings((s) => s.onHand);
  return (
    <div className="kp-card">
      <strong>{item.name}</strong>
      <p>{item.summary}</p>
      <small>
        {item.id} · {isHad(item, have) ? "On hand" : item.price_usd !== undefined ? "Est. US$" + item.price_usd.toFixed(2) : "Price unknown"}
        {item.generic ? " · Typical specs, verify the actual part" : ""}
      </small>
      {item.notes?.length ? (
        <details>
          <summary>Supplier and use notes</summary>
          {item.notes.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </details>
      ) : null}
    </div>
  );
}
function Browse({ model }: { model: Model }) {
  const have = useSettings((s) => s.onHand);
  const [query, type] = useState(""),
    [kind, filter] = useState(""),
    [mine, own] = useState(false),
    [id, choose] = useState(""),
    [error, fail] = useState("");
  const matches = useMemo(() => searchCatalog(query, kind, CATALOG.length).filter((x) => !mine || isHad(x, have)), [query, kind, mine, have]);
  const pick = matches.find((p) => p.id === id) ?? matches[0];
  const added = pick && model.brief?.uses.some((u) => u.text.includes("(" + pick.id + ")"));
  function requirePart(item: CatalogPart) {
    const why = editBrief(
      (d) => {
        d.uses.push({
          id: slugId(
            "fit " + item.id,
            d.uses.map((u) => u.id),
          ),
          text: "Use " + item.name + " (" + item.id + "). Verify mounting and connections.",
          assumed: false,
        });
      },
      "Required " + item.name,
      { quiet: true },
    );
    if (why) fail(why);
  }
  return (
    <>
      <h3>Required hardware</h3>
      <div className="kp-fields">
        <label>
          Search
          <input placeholder="Arduino, 12 V…" value={query} onChange={(e) => type(e.target.value)} />
        </label>
        <label>
          Family
          <select value={kind} onChange={(e) => filter(e.target.value)}>
            <option value="">All parts</option>
            {CATALOG_KINDS.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="kp-line">
        <input type="checkbox" checked={mine} onChange={(e) => own(e.target.checked)} />
        Only parts on hand
      </label>
      {!pick ? (
        <p>No matches. Try a broader search.</p>
      ) : (
        <>
          <label>
            {matches.length} matches
            <select aria-label="Catalog part" value={pick.id} onChange={(e) => choose(e.target.value)}>
              {matches.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <Overview item={pick} />
          <button className="btn primary" disabled={added} onClick={() => requirePart(pick)}>
            {added ? "Required in brief" : "Require this part"}
          </button>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </>
  );
}
function Make({ part: p, stage, model, source }: Props & { part: EvalPart }) {
  const access = availability(
    briefData(model.brief),
    useSettings((s) => s.processAccess),
  ).access;
  const [method, set] = useState<Method>(p.processNone ? "buy" : p.processInherited ? "inherit" : (p.process?.id ?? "inherit")),
    [mat, material] = useState(p.material);
  const id = isProcessId(method) ? method : null,
    choice = makeChoice(source, p, method, mat);
  return (
    <>
      <h3>Make or buy</h3>
      <label>
        Build method
        <select
          value={method}
          onChange={(e) => {
            const m = e.target.value as Method;
            set(m);
            if (isProcessId(m)) material(m === p.process?.id ? p.material : defaultMaterial(m));
          }}
        >
          <option value="inherit">Project default</option>
          <option value="buy">Buy or make by hand</option>
          {PROCESS_IDS.map((k) => (
            <option key={k} value={k} disabled={access[k] === "none"}>
              {PROCESSES[k].label} · {ACCESS_LABEL[access[k]]}
            </option>
          ))}
        </select>
      </label>
      {id ? (
        <>
          <label>
            Part material
            <input list="kp-stock" value={mat} onChange={(e) => material(e.target.value)} />
          </label>
          <datalist id="kp-stock">
            {suggestMaterials(id).map((m) => (
              <option key={m}>{m}</option>
            ))}
          </datalist>
          <p>{materialFit(mat, id).detail}</p>
        </>
      ) : (
        <p>
          {method === "buy"
            ? "Keeps this shape and opts out of manufacturing rules. Confirm supplier dimensions separately."
            : "Uses the design’s default process when available."}
        </p>
      )}
      {p.process && method !== p.process.id && !p.processInherited && <p>Switching methods removes the current process settings from this trial.</p>}
      {typeof choice === "string" ? (
        <p>{choice}</p>
      ) : (
        <button className="btn primary" disabled={!!id && access[id] === "none"} onClick={() => stage(choice)}>
          Check alternative →
        </button>
      )}
    </>
  );
}
function Stock({ source, stage, model, part: p }: Props & { part: EvalPart }) {
  const ready = useDesign((s) => s.stage === "refining" || s.stage === "done");
  const stacks = useMemo(() => (ready ? findHolds(model, meshOf).stacks : []), [model, ready]);
  const choices = screwChoices(source, p, stacks),
    [selected, select] = useState(0);
  const i = Math.min(selected, choices.length - 1);
  if (!ready) return <p>Measuring the fastener stack…</p>;
  return (
    <>
      <h3>Stock fasteners</h3>
      {!choices.length ? (
        <p>No direct stock length edit. Use an exposed parameter for a calculated length.</p>
      ) : (
        <>
          <label>
            Alternative length
            <select value={i} onChange={(e) => select(+e.target.value)}>
              {choices.map((c, i) => (
                <option key={i} value={i}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {choices[i].reach !== undefined ? (
            <div className="kp-card">
              <strong>{choices[i].reach!.toFixed(1)} mm to clear</strong>
              <p>
                {(choices[i].length - choices[i].reach!).toFixed(1)} mm left beyond the longest measured stack. Confirm usable thread depth, clearance and tool
                access.
              </p>
            </div>
          ) : (
            <p>Stack depth unknown. Check the head seat and receiver before choosing a length.</p>
          )}
          {stacks.some((s) => s.screw.name === p.name && !s.host) && <p>The receiver is missing from at least one joint. Thread engagement is unverified.</p>}
          <button className="btn primary" onClick={() => stage(choices[i])}>
            Check alternative →
          </button>
        </>
      )}
    </>
  );
}
function Swap({ source, model, stage, component: c }: Props & { component: MachineComponent }) {
  const have = useSettings((s) => s.onHand),
    [mine, own] = useState(false),
    [id, select] = useState(""),
    [error, fail] = useState("");
  const choices = catalogOfKind(c.kind).filter((p) => p.id !== c.catalogId && (!mine || isHad(p, have)));
  const item = choices.find((p) => p.id === id) ?? choices[0],
    prior = catalogPart(c.catalogId)!;
  function trySwap() {
    const trial = substitute(source, model, c, item, evaluateOnly);
    if (typeof trial === "string") fail(trial);
    else stage(trial);
  }
  const specs = item ? [...new Set([...Object.keys(prior.specs), ...Object.keys(item.specs)])].filter((k) => prior.specs[k] !== item.specs[k]) : [];
  return (
    <>
      <h3>Compare replacements</h3>
      <label className="kp-line">
        <input
          type="checkbox"
          checked={mine}
          onChange={(e) => {
            own(e.target.checked);
            fail("");
          }}
        />
        Only parts on hand
      </label>
      {!item ? (
        <p>No other items in this family match the selection.</p>
      ) : (
        <>
          <label>
            Replacement
            <select
              value={item.id}
              onChange={(e) => {
                select(e.target.value);
                fail("");
              }}
            >
              {choices.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <Overview item={item} />
          {specs.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Specification</th>
                  <th>Current</th>
                  <th>Trial</th>
                </tr>
              </thead>
              <tbody>
                {specs.map((k) => (
                  <tr key={k}>
                    <td>{k.replaceAll("_", " ")}</td>
                    <td>{String(prior.specs[k] ?? "—")}</td>
                    <td>{String(item.specs[k] ?? "—")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p>
            Kerf checks connected pins, wiring changes and new electrical failures. Verify mounting, ratings, firmware and connector orientation on the actual
            part.
          </p>
          {error && <p role="alert">{error}</p>}
          <button className="btn primary" onClick={trySwap}>
            Check alternative →
          </button>
        </>
      )}
    </>
  );
}
