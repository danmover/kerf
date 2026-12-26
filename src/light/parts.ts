// The parts list of Kerf Light: a design's solids as a person would name them. Groups first, the parts of a group
// inside it, and its screws, nuts and washers on one line at the end.

import type { EvalParam, EvalPart, Model } from "../core/model";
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

/**
 * The checks name parts as the design's text does ("prop_1 hits rear_pod"); a person reads "Prop 1 hits Rear pod".
 * Only names that are plainly names are changed: ones with an underscore or a number. One that is also an ordinary
 * word ("base", "arm") is left as it stands.
 */
export function inWords(parts: readonly EvalPart[]): (text: string) => string {
  const names = new Map<string, string>();
  for (const p of parts) if (!names.has(p.name) && /[_\d]/.test(p.name)) names.set(p.name, nameOf(p).name);
  return (text) => text.replace(/\b[a-z]\w*[_\d]\w*\b(?!\.\w|\()/gi, (w) => names.get(w) ?? w);
}

/** "Reach: axle to wall, mm" is a name and an explanation; the unit is beside the value already. */
export function sizeName(p: Pick<EvalParam, "name" | "desc">): { name: string; more: string; unit: string } {
  const tail = /,?\s*\(?\b(mm|N|N·mm|A|V|W|g|kg|rpm|%)\)?\.?$/.exec(p.desc ?? "");
  const desc = (tail ? p.desc!.slice(0, tail.index) : (p.desc ?? "").replace(/,?\s*\(?\bdeg(?:rees)?\)?\.?$/i, "")).trim();
  const unit = tail?.[1] ?? "";
  if (!desc) return { name: asWords(p.name), more: "", unit };
  const m = /^([^:(]{2,34})(?::\s+|\s+\()(.+?)\)?$/.exec(desc);
  return m ? { name: m[1].trim(), more: m[2].trim(), unit } : { name: desc, more: "", unit };
}

/** The same for sizes: "Set cam_tilt to 35" reads "Set Camera uptilt to 35". */
export function sizesInWords(params: readonly Pick<EvalParam, "name" | "desc">[]): (text: string) => string {
  const names = new Map(params.map((p) => [p.name, sizeName(p).name]));
  return (text) => text.replace(/\b[a-z]\w*\b/gi, (w) => (/_|\d/.test(w) ? (names.get(w) ?? w) : w));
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

/** The thing a solid belongs to: a bought motor is one thing, whatever number of solids it is drawn with. */
export const thingOf = (id: string) => id.split(".")[0];
/** How many things these solids are. */
export const countThings = (ids: readonly string[]) => new Set(ids.map(thingOf)).size;

const HARDWARE: [string, string][] = [
  ["screw", "screws"],
  ["nut", "nuts"],
  ["washer", "washers"],
  ["insert", "inserts"],
  ["standoff", "standoffs"],
];

/** "4 screws", "12 screws and nuts": fasteners by what they are, not all listed as if each kind were there. */
export function hardwareName(parts: readonly EvalPart[]): string {
  const n = parts.length;
  const kinds = HARDWARE.filter(([k]) => parts.some((p) => (p.libKind ?? "screw") === k));
  if (!kinds.length) return `${n} fastener${n === 1 ? "" : "s"}`;
  if (n === 1) return `1 ${kinds[0][0]}`;
  const words = kinds.map(([, many]) => many);
  if (words.length > 3) return `${n} screws and other fixings`;
  return `${n} ${words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words[0]}`;
}

const NUMBER = /\s+#?(\d{1,2})(?=$|[,\s(])/;
/** Parts alike but for a number in their names ("Spacer post 1, front left" and "Spacer post 2, front left") share this. */
const unnumbered = (s: string) => s.replace(NUMBER, "");

/** The lines of a list of parts, one for each thing that is different, with the fasteners gathered at the end. */
function lines(parts: EvalPart[], group: string): PartLine[] {
  const out: (PartLine & { names: string[] })[] = [];
  const screws: EvalPart[] = [];
  // a thing's line, by the thing, by what it is called, and by its shape and what it is called but for its number
  const at = new Map<string, PartLine & { names: string[] }>();
  for (const p of parts) {
    if (isFastener(p)) {
      screws.push(p);
      continue;
    }
    const thing = `thing ${thingOf(p.id)}`;
    let l = at.get(thing);
    if (!l) {
      const { name, note } = nameOf(p);
      const called = `name ${name}|${note}`;
      const alike = `like ${unnumbered(name)}|${note}|${p.hash}`;
      l = at.get(called) ?? at.get(alike);
      if (!l) out.push((l = { id: `${group}/${p.name}`, name, note, ids: [], icon: iconFor(p), kind: "part", kids: [], names: [] }));
      if (!l.names.includes(name)) l.names.push(name);
      for (const k of [thing, called, alike]) if (!at.has(k)) at.set(k, l);
    }
    l.ids.push(p.id);
  }
  const list: PartLine[] = out.map(({ names, ...l }) => {
    if (names.length < 2) return l;
    // several under one line lose the number that told them apart, unless another line would then read the same
    const plain = unnumbered(names[0]);
    const taken = out.some((o) => o.names !== names && o.names.some((n) => unnumbered(n) === plain));
    const nums = names.map((n) => NUMBER.exec(n)?.[1]).filter(Boolean);
    return { ...l, name: taken ? names[0].replace(NUMBER, ` ${nums.slice(0, -1).join(", ")} and ${nums[nums.length - 1]}`) : plain };
  });
  if (screws.length) list.push({ id: `${group}/screws`, name: hardwareName(screws), note: "", ids: screws.map((p) => p.id), icon: "bolt", kind: "screws", kids: [] });
  return list;
}

/** up to this many parts outside any group are lines of their own beside the groups */
const LOOSE_FEW = 3;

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
  return [...groups].flatMap(([key, parts]) => {
    const kids = lines(parts, key);
    const loose = !parts[0].group || parts[0].group === "Parts";
    if (loose && kids.length <= LOOSE_FEW) return kids;
    const name = loose ? "Other parts" : key;
    // (a group of one part is that part, under the group's name)
    return [{ id: key, name: cap(name), note: kids.length === 1 ? kids[0].note || (kids[0].kind === "part" ? kids[0].name : "") : "", ids: parts.map((p) => p.id), icon: kids.length === 1 ? kids[0].icon : groupIcon(name, parts[0]), kind: "group" as const, kids: kids.length === 1 ? [] : kids }];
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

/** The parts picked, named as the parts list names them. */
export function pickedName(list: PartLine[], ids: readonly string[], parts: readonly EvalPart[]): string {
  if (!ids.length) return "";
  const all = lineOfAll(list, ids);
  if (all) return all.name;
  const one = lineFor(list, ids[0]);
  // (some of a line's screws are those, not the whole line of them)
  const picked = parts.filter((p) => ids.includes(p.id));
  if (one?.line.kind === "screws" && picked.length && picked.every((p) => isFastener(p))) return hardwareName(picked);
  if (one && countThings(ids) === 1) return one.line.name;
  return `${countThings(ids)} parts`;
}
