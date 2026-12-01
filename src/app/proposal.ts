// Claude's change, shown before you take it (ui/ProposalLayer.tsx): when a reply of Claude's reshapes, adds, moves or
// takes away parts and "Show Claude's changes first" is on (Settings, Claude), the 3D view draws the design as it was
// with the change over it as glass, and a bar to keep the change or discard it, with what it did to the checks.
//
// Claude has built and checked the change by then, so the design itself holds it: only the 3D view draws the parts
// as they were (ui/Viewport.tsx reads proposedParts). Keeping lets the view draw the design as it is, the change
// landing in it with its change transition; discarding records the design as it was (chat.ts revertTurn). Anything
// that changes the design keeps the change and builds on it: an edit, another message to Claude, another design.

import { create } from "zustand";
import { evaluateOnly, useDesign } from "../core/engine";
import { partChanges, type PartChange } from "../core/changes";
import { checksOf, type ChecksThen } from "../core/checkDelta";
import type { EvalPart, Model } from "../core/model";
import { useProject } from "./project";
import { useSettings } from "./settings";

export interface Proposal {
  /** the reply's change card (a chat "turn" item) */
  turn: string;
  before: string;
  after: string;
  /** the parts as Claude left them, which the change's glass is drawn from */
  parts: EvalPart[];
  /** the parts as they were before the reply, which the 3D view draws while the change waits */
  beforeParts: EvalPart[];
  /** what the change does, part by part */
  shifts: PartChange[];
  /** the checks with the change, and before the reply */
  now: ChecksThen | null;
  was: ChecksThen | null;
  /** put the design back as it was before the reply */
  discard: () => void;
  /** who made it, when not Kerf's own Claude ("Claude Code") */
  by?: string;
}

export type { ChecksThen };

export const useProposal = create<{ p: Proposal | null }>(() => ({ p: null }));

/** The checks of the design as it is, when they are for it (not still running for an earlier version). */
export function checksNow(): ChecksThen | null {
  const s = useDesign.getState();
  return s.report && s.reportRev >= s.rev ? checksOf(s.report) : null;
}

/**
 * At the end of a reply that changed the design: show the change over the design as it was, when the setting asks
 * for it and the change moves geometry (a change to the brief or a value that reshapes nothing lands as it is).
 * `beforeModel` is the design as the reply found it (null: `before` is evaluated again).
 */
export function proposeChange(o: { turn: string; before: string; after: string; beforeModel: Model | null; was: ChecksThen | null; discard: () => void; by?: string }) {
  if (!useSettings.getState().changesFirst) return;
  const s = useDesign.getState();
  if (s.source !== o.after || !s.model || useProject.getState().preview) return;
  const before = o.beforeModel ?? evaluateOnly(o.before);
  const shifts = partChanges(before, s.model);
  if (!shifts.length) return;
  useProposal.setState({ p: { turn: o.turn, before: o.before, after: o.after, parts: s.model.parts, beforeParts: before.parts, shifts, now: checksNow(), was: o.was, discard: o.discard, by: o.by } });
}

/** The parts the 3D view draws: the design's, or the parts as they were while a change of Claude's waits. */
export function proposedParts(parts: EvalPart[]): EvalPart[] {
  return useProposal.getState().p?.beforeParts ?? parts;
}

/** Keep the change: the view draws the design as it is, the change landing in it. */
export function keepProposal() {
  if (useProposal.getState().p) useProposal.setState({ p: null });
}

/** Discard the change: the design is recorded as it was before the reply (the view draws that already). */
export function discardProposal() {
  const p = useProposal.getState().p;
  if (!p) return;
  p.discard();
  useProposal.setState({ p: null });
}

// the design changed some other way (an edit, a message to Claude, a preview, another design): the change stays.
// Replaying the build (a view of its own) only looks: the change still waits when it closes.
useDesign.subscribe((s) => {
  const p = useProposal.getState().p;
  if (p && s.source !== p.after && !useProject.getState().preview?.own) useProposal.setState({ p: null });
});
