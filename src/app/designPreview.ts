// Live previews of designs on the home screen (ui/home/livePreview.ts draws them). A project's is packed from the
// meshes on screen after a settled build, between frames. A starting point's is made the first time its card wants
// one: the template evaluated here, its parts built as quick previews in a spare geometry worker (one template at a
// time, so a page of cards never fills the workers), and packed small (previewPack.ts). Both are kept in this browser,
// a template's for this build of Kerf, so a card seen once is live straight away after that; a design still as its
// template made it keeps that template's preview up to date as well.

import { parse } from "../lang/parser";
import { evaluate } from "../lang/evaluator";
import { pool } from "../agents/isolated";
import { templateById } from "../demos/templates";
import { xformMatrix } from "../kernel/recipe";
import { appearanceFor, processFinish } from "../ui/viewport/render/appearance";
import type { EvalPart } from "../core/model";
import type { MeshData } from "../kernel/build";
import type { PartResult } from "../kernel/client";
import { encodePack, packPreview, runSliced, type PackPart } from "./previewPack";
import { getPack, putPack, projectKey, templateKey } from "../persist/previews";
import { meshes, useDesign } from "../core/engine";
import { onProjectLeave, useProject } from "./project";

/** a template whose parts take longer than this to build keeps its drawing */
const BUILD_LIMIT_MS = 90_000;

let chain: Promise<unknown> = Promise.resolve();
/** starting points that could not be made this session (too slow, or nothing to show): not tried again */
const failed = new Set<string>();

/** A template's preview, made in its turn after any asked for before it; null when it cannot be, and "later" when, by
 *  its turn, it is no longer wanted (its card was scrolled away or closed), so a page scrolled past builds nothing. */
export function makeTemplatePack(id: string, wanted: () => boolean = () => true): Promise<ArrayBuffer | null | "later"> {
  const turn = async (): Promise<ArrayBuffer | null | "later"> => {
    if (failed.has(id)) return null;
    if (!wanted()) return "later";
    // made while this one waited (the same card shown twice)
    const kept = await getPack(templateKey(id));
    if (kept) return kept;
    const buf = await make(id).catch(() => null);
    if (!buf) failed.add(id);
    return buf;
  };
  const run = chain.then(turn, turn);
  chain = run.catch(() => null);
  return run;
}

async function make(id: string): Promise<ArrayBuffer | null> {
  const t = templateById(id);
  if (!t?.source || id === "blank") return null;
  const parsed = parse(t.source);
  const model = evaluate(t.source, { parsed });
  const shown = model.parts.filter((p) => !p.hidden);
  if (!shown.length) return null;
  const byHash = new Map<string, EvalPart>();
  for (const p of shown) if (!byHash.has(p.hash)) byHash.set(p.hash, p);
  const built = new Map<string, PartResult>();
  const { client } = await pool.acquire();
  try {
    await client.ready();
    const job = client.build(
      [...byHash.values()].map((p) => ({ hash: p.hash, recipe: p.recipe, label: p.label })),
      "preview",
      (r) => built.set(r.hash, r),
      () => {},
    );
    const timer = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), BUILD_LIMIT_MS));
    if ((await Promise.race([job.done, timer])) === "timeout") {
      job.cancel();
      return null;
    }
  } finally {
    pool.release(client);
    pool.closeSoon();
  }
  if (!built.size) return null;
  const pack = await runSliced(packPreview(packParts(shown, (p) => built.get(p.hash)?.mesh)));
  if (!pack.index.length) return null;
  const buf = encodePack(pack);
  await putPack(templateKey(id), buf);
  return buf;
}

/** how often a project's preview is packed again while it is being changed, at most (ms) */
const PROJECT_EVERY_MS = 20_000;
let projectAt = -Infinity;
let projectTimer: ReturnType<typeof setTimeout> | null = null;
let projectChain: Promise<void> = Promise.resolve();

/** a built part's quickest mesh: the coarse one shown first, else the finer ones */
const meshOf = (p: EvalPart) => {
  const m = meshes.get(p.hash);
  return m?.preview ?? m?.display ?? m?.final;
};

/** The open design as it stands, to pack: none while a version is previewed, or before its build has settled (a
 *  preview of half a design is not kept). Only references: the meshes are not copied. */
function snapshot(): { id: string; template?: string; source: string; parts: PackPart[] } | null {
  const cur = useProject.getState().current;
  const d = useDesign.getState();
  if (!cur || !d.model?.parts.length || useProject.getState().preview || d.stage !== "done") return null;
  const parts = packParts(
    d.model.parts.filter((p) => !p.hidden),
    meshOf,
  );
  return parts.length ? { id: cur.id, template: cur.template, source: d.source, parts } : null;
}

/** Pack a snapshot between frames and keep it, after any being packed before it. */
function keep(snap: NonNullable<ReturnType<typeof snapshot>>): Promise<void> {
  projectAt = Date.now();
  const run = async () => {
    try {
      const pack = await runSliced(packPreview(snap.parts));
      if (!pack.index.length) return;
      const buf = encodePack(pack);
      await putPack(projectKey(snap.id), buf);
      // still as its starting point made it: that card shows it too
      const t = snap.template ? templateById(snap.template) : undefined;
      if (t && t.source === snap.source) await putPack(templateKey(t.id), buf);
    } catch {
      /* a preview is a nicety: the card keeps its picture */
    }
  };
  projectChain = projectChain.then(run, run);
  return projectChain;
}

/** Keep the open project's preview up to date after a settled build: packed now, or, when one was packed in the last
 *  20 s, once that time is up, from the design as it is then, so its last state is always the one kept. */
export function saveProjectPreview(): void {
  if (projectTimer) return;
  projectTimer = setTimeout(
    () => {
      projectTimer = null;
      const snap = snapshot();
      if (snap) void keep(snap);
    },
    Math.max(0, projectAt + PROJECT_EVERY_MS - Date.now()),
  );
}

/** The project is being left: a preview still waiting is taken now, with the design still open, and packed after. */
export function flushProjectPreview(): Promise<void> {
  if (!projectTimer) return projectChain;
  clearTimeout(projectTimer);
  projectTimer = null;
  const snap = snapshot();
  return snap ? keep(snap) : projectChain;
}

onProjectLeave(() => void flushProjectPreview());

/** Parts with their meshes, in place and in the colours they are drawn in, ready to pack. */
export function packParts(parts: EvalPart[], meshOf: (p: EvalPart) => MeshData | undefined): PackPart[] {
  const out: PackPart[] = [];
  for (const p of parts) {
    const m = meshOf(p);
    if (!m?.positions.length) continue;
    const look = appearanceFor(p.material, p.finish ?? processFinish(p.material, p.process?.id), p.color);
    out.push({ positions: m.positions, normals: m.normals, index: m.indices, matrix: xformMatrix(p.xf), color: hexRgb(look.color), metal: look.metalness });
  }
  return out;
}

export function hexRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.62, 0.65, 0.7];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
