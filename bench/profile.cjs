// A CPU profile of the page (Chrome's Profiler, through CDP) put as text, and where a trace's time went on the page's
// threads, for the benches (measure.cjs, ui.cjs).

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

/**
 * Reads a trace's events a piece at a time as they stream in (a long turn's trace is more than one string can hold),
 * handing each event object to `onEvent`: call the result with each piece of the trace's text in turn.
 */
function eventReader(onEvent) {
  const stack = [];
  let inStr = false, esc = false, collecting = false, parts = [], depth = 0;
  return (chunk) => {
    let from = collecting ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) inStr = true;
      else if (c === 123 || c === 91) {
        // an event: an object straight in the list of events (the trace a list, or {"traceEvents": [...]})
        if (!collecting && c === 123 && stack.length && stack.length <= 2 && stack[stack.length - 1] === 91) {
          collecting = true;
          from = i;
          depth = stack.length;
        }
        stack.push(c);
      } else if (c === 125 || c === 93) {
        stack.pop();
        if (collecting && stack.length === depth) {
          parts.push(chunk.slice(from, i + 1));
          const text = parts.join('');
          parts = [];
          collecting = false;
          from = -1;
          try { onEvent(JSON.parse(text)); } catch {}
        }
      }
    }
    if (collecting) parts.push(chunk.slice(from));
  };
}

/** The events busyOf and keyWindows read, each cut down to what they read of it. */
function busyEvents() {
  const events = [];
  const read = eventReader((e) => {
    const marks = (e.ph === 'I' || e.ph === 'i' || e.ph === 'X') && e.name === 'TimeStamp';
    if (!(e.ph === 'M' ? e.name === 'thread_name' : e.ph === 'X' || e.ph === 'B' || e.ph === 'E' || marks)) return;
    // (how many elements a style recalculation went over, and how many of the page's objects a layout laid out)
    const sized = e.name === 'UpdateLayoutTree' ? { elements: e.args?.elementCount ?? null } : e.name === 'Layout' ? { dirty: e.args?.beginData?.dirtyObjects ?? null, total: e.args?.beginData?.totalObjects ?? null } : undefined;
    const args = e.ph === 'M' ? e.args : marks ? { message: e.args?.data?.message } : e.name === 'EventDispatch' ? { type: e.args?.data?.type } : sized;
    events.push({ ph: e.ph, name: e.name, ts: e.ts, dur: e.dur, pid: e.pid, tid: e.tid, args });
  });
  return { events, read };
}

/**
 * The stretches of a trace from each input marked by console.timeStamp(`mark`) (the next event of `type` on the page's
 * main thread after it: a keydown, a click) to the end of the first commit after that input: the work that answered it
 * in its first frame.
 */
function keyWindows(raw, mark = 'kerf-key', type = 'keydown') {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const events = Array.isArray(parsed) ? parsed : parsed.traceEvents;
  const names = new Map();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, e.args?.name ?? '');
  const count = new Map();
  for (const e of events) { const k = `${e.pid}:${e.tid}`; if (names.get(k) === 'CrRendererMain') count.set(k, (count.get(k) || 0) + 1); }
  const main = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const mine = events.filter((e) => `${e.pid}:${e.tid}` === main).sort((a, b) => a.ts - b.ts);
  const out = [];
  for (const m of mine.filter((e) => e.name === 'TimeStamp' && (e.args?.message ?? e.args?.data?.message) === mark)) {
    const key = mine.find((e) => e.ts > m.ts && e.name === 'EventDispatch' && (e.args?.type ?? e.args?.data?.type) === type);
    const commit = key && mine.find((e) => e.ts > key.ts && e.name === 'Commit' && e.dur > 0);
    if (commit) out.push([key.ts, commit.ts + commit.dur]);
  }
  return out;
}

/** Where the page's threads spent their time, a frame (of `frames`); with `windows` ([from, to] in the trace's time),
 * only within those, a window. */
function busyOf(raw, frames, windows = null) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const events = Array.isArray(parsed) ? parsed : parsed.traceEvents;
  const names = new Map();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, e.args?.name ?? '');
  const want = ['CrRendererMain', 'CrGpuMain', 'VizCompositorThread'];
  const by = new Map();
  // a begun span ('B') ends at the next 'E' of its thread
  const open = new Map();
  for (const e of events) {
    const k = `${e.pid}:${e.tid}`;
    const n = names.get(k);
    if (!want.includes(n)) continue;
    let x = null;
    if (e.ph === 'X' && e.dur > 0) x = { name: e.name, a: e.ts, b: e.ts + e.dur, args: e.args };
    else if (e.ph === 'B') { if (!open.has(k)) open.set(k, []); open.get(k).push(e); }
    else if (e.ph === 'E') { const b = open.get(k)?.pop(); if (b && e.ts > b.ts) x = { name: b.name, a: b.ts, b: e.ts, args: b.args ?? e.args }; }
    if (!x) continue;
    if (windows) {
      const w = windows.find(([a, b]) => x.a < b && x.b > a);
      if (!w) continue;
      x = { name: x.name, a: Math.max(x.a, w[0]), b: Math.min(x.b, w[1]), args: x.args };
    }
    if (!by.has(k)) by.set(k, { name: n, spans: [], view: [], swap: [], all: [] });
    const t = by.get(k);
    t.spans.push([x.a, x.b]);
    t.all.push(x);
    if (x.name === 'FireAnimationFrame') t.view.push([x.a, x.b]);
    if (n !== 'CrRendererMain' && /swap|present/i.test(x.name)) t.swap.push([x.a, x.b]);
  }
  // overlapping (nested) spans counted once
  const union = (spans) => {
    spans.sort((a, b) => a[0] - b[0]);
    let total = 0, end = -Infinity, start = 0;
    for (const [a, b] of spans) {
      if (a > end) { if (end > start) total += end - start; start = a; end = b; } else if (b > end) end = b;
    }
    if (end > start) total += end - start;
    return total / 1000;
  };
  // each span's time less the spans within it, by name: where the time went (a task's own name for what is in no span)
  const selfByName = (all) => {
    all.sort((x, y) => x.a - y.a || y.b - x.b);
    const self = new Map();
    const stack = [];
    for (const x of all) {
      while (stack.length && stack[stack.length - 1].b <= x.a) stack.pop();
      x.self = x.b - x.a;
      const up = stack[stack.length - 1];
      if (up) up.self -= Math.min(x.b, up.b) - x.a;
      stack.push(x);
    }
    for (const x of all) self.set(x.name, (self.get(x.name) || 0) + Math.max(0, x.self));
    return self;
  };
  const out = {};
  for (const n of want) {
    // the busiest thread of that name (a second renderer or a spare thread is idle)
    const ts = [...by.values()].filter((t) => t.name === n).map((t) => ({ t, busy: union(t.spans), view: union(t.view), swap: union(t.swap) })).sort((a, b) => b.busy - a.busy);
    if (!ts.length) continue;
    const per = (ms) => +(ms / Math.max(1, windows ? windows.length : frames)).toFixed(2);
    out[n] = { busyMsAFrame: per(ts[0].busy), ...(n === 'CrRendererMain' ? { viewFramesMsAFrame: per(ts[0].view) } : { swapAndPresentMsAFrame: per(ts[0].swap) }) };
    // what a frame's time on the thread was spent in, the 14 largest (ms a frame)
    const self = [...selfByName(ts[0].t.all)].sort((x, y) => y[1] - x[1]).slice(0, 14);
    out[n].byName = Object.fromEntries(self.map(([name, us]) => [name, per(us / 1000)]));
    // with windows: each style recalculation's elements and each layout's objects laid out, of the page's, with ms
    if (windows && n === 'CrRendererMain') {
      const ms = (x) => +((x.b - x.a) / 1000).toFixed(2);
      out[n].styles = ts[0].t.all.filter((x) => x.name === 'UpdateLayoutTree' && x.args).map((x) => [x.args.elements, ms(x)]);
      out[n].layouts = ts[0].t.all.filter((x) => x.name === 'Layout' && x.args).map((x) => [x.args.dirty, x.args.total, ms(x)]);
    }
  }
  return out;
}

/** What a trace of the graphics process takes in: the page's tasks and that process's work (Chrome's and ANGLE's). */
const GPU_CATEGORIES = ['-*', 'toplevel', 'gpu', 'gpu.angle', 'gpu.service', 'viz', 'devtools.timeline', 'disabled-by-default-devtools.timeline',
  'disabled-by-default-gpu.angle', 'disabled-by-default-gpu.service', 'disabled-by-default-gpu.decoder'];

/**
 * A trace with GPU_CATEGORIES ended, and from it the page's tasks of 50 ms or more from `mark` on (the 6 longest; the
 * page marks it with console.timeStamp), each with where the page's main thread and the graphics process's main thread
 * spent it (ms by name, the 10 largest), then the graphics process over the `secs` seconds from the mark.
 * A WebGL call that asks the card something (a shader's info log, a program's uniforms) waits for every command sent
 * before it: what the graphics process was doing then is what the page waited on.
 */
async function gpuWaits(cdp, mark, secs) {
  const done = new Promise((ok) => cdp.once('Tracing.tracingComplete', ok));
  await cdp.send('Tracing.end');
  const { stream } = await done;
  const { events, read } = busyEvents();
  for (;;) {
    const c = await cdp.send('IO.read', { handle: stream, size: 1 << 22 });
    read(c.base64Encoded ? Buffer.from(c.data, 'base64').toString() : c.data);
    if (c.eof) break;
  }
  await cdp.send('IO.close', { handle: stream });
  const on = events.find((e) => e.name === 'TimeStamp' && e.args?.message === mark);
  if (!on) return `  (${mark} was not found in the trace)`;
  const main = `${on.pid}:${on.tid}`;
  const top = (o, n = 10) => JSON.stringify(Object.fromEntries(Object.entries(o ?? {}).slice(0, n)));
  const long = events.filter((e) => `${e.pid}:${e.tid}` === main && e.ph === 'X' && /RunTask/.test(e.name) && e.dur >= 50_000 && e.ts + e.dur >= on.ts);
  long.sort((a, b) => b.dur - a.dur);
  // (a task within a longer one counted once)
  const tasks = [];
  for (const e of long) if (tasks.length < 6 && !tasks.some((t) => e.ts < t.ts + t.dur && e.ts + e.dur > t.ts)) tasks.push(e);
  tasks.sort((a, b) => a.ts - b.ts);
  const lines = [];
  for (const t of tasks) {
    const b = busyOf(events, 0, [[t.ts, t.ts + t.dur]]);
    const at = `at ${Math.round((t.ts - on.ts) / 1000)} ms for ${Math.round(t.dur / 1000)} ms`;
    lines.push(`  ${at}: the page ${top(b.CrRendererMain?.byName)}; the graphics process busy ${b.CrGpuMain?.busyMsAFrame ?? '-'} ms of it: ${top(b.CrGpuMain?.byName)}`);
  }
  const all = busyOf(events, 0, [[on.ts, on.ts + secs * 1e6]]);
  lines.push(`  over the ${secs} s, the graphics process's main thread busy ${all.CrGpuMain?.busyMsAFrame ?? '-'} ms: ${top(all.CrGpuMain?.byName, 14)}`);
  return `${tasks.length ? '' : '  no task of the page took 50 ms or more\n'}${lines.join('\n')}`;
}

module.exports = { busiest, eventReader, busyEvents, busyOf, keyWindows, GPU_CATEGORIES, gpuWaits };
