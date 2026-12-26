// The Test room's list: a few plain questions, each answered from the checks Kerf ran. A check that has not run is
// "not tested", which shows as plainly as a failure: nothing here says yes by default.
//
// The engine is to hand over rows of this shape itself; until it does, they are put together from the check report by
// what each check is about.

import type { CheckCategory, CheckItem, CheckReport } from "../core/checks";

export interface TestRow {
  id: string;
  question: string;
  answer: "yes" | "no" | "not-tested";
  /** how sure: worked out, or a rough estimate */
  sure: "calculated" | "estimated" | null;
  why: string;
  parts: string[];
  /** what to look at, worst first */
  findings: CheckItem[];
  /** how many checks answered it */
  tested: number;
  running: boolean;
}

const ASKS: { id: string; question: string; none: string; cats: CheckCategory[] }[] = [
  { id: "together", question: "Does it stay together?", none: "Nothing has checked its joints yet", cats: ["interference", "fit", "vibration", "springs", "gears", "build"] },
  { id: "assemble", question: "Can you make it and put it together?", none: "Nothing has checked how it is made yet", cats: ["access", "assembly", "process"] },
  { id: "load", question: "Does it carry its load?", none: "Nothing has loaded it yet", cats: ["analysis", "simulation", "engineering", "knocks", "electrical"] },
  { id: "asked", question: "Does it do what you asked?", none: "You have not said what it has to do yet", cats: ["brief", "requirement", "motion"] },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function testRows(report: CheckReport | null, running = false): TestRow[] {
  return ASKS.map((a) => {
    const items = (report?.items ?? []).filter((i) => a.cats.includes(i.category));
    const fails = items.filter((i) => i.status === "fail");
    const warns = items.filter((i) => i.status === "warn");
    const pass = items.filter((i) => i.status === "pass");
    const pending = items.some((i) => i.status === "pending");
    const findings = [...fails, ...warns];
    const answer = fails.length ? "no" : pass.length ? "yes" : "not-tested";
    const worst = fails[0] ?? warns[0];
    const why =
      answer === "no"
        ? fails.length === 1
          ? worst.title
          : `${plural(fails.length, "thing")} to fix`
        : answer === "not-tested"
          ? warns.length
            ? worst.title
            : a.none
          : warns.length
            ? `Yes, with ${plural(warns.length, "thing")} to look at`
            : `${plural(pass.length, "check")} passed`;
    const by = pass.length ? pass : findings;
    const calculated = by.some((i) => i.basis === "simulation" || i.basis === "calculation" || i.basis === "geometry" || i.basis === "electrical rules");
    return { id: a.id, question: a.question, answer, sure: answer === "not-tested" ? null : calculated ? "calculated" : "estimated", why, parts: [...new Set(findings.flatMap((i) => i.parts ?? []))], findings, tested: pass.length + findings.length, running: running || pending };
  });
}

/** What the pill at the top says about the whole design. */
export function verdict(rows: readonly TestRow[]): { tone: "ok" | "warn" | "fail"; text: string; count: number } {
  const fails = rows.reduce((n, r) => n + r.findings.filter((i) => i.status === "fail").length, 0);
  if (fails) return { tone: "fail", text: `${fails} to fix`, count: fails };
  const warns = rows.reduce((n, r) => n + r.findings.length, 0);
  if (warns) return { tone: "warn", text: `${warns} to look at`, count: warns };
  const open = rows.filter((r) => r.answer === "not-tested").length;
  if (open === rows.length) return { tone: "warn", text: "Not tested", count: 0 };
  if (open) return { tone: "warn", text: `${open} not tested`, count: open };
  return { tone: "ok", text: "All good", count: 0 };
}
