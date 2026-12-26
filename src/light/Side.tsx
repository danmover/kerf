// One of today's panels at the right of the screen, in place of the cards: the whole conversation, earlier versions,
// the design's text, the parts list. Everything today's screen can do is reached this way until it has a place of
// its own in a room.

import { useEffect, useState } from "react";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { panelDef } from "../ui/panelDefs";
import { Li } from "./icons";
import { openSide } from "./state";

/** panels that need more room than a card's */
const WIDE = new Set(["code", "bom", "build", "make", "wiring", "sim", "analysis", "checks", "overview", "graph", "brief", "apps", "scripts"]);
export const sideWidth = (id: string | null, win: number) => (!id ? 0 : Math.min(WIDE.has(id) ? 620 : 420, Math.max(320, win * (WIDE.has(id) ? 0.46 : 0.34))));

const TITLES: Record<string, string> = { history: "Earlier versions", code: "The design as text", bom: "What to buy", build: "Putting it together", make: "How each part is made", checks: "Every check", analysis: "Strength", sim: "Simulations", wiring: "Wiring", structure: "Every part", params: "Every size", features: "How each part is shaped", decisions: "Choices made", sketches: "Sketches", brief: "What it has to do", overview: "Overview", graph: "What depends on what" };

export function Side({ id, width }: { id: string; width: number }) {
  const def = panelDef(id);
  const [filter, setFilter] = useState("");
  useEffect(() => setFilter(""), [id]);
  if (!def) return null;
  const { Body, Tools } = def;
  return (
    <aside key={id} className={`kl-side kl-glass ${def.ownHead ? "own" : ""}`} style={{ width }} data-panel={id} aria-label={TITLES[id] ?? def.label}>
      <button className="kl-sq kl-x" onClick={() => openSide(null)} aria-label="Close this panel">
        <Li n="x" size={16} />
      </button>
      {!def.ownHead && (
        <div className="kl-side-head">
          <h2>{TITLES[id] ?? def.label}</h2>
          {Tools ? <Tools /> : def.filter ? <input className="kl-filter" value={filter} placeholder={def.filter} aria-label={def.filter} onChange={(e) => setFilter(e.target.value)} /> : null}
        </div>
      )}
      <div className="kl-side-body">
        <ErrorBoundary label={def.label}>
          <Body filter={filter.trim().toLowerCase()} />
        </ErrorBoundary>
      </div>
    </aside>
  );
}
