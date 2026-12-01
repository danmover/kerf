// A modelling tool's saved settings (app/toolPresets.ts): what a preset keeps of a tool's form, the list kept newest
// first without the same settings twice, and a stored list made safe.

import { describe, expect, it } from "vitest";
import { TOOLS, TOOL_START as DEFAULT_FORM } from "../src/app/modelTool";
import { MAX_PRESETS, PRESET_KEYS, cleanPresets, presetOf, withPreset } from "../src/app/toolPresets";

describe("tool presets", () => {
  it("keeps only the settings a tool uses", () => {
    const form = { ...DEFAULT_FORM, r: 2, edges: "all" as const, t: 9, dx: 4 };
    expect(presetOf("fillet", form)).toEqual({ r: 2, edges: "all", roundKind: form.roundKind, r2: form.r2 });
    expect(presetOf("shell", form)).toEqual({ t: 9, open: form.open });
    // a tool with nothing to keep keeps nothing
    expect(presetOf("delete", form)).toEqual({});
  });

  it("names only fields the form has, for tools that exist", () => {
    const ids = new Set(TOOLS.map((t) => t.id));
    for (const [tool, keys] of Object.entries(PRESET_KEYS)) {
      expect(ids.has(tool as never), tool).toBe(true);
      for (const k of keys!) expect(k in DEFAULT_FORM, `${tool}.${k}`).toBe(true);
    }
  });

  it("puts the newest first, moves the same settings up under the new name, and keeps a few", () => {
    let list = withPreset([], { name: "Small", form: { r: 1 } });
    list = withPreset(list, { name: "Big", form: { r: 5 } });
    expect(list.map((p) => p.name)).toEqual(["Big", "Small"]);
    list = withPreset(list, { name: "Tiny", form: { r: 1 } });
    expect(list.map((p) => p.name)).toEqual(["Tiny", "Big"]);
    for (let i = 0; i < 30; i++) list = withPreset(list, { name: `r${i}`, form: { r: i + 10 } });
    expect(list).toHaveLength(MAX_PRESETS);
    expect(list[0].name).toBe("r29");
  });

  it("makes a stored list safe", () => {
    const raw = {
      fillet: [
        { name: "Two", form: { r: 2, edges: "all", wild: 3 } },
        { name: "Bad number", form: { r: Infinity } },
        { name: 4, form: { r: 1 } },
        { name: "x".repeat(200), form: { r: 0.5, roundKind: { no: 1 } } },
        null,
      ],
      warp: [{ name: "Not a tool", form: { r: 1 } }],
      shell: "not a list",
    };
    const out = cleanPresets(raw);
    expect(Object.keys(out)).toEqual(["fillet"]);
    expect(out.fillet).toHaveLength(2);
    expect(out.fillet![0]).toEqual({ name: "Two", form: { r: 2, edges: "all" } });
    expect(out.fillet![1].name).toHaveLength(80);
    expect(out.fillet![1].form).toEqual({ r: 0.5 });
    expect(cleanPresets(null)).toEqual({});
    expect(cleanPresets("x")).toEqual({});
  });
});
