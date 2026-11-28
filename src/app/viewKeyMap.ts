// What a key does in the focused 3D view (ui/viewport/viewKeys.ts wires it): the arrow keys turn the model, Shift
// and the arrows slide it, + and - zoom, ] and [ step through the parts, Enter goes to the selection's toolbar, and
// Shift+F10 or the menu key opens the selection's menu.

export type ViewKeyAction =
  | { kind: "turn"; yaw: number; pitch: number }
  | { kind: "slide"; x: number; y: number }
  | { kind: "zoom"; steps: number }
  | { kind: "cycle"; dir: 1 | -1 }
  | { kind: "toolbar" }
  | { kind: "menu" };

/** A first press turns this far (degrees); each repeat of a held key a little more, so holding it turns steadily. */
export const TURN_STEP = 15;
export const TURN_REPEAT = 5;
/** A press slides the view by this share of its height. */
export const SLIDE_STEP = 0.1;
export const SLIDE_REPEAT = 0.035;

type KeyLike = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "repeat">;

/** What a key does in the focused 3D view; null leaves it to the rest of Kerf. */
export function viewKeyAction(e: KeyLike): ViewKeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const turn = e.repeat ? TURN_REPEAT : TURN_STEP;
  const slide = e.repeat ? SLIDE_REPEAT : SLIDE_STEP;
  const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] as [number, number] | undefined;
  if (arrow) return e.shiftKey ? { kind: "slide", x: arrow[0] * slide, y: arrow[1] * slide } : { kind: "turn", yaw: arrow[0] * turn, pitch: arrow[1] * turn };
  if (e.key === "+" || e.key === "=") return { kind: "zoom", steps: 1 };
  if (e.key === "-" || e.key === "_") return { kind: "zoom", steps: -1 };
  if (e.key === "]") return { kind: "cycle", dir: 1 };
  if (e.key === "[") return { kind: "cycle", dir: -1 };
  if (e.key === "Enter" && !e.shiftKey) return { kind: "toolbar" };
  if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") return { kind: "menu" };
  return null;
}

/** The part after (or before) the selected one among those showing, round and round; the first (or last) when none is selected. */
export function cyclePart(order: readonly string[], selected: readonly string[], dir: 1 | -1): string | null {
  if (!order.length) return null;
  const at = selected.length ? order.indexOf(selected[selected.length - 1]) : -1;
  if (at < 0) return dir > 0 ? order[0] : order[order.length - 1];
  return order[(at + dir + order.length) % order.length];
}
