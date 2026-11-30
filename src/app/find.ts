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
  /** what a short title edges ahead by */
  short: number;
}
const prepared = new WeakMap<Findable, Prepared>();
function prep(item: Findable): Prepared {
  let p = prepared.get(item);
  if (!p) {
    const title = norm(item.title);
    const tw = title.split(" ");
    p = { title, tw, kw: words(item.keywords ?? ""), dw: words(item.detail ?? ""), gw: words(item.group ?? ""), names: item.names?.length ? new Set(item.names.map(canonName)) : null, short: 1 / (4 + tw.length) };
    prepared.set(item, p);
  }
  return p;
}
/** a list's items' words, in its order: one look-up for the list rather than one for each item, at every keystroke */
const preparedLists = new WeakMap<readonly Findable[], Prepared[]>();
function prepList(items: readonly Findable[]): Prepared[] {
  let list = preparedLists.get(items);
  if (!list || list.length !== items.length) {
    list = items.map(prep);
    preparedLists.set(items, list);
  }
  return list;
}

/** Works out the items' words ahead of the first keystroke (the palette does it while it waits). */
export function prepareFindables(items: readonly Findable[]): void {
  prepList(items);
}

/** What was typed, worked out once for every item it is matched against. */
interface Typed {
  /** its words, each with its other spelling */
  q: string[][];
  /** the words as typed, together: a title they start edges ahead */
  whole: string;
  /** the same in one spelling, for an item's whole names */
  name: string;
}
function typed(query: string): Typed {
  const q = words(query).map(spellings);
  return { q, whole: q.map((f) => f[0]).join(" "), name: q.map((f) => canon(f[0])).join(" ") };
}

/** whether a word in the list starts with `w` (a loop, not some(): this runs for every word of every item at every keystroke) */
function startsAny(list: readonly string[], w: string): boolean {
  for (let i = 0; i < list.length; i++) if (list[i].startsWith(w)) return true;
  return false;
}

function scoreTyped(t: Typed, item: Findable, p: Prepared): number {
  const q = t.q;
  if (!q.length) return 1;
  const { title, tw, kw, dw, gw, names } = p;
  let total = 0;
  for (let j = 0; j < q.length; j++) {
    const forms = q[j];
    let best = 0;
    for (let k = 0; k < forms.length; k++) {
      const w = forms[k];
      if (tw[0]?.startsWith(w)) best = Math.max(best, 4);
      else if (startsAny(tw, w)) best = Math.max(best, 3);
      else if (w.length >= 3 && title.includes(w)) best = Math.max(best, 2);
      else if (startsAny(kw, w)) best = Math.max(best, w.length >= 3 || kw.includes(w) ? 1.6 : 0);
      else if (w.length >= 3 && startsAny(dw, w)) best = Math.max(best, 0.8);
      else if (startsAny(gw, w)) best = Math.max(best, 0.5);
    }
    if (!best) {
      total = 0;
      break;
    }
    total += best;
  }
  // one of its own names typed in full counts as its title, and a little more: "stepper" puts the stepper motors before the stepper drivers
  if (names?.has(t.name)) total = Math.max(total, 3 * q.length) + 0.4;
  if (!total) return 0;
  // the whole query starting the title, and short titles, edge ahead
  if (title.startsWith(t.whole)) total += 3;
  return total + (item.boost ?? 0) + p.short;
}

/**
 * How well a query matches an item: 0 when some word typed matches nothing,
 * higher for better matches. A word starting the title counts most, then a
 * word starting any title word, a word inside the title, a word starting one
 * of its other words, and last a word in the detail line. One of the item's
 * whole names typed in full counts as much as its title.
 */
export function score(query: string, item: Findable): number {
  return scoreTyped(typed(query), item, prep(item));
}

/** The items matching a query, best first; items keep their order when they score the same. */
export function rank<T extends Findable>(query: string, items: readonly T[], limit = 60): T[] {
  const t = typed(query);
  if (!t.q.length) return items.slice();
  const list = prepList(items);
  const hits: { it: T; i: number; s: number }[] = [];
  for (let i = 0; i < items.length; i++) {
    const s = scoreTyped(t, items[i], list[i]);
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
