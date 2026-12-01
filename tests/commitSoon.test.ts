// An edit made over the next frames (src/app/project.ts commitSoon): letting go of a drag is drawn first, the edit is
// read and evaluated in a step of its own, then shown; anything that edits or undoes before then makes it first.

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/app/ui", async (orig) => ({ ...(await orig<typeof import("../src/app/ui")>()), toast: () => 0 }));

import { commitSoon, commitSource, createProject, flushSoon, openProject, undo, useProject } from "../src/app/project";
import { setSource, useDesign } from "../src/core/engine";

const SRC = ['design "Bracket"', "param width = 40", "", "part arm {", "  body box(width, 10, 4)", "}", "", "part base {", "  body box(60, 60, 5)", "}"].join("\n");
const src = () => useDesign.getState().source;
const later = () => new Promise((ok) => setTimeout(ok, 50));

describe("an edit made over the next frames", () => {
  beforeAll(async () => {
    const p = await createProject("blank", "Bracket", SRC);
    await openProject(p.id);
  });

  it("is made a moment later, as one edit that one undo takes back", async () => {
    const before = src();
    const undos = useProject.getState().undo.length;
    commitSoon(before.replace("width = 40", "width = 44"), "you", "Wider");
    expect(src()).toBe(before);
    await later();
    expect(src()).toContain("width = 44");
    expect(useDesign.getState().model?.parts.map((p) => p.name)).toEqual(["arm", "base"]);
    expect(useProject.getState().undo.length).toBe(undos + 1);
    expect(useProject.getState().versions.at(-1)?.message).toBe("Wider");
    expect(undo()).toBe(true);
    expect(src()).toBe(before);
  });

  it("is made first when something edits or undoes before then, and only once", async () => {
    commitSoon(src().replace("width = 40", "width = 41"), "you", "A little wider");
    // a new drag asks for it first, and builds on it
    flushSoon();
    expect(src()).toContain("width = 41");
    commitSource(src().replace("box(60, 60, 5)", "box(60, 60, 6)"), "you");
    expect(src()).toContain("width = 41");
    expect(src()).toContain("box(60, 60, 6)");
    // undone before it is made: made, then undone
    commitSoon(src().replace("width = 41", "width = 43"), "you", "Wider still");
    expect(undo()).toBe(true);
    expect(src()).toContain("width = 41");
    await later();
    expect(src()).toContain("width = 41");
    // another edit made meanwhile goes after it
    commitSoon(src().replace("width = 41", "width = 45"), "you", "Wider again");
    commitSource(src().replace("box(60, 60, 6)", "box(60, 60, 7)"), "you");
    await later();
    expect(src()).toContain("width = 45");
    expect(src()).toContain("box(60, 60, 7)");
  });

  it("is left unmade when the design changes some other way meanwhile (another opened)", async () => {
    const before = src();
    commitSoon(before.replace("box(width, 10, 4)", "box(width, 20, 4)"), "you", "Taller arm");
    setSource(before.replace("part base", "part plate"));
    await later();
    expect(src()).toContain("part plate");
    expect(src()).toContain("box(width, 10, 4)");
  });
});
