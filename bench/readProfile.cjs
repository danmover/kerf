// Reads a CPU profile measure.cjs kept (CPUPROFILE=<phases>), for a build made with `--minify false` so the functions
// keep their names:
//
//   node bench/readProfile.cjs top <file.cpuprofile> [rows]
//     the functions the time went on, by their own time and with what they called
//   node bench/readProfile.cjs tree <file.cpuprofile> <function> [depth] [min ms]
//     the calls under a function (every call of it merged), as a tree, with the time under each
//   node bench/readProfile.cjs calls <file.cpuprofile> <function> [rows] <name>...
//     each call of a function (its samples in a row), longest first, its time split by the named functions under it
'use strict';
const fs = require('fs');

const [mode, file, ...rest] = process.argv.slice(2);
if (!mode || !file) {
  console.log('node bench/readProfile.cjs top|tree|calls <file.cpuprofile> ...');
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
} else {
  console.log(`no mode ${mode}: top, tree or calls`);
  process.exit(1);
}
