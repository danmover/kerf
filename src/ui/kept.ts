// What a panel works out from a design, kept with the design it was worked out for rather than with the mounted
// panel: the dock mounts a panel afresh each time it opens, and going back to a panel on the same design then works
// none of it out again. Work done ahead while the page is idle (MachinePrep, PanelPrep) goes through here too, so
// whichever comes first, the panel or the work ahead, the other finds it done.

const kept = new WeakMap<object, Map<string, { deps: unknown[]; v: unknown }>>();

/** Like useMemo, kept with `key` (a design, its machine, its report...): the same `deps`, the same answer. */
export function keep<T>(name: string, key: object, deps: unknown[], work: () => T): T {
  let byName = kept.get(key);
  if (!byName) kept.set(key, (byName = new Map()));
  const hit = byName.get(name);
  if (hit && hit.deps.length === deps.length && hit.deps.every((d, i) => Object.is(d, deps[i]))) return hit.v as T;
  const v = work();
  byName.set(name, { deps, v });
  return v;
}
