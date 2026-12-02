// The steps a drag of a handle in the 3D view takes: the ones that suit the zoom, or a step set in Settings → Mouse
// and keys, which [ and ] change while dragging (kept for the drags after). Every handle takes its steps from here:
// the part's arrows, squares and rings, the sizes' arrows, a face pushed or pulled, a round's arrow and the tools'
// handles.

import { DRAG_STEPS, TURN_STEPS, dragStepFor, nextStep, stepKey } from "../../app/handleMath";
import { updateSettings, useSettings } from "../../app/settings";
import { fmtNum } from "../../lang/values";

/** A drag's step where it starts (mm): the one set, or the one that suits the zoom there (mm per pixel). */
export const startStep = (mmPerPixel: number): number => dragStepFor(mmPerPixel, useSettings.getState().dragStep);

/** A turn's step (degrees). */
export const turnStepNow = (): number => useSettings.getState().turnStep;

/** [ or ] while dragging: the step one finer or coarser than `step`, kept for the drags after; null for other keys. */
export function steppedBy(key: string, step: number): number | null {
  const k = stepKey(key);
  if (!k) return null;
  const next = nextStep(DRAG_STEPS, step, k);
  updateSettings({ dragStep: next });
  return next;
}

/** [ or ] while turning: the turn's step one finer or coarser, kept; null for other keys. */
export function turnSteppedBy(key: string): number | null {
  const k = stepKey(key);
  if (!k) return null;
  const next = nextStep(TURN_STEPS, turnStepNow(), k);
  updateSettings({ turnStep: next });
  return next;
}

/** What a drag's pill says of its steps when they are set rather than the zoom's (a turn's, other than 15°). */
export function stepWords(turn = false): string {
  const s = useSettings.getState();
  if (turn) return s.turnStep !== 15 ? ` · ${s.turnStep}° steps` : "";
  return s.dragStep ? ` · ${fmtNum(s.dragStep, 1)} mm steps` : "";
}
