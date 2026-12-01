import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse, parseShared } from "../src/lang/parser";
import { lex } from "../src/lang/lexer";

// parseShared reads a text that differs from one read just before it inside one statement by reading only that
// statement again (reread): whatever the change, it must give what reading the whole text gives.

const designs = [
  ...readdirSync("src/demos")
    .filter((f) => f.endsWith(".kerf"))
    .map((f) => `src/demos/${f}`),
  "bench/designs/robot-dog.kerf",
  "bench/designs/robot-arm.kerf",
];

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Some changes at a token of the text: a number written again, text put in after it or the token taken out. */
function edits(src: string, seed: number, count: number): string[] {
  const tokens = lex(src).filter((t) => t.kind !== "eof");
  const r = rng(seed);
  const out: string[] = [];
  const nums = tokens.filter((t) => t.kind === "num");
  const adds = ["\n    ", " // a note", "(", ")", "}", "{", '"', "/*", ",", "x", "0", ".", ":", " part", "\n\n", "*/", "e", "\n  rotate: (0, 15, 0)"];
  for (let i = 0; i < count; i++) {
    const kind = i % 4;
    if (kind === 0 && nums.length) {
      // as a handle writes a value
      const t = nums[Math.floor(r() * nums.length)];
      const v = (r() * 200 - 100).toFixed(Math.floor(r() * 3));
      out.push(src.slice(0, t.start) + v + src.slice(t.end));
      continue;
    }
    const t = tokens[Math.floor(r() * tokens.length)];
    if (kind === 1) out.push(src.slice(0, t.end) + adds[Math.floor(r() * adds.length)] + src.slice(t.end));
    else if (kind === 2) out.push(src.slice(0, t.start) + src.slice(t.end));
    else out.push(src.slice(0, t.start) + t.value.slice(0, 1) + src.slice(t.start));
  }
  return out;
}

describe("reading again only the statement a change is in", () => {
  for (const file of designs) {
    it(`reads as the whole text reads: ${file}`, () => {
      const src = readFileSync(file, "utf8");
      let n = 0;
      for (const edited of edits(src, file.length * 7919, file.includes("robot") ? 48 : 60)) {
        // read just before it, as the design is before a handle is let go
        parseShared(src);
        const got = parseShared(edited);
        expect(JSON.stringify(got), `${file}, change ${n++}`).toBe(JSON.stringify(parse(edited)));
      }
    }, 60000);
  }

  it("shares the statements before the change and reads only the changed one (a handle let go on the robot dog)", () => {
    const src = readFileSync("bench/designs/robot-dog.kerf", "utf8");
    const before = parseShared(src);
    const at = src.indexOf("  at: (0, 0, hz)\n  finish: \"anodized\"");
    expect(at).toBeGreaterThan(0);
    const edited = src.slice(0, at) + "  at: (12.5, 0, hz)" + src.slice(at + "  at: (0, 0, hz)".length);
    const got = parseShared(edited);
    expect(JSON.stringify(got)).toBe(JSON.stringify(parse(edited)));
    const k = got.program.stmts.findIndex((s, i) => s !== before.program.stmts[i]);
    expect(k).toBeGreaterThan(0);
    expect(got.program.stmts[k].span.start).toBeLessThan(at);
    expect(got.program.stmts[k].span.end).toBeGreaterThan(at);
    // the ones after it are copies, their positions moved by what was written in
    const next = got.program.stmts[k + 1];
    expect(next).not.toBe(before.program.stmts[k + 1]);
    expect(next.span.start).toBe(before.program.stmts[k + 1].span.start + 3);
  });

  it("reads the statement before too when the change is among a statement's first tokens (a turn's rotate)", () => {
    const src = readFileSync("bench/designs/robot-dog.kerf", "utf8");
    const before = parseShared(src);
    const top = src.indexOf("part side_l {\n") + "part side_l {\n".length;
    const edited = src.slice(0, top) + "  rotate: (0, 15, 0)\n" + src.slice(top);
    const got = parseShared(edited);
    expect(JSON.stringify(got)).toBe(JSON.stringify(parse(edited)));
    // read again from the statement before the part; the ones before that shared
    const k = got.program.stmts.findIndex((s, i) => s !== before.program.stmts[i]);
    expect(k).toBeGreaterThan(0);
    expect(got.program.stmts[k + 1].span.start).toBe(src.indexOf("part side_l {"));
    expect(got.program.stmts[k - 1]).toBe(before.program.stmts[k - 1]);
  });

  it("reads the whole text when the change reaches across statements, or the text read before had errors", () => {
    const src = 'design "R"\npart a {\n  body box(10, 10, 10)\n}\npart b {\n  body box(5, 5, 5)\n}\n';
    parseShared(src);
    const across = src.replace("10)\n}\npart b {\n  body box(5", "11)\n}\npart c {\n  body box(6");
    expect(JSON.stringify(parseShared(across))).toBe(JSON.stringify(parse(across)));
    const broken = src.replace("box(5, 5, 5)", "box(5, 5, 5");
    expect(parseShared(broken).diagnostics.length).toBeGreaterThan(0);
    const fixed = broken.replace("box(10, 10, 10)", "box(10, 10, 12)");
    expect(JSON.stringify(parseShared(fixed))).toBe(JSON.stringify(parse(fixed)));
  });
});
