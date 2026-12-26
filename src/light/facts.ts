// What a part card says about the parts picked: how they are made or bought, how big and heavy they are, how they
// move. Plain words, read from the model and its built solids.

import type { EvalPart, Model } from "../core/model";
import { turns } from "../core/model";
import type { CheckItem, CheckReport } from "../core/checks";
import { isFastener } from "../core/holds";
import { weigher } from "../core/weights";
import { catalogPart } from "../machine/catalog";
import { materialDef } from "../library/materials";
import type { ProcessId } from "../mfg/types";
import { massText, type MeshLookup } from "../app/designStats";
import { fmtNum } from "../lang/values";
import type { LightIcon } from "./icons";
import { hardwareName } from "./parts";

export interface Fact {
  icon: LightIcon;
  label: string;
  text: string;
}

const MADE: Record<ProcessId, string> = {
  fdm: "Printed",
  sla: "Printed in resin",
  sls: "Printed in powder",
  metal_print: "Printed in metal",
  cnc_mill: "Milled",
  cnc_lathe: "Turned",
  injection: "Moulded",
  vacuum_cast: "Cast",
  die_cast: "Die cast",
  sand_cast: "Sand cast",
  investment_cast: "Investment cast",
  carbon_layup: "Laid up",
  sheet_metal: "Cut and bent",
  laser_cut: "Cut",
};

const instanceOf = (p: EvalPart) => p.id.split(".")[0];
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** the few things that are the same word for all of them, most common first */
function common(words: string[], most = 2): string {
  const n = new Map<string, number>();
  for (const w of words) if (w) n.set(w, (n.get(w) ?? 0) + 1);
  const list = [...n].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  if (list.length > most) return `${list.slice(0, most).join(", ")} and ${list.length - most} more`;
  return list.length > 2 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list.join(" and ");
}

/** "PETG", "6061-T6 aluminium": a material by the name people use */
const materialName = (m: string) => materialDef(m)?.label ?? m;

/** how the made ones of these parts are made: "Printed in PETG" */
function making(parts: EvalPart[]): string {
  const made = parts.filter((p) => p.kind === "part" && !p.processNone && !p.imported);
  if (!made.length) return "";
  return common(
    made.map((p) => {
      const verb = p.process ? MADE[p.process.id] : "Made";
      if (!p.material) return verb;
      return verb.includes(" in ") ? `${verb}, ${materialName(p.material)}` : `${verb} ${p.process?.id === "fdm" || !p.process ? "in" : "from"} ${materialName(p.material)}`;
    }),
  );
}

function buying(parts: EvalPart[]): Fact | null {
  const bought = parts.filter((p) => p.bom?.catalogId && !isFastener(p));
  if (!bought.length) return null;
  const seen = new Set<string>();
  let price = 0;
  let unpriced = 0;
  let n = 0;
  for (const p of bought) {
    const k = instanceOf(p);
    if (seen.has(k)) continue;
    seen.add(k);
    n++;
    const c = catalogPart(p.bom!.catalogId!)!;
    if (!c) continue;
    if (c.price_usd) price += c.price_per === "m" ? (c.price_usd * (p.bom!.length ?? 1000)) / 1000 : c.price_usd;
    else unpriced++;
  }
  const names = common(bought.map((p) => { const c = catalogPart(p.bom!.catalogId!); return c ? c.name : ""; }), 1);
  const cost = price > 0 ? `about US$${price < 10 ? price.toFixed(2) : fmtNum(Math.round(price), 0)}${unpriced ? " and up" : ""}` : "";
  return { icon: "shopping-cart", label: "Bought", text: [n > 1 && seen.size > 1 ? `${n} × ${names}` : names, cost].filter(Boolean).join(", ") };
}

/** A part's own size, longest side first, in the units people read: "120 × 40 × 5 mm". */
export function sizeOf(bbox: [readonly number[], readonly number[]]): string {
  const d = [0, 1, 2].map((i) => bbox[1][i] - bbox[0][i]).sort((a, b) => b - a);
  return `${d.map((v) => fmtNum(v, v < 10 ? 1 : 0)).join(" × ")} mm`;
}

function moving(parts: EvalPart[]): string {
  const m = parts.map((p) => p.motion).filter((x) => turns(x));
  if (!m.length) return "";
  if (m.some((x) => x!.kind === "slide")) {
    const s = m.find((x) => x!.kind === "slide")!;
    return s.travel ? `Slides ${fmtNum(Math.abs(s.travel), 0)} mm` : "Slides";
  }
  if (m.every((x) => x!.kind === "swing")) return "Swings";
  return m.length === parts.length ? "Turns" : "Has parts that turn";
}

export function factsFor(model: Pick<Model, "parts">, ids: readonly string[], mesh: MeshLookup): Fact[] {
  const want = new Set(ids);
  const parts = model.parts.filter((p) => want.has(p.id));
  if (!parts.length) return [];
  const out: Fact[] = [];
  const bolts = parts.filter(isFastener);
  if (bolts.length === parts.length) {
    // ("Button head screw M3 × 8 mm, steel 10.9, black": what it is and its size come first)
    const sizes = common(bolts.map((p) => (p.bom?.description ?? p.label.replace(/\s*#\d+$/, "")).split(", ")[0]), 3);
    out.push({ icon: "bolt", label: plural(bolts.length, "piece"), text: sizes });
    const tools = common(bolts.map((p) => p.fastener?.tool ?? ""), 3);
    if (tools) out.push({ icon: "wrench", label: "Tool", text: tools });
  } else {
    const how = making(parts);
    if (how) out.push({ icon: "hammer", label: "Made", text: how });
    const b = buying(parts);
    if (b) out.push(b);
  }
  // the size of one of them, when they are all the same part
  const main = parts.filter((p) => !isFastener(p));
  const one = main.length && main.every((p) => p.hash === main[0].hash) ? mesh(main[0].hash) : undefined;
  if (one) out.push({ icon: "ruler", label: main.length > 1 ? `Size of each, ${main.length} of them` : "Size", text: sizeOf(one.bbox) });
  const weigh = weigher(model.parts as EvalPart[], (p) => {
    const m = mesh(p.hash);
    return m && { volume: m.volume, mesh: m.preview };
  });
  let g = 0;
  let known = true;
  for (const p of parts) {
    const w = weigh(p);
    if (w === undefined || !p.material) known = false;
    else g += w;
  }
  if (known && g > 0) out.push({ icon: "weight", label: "Weighs", text: massText(g) });
  const move = moving(parts);
  if (move) out.push({ icon: "repeat", label: "Moves", text: move });
  if (bolts.length && bolts.length < parts.length) out.push({ icon: "bolt", label: "With", text: hardwareName(bolts) });
  return out;
}

/** What the checks found on these parts, worst first. */
export function findingsOn(report: CheckReport | null, ids: readonly string[]): CheckItem[] {
  if (!report) return [];
  const want = new Set(ids);
  const rank = (s: string) => (s === "fail" ? 0 : 1);
  return report.items.filter((i) => (i.status === "fail" || i.status === "warn") && i.parts?.some((p) => want.has(p))).sort((a, b) => rank(a.status) - rank(b.status));
}
