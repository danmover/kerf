// Ranking for the find palette (ui/FindPalette): every view, panel, tool,
// analysis, export, template and setting is an item, and what the user types
// is matched against its title, the other words people use for it ("wind
// tunnel" for airflow, "mold" for mould, "FEA" for strength) and its detail
// line. Plain words, no fuzzy magic: each word typed has to start a word the
// item is known by, or appear inside its title.

export interface Findable {
  title: string;
  /** other words for it, space separated */
  keywords?: string;
  /** whole names for what it is ("stepper motor" for a NEMA 17): typed in full, one counts as much as its title */
  names?: readonly string[];
  /** added to its score when it matches: the design's own parts and your other designs go ahead of catalogue parts that match as well */
  boost?: number;
  detail?: string;
  group?: string;
}

/** lower case, accents gone, punctuation as spaces */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9.+#]+/g, " ")
    .trim();
}

const words = (s: string) => norm(s).split(" ").filter(Boolean);

/** British and American spellings either way round, so "mold" finds mould and "colour" finds color */
const SPELLINGS: [string, string][] = [
  ["mould", "mold"],
  ["colour", "color"],
  ["aluminium", "aluminum"],
  ["centre", "center"],
  ["metre", "meter"],
  ["analyse", "analyze"],
  ["optimise", "optimize"],
  ["visualise", "visualize"],
  ["tyre", "tire"],
];
function spellings(w: string): string[] {
  const out = [w];
  for (const [uk, us] of SPELLINGS) {
    if (w.startsWith(uk)) out.push(us + w.slice(uk.length));
    else if (w.startsWith(us)) out.push(uk + w.slice(us.length));
  }
  return out;
}
/** One spelling for comparing whole names: "aluminum extrusion" is "aluminium extrusion". */
function canon(w: string): string {
  for (const [uk, us] of SPELLINGS) if (w.startsWith(us)) return uk + w.slice(us.length);
  return w;
}
const canonName = (s: string) => words(s).map(canon).join(" ");

/** An item's words, worked out once: the palette scores every item on every keystroke. */
interface Prepared {
  title: string;
  tw: string[];
  kw: string[];
  dw: string[];
  gw: string[];
  names: Set<string> | null;
}
const prepared = new WeakMap<Findable, Prepared>();
function prep(item: Findable): Prepared {
  let p = prepared.get(item);
  if (!p) {
    const title = norm(item.title);
    p = { title, tw: title.split(" "), kw: words(item.keywords ?? ""), dw: words(item.detail ?? ""), gw: words(item.group ?? ""), names: item.names?.length ? new Set(item.names.map(canonName)) : null };
    prepared.set(item, p);
  }
  return p;
}

/** Works out the items' words ahead of the first keystroke (the palette does it while it waits). */
export function prepareFindables(items: readonly Findable[]): void {
  for (const it of items) prep(it);
}

/** What was typed: its words, each with its other spelling. */
const typed = (query: string) => words(query).map(spellings);

function scoreTyped(q: string[][], item: Findable): number {
  if (!q.length) return 1;
  const { title, tw, kw, dw, gw, names } = prep(item);
  const whole = q.map((f) => f[0]).join(" ");
  let total = 0;
  for (const forms of q) {
    let best = 0;
    for (const w of forms) {
      if (tw[0]?.startsWith(w)) best = Math.max(best, 4);
      else if (tw.some((t) => t.startsWith(w))) best = Math.max(best, 3);
      else if (w.length >= 3 && title.includes(w)) best = Math.max(best, 2);
      else if (kw.some((k) => k.startsWith(w))) best = Math.max(best, w.length >= 3 || kw.includes(w) ? 1.6 : 0);
      else if (w.length >= 3 && dw.some((d) => d.startsWith(w))) best = Math.max(best, 0.8);
      else if (gw.some((g) => g.startsWith(w))) best = Math.max(best, 0.5);
    }
    if (!best) {
      total = 0;
      break;
    }
    total += best;
  }
  // one of its own names typed in full counts as its title, and a little more: "stepper" puts the stepper motors before the stepper drivers
  if (names?.has(q.map((f) => canon(f[0])).join(" "))) total = Math.max(total, 3 * q.length) + 0.4;
  if (!total) return 0;
  // the whole query starting the title, and short titles, edge ahead
  if (title.startsWith(whole)) total += 3;
  return total + (item.boost ?? 0) + 1 / (4 + tw.length);
}

/**
 * How well a query matches an item: 0 when some word typed matches nothing,
 * higher for better matches. A word starting the title counts most, then a
 * word starting any title word, a word inside the title, a word starting one
 * of its other words, and last a word in the detail line. One of the item's
 * whole names typed in full counts as much as its title.
 */
export function score(query: string, item: Findable): number {
  return scoreTyped(typed(query), item);
}

/** The items matching a query, best first; items keep their order when they score the same. */
export function rank<T extends Findable>(query: string, items: readonly T[], limit = 60): T[] {
  const q = typed(query);
  if (!q.length) return items.slice();
  const hits: { it: T; i: number; s: number }[] = [];
  for (let i = 0; i < items.length; i++) {
    const s = scoreTyped(q, items[i]);
    if (s > 0) hits.push({ it: items[i], i, s });
  }
  return hits
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.it);
}

/**
 * Whether what was typed reads like something to say to Claude rather than
 * the name of a feature: a sentence (three or more words, or a question), or
 * nothing that matches well.
 */
export function readsLikeAsk(query: string, best: Findable | undefined): boolean {
  const q = words(query);
  if (!q.length) return false;
  if (q.length >= 3 || /\?\s*$/.test(query)) return true;
  return !best || score(query, best) < 3;
}
