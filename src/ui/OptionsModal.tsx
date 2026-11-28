// Options: the hole sizes, gaps, screw preferences, tolerances and check limits Kerf builds and checks by. Each value
// shows what is in force for the open design and where it comes from, and can be set for this design (its options
// block, which travels with the file and every check of it) or as your own default (Settings, on this device), or put
// back. The AI reads and sets the same values (get_options, set_option).

import { useEffect, useMemo, useRef, useState } from "react";
import { closeOptions, confirmDialog, openOptions, useUi } from "../app/ui";
import { useDesign } from "../core/engine";
import { commitSource, useProject } from "../app/project";
import { updateSettings, useSettings } from "../app/settings";
import { GROUPS, formatOption, optionDef, optionDefs, optionProblem, type OptionDef, type OptionGroup, type OptionValue, type OptionValues } from "../core/options";
import { optionChangeText, setDesignOption } from "../core/optionsEdit";
import { THREADS } from "../library/standards";
import { Modal, Segmented } from "./common";
import { Icon } from "./icons";
import "../styles/options.css";

type Scope = "design" | "default";

/** A design that sets none of its own: one object, so what is worked out from it is kept between renders. */
const NONE: OptionValues = {};

const GROUP_ICON: Record<OptionGroup, React.ReactNode> = {
  holes: <Icon.Hole size={14} />,
  fits: <Icon.Target size={14} />,
  screws: <Icon.Screw size={14} />,
  tolerances: <Icon.Dimension size={14} />,
  limits: <Icon.Sliders size={14} />,
};

const HOLE_FITS = [
  { fit: "clearance", label: "Clearance" },
  { fit: "close", label: "Close" },
  { fit: "tap", label: "Tap drill" },
  { fit: "insert", label: "Insert hole" },
] as const;

const SCOPE_NOTE: Record<Scope, string> = {
  design: "Saved in the design's options block: it travels with the file, and every check of the design uses it. A blank field takes your default, else Kerf's.",
  default: "Saved on this device, for every design that does not set its own. A blank field takes Kerf's built-in value.",
};

/** What the window edits in a scope, what a blank field falls back to, and what is in force for the open design. */
interface Layers {
  scope: Scope;
  own: OptionValues;
  inherited: (d: OptionDef) => OptionValue;
  /** where the value in force comes from */
  from: (d: OptionDef) => "design" | "user" | "built-in";
  set: (d: OptionDef, v: OptionValue | null) => void;
}

export function OptionsModal() {
  const req = useUi((s) => s.optionsOpen);
  const last = useRef(req);
  if (req) last.current = req;
  const shown = req ?? last.current;
  const project = useProject((s) => s.current);
  const model = useDesign((s) => s.model);
  const user = useSettings((s) => s.options);
  const [scope, setScope] = useState<Scope>("design");
  const [query, setQuery] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const canDesign = !!project && !!model;
  const at: Scope = canDesign ? scope : "default";
  const design = model?.options?.design ?? NONE;
  const group = shown?.group ?? "holes";

  // opened at one option: show its group and bring its row into view
  useEffect(() => {
    if (!req?.focus) return;
    setQuery("");
    const id = req.focus;
    let t: ReturnType<typeof setTimeout> | undefined;
    const raf = requestAnimationFrame(() => {
      document.getElementById(`opt-${id}`)?.scrollIntoView({ block: "center" });
      setFlash(id);
      t = setTimeout(() => setFlash(null), 1600);
    });
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
      setFlash(null);
    };
  }, [req?.n, req?.focus]);

  const layers: Layers = useMemo(() => {
    const builtIn = (d: OptionDef) => d.default;
    if (at === "default")
      return {
        scope: at,
        own: user,
        inherited: builtIn,
        from: (d) => (d.id in design ? "design" : d.id in user ? "user" : "built-in"),
        set: (d, v) => {
          const next = { ...useSettings.getState().options };
          if (v === null) delete next[d.id];
          else next[d.id] = v;
          updateSettings({ options: next });
        },
      };
    return {
      scope: at,
      own: design,
      inherited: (d) => (d.id in user ? user[d.id] : d.default),
      from: (d) => (d.id in design ? "design" : d.id in user ? "user" : "built-in"),
      set: (d, v) => {
        const src = useDesign.getState().source;
        const next = setDesignOption(src, d.id, v);
        if (next !== src) commitSource(next, "you", `Options: ${optionChangeText(d.id, v)}`);
      },
    };
  }, [at, user, design]);

  const counts = useMemo(() => {
    const c: Partial<Record<OptionGroup, number>> = {};
    for (const id of Object.keys(layers.own)) {
      const d = optionDef(id);
      if (d) c[d.group] = (c[d.group] ?? 0) + 1;
    }
    return c;
  }, [layers.own]);

  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const words = q.split(/\s+/);
    return optionDefs().filter((d) => {
      const hay = `${d.id} ${d.label} ${d.section} ${d.help} ${d.usedBy.join(" ")} ${GROUPS.find((g) => g.id === d.group)!.label}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [query]);

  const setCount = Object.keys(layers.own).length;
  const resetAll = async () => {
    const ok = await confirmDialog({
      title: at === "design" ? "Take out this design's options?" : "Put your defaults back?",
      body: at === "design" ? `The design's ${setCount} option${setCount === 1 ? "" : "s"} go, and it uses your defaults and Kerf's again.` : `Your ${setCount} default${setCount === 1 ? "" : "s"} go back to Kerf's built-in values. Designs that set their own keep them.`,
      confirm: at === "design" ? "Take them out" : "Put them back",
      danger: true,
    });
    if (!ok) return;
    if (at === "default") return updateSettings({ options: {} });
    let src = useDesign.getState().source;
    for (const id of Object.keys(layers.own)) src = setDesignOption(src, id, null);
    commitSource(src, "you", "Options: took out the design's own");
  };

  const g = GROUPS.find((x) => x.id === group)!;
  return (
    <Modal
      open={!!req}
      onClose={closeOptions}
      title="Options"
      icon={<Icon.Sliders size={16} />}
      width={880}
      footer={
        <div className="opt-foot">
          <span className="dim">
            {setCount ? `${setCount} set ${at === "design" ? "in this design" : "as your defaults"}` : at === "design" ? "This design sets none of its own" : "No defaults of your own yet"}
          </span>
          <span className="grow" />
          {setCount > 0 && (
            <button className="btn sm ghost" onClick={() => void resetAll()}>
              <Icon.Refresh size={12} /> {at === "design" ? "Take them all out" : "Put them all back"}
            </button>
          )}
          <button className="btn sm" onClick={closeOptions}>
            Done
          </button>
        </div>
      }
    >
      <div className="settings-grid opt-grid">
        <nav className="settings-nav" aria-label="Option groups">
          {GROUPS.map((x) => (
            <button
              key={x.id}
              className={!found && group === x.id ? "active" : ""}
              onClick={() => {
                setQuery("");
                openOptions(x.id);
              }}
            >
              <span className="row" style={{ gap: 8 }}>
                {GROUP_ICON[x.id]} {x.label}
                {counts[x.id] ? <span className="opt-count">{counts[x.id]}</span> : null}
              </span>
            </button>
          ))}
        </nav>
        <div className="modal-body opt-body" ref={body} style={{ maxHeight: "min(72vh, 720px)" }}>
          <div className="opt-top">
            {canDesign ? (
              <Segmented
                id="opt-scope"
                value={at}
                onChange={setScope}
                options={[
                  { value: "design", label: "This design", title: model?.name },
                  { value: "default", label: "Your defaults" },
                ]}
              />
            ) : (
              <span className="opt-scope-only">Your defaults</span>
            )}
            <label className="opt-search">
              <Icon.Search size={13} />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find an option: M3 tap, fdm, fuse…" aria-label="Find an option" spellCheck={false} />
            </label>
          </div>
          <div className="opt-scope-note">{SCOPE_NOTE[at]}</div>
          {found ? (
            <div>
              {found.length === 0 && <div className="empty-state">No option matches “{query}”.</div>}
              {found.slice(0, 60).map((d) => (
                <OptionRow key={d.id} def={d} layers={layers} flash={flash === d.id} withGroup />
              ))}
            </div>
          ) : (
            <>
              <div className="opt-blurb">{g.blurb}</div>
              {group === "holes" ? <HoleTable layers={layers} flash={flash} /> : <GroupRows group={group} layers={layers} flash={flash} />}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function GroupRows({ group, layers, flash }: { group: OptionGroup; layers: Layers; flash: string | null }) {
  const defs = optionDefs().filter((d) => d.group === group);
  const sections = [...new Set(defs.map((d) => d.section))];
  return (
    <>
      {sections.map((s) => (
        <section key={s} className="opt-section">
          <div className="section-label" style={{ marginTop: 0 }}>
            {s}
          </div>
          {defs
            .filter((d) => d.section === s)
            .map((d) => (
              <OptionRow key={d.id} def={d} layers={layers} flash={flash === d.id} />
            ))}
        </section>
      ))}
    </>
  );
}

function SourceBadge({ def, layers }: { def: OptionDef; layers: Layers }) {
  const from = layers.from(def);
  const text = from === "design" ? "This design" : from === "user" ? "Yours" : "Built in";
  // in your defaults, a design that sets its own says so
  const over = layers.scope === "default" && from === "design";
  return (
    <span className={`opt-badge ${from}`} data-tip={over ? "The open design sets its own, which wins over yours" : undefined}>
      {over ? "Design sets its own" : text}
    </span>
  );
}

function OptionRow({ def, layers, flash, withGroup }: { def: OptionDef; layers: Layers; flash: boolean; withGroup?: boolean }) {
  const own = layers.own[def.id];
  const inherited = layers.inherited(def);
  return (
    <div className={`opt-row ${flash ? "flash" : ""}`} id={`opt-${def.id}`}>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="t">
          {withGroup && <span className="opt-group-tag">{GROUPS.find((g) => g.id === def.group)!.label} · </span>}
          {def.label}
          <span className="opt-id mono">{def.id}</span>
        </div>
        <div className="d">{def.help}</div>
        <div className="opt-used">Used by {def.usedBy.join(", ")}</div>
      </div>
      <div className="opt-value">
        {def.kind === "choice" ? <ChoiceField def={def} own={own} inherited={inherited} set={(v) => layers.set(def, v)} /> : <NumberField def={def} own={own} inherited={inherited} set={(v) => layers.set(def, v)} />}
        <SourceBadge def={def} layers={layers} />
        <button className="icon-btn sm" disabled={own === undefined} onClick={() => layers.set(def, null)} data-tip={own === undefined ? undefined : `Back to ${def.defaultText && inherited === def.default ? def.defaultText : formatOption(def, inherited)}`} aria-label={`Put ${def.label} back`}>
          <Icon.Refresh size={12} />
        </button>
      </div>
    </div>
  );
}

const asText = (v: OptionValue | undefined) => (v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : v);

/** A number: blank takes the value in grey; Enter or leaving the field sets it, Escape puts the text back (and only then closes the window). */
function NumberField({ def, own, inherited, set, compact }: { def: OptionDef; own: OptionValue | undefined; inherited: OptionValue; set: (v: OptionValue | null) => void; compact?: boolean }) {
  const [text, setText] = useState(asText(own));
  const [err, setErr] = useState("");
  useEffect(() => {
    setText(asText(own));
    setErr("");
  }, [own]);
  const commit = () => {
    const t = text.trim().replace(",", ".");
    if (!t) {
      setErr("");
      if (own !== undefined) set(null);
      return;
    }
    const v = Number(t);
    const problem = optionProblem(def.id, Number.isFinite(v) ? v : t);
    if (problem) return setErr(problem.replace(`${def.id} `, ""));
    setErr("");
    if (v !== own) set(v);
  };
  const unit = def.unit && !compact ? <span className="opt-unit">{def.unit}</span> : null;
  const edited = text !== asText(own) || !!err;
  return (
    <span className={`opt-field ${compact ? "compact" : ""}`}>
      <input
        className={`opt-num ${own !== undefined ? "set" : ""} ${err ? "bad" : ""}`}
        value={text}
        placeholder={def.defaultText && inherited === def.default && !compact ? "auto" : asText(inherited)}
        inputMode="decimal"
        onChange={(e) => {
          setText(e.target.value);
          if (err) setErr("");
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            e.stopPropagation();
            setText(asText(own));
            setErr("");
          }
        }}
        aria-label={def.label}
        aria-invalid={!!err}
        data-own-escape={edited ? "" : undefined}
        data-tip={err || (def.defaultText && inherited === def.default ? `Unset: ${def.defaultText}` : undefined)}
      />
      {unit}
      {err && <span className="opt-err">{err}</span>}
    </span>
  );
}

function ChoiceField({ def, own, inherited, set }: { def: OptionDef; own: OptionValue | undefined; inherited: OptionValue; set: (v: OptionValue | null) => void }) {
  return (
    <select className={`input opt-select ${own !== undefined ? "set" : ""}`} value={own === undefined ? "" : String(own)} onChange={(e) => set(e.target.value === "" ? null : e.target.value)} aria-label={def.label}>
      <option value="">{`As ${formatOption(def, inherited).toLowerCase()}`}</option>
      {def.choices!.map((c) => (
        <option key={c.value} value={c.value}>
          {c.label}
        </option>
      ))}
    </select>
  );
}

/** Every screw size's four holes in one table: blank cells take the value in grey. */
function HoleTable({ layers, flash }: { layers: Layers; flash: string | null }) {
  return (
    <div className="opt-holes-wrap">
      <table className="opt-holes">
        <thead>
          <tr>
            <th>Size</th>
            {HOLE_FITS.map((f) => (
              <th key={f.fit}>{f.label}</th>
            ))}
            <th className="dim">Head</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(THREADS).map(([key, t]) => (
            <tr key={key}>
              <td className="mono opt-size">{t.name}</td>
              {HOLE_FITS.map((f) => {
                const d = optionDef(`holes.${key}.${f.fit}`);
                if (!d) return <td key={f.fit} className="dim" data-tip={`No common heat-set insert for ${t.name}`}>—</td>;
                const own = layers.own[d.id];
                return (
                  <td key={f.fit} id={`opt-${d.id}`} className={flash === d.id ? "flash" : ""} data-tip={`${d.help} ${layers.from(d) === "built-in" ? "Built in" : layers.from(d) === "design" ? "Set by this design" : "Your default"}.`}>
                    <NumberField def={d} own={own} inherited={layers.inherited(d)} set={(v) => layers.set(d, v)} compact />
                  </td>
                );
              })}
              <td className="dim mono opt-ref">
                Ø{t.head_d} × {t.head_h}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="opt-note">
        mm. Set in a design, in an options block: <span className="mono">holes.M3.clearance: 3.5</span>. Bought parts (screws, nuts, inserts, a motor's tapped holes) keep their own sizes; the head column is the socket head's for reference.
      </div>
    </div>
  );
}
