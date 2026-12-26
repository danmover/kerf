// What Kerf Light's screen is showing: the room, the panel open at the side, the menu. The design, the selection and
// the conversation live where they always have (core/engine, app/view, ai/chat).

import { create } from "zustand";
import { onProjectOpen } from "../app/project";
import { requestCamera, useView } from "../app/view";
import { viewport } from "../app/viewportApi";

export type Room = "design" | "test" | "build";
export const ROOMS: readonly Room[] = ["design", "test", "build"];

interface LightState {
  room: Room;
  /** one of today's panels, open at the right in place of the cards (an id from ui/panelDefs) */
  side: string | null;
  /** the reply put away with its cross: it stays away until there is a newer one */
  quiet: string | null;
  /** the question open in the Test room */
  question: string | null;
  /** how much of the build the story strip shows, 0 to 1 */
  story: number;
  storyPlaying: boolean;
}

const START: LightState = { room: "design", side: null, quiet: null, question: null, story: 1, storyPlaying: false };
export const useLight = create<LightState>(() => ({ ...START }));

export const openSide = (id: string | null) => useLight.setState({ side: id });
export const toggleSide = (id: string) => useLight.setState((s) => ({ side: s.side === id ? null : id }));

/** the camera went to a finding's parts: it comes back once that is let go */
let away = false;
export function lookAt(parts: string[]) {
  away = true;
  viewport()?.focus(parts);
}
export function lookBack() {
  if (away) requestCamera("fit");
  away = false;
}

/** Go to a room. What one room lays over the model (parts taken apart, a finding pinned) stays behind with it. */
export function enterRoom(room: Room) {
  if (useLight.getState().room === room) return;
  useLight.setState({ room, side: null, question: null, story: 1, storyPlaying: false });
  lookBack();
  useView.setState({ explode: 0, focusCheck: null, focusParts: [], hiddenIds: [], isolate: false });
}

onProjectOpen(() => {
  away = false;
  useLight.setState({ ...START });
});
