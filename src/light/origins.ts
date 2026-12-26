// Where a size came from: the person set it, Claude chose it, or the design started with it. Read from the design's
// saved versions, newest first: the version that wrote the value the size has now is the one that set it.

import type { VersionRecord } from "../persist/db";

export type Origin = "you" | "claude" | "start";

const LINE = /^[ \t]*param[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*(.+?)[ \t]*$/gm;

/** each param's value as written, without its range, description or comment */
export function writtenSizes(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(LINE)) {
    const v = m[2].replace(/\s*\/\/.*$/, "").replace(/\s+(?:in\s*\[|range\b|min\b|max\b|locked\b|").*$/, "");
    out.set(m[1], v.trim());
  }
  return out;
}

export function sizeOrigins(source: string, versions: readonly Pick<VersionRecord, "author" | "source" | "ts">[], depth = 60): Map<string, Origin> {
  const now = writtenSizes(source);
  const out = new Map<string, Origin>();
  const list = [...versions].sort((a, b) => b.ts - a.ts).slice(0, depth);
  let newer = list[0];
  // a value the open design has and no version does yet is being set by the person as we look
  const open = new Map(now);
  if (!newer) return new Map([...now.keys()].map((k) => [k, "start" as const]));
  const first = writtenSizes(newer.source);
  // a value back at what the design began with (undone, or put back by hand) is that one again, not a new choice
  const oldest = versions.reduce((a, b) => (b.ts < a.ts ? b : a));
  const began = writtenSizes(oldest.source);
  for (const [k, v] of open)
    if (began.get(k) === v) {
      out.set(k, oldest.author === "claude" ? "claude" : "start");
      open.delete(k);
    }
  for (const [k, v] of open)
    if (first.get(k) !== v) {
      out.set(k, "you");
      open.delete(k);
    }
  for (const v of list.slice(1)) {
    if (!open.size) break;
    const then = writtenSizes(v.source);
    for (const [k, val] of open)
      if (then.get(k) !== val) {
        out.set(k, newer.author === "you" ? "you" : newer.author === "claude" ? "claude" : "start");
        open.delete(k);
      }
    newer = v;
  }
  for (const k of open.keys()) out.set(k, newer.author === "claude" ? "claude" : "start");
  return out;
}
