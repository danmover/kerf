// Assistant tools for what the user's 3D view shows: a group of parts on its
// own (the nozzle, the electronics), the wiring with parts solid or covers
// see-through, and how the view is lit (set_lighting: the set, the sun at a time of day, lights of the user's own,
// brightness, shadows, background and floor). These change only the view, never the design. group_parts writes
// `group:` into the design so parts can be shown, hidden and coloured together.

import { z } from "zod";
import { useDesign } from "../core/engine";
import { commitSource } from "../app/project";
import { diffStats } from "../core/sourceEdit";
import { useView } from "../app/view";
import { partGroups } from "../app/partGroups";
import { withGroup, cleanGroupName } from "../app/groups";
import { setWiringLook, toggleWiring } from "../ui/wiringView";
import type { ToolOutcome } from "./tools";
import { useSettings, updateSettings, LIGHTING_IDS, type Settings } from "../app/settings";
import { LOOK_DEFAULTS, NEW_LIGHT, cleanLook, clockWords, isPlainLook, midMonth, monthOf, sunPosition, sunTimes, type LookPrefs, type OwnLight } from "../app/lighting";
import { LIGHTING, MAX_CASTERS, lightingPreset } from "../ui/viewport/render/studio";

const hex = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } as const;

export const VIEW_TOOL_DEFS = [
  {
    name: "set_view",
    description:
      "Change what the user's 3D view shows, without changing the design: show only some groups of parts (the rest hidden, e.g. the nozzle or the electronics), turn the wiring view on or off (with every part solid and hidden cables showing through, or with covers see-through), or put it all back. Use it when the user asks to see a group, a subassembly or the wiring. Parts are grouped by their group: property; when the parts the user means are not one group yet, call group_parts first.",
    input_schema: {
      type: "object" as const,
      properties: {
        groups: { type: "array", items: { type: "string" }, maxItems: 20, description: "Show only these groups (names as the design writes them). An empty list shows every group again." },
        wiring: { type: "string", enum: ["off", "ghosted", "solid", "see-through"], description: "The wiring view: ghosted fades the made parts back so the whole harness stands out; solid keeps every part solid and draws cables behind parts faintly through them; see-through fades the covers over the wiring." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_lighting",
    description:
      "Read or change how the user's 3D view is lit, without changing the design. Call it with nothing to read what is set. The lighting set: studio (neutral softboxes, dark), showroom (bright white), threepoint (key, fill and rim on grey), inspection (even light, faint shadows), lowkey (one hard side light on black), neon (magenta and cyan tubes), blueprint, workshop, workbench (a beech bench), daylight (outdoor sun), golden (golden hour) and overcast. On top of the set, the user's own lighting: exposure in stops, the key light's height, strength, softness and colour temperature, the light from all round, how dark the shadows are, a plain or gradient background, the floor, glow and corner darkening, up to four lights of their own, and in the sets with a sun (daylight, golden, overcast) the sun where it is at a time of day, month and latitude. Fields left out stay as they are; reset: true clears the user's own lighting first. Use it when the user asks for a look (a product shot, golden hour, brighter, softer shadows, a white background, a rim light) or wants a picture lit a certain way, then capture_view to see it.",
    input_schema: {
      type: "object" as const,
      properties: {
        set: { type: "string", enum: LIGHTING_IDS, description: "The lighting set." },
        turn: { type: "number", description: "Degrees the whole lighting is turned about the vertical, 0 to 359." },
        reset: { type: "boolean", description: "Clear the user's own lighting (back to the set as it is) before the rest." },
        exposure: { type: "number", description: "Brightness in stops from the set's own, -2 to 2." },
        key: {
          type: "object",
          description: "The set's key light (the sun in a set with one).",
          properties: {
            height: { type: ["number", "null"], description: "Degrees above the floor, 3 to 89; null for the set's own. Not with the sun on." },
            strength: { type: "number", description: "× the set's own, 0 to 3." },
            softness: { type: "number", description: "× its size, 0.2 to 5: bigger gives softer shadows and broader highlights." },
            kelvin: { type: "number", description: "Colour temperature 1800 to 12000 (warm lamp 2700, daylight 5600, cool 8000); 0 for the set's own colour." },
          },
          additionalProperties: false,
        },
        fill: { type: "number", description: "Light from all round (the sky and the set's other softboxes), × 0 to 3: less gives deeper shadows." },
        shadows: { type: "number", description: "How dark the shadows fall, × 0 (none) to 1.6." },
        background: {
          type: "object",
          properties: { kind: { type: "string", enum: ["set", "plain", "gradient"] }, top: { ...hex, description: "The colour, or the top of a gradient." }, bottom: { ...hex, description: "The bottom of a gradient." } },
          additionalProperties: false,
        },
        floor: { type: "string", enum: ["set", "none", "wood", "concrete", "pavement"], description: "What the model stands on: the set's own, none, or a floor." },
        glow: { type: "number", description: "Glow round bright highlights, × 0 to 3." },
        corners: { type: "number", description: "Darkening at the corners, × 0 to 3." },
        lights: {
          type: "array",
          maxItems: 4,
          description: "The user's own lights, in place of any they have ([] removes them). Each is a softbox round the model.",
          items: {
            type: "object",
            properties: {
              around: { type: "number", description: "Degrees round from the model's front towards its right side: 90 the right, 180 behind, 270 the left." },
              up: { type: "number", description: "Degrees above the floor, -10 to 90." },
              kelvin: { type: "number", description: "Colour temperature, 1800 to 12000." },
              strength: { type: "number", description: "× the set's key light, 0 to 4." },
              size: { type: "number", description: "Degrees across as seen from the model, 1 to 90: bigger is softer." },
              shadows: { type: "boolean", description: "Casts shadows (the key and three more lights at most)." },
            },
            additionalProperties: false,
          },
        },
        sun: {
          type: "object",
          description: "The sun of a set with one, where it is at a local sun time, a month and a latitude.",
          properties: {
            on: { type: "boolean", description: "Follow the time (default true when sun is given); false: the set's own sun." },
            time: { type: ["number", "string"], description: 'Hours, 4 to 21 (12 is noon), or "sunrise", "golden" (golden hour, the sun 8° up in the evening) or "sunset" as they fall in that month at that latitude. Turning the sun on in the golden set without a time starts it at golden hour.' },
            month: { type: "number", description: "1 to 12." },
            latitude: { type: "number", description: "-66 to 66, south negative (Melbourne -38, London 51)." },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "group_parts",
    description:
      "Put part and component blocks into a named group (sets group: on each block) so the user can show that group on its own, hide it or colour it, and the parts list gathers it under one heading. To make subassemblies easy to tell apart, also give their parts distinct color: values with edit_design. A block belongs to one group, so this moves it out of its old one. Use the names the user would use (\"Nozzle\", \"Power\", \"Frame\"). Changes only grouping, never geometry.",
    input_schema: {
      type: "object" as const,
      properties: {
        parts: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 60, description: "Part or component block names (an instance id like screw#2 counts as its block)." },
        group: { type: "string", description: "The group's name, e.g. \"Nozzle\"." },
        show: { type: "boolean", description: "Also show this group on its own in the user's view." },
      },
      required: ["parts", "group"],
      additionalProperties: false,
    },
  },
];

export const VIEW_TOOL_TITLES: Record<string, string> = { set_view: "Changing the view", set_lighting: "Lighting the view", group_parts: "Grouping parts" };

const SetViewInput = z.object({
  groups: z.array(z.string().min(1).max(80)).max(20).optional(),
  wiring: z.enum(["off", "ghosted", "solid", "see-through"]).optional(),
});
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const LightingInput = z.object({
  set: z.enum(LIGHTING_IDS as [string, ...string[]]).optional(),
  turn: z.number().finite().optional(),
  reset: z.boolean().optional(),
  exposure: z.number().finite().optional(),
  key: z.object({ height: z.number().finite().nullable().optional(), strength: z.number().finite().optional(), softness: z.number().finite().optional(), kelvin: z.number().finite().optional() }).strict().optional(),
  fill: z.number().finite().optional(),
  shadows: z.number().finite().optional(),
  background: z.object({ kind: z.enum(["set", "plain", "gradient"]).optional(), top: Hex.optional(), bottom: Hex.optional() }).strict().optional(),
  floor: z.enum(["set", "none", "wood", "concrete", "pavement"]).optional(),
  glow: z.number().finite().optional(),
  corners: z.number().finite().optional(),
  lights: z.array(z.object({ around: z.number().finite().optional(), up: z.number().finite().optional(), kelvin: z.number().finite().optional(), strength: z.number().finite().optional(), size: z.number().finite().optional(), shadows: z.boolean().optional() }).strict()).max(4).optional(),
  sun: z.object({ on: z.boolean().optional(), time: z.union([z.number().finite(), z.enum(["sunrise", "golden", "sunset"])]).optional(), month: z.number().finite().optional(), latitude: z.number().finite().optional() }).strict().optional(),
});
const GroupInput = z.object({
  parts: z.array(z.string().min(1).max(120)).min(1).max(60),
  group: z.string().min(1).max(80),
  show: z.boolean().optional(),
});

const err = (content: string, title: string): ToolOutcome => ({ isError: true, content, card: { title, detail: content, status: "error" } });
const issues = (e: z.ZodError) => err(e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), "Invalid tool input");

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const times = (v: number) => `×${+v.toFixed(2)}`;
const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

/** An own light in words: "rim-like: 160° round, 30° up, 7500 K, ×1.2 of the key, 6° across, casts shadows". */
const ownLightWords = (o: OwnLight, n: number) => `${n}) ${Math.round(o.around)}° round from the front, ${Math.round(o.up)}° up, ${o.kelvin} K, ${times(o.strength)} the key, ${Math.round(o.size)}° across${o.shadows ? ", casts shadows" : ""}`;

/** How the user's view is lit, in words, for Claude: the set, the turn, the user's own lighting and the sun. */
export function lightingWords(s: Pick<Settings, "lighting" | "lightAngle" | "look">): string {
  const p = lightingPreset(s.lighting);
  const l = s.look;
  const out = [`Set: ${p.id} (${p.label}: ${p.note})${s.lightAngle ? `, turned ${s.lightAngle}°` : ""}.`];
  if (p.sun) {
    if (l.sun.on) {
      const at = sunPosition(l.sun.time, l.sun.day, l.sun.latitude);
      const lat = `${Math.abs(Math.round(l.sun.latitude))}° ${l.sun.latitude < 0 ? "S" : "N"}`;
      out.push(`Sun at ${clockWords(l.sun.time)} in ${MONTH_NAMES[monthOf(l.sun.day) - 1]} at ${lat}: ${at.height > 0 ? `${Math.round(at.height)}° up in the ${COMPASS[Math.round(at.bearing / 45) % 8]}` : "set, the sky lighting the model"} (the model's front faces south).`);
    } else out.push("Its sun stands where the set puts it (sun.on to follow a time of day).");
  }
  if (isPlainLook(l)) out.push("None of the user's own lighting: the set as it is.");
  else {
    const own: string[] = [];
    if (l.exposure) own.push(`exposure ${l.exposure > 0 ? "+" : ""}${+l.exposure.toFixed(2)} EV`);
    const key: string[] = [];
    if (l.keyHeight !== null) key.push(`${l.keyHeight}° up`);
    if (l.keyStrength !== 1) key.push(times(l.keyStrength));
    if (l.keySoftness !== 1) key.push(`softness ${times(l.keySoftness)}`);
    if (l.keyKelvin) key.push(`${l.keyKelvin} K`);
    if (key.length) own.push(`key light ${key.join(", ")}`);
    if (l.fill !== 1) own.push(`light from all round ${times(l.fill)}`);
    if (l.shadows !== 1) own.push(`shadows ${l.shadows ? times(l.shadows) : "none"}`);
    if (l.background.kind !== "set") own.push(l.background.kind === "plain" ? `plain ${l.background.top} background` : `${l.background.top} to ${l.background.bottom} gradient background`);
    if (l.ground !== "set") own.push(l.ground === "none" ? "no floor" : `${l.ground} floor`);
    if (l.bloom !== 1) own.push(`glow ${times(l.bloom)}`);
    if (l.vignette !== 1) own.push(`corners ${times(l.vignette)}`);
    if (own.length) out.push(`The user's own: ${own.join("; ")}.`);
    if (l.lights.length) out.push(`Their lights: ${l.lights.map((o, i) => ownLightWords(o, i + 1)).join("; ")}.`);
  }
  out.push(`Sets: ${LIGHTING.map((q) => q.id).join(", ")}.`);
  return out.join(" ");
}

/** The design's groups as a line for a tool result. */
function groupsLine(): string {
  const model = useDesign.getState().model;
  const gs = model ? partGroups(model.parts) : [];
  return gs.length ? `Groups: ${gs.map((g) => `${g.name} (${g.blocks.join(", ")})`).join("; ")}.` : "The design has no parts yet.";
}


export async function runViewTool(name: string, input: unknown): Promise<ToolOutcome | null> {
  switch (name) {
    case "set_view": {
      const p = SetViewInput.safeParse(input ?? {});
      if (!p.success) return issues(p.error);
      const model = useDesign.getState().model;
      if (!model) return err("No design is loaded.", "No design");
      const said: string[] = [];
      if (p.data.groups) {
        const all = partGroups(model.parts).map((g) => g.name);
        const lower = new Map(all.map((g) => [g.toLowerCase(), g]));
        const found = p.data.groups.map((g) => lower.get(g.trim().toLowerCase())).filter((g): g is string => !!g);
        const unknown = p.data.groups.filter((g) => !lower.has(g.trim().toLowerCase()));
        if (p.data.groups.length && !found.length) return err(`No group named ${unknown.map((g) => `"${g}"`).join(", ")}. ${groupsLine()} Use group_parts to make one.`, "Group not found");
        useView.setState({ soloGroups: [...new Set(found)] });
        said.push(found.length ? `showing only ${found.join(", ")}` : "showing every group");
        if (unknown.length) said.push(`no group named ${unknown.join(", ")}`);
      }
      if (p.data.wiring) {
        const hasWires = !!model.machine && model.machine.wires.length + model.machine.nets.length > 0;
        if (p.data.wiring !== "off" && !hasWires) said.push("the design has no wiring to show");
        else {
          if (p.data.wiring !== "off") setWiringLook(p.data.wiring === "solid" ? "solid" : p.data.wiring === "ghosted" ? "ghost" : "see");
          toggleWiring(p.data.wiring !== "off");
          said.push(p.data.wiring === "off" ? "wiring hidden" : p.data.wiring === "solid" ? "wiring shown with every part solid (hidden cables show faintly through)" : p.data.wiring === "ghosted" ? "wiring shown with the design ghosted back" : "wiring shown with covers see-through");
        }
      }
      if (!said.length) return err("Say what to show: groups or wiring.", "Nothing to change");
      const text = said.join("; ");
      return { content: `The user's view now has ${text}. This changed only the view, not the design. ${groupsLine()}`, card: { title: `View: ${text}` } };
    }
    case "set_lighting": {
      const p = LightingInput.safeParse(input ?? {});
      if (!p.success) return issues(p.error);
      const d = p.data;
      const before = useSettings.getState();
      if (!Object.keys(d).length) return { content: lightingWords(before), card: { title: "Read the lighting" } };
      const base = d.reset ? LOOK_DEFAULTS : before.look;
      const patch: Partial<LookPrefs> = {};
      if (d.exposure !== undefined) patch.exposure = d.exposure;
      if (d.key) {
        if (d.key.height !== undefined) patch.keyHeight = d.key.height;
        if (d.key.strength !== undefined) patch.keyStrength = d.key.strength;
        if (d.key.softness !== undefined) patch.keySoftness = d.key.softness;
        if (d.key.kelvin !== undefined) patch.keyKelvin = d.key.kelvin;
      }
      if (d.fill !== undefined) patch.fill = d.fill;
      if (d.shadows !== undefined) patch.shadows = d.shadows;
      if (d.background) {
        const kind = d.background.kind ?? (d.background.top || d.background.bottom ? (d.background.bottom ? "gradient" : "plain") : base.background.kind);
        patch.background = { kind, top: d.background.top ?? base.background.top, bottom: d.background.bottom ?? base.background.bottom };
      }
      if (d.floor) patch.ground = d.floor;
      if (d.glow !== undefined) patch.bloom = d.glow;
      if (d.corners !== undefined) patch.vignette = d.corners;
      if (d.lights) patch.lights = d.lights.map((o) => ({ ...NEW_LIGHT, ...o }));
      if (d.sun) {
        const on = d.sun.on ?? true;
        const day = d.sun.month !== undefined ? midMonth(Math.round(Math.min(12, Math.max(1, d.sun.month)))) : base.sun.day;
        const latitude = d.sun.latitude ?? base.sun.latitude;
        const t = d.sun.time;
        // a named moment as it falls then and there; golden hour's own sun starts in the evening when it is turned on
        const golden = on && !base.sun.on && t === undefined && lightingPreset(d.set ?? before.lighting).golden;
        const time = typeof t === "string" ? sunTimes(day, latitude)[t] : (t ?? (golden ? sunTimes(day, latitude).golden : base.sun.time));
        patch.sun = { on, time, day, latitude };
      }
      const change: Partial<Settings> = { look: cleanLook({ ...base, ...patch }) };
      if (d.set) change.lighting = d.set;
      if (d.turn !== undefined) change.lightAngle = ((Math.round(d.turn) % 360) + 360) % 360;
      updateSettings(change);
      const after = useSettings.getState();
      const set = lightingPreset(after.lighting);
      const notes: string[] = [];
      if (d.sun && !set.sun) notes.push(`The ${set.id} set has no sun, so the time of day does nothing there: use daylight, golden or overcast for that.`);
      if (d.key?.height !== undefined && set.sun && after.look.sun.on) notes.push("The key light is the sun while it follows the time of day: its height comes from the time.");
      const spare = MAX_CASTERS - (set.casters?.length ?? 0);
      const wantShadows = after.look.lights.filter((o) => o.shadows).length;
      if (wantShadows > spare) notes.push(`Only ${Math.max(0, spare)} of the user's lights can cast shadows in this set (the view draws shadows for the key and three more lights); the rest light without one.`);
      const card = [d.set ? set.label : "", d.reset ? "reset" : "", Object.keys(patch).length ? "own lighting changed" : ""].filter(Boolean).join(", ");
      return { content: `${lightingWords(after)}${notes.length ? ` ${notes.join(" ")}` : ""} This changed only the view, not the design.`, card: { title: `Lighting: ${card || "changed"}` } };
    }
    case "group_parts": {
      const p = GroupInput.safeParse(input);
      if (!p.success) return issues(p.error);
      const { source, model } = useDesign.getState();
      if (!model) return err("No design is loaded.", "No design");
      const group = cleanGroupName(p.data.group);
      if (!group) return err("Give the group a name.", "No group name");
      const blocks = [...new Set(p.data.parts.map((b) => model.parts.find((x) => x.id === b)?.name ?? b))];
      const unknown = blocks.filter((b) => !model.parts.some((x) => x.name === b));
      if (unknown.length) return err(`No part or component named ${unknown.map((u) => `"${u}"`).join(", ")}.`, "Part not found");
      const r = withGroup(source, model, blocks, group);
      const shown = !!p.data.show;
      if (!r.changed.length) {
        if (shown) useView.setState({ soloGroups: [group] });
        const why = r.missing.length ? `${r.missing.join(", ")} ${r.missing.length === 1 ? "is" : "are"} not a top-level block (made in a loop or inside another block): set group: where ${r.missing.length === 1 ? "it is" : "they are"} written, with edit_design.` : `${blocks.join(", ")} ${blocks.length === 1 ? "is" : "are"} already in ${group}.`;
        return { content: `No change: ${why}${shown ? ` Showing ${group} on its own.` : ""}`, card: { title: "No change needed" } };
      }
      const summary = `Grouped ${r.changed.join(", ")} as ${group}`;
      const next = commitSource(r.src, "claude", summary);
      if (shown) useView.setState({ soloGroups: [group] });
      const errors = next.diagnostics.filter((d) => d.severity === "error").length;
      const stats = diffStats(source, r.src);
      return {
        content: [
          `${summary}.`,
          r.missing.length ? `Not changed: ${r.missing.join(", ")} (made in a loop or inside another block; set group: there with edit_design).` : "",
          shown ? `The user's view shows ${group} on its own.` : `Show it with set_view groups: ["${group}"].`,
          errors ? `The source now has ${errors} error(s); fix them with edit_design.` : "",
        ]
          .filter(Boolean)
          .join(" "),
        card: { title: summary, detail: `+${stats.added} −${stats.removed} lines`, diff: { before: source, after: r.src }, status: errors ? "error" : "done" },
      };
    }
  }
  return null;
}
