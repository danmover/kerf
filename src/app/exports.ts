// Export actions shared by the top bar menu and keyboard shortcuts.

import * as THREE from "three";
import { detailKernel, kernel } from "../kernel/client";
import { meshes, useDesign, whenChecked, whenRefined } from "../core/engine";
import { detailImportsLoaded, recipeUsesImport } from "../core/imports";
import { bomCsv, download, safeFileName, writeStl } from "../persist/files";
import { configVerdict, familyTableCsv, readConfig, type ConfigVerdict } from "../core/configs";
import { buildPack } from "../machine/pack";
import { generateFirmware } from "../machine/firmware";
import { withOwnCode } from "./firmwareCode";
import { boardSpecs } from "../machine/boards";
import { boardProblems, gerberZip, routeBoards } from "../machine/boardPack";
import { safeName } from "../machine/pcb/gerber";
import { routeFor } from "../machine/pcb/runtime";
import { zip } from "../machine/zip";
import { exportProject, useProject } from "./project";
import { useView } from "./view";
import { viewport } from "./viewportApi";
import { updateSettings, useSettings } from "./settings";
import { toast, errorText, dismissToast } from "./ui";
import { bomRows } from "../persist/files";
import type { ViewPreset } from "./view";
import type { EvalPart } from "../core/model";
import type { MeshData } from "../kernel/build";
import { xformMatrix } from "../kernel/recipe";
// as zipFiles (it deflates), beside machine/zip's zip() that the Gerbers are stored with
import { zip as zipFiles } from "../persist/zip";
import { threeMfFiles, writeObj, type PlacedMesh } from "../persist/meshFormats";
import { platePrinter, printJob } from "./printPlates";
import { fmtGrams, fmtPrintTime, plateMatrix } from "../mfg/printPlan";
import { userMachines } from "../mfg/userMachines";
import { appearanceFor } from "../ui/viewport/render/appearance";
import { markSvg } from "../ui/logoGeometry";
import { briefSummary, designStats, massText, sizeText } from "./designStats";
import { designReportHtml } from "./report";
import { simUse } from "../machine/runtime";
import { routeNow, whenWiringChecked } from "../machine/harness/runtime";

function visibleParts(selectionOnly: boolean) {
  const { model } = useDesign.getState();
  if (!model) return [];
  const { hiddenIds, selected } = useView.getState();
  return model.parts.filter((p) => !p.hidden && !hiddenIds.includes(p.id) && (!selectionOnly || selected.includes(p.id)));
}

const baseName = () => useProject.getState().current?.name ?? useDesign.getState().model?.name ?? "design";

/** Exact STEP of placed parts, with their full detail; the STEP export and the build pack share it. */
async function stepOf(parts: ReturnType<typeof visibleParts>) {
  await whenRefined();
  const items = parts.filter((p) => meshes.has(p.hash)).map((p) => ({ hash: p.hash, xf: p.xf, name: p.id, color: p.color, recipe: p.recipe }));
  // the detail worker holds the real threads and cosmetic detail; the main one builds them if it has to
  if (detailKernel.status !== "error") detailKernel.start();
  // imported STEP bodies are exported from the detail worker too, so it needs the files
  if (detailKernel.status !== "error" && parts.some((p) => p.imported || recipeUsesImport(p.recipe))) await detailImportsLoaded();
  return { data: await (detailKernel.status === "error" ? kernel : detailKernel).exportStep(items), count: items.length };
}

export async function exportStep(selectionOnly = false) {
  const parts = visibleParts(selectionOnly);
  if (!parts.length) return toast({ kind: "warn", title: "Nothing to export", detail: selectionOnly ? "Select one or more parts first." : "The design has no visible parts." });
  const t = toast({ kind: "info", title: "Preparing STEP…", detail: "Exporting exact B-rep solids from the kernel." }, 0);
  try {
    const { data, count } = await stepOf(parts);
    download(data, safeFileName(baseName() + (selectionOnly ? " selection" : ""), "step"), "application/step");
    toast({ kind: "success", title: "STEP exported", detail: `${count} solids in millimetres, ready for other CAD tools.` });
  } catch (e) {
    toast({ kind: "error", title: "STEP export failed", detail: errorText(e) }, 9000);
  } finally {
    dismissToast(t);
  }
}

/**
 * STEP AP242 with each made part's PMI (its drawing's sizes, fits,
 * distances, datums and geometric tolerances) written in as semantic data
 * tied to the faces, for CAM, inspection and other CAD tools.
 */
export async function exportStepWithPmi(selectionOnly = false) {
  const parts = visibleParts(selectionOnly);
  const model = useDesign.getState().model;
  if (!parts.length || !model) return toast({ kind: "warn", title: "Nothing to export", detail: selectionOnly ? "Select one or more parts first." : "The design has no visible parts." });
  const t = toast({ kind: "info", title: "Preparing STEP with PMI…", detail: "Exporting exact solids and tying each drawing's dimensions and tolerances to their faces." }, 0);
  try {
    const { data, count } = await stepOf(parts);
    const { modelPmi } = await import("../drawing/engine");
    const { addStepPmi } = await import("../drawing/stepPmi");
    const pmi = modelPmi(model, parts.map((p) => p.id));
    const { text, report } = addStepPmi(new TextDecoder().decode(data), pmi);
    download(text, safeFileName(baseName() + (selectionOnly ? " selection" : "") + " PMI", "step"), "application/step");
    const written = report.parts.reduce((n, p) => n + p.written, 0);
    const missed = report.parts.reduce((n, p) => n + p.missed.length, 0);
    toast({
      kind: "success",
      title: "STEP with PMI exported",
      detail: `${count} solids, ${written} annotations on ${report.parts.length} part${report.parts.length === 1 ? "" : "s"} (AP242)${missed ? `; ${missed} could not be tied to a face and were left out` : ""}.`,
    });
  } catch (e) {
    toast({ kind: "error", title: "STEP export failed", detail: errorText(e) }, 9000);
  } finally {
    dismissToast(t);
  }
}

export async function exportStl(selectionOnly = false) {
  const parts = visibleParts(selectionOnly);
  if (!parts.length) return toast({ kind: "warn", title: "Nothing to export", detail: selectionOnly ? "Select one or more parts first." : "The design has no visible parts." });
  await whenRefined();
  const items = parts.map((p) => ({ mesh: meshes.get(p.hash)?.final ?? meshes.get(p.hash)?.preview, xf: p.xf })).filter((x): x is { mesh: NonNullable<typeof x.mesh>; xf: typeof x.xf } => !!x.mesh);
  if (!items.length) return toast({ kind: "warn", title: "The geometry is still building", detail: "Try again in a moment." });
  download(writeStl(items, `Kerf: ${baseName()}`), safeFileName(baseName() + (selectionOnly ? " selection" : ""), "stl"), "model/stl");
  toast({ kind: "success", title: "STL exported", detail: `${items.length} solids, fine tessellation, millimetres.` });
}

/** The build pack name keeps spaces, unlike other exports, so it reads well in a downloads folder. */
const packName = (s: string) => s.replace(/[^A-Za-z0-9 _.()-]+/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "design";

let packBusy: Promise<void> | null = null;

/** Everything needed to order, make, wire, program and test the machine, as one zip. */
export function exportBuildPack(): Promise<void> {
  packBusy ??= makeBuildPack().finally(() => (packBusy = null));
  return packBusy;
}

async function makeBuildPack() {
  if (!useDesign.getState().model?.machine) {
    toast({ kind: "warn", title: "No build pack for this design", detail: "Build packs are for machines: designs with catalog parts, wiring or firmware." });
    return;
  }
  const t = toast({ kind: "info", title: "Preparing the build pack…", detail: "Waiting for the final geometry and checks, then writing every file." }, 0);
  try {
    await whenRefined();
    await whenChecked();
    // checks.md carries the mount and wiring checks too, which run after the others
    const checked = useDesign.getState().model;
    if (checked) await whenWiringChecked(checked, 30_000).catch(() => undefined);
    const { model, report } = useDesign.getState();
    if (!model?.machine) throw new Error("The design changed and no longer has machine data.");
    const parts = visibleParts(false).filter((p) => meshes.has(p.hash));
    let step: ArrayBuffer | undefined;
    let stepNote = "";
    if (parts.length) {
      try {
        step = (await stepOf(parts)).data;
      } catch (e) {
        stepNote = ` The STEP file was left out: ${errorText(e)}`;
      }
    }
    const name = baseName();
    // the board runtime's finished routes; a board still routing is routed by the pack itself (about a second)
    const boards = boardSpecs(model.machine).flatMap(({ spec }) => {
      const r = routeFor(spec);
      return r.status === "done" ? [r.board] : [];
    });
    // cut lengths measured along the 3D cable routes, the same ones the wiring view draws
    const routed = await routeNow(model);
    // firmware blocks that run their own code put it in the pack, not Kerf's
    const firmware = model.machine?.firmware.some((f) => f.settings.code === "own") ? generateFirmware(withOwnCode(model.machine), model.name || name) : undefined;
    const files = buildPack(model, report, { name, step, boards, routed, use: simUse(model), firmware, meshFor: (p) => meshes.get(p.hash)?.final ?? meshes.get(p.hash)?.preview });
    const folder = `${packName(name)} build pack`;
    // deflated: a design's STEP and STL files shrink to a fifth or less (the two-arm robot's 272 MB STEP)
    const data = await zipFiles(files.map((f) => ({ name: `${folder}/${f.path}`, data: f.data })));
    download(data, `${folder}.zip`, "application/zip");
    const stl = files.filter((f) => f.path.endsWith(".stl")).length;
    toast({ kind: "success", title: "Build pack downloaded", detail: `${files.length} files${stl ? `, ${stl} to print or make` : ""}. Start with README.md.${stepNote}` }, stepNote ? 9000 : undefined);
  } catch (e) {
    toast({ kind: "error", title: "Could not make the build pack", detail: errorText(e) }, 9000);
  } finally {
    dismissToast(t);
  }
}

/** Every circuit board's Gerber and drill files, zipped for a board house: the Board view's download, for all boards at once. */
export async function exportGerbers() {
  const m = useDesign.getState().model?.machine;
  if (!m?.boards.length) {
    toast({ kind: "warn", title: "No circuit board in this design", detail: "Gerbers come from a board block's routed copper." });
    return;
  }
  // the board runtime's finished routes; a board still routing is routed here, as the build pack does
  const done = boardSpecs(m).flatMap(({ spec }) => {
    const r = routeFor(spec);
    return r.status === "done" ? [r.board] : [];
  });
  const built = routeBoards(m, done);
  const ok = built.flatMap((b) => (b.routed ? [{ spec: b.spec, routed: b.routed }] : []));
  if (!ok.length) throw new Error(built[0]?.error ?? "No board could be routed.");
  const files = ok.map((b) => ({ path: `${safeName(b.spec.name)}-gerbers.zip`, data: gerberZip(b.routed) }));
  if (files.length === 1) download(files[0].data, files[0].path, "application/zip");
  else download(zip(files), safeFileName(baseName() + " gerbers", "zip"), "application/zip");
  const problems = ok.reduce((n, b) => n + boardProblems(b.spec, b.routed).length, 0);
  const failed = built.length - ok.length;
  if (problems || failed)
    toast({ kind: "warn", title: "Gerbers downloaded, with problems", detail: `${problems ? `${problems} board problem${problems === 1 ? "" : "s"} to fix before ordering (the Board view lists them).` : ""}${failed ? ` ${failed} board${failed === 1 ? "" : "s"} could not be routed and ${failed === 1 ? "was" : "were"} left out.` : ""}`.trim() }, 9000);
  else toast({ kind: "success", title: "Gerbers downloaded", detail: "Upload each board's zip as it is to JLCPCB, PCBWay or another board house. The README inside lists the options to pick." }, 7000);
}

export function exportSource() {
  const { source } = useDesign.getState();
  download(source, safeFileName(baseName(), "kerf"), "text/plain");
}

export function exportBom() {
  const { model } = useDesign.getState();
  if (model) download(bomCsv(model), safeFileName(baseName() + " BOM", "csv"), "text/csv");
}

export async function exportPng() {
  const vp = viewport();
  if (!vp) return;
  const url = await vp.capture({ view: "current", width: 1920, height: 1200, mime: "image/png", samples: 64 });
  const bin = atob(url.split(",")[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  download(bytes, safeFileName(baseName(), "png"), "image/png");
}

export async function exportProjectFile() {
  const id = useProject.getState().current?.id;
  if (id) await exportProject(id);
}

// ---------- more formats: print files, meshes for other tools, images, report ----------

type Placed = { part: EvalPart; mesh: MeshData };

/** The fine meshes of the parts being exported (visible ones, or just the selection). */
async function placedMeshes(selectionOnly: boolean, only?: (p: EvalPart) => boolean): Promise<Placed[] | null> {
  const parts = visibleParts(selectionOnly).filter((p) => !only || only(p));
  if (!parts.length) {
    toast({ kind: "warn", title: "Nothing to export", detail: selectionOnly ? "Select one or more parts first." : only ? "The design has no parts to make." : "The design has no visible parts." });
    return null;
  }
  await whenRefined();
  const out = parts.map((part) => ({ part, mesh: meshes.get(part.hash)?.final ?? meshes.get(part.hash)?.preview })).filter((x): x is Placed => !!x.mesh);
  if (!out.length) {
    toast({ kind: "warn", title: "The geometry is still building", detail: "Try again in a moment." });
    return null;
  }
  return out;
}

/** Parts you make (not bought hardware or imported boards). */
const madePart = (p: EvalPart) => p.kind === "part" && !p.imported;

const suffix = (selectionOnly: boolean) => (selectionOnly ? " selection" : "");

/** One of each made part, with how many the design uses. */
function uniqueMade(items: Placed[]) {
  const byHash = new Map<string, Placed & { qty: number }>();
  for (const it of items) {
    const hit = byHash.get(it.part.hash);
    if (hit) hit.qty++;
    else byHash.set(it.part.hash, { ...it, qty: 1 });
  }
  return [...byHash.values()];
}

/** Every printed part on as many print plates as it takes, turned the way it prints and repeated as many times as the design uses it. */
export async function export3mfPlate(selectionOnly = false) {
  return exportPlates({ selectionOnly });
}

const listNames = (xs: string[]) => (xs.length <= 3 ? xs.join(", ") : `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more`);

/**
 * The printed parts (visible ones, or the selection) packed onto print plates for the printer from Settings → Making
 * (or `printer`), each turned the way it prints and repeated as many times as the design uses it: one .3mf for a
 * single plate (or `plate`), a .zip with a .3mf a plate for more. They open in PrusaSlicer, Bambu Studio, Cura and Orca.
 */
export async function exportPlates(opts: { selectionOnly?: boolean; all?: boolean; plate?: number; nozzles?: number; printer?: string } = {}) {
  const selectionOnly = !!opts.selectionOnly && !opts.all;
  // all: every printed part, shown or hidden in the view (the Make panel's plates)
  const parts = opts.all ? null : visibleParts(selectionOnly);
  if (parts && !parts.length) return toast({ kind: "warn", title: "Nothing to export", detail: selectionOnly ? "Select one or more parts first." : "The design has no visible parts." });
  await whenRefined();
  const model = useDesign.getState().model;
  const keep = parts && new Set(parts.map((p) => p.id));
  const printer = platePrinter(userMachines(), model, opts.printer);
  const job = printJob(model, printer, { only: keep ? (p) => keep.has(p.id) : undefined, nozzles: opts.nozzles });
  const { plan } = job;
  if (!plan.copies.length) {
    return toast(
      job.waiting.length
        ? { kind: "warn", title: "The geometry is still building", detail: "Try again in a moment." }
        : { kind: "warn", title: "Nothing to print", detail: job.other.length ? `${listNames(job.other.map((p) => p.label))} print on a resin or powder printer, not on plates.` : selectionOnly ? "The selection has no parts to make." : "The design has no parts to make." },
    );
  }
  const plates = opts.plate !== undefined ? plan.plates.filter((_, i) => i === opts.plate) : plan.plates;
  if (!plates.length) return toast({ kind: "warn", title: "No such plate", detail: `The design prints on ${plan.plates.length} plate${plan.plates.length === 1 ? "" : "s"}.` });
  // one mesh a part, so its copies are one 3MF object placed several times
  const meshOf = new Map<number, MeshData>();
  const meshFor = (k: number) => {
    let m = meshOf.get(k);
    if (!m) {
      const c = plan.copies.find((x) => x.part === k)!;
      meshOf.set(k, (m = { positions: c.positions, indices: c.indices, normals: new Float32Array(0), edges: new Float32Array(0) }));
    }
    return m;
  };
  const files: { name: string; data: Uint8Array<ArrayBuffer> }[] = [];
  for (const pl of plates) {
    const n = plan.plates.indexOf(pl) + 1;
    const placed: PlacedMesh[] = pl.places.map((q) => {
      const c = plan.copies[q.item];
      // copies share one object, named for the part they all are
      return { name: plan.parts[c.part].name, color: c.color, material: c.material, mesh: meshFor(c.part), matrix: plateMatrix(c, q) };
    });
    files.push({ name: safeFileName(`${baseName()} plate ${n} ${pl.materials.join(" + ")}`, "3mf"), data: await zipFiles(threeMfFiles(placed, `${baseName()} plate ${n}`)) });
  }
  const one = plates.length === 1;
  if (one) download(files[0].data, plan.plates.length === 1 ? safeFileName(baseName() + " print plate" + suffix(selectionOnly), "3mf") : files[0].name, "model/3mf");
  else download(await zipFiles(files, { compress: false }), safeFileName(baseName() + " print plates" + suffix(selectionOnly), "zip"), "application/zip");
  const copies = plates.reduce((a, p) => a + p.places.length, 0);
  const grams = plates.reduce((a, p) => a + p.grams, 0);
  const hours = plates.reduce((a, p) => a + p.hours, 0);
  const notes: string[] = [];
  const big = plan.tooBig.filter((i) => plates.some((p) => p.places.some((q) => q.item === i)));
  if (big.length) notes.push(`${listNames(big.map((i) => plan.copies[i].name))} ${big.length === 1 ? "is" : "are"} bigger than the bed: split ${big.length === 1 ? "it" : "them"} or use a bigger printer.`);
  if (job.waiting.length) notes.push(`Still building, left off: ${listNames(job.waiting)}.`);
  if (job.other.length) notes.push(`${listNames(job.other.map((p) => p.label))} print on a resin or powder printer, not here.`);
  if (job.allMade) notes.push("No part names a printing process or a filament, so every made part is on the plates in its own material.");
  toast({
    kind: big.length ? "warn" : "success",
    title: one ? (plan.plates.length === 1 ? "Print plate exported" : `Plate ${plan.plates.indexOf(plates[0]) + 1} exported`) : `${plates.length} print plates exported`,
    detail:
      `${copies} part${copies === 1 ? "" : "s"} on ${one ? "a" : `${plates.length}`} ${printer.bed[0]} × ${printer.bed[1]} mm bed${one ? "" : "s"} (${printer.name}), each turned to print on a flat face, in their colours: about ${fmtGrams(grams)} g of filament and ${fmtPrintTime(hours)}.` +
      (notes.length ? " " + notes.join(" ") : " Opens in PrusaSlicer, Bambu Studio, Cura and Orca."),
  });
}

/** Final meshes for parts of another reading of the design (a configuration): the ones built already, the rest built now. */
export async function meshesFor(parts: EvalPart[]): Promise<Map<string, MeshData>> {
  const out = new Map<string, MeshData>();
  const need: EvalPart[] = [];
  for (const p of parts) {
    const have = meshes.get(p.hash)?.final;
    if (have) out.set(p.hash, have);
    else if (!need.some((q) => q.hash === p.hash)) need.push(p);
  }
  if (!need.length) return out;
  const job = kernel.build(
    need.map((p) => ({ hash: p.hash, recipe: p.recipe, label: p.label })),
    "final",
    (r) => out.set(r.hash, r.mesh),
    () => undefined,
  );
  await job.done;
  return out;
}

const configBusy = { on: false };

/**
 * Every configuration at once: a folder each with an STL per part to make (named with how many) and its parts list,
 * and the family table (configurations.csv) with how each reads against the requirements.
 */
export async function exportConfigurations() {
  const { model, source } = useDesign.getState();
  const table = model?.configs;
  if (!model || !table?.rows.length) return toast({ kind: "warn", title: "No configurations to export", detail: 'Add a configs block (configs { config "Large" { width: 80 } }) or save the current values as one in the Parameters tab.' });
  if (configBusy.on) return;
  configBusy.on = true;
  const t = toast({ kind: "info", title: "Exporting every configuration…", detail: `Reading and building ${table.rows.length} configurations.` }, 0);
  try {
    const files: { name: string; data: Uint8Array | string }[] = [];
    const results = new Map<string, ConfigVerdict>();
    const broken: string[] = [];
    let stls = 0;
    for (const row of table.rows) {
      const m = row.label === table.active ? model : readConfig(source, row.label);
      const verdict = configVerdict(m, row.label);
      results.set(row.label, verdict);
      const folder = safeFileName(row.label, "x").replace(/\.x$/, "");
      if (verdict.errors.length) {
        broken.push(row.label);
        files.push({ name: `${folder}/DOES NOT BUILD.txt`, data: `Read as ${row.label}, the design stops at:\n\n${verdict.errors.join("\n")}\n` });
        continue;
      }
      const made = m.parts.filter((p) => madePart(p) && !p.hidden);
      const built = await meshesFor(made);
      const unique = uniqueMade(made.flatMap((part) => (built.has(part.hash) ? [{ part, mesh: built.get(part.hash)! }] : [])));
      for (const u of unique) files.push({ name: `${folder}/${u.part.name}${u.qty > 1 ? ` x${u.qty}` : ""}.stl`, data: new Uint8Array(writeStl([{ mesh: u.mesh, xf: [] }], `Kerf: ${u.part.label} (${row.label})`)) });
      stls += unique.length;
      files.push({ name: `${folder}/parts list.csv`, data: bomCsv(m) });
    }
    files.push({ name: "configurations.csv", data: familyTableCsv(model, results) });
    download(await zipFiles(files), safeFileName(`${baseName()} configurations`, "zip"), "application/zip");
    toast({ kind: broken.length ? "warn" : "success", title: "Configurations exported", detail: `${table.rows.length} configurations, ${stls} STL files and the family table (configurations.csv).${broken.length ? ` ${broken.join(", ")} did not build: see its folder.` : ""}` }, broken.length ? 9000 : undefined);
  } catch (e) {
    toast({ kind: "error", title: "Could not export the configurations", detail: errorText(e) }, 9000);
  } finally {
    configBusy.on = false;
    dismissToast(t);
  }
}

/** One STL per made part, in the part's own coordinates, named with how many to print. */
export async function exportStlParts(selectionOnly = false) {
  const items = await placedMeshes(selectionOnly, madePart);
  if (!items) return;
  const unique = uniqueMade(items);
  const files = unique.map((u) => ({ name: `${u.part.name}${u.qty > 1 ? ` x${u.qty}` : ""}.stl`, data: new Uint8Array(writeStl([{ mesh: u.mesh, xf: [] }], `Kerf: ${u.part.label}`)) }));
  download(await zipFiles(files), safeFileName(baseName() + " parts" + suffix(selectionOnly), "zip"), "application/zip");
  toast({ kind: "success", title: "Parts exported", detail: `${files.length} STL file${files.length === 1 ? "" : "s"}, one per part to make, in millimetres.` });
}

const placedFor = (items: Placed[]): PlacedMesh[] => items.map(({ part, mesh }) => ({ name: part.id, color: part.color, material: part.material, mesh, matrix: xformMatrix(part.xf) }));

/** OBJ with a material library, for renderers and modelling tools. */
export async function exportObj(selectionOnly = false) {
  const items = await placedMeshes(selectionOnly);
  if (!items) return;
  const base = safeFileName(baseName() + suffix(selectionOnly), "obj").replace(/\.obj$/, "");
  const { obj, mtl } = writeObj(placedFor(items), `${base}.mtl`, baseName());
  download(await zipFiles([{ name: `${base}.obj`, data: obj }, { name: `${base}.mtl`, data: mtl }]), `${base}.zip`, "application/zip");
  toast({ kind: "success", title: "OBJ exported", detail: `${items.length} solids with their colours, in millimetres, Z up.` });
}

/** A three.js scene of the parts with their real materials, in metres and Y up as glTF and USD expect. */
async function sceneOf(items: Placed[]) {
  const root = new THREE.Group();
  root.name = baseName();
  root.rotation.x = -Math.PI / 2;
  root.scale.setScalar(0.001);
  const geos = new Map<MeshData, THREE.BufferGeometry>();
  const mats = new Map<string, THREE.MeshPhysicalMaterial>();
  for (const { part, mesh } of items) {
    let g = geos.get(mesh);
    if (!g) {
      g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3));
      if (mesh.colors) g.setAttribute("color", new THREE.BufferAttribute(mesh.colors, 3, true));
      g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
      geos.set(mesh, g);
    }
    const look = appearanceFor(part.material, part.finish, part.color);
    const key = look.key + (mesh.colors ? "|vc" : "");
    let m = mats.get(key);
    if (!m) {
      m = new THREE.MeshPhysicalMaterial({
        name: look.label,
        color: mesh.colors ? 0xffffff : look.color,
        vertexColors: !!mesh.colors,
        metalness: look.metalness,
        roughness: look.roughness,
        clearcoat: look.clearcoat,
        clearcoatRoughness: look.clearcoatRoughness,
        transmission: look.transmission,
        thickness: look.thickness,
        ior: look.ior,
        sheen: look.sheen,
        sheenRoughness: look.sheenRoughness,
        specularIntensity: look.specularIntensity,
      });
      mats.set(key, m);
    }
    const obj = new THREE.Mesh(g, m);
    obj.name = part.id;
    obj.matrixAutoUpdate = false;
    obj.matrix.fromArray(xformMatrix(part.xf));
    root.add(obj);
  }
  const scene = new THREE.Scene();
  scene.add(root);
  scene.updateMatrixWorld(true);
  return { scene, dispose: () => [...geos.values(), ...mats.values()].forEach((x) => x.dispose()) };
}

/** Binary glTF with physically based materials: for the web, Blender, game engines and AR viewers. */
export async function exportGlb(selectionOnly = false) {
  const items = await placedMeshes(selectionOnly);
  if (!items) return;
  const { scene, dispose } = await sceneOf(items);
  try {
    const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
    const data = (await new GLTFExporter().parseAsync(scene, { binary: true })) as ArrayBuffer;
    download(data, safeFileName(baseName() + suffix(selectionOnly), "glb"), "model/gltf-binary");
    toast({ kind: "success", title: "glTF exported", detail: `${items.length} solids with their materials. Drop it into Blender, a web page or an AR viewer.` });
  } finally {
    dispose();
  }
}

/** USDZ for AR Quick Look: open it on an iPhone or iPad to place the design on your desk. */
export async function exportUsdz(selectionOnly = false) {
  const items = await placedMeshes(selectionOnly);
  if (!items) return;
  const { scene, dispose } = await sceneOf(items);
  try {
    const { USDZExporter } = await import("three/examples/jsm/exporters/USDZExporter.js");
    const data = await new USDZExporter().parseAsync(scene, { quickLookCompatible: true });
    download(data as BlobPart, safeFileName(baseName() + suffix(selectionOnly), "usdz"), "model/vnd.usdz+zip");
    toast({ kind: "success", title: "USDZ exported", detail: "Open it on an iPhone or iPad to see the design at full size in AR." });
  } finally {
    dispose();
  }
}

function dataUrlBytes(url: string): Uint8Array<ArrayBuffer> {
  const bin = atob(url.split(",")[1] ?? "");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** A high-resolution picture of the current view. */
export async function exportPngSized(width: number, height: number, label: string) {
  const vp = viewport();
  if (!vp) return;
  const url = await vp.capture({ view: "current", width, height, mime: "image/png", samples: 64 });
  download(dataUrlBytes(url), safeFileName(`${baseName()} ${label}`, "png"), "image/png");
  toast({ kind: "success", title: "Image exported", detail: `${width} × ${height} pixels of the current view.` }, 3500);
}

/** The least the photoreal export waits for: every pixel traced, 512 samples (the quality setting can ask for more). */
const PHOTO_EXPORT = { maxSamples: 512, scale: 1, bounces: 5 };

/**
 * The current view, path traced: the photoreal view runs (turned on for the
 * export if it was off) until the path tracer has converged, then the image
 * is saved at the view's size without the selection outline.
 * Pressing P or Cancel stops it. The panel greys it out while the photoreal
 * view can't run (software graphics, section view, a sketch...).
 */
export async function exportPhotoreal() {
  const vp = viewport();
  if (!vp) return;
  const wasOn = useSettings.getState().photoreal;
  let cancelled = false;
  const note = toast({ kind: "info", title: "Rendering a photoreal picture", detail: "Kerf saves it once the path tracer has converged. Keep the view still meanwhile.", action: { label: "Cancel", run: () => (cancelled = true) } }, 0);
  if (!wasOn) updateSettings({ photoreal: true });
  vp.photoFloor(PHOTO_EXPORT);
  try {
    let url: string | null = null;
    for (;;) {
      await new Promise((r) => setTimeout(r, 250));
      // the project closed, P turned the view off, or Cancel
      if (viewport() !== vp || cancelled || !useSettings.getState().photoreal) {
        toast({ kind: "info", title: "Photoreal picture cancelled" }, 3000);
        return;
      }
      const st = vp.photoStatus();
      if (st.state === "paused") {
        toast({ kind: "warn", title: "Photoreal picture stopped", detail: st.reason ?? "The photoreal view paused." }, 7000);
        return;
      }
      if (st.state === "done" && (url = vp.photoSnapshot())) break;
    }
    const bytes = dataUrlBytes(url);
    const size = pngSize(bytes);
    download(bytes, safeFileName(`${baseName()} photoreal`, "png"), "image/png");
    toast({ kind: "success", title: "Photoreal picture exported", detail: `${size ? `${size.w} × ${size.h} pixels, ` : ""}${vp.photoStatus().samples} samples a pixel.` }, 4000);
  } finally {
    dismissToast(note);
    if (viewport() === vp) vp.photoFloor(null);
    if (!wasOn) updateSettings({ photoreal: false });
  }
}

/** A PNG's width and height, from its header. */
function pngSize(png: Uint8Array): { w: number; h: number } | null {
  if (png.length < 24 || png[0] !== 0x89 || png[1] !== 0x50) return null;
  const v = new DataView(png.buffer, png.byteOffset);
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

/** Copy the current view to the clipboard, ready to paste into a chat, a doc or an email. */
export async function copyViewImage() {
  const vp = viewport();
  if (!vp) return;
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    toast({ kind: "warn", title: "This browser can't copy images", detail: "Export the image as a PNG instead." });
    return;
  }
  // the clipboard must be asked while the click still counts, so the picture is handed over as a promise
  const blob = vp.capture({ view: "current", width: 1600, height: 1000, mime: "image/png", samples: 32 }).then((url) => new Blob([dataUrlBytes(url) as BlobPart], { type: "image/png" }));
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    toast({ kind: "success", title: "View copied", detail: "Paste it anywhere." }, 3000);
  } catch (e) {
    toast({ kind: "error", title: "Couldn't copy the image", detail: errorText(e) }, 6000);
  }
}

const SHEET_VIEWS: { view: ViewPreset; label: string }[] = [
  { view: "iso", label: "ISOMETRIC" },
  { view: "front", label: "FRONT" },
  { view: "top", label: "TOP" },
  { view: "right", label: "RIGHT" },
];

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not draw a view"));
    img.src = src;
  });
}

/** Four standard views on one presentation sheet with the design's name and key numbers. */
export async function exportViewSheet() {
  const vp = viewport();
  const { model, report } = useDesign.getState();
  if (!vp || !model?.parts.length) return toast({ kind: "warn", title: "Nothing to show", detail: "The design has no parts yet." });
  const t = toast({ kind: "info", title: "Drawing the view sheet…", detail: "Rendering four views." }, 0);
  try {
    await whenRefined();
    const W = 960;
    const H = 640;
    const shots: string[] = [];
    for (const v of SHEET_VIEWS) shots.push(await vp.capture({ view: v.view, width: W, height: H, mime: "image/png", samples: 32 }));
    const pad = 40;
    const gap = 20;
    const head = 128;
    const foot = 56;
    const cw = pad * 2 + W * 2 + gap;
    const ch = head + H * 2 + gap + foot + pad;
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const g = canvas.getContext("2d")!;
    await document.fonts?.ready;
    const bg = g.createLinearGradient(0, 0, 0, ch);
    bg.addColorStop(0, "#0d1118");
    bg.addColorStop(1, "#07090d");
    g.fillStyle = bg;
    g.fillRect(0, 0, cw, ch);
    g.strokeStyle = "rgba(143,168,255,0.05)";
    g.lineWidth = 1;
    for (let x = 0.5; x < cw; x += 24) {
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, ch);
      g.stroke();
    }
    for (let y = 0.5; y < ch; y += 24) {
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(cw, y);
      g.stroke();
    }
    const mark = await loadImage("data:image/svg+xml;charset=utf-8," + encodeURIComponent(markSvg(56, 0.07, "sheet")));
    g.drawImage(mark, pad, 36, 56, 56);
    g.fillStyle = "#eef1fb";
    g.font = "600 34px 'IBM Plex Sans', sans-serif";
    g.textBaseline = "alphabetic";
    g.fillText(model.name || baseName(), pad + 74, 66);
    const stats = designStats(model, (h) => meshes.get(h));
    g.font = "400 15px 'IBM Plex Mono', monospace";
    g.fillStyle = "#8d98b3";
    const sub = [`${sizeText(stats.size)} mm`, massText(stats.mass), `${stats.make} to make · ${stats.buy} to buy`, new Date().toISOString().slice(0, 10)].join("   ·   ");
    g.fillText(sub, pad + 74, 94);
    const fails = report?.counts.fail ?? 0;
    const verdict = report ? (fails ? `${fails} check${fails > 1 ? "s" : ""} failing` : `all ${report.counts.pass} checks pass`) : "checks not run";
    g.font = "500 14px 'IBM Plex Mono', monospace";
    const vw = g.measureText(verdict).width;
    const vx = cw - pad - vw - 28;
    g.fillStyle = fails ? "rgba(255,93,108,0.14)" : "rgba(61,220,151,0.12)";
    roundRect(g, vx, 52, vw + 28, 30, 15);
    g.fill();
    g.fillStyle = fails ? "#ff5d6c" : "#3ddc97";
    g.beginPath();
    g.arc(vx + 14, 67, 4, 0, Math.PI * 2);
    g.fill();
    g.fillText(verdict, vx + 24, 72);
    for (let i = 0; i < shots.length; i++) {
      const x = pad + (i % 2) * (W + gap);
      const y = head + Math.floor(i / 2) * (H + gap);
      g.save();
      roundRect(g, x, y, W, H, 14);
      g.clip();
      g.drawImage(await loadImage(shots[i]), x, y, W, H);
      g.restore();
      g.strokeStyle = "rgba(143,168,255,0.18)";
      roundRect(g, x + 0.5, y + 0.5, W - 1, H - 1, 14);
      g.stroke();
      g.font = "500 12px 'IBM Plex Mono', monospace";
      const lw = g.measureText(SHEET_VIEWS[i].label).width;
      g.fillStyle = "rgba(7,9,13,0.72)";
      roundRect(g, x + 14, y + 14, lw + 20, 24, 6);
      g.fill();
      g.fillStyle = "#c9d2ea";
      g.fillText(SHEET_VIEWS[i].label, x + 24, y + 30.5);
    }
    g.font = "400 12px 'IBM Plex Mono', monospace";
    g.fillStyle = "#56607a";
    g.fillText(`Made with Kerf ${__APP_VERSION__}. Millimetres, Z up. Strength checks are estimates: test before you rely on a part.`, pad, ch - pad + 4);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) throw new Error("The browser could not encode the sheet");
    download(blob, safeFileName(baseName() + " views", "png"), "image/png");
    toast({ kind: "success", title: "View sheet exported", detail: "Four views on one image." }, 3500);
  } catch (e) {
    toast({ kind: "error", title: "View sheet failed", detail: errorText(e) }, 8000);
  } finally {
    dismissToast(t);
  }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/** A self-contained design report (brief, views, checks, values, parts list) that prints to PDF. */
export async function exportReport() {
  const vp = viewport();
  const { model, report } = useDesign.getState();
  if (!model) return;
  const t = toast({ kind: "info", title: "Writing the design report…", detail: "Rendering views and gathering the checks." }, 0);
  try {
    await whenChecked();
    await whenRefined();
    const latest = useDesign.getState();
    const views: { label: string; url: string }[] = [];
    let hero: string | undefined;
    if (vp && latest.model?.parts.length) {
      hero = await vp.capture({ view: "iso", width: 1600, height: 1000, mime: "image/jpeg", quality: 0.9, samples: 48 });
      for (const v of SHEET_VIEWS.slice(1)) views.push({ label: v.label.toLowerCase(), url: await vp.capture({ view: v.view, width: 900, height: 620, mime: "image/jpeg", quality: 0.88, samples: 24 }) });
    }
    const html = designReportHtml({
      model: latest.model ?? model,
      report: latest.report ?? report,
      stats: designStats(latest.model ?? model, (h) => meshes.get(h)),
      brief: briefSummary(latest.model ?? model, latest.report ?? report),
      bom: bomRows(latest.model ?? model),
      versions: useProject.getState().versions.length,
      appVersion: __APP_VERSION__,
      date: new Date(),
      hero,
      views,
    });
    download(html, safeFileName(baseName() + " report", "html"), "text/html");
    toast({ kind: "success", title: "Report exported", detail: "Open it in a browser to read, share or print to PDF." });
  } catch (e) {
    toast({ kind: "error", title: "Report failed", detail: errorText(e) }, 8000);
  } finally {
    dismissToast(t);
  }
}
