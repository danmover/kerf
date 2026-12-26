// Projects, autosave and design history. Every change to a design is a
// change to its source text; this module records those changes as versions
// and provides undo and redo across editor, panel and AI edits.

import { create } from "zustand";
import * as db from "../persist/db";
import { clearKeptMeshes } from "../persist/geometryCache";
import { clearKeptAnswers } from "../kernel/checkMemory";
import { clearKeptSolids } from "../kernel/solidStore";
import type { BranchRecord, ProjectRecord, ScriptRecord, VersionRecord } from "../persist/db";
import { MAX_SCRIPTS, MAX_SCRIPT_CHARS, cleanScriptName, scriptNameProblem } from "../scripts/records";
import { MAX_OWN_BLOCKS, MAX_OWN_CHARS, MAX_OWN_FILES, MAX_OWN_FILE_CHARS, OWN_FILE, type FirmwareCodeRecord } from "../machine/firmware/ownCode";
import { MAIN, branchLine, branchList, branchNameProblem, branchOf, cleanBranchName, mainSource, merge3, mergeBase, mergedText, type MergeResult } from "../core/branches";
import { evaluateSource, loadSource, setSource, useDesign } from "../core/engine";
import { afterFrame } from "../core/slices";
import { describeChange } from "../core/sourceEdit";
import type { Model } from "../core/model";
import { templateById } from "../demos/templates";
import { backupFile, download, projectFile, readImportFile, safeFileName, type PackedFile, type ProjectFile } from "../persist/files";
import { copyAssets, exportAssets, importAssets, releaseAssetUrls } from "../persist/assets";
import { collectUnusedBlobs, getPackedBlob, putBlob, toBase64 } from "../persist/blobs";
import { onImportsChanged, setImports } from "../core/imports";
import { designTable, designsUsed, evalDesigns, setEvalDesigns } from "../lang/designs";
import type { ProjectImport } from "../kernel/imports";
import { go, toast, errorText } from "./ui";
import { resetView, useView } from "./view";
import { forgetAllRuns, forgetRuns } from "../agents/progress";
import { clearPacks, dropPack, getPack, projectKey, putPack } from "../persist/previews";

export type SaveState = "saved" | "saving" | "unsaved" | "error" | "memory";

/** A temporary source shown in the viewport and checks without becoming a version. */
export interface Preview {
  key: string;
  label: string;
  /** makes the previewed source real; shown as Apply on the preview banner */
  apply?: () => void;
  /** no banner (live adjustment while dragging a value) */
  quiet?: boolean;
  /** shown by a view with its own bar instead of the banner (the build film) */
  own?: boolean;
}

interface ProjectState {
  projects: ProjectRecord[];
  loaded: boolean;
  current: ProjectRecord | null;
  versions: VersionRecord[];
  undo: string[];
  redo: string[];
  save: SaveState;
  saveError: string;
  preview: Preview | null;
}

export const useProject = create<ProjectState>(() => ({
  projects: [],
  loaded: false,
  current: null,
  versions: [],
  undo: [],
  redo: [],
  save: "saved",
  saveError: "",
  preview: null,
}));

const get = useProject.getState;
const set = useProject.setState;

/** last committed source and its model, the base for the next version's summary */
let committed: { source: string; model: Model | null } = { source: "", model: null };
let typingTimer: ReturnType<typeof setTimeout> | null = null;
/** the real source while a preview is showing */
let previewBase: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const openListeners = new Set<(p: ProjectRecord) => void>();
export const onProjectOpen = (fn: (p: ProjectRecord) => void) => {
  openListeners.add(fn);
  return () => openListeners.delete(fn);
};
/** told just before the open project is left (closed, or another opened), with its design still open */
const leaveListeners = new Set<() => void>();
export const onProjectLeave = (fn: () => void) => {
  leaveListeners.add(fn);
  return () => leaveListeners.delete(fn);
};
function leaving() {
  if (!get().current) return;
  for (const l of leaveListeners) {
    try {
      l();
    } catch {
      /* a listener's trouble does not hold the project open */
    }
  }
}
const deleteListeners = new Set<(id: string) => void>();
export const onProjectDeleted = (fn: (id: string) => void) => {
  deleteListeners.add(fn);
  return () => deleteListeners.delete(fn);
};

export async function refreshProjects() {
  const persistent = await db.ensureOpen();
  const projects = (await db.getAll<ProjectRecord>("projects")).sort((a, b) => b.updatedAt - a.updatedAt);
  set({ projects, loaded: true, save: persistent ? get().save : "memory" });
  publishDesigns(true);
}

/**
 * Give the evaluator the other designs a design can place (component mount = design("Motor mount")), and read
 * the open design again when one it places has changed (an import, a sync, a project renamed).
 */
function publishDesigns(reread: boolean) {
  const open = get().current;
  const before = evalDesigns().table;
  // a design placed in another is its main branch, so trying something on a branch changes nothing that places it
  const table = designTable(get().projects.map((p) => (p.branch ? { ...p, source: mainSource(p) } : p)));
  setEvalDesigns(table, open?.id);
  if (!reread || !open) return;
  const src = useDesign.getState().source;
  if (!src || !/\bdesign\s*\(/.test(src)) return;
  const was = designsUsed(before, src);
  const now = designsUsed(table, src);
  const same = Object.keys(was).length === Object.keys(now).length && Object.values(now).every((d) => was[d.id]?.source === d.source && was[d.id]?.name === d.name);
  if (!same) setSource(src, { force: true });
}

export async function createProject(templateId: string, name?: string, source?: string, imports?: ProjectImport[], extra: Pick<ProjectRecord, "branch" | "branches" | "scripts" | "firmware"> = {}): Promise<ProjectRecord> {
  const t = templateById(templateId);
  const src = source ?? t?.source ?? "";
  const now = Date.now();
  const nameFromSrc = /design\s+"([^"]{1,120})"/.exec(src)?.[1];
  const p: ProjectRecord = { id: db.newId("prj"), name: name ?? (templateId === "blank" ? "Untitled design" : nameFromSrc ?? t?.name ?? "Untitled design"), source: src, template: templateId, createdAt: now, updatedAt: now, ...extra };
  if (imports?.length) p.imports = imports;
  await db.put("projects", p);
  await db.addVersion({ id: db.newId("ver"), projectId: p.id, ts: now, author: "system", message: t ? `Created from “${t.name}”` : "Created", source: src, ...(p.branch ? { branch: p.branch } : {}) });
  await refreshProjects();
  return p;
}

export async function openProject(id: string) {
  leaving();
  await flushPending();
  const p = await db.getOne<ProjectRecord>("projects", id);
  if (!p) {
    toast({ kind: "error", title: "That project no longer exists" });
    await refreshProjects();
    return;
  }
  // a branch that has gone (deleted on another device) leaves its design open on main
  if (p.branch && !p.branches?.some((b) => b.id === p.branch)) delete p.branch;
  const versions = await db.versionsFor(id);
  resetView();
  releaseAssetUrls();
  previewBase = null;
  set({ current: p, versions, undo: [], redo: [], save: db.persistent ? "saved" : "memory", preview: null });
  // the evaluator needs the imported files' analysis, and the other designs it may place, before it reads the source
  setImports(p.imports ?? []);
  publishDesigns(false);
  loadSource(p.source);
  committed = { source: p.source, model: useDesign.getState().model };
  // an empty design starts on its brief
  if (!committed.model?.parts.length) useView.setState({ dockTab: "brief", dockOpen: true });
  for (const l of openListeners) l(p);
  go({ name: "workspace" });
}

export async function closeProject() {
  leaving();
  endPreview();
  await flushPending();
  set({ current: null, versions: [], undo: [], redo: [] });
  setImports([]);
  await refreshProjects();
  go({ name: "home" });
}

/** Change the open project's imported files and save the record. */
export async function setProjectImports(imports: ProjectImport[]) {
  const cur = get().current;
  if (!cur) return;
  set({ current: { ...cur, imports } });
  setImports(imports);
  await flushPending();
  await saveNow();
}

// analysis computed on this device (for a file from a project file or an older Kerf) is stored with the project
onImportsChanged((list, reason) => {
  const cur = get().current;
  if (reason !== "analysed" || !cur) return;
  set({ current: { ...cur, imports: list } });
  scheduleSave();
});

function scheduleSave() {
  const cur = get().current;
  if (!cur) return;
  set({ save: db.persistent ? "unsaved" : "memory" });
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), 500);
}

async function saveNow() {
  saveTimer = null;
  const cur = get().current;
  if (!cur) return;
  const source = previewBase ?? useDesign.getState().source;
  const updated: ProjectRecord = { ...cur, source, updatedAt: Date.now() };
  set({ current: updated, save: db.persistent ? "saving" : "memory" });
  try {
    await db.put("projects", updated);
    set({ save: db.persistent ? "saved" : "memory", saveError: "" });
  } catch (e) {
    set({ save: "error", saveError: errorText(e) });
    toast({ kind: "error", title: "Could not save", detail: `${errorText(e)}. Export the project to keep a copy.` }, 9000);
  }
}

async function addVersion(author: VersionRecord["author"], message: string, source: string) {
  const cur = get().current;
  if (!cur) return;
  const v: VersionRecord = { id: db.newId("ver"), projectId: cur.id, ts: Date.now(), author, message, source, ...(cur.branch ? { branch: cur.branch } : {}) };
  set((s) => ({ versions: [...s.versions, v].slice(-300) }));
  try {
    await db.addVersion(v);
  } catch {
    /* the version stays in memory; saveNow reports storage problems */
  }
}

function summarise(model: Model | null, fallback: string) {
  const parts = model ? describeChange(committed.model, model) : [];
  return parts.length ? parts.slice(0, 4).join(", ") : fallback;
}

/**
 * Apply a whole new source as one undoable change with a version entry.
 * Used by the parameter panel, the AI, restore and the structure tree.
 */
export function commitSource(source: string, author: VersionRecord["author"], message?: string, opts: { undoBase?: string; evaluated?: Model | null } = {}) {
  source = afterSoon(source);
  // a commit made while previewing builds on what was previewed; one undo goes back past both
  const base = settlePreview();
  if (base !== null && source === base) return setSource(base);
  if (typingTimer) commitTyping();
  if (source === committed.source && source === useDesign.getState().source) return useDesign.getState().model!;
  // a parallel build previews uncommitted states; undo goes back to before it started
  const prev = opts.undoBase ?? base ?? useDesign.getState().source;
  const model = setSource(source, { evaluated: opts.evaluated });
  set((s) => ({ undo: [...s.undo, prev].slice(-200), redo: [] }));
  void addVersion(author, message ?? summarise(model, "Edited design"), source);
  committed = { source, model };
  scheduleSave();
  adoptDesignName(model);
  return model;
}

/** The edit commitSoon has still to make (see flushSoon): makes it, and says what it changed (null when it didn't). */
let soon: (() => { before: string; after: string } | null) | null = null;

/**
 * Commit an edit over the next frames, in two steps with a frame drawn before each: the design read and evaluated,
 * then shown (React, the view, the wiring, and the build and checks started). Letting go of a drag on the robot dog
 * did all of it in the pointer's release, one stop of 100 to 120 ms on dan's PC that the frame letting go waited
 * behind; in steps, the release is drawn at once and each step is a stop of its own, about half as long. Editing,
 * undoing or previewing before then makes it first (flushSoon), so edits keep their order. Left unmade when the design
 * changes some other way meanwhile (another opened): it was an edit of what was there.
 */
export function commitSoon(source: string, author: VersionRecord["author"], message: string): void {
  flushSoon();
  const base = useDesign.getState().source;
  let evaluated: Model | null = null;
  let done = false;
  const go = () => {
    if (done) return null;
    done = true;
    if (soon === go) soon = null;
    if (useDesign.getState().source !== base) return null;
    commitSource(source, author, message, { evaluated });
    return { before: base, after: useDesign.getState().source };
  };
  soon = go;
  void afterFrame()
    .then(() => {
      if (!done && useDesign.getState().source === base) evaluated = evaluateSource(source);
      return afterFrame();
    })
    .then(go);
}

/** Make the edit commitSoon has still to make, now: before anything else edits, undoes or previews the design. */
export function flushSoon(): { before: string; after: string } | null {
  return soon?.() ?? null;
}

/**
 * The edit commitSoon has still to make made first, and `source` with it: a source made from the design as it was
 * before that edit (read in the same moment, by the AI say) keeps that edit too, where the two change other lines.
 */
function afterSoon(source: string): string {
  const made = flushSoon();
  if (!made || source === made.after) return source;
  const r = merge3(made.before, made.after, source);
  return r.conflicts.length ? source : mergedText(r, () => "theirs");
}

/** A project still called "Untitled design" takes the name the design gives itself. */
function adoptDesignName(model: Model | null) {
  const cur = get().current;
  const name = model?.name?.trim();
  if (!cur || !name || cur.name !== "Untitled design" || name === cur.name) return;
  void renameProject(cur.id, name);
}

/** Live edit from the code editor: evaluate now, record a version once typing pauses. */
export function typeSource(source: string) {
  source = afterSoon(source);
  settlePreview();
  setSource(source);
  scheduleSave();
  if (typingTimer) clearTimeout(typingTimer);
  typingTimer = setTimeout(commitTyping, 1500);
}

function commitTyping() {
  if (typingTimer) clearTimeout(typingTimer);
  typingTimer = null;
  const { source, model } = useDesign.getState();
  if (source === committed.source) return;
  set((s) => ({ undo: [...s.undo, committed.source].slice(-200), redo: [] }));
  void addVersion("you", summarise(model, "Edited source"), source);
  committed = { source, model };
  adoptDesignName(model);
}

/** Something that undo and redo must wait for, such as a parallel build writing the design; returns why. */
let undoGuard: () => string | null = () => null;
export function setUndoGuard(fn: () => string | null) {
  undoGuard = fn;
}
function undoBlocked() {
  const why = undoGuard();
  if (why) toast({ kind: "info", title: why });
  return !!why;
}

export function undo() {
  flushSoon();
  // undo while previewing just ends the preview
  if (previewBase !== null) return endPreview(), true;
  if (undoBlocked()) return false;
  if (typingTimer) commitTyping();
  const { undo: u } = get();
  if (!u.length) return false;
  const prev = u[u.length - 1];
  const cur = useDesign.getState().source;
  const model = setSource(prev);
  committed = { source: prev, model };
  set((s) => ({ undo: s.undo.slice(0, -1), redo: [...s.redo, cur] }));
  scheduleSave();
  return true;
}

export function redo() {
  flushSoon();
  if (previewBase !== null) return endPreview(), true;
  if (undoBlocked()) return false;
  const { redo: r } = get();
  if (!r.length) return false;
  const next = r[r.length - 1];
  const cur = useDesign.getState().source;
  const model = setSource(next);
  committed = { source: next, model };
  set((s) => ({ redo: s.redo.slice(0, -1), undo: [...s.undo, cur] }));
  scheduleSave();
  return true;
}

export function restoreVersion(v: VersionRecord) {
  const when = new Date(v.ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  commitSource(v.source, "you", `Restored the version from ${when}`);
  toast({ kind: "success", title: "Version restored", detail: "Undo brings back what you had before." });
}

// ---------- branches ----------

/** Each branch's undo and redo while another is open, for this session (by project and branch). */
const stacks = new Map<string, { undo: string[]; redo: string[] }>();
const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** The id of the branch open now. */
export const openBranch = (p: ProjectRecord | null = get().current) => branchOf(p);

/** The open branch's versions, after those of the branches it was made from up to when it was (oldest first). */
export function branchVersions(s: Pick<ProjectState, "current" | "versions"> = get()): VersionRecord[] {
  return s.current ? branchLine(s.versions, branchList(s.current), branchOf(s.current)).versions : s.versions;
}

/** The open project's branches, main first, each with its latest design (the open one's is the design as it is). */
export function projectBranches(p: ProjectRecord | null = get().current): BranchRecord[] {
  if (!p) return [];
  const open = openBranch(p);
  const live = p.id === get().current?.id ? realSource() : p.source;
  return branchList(p).map((b) => (b.id === open ? { ...b, head: live } : b));
}

/** A branch of the open project by id or name (any case). */
export function findBranch(key: string): BranchRecord | undefined {
  const list = projectBranches();
  const k = cleanBranchName(key).toLowerCase();
  return list.find((b) => b.id === key) ?? list.find((b) => b.name.toLowerCase() === k);
}

/** Make `id` the open branch with this design; the branch left keeps its design, and each keeps its undo. */
function enterBranch(id: string, branches: BranchRecord[], source: string) {
  const cur = get().current!;
  const was = openBranch(cur);
  const live = useDesign.getState().source;
  stacks.set(`${cur.id}|${was}`, { undo: get().undo, redo: get().redo });
  const now = Date.now();
  const list = branches.map((b) => (b.id === was ? { ...b, head: live, updatedAt: b.head === live ? b.updatedAt : now } : b));
  const back = stacks.get(`${cur.id}|${id}`) ?? { undo: [], redo: [] };
  const next: ProjectRecord = { ...cur, branches: list.length > 1 ? list : undefined, source };
  if (id === MAIN) delete next.branch;
  else next.branch = id;
  set({ current: next, undo: back.undo, redo: back.redo });
  const model = setSource(source);
  committed = { source, model };
  scheduleSave();
}

/** Things that stop a branch being made, opened or merged now, as a message; null when it can go ahead. */
function branchBlocked(): string | null {
  if (!get().current) return "No design is open.";
  return undoGuard();
}

/**
 * Start a branch from the design as it is, or from an earlier version, and open it: changes made there stay off
 * the branch it came from until it is merged back. Returns why it couldn't, or null.
 */
export async function createBranch(name: string, opts: { from?: VersionRecord } = {}): Promise<string | null> {
  const blocked = branchBlocked();
  if (blocked) return blocked;
  const clean = cleanBranchName(name);
  const problem = branchNameProblem(clean, projectBranches());
  if (problem) return problem;
  endPreview();
  await flushPending();
  const list = projectBranches();
  const now = Date.now();
  const from = opts.from && list.some((b) => b.id === branchOf(opts.from)) ? branchOf(opts.from) : openBranch();
  const source = opts.from?.source ?? realSource();
  const b: BranchRecord = { id: db.newId("brn"), name: clean, from, base: source, head: source, createdAt: now, updatedAt: now };
  enterBranch(b.id, [...list, b], source);
  const parent = list.find((x) => x.id === from)?.name ?? MAIN;
  void addVersion("system", opts.from ? `Branched from ${parent} at the version from ${when(opts.from.ts)}` : `Branched from ${parent}`, source);
  return null;
}

/** Open another branch: the design becomes that branch's latest. Returns why it couldn't, or null. */
export async function switchBranch(id: string): Promise<string | null> {
  const blocked = branchBlocked();
  if (blocked) return blocked;
  if (id === openBranch()) return null;
  if (!projectBranches().some((b) => b.id === id)) return "That branch no longer exists.";
  endPreview();
  await flushPending();
  const list = projectBranches();
  enterBranch(id, list, list.find((b) => b.id === id)!.head);
  return null;
}

/** What merging one branch into the other would do; one must have been made from the other. */
export interface MergePlan {
  /** the ids of the branch whose changes go in and of the branch they go into */
  from: string;
  into: string;
  /** where the two last met, and each one's design now */
  base: string;
  ours: string;
  theirs: string;
  result: MergeResult;
  /** the branch has nothing the other lacks */
  upToDate: boolean;
}

/** Plan merging branch `from` into branch `into` (a branch into its parent, or the parent's changes into it), or say why not. */
export function planMerge(from: string, into: string): MergePlan | string {
  const list = projectBranches();
  const a = list.find((b) => b.id === from);
  const b = list.find((x) => x.id === into);
  if (!a || !b) return "That branch no longer exists.";
  if (a.id === b.id) return "A branch can't be merged into itself.";
  // the one made from the other keeps where they met
  const child = a.from === b.id ? a : b.from === a.id ? b : null;
  if (!child) return `“${a.name}” and “${b.name}” weren't made one from the other. Merge each into the branch it came from.`;
  const parent = child === a ? b : a;
  const base = mergeBase(child, parent.head, child.head);
  const result = merge3(base, b.head, a.head);
  const upToDate = !result.conflicts.length && mergedText(result, () => "ours") === b.head;
  return { from, into, base, ours: b.head, theirs: a.head, result, upToDate };
}

/**
 * Carry out a merge with the design it settles on (the plan's result with each conflict chosen), as one change on the
 * branch merged into, which opens if it isn't already. Undo takes it back. Returns why it couldn't, or null.
 */
export async function applyMerge(plan: MergePlan, text: string): Promise<string | null> {
  const blocked = branchBlocked();
  if (blocked) return blocked;
  endPreview();
  await flushPending();
  const list = projectBranches();
  const a = list.find((b) => b.id === plan.from);
  const b = list.find((x) => x.id === plan.into);
  if (!a || !b) return "That branch no longer exists.";
  if (a.head !== plan.theirs || b.head !== plan.ours) return "The design changed while the merge was being set up. Merge again to see it as it is now.";
  if (openBranch() !== b.id) enterBranch(b.id, list, b.head);
  // the branch made from the other notes where they met: its design went into its parent, or it took its parent's
  const childId = a.from === b.id ? a.id : b.id;
  const kind = childId === a.id ? "merged" : "took";
  const meet = { kind, source: plan.theirs, base: plan.base, ts: Date.now() } as const;
  set((s) => (s.current ? { current: { ...s.current, branches: s.current.branches?.map((x) => (x.id === childId ? { ...x, meets: [...(x.meets ?? []), meet].slice(-20) } : x)) } } : {}));
  commitSource(text, "you", kind === "merged" ? `Merged “${a.name}” into ${b.name}` : `Took ${a.name}'s changes into “${b.name}”`);
  return null;
}

/** Delete a branch and its versions; branches made from it now come from where it did. Main stays. */
export async function deleteBranch(id: string): Promise<string | null> {
  const blocked = branchBlocked();
  if (blocked) return blocked;
  if (id === MAIN) return "main can't be deleted.";
  const cur = get().current!;
  const gone = projectBranches().find((b) => b.id === id);
  if (!gone) return null;
  endPreview();
  await flushPending();
  const parent = gone.from || MAIN;
  if (openBranch() === id) {
    const list = projectBranches();
    enterBranch(parent, list, list.find((b) => b.id === parent)?.head ?? list[0].head);
  }
  // a branch made from it was made from its parent too, at or after where it was
  const after = projectBranches()
    .filter((b) => b.id !== id)
    .map((b) => (b.from === id ? { ...b, from: parent, base: gone.base, meets: [] } : b));
  set((s) => ({ current: s.current && { ...s.current, branches: after.length > 1 ? after : undefined }, versions: s.versions.filter((v) => branchOf(v) !== id) }));
  stacks.delete(`${cur.id}|${id}`);
  for (const v of await db.versionsFor(cur.id)) if (branchOf(v) === id) await db.remove("versions", v.id).catch(() => undefined);
  scheduleSave();
  return null;
}

/** Branches another device made join the open project's (account sync), without changing the design open here. */
export function adoptBranches(id: string, list: BranchRecord[]) {
  const cur = get().current;
  if (!cur || cur.id !== id) return;
  const open = openBranch(cur);
  // the open branch's latest design is the one here, whatever the list says
  set({ current: { ...cur, branches: list.map((b) => (b.id === open ? { ...b, head: cur.source } : b)) } });
}

/** Rename a branch (main keeps its name). Returns why it couldn't, or null. */
export function renameBranch(id: string, name: string): string | null {
  if (!get().current) return "No design is open.";
  if (id === MAIN) return "main keeps its name.";
  const clean = cleanBranchName(name);
  const list = projectBranches();
  const problem = branchNameProblem(clean, list, id);
  if (problem) return problem;
  if (!list.some((b) => b.id === id)) return "That branch no longer exists.";
  set((s) => (s.current ? { current: { ...s.current, branches: s.current.branches?.map((b) => (b.id === id ? { ...b, name: clean } : b)) } } : {}));
  scheduleSave();
  return null;
}

// ---------- scripts ----------

/** The open project's own scripts (see src/scripts/). */
export function projectScripts(p: ProjectRecord | null = get().current): ScriptRecord[] {
  return p?.scripts ?? [];
}

/** Add one of the open project's scripts, or change it (by id). Returns why it couldn't, or null. */
export function saveScript(s: ScriptRecord): string | null {
  const cur = get().current;
  if (!cur) return "No design is open.";
  const list = cur.scripts ?? [];
  const at = list.findIndex((x) => x.id === s.id);
  if (at < 0 && list.length >= MAX_SCRIPTS) return `A design keeps ${MAX_SCRIPTS} scripts at most.`;
  if (s.code.length > MAX_SCRIPT_CHARS) return `A script can be ${MAX_SCRIPT_CHARS / 1000}k characters at most.`;
  const problem = scriptNameProblem(s.name, list, s.id);
  if (problem) return problem;
  const clean: ScriptRecord = { ...s, name: cleanScriptName(s.name), updatedAt: Date.now() };
  set({ current: { ...cur, scripts: at >= 0 ? list.map((x) => (x.id === s.id ? clean : x)) : [...list, clean] } });
  scheduleSave();
  return null;
}

export function deleteScript(id: string) {
  const cur = get().current;
  if (!cur?.scripts?.some((x) => x.id === id)) return;
  const rest = cur.scripts.filter((x) => x.id !== id);
  set({ current: { ...cur, scripts: rest.length ? rest : undefined } });
  scheduleSave();
}

// ---------- firmware blocks' own code ----------

/** The open project's firmware blocks' own code (see src/machine/firmware/ownCode.ts). */
export function projectFirmware(p: ProjectRecord | null = get().current): FirmwareCodeRecord[] {
  return p?.firmware ?? [];
}

/** Keep these files as a firmware block's own code (all of its files). Returns why it couldn't, or null. */
export function saveFirmwareCode(block: string, files: FirmwareCodeRecord["files"]): string | null {
  const cur = get().current;
  if (!cur) return "No design is open.";
  const list = cur.firmware ?? [];
  const at = list.findIndex((x) => x.block === block);
  if (at < 0 && list.length >= MAX_OWN_BLOCKS) return `A design keeps own code for ${MAX_OWN_BLOCKS} firmware blocks at most.`;
  if (files.length > MAX_OWN_FILES) return `A sketch has ${MAX_OWN_FILES} files at most.`;
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (!OWN_FILE.test(f.path)) return `${f.path}: a file name is letters, digits, _ . and -, ending .ino, .h, .hpp, .c or .cpp (no folders).`;
    if (seen.has(f.path.toLowerCase())) return `There are two files called ${f.path}.`;
    seen.add(f.path.toLowerCase());
    if (f.content.length > MAX_OWN_FILE_CHARS) return `${f.path} is longer than ${MAX_OWN_FILE_CHARS / 1000}k characters.`;
    total += f.content.length;
  }
  if (total > MAX_OWN_CHARS) return `A sketch can be ${MAX_OWN_CHARS / 1000}k characters at most.`;
  const rec: FirmwareCodeRecord = { block, files: files.map((f) => ({ path: f.path, content: f.content })), updatedAt: Date.now() };
  set({ current: { ...cur, firmware: at >= 0 ? list.map((x) => (x.block === block ? rec : x)) : [...list, rec] } });
  scheduleSave();
  return null;
}

/** Forget a firmware block's own code. */
export function deleteFirmwareCode(block: string) {
  const cur = get().current;
  if (!cur?.firmware?.some((x) => x.block === block)) return;
  const rest = cur.firmware.filter((x) => x.block !== block);
  set({ current: { ...cur, firmware: rest.length ? rest : undefined } });
  scheduleSave();
}

// ---------- previews ----------

/**
 * Show another source in the viewport and checks without recording it. The
 * first preview remembers the real source; later ones replace the shown one.
 */
export function previewSource(preview: Preview, source: string) {
  source = afterSoon(source);
  if (typingTimer) commitTyping();
  if (previewBase === null) previewBase = useDesign.getState().source;
  set({ preview });
  setSource(source);
}

/** Return to the real source. With a key, only that preview ends. */
export function endPreview(key?: string) {
  if (previewBase === null || (key && get().preview?.key !== key)) return;
  const base = previewBase;
  previewBase = null;
  set({ preview: null });
  setSource(base);
}

/** End a preview that is only for looking (comparing with before), so an edit builds on the real design. */
export function endComparison() {
  const p = get().preview;
  if (p && !p.apply && !p.quiet) endPreview();
}

/** The real source, whether or not a preview is showing. */
export function realSource(): string {
  return previewBase ?? useDesign.getState().source;
}

/** Stop previewing and keep what is shown; returns the real source it replaced. */
function settlePreview(): string | null {
  if (previewBase === null) return null;
  const base = previewBase;
  previewBase = null;
  set({ preview: null });
  return base;
}

export async function flushPending() {
  if (typingTimer) commitTyping();
  if (saveTimer) {
    clearTimeout(saveTimer);
    await saveNow();
  }
}

export async function renameProject(id: string, name: string) {
  const clean = name.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 120);
  if (!clean) return;
  const p = await db.getOne<ProjectRecord>("projects", id);
  if (!p) return;
  const updated = { ...p, name: clean, updatedAt: Date.now() };
  await db.put("projects", updated);
  if (get().current?.id === id) set({ current: { ...get().current!, name: clean } });
  await refreshProjects();
}

export async function duplicateProject(id: string) {
  await flushPending();
  const p = await db.getOne<ProjectRecord>("projects", id);
  if (!p) return;
  const copy = await createProject(p.template, `${p.name} copy`, p.source, p.imports, { ...(p.scripts?.length ? { scripts: p.scripts } : {}), ...(p.firmware?.length ? { firmware: p.firmware } : {}) });
  await copyAssets(p.id, copy.id);
  if (p.thumbnail) await db.put("projects", { ...copy, thumbnail: p.thumbnail });
  const live = await getPack(projectKey(p.id));
  if (live) await putPack(projectKey(copy.id), live);
  await refreshProjects();
  toast({ kind: "success", title: "Project duplicated" });
}

export async function deleteProject(id: string) {
  await db.deleteProjectData(id);
  void dropPack(projectKey(id));
  forgetRuns(id);
  if (get().current?.id === id) set({ current: null });
  for (const l of deleteListeners) l(id);
  await collectUnusedBlobs().catch(() => 0);
  await refreshProjects();
}

/**
 * The open project changed on another device (account sync). Shows the new
 * design without recording a local edit; undo goes back to what was here.
 * With no record, only the version list is reloaded.
 */
export function applyRemoteProject(p: ProjectRecord | null, id: string) {
  const cur = get().current;
  if (!cur || cur.id !== id) return;
  if (p && !typingTimer) {
    const prev = useDesign.getState().source;
    set({ current: p });
    // files imported on the other device (their bytes arrived with the project)
    const names = (l?: ProjectImport[]) => (l ?? []).map((i) => `${i.name}:${i.hash}`).join("|");
    if (names(p.imports) !== names(cur.imports)) setImports(p.imports ?? []);
    if (p.source !== prev) {
      const model = setSource(p.source);
      committed = { source: p.source, model };
      set((s) => ({ undo: [...s.undo, prev].slice(-200), redo: [] }));
      toast({ kind: "info", title: "Updated from another device", detail: "Undo brings back what was here." }, 4000);
    }
  }
  void db.versionsFor(id).then((versions) => {
    if (get().current?.id === id) set({ versions });
  });
}

/** Stored bytes of the files a set of projects import, for project files and backups. */
async function packImportFiles(imports: ProjectImport[]): Promise<{ files: PackedFile[]; missing: string[] }> {
  const files: PackedFile[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const i of imports) {
    if (seen.has(i.hash)) continue;
    seen.add(i.hash);
    const a = await getPackedBlob(i.hash);
    if (a) files.push({ hash: i.hash, encoding: a.encoding, data: toBase64(a.data) });
    else missing.push(i.file);
  }
  return { files, missing };
}

export async function exportProject(id: string) {
  await flushPending();
  const p = await db.getOne<ProjectRecord>("projects", id);
  if (!p) return;
  const versions = (await db.versionsFor(id)).map(fileVersion);
  const assets = await exportAssets(id, [p.source, ...versions.map((v) => v.source), ...(p.branches ?? []).map((b) => b.head)]);
  const imports = p.imports ?? [];
  const { files, missing } = await packImportFiles(imports);
  const kept = imports.filter((i) => files.some((a) => a.hash === i.hash));
  download(projectFile(p.name, p.source, p.template, p.createdAt, versions, { assets, imports: kept, importFiles: files, ...fileExtras(p) }), safeFileName(p.name, "kerfproj"), "application/json");
  if (missing.length) toast({ kind: "warn", title: "Some imported files were left out", detail: `This browser does not have ${missing.join(", ")}.` }, 9000);
}

/** A version as a project file keeps it. */
const fileVersion = (v: VersionRecord) => ({ ts: v.ts, author: v.author, message: v.message, source: v.source, ...(v.branch ? { branch: v.branch } : {}) });

/** A project's branches as a project file keeps them. */
const fileExtras = (p: ProjectRecord) => ({ ...(p.branches?.length ? { branches: p.branches, ...(p.branch ? { branch: p.branch } : {}) } : {}), ...(p.scripts?.length ? { scripts: p.scripts } : {}), ...(p.firmware?.length ? { firmware: p.firmware } : {}) });

/** Imports a file; returns the project to open when the file held exactly one. */
export async function importProject(file: File): Promise<ProjectRecord | null> {
  try {
    const { projects: imported, files, warnings } = await readImportFile(file);
    for (const [hash, data] of files) await putBlob(hash, data);
    if (warnings.length) toast({ kind: "warn", title: "Part of the file could not be used", detail: [...new Set(warnings)].slice(0, 3).join(" ") }, 9000);
    let last: ProjectRecord | null = null;
    for (const imp of imported) {
      last = await createProject("imported", imp.name, imp.source, imp.imports, { ...(imp.branches ? { branches: imp.branches, ...(imp.branch ? { branch: imp.branch } : {}) } : {}), ...(imp.scripts ? { scripts: imp.scripts } : {}), ...(imp.firmware ? { firmware: imp.firmware } : {}) });
      if (imp.template !== "imported") await db.put("projects", { ...last, template: imp.template });
      for (const v of imp.versions) await db.addVersion({ id: db.newId("ver"), projectId: last.id, ts: v.ts, author: v.author, message: v.message, source: v.source, ...(v.branch ? { branch: v.branch } : {}) });
      await importAssets(last.id, imp.assets);
    }
    await refreshProjects();
    if (imported.length === 1) {
      toast({ kind: "success", title: `Imported “${imported[0].name}”` });
      return last;
    }
    toast({ kind: "success", title: `Imported ${imported.length} projects` });
    return null;
  } catch (e) {
    toast({ kind: "error", title: "Import failed", detail: errorText(e) }, 9000);
    return null;
  }
}

/** Downloads every project, with its history, as one backup file. */
export async function exportAllProjects() {
  await flushPending();
  const projects = await db.getAll<ProjectRecord>("projects");
  if (!projects.length) return toast({ kind: "warn", title: "No projects to back up" });
  const files: ProjectFile[] = [];
  const { files: importFiles } = await packImportFiles(projects.flatMap((p) => p.imports ?? []));
  const have = new Set(importFiles.map((a) => a.hash));
  for (const p of projects) {
    const versions = (await db.versionsFor(p.id)).map(fileVersion);
    const assets = await exportAssets(p.id, [p.source, ...versions.map((v) => v.source), ...(p.branches ?? []).map((b) => b.head)]);
    const imports = (p.imports ?? []).filter((i) => have.has(i.hash));
    files.push({ format: "kerf-project", version: imports.length ? 2 : 1, name: p.name, source: p.source, template: p.template, createdAt: p.createdAt, versions, ...(assets.length ? { assets } : {}), ...(imports.length ? { imports } : {}), ...fileExtras(p) });
  }
  const stamp = new Date().toISOString().slice(0, 10);
  download(backupFile(files, importFiles), `kerf-backup-${stamp}.kerfbackup`, "application/json");
  toast({ kind: "success", title: "Backup downloaded", detail: `${files.length} project${files.length > 1 ? "s" : ""} with their history. Import the file on any browser to restore them.` });
}

export async function saveThumbnail(dataUrl: string) {
  const cur = get().current;
  if (!cur || dataUrl.length > 400_000) return;
  const p = await db.getOne<ProjectRecord>("projects", cur.id);
  if (!p) return;
  // keep the in-memory record in step so the next autosave does not drop it
  if (get().current?.id === cur.id) set({ current: { ...get().current!, thumbnail: dataUrl } });
  await db.put("projects", { ...p, source: get().current?.source ?? p.source, thumbnail: dataUrl });
}

export async function clearAllData() {
  await db.clearEverything();
  await clearKeptMeshes();
  await clearKeptAnswers();
  await clearKeptSolids();
  await clearPacks();
  forgetAllRuns();
  setImports([]);
  set({ projects: [], current: null, versions: [], undo: [], redo: [] });
}
