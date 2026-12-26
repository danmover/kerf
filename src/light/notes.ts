// What the person marked as wrong on the model, for the Test room's list: kept beside the project in this browser
// until it is sorted. (Not part of the design: a note is about it, and goes when it is dealt with.)

import { create } from "zustand";
import { onProjectDeleted, onProjectOpen } from "../app/project";
import type { V3 } from "../kernel/recipe";

export interface Note {
  id: string;
  no: number;
  /** the parts' name when it was made */
  name: string;
  text: string;
  /** the mark, pinned to a solid in its own frame, and the solids it is about */
  partId: string;
  ids: string[];
  line: V3[];
  /** for Claude: what was drawn, and where */
  says: string;
}

const KEY = "kerf.light.notes.v1";
/** projects whose notes are kept, the newest first */
const KEEP = 60;
type Kept = [project: string, notes: Note[]][];

function read(): Kept {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(all) ? (all as Kept).filter((k) => Array.isArray(k) && typeof k[0] === "string" && Array.isArray(k[1])) : [];
  } catch {
    return [];
  }
}
function write(project: string, notes: Note[]) {
  const rest = read().filter(([p]) => p !== project);
  try {
    localStorage.setItem(KEY, JSON.stringify((notes.length ? [[project, notes], ...rest] : rest).slice(0, KEEP)));
  } catch {
    // (no room or no storage: the notes last as long as the project is open)
  }
}

export const useNotes = create<{ project: string | null; notes: Note[]; shown: string | null }>(() => ({ project: null, notes: [], shown: null }));

const put = (notes: Note[]) => {
  useNotes.setState({ notes });
  const { project } = useNotes.getState();
  if (project) write(project, notes);
};

const short = (v: number) => Math.round(v * 100) / 100;

/** Put a mark on the list; its number stays its own until it is sorted. */
export function addNote(m: Omit<Note, "id" | "no" | "text">, text = ""): Note {
  const { notes } = useNotes.getState();
  const no = notes.reduce((n, x) => Math.max(n, x.no), 0) + 1;
  const note: Note = { ...m, line: m.line.map((p) => p.map(short) as V3), id: `${Date.now().toString(36)}-${no}`, no, text };
  put([...notes, note]);
  return note;
}
export const writeNote = (id: string, text: string) => put(useNotes.getState().notes.map((n) => (n.id === id ? { ...n, text } : n)));
export function sortNote(id: string) {
  put(useNotes.getState().notes.filter((n) => n.id !== id));
  if (useNotes.getState().shown === id) useNotes.setState({ shown: null });
}
export const showNote = (id: string | null) => useNotes.setState({ shown: id });

onProjectOpen((p) => useNotes.setState({ project: p.id, notes: read().find(([k]) => k === p.id)?.[1] ?? [], shown: null }));
onProjectDeleted((id) => write(id, []));
