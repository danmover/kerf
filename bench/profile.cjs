// A CPU profile of the page (Chrome's Profiler, through CDP) put as text, for the benches (measure.cjs, ui.cjs).

/**
 * A CPU profile as text: the time by function over all of it, and its longest stretches without a break, each with
 * the functions it spent longest in (everything under them counted) and the ones the time was spent in themselves.
 */
function busiest(p, minMs = +(process.env.STRETCH || 150), keep = 14, top = 18) {
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const name = (i) => { const c = nodes.get(i).callFrame; const u = c.url.split('/').pop().split('?')[0]; return (c.functionName || '(anon)') + (u ? ` ${u}:${c.lineNumber + 1}:${c.columnNumber + 1}` : ''); };
  const stacks = new Map();
  const stack = (i) => { let s = stacks.get(i); if (!s) { s = []; for (let j = i; j !== undefined; j = parent.get(j)) s.push(name(j)); stacks.set(i, s); } return s; };
  let t = 0;
  let cur = null;
  const runs = [];
  p.samples.forEach((s, k) => {
    const d = p.timeDeltas[k];
    t += d;
    if (nodes.get(s).callFrame.functionName === '(idle)') { if (cur) runs.push(cur); cur = null; return; }
    cur ??= { a: t - d, b: t, ss: [] };
    cur.b = t;
    cur.ss.push([s, d]);
  });
  if (cur) runs.push(cur);
  const account = (ss, n) => {
    const incl = new Map();
    const self = new Map();
    for (const [s, d] of ss) { const st = stack(s); self.set(st[0], (self.get(st[0]) || 0) + d); for (const f of new Set(st)) incl.set(f, (incl.get(f) || 0) + d); }
    const ms = (us) => String(Math.round(us / 1000)).padStart(7);
    const by = (m) => [...m].filter(([f]) => f !== '(root)').sort((x, y) => y[1] - x[1]);
    return by(incl).slice(0, n).map(([f, us]) => `   ${ms(us)} ms  ${f}`).join('\n') + '\n   in itself: ' + by(self).slice(0, 8).map(([f, us]) => `${f.split(' ')[0]} ${Math.round(us / 1000)}`).join(', ');
  };
  const busy = runs.reduce((a, r) => a + r.b - r.a, 0);
  const long = runs.filter((r) => r.b - r.a >= minMs * 1000).sort((x, y) => y.b - y.a - (x.b - x.a)).slice(0, keep).sort((x, y) => x.a - y.a);
  return ` ${(t / 1e6).toFixed(1)} s, busy ${(busy / 1e6).toFixed(1)} s of it. All of it by function:\n${account(runs.flatMap((r) => r.ss), 40)}\n the ${long.length} longest stretches of ${minMs} ms or more:\n` +
    long.map((r) => ` == at ${(r.a / 1e6).toFixed(2)} s, ${Math.round((r.b - r.a) / 1000)} ms\n${account(r.ss, top)}`).join('\n');
}

module.exports = { busiest };
