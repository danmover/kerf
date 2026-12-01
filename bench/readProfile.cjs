// Reads a CPU profile measure.cjs kept (CPUPROFILE=<phases>), for a build made with `--minify false` so the functions
// keep their names:
//
//   node bench/readProfile.cjs top <file.cpuprofile> [rows]
//     the functions the time went on, by their own time and with what they called
//   node bench/readProfile.cjs tree <file.cpuprofile> <function> [depth] [min ms]
//     the calls under a function (every call of it merged), as a tree, with the time under each
//   node bench/readProfile.cjs calls <file.cpuprofile> <function> [rows] <name>...
//     each call of a function (its samples in a row), longest first, its time split by the named functions under it
//   node bench/readProfile.cjs after <file.cpuprofile> <function> <ms> [depth] [min ms]
//     what ran from the first sample under a function for the next <ms> milliseconds (a drag's release, then its
//     microtasks, the frame after it, the collector), in the order it ran, then as a tree
'use strict';
const fs = require('fs');

const [mode, file, ...rest] = process.argv.slice(2);
if (!mode || !file) {
  console.log('node bench/readProfile.cjs top|tree|calls|after <file.cpuprofile> ...');
  process.exit(1);
}
const prof = JSON.parse(fs.readFileSync(file, 'utf8'));
const byId = new Map(prof.nodes.map((n) => [n.id, n]));
const parent = new Map();
for (const n of prof.nodes) for (const c of n.children || []) parent.set(c, n.id);
const ms = (us) => (us / 1000).toFixed(1);
const where = (n) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`;
const stackOf = (id) => {
  const s = [];
  for (let x = id; x !== undefined; x = parent.get(x)) s.push(byId.get(x));
  return s.reverse();
};
// each sample's time is the gap to the next one
const samples = prof.samples.map((id, i) => ({ id, us: prof.timeDeltas[i + 1] ?? 0 }));

if (mode === 'top') {
  const rows = +(rest[0] || 40);
  const self = new Map();
  const total = new Map();
  let all = 0;
  for (const { id, us } of samples) {
    all += us;
    const stack = stackOf(id);
    const k = where(stack[stack.length - 1]);
    self.set(k, (self.get(k) || 0) + us);
    for (const key of new Set(stack.map(where))) total.set(key, (total.get(key) || 0) + us);
  }
  const show = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, rows).map(([k, us]) => `${ms(us).padStart(9)} ms ${((100 * us) / all).toFixed(1).padStart(5)}%  ${k}`).join('\n');
  console.log(`${ms(all)} ms in all\n-- by own time --\n${show(self)}\n-- with what they called --\n${show(total)}`);
} else if (mode === 'tree') {
  const [fname, depth = 6, min = 1] = rest;
  const root = { k: fname, us: 0, kids: new Map() };
  for (const { id, us } of samples) {
    const stack = stackOf(id);
    const at = stack.findIndex((n) => n.callFrame.functionName === fname);
    if (at < 0) continue;
    root.us += us;
    let t = root;
    for (const n of stack.slice(at + 1, at + 1 + +depth)) {
      const k = where(n);
      if (!t.kids.has(k)) t.kids.set(k, { k, us: 0, kids: new Map() });
      t = t.kids.get(k);
      t.us += us;
    }
  }
  const show = (t, ind) => {
    console.log(`${' '.repeat(ind)}${ms(t.us)} ms ${t.k}`);
    for (const c of [...t.kids.values()].sort((a, b) => b.us - a.us)) if (c.us / 1000 >= +min) show(c, ind + 2);
  };
  show(root, 0);
} else if (mode === 'calls') {
  const [fname, rows = 20, ...names] = rest;
  const want = new Set(names);
  const calls = [];
  let cur = null;
  for (const { id, us } of samples) {
    const names_ = stackOf(id).map((n) => n.callFrame.functionName);
    const at = names_.indexOf(fname);
    if (at < 0) {
      if (cur) calls.push(cur);
      cur = null;
      continue;
    }
    cur ??= { us: 0, by: {} };
    cur.us += us;
    let k = '(the rest)';
    for (let j = names_.length - 1; j > at; j--) if (want.has(names_[j])) k = names_[j];
    cur.by[k] = (cur.by[k] || 0) + us;
  }
  if (cur) calls.push(cur);
  calls.sort((a, b) => b.us - a.us);
  console.log(`${calls.length} calls of ${fname}; the ${Math.min(+rows, calls.length)} longest:`);
  for (const c of calls.slice(0, +rows)) console.log(`${ms(c.us).padStart(8)} ms  ` + Object.entries(c.by).sort((a, b) => b[1] - a[1]).map(([k, us]) => `${k} ${ms(us)}`).join(', '));
} else if (mode === 'after') {
  const [fname, span, depth = 8, min = 1] = rest;
  let t = 0;
  const timed = samples.map((x) => ({ ...x, at: (t += x.us) - x.us }));
  const first = timed.find((x) => stackOf(x.id).some((n) => n.callFrame.functionName === fname));
  if (!first) {
    console.log(`no sample under ${fname}`);
    process.exit(0);
  }
  const inside = timed.filter((x) => x.at >= first.at && x.at < first.at + +span * 1000);
  // in the order it ran: samples in a row under the same calls (the last three of the first eight named ones under
  // the top) as one stretch
  const label = (id) => {
    const named = stackOf(id).slice(1).filter((n) => n.callFrame.functionName).slice(0, 8);
    return named.length ? named.slice(-3).map((n) => n.callFrame.functionName).join(' > ') : '(anon)';
  };
  const runs = [];
  for (const x of inside) {
    const k = label(x.id);
    const last = runs[runs.length - 1];
    if (last && last.k === k) last.us += x.us;
    else runs.push({ k, at: x.at - first.at, us: x.us });
  }
  console.log(`${ms(inside.reduce((a, x) => a + x.us, 0))} ms from the first sample under ${fname}, in order (stretches of ${min} ms or more):`);
  for (const r of runs) if (r.us / 1000 >= +min) console.log(`  at ${ms(r.at).padStart(7)} ms  ${ms(r.us).padStart(6)} ms  ${r.k}`);
  const root = { k: '(all)', us: 0, kids: new Map() };
  for (const { id, us } of inside) {
    root.us += us;
    let node = root;
    for (const n of stackOf(id).slice(1, 1 + +depth)) {
      const k = where(n);
      if (!node.kids.has(k)) node.kids.set(k, { k, us: 0, kids: new Map() });
      node = node.kids.get(k);
      node.us += us;
    }
  }
  console.log('as a tree:');
  const show = (node, ind) => {
    console.log(`${' '.repeat(ind)}${ms(node.us)} ms ${node.k}`);
    for (const c of [...node.kids.values()].sort((a, b) => b.us - a.us)) if (c.us / 1000 >= +min) show(c, ind + 2);
  };
  show(root, 2);
} else {
  console.log(`no mode ${mode}: top, tree, calls or after`);
  process.exit(1);
}
