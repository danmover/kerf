// The known-good and known-bad designs in tests/corpus: each says whether an engineer would pass it, what the checks
// must find in it and what they must not. Read, run and scored here; tests/corpus/*.test.ts run them by kind, and
// scripts/corpus.mts prints the score (or compares two runs, such as this checkout and a released one).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckCategory, CheckItem, CheckStatus } from "../../src/core/checks";
import { fullCheck } from "./fullcheck";

export interface Matcher {
  /** as written, for messages */
  text: string;
  statuses: CheckStatus[] | "*";
  category: CheckCategory | "*";
  /** matched against the item's title, detail and fix */
  re?: RegExp;
  /** parts the item must be about, each of them (a part, its copies, its bodies or its split pieces) */
  parts: string[];
}

export interface CorpusCase {
  /** tests/corpus/<kind>/<name>.kerf */
  file: string;
  kind: string;
  name: string;
  /** what the design is, from its first comment line */
  about: string;
  truth: "good" | "bad";
  /** what an engineer would say about it */
  why: string;
  expect: Matcher[];
  never: Matcher[];
  /** the checks get this one wrong today, and why */
  known?: string;
  /** run the mount and wiring checks too */
  wiring: boolean;
  src: string;
}

export interface CaseResult {
  /** the design itself does not read or build: it says nothing about the checks */
  broken?: string;
  /** every expect: found and no never: hit */
  right: boolean;
  /** the expect: lines no item answered */
  missed: Matcher[];
  /** the never: lines some item answered, with those items */
  alarms: { m: Matcher; items: CheckItem[] }[];
  items: CheckItem[];
  ms: number;
}

const STATUSES = new Set(["pass", "fail", "warn", "pending", "info"]);
const CATEGORIES = new Set<string>(["brief", "requirement", "interference", "access", "motion", "gears", "process", "assembly", "build", "analysis", "simulation", "electrical", "engineering", "testing", "fit", "vibration", "knocks", "springs", "info"]);

export const CORPUS_DIR = fileURLToPath(new URL("../corpus", import.meta.url));

function matcher(text: string, where: string): Matcher {
  // <statuses> <category> [parts=a,b] [/regex/flags]
  const m = /^(\S+)\s+(\S+)((?:\s+parts=\S+)?)(?:\s+\/(.*)\/([a-z]*))?\s*$/.exec(text.trim());
  if (!m) throw new Error(`${where}: cannot read "${text}" (want: fail|warn interference [parts=a,b] [/regex/])`);
  const statuses = m[1] === "*" ? "*" : (m[1].split("|") as CheckStatus[]);
  if (statuses !== "*" && statuses.some((s) => !STATUSES.has(s))) throw new Error(`${where}: unknown status in "${m[1]}"`);
  if (m[2] !== "*" && !CATEGORIES.has(m[2])) throw new Error(`${where}: unknown category "${m[2]}"`);
  const parts = m[3] ? m[3].trim().slice("parts=".length).split(",") : [];
  return { text: text.trim(), statuses, category: m[2] as Matcher["category"], re: m[4] !== undefined ? new RegExp(m[4], m[5] || "i") : undefined, parts };
}

/** Reads one case: the header is the comment lines at the top of the file. */
export function readCase(file: string): CorpusCase {
  const src = readFileSync(file, "utf8");
  const rel = relative(CORPUS_DIR, file).replace(/\\/g, "/");
  const [kind, base] = rel.split("/");
  const c: CorpusCase = { file: rel, kind, name: base.replace(/\.kerf$/, ""), about: "", truth: "good", why: "", expect: [], never: [], wiring: false, src };
  let truth: string | undefined;
  for (const line of src.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (!t.startsWith("//")) break;
    const body = t.slice(2).trim();
    const kv = /^(truth|why|expect|never|known|wiring):\s*(.*)$/.exec(body);
    if (!kv) {
      if (!c.about) c.about = body;
      continue;
    }
    const [, key, value] = kv;
    if (key === "truth") truth = value;
    else if (key === "why") c.why = c.why ? `${c.why} ${value}` : value;
    else if (key === "expect") c.expect.push(matcher(value, rel));
    else if (key === "never") c.never.push(matcher(value, rel));
    else if (key === "known") c.known = value;
    else if (key === "wiring") c.wiring = value === "true";
  }
  if (truth !== "good" && truth !== "bad") throw new Error(`${rel}: say "// truth: good" or "// truth: bad"`);
  c.truth = truth;
  if (!c.why) throw new Error(`${rel}: say why with "// why: ..."`);
  if (!c.expect.length && !c.never.length) throw new Error(`${rel}: give at least one expect: or never: line`);
  if (truth === "bad" && !c.expect.length) throw new Error(`${rel}: a bad design needs an expect: line, the finding it must get`);
  return c;
}

/** Every case, by kind and name. */
export function loadCorpus(kind?: string): CorpusCase[] {
  const kinds = readdirSync(CORPUS_DIR).filter((k) => statSync(join(CORPUS_DIR, k)).isDirectory() && (!kind || k === kind));
  return kinds.sort().flatMap((k) =>
    readdirSync(join(CORPUS_DIR, k))
      .filter((f) => f.endsWith(".kerf"))
      .sort()
      .map((f) => readCase(join(CORPUS_DIR, k, f))),
  );
}

export function answers(m: Matcher, i: CheckItem): boolean {
  if (m.statuses !== "*" && !m.statuses.includes(i.status)) return false;
  if (m.category !== "*" && i.category !== m.category) return false;
  // a part, its copies (screws#2), its bodies (ctrl.parts) and its split pieces (base_1)
  if (m.parts.length && !m.parts.every((p) => i.parts?.some((q) => q === p || q.startsWith(`${p}#`) || q.startsWith(`${p}.`) || q.startsWith(`${p}_`)))) return false;
  return !m.re || m.re.test(`${i.title}\n${i.detail}\n${i.fix ?? ""}`);
}

/** Runs a case's design through every check the app runs and scores it. */
export async function runCase(c: CorpusCase): Promise<CaseResult> {
  const t0 = Date.now();
  const r = await fullCheck(c.src, { wiring: c.wiring });
  const errors = r.model.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
  const built = [...r.buildErrors.values()];
  const items = r.report.items;
  const ms = Date.now() - t0;
  if (errors.length || built.length) return { broken: [...errors, ...built].join("; "), right: false, missed: [], alarms: [], items, ms };
  const missed = c.expect.filter((m) => !items.some((i) => answers(m, i)));
  const alarms = c.never.map((m) => ({ m, items: items.filter((i) => answers(m, i)) })).filter((a) => a.items.length);
  return { right: !missed.length && !alarms.length, missed, alarms, items, ms };
}

/** What went wrong with a case, one line each. */
export function explain(c: CorpusCase, r: CaseResult): string[] {
  if (r.broken) return [`${c.file}: the design does not build: ${r.broken}`];
  return [
    ...r.missed.map((m) => `${c.file}: no finding for "expect: ${m.text}"`),
    ...r.alarms.flatMap((a) => a.items.map((i) => `${c.file}: "never: ${a.m.text}" but ${i.status} [${i.category}] ${i.title}: ${i.detail.slice(0, 160)}`)),
  ];
}
