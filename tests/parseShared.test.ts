import { describe, expect, it } from "vitest";
import { parse, parseShared } from "../src/lang/parser";
import { setBlockProps } from "../src/core/sourceEdit";

const SRC = `design "Shared"
part a {
  body box(10, 10, 10)
}
`;

describe("parseShared: one read of a text, however many ask", () => {
  it("gives the same read for the same text, as parse reads it", () => {
    const a = parseShared(SRC);
    expect(parseShared(String(SRC))).toBe(a);
    expect(JSON.stringify(a)).toBe(JSON.stringify(parse(SRC)));
  });

  it("keeps the last few texts, the one asked for again kept longest", () => {
    const first = parseShared(SRC);
    for (let i = 0; i < 3; i++) parseShared(`${SRC}\n// ${i}`);
    // asked for again: newest now
    expect(parseShared(SRC)).toBe(first);
    for (let i = 3; i < 6; i++) parseShared(`${SRC}\n// ${i}`);
    expect(parseShared(SRC)).toBe(first);
    for (let i = 6; i < 10; i++) parseShared(`${SRC}\n// ${i}`);
    expect(parseShared(SRC)).not.toBe(first);
  });

  it("edits made from a shared read leave it as it was", () => {
    const before = JSON.stringify(parseShared(SRC));
    const out = setBlockProps(SRC, "a", { at: "(1, 2, 3)", color: '"red"' });
    expect(out).toContain("at: (1, 2, 3)");
    expect(JSON.stringify(parseShared(SRC))).toBe(before);
  });
});
