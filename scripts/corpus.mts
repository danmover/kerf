// Scores the checks on the known-good and known-bad designs in tests/corpus.
//
//   npx tsx scripts/corpus.mts                  every case, a table by kind and a line for each case they get wrong
//   npx tsx scripts/corpus.mts overlap fits     only those kinds
//   npx tsx scripts/corpus.mts --json out.json  also write each case's result, to compare runs
//   npx tsx scripts/corpus.mts --compare a.json b.json   what changed between two runs (say, a release and now)
//   VERBOSE=1 ...                               every finding of every case
//
// To score a released version, check it out elsewhere, copy tests/corpus, tests/helpers/corpus.ts and this file into
// it and run it there with --json.

import { readFileSync, writeFileSync } from "node:fs";
import { explain, loadCorpus, runCase, type CaseResult, type CorpusCase } from "../tests/helpers/corpus";

interface Row {
  file: string;
  kind: string;
  truth: "good" | "bad";
  right: boolean;
  broken?: string;
  known?: string;
  why: string[];
  ms: number;
}

function table(rows: Row[]) {
  const kinds = [...new Set(rows.map((r) => r.kind))];
  const line = (k: string, rs: Row[]) => {
    const good = rs.filter((r) => r.truth === "good" && !r.broken);
    const bad = rs.filter((r) => r.truth === "bad" && !r.broken);
    const g = good.filter((r) => r.right).length;
    const b = bad.filter((r) => r.right).length;
    const broken = rs.filter((r) => r.broken).length;
    return `${k.padEnd(12)} ${`${g}/${good.length}`.padStart(7)} ${`${b}/${bad.length}`.padStart(7)} ${`${g + b}/${good.length + bad.length}`.padStart(7)}${broken ? `   (${broken} do not build)` : ""}`;
  };
  console.log(`${"kind".padEnd(12)} ${"passed".padStart(7)} ${"caught".padStart(7)} ${"right".padStart(7)}`);
  console.log(`${"".padEnd(12)} ${"(good)".padStart(7)} ${"(bad)".padStart(7)}`);
  for (const k of kinds) console.log(line(k, rows.filter((r) => r.kind === k)));
  console.log(line("all", rows));
}

function compare(a: Row[], b: Row[], an: string, bn: string) {
  const byFile = new Map(a.map((r) => [r.file, r]));
  const fixed: string[] = [];
  const broke: string[] = [];
  for (const r of b) {
    const o = byFile.get(r.file);
    if (!o || o.broken || r.broken) continue;
    if (!o.right && r.right) fixed.push(r.file);
    if (o.right && !r.right) broke.push(r.file);
  }
  console.log(`\n${an}:`);
  table(a);
  console.log(`\n${bn}:`);
  table(b);
  console.log(`\nRight in ${bn}, wrong in ${an} (${fixed.length}):\n${fixed.map((f) => `  ${f}`).join("\n")}`);
  console.log(`Wrong in ${bn}, right in ${an} (${broke.length}):\n${broke.map((f) => `  ${f}`).join("\n")}`);
}

const args = process.argv.slice(2);
if (args[0] === "--compare") {
  const [a, b] = args.slice(1);
  compare(JSON.parse(readFileSync(a, "utf8")), JSON.parse(readFileSync(b, "utf8")), a, b);
  process.exit(0);
}
const json = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const kinds = args.filter((x, i) => !x.startsWith("--") && args[i - 1] !== "--json");
const cases: CorpusCase[] = kinds.length ? kinds.flatMap((k) => loadCorpus(k)) : loadCorpus();
const rows: Row[] = [];
for (const c of cases) {
  let r: CaseResult;
  try {
    r = await runCase(c);
  } catch (e) {
    r = { broken: e instanceof Error ? e.message : String(e), right: false, missed: [], alarms: [], items: [], ms: 0 };
  }
  rows.push({ file: c.file, kind: c.kind, truth: c.truth, right: r.right, broken: r.broken, known: c.known, why: r.right ? [] : explain(c, r), ms: r.ms });
  const mark = r.broken ? "BROKEN" : r.right ? "right " : "WRONG ";
  console.log(`${mark} ${c.truth.padEnd(4)} ${c.file} (${(r.ms / 1000).toFixed(1)} s)${c.known ? `  [known: ${c.known}]` : ""}`);
  if (!r.right) for (const w of explain(c, r)) console.log(`         ${w}`);
  if (process.env.VERBOSE) for (const i of r.items) if (i.status !== "info") console.log(`         · ${i.status} [${i.category}] ${i.title}: ${i.detail.slice(0, 200)}`);
}
console.log("");
table(rows);
if (json) writeFileSync(json, JSON.stringify(rows, null, 1));
process.exit(0);
