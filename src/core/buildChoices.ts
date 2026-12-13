// Planner edits are independent candidates. They are never applied to the source they came from.
import type { EvalParam, EvalPart, Model } from "./model";
import type { Stack } from "./holds";
import { formatParamValue, setParamValue, setBlockProps } from "./sourceEdit";
import { quote } from "./brief";
import { parseShared } from "../lang/parser";
import { UNITS } from "../lang/lexer";
import { stockLengths, type HeadType } from "../library/fasteners";
import { threadSpec } from "../library/standards";
import { catalogPart } from "../machine/catalog";
import { electricalChecks } from "../machine/erc";
import { motorCurrentFor, motorStallFor } from "../machine/checks";
import type { CatalogPart, MachineComponent, MachineData, PinRef } from "../machine/types";
import { materialFit } from "../mfg/materials";
import { specToSource } from "../mfg/profiles";
import type { ProcessId } from "../mfg/types";

export interface Choice {
  label: string;
  source: string;
}
export type Method = ProcessId | "inherit" | "buy";
export function paramUnit(p: EvalParam) {
  const match = /^-?\d+(?:\.\d+)?\s*([a-zA-Z%]*)$/.exec(p.text.trim());
  if (!match || p.locked || typeof p.value !== "number") return null;
  const unit = match[1];
  return { unit, scale: UNITS[unit] ?? 1 };
}

export function samples(src: string, p: EvalParam, from: number, to: number, n: number): Choice[] {
  const u = paramUnit(p);
  if (!u || !Number.isFinite(from) || !Number.isFinite(to) || !Number.isInteger(n) || n < 2 || n > 6 || from === to) return [];
  if (Math.min(from, to) * u.scale < (p.min ?? -Infinity) || Math.max(from, to) * u.scale > (p.max ?? Infinity)) return [];
  const seen = new Set([formatParamValue(p, p.value)]);
  const choices: Choice[] = [];
  for (let i = 0; i < n; i++) {
    const val = (from + ((to - from) * i) / (n - 1)) * u.scale,
      formatted = formatParamValue(p, val);
    if (!Number.isFinite(val) || seen.has(formatted)) continue;
    seen.add(formatted);
    choices.push({ label: p.name + " = " + formatted, source: setParamValue(src, p, val) });
  }
  return choices;
}

export function makeChoice(src: string, p: EvalPart, method: Method, material: string): Choice | string {
  if (p.kind !== "part" || p.locked || p.insert || p.split?.piece !== undefined) return "Choose an editable, unsplit part.";
  const props: Record<string, string | null> = {};
  if (method === "buy") props.process = "false";
  else if (method === "inherit") props.process = null;
  else {
    if (!material.trim()) return "Select a material.";
    const fit = materialFit(material, method);
    if (fit.status === "fail") return fit.detail;
    if (p.process?.id !== method || p.processInherited) props.process = specToSource({ id: method, settings: {} });
    if (material !== p.material) props.material = quote(material);
  }
  const source = setBlockProps(src, p.name, props);
  if (source === src) return "Choose a different process or material.";
  return { source, label: p.name + " · " + (method === "buy" ? "buy or make by hand" : method === "inherit" ? "project default" : method + " / " + material) };
}

function directCall(src: string, name: string) {
  const s = parseShared(src).program.stmts.find((s) => s.k === "component" && s.name === name);
  if (s?.k !== "component") return;
  const callee = s.call.callee;
  if (callee.k === "member" && callee.obj.k === "ident" && callee.obj.name === "lib") return { args: s.call.args, name: callee.name };
}

/** Minimum head-to-receiver distance only. A screw that just reaches the
 * receiver has no thread engagement. This does not set an allowable load. */
export function screwReach(s: Stack) {
  if (s.set || !s.measured) return;
  const receiver = s.layers.find((l) => l.part === s.host && l.b > 0);
  if (receiver) return Math.max(0, receiver.a);
  if (s.host) return;
  // Keep to the contiguous layers touching the head. A part past an air gap
  // may be unrelated and an external receiver may not be modelled at all.
  let reach = 0;
  for (const l of s.layers) {
    if (l.a > reach + 0.1) break;
    reach = Math.max(reach, l.b);
  }
  return reach || undefined;
}

export function screwChoices(src: string, p: EvalPart, stacks: Stack[] = []): (Choice & { length: number; reach?: number })[] {
  const f = p.fastener,
    call = directCall(src, p.name),
    thread = threadSpec(f?.size);
  if (p.locked || !f?.head || !thread || call?.name !== "screw") return [];
  const arg = (call.args.find((a) => a.name === "length") ?? call.args.filter((a) => !a.name)[1])?.value;
  if (arg?.k !== "num" || (arg.unit && arg.unit !== "mm")) return [];
  const checks = stacks
    .filter((s) => s.screw.name === p.name)
    .map((s) => {
      const reach = screwReach(s);
      // Flat heads are dimensioned from the top, unlike other screws.
      return reach === undefined ? 0 : reach + Math.max(0, (f.length ?? s.length) - s.length);
    });
  const reach = Math.max(0, ...checks);
  return stockLengths(f.head as HeadType, thread)
    .filter((l) => l !== f.length && l > reach + 0.01)
    .sort((a, b) => Math.abs(a - (f.length ?? 0)) - Math.abs(b - (f.length ?? 0)))
    .map((length) => ({
      length,
      reach: reach || undefined,
      label: p.name + " · " + f.size + " × " + length + " mm",
      source: src.slice(0, arg.span.start) + length + (arg.unit ?? "") + src.slice(arg.span.end),
    }));
}

function wiring(m: MachineData) {
  const id = (p: PinRef) => [p.comp, p.index, p.pin, p.spot];
  return JSON.stringify([m.nets.map((n) => n.pins.map(id)), m.wires.map((w) => [id(w.a), id(w.b)])]);
}
function failures(m: MachineData) {
  return electricalChecks(m, { motorCurrent: motorCurrentFor(m), motorStall: motorStallFor(m) }).filter((c) => c.status === "fail");
}
export function substitute(src: string, model: Model, c: MachineComponent, next: CatalogPart, evaluate: (source: string) => Model): Choice | string {
  const m = model.machine,
    prior = catalogPart(c.catalogId);
  if (!m || !prior || prior.kind !== next.kind || prior.id === next.id) return "Choose a different part in this family.";
  if (model.parts.some((p) => p.name === c.name && p.locked)) return "Unlock the part before replacing it.";
  if (c.measured || c.price !== undefined || c.buyUrl || c.pcb)
    return "Review the existing measurements, supplier or PCB footprint in the editor before changing this part.";
  const arg = directCall(src, c.name)?.args[0]?.value;
  if (arg?.k !== "str" || arg.v !== c.catalogId) return "This part is selected by an expression. Edit that expression directly.";
  const used = [...m.nets.flatMap((n) => n.pins), ...m.wires.flatMap((w) => [w.a, w.b])].filter((p) => p.comp === c.name);
  for (const ref of used) {
    const a = prior.pins.find((p) => p.id === ref.pin),
      b = next.pins.find((p) => p.id === ref.pin);
    if (
      !a ||
      !b ||
      (["type", "through", "side", "port", "bus", "channel", "mcu", "stack"] as const).some((k) => a[k] !== b[k]) ||
      (ref.spot && !next.spots?.some((s) => s.id === ref.spot))
    )
      return "Incompatible connection at " + c.name + "." + ref.pin + ". Review the wiring first.";
  }
  const source = src.slice(0, arg.span.start) + quote(next.id) + src.slice(arg.span.end);
  const after = evaluate(source);
  const error = after.diagnostics.find((d) => d.severity === "error");
  if (error) return error.message;
  const changed = after.machine;
  if (!changed?.components.some((x) => x.name === c.name && x.catalogId === next.id) || wiring(m) !== wiring(changed))
    return "This swap changes the wiring. Review the connections first.";
  const before = new Set(failures(m).map((x) => x.id + " " + x.detail));
  const problem = failures(changed).find((x) => !before.has(x.id + " " + x.detail));
  if (problem) return problem.title + " — " + problem.detail;
  return { source, label: c.name + " · " + next.name };
}
