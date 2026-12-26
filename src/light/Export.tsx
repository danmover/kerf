// The Export button: the few things people take a finished design away as, in the order this design needs them.
// Every other format is one line further, in the panel today's screen has.

import { useMemo, useState } from "react";
import { exportFormat, runExport, useExports } from "../app/exportFormats";
import { useView } from "../app/view";
import { useDesign } from "../core/engine";
import type { Model } from "../core/model";
import { hasSheetParts } from "../cam/sheetJob";
import { Menu, Toggle } from "../ui/common";
import { ExportPanel } from "../ui/ExportMenu";
import { Li, type LightIcon } from "./icons";
import { countThings } from "./parts";

interface Way {
  id: string;
  icon: LightIcon;
  name: string;
  note: string;
}

/** What to offer for a design: ways to make it only when some part is made that way. */
export function waysOut(model: Model | null): Way[] {
  const parts = model?.parts.filter((p) => !p.hidden) ?? [];
  const printed = parts.some((p) => p.kind === "part" && (!p.process || p.process.id === "fdm" || p.process.id === "sla" || p.process.id === "sls"));
  const out: Way[] = [];
  if (printed) out.push({ id: "3mf-plate", icon: "printer", name: "To 3D print it", note: "Plates laid out for your printer" });
  if (model && hasSheetParts(model)) out.push({ id: "sheets", icon: "layers", name: "To cut it from sheet", note: "For a laser, plasma or waterjet" });
  if (model?.machine) out.push({ id: "build-pack", icon: "wrench", name: "To build it", note: "Parts to buy, files to make, wiring and steps" });
  out.push({ id: "step", icon: "box", name: "For another CAD program", note: "Exact solids, as STEP" });
  out.push({ id: "png", icon: "camera", name: "A picture", note: "Of the view as it is now" });
  out.push({ id: "project", icon: "folder", name: "The whole project", note: "To keep, or for someone else's Kerf" });
  return out;
}

export function Export() {
  const running = useExports((s) => s.running);
  return (
    <Menu
      align="right"
      width={320}
      className="kl-menu"
      trigger={(open, toggle) => (
        <button className={`kl-b pri ${open ? "on" : ""} ${running ? "busy" : ""}`} onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
          {running ? "Exporting" : "Export"}
        </button>
      )}
    >
      {(close) => <Ways close={close} />}
    </Menu>
  );
}

function Ways({ close }: { close: () => void }) {
  const model = useDesign((s) => s.model);
  const picked = useView((s) => s.selected);
  const [every, setEvery] = useState(false);
  const [only, setOnly] = useState(false);
  const ways = useMemo(() => waysOut(model), [model]);
  if (every)
    return (
      <div className="kl-every">
        <ExportPanel close={close} />
      </div>
    );
  const n = countThings(picked);
  return (
    <div className="kl-ways">
      {ways.map((w) => {
        const f = exportFormat(w.id);
        if (!f) return null;
        return (
          <button
            key={w.id}
            className="kl-way"
            role="menuitem"
            onClick={() => {
              close();
              void runExport(w.id, { selectionOnly: only && !!f.selection });
            }}
          >
            <Li n={w.icon} size={18} />
            <span>
              {w.name}
              <small>{w.note}</small>
            </span>
            <u>{f.ext}</u>
          </button>
        );
      })}
      {n > 0 && (
        <label className="kl-only">
          Only the {n === 1 ? "part" : `${n} parts`} picked
          <Toggle on={only} onChange={setOnly} label="Only the parts picked" />
        </label>
      )}
      <button className="kl-link" role="menuitem" onClick={() => setEvery(true)}>
        Every format
      </button>
    </div>
  );
}
