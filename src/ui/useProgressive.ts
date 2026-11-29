// Long lists that open as fast as short ones: the rows a panel shows first are drawn with the render that opens it,
// and the rest follow a batch at a time when the page is idle.

import { startTransition, useEffect, useState } from "react";

/** Runs once the page is idle (soon in any case); gives back a way to call it off. */
export function whenIdle(fn: () => void, timeout = 120): () => void {
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(fn, { timeout });
    return () => w.cancelIdleCallback?.(id);
  }
  const t = setTimeout(fn, 16);
  return () => clearTimeout(t);
}

/** How many of `total` rows to draw: `first` straight away (it may grow, as when what is in sight is known only
 * after the first render), then `more` at a time when the page is idle, until all are (each batch as a transition,
 * so a click or a key in between goes first). */
export function useProgressive(total: number, first = 24, more = 40): number {
  const [limit, setLimit] = useState(first);
  const shown = Math.max(limit, first);
  useEffect(() => {
    if (shown >= total) return;
    return whenIdle(() => startTransition(() => setLimit((n) => Math.max(n, first) + more)));
  }, [shown, total, first, more]);
  return shown;
}

/**
 * While a table is drawn a batch at a time: the rows not drawn yet that hold each column's longest text. Drawn as
 * well, collapsed (`tr.sizer`: visibility: collapse sizes the columns but takes no height and cannot be seen or
 * clicked), they make the columns as wide from the first frame as they will be once every row is in, so nothing
 * shifts as the rest arrive. `cols` gives a row's text per column.
 */
export function sizerRows<T>(rows: readonly T[], limit: number, cols: (r: T) => readonly (string | number | null | undefined)[]): T[] {
  if (limit >= rows.length) return [];
  const best: { len: number; i: number }[] = [];
  rows.forEach((r, i) =>
    cols(r).forEach((c, k) => {
      const len = c == null ? 0 : String(c).length;
      if (!best[k] || len > best[k].len) best[k] = { len, i };
    }),
  );
  const out = new Set<number>();
  for (const b of best) if (b && b.i >= limit) out.add(b.i);
  return [...out].sort((a, b) => a - b).map((i) => rows[i]);
}
