// What a right-click offers: on a part in the view (ask Claude about the spot, select, zoom, look square at the
// face, section through it, hide or show only it, sketch on the face, the modelling tools at that spot, material,
// lock, its code), on empty space (fit, home, the view switches, a new sketch), and on a row of the parts list.

import type { EvalPart } from "../../core/model";
import { useDesign } from "../../core/engine";
import { commitSource } from "../../app/project";
import { setBlockLocked } from "../../core/sourceEdit";
import { openSpot, type SpotRef } from "../../app/spot";
import { requestCamera, revealSpan, select, useView } from "../../app/view";
import { viewport, type Vec3 } from "../../app/viewportApi";
import { toast } from "../../app/ui";
import { runQuickCommand } from "../../app/quickRun";
import { Icon } from "../icons";
import { T } from "../sketch/glyphs";
import { createSketch, startPicking } from "../sketch/session";
import { planeForFace } from "../sketch/SketchPanels";
import { openModelTool } from "../ModelTools";
import { askMaterialPicker } from "../MaterialPicker";
import { toggleMarkup } from "../Markup";
import { toggleMeasure } from "./MeasureTool";
import { openCam } from "../../cam/job";
import { openSheets } from "../../cam/sheetJob";
import type { ReactNode } from "react";
import { openContextMenu, type CtxEntry, type CtxItem } from "../ContextMenu";
import { openRadial, type RadialItem } from "../RadialMenu";

export interface MenuHit {
  id: string;
  local: Vec3;
  point: Vec3;
  normal: Vec3;
  localNormal: Vec3;
}

const partOf = (id: string) => useDesign.getState().model?.parts.find((p) => p.id === id);

/** The parts a right-click acts on: the selection when the clicked part is in it, else the clicked part alone. */
function targetsFor(id: string): string[] {
  const sel = useView.getState().selected;
  return sel.includes(id) ? sel : [id];
}

const hide = (ids: string[]) => useView.setState((s) => ({ hiddenIds: [...new Set([...s.hiddenIds, ...ids])], selected: s.selected.filter((x) => !ids.includes(x)) }));
const showOnly = (ids: string[]) => useView.setState({ selected: ids, isolate: true });
const showAll = () => useView.setState({ hiddenIds: [], isolate: false, soloGroups: [] });
const anyHidden = () => {
  const v = useView.getState();
  return v.hiddenIds.length > 0 || v.isolate || v.soloGroups.length > 0;
};

function lockItem(part: EvalPart): CtxItem {
  return {
    label: part.locked ? "Unlock" : "Lock (Claude keeps it as it is)",
    icon: part.locked ? <Icon.Unlock size={14} /> : <Icon.Lock size={14} />,
    run: () => {
      const { source } = useDesign.getState();
      // a placed design's parts lock with it
      const next = setBlockLocked(source, part.insert?.block ?? part.name, !part.locked);
      if (next !== source) commitSource(next, "you", `${part.locked ? "Unlocked" : "Locked"} ${part.label}`);
    },
  };
}

/** Run a quick command on the clicked spot, saying why when it can't. */
function quick(cmd: Parameters<typeof runQuickCommand>[0], spot: SpotRef | null) {
  const r = runQuickCommand(cmd, spot);
  if (!r.ok) toast({ kind: "warn", title: r.why });
}

/** The menu for a right-click on a part, at a spot on it. */
export function partMenuEntries(hit: MenuHit): CtxEntry[] {
  const part = partOf(hit.id);
  if (!part) return [];
  const spot: SpotRef = { partId: hit.id, label: part.label, local: hit.local, point: hit.point, normal: hit.normal, localNormal: hit.localNormal };
  const ids = targetsFor(hit.id);
  const many = ids.length > 1;
  const them = many ? `the ${ids.length} selected` : "it";
  const sel = useView.getState().selected;
  const imported = !!part.imported;
  // a placed design's parts are changed in that design
  const own = part.kind === "part" && !imported && !part.insert;
  const face = planeForFace(hit.point, hit.normal);
  return [
    { heading: many ? `${ids.length} parts selected` : part.label },
    { label: "Ask Claude about this spot", icon: <Icon.Chat size={14} />, hint: "type", run: () => openSpot(spot) },
    "sep",
    sel.includes(hit.id) ? { label: "Deselect", icon: <Icon.X size={14} />, run: () => select(sel.filter((x) => x !== hit.id)) } : { label: "Add to the selection", icon: <Icon.Plus size={14} />, hint: "Shift+click", run: () => select([...sel, hit.id]) },
    { label: many ? "Zoom to the selection" : "Zoom to it", icon: <Icon.Target size={14} />, hint: "double-click", run: () => viewport()?.focus(ids) },
    { label: "Look straight at this face", icon: <Icon.Cube size={14} />, run: () => requestCamera("fit", hit.normal) },
    {
      label: "Section here",
      icon: <Icon.Scissors size={14} />,
      run: () => {
        const s = viewport()?.sectionThrough(hit.point, hit.normal);
        if (s) useView.setState({ section: { on: true, ...s } });
      },
    },
    "sep",
    { label: many ? "Hide the selection" : "Hide", icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    { label: many ? "Show only the selection" : "Show only this", icon: <Icon.Eye size={14} />, hint: "I", run: () => showOnly(ids) },
    ...(anyHidden() ? [{ label: "Show everything", icon: <Icon.Eye size={14} />, run: showAll }] : []),
    "sep",
    { label: "Sketch on this face", icon: <T.Sketch size={14} />, run: () => createSketch(face.plane, face.offset) },
    ...(own
      ? ([
          { label: "Hole here…", icon: <Icon.Hole size={14} />, run: () => openModelTool("hole", spot) },
          { label: "Fillet the edge here…", icon: <Icon.Fillet size={14} />, run: () => openModelTool("fillet", spot) },
          { label: "Chamfer the edge here…", icon: <Icon.Chamfer size={14} />, run: () => openModelTool("chamfer", spot) },
          { label: "Shell it, open at this face…", icon: <Icon.Shell size={14} />, run: () => openModelTool("shell", spot) },
        ] as CtxEntry[])
      : []),
    { label: `Move ${them}…`, icon: <Icon.Move size={14} />, run: () => (select(ids), openModelTool("move")) },
    { label: `Copy ${them}…`, icon: <Icon.Copy size={14} />, run: () => (select(ids), openModelTool("copy")) },
    ...(own ? [{ label: "Mirror it…", icon: <Icon.Mirror size={14} />, run: () => (select([hit.id]), openModelTool("mirror")) }] : []),
    { label: `Pattern ${them}…`, icon: <Icon.Pattern size={14} />, run: () => (select(ids), openModelTool("pattern")) },
    "sep",
    { label: "Material…", icon: <Icon.Material size={14} />, run: () => (select(ids), askMaterialPicker()) },
    ...(part.kind === "part" ? [{ label: "CNC toolpaths…", icon: <Icon.EndMill size={14} />, run: () => openCam(part.id) }] : []),
    ...(part.kind === "part" && (part.sheet || part.process?.id === "laser_cut") ? [{ label: "Cut from sheet…", icon: <Icon.LaserCut size={14} />, run: () => void openSheets(part.id) }] : []),
    lockItem(part),
    { label: "Show its code", icon: <Icon.Code size={14} />, run: () => revealSpan(part.span) },
    { label: "Copy its name", icon: <Icon.Copy size={14} />, run: () => void navigator.clipboard?.writeText(part.name).catch(() => undefined) },
    "sep",
    { label: many ? `Delete the ${ids.length} selected` : "Delete", icon: <Icon.Trash size={14} />, danger: true, run: () => (select(ids), quick({ k: "delete" }, many ? null : spot)) },
  ];
}

/** The menu for a right-click on empty space in the view. */
export function spaceMenuEntries(): CtxEntry[] {
  const v = useView.getState();
  return [
    { label: "Fit the model", icon: <Icon.Fit size={14} />, hint: "F", run: () => requestCamera("fit") },
    { label: "Home view", icon: <Icon.Home size={14} />, hint: "1", run: () => requestCamera("iso") },
    "sep",
    ...(v.selected.length ? [{ label: "Clear the selection", icon: <Icon.X size={14} />, hint: "Esc", run: () => select([]) }] : []),
    ...(anyHidden() ? [{ label: "Show everything", icon: <Icon.Eye size={14} />, run: showAll }] : []),
    "sep",
    { label: "Section view", checked: v.section.on, icon: <Icon.Scissors size={14} />, hint: "S", run: () => useView.setState({ section: { ...v.section, on: !v.section.on } }) },
    { label: "Exploded view", checked: v.explode > 0, icon: <Icon.Explode size={14} />, hint: "E", run: () => useView.setState({ explode: v.explode > 0 ? 0 : 1 }) },
    { label: "X-ray", checked: v.xray, icon: <Icon.Xray size={14} />, hint: "X", run: () => useView.setState({ xray: !v.xray }) },
    { label: "Measure", icon: <Icon.Dimension size={14} />, hint: "R", run: () => toggleMeasure() },
    "sep",
    { label: "New sketch", icon: <T.Sketch size={14} />, run: () => startPicking() },
    { label: "Draw on the view for Claude", icon: <Icon.Edit size={14} />, hint: "M", run: () => toggleMarkup(true) },
  ];
}

/** Open the view's menu for a right-click (or a long press) at a point: on a part, or on empty space. */
export function openViewportMenu(hit: MenuHit | null, x: number, y: number) {
  const part = hit && partOf(hit.id);
  if (!hit || !part) return openContextMenu({ x, y }, spaceMenuEntries());
  // a right-click on a part outside the selection selects it, as a click would
  if (!useView.getState().selected.includes(hit.id)) select([hit.id]);
  const spot: SpotRef = { partId: hit.id, label: part.label, local: hit.local, point: hit.point, normal: hit.normal, localNormal: hit.localNormal };
  openContextMenu({ x, y }, partMenuEntries(hit), { onType: (text) => openSpot({ ...spot, draft: text }), typeHint: "Or start typing to ask Claude about this spot" });
}

/** The menu for a right-click on a row of the parts list (every placed copy of one part or component). */
export function partRowMenuEntries(ids: string[]): CtxEntry[] {
  const part = ids.length ? partOf(ids[0]) : undefined;
  if (!part) return [];
  const v = useView.getState();
  const hidden = ids.every((id) => v.hiddenIds.includes(id));
  const selected = ids.some((id) => v.selected.includes(id));
  return [
    { heading: part.label },
    selected ? { label: "Deselect", icon: <Icon.X size={14} />, run: () => select(v.selected.filter((x) => !ids.includes(x))) } : { label: "Select", icon: <Icon.Check size={14} />, run: () => select(ids) },
    { label: "Zoom to it", icon: <Icon.Target size={14} />, run: () => viewport()?.focus(ids) },
    "sep",
    hidden ? { label: "Show", icon: <Icon.Eye size={14} />, run: () => useView.setState((s) => ({ hiddenIds: s.hiddenIds.filter((x) => !ids.includes(x)) })) } : { label: "Hide", icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    { label: "Show only this", icon: <Icon.Eye size={14} />, run: () => showOnly(ids) },
    ...(anyHidden() ? [{ label: "Show everything", icon: <Icon.Eye size={14} />, run: showAll }] : []),
    "sep",
    { label: "Ask Claude about it", icon: <Icon.Chat size={14} />, run: () => (select(ids), openSpot({ partId: ids[0], label: part.label })) },
    { label: "Material…", icon: <Icon.Material size={14} />, run: () => (select(ids), askMaterialPicker()) },
    lockItem(part),
    { label: "Show its code", icon: <Icon.Code size={14} />, hint: "double-click", run: () => revealSpan(part.span) },
    { label: "Copy its name", icon: <Icon.Copy size={14} />, run: () => void navigator.clipboard?.writeText(part.name).catch(() => undefined) },
    "sep",
    { label: "Delete", icon: <Icon.Trash size={14} />, danger: true, run: () => (select(ids), quick({ k: "delete", target: part.name }, { partId: ids[0], label: part.label })) },
  ];
}

const spotOf = (hit: MenuHit, label: string): SpotRef => ({ partId: hit.id, label, local: hit.local, point: hit.point, normal: hit.normal, localNormal: hit.localNormal });

/**
 * The radial menu on a part (north first, then clockwise): ask Claude, sketch on the face, a hole and a fillet there
 * (on the user's own parts), the full menu, move, hide, show only. The places stay put, empty where one does not apply.
 */
export function partRadialItems(hit: MenuHit, x: number, y: number): (RadialItem | null)[] {
  const part = partOf(hit.id);
  if (!part) return [];
  const spot = spotOf(hit, part.label);
  const ids = targetsFor(hit.id);
  const n = ids.length;
  const own = part.kind === "part" && !part.imported && !part.insert;
  const face = planeForFace(hit.point, hit.normal);
  return [
    { label: "Ask Claude about this spot", short: "Ask Claude", icon: <Icon.Chat size={14} />, run: () => openSpot(spot) },
    { label: "Sketch on this face", short: "Sketch here", icon: <T.Sketch size={14} />, run: () => createSketch(face.plane, face.offset) },
    own ? { label: "Hole here…", short: "Hole", icon: <Icon.Hole size={14} />, run: () => openModelTool("hole", spot) } : null,
    own ? { label: "Fillet the edge here…", short: "Fillet", icon: <Icon.Fillet size={14} />, run: () => openModelTool("fillet", spot) } : null,
    { label: "Everything else you can do here", short: "More", icon: <Icon.More size={14} />, run: () => openViewportMenu(hit, x, y) },
    { label: n > 1 ? `Move the ${n} selected…` : "Move it…", short: "Move", icon: <Icon.Move size={14} />, run: () => (select(ids), openModelTool("move")) },
    { label: n > 1 ? `Hide the ${n} selected` : "Hide it", short: "Hide", icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    { label: n > 1 ? "Show only the selection" : "Show only this", short: "Show only", icon: <Icon.Eye size={14} />, run: () => showOnly(ids) },
  ];
}

/** The radial menu on empty space: fit, section, explode, x-ray, the full menu, measure, show everything, a new sketch. */
export function spaceRadialItems(x: number, y: number): (RadialItem | null)[] {
  const v = useView.getState();
  return [
    { label: "Fit the model in view", short: "Fit", icon: <Icon.Fit size={14} />, run: () => requestCamera("fit") },
    { label: v.section.on ? "Turn the section view off" : "Section view", short: "Section", on: v.section.on, icon: <Icon.Scissors size={14} />, run: () => useView.setState({ section: { ...v.section, on: !v.section.on } }) },
    { label: v.explode > 0 ? "Put it back together" : "Exploded view", short: v.explode > 0 ? "Assemble" : "Explode", on: v.explode > 0, icon: <Icon.Explode size={14} />, run: () => useView.setState({ explode: v.explode > 0 ? 0 : 1 }) },
    { label: v.xray ? "Turn x-ray off" : "X-ray", short: "X-ray", on: v.xray, icon: <Icon.Xray size={14} />, run: () => useView.setState({ xray: !v.xray }) },
    { label: "Everything else you can do here", short: "More", icon: <Icon.More size={14} />, run: () => openContextMenu({ x, y }, spaceMenuEntries()) },
    { label: "Measure faces, edges and corners", short: "Measure", icon: <Icon.Dimension size={14} />, run: () => toggleMeasure() },
    anyHidden() ? { label: "Show everything", short: "Show all", icon: <Icon.Eye size={14} />, run: showAll } : null,
    { label: "New sketch", short: "Sketch", icon: <T.Sketch size={14} />, run: () => startPicking() },
  ];
}

/** Open the radial menu at a press over the 3D view: on a part (selecting it, as a right-click does), or on empty space. */
export function openViewportRadial(hit: MenuHit | null, x: number, y: number, via: "key" | "mouse", key?: string) {
  const area = viewport()?.canvas().getBoundingClientRect();
  const part = hit && partOf(hit.id);
  if (!hit || !part) return openRadial({ x, y, title: "View", items: spaceRadialItems(x, y), via, key }, area);
  if (!useView.getState().selected.includes(hit.id)) select([hit.id]);
  const n = targetsFor(hit.id).length;
  const spot = spotOf(hit, part.label);
  openRadial({ x, y, title: n > 1 ? `${n} parts` : part.label, items: partRadialItems(hit, x, y), via, key, onType: (text) => openSpot({ ...spot, draft: text }) }, area);
}

/**
 * The radial menu for the selection as a whole, where nothing of it shows at the ring (a board inside its box): what
 * the selection's own toolbar and menu do, without the actions on a spot of a face.
 */
export function selectionRadialItems(ids: string[], x: number, y: number): (RadialItem | null)[] {
  const parts = ids.map(partOf).filter((p): p is EvalPart => !!p);
  const n = parts.length;
  const one = n === 1 ? parts[0] : null;
  return [
    one ? { label: `Ask Claude about ${one.label}`, short: "Ask Claude", icon: <Icon.Chat size={14} />, run: () => openSpot({ partId: one.id, label: one.label }) } : null,
    { label: one ? "Zoom to it" : `Zoom to the ${n}`, short: "Zoom to", icon: <Icon.Target size={14} />, run: () => viewport()?.focus(ids) },
    parts.every((p) => p.kind === "part") ? { label: "Material…", short: "Material", icon: <Icon.Material size={14} />, run: () => askMaterialPicker() } : null,
    { label: "Everything else you can do with it", short: "More", icon: <Icon.More size={14} />, run: () => openContextMenu({ x, y }, selectionMenuEntries(ids)) },
    { label: one ? "Move it…" : `Move the ${n} selected…`, short: "Move", icon: <Icon.Move size={14} />, run: () => openModelTool("move") },
    { label: one ? "Hide it" : `Hide the ${n} selected`, short: "Hide", icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    { label: one ? "Show only this" : "Show only the selection", short: "Show only", icon: <Icon.Eye size={14} />, run: () => showOnly(ids) },
    { label: "Deselect", short: "Deselect", icon: <Icon.X size={14} />, run: () => select([]) },
  ];
}

/**
 * Open the radial menu at the selection, from the keyboard or a SpaceMouse's button: on the selection where it shows
 * at (x, y), as a press there would, or for the selection as a whole when something else is in front of it there.
 * With nothing selected, on whatever is at (x, y).
 */
export function openSelectionRadial(hit: MenuHit | null, x: number, y: number, via: "key" | "mouse", key?: string) {
  const ids = useView.getState().selected.filter((id) => !!partOf(id));
  if (!ids.length || (hit && ids.includes(hit.id))) return openViewportRadial(hit, x, y, via, key);
  const one = ids.length === 1 ? partOf(ids[0]) : null;
  openRadial({ x, y, title: one ? one.label : `${ids.length} parts`, items: selectionRadialItems(ids, x, y), via, key, onType: one ? (text) => openSpot({ partId: one.id, label: one.label, draft: text }) : undefined }, viewport()?.canvas().getBoundingClientRect());
}

/** One button of the toolbar beside the selection. */
export interface BarItem {
  id: string;
  label: string;
  icon: ReactNode;
  /** `at`: below the button, for a menu it opens */
  run: (at: { x: number; y: number }) => void;
  /** a toggle that is on */
  on?: boolean;
  danger?: boolean;
}

/** The toolbar beside the selection (ui/SelectionBar.tsx): only what applies to what is selected. */
export function selectionBarItems(ids: string[]): (BarItem | "sep")[] {
  const parts = ids.map(partOf).filter((p): p is EvalPart => !!p);
  if (!parts.length) return [];
  const n = parts.length;
  const one = n === 1 ? parts[0] : null;
  const own = !!one && one.kind === "part" && !one.imported && !one.insert;
  const made = parts.every((p) => p.kind === "part");
  const it = one ? "it" : `the ${n}`;
  const out: (BarItem | "sep")[] = [];
  if (one) out.push({ id: "ask", label: `Ask Claude about ${one.label}`, icon: <Icon.Chat size={14} />, run: () => openSpot({ partId: one.id, label: one.label }) }, "sep");
  out.push(
    { id: "zoom", label: one ? "Zoom to it" : `Zoom to the ${n}`, icon: <Icon.Target size={14} />, run: () => viewport()?.focus(ids) },
    { id: "only", label: one ? "Show only this" : `Show only the ${n}`, icon: <Icon.Eye size={14} />, run: () => showOnly(ids) },
    { id: "hide", label: one ? "Hide it" : `Hide the ${n}`, icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    "sep",
    { id: "move", label: `Move ${it}…`, icon: <Icon.Move size={14} />, run: () => openModelTool("move") },
    own ? { id: "mirror", label: "Mirror it…", icon: <Icon.Mirror size={14} />, run: () => openModelTool("mirror") } : { id: "copy", label: `Copy ${it}…`, icon: <Icon.Copy size={14} />, run: () => openModelTool("copy") },
    { id: "pattern", label: `Pattern ${it}…`, icon: <Icon.Pattern size={14} />, run: () => openModelTool("pattern") },
  );
  if (made || one) out.push("sep");
  if (made) out.push({ id: "material", label: "Material…", icon: <Icon.Material size={14} />, run: () => askMaterialPicker() });
  if (one) {
    const lock = lockItem(one);
    out.push({ id: "lock", label: one.locked ? "Locked: Claude keeps it as it is. Click to unlock" : "Lock it, so Claude keeps it as it is", icon: <Icon.Lock size={14} />, on: !!one.locked, run: () => lock.run() });
  }
  out.push({ id: "more", label: "More", icon: <Icon.More size={14} />, run: (at) => openContextMenu(at, selectionMenuEntries(ids)) });
  return out;
}

/** The rest of what can be done with the selection (the toolbar's More). */
export function selectionMenuEntries(ids: string[]): CtxEntry[] {
  const parts = ids.map(partOf).filter((p): p is EvalPart => !!p);
  if (!parts.length) return [];
  // copies of one part: the parts list's menu for them
  if (parts.every((p) => p.name === parts[0].name)) return partRowMenuEntries(ids);
  const n = parts.length;
  return [
    { heading: `${n} parts selected` },
    { label: "Zoom to the selection", icon: <Icon.Target size={14} />, run: () => viewport()?.focus(ids) },
    "sep",
    { label: "Hide the selection", icon: <Icon.EyeOff size={14} />, run: () => hide(ids) },
    { label: "Show only the selection", icon: <Icon.Eye size={14} />, hint: "I", run: () => showOnly(ids) },
    ...(anyHidden() ? [{ label: "Show everything", icon: <Icon.Eye size={14} />, run: showAll }] : []),
    "sep",
    { label: `Move the ${n} selected…`, icon: <Icon.Move size={14} />, run: () => openModelTool("move") },
    { label: `Copy the ${n} selected…`, icon: <Icon.Copy size={14} />, run: () => openModelTool("copy") },
    { label: `Pattern the ${n} selected…`, icon: <Icon.Pattern size={14} />, run: () => openModelTool("pattern") },
    "sep",
    { label: "Material…", icon: <Icon.Material size={14} />, run: () => askMaterialPicker() },
    "sep",
    { label: `Delete the ${n} selected`, icon: <Icon.Trash size={14} />, danger: true, run: () => quick({ k: "delete" }, null) },
  ];
}
