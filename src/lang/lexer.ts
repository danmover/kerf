// Tokenizer for the Kerf design language (.kerf).
// Produces a flat token list with source offsets so diagnostics and
// editor <-> geometry links can point at exact ranges.

export type TokenKind =
  | "num"
  | "str"
  | "color"
  | "ident"
  | "kw"
  | "op"
  | "eof";

export interface Token {
  kind: TokenKind;
  value: string;
  /** numeric value (already converted to base units) for num tokens */
  num?: number;
  /** unit suffix as written, for num tokens */
  unit?: string;
  start: number;
  end: number;
  line: number;
  col: number;
  /** the line it ends on, when that is not the one it starts on (a """ text block) */
  endLine?: number;
}

/** The line a token ends on: what follows it on that line is on the same line as it. */
export const endLine = (t: Token) => t.endLine ?? t.line;

export const KEYWORDS = new Set([
  "design",
  "param",
  "let",
  "component",
  "interface",
  "part",
  "require",
  "for",
  "in",
  "if",
  "else",
  "body",
  "add",
  "cut",
  "intersect",
  "range",
  "locked",
  "hard",
  "soft",
  "true",
  "false",
  "note",
  "brief",
  "decision",
  "sketch",
  "analysis",
  "as",
  "cosmetic",
]);

/**
 * Unit suffix -> multiplier into base units: mm, degrees, g, N, N·mm, V, A,
 * W, mAh, Ohm, mH, MPa (N/mm²), s, Hz, °C.
 */
export const UNITS: Record<string, number> = {
  mm: 1,
  cm: 10,
  m: 1000,
  // orbit heights
  km: 1e6,
  in: 25.4,
  deg: 1,
  rad: 180 / Math.PI,
  "%": 0.01,
  g: 1,
  kg: 1000,
  rpm: 1,
  N: 1,
  Nm: 1000,
  // machines: torque, electrical, pressure, time, frequency
  kN: 1000,
  Ncm: 10,
  Nmm: 1,
  kgcm: 98.0665,
  V: 1,
  mV: 0.001,
  A: 1,
  mA: 0.001,
  W: 1,
  kW: 1000,
  Wh: 1,
  Ah: 1000,
  mAh: 1,
  Ohm: 1,
  kOhm: 1000,
  mOhm: 0.001,
  mH: 1,
  MPa: 1,
  kPa: 0.001,
  Pa: 0.000001,
  GPa: 1000,
  s: 1,
  ms: 0.001,
  min: 60,
  h: 3600,
  Hz: 1,
  kHz: 1000,
  degC: 1,
  // degrees Celsius, for the brief's service temperatures
  C: 1,
  // structural analysis: force in N, torque in N·mm, stress and pressure in MPa (N/mm²); time stays in seconds
  lbf: 4.448222,
  // weight of a kilogram, so 5kgf is 49 N (kg itself is a mass, in grams)
  kgf: 9.80665,
  bar: 0.1,
  psi: 0.00689476,
  hr: 3600,
  // wind and riding speeds, in mm/s
  kmh: 1e6 / 3600,
  mph: 447.04,
  // volume flow, in mm³/s: cubic feet a minute (fans), litres a minute and a second, cubic metres an hour
  cfm: 471947.443,
  lpm: 1e6 / 60,
  lps: 1e6,
  cmh: 1e9 / 3600,
};

/**
 * The operator that starts at `i`, the longer one where two fit ("->" before "-"), or undefined. The operators are
 * -> .. == != <= >= && || and the single characters + - * / ^ ( ) [ ] { } , : . = < > ! ? ;
 */
function opAt(src: string, i: number): string | undefined {
  const next = src.charCodeAt(i + 1);
  switch (src.charCodeAt(i)) {
    case 45:
      return next === 62 ? "->" : "-";
    case 46:
      return next === 46 ? ".." : ".";
    case 61:
      return next === 61 ? "==" : "=";
    case 33:
      return next === 61 ? "!=" : "!";
    case 60:
      return next === 61 ? "<=" : "<";
    case 62:
      return next === 61 ? ">=" : ">";
    case 38:
      return next === 38 ? "&&" : undefined;
    case 124:
      return next === 124 ? "||" : undefined;
    case 43:
      return "+";
    case 42:
      return "*";
    case 47:
      return "/";
    case 94:
      return "^";
    case 40:
      return "(";
    case 41:
      return ")";
    case 91:
      return "[";
    case 93:
      return "]";
    case 123:
      return "{";
    case 125:
      return "}";
    case 44:
      return ",";
    case 58:
      return ":";
    case 63:
      return "?";
    case 59:
      return ";";
  }
  return undefined;
}

export class LexError extends Error {
  constructor(
    message: string,
    public start: number,
    public end: number,
  ) {
    super(message);
  }
}

export function lex(src: string): Token[] {
  return lexFrom(src, 0, 1, 0);
}

/**
 * The tokens of `src` from offset `i`, where a token may start (not inside a token or a comment), on line `line`,
 * which starts at offset `lineStart`. With `until`: only as far as `more` tokens starting at or after it, then an
 * eof token where they stop (a statement read again on its own, and the tokens its reading may look ahead to: see
 * reread in parser.ts).
 */
export function lexFrom(src: string, i: number, line: number, lineStart: number, until = Infinity, more = 0): Token[] {
  const tokens: Token[] = [];
  const n = src.length;
  let past = 0;

  const push = (kind: TokenKind, value: string, start: number) => {
    tokens.push({ kind, value, start, end: i, line, col: start - lineStart + 1 });
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    // line comment
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // block comment
    if (c === "/" && src[i + 1] === "*") {
      const s = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      if (i >= n) throw new LexError("Unterminated block comment", s, n);
      i += 2;
      continue;
    }
    const start = i;
    if (start >= until && past++ === more) {
      tokens.push({ kind: "eof", value: "", start, end: start, line, col: start - lineStart + 1 });
      return tokens;
    }
    // number (with optional unit). A leading '.' digit is allowed ('.5')
    if (isDigit(src, i) || (c === "." && isDigit(src, i + 1) && src[i - 1] !== ".")) {
      while (isDigit(src, i)) i++;
      if (src[i] === "." && src[i + 1] !== "." && isDigit(src, i + 1)) {
        i++;
        while (isDigit(src, i)) i++;
      } else if (src[i] === "." && src[i + 1] !== "." && !isIdentStart(src, i + 1)) {
        i++;
      }
      if ((src[i] === "e" || src[i] === "E") && (isDigit(src, i + 1) || ((src[i + 1] === "-" || src[i + 1] === "+") && isDigit(src, i + 2)))) {
        i += 2;
        while (isDigit(src, i)) i++;
      }
      const raw = src.slice(start, i);
      let value = parseFloat(raw);
      let unit: string | undefined;
      // unit suffix
      if (src[i] === "%") {
        unit = "%";
        i++;
      } else {
        let j = i;
        while (isLetter(src, j)) j++;
        const u = src.slice(i, j);
        if (u && UNITS[u] !== undefined && !isIdentChar(src, j)) {
          unit = u;
          i = j;
        } else if (u) {
          let k = j;
          while (isIdentChar(src, k)) k++;
          throw new LexError(`Unknown unit "${src.slice(i, k)}" after ${raw}. Units are ${Object.keys(UNITS).join(", ")}; leave a space before a name.`, i, k);
        }
      }
      if (unit) value *= UNITS[unit];
      tokens.push({ kind: "num", value: src.slice(start, i), start, end: i, line, col: start - lineStart + 1, num: value, unit });
      continue;
    }
    // """...""": text over several lines, as written (a custom app panel's drawing code), indentation trimmed
    if (src.startsWith('"""', i)) {
      const end = src.indexOf('"""', i + 3);
      if (end < 0) throw new LexError('Unterminated text: a """ needs a closing """', start, n);
      const at = { line, col: start - lineStart + 1 };
      // the lines inside it count: whatever follows the block is on its own line, not the block's first
      for (let k = i + 3; k < end; k++)
        if (src.charCodeAt(k) === 10) {
          line++;
          lineStart = k + 1;
        }
      i = end + 3;
      tokens.push({ kind: "str", value: dedent(src.slice(start + 3, end)), start, end: i, ...at, ...(line > at.line ? { endLine: line } : {}) });
      continue;
    }
    if (c === '"') {
      i++;
      let out = "";
      while (i < n && src[i] !== '"') {
        if (src[i] === "\n") throw new LexError("Unterminated string", start, i);
        if (src[i] === "\\" && i + 1 < n) {
          const e = src[i + 1];
          out += e === "n" ? "\n" : e === "t" ? "\t" : e;
          i += 2;
          continue;
        }
        out += src[i++];
      }
      if (i >= n) throw new LexError("Unterminated string", start, n);
      i++;
      push("str", out, start);
      continue;
    }
    if (c === "#") {
      i++;
      while (isHex(src, i)) i++;
      const hex = src.slice(start + 1, i);
      if (hex.length !== 3 && hex.length !== 6) throw new LexError(`Invalid color "#${hex}" (use #RGB or #RRGGBB)`, start, i);
      push("color", "#" + hex.toLowerCase(), start);
      continue;
    }
    if (isIdentStart(src, i)) {
      while (isIdentChar(src, i)) i++;
      const word = src.slice(start, i);
      push(KEYWORDS.has(word) ? "kw" : "ident", word, start);
      continue;
    }
    const op = opAt(src, i);
    if (op) {
      i += op.length;
      push("op", op, start);
      continue;
    }
    throw new LexError(`Unexpected character "${c}"`, i, i + 1);
  }
  tokens.push({ kind: "eof", value: "", start: n, end: n, line, col: n - lineStart + 1 });
  return tokens;
}

// What the character at `i` is, by its code: a design is read again at every edit, and a pattern tried against each
// character was a fifth of that. Past the end of the text there is no character, and every answer is no.
function isDigit(src: string, i: number) {
  const c = src.charCodeAt(i);
  return c >= 48 && c <= 57;
}
function isLetter(src: string, i: number) {
  const c = src.charCodeAt(i) | 32;
  return c >= 97 && c <= 122;
}
function isIdentStart(src: string, i: number) {
  return isLetter(src, i) || src.charCodeAt(i) === 95;
}
function isIdentChar(src: string, i: number) {
  return isLetter(src, i) || isDigit(src, i) || src.charCodeAt(i) === 95;
}
function isHex(src: string, i: number) {
  const c = src.charCodeAt(i) | 32;
  return isDigit(src, i) || (c >= 97 && c <= 102);
}

/** 1-based line/column for an offset. */
export function lineCol(src: string, offset: number): { line: number; col: number } {
  let line = 1;
  let last = 0;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src[i] === "\n") {
      line++;
      last = i + 1;
    }
  }
  return { line, col: offset - last + 1 };
}

/** Text from a """ block: without its first and last blank lines and the indentation every line shares. */
function dedent(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length && lines[0].trim() === "") lines.shift();
  if (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  const indents = lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
}
