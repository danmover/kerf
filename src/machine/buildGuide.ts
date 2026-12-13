// The guide reads the same fastener stacks as exploded view, and the same
// wire rows and physical checks as the build pack. No project edits.
import { planExplode, type ExplodeMove } from "../core/explode";
import { findHolds, type MeshLookup } from "../core/holds";
import type { Model, EvalPart } from "../core/model";
import { hashString } from "../kernel/recipe";
import { testPlan } from "./pack";
import { componentBodies, componentPositions, wireList, type WireRow } from "./wiring";
import { wiringSteps } from "./wiringSteps";

export type Phase = "Assemble" | "Wire" | "Test";
export interface GuideStep {
  phase: Phase;
  title: string;
  instructions: string[];
  parts: string[];
  tool?: string;
  move?: ExplodeMove;
  wires: WireRow[];
  required?: boolean;
}
const end = (e: WireRow["from"]) => e.comp + " / " + e.label;
export const wireText = (r: WireRow) => `${r.id}  ${end(r.from)} → ${end(r.to)}`;
function toolFor(p: EvalPart, move?: ExplodeMove) {
  if (p.fastener?.tool) return p.fastener.tool;
  if (p.fastener?.key) return p.fastener.key + " mm hex key";
  if (p.libKind === "nut" || move?.via === "nut") return "Matching spanner";
  if (p.libKind === "screw" || move?.via === "screw" || move?.via === "set") {
    if (/socket|button|allen|hex key/i.test(p.label)) return "Matching hex key";
    if (/hex head/i.test(p.label)) return "Matching spanner";
    return "Driver matching the screw head";
  }
}

export function guideSteps(model: Model, mesh?: MeshLookup, routed?: Map<string, number>) {
  const holds = findHolds(model, mesh);
  const plan = planExplode(model, { mesh, holds });
  const stacks = new Map(holds.stacks.map((s) => [s.screw.id, s]));
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const groups = new Map<string, GuideStep>();
  const steps: GuideStep[] = [];
  for (const id of plan.order) {
    const p = byId.get(id)!;
    const move = plan.moves.get(id);
    const parent = move?.from ? byId.get(move.from) : null;
    const group = parent && groups.get(parent.id);
    if (group && move?.via === "rigid") {
      group.parts.push(id);
      if (p.libKind === "insert") group.instructions.push("Prepare the threaded insert " + p.label + " in its pocket before fitting the unit.");
      if (p.held && !group.instructions.includes("Retention · " + p.held)) group.instructions.push("Retention · " + p.held);
      groups.set(id, group);
      continue;
    }
    const where = parent ? ` on ${parent.label}` : " in its shown position";
    const instruction =
      move?.via === "base" || !steps.length
        ? "Start with this reference part. Orient it as shown."
        : move?.via === "screw" || move?.via === "set"
          ? "Align the screw" + where + ". Check head seating and thread engagement."
          : move?.via === "fit"
            ? "Align the mating features" + where + ". Verify the fit before seating."
            : move?.via === "free"
              ? "Position the part as shown. Kerf could not infer a fastening point."
              : "Position " + p.label + where + ". Check its orientation and clearance.";
    const step: GuideStep = { phase: "Assemble", title: p.label, parts: [id], wires: [], move, tool: toolFor(p, move), instructions: [instruction] };
    if (p.held) step.instructions.push("Retention · " + p.held);
    if (p.kind === "part") step.instructions.push((p.processNone ? "Source separately" : p.process?.id.replaceAll("_", " ") || "Process unspecified") + " · " + p.material);
    const stack = stacks.get(id);
    if (stack) {
      const layers = [...new Set(stack.layers.filter(l => l.part !== p).sort((a,b) => a.a - b.a).map(l => l.part))];
      if (layers.length) step.instructions.push("From the head · " + layers.map(x => x.label).join(" → "));
      if (stack.hinge) step.instructions.push("Pivot joint. Check that the moving parts turn freely.");
      if (stack.gap) step.instructions.push("Check a " + stack.gap.size.toFixed(2) + " mm gap in this stack before tightening.");
      if (!stack.host && !stack.bought && !stack.set) step.instructions.push("Confirm what the thread engages with. No receiver was identified in the model.");
    }
    groups.set(id, step);
    steps.push(step);
  }
  const m = model.machine;
  if (!m) return steps;
  const rows = wireList(m, componentPositions(model), routed, componentBodies(model));
  const wiring = wiringSteps(m, rows);
  const byWire = new Map(rows.map((r) => [r.id, r]));
  const cables: Array<{ step: GuideStep; last: boolean }> = [];
  for (const w of wiring.steps) {
    const wires = w.wires.map((id) => byWire.get(id)!);
    const instructions = ["Fit to " + w.where + ".", ...w.notes];
    if (w.fixedMm !== undefined && w.runMm !== undefined && w.fixedMm < w.runMm)
      instructions.push(`Lead too short. Available ${w.fixedMm} mm, routed run ${w.runMm} mm.`);
    cables.push({ step: { phase: "Wire", title: w.what, parts: [], wires, instructions }, last: !!w.power });
  }
  for (const r of wiring.cut) {
    const fits = wiring.fits.get(r.id);
    const instructions = [
      [
        r.color + (r.colorSuggested ? " (suggested)" : ""),
        r.gauge ? `${r.gauge} AWG${r.gaugeSuggested ? " (suggested)" : ""}` : "",
        r.lengthMm ? `${r.lengthMm} mm ${r.lengthRouted ? "including slack" : "estimated · verify on the assembly"}` : "Measure along the actual route",
      ]
        .filter(Boolean)
        .join(" · "),
    ];
    if (fits?.[0]) instructions.push(end(r.from) + " — " + fits[0]);
    if (fits?.[1]) instructions.push(end(r.to) + " — " + fits[1]);
    cables.push({
      step: { phase: "Wire", title: r.label || r.net || r.id, parts: [], wires: [r], instructions, tool: "Wire cutters and stripper" },
      last: r.kind === "power",
    });
  }
  for (const { step } of cables.sort((a, b) => Number(a.last) - Number(b.last))) steps.push(step);
  for (const t of testPlan(m)) {
    const parts = model.parts.filter((p) => t.parts?.includes(p.name)).map((p) => p.id);
    steps.push({
      phase: "Test",
      title: t.title,
      parts,
      wires: [],
      instructions: [t.steps, ...(t.expected ?? []), ...(t.pass ? ["Pass when " + t.pass] : [])],
      required: t.required,
    });
  }
  return steps;
}

export function guideKey(project: string, source: string, steps: GuideStep[]) {
  // The routing worker may finish while the guide is open. A change in
  // estimated cut length alone should not reset the step currently in view.
  return (
    "kerf.guide.1." + project + "." + hashString(source + "\n" + JSON.stringify(steps.map((s) => [s.phase, s.title, s.parts, s.wires.map(wireText)])))
  );
}
export interface GuideProgress {
  at: number;
  done: number[];
  issues: number[];
}
export function readProgress(raw: string | null, n: number): GuideProgress {
  try {
    const data = JSON.parse(raw || "null");
    const valid = (v: number) => Number.isInteger(v) && v >= 0 && v < n;
    const list = (xs: unknown): number[] => (Array.isArray(xs) ? [...new Set<number>(xs.filter(valid))] : []);
    const issues = list(data.issues);
    return { at: valid(data.at) ? data.at : 0, done: list(data.done).filter((i) => !issues.includes(i)), issues };
  } catch {
    return { at: 0, done: [], issues: [] };
  }
}
export function stepText(step: GuideStep, index: number, total: number) {
  return [`Kerf · ${step.phase} · ${index + 1}/${total}`, step.title, step.tool, ...step.wires.map(wireText), ...step.instructions]
    .filter(Boolean)
    .join("\n");
}
