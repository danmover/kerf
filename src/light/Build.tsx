// The Build room: from the finished design to the thing itself. Each step opens at the right, with the model beside it.

import { useMemo, type CSSProperties } from "react";
import { meshes, useDesign } from "../core/engine";
import type { Model } from "../core/model";
import { useSettings } from "../app/settings";
import { designStats } from "../app/designStats";
import { bomRows } from "../persist/files";
import { openDrawings } from "../drawing/engine";
import { useShownPanels } from "../ui/panelDefs";
import { fmtNum } from "../lang/values";
import { Li, type LightIcon } from "./icons";
import { toggleSide, useLight } from "./state";

export function BuildRoom({ model }: { model: Model }) {
  const side = useLight((s) => s.side);
  const have = useSettings((s) => s.onHand);
  const built = useDesign((s) => s.meshVersion);
  const shown = useShownPanels();
  const buy = useMemo(() => {
    const rows = bomRows(model, have).filter((r) => r.kind === "Buy" && !r.onHand);
    const cost = rows.reduce((s, r) => s + (r.price ?? 0) * r.qty, 0);
    return { n: rows.length, cost };
  }, [model, have]);
  const stats = useMemo(() => designStats(model, (h) => meshes.get(h)), [model, built]); // eslint-disable-line react-hooks/exhaustive-deps
  const wires = (model.machine?.wires.length ?? 0) + (model.machine?.nets.length ?? 0);
  const steps: { id: string; icon: LightIcon; name: string; note: string; run?: () => void }[] = [
    { id: "bom", icon: "shopping-cart", name: "Buy", note: buy.n ? `${buy.n} thing${buy.n === 1 ? "" : "s"}${buy.cost ? `, about US$${fmtNum(Math.round(buy.cost), 0)}` : ""}` : "Nothing to buy" },
    ...(shown.make && stats.make ? [{ id: "make", icon: "printer" as const, name: "Make", note: `${stats.make} part${stats.make === 1 ? "" : "s"}` }] : []),
    ...(shown.build ? [{ id: "build", icon: "wrench" as const, name: "Put together", note: "Step by step" }] : []),
    ...(shown.wiring && wires ? [{ id: "wiring", icon: "cable" as const, name: "Wire", note: `${wires} connection${wires === 1 ? "" : "s"}` }] : []),
    { id: "drawing", icon: "drawing", name: "Drawing", note: "Only if a shop makes it", run: openDrawings },
  ];
  return (
    <section className="kl-p l kl-panel kl-glass" aria-label="Build">
      <h2>Build</h2>
      <div className="kl-stag">
        {steps.map((s, i) => (
          <button key={s.id} className={`kl-item ${side === s.id ? "on" : ""}`} style={{ "--n": i } as CSSProperties} onClick={() => (s.run ? s.run() : toggleSide(s.id))}>
            <Li n={s.icon} size={17} />
            <span>
              {s.name}
              <small>{s.note}</small>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
