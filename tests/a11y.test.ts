// Accessibility helpers (src/app/a11yLabels.ts, src/app/announce.ts, src/app/contrast.ts): an icon button takes its
// tooltip as its label and follows it; what a screen reader is told about checks and the selection; and when high
// contrast is on.

import { describe, expect, it } from "vitest";
import { labelFrom, needsLabel } from "../src/app/a11yLabels";
import { checksWords, replyWords, selectionWords } from "../src/app/announce";
import { resolveContrast } from "../src/app/contrast";

const el = (text: string, attrs: Record<string, string>) => ({
  textContent: text,
  hasAttribute: (n: string) => n in attrs,
  getAttribute: (n: string) => attrs[n] ?? null,
});

describe("labels for icon buttons", () => {
  it("labels a button with no words from its tooltip", () => {
    const b = el("", { "data-tip": "Close the replay · Esc" });
    expect(needsLabel(b)).toBe(true);
    expect(labelFrom(b)).toBe("Close the replay · Esc");
    expect(labelFrom(el("", { title: "Fit" }))).toBe("Fit");
    expect(labelFrom(el("", {}))).toBeNull();
  });

  it("leaves a button with words, or with a label of its own, alone", () => {
    expect(needsLabel(el(" Clip ", { "data-tip": "Save the build as a clip" }))).toBe(false);
    expect(needsLabel(el("", { "aria-label": "Play (Space)", "data-tip": "Play · Space" }))).toBe(false);
    expect(needsLabel(el("", { "aria-labelledby": "x" }))).toBe(false);
  });

  it("follows a tooltip that changes when it gave the label itself", () => {
    expect(needsLabel(el("", { "aria-label": "Play", "data-auto-label": "1", "data-tip": "Pause" }))).toBe(true);
  });
});

describe("what a screen reader is told", () => {
  it("says how the checks came out", () => {
    expect(checksWords(33, 0, 0)).toBe("All 33 checks pass");
    expect(checksWords(31, 2, 1)).toBe("2 checks fail, 31 pass, 1 warning");
    expect(checksWords(10, 1, 3)).toBe("1 check fails, 10 pass, 3 warnings");
    expect(checksWords(0, 0, 0)).toBe("No checks ran");
  });

  it("says what is selected", () => {
    expect(selectionWords([])).toBe("Nothing selected");
    expect(selectionWords(["lid"])).toBe("Selected lid");
    expect(selectionWords(["lid", "base"])).toBe("Selected lid and base");
    expect(selectionWords(["lid", "base", "pcb"])).toBe("Selected lid, base and pcb");
    expect(selectionWords(["a", "b", "c", "d"])).toBe("4 parts selected");
  });

  it("gives Claude's reply as its first sentence, without the markdown", () => {
    expect(replyWords("**Done.** I thickened the `lid` to 3 mm and re-ran the checks.")).toBe("Claude replied: Done.");
    expect(replyWords("I moved [the fan](#part:fan) 4 mm up so it clears the lid")).toBe("Claude replied: I moved the fan 4 mm up so it clears the lid");
    expect(replyWords("```kerf\npart a\n```")).toBe("Claude replied");
    const long = replyWords("word ".repeat(60));
    expect(long.length).toBeLessThan(170);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("high contrast", () => {
  it("is on when asked, off when asked, and follows the system otherwise", () => {
    expect(resolveContrast("on", false)).toBe(true);
    expect(resolveContrast("off", true)).toBe(false);
    expect(resolveContrast("auto", true)).toBe(true);
    expect(resolveContrast("auto", false)).toBe(false);
  });
});
