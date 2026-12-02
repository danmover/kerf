// The steps a drag of a handle in the 3D view can be set to take in place of the ones that suit the zoom (Settings →
// Mouse and keys, or [ and ] while dragging), and the steps a turn can take. Kept apart, so the settings and the
// handles' arithmetic (app/handleMath.ts) share them without either pulling in the other.

/** millimetres */
export const DRAG_STEPS = [0.1, 0.5, 1, 2, 5, 10, 25] as const;
/** degrees */
export const TURN_STEPS = [1, 5, 15, 30, 45, 90] as const;
