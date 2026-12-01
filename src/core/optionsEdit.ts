// Writing a design's own option into its source: the options block, one entry a line, made when there is none and
// taken out when its last entry goes. The Options window and the AI's set_option both edit through here.

import { parseShared } from "../lang/parser";
import type { Stmt } from "../lang/ast";
import { formatOption, optionDef, type OptionValue } from "./options";

type OptionsStmt = Extract<Stmt, { k: "options" }>;

/** A value as it is written in an options block: 3.5, "button". */
export function optionValueText(v: OptionValue): string {
  if (typeof v === "number") return String(Math.round(v * 1e6) / 1e6);
  return JSON.stringify(v);
}

/** The design's options blocks, in source order. */
function optionBlocks(src: string): OptionsStmt[] {
  return parseShared(src).program.stmts.filter((s): s is OptionsStmt => s.k === "options");
}

/** Where a line starts and ends (without its newline). */
function lineAround(src: string, at: number): [number, number] {
  const a = src.lastIndexOf("\n", at - 1) + 1;
  const b = src.indexOf("\n", at);
  return [a, b < 0 ? src.length : b];
}

/**
 * Removes the text a..b: the whole lines it is on when nothing else is on them (and a blank line it leaves doubled),
 * else the text and one separator after it.
 */
function cut(src: string, a: number, b: number): string {
  const [la] = lineAround(src, a);
  const [, lb] = lineAround(src, Math.max(a, b - 1));
  const before = src.slice(la, a);
  const after = src.slice(b, lb).replace(/^\s*[,;]?\s*/, "");
  if (!before.trim() && !after.trim()) {
    const from = la;
    let to = Math.min(src.length, lb + 1);
    // a blank line above and one below: keep one of them
    if (src.slice(0, from).endsWith("\n\n") && (src.slice(to).startsWith("\n") || to >= src.length)) to = Math.min(src.length, to + 1);
    else if (from === 0 && src.slice(to).startsWith("\n")) to += 1;
    return src.slice(0, from) + src.slice(to);
  }
  const tail = src.slice(b).match(/^\s*[,;]?[ \t]*/)![0];
  return src.slice(0, a) + src.slice(b + tail.length);
}

/**
 * The source with one option set in the design's options block (value null takes it out). The id and value are
 * not checked here: the evaluator reports a bad one, as it does for anything typed by hand.
 */
export function setDesignOption(src: string, id: string, value: OptionValue | null): string {
  const blocks = optionBlocks(src);
  const entries = blocks.flatMap((b) => b.items.filter((it) => it.id === id));
  if (value === null) {
    if (!entries.length) return src;
    let out = src;
    // from the end, so earlier spans stay where they are
    for (const it of [...entries].sort((x, y) => y.span.start - x.span.start)) out = cut(out, it.span.start, it.span.end);
    // a block left empty goes too
    for (const b of optionBlocks(out).filter((x) => !x.items.length).reverse()) out = cut(out, b.span.start, b.span.end);
    return out;
  }
  const text = optionValueText(value);
  if (entries.length) {
    // the last one is the one that counts
    const it = entries[entries.length - 1];
    return src.slice(0, it.value.span.start) + text + src.slice(it.value.span.end);
  }
  const line = `${id}: ${text}`;
  const b = blocks[0];
  if (b) {
    const close = b.span.end - 1;
    const body = src.slice(b.bodyStart, close);
    if (!body.includes("\n")) {
      // a block on one line stays on one line
      const inner = body.trim();
      return src.slice(0, b.bodyStart) + ` ${inner ? `${inner}  ` : ""}${line} ` + src.slice(close);
    }
    const indent = /\n([ \t]+)\S/.exec(body)?.[1] ?? "  ";
    const [la] = lineAround(src, close);
    const onItsLine = !src.slice(la, close).trim();
    return onItsLine ? src.slice(0, la) + `${indent}${line}\n` + src.slice(la) : src.slice(0, close) + `\n${indent}${line}\n` + src.slice(close);
  }
  // a new block: under the design's name when it has one, else at the top
  const block = `options {\n  ${line}\n}\n`;
  const design = parseShared(src).program.stmts.find((s) => s.k === "design");
  if (design) {
    const [, end] = lineAround(src, design.span.end);
    return src.slice(0, end) + `\n\n${block.trimEnd()}` + src.slice(end);
  }
  return `${block}\n${src}`;
}

/** The values a design's options blocks write out, by id, as text (the last of any set twice); set or not, valid or not. */
export function writtenOptions(src: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of optionBlocks(src)) for (const it of b.items) out.set(it.id, src.slice(it.value.span.start, it.value.span.end));
  return out;
}

/** "M3 clearance 3.6 mm", "Head: Button head", for change notes and replies. */
export function optionChangeText(id: string, value: OptionValue | null): string {
  const d = optionDef(id);
  if (!d) return `${id} ${value === null ? "back to its built-in value" : optionValueText(value)}`;
  if (value === null) return `${d.label} back to ${d.defaultText ?? formatOption(d, d.default)}`;
  return d.kind === "choice" ? `${d.label}: ${formatOption(d, value)}` : `${d.label} ${formatOption(d, value)}`;
}
