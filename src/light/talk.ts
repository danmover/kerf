// What the bubble over the ask line says: Claude's work as it goes, then its reply.

import type { ChatItem } from "../ai/chat";

export interface Talk {
  id: string;
  /** what Claude is doing right now, while it works */
  doing: string;
  text: string;
  streaming: boolean;
  notice: Extract<ChatItem, { kind: "notice" }> | null;
  quick: Extract<ChatItem, { kind: "quick" }> | null;
  choice: Extract<ChatItem, { kind: "choice" }> | null;
  turn: Extract<ChatItem, { kind: "turn" }> | null;
  next: { label: string; prompt: string }[];
  /** steps done in this reply so far */
  steps: number;
}

/** The newest exchange, from the person's last message on. */
export function talkOf(items: readonly ChatItem[], busy: boolean): Talk | null {
  let from = -1;
  for (let i = items.length - 1; i >= 0; i--)
    if (items[i].kind === "user" && !(items[i] as Extract<ChatItem, { kind: "user" }>).midRun) {
      from = i;
      break;
    }
  const run = items.slice(from + 1);
  if (!run.length && !busy) return null;
  const t: Talk = { id: "", doing: "", text: "", streaming: false, notice: null, quick: null, choice: null, turn: null, next: [], steps: 0 };
  for (const it of run) {
    t.id = it.id;
    if (it.kind === "assistant") {
      if (it.text.trim()) {
        t.text = it.text;
        t.quick = null;
      }
      t.streaming = it.streaming;
      if (it.streaming) t.doing = it.text ? "Writing" : "Thinking";
    } else if (it.kind === "tool") {
      t.steps++;
      if (it.status === "running") t.doing = it.title;
    } else if (it.kind === "review" && it.status === "running") t.doing = "Checking its own work";
    else if (it.kind === "notice") t.notice = it;
    else if (it.kind === "quick") t.quick = it;
    else if (it.kind === "choice") t.choice = it.chosen ? null : it;
    else if (it.kind === "turn") t.turn = it;
    else if (it.kind === "suggest") t.next = it.options;
  }
  if (!busy) t.doing = "";
  else if (!t.doing) t.doing = "Working";
  if (!t.id) t.id = from >= 0 ? items[from].id : "";
  return t;
}
