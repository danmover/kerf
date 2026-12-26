// The parts list of Kerf Light: a design's solids as a person would name them. Groups first, the parts of a group
// inside it, and its screws, nuts and washers on one line at the end.

import type { EvalPart, Model } from "../core/model";
import { isFastener } from "../core/holds";
import { catalogPart } from "../machine/catalog";
import type { LightIcon } from "./icons";

export interface PartLine {
  id: string;
  name: string;
  /** what the name leaves out: the maker's name for it, the material it is cut from */
  note: string;
  ids: string[];
  icon: LightIcon;
  kind: "group" | "part" | "screws";
  kids: PartLine[];
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** "duct_body" read as words: "Duct body". Names written as words stay as they are. */
export function asWords(s: string): string {
  return /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(s) ? cap(s.replace(/_/g, " ")) : s;
}

/** A solid's name and what follows it: "Motor 1, rear right: T-Motor F60" is a name and the maker's own. */
export function nameOf(p: EvalPart): { name: string; note: string } {
  const label = (p.label || p.name).replace(/\s*#\d+$/, "").trim();
  if (label === p.name) return { name: asWords(p.name), note: "" };
  const m = /^([^:]{2,48}):\s+(.+)$/.exec(label);
  if (m) return { name: cap(m[1].trim()), note: m[2].trim() };
  return { name: asWords(label), note: "" };
}

const KIND_ICON: Record<string, LightIcon> = {
  battery: "battery",
  psu: "zap",
  regulator: "zap",
  esc: "zap",
  motor_driver: "zap",
  stepper_driver: "zap",
  fuse: "zap",
  controller: "cpu",
  circuit_board: "cpu",
  receiver: "cpu",
  camera: "camera",
  sensor: "scan-eye",
  stepper: "circle-dot",
  servo: "circle-dot",
  bldc: "circle-dot",
  gearmotor: "circle-dot",
  actuator: "circle-dot",
  fan: "circle-dot",
  propeller: "circle-dot",
  belt: "repeat",
  pulley: "repeat",
  connector: "cable",
  terminal: "cable",
  jack: "cable",
  switch: "power",
  extrusion: "ruler",
  rod: "ruler",
  rail: "ruler",
  lead_screw: "ruler",
};

export function iconFor(p: EvalPart): LightIcon {
  if (isFastener(p)) return "bolt";
  const cat = p.bom?.catalogId ? catalogPart(p.bom.catalogId) : undefined;
  if (cat && KIND_ICON[cat.kind]) return KIND_ICON[cat.kind];
  if (p.libKind === "bearing" || p.gear) return "circle-dot";
  if (p.libKind && KIND_ICON[p.libKind]) return KIND_ICON[p.libKind];
  if (p.sheet) return "layers";
  if (p.band || p.chain) return "repeat";
  return "box";
}

/** An icon for a group: what its name says it is, else its first part's. */
function groupIcon(name: string, first: EvalPart): LightIcon {
  const n = name.toLowerCase();
  if (/electr|board|control/.test(n)) return "cpu";
  if (/power|batter/.test(n)) return "battery";
  if (/\b(leg|foot|feet)\b/.test(n)) return "footprints";
  if (/head|camera|video|vision/.test(n)) return "camera";
  if (/motor|servo|drive|gimbal/.test(n)) return "circle-dot";
  if (/wir|cable/.test(n)) return "cable";
  return isFastener(first) ? "bolt" : "box";
}

/** The lines of a list of parts, one for each block of the source, with the fasteners gathered at the end. */
function lines(parts: EvalPart[], group: string): PartLine[] {
  const out = new Map<string, PartLine>();
  const screws: string[] = [];
  for (const p of parts) {
    if (isFastener(p)) {
      screws.push(p.id);
      continue;
    }
    let l = out.get(p.name);
    if (!l) out.set(p.name, (l = { id: `${group}/${p.name}`, ...nameOf(p), ids: [], icon: iconFor(p), kind: "part", kids: [] }));
    l.ids.push(p.id);
  }
  const list = [...out.values()];
  if (screws.length) list.push({ id: `${group}/screws`, name: screws.length === 1 ? "1 screw" : `${screws.length} screws, nuts and washers`, note: "", ids: screws, icon: "bolt", kind: "screws", kids: [] });
  return list;
}

export function partLines(model: Pick<Model, "parts">): PartLine[] {
  const shown = model.parts.filter((p) => !p.hidden);
  const groups = new Map<string, EvalPart[]>();
  for (const p of shown) {
    const g = p.group || "Parts";
    const list = groups.get(g);
    if (list) list.push(p);
    else groups.set(g, [p]);
  }
  // one group is no grouping: its parts are the list
  if (groups.size === 1) return lines(shown, "all");
  return [...groups].map(([name, parts]) => {
    const kids = lines(parts, name);
    // (a group of one part is that part, under the group's name)
    return { id: name, name: cap(name), note: kids.length === 1 ? kids[0].note || (kids[0].kind === "part" ? kids[0].name : "") : "", ids: parts.map((p) => p.id), icon: kids.length === 1 ? kids[0].icon : groupIcon(name, parts[0]), kind: "group" as const, kids: kids.length === 1 ? [] : kids };
  });
}

/** The line a picked solid belongs to, with the group it is in: the most exact line whose parts include it. */
export function lineFor(list: PartLine[], id: string): { line: PartLine; group: PartLine | null } | null {
  for (const l of list) {
    if (!l.ids.includes(id)) continue;
    const kid = l.kids.find((k) => k.ids.includes(id));
    return kid ? { line: kid, group: l } : { line: l, group: null };
  }
  return null;
}

/** The line whose parts are exactly the ones picked, if one's are. */
export function lineOfAll(list: PartLine[], ids: readonly string[]): PartLine | null {
  if (!ids.length) return null;
  const want = new Set(ids);
  for (const l of list) for (const x of [l, ...l.kids]) if (x.ids.length === want.size && x.ids.every((i) => want.has(i))) return x;
  return null;
}
