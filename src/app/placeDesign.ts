// Placing another of your designs, or a part from the catalogue, in the open one, from the find palette: writes
// component motor_mount = design("Motor mount") { at: (0, 0, 0) } (or lib.part("nema17_42x40")) at the end of the
// design, named after it, so it shows as one thing to move, mate and wire.

import { KEYWORDS } from "../lang/lexer";
import { catalogPart } from "../machine/catalog";
import { commitSource, realSource, useProject } from "./project";
import { select, useView } from "./view";
import { toast } from "./ui";

/** The component name for a project: its name as a word (motor_mount), not one the design already uses. */
export function placedName(project: string, src: string): string {
  const base =
    project
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .replace(/^(\d)/, "d$1") || "design";
  const used = (n: string) => KEYWORDS.has(n) || new RegExp(`\\b${n}\\b`).test(src);
  if (!used(base)) return base;
  for (let i = 2; ; i++) if (!used(`${base}_${i}`)) return `${base}_${i}`;
}

/** The source with the project placed in it at the origin. */
export function withPlaced(src: string, project: string): { src: string; name: string } {
  const name = placedName(project, src);
  const line = `component ${name} = design(${JSON.stringify(project)}) { at: (0, 0, 0) }`;
  return { src: `${src.replace(/\s*$/, "")}${src.trim() ? "\n\n" : ""}${line}\n`, name };
}

export function placeDesignHere(projectId: string) {
  const { projects, current } = useProject.getState();
  const p = projects.find((x) => x.id === projectId);
  if (!p || !current || p.id === current.id) return;
  const made = withPlaced(realSource(), p.name);
  commitSource(made.src, "you", `Placed ${p.name}`);
  toast({ kind: "success", title: `Placed ${p.name} as ${made.name}`, detail: "Move it into place, or give it its sizes in design(...): it updates when you change that design." }, 6000);
}

/** Cut-to-length stock (extrusion, rail, rod, belt, rope) is placed this long, to be set where it goes. */
const STOCK_LENGTH = 100;

/** A belt or rope is laid along the pulleys or drum it runs over, so it is not placed on its own. */
export const followsPath = (kind: string) => kind === "belt" || kind === "rope";

/** The source with a catalogue part placed in it at the origin, named after its id (null for a belt or rope). */
export function withPart(src: string, id: string): { src: string; name: string } | null {
  const p = catalogPart(id);
  if (!p || followsPath(p.kind)) return null;
  const name = placedName(p.id, src);
  const line = `component ${name} = lib.part(${JSON.stringify(p.id)}${p.cut_to_length ? `, length: ${STOCK_LENGTH}` : ""}) { at: (0, 0, 0) }`;
  return { src: `${src.replace(/\s*$/, "")}${src.trim() ? "\n\n" : ""}${line}\n`, name };
}

export function placePartHere(id: string) {
  const p = catalogPart(id);
  const made = p && useProject.getState().current ? withPart(realSource(), id) : null;
  if (!p || !made) return;
  const model = commitSource(made.src, "you", `Added ${p.name}`);
  const ids = model.parts.filter((x) => x.name === made.name || x.id === made.name || x.id.startsWith(`${made.name}.`) || x.id.startsWith(`${made.name}#`)).map((x) => x.id);
  if (ids.length) {
    select(ids);
    useView.setState({ leftTab: "structure" });
  }
  toast({ kind: "success", title: `Added ${p.name} as ${made.name}`, detail: `It sits at the origin: move it into place${p.pins.length ? " and wire it" : ""}, or ask Claude to fit it.${p.cut_to_length ? ` Its length is ${STOCK_LENGTH} mm to start.` : ""}` }, 6000);
}
