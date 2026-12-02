// Times Kerf on this computer's own graphics card: opens a design in a production build of the app, waits for its
// checks, makes edits, moves the view, and writes down how long each took and every time the page stopped.
//   node measure.cjs <url> <design.kerf> <out.json> [label]
// The build must have been hooked first (hook.cjs). On Windows it drives the installed Microsoft Edge in a window
// (Direct3D, like the desktop app); elsewhere a bundled Chromium with software graphics.
// playwright from beside this script, or from the folder the script is run in
const find = (name) => { try { return require(name); } catch { try { return require(require.resolve(name, { paths: [process.cwd()] })); } catch { return null; } } };
const pw = find('playwright-core') ?? find('playwright');
if (!pw) { console.error('playwright-core is not installed here: run this from a folder that has it (npm i playwright-core)'); process.exit(1); }
const { chromium } = pw;
const fs = require('fs');
const { whyAwake } = require('./awake.cjs');
const { busiest, busyEvents, busyOf } = require('./profile.cjs');
const [url, file, outFile, label = ''] = process.argv.slice(2);
const WIN = process.platform === 'win32';
const ONE = ['cut box(42, 36, 5, at: (63, -66, -1), r: 6) as lighten_1', 'cut box(44, 36, 5, at: (63, -66, -1), r: 6) as lighten_1'];
/**
 * Until `fn`, run in the page, comes back true, asked every `every` ms. (Playwright's waitForFunction tests by eval
 * inside the page whenever the first answer is no, and the app's Content Security Policy forbids eval.)
 */
async function until(page, fn, arg, { timeout = 600_000, every = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    if (await page.evaluate(fn, arg).catch((e) => { if (/context was destroyed|navigat/i.test(String(e))) return false; throw e; })) return;
    if (Date.now() - t0 > timeout) throw new Error(`still not so after ${timeout} ms: ${String(fn).slice(0, 160)}`);
    await new Promise((ok) => setTimeout(ok, every));
  }
}

/**
 * Where a turning frame's time went, from a trace of the turn (ORBITTRACE=1): how busy, a frame, the page's main thread
 * was (and the view's own frames within it), and Chrome's threads that drive the graphics card (its main one, with the
 * part of it in swapping and presenting pictures, where it waits for the card when the card is behind). A frame over
 * its target is so the page's work, Chrome's work for the card, or the card's own. For each thread, what its time
 * went in (byName): each kind of span's time less the spans within it, so a task's own name holds what nothing in
 * it accounts for (on the page's thread FunctionCall is the page's script, most of the rest Chrome's own: style,
 * layout, paint, commit, input).
 */
(async () => {
  const src = fs.readFileSync(file, 'utf8');
  const launch = WIN
    ? { channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist', '--force_high_performance_gpu', '--window-size=1650,1040'] }
    : { args: process.env.NOGL ? ['--disable-gpu', '--disable-webgl', '--disable-webgl2', '--disable-3d-apis'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] };
  // UNCAPPED=1: frames as fast as they can be drawn, not held to the screen's refresh, so a frame shorter than the
  // screen's (8.3 ms on a 60 Hz screen) shows as it is (the orbit's target is 120 frames a second)
  if (process.env.UNCAPPED) launch.args.push('--disable-gpu-vsync', '--disable-frame-rate-limit');
  // PROFILE=<folder>: the browser keeps its files there between runs, so the second run has the shaders the first
  // one built (as the desktop app does after its first start). Without it every run starts from nothing.
  const kept = process.env.PROFILE;
  const browser = kept ? null : await chromium.launch(launch);
  const ctx = kept ? await chromium.launchPersistentContext(kept, { ...launch, viewport: { width: 1600, height: 900 } }) : await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.addInitScript(([everyCall, atOnce, oneShader, clashShare]) => {
    // CLASHSHARE=<0..1>: the share of a frame a drag's live clash test may take (0: none), in place of the app's own
    try { if (clashShare) localStorage.setItem('kerf.debug.clashShare', clashShare); else localStorage.removeItem('kerf.debug.clashShare'); } catch {}
    // ATONCE=<n>|all: how many shader builds the card is given at once (the app's own choice when not set)
    try { if (atOnce) localStorage.setItem('kerf.debug.shadersAtOnce', atOnce); else localStorage.removeItem('kerf.debug.shadersAtOnce'); } catch {}
    // ONESHADER=0: a shader for each mix of finishes, as it was before parts of every finish shared one
    // (ONESHADER=1 turns the sharing on in a build from when it was a trial)
    try { if (oneShader) localStorage.setItem('kerf.debug.oneShader', oneShader); else localStorage.removeItem('kerf.debug.oneShader'); } catch {}
    try { if (!localStorage.getItem('kerf.settings.v1')) localStorage.setItem('kerf.settings.v1', JSON.stringify({ onboarded: true, termsAccepted: '2026-10-draft-2' })); } catch {}
    // every stop of the page, and every call into the graphics card that waited, with the phase it happened in
    const M = (window.__m = { phase: 'load', longs: [], waits: [], links: 0, lost: 0, frames: [] });
    try {
      for (const type of ['longtask', 'long-animation-frame'])
        new PerformanceObserver((l) => {
          for (const e of l.getEntries()) {
            if (e.duration >= 50) M.longs.push([type === 'longtask' ? 't' : 'f', Math.round(e.startTime), Math.round(e.duration), M.phase]);
            // of a long frame, what ran in it: who called, the function's name and where it is in the built script (the build is minified), how long, and how much of that was layout
            if (type !== 'longtask' && e.duration >= 150) M.frames.push([Math.round(e.startTime), Math.round(e.duration), M.phase, (e.scripts || []).filter((s) => s.duration >= 15).map((s) => `${s.invoker || s.invokerType} ${s.sourceFunctionName || '(no name)'}@${s.sourceCharPosition} ${Math.round(s.duration)} ms${s.forcedStyleAndLayoutDuration >= 5 ? `, layout ${Math.round(s.forcedStyleAndLayoutDuration)} ms` : ''}`)]);
          }
        }).observe({ type, buffered: true });
    } catch {}
    document.addEventListener('webglcontextlost', () => M.lost++, true);
    // when the view said it was waiting for the graphics card to build shaders, and for how long
    // (each as the phase it ended in, how long it was up, and when it went up, ms since the page opened)
    M.notice = [];
    M.noticeUp = 0;
    setInterval(() => { const on = !!document.body && !!document.querySelector('[data-shaders-building]'); if (on && !M.noticeUp) M.noticeUp = performance.now(); if (!on && M.noticeUp) { M.notice.push([M.phase, Math.round(performance.now() - M.noticeUp), Math.round(M.noticeUp)]); M.noticeUp = 0; } }, 100);
    if (typeof WebGL2RenderingContext === 'undefined') return;
    const P = WebGL2RenderingContext.prototype;
    const wrap = (name, note) => { const f = P[name]; P[name] = function (...a) { const t = performance.now(); try { return f.apply(this, a); } finally { note(performance.now() - t, a); } }; };
    wrap('linkProgram', () => M.links++);
    // GLALL=1: every call there is, to find a wait in one not listed here (it costs a few milliseconds a frame)
    const listed = ['getProgramParameter', 'getShaderParameter', 'getProgramInfoLog', 'getUniformLocation', 'getActiveUniform', 'readPixels', 'getBufferSubData', 'clientWaitSync', 'getError', 'finish', 'checkFramebufferStatus', 'texImage2D', 'texImage3D', 'bufferData', 'drawElements', 'drawArrays'];
    const every = Object.getOwnPropertyNames(P).filter((n) => n !== 'constructor' && n !== 'linkProgram' && typeof Object.getOwnPropertyDescriptor(P, n).value === 'function');
    for (const n of everyCall ? every : listed)
      wrap(n, (ms, a) => { if (ms >= 8) M.waits.push([M.phase, n === 'readPixels' ? (typeof a[6] === 'number' ? 'readPixels to a buffer' : 'readPixels to memory') : n, Math.round(ms)]); });
  }, [!!process.env.GLALL, process.env.ATONCE || '', /^[01]$/.test(process.env.ONESHADER || '') ? process.env.ONESHADER : '', /^(0|1|0?\.\d+)$/.test(process.env.CLASHSHARE || '') ? process.env.CLASHSHARE : '']);
  const page = kept ? (ctx.pages()[0] ?? (await ctx.newPage())) : await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + String(e).slice(0, 300)));
  page.on('crash', () => errs.push('PAGE CRASHED'));
  page.setDefaultTimeout(1_800_000);
  await page.goto(url);
  await until(page, () => document.querySelector('#root')?.children.length > 0 && !!window.__kerfDbg, null, { timeout: 180000 });
  // CPUPROFILE=<phase>[,<phase>...]: a CPU profile of the page over those phases, saved beside the results, and for
  // the longest stretches the page was busy without a break, where the time went (graphics calls show by name).
  const toProfile = new Set((process.env.CPUPROFILE || '').split(',').map((s) => s.trim()).filter(Boolean));
  let cdp = null;
  let profiling = null;
  const profiled = [];
  const stopProfile = async () => {
    const { profile } = await cdp.send('Profiler.stop');
    const to = outFile.replace(/\.json$/, '') + '.' + profiling.replace(/\W+/g, '-') + '.cpuprofile';
    fs.writeFileSync(to, JSON.stringify(profile));
    profiled.push(`CPU profile of "${profiling}" (${to}):\n` + busiest(profile));
    profiling = null;
  };
  const phase = async (name) => {
    if (profiling && profiling !== name) await stopProfile();
    await page.evaluate((n) => { window.__m.phase = n; }, name);
    if (toProfile.has(name) && !profiling) {
      cdp ??= await ctx.newCDPSession(page);
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
      await cdp.send('Profiler.start');
      profiling = name;
    }
  };
  const out = { label, url, design: require('path').basename(file), when: new Date().toISOString(), cores: require('os').cpus().length, cpu: require('os').cpus()[0].model, phases: {} };
  out.gpu = await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'no webgl2'; });
  out.browser = (browser ?? ctx.browser())?.version() || (await page.evaluate(() => (/Edg\/[\d.]+|Chrome\/[\d.]+/.exec(navigator.userAgent) ?? [''])[0]));
  out.keptProfile = !!kept;
  out.uncapped = !!process.env.UNCAPPED;
  // a kept profile opens the design it had open last: nothing may be running when the timing starts
  await page.evaluate(async () => { const { P } = window.__kerfDbg; if (P.useProject.getState().current) await P.closeProject(); });
  // GLOSS=0: the floor mirrors nothing (the Look menu's glossy floor off), to time what its mirror image costs; the
  // floor as the set has it otherwise (a kept profile keeps the setting: it is put back each run)
  out.floorGloss = process.env.GLOSS !== '0';
  await page.evaluate((on) => { const { Set } = window.__kerfDbg; Set?.updateSettings?.({ floorGloss: on }); }, out.floorGloss);
  await page.waitForTimeout(1500);

  // waits for the checks, then for everything after them; says how long each took from `t0`
  const settle = () => page.evaluate(async () => {
    const { E, W } = window.__kerfDbg;
    const t0 = performance.now();
    const at = () => Math.round(performance.now() - t0);
    const r = {};
    await E.whenChecked(1_800_000); r.checkedAfterMs = at();
    await W.whenWiringChecked(E.useDesign.getState().model, 1_800_000);
    for (let i = 0; i < 6000; i++) { const rep = E.useDesign.getState().report; if (rep && !rep.items.some((x) => x.status === 'pending')) break; await new Promise((ok) => setTimeout(ok, 100)); }
    r.nothingPendingAfterMs = at();
    await E.whenRefined(1_800_000); r.refinedAfterMs = at();
    const s = E.useDesign.getState();
    r.timings = s.timings; r.counts = s.report && s.report.counts; r.buildErrors = Object.keys(s.buildErrors || {}).length;
    return r;
  });
  const edit = async (name, from, to) => {
    await phase(name);
    const r = await page.evaluate(async ([from, to]) => {
      const { E } = window.__kerfDbg;
      const s0 = E.useDesign.getState().source;
      if (!s0.includes(from)) return { error: 'edit text not found' };
      const t = performance.now();
      E.setSource(s0.replace(from, to));
      return { setSourceMs: Math.round(performance.now() - t) };
    }, [from, to]);
    if (r.error) return (out.phases[name] = r);
    out.phases[name] = { ...r, ...(await settle()) };
    await page.waitForTimeout(2500);
  };
  // frames while something moves: how long between one and the next (each frame's own time kept too, to line them up
  // with the view's frames, and with `mark` marked in a trace as kerf-frame)
  const frames = async (name, move, mark = false) => {
    await phase(name);
    await page.evaluate((mark) => { const F = (window.__frames = { on: true, gaps: [], ts: [], mark }); let last = performance.now(); const f = (ts) => { const n = performance.now(); if (F.mark) console.timeStamp('kerf-frame'); F.gaps.push(n - last); F.ts.push(ts); last = n; if (F.on) requestAnimationFrame(f); }; requestAnimationFrame(f); }, mark);
    await move();
    // the gaps as this page's frame callback saw them (late when callbacks before it in a frame ran long), and as the
    // frames' own times have them (each frame's start, as the browser gives every callback of it: a frame not made in
    // time shows there as a gap of two or more of the screen's)
    out.phases[name] = await page.evaluate(() => {
      const F = window.__frames;
      F.on = false;
      const stats = (gs) => { const g = gs.slice().sort((a, b) => a - b); const q = (p) => Math.round(g[Math.min(g.length - 1, Math.floor(g.length * p))] * 10) / 10; return { frames: g.length, medianMs: q(0.5), p95Ms: q(0.95), p99Ms: q(0.99), worstMs: q(1), over8_4ms: g.filter((x) => x > 8.4).length }; };
      const { over8_4ms: _o, ...seen } = stats(F.gaps.slice(1));
      const own = stats(F.ts.slice(1).map((t, i) => t - F.ts[i]));
      return { ...seen, byFramesOwnTimes: own };
    });
  };

  // DRAGTRACE=1 (or names of the drags, 'move drag,turn drag'): a trace of the drag, for where its frames' time went
  const dragTraces = new Set(process.env.DRAGTRACE === '1' ? ['move drag'] : (process.env.DRAGTRACE || '').split(',').map((s) => s.trim()).filter(Boolean));
  /**
   * A logged drag's frames lined up (see handles): each gap between frames with the view's frame it began with (what
   * that drew, how long it took, the graphics card's time for its draws, all the callbacks of that frame), the
   * pointer events the page handled before the frame that ended it, and the rest of the gap (the browser's own work,
   * and waits for the card). The gaps over 8.4 ms (a frame at 120 Hz) beside the others, the gaps after the frames
   * that drew a new pose of the dragged parts, and the 12 longest.
   */
  const byFrame = (d) => {
    if (!d.log || !d.log.length) return { error: 'no frames logged' };
    const recs = new Map(d.log.map((r) => [r.ts, r]));
    const js = new Map(d.js);
    const first = d.log[0].ts;
    const last = d.log[d.log.length - 1].ts;
    const rows = [];
    for (let i = 1; i < d.gaps.length; i++) {
      const t0 = d.ts[i - 1];
      if (t0 < first || t0 > last) continue;
      const b = recs.get(t0) ?? null;
      const n = recs.get(d.ts[i]) ?? null;
      const all = js.get(t0) ?? null;
      const input = n ? n.input : 0;
      rows.push({ gap: d.gaps[i], b, all, input, inputs: n ? n.inputs : 0, rest: d.gaps[i] - (all ?? 0) - input });
    }
    const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
    const at = (list, p) => { const g = list.filter((x) => x != null).sort((a, b) => a - b); return g.length ? r1(g[Math.min(g.length - 1, Math.floor(g.length * p))]) : null; };
    const what = (b) => (b ? `${b.kind}${b.posed ? ' posed' : ''}${b.mask ? ' +mask' : ''}` : 'no view frame');
    const sum = (list) => {
      const before = {};
      for (const x of list) before[what(x.b)] = (before[what(x.b)] ?? 0) + 1;
      const m = (f) => ({ median: at(list.map(f), 0.5), p90: at(list.map(f), 0.9) });
      return { frames: list.length, gapMs: m((x) => x.gap), before, workMs: m((x) => x.b?.work), modelMs: m((x) => x.b?.model), overlayMs: m((x) => x.b?.overlay), cardMs: m((x) => x.b?.gpu), callbacksMs: m((x) => x.all), inputMs: m((x) => x.input), restMs: m((x) => x.rest), modelDraws: m((x) => x.b?.draws?.[0]), otherDraws: m((x) => x.b?.draws?.[1]), overlayDraws: m((x) => x.b?.draws?.[2]) };
    };
    const slow = rows.filter((x) => x.gap > 8.4);
    const posed = rows.filter((x) => x.b && x.b.posed && x.b.kind === 'first');
    return {
      cardTimer: d.gpuTimer,
      frames: rows.length,
      over8_4ms: slow.length,
      slow: sum(slow),
      others: sum(rows.filter((x) => x.gap <= 8.4)),
      afterAPose: { over8_4ms: posed.filter((x) => x.gap > 8.4).length, ...sum(posed) },
      slowest: rows.slice().sort((a, b) => b.gap - a.gap).slice(0, 12).map((x) => [r1(x.gap), what(x.b), r1(x.b?.work), r1(x.b?.model), r1(x.b?.overlay), r1(x.b?.other), r1(x.b?.gpu), r1(x.all), `${r1(x.input)} (${x.inputs})`, r1(x.rest), (x.b?.draws ?? []).join('/')]),
    };
  };
  // a trace ended, its events read as they come (the whole trace is more than one string can hold)
  const traceRead = async (t) => {
    const done = new Promise((ok) => t.once('Tracing.tracingComplete', ok));
    await t.send('Tracing.end');
    const { stream } = await done;
    const { events, read } = busyEvents();
    for (;;) {
      const c = await t.send('IO.read', { handle: stream, size: 1 << 22 });
      read(c.base64Encoded ? Buffer.from(c.data, 'base64').toString() : c.data);
      if (c.eof) break;
    }
    await t.send('IO.close', { handle: stream });
    return events;
  };
  // every thread's busy time within the windows, a window: the six busiest (by name, process and thread)
  const threadsBusy = (events, windows) => {
    const names = new Map();
    for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, e.args?.name ?? '');
    const w = windows.slice().sort((a, b) => a[0] - b[0]);
    const spans = new Map();
    for (const e of events) {
      if (e.ph !== 'X' || !(e.dur > 0)) continue;
      const a = e.ts;
      const b = e.ts + e.dur;
      let lo = 0;
      let hi = w.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (w[mid][1] <= a) lo = mid + 1; else hi = mid; }
      for (let i = lo; i < w.length && w[i][0] < b; i++) {
        const k = `${e.pid}:${e.tid}`;
        if (!spans.has(k)) spans.set(k, []);
        spans.get(k).push([Math.max(a, w[i][0]), Math.min(b, w[i][1])]);
      }
    }
    const union = (s) => {
      s.sort((x, y) => x[0] - y[0]);
      let total = 0, start = 0, end = -Infinity;
      for (const [a, b] of s) { if (a > end) { if (end > start) total += end - start; start = a; end = b; } else if (b > end) end = b; }
      if (end > start) total += end - start;
      return total / 1000;
    };
    return Object.fromEntries([...spans].map(([k, s]) => [`${names.get(k) || 'thread'} ${k}`, +(union(s) / Math.max(1, w.length)).toFixed(2)]).sort((x, y) => y[1] - x[1]).slice(0, 6));
  };
  // a drag's trace: its frames as the page marked them (kerf-frame), where the main threads' time went in the gaps
  // over 8.4 ms and in the others, a gap (busyOf), and the busiest threads of all
  const framesTraced = (events) => {
    const marks = events.filter((e) => e.name === 'TimeStamp' && e.args?.message === 'kerf-frame').map((e) => e.ts).sort((a, b) => a - b);
    const slow = [];
    const others = [];
    for (let i = 1; i < marks.length; i++) ((marks[i] - marks[i - 1]) / 1000 > 8.4 ? slow : others).push([marks[i - 1], marks[i]]);
    const of = (w) => {
      if (!w.length) return null;
      const b = busyOf(events, 0, w);
      if (b.CrRendererMain) { delete b.CrRendererMain.styles; delete b.CrRendererMain.layouts; }
      return { ...b, threads: threadsBusy(events, w) };
    };
    return { frames: Math.max(0, marks.length - 1), over8_4ms: slow.length, slow: of(slow), others: of(others) };
  };

  /**
   * The handles stage's targets on the design: a hover answered within a frame at 120 Hz (8.3 ms), and dragging a
   * part's move arrow and turn ring at 120 frames a second, the model built again once, when the drag ends. Each move
   * of the pointer over the parts (once the model is at rest, its picture finished), how long the page's handlers
   * took (the hover's ray is cast in them); each change of the part hovered, how long from the pointer event to the
   * end of the frame that drew it, that frame's work with the handlers', and what else it drew. A drag: the gaps
   * between frames, the view's work in each, and how often the design's text and model changed while dragging and
   * after letting go. Best with UNCAPPED=1, so frames are not held to the screen.
   */
  const handles = async () => {
    // HIDE=<a CSS selector>: those elements of the page left out (display: none) for the hover and drags, to see what
    // laying them out and painting them costs the frames (the page still sets their text and places them)
    if (process.env.HIDE) await page.addStyleTag({ content: `${process.env.HIDE} { display: none !important; }` });
    // FLAT=last: flat values from a triangle's last corner, WebGL's own rule, as the view had them before (see
    // firstCornerFlat in the scene), to compare; and which rule the view draws with
    out.flat = await page.evaluate((last) => {
      const v = window.__kerfViewport;
      const gl = v.renderer.getContext();
      const pv = gl.getExtension('WEBGL_provoking_vertex');
      if (!pv) return 'no WEBGL_provoking_vertex';
      if (last) pv.provokingVertexWEBGL(pv.LAST_VERTEX_CONVENTION_WEBGL);
      return gl.getParameter(pv.PROVOKING_VERTEX_WEBGL) === pv.FIRST_VERTEX_CONVENTION_WEBGL ? 'first corner' : 'last corner';
    }, process.env.FLAT === 'last');
    // the view's frames timed (the work in each, by phase), and the hover each one drew; NOCARD=1: no timer query for
    // the card's time (its queries cost frames of their own)
    await page.evaluate((noCard) => {
      const v = window.__kerfViewport;
      const W = (window.__work = { by: {}, split: {}, cur: null, hover: null, log: null });
      // While a drag is logged (W.log), each of the view's frames: the frame's own time (the one every callback of the
      // frame is given, to line it up with frames()), its work and what it drew, the graphics card's time for its
      // draws (a timer query, read back a few frames later), and the pointer events the page handled since the frame
      // before (from the first listener on the window to the last); and each frame's callbacks' time in all (the
      // view's frame, the clash test's slice, the others), kept by the frame's time.
      const R = (W.raf = { ts: -1, js: 0, byTs: [] });
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = function (cb) {
        return raf.call(window, (ts) => {
          if (ts !== R.ts) { if (W.log) R.byTs.push([R.ts, R.js]); R.ts = ts; R.js = 0; }
          const t = performance.now();
          try { return cb(ts); } finally { R.js += performance.now() - t; }
        });
      };
      const I = (W.input = { t0: 0, ms: 0, n: 0, ends: false });
      for (const type of ['pointermove', 'pointerdown', 'pointerup']) window.addEventListener(type, () => { I.t0 = performance.now(); }, { capture: true });
      // (the listener that ends one is added when a drag starts: after the handles' own, which come with the selection)
      W.inputEnds = () => {
        if (I.ends) return;
        I.ends = true;
        for (const type of ['pointermove', 'pointerdown', 'pointerup']) window.addEventListener(type, () => { if (I.t0) { I.ms += performance.now() - I.t0; I.n++; I.t0 = 0; } });
      };
      const gl = v.renderer.getContext();
      const tq = noCard ? null : gl.getExtension('EXT_disjoint_timer_query_webgl2');
      W.gpuTimer = !!tq;
      const queued = [];
      const pollGpu = () => {
        if (!queued.length) return;
        const disjoint = gl.getParameter(tq.GPU_DISJOINT_EXT);
        while (queued.length) {
          const [q, rec] = queued[0];
          if (!disjoint && !gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
          rec.gpu = disjoint ? null : gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
          gl.deleteQuery(q);
          queued.shift();
        }
      };
      W.pollGpu = () => tq && pollGpu();
      // what a frame drew: a picture's first sample, a sample making it finer, the picture put on screen again
      // without one (the overlay or the outlines changed), or nothing; and whether the outlines' mask was drawn
      const pipe = v.pipe;
      const sample = pipe.renderSample;
      pipe.renderSample = function () { if (W.cur) W.cur.kind = this.samples === 0 ? 'first' : 'finer'; return sample.apply(this, arguments); };
      const mask = v.renderMask;
      v.renderMask = function () { if (W.cur) W.cur.mask = true; return mask.apply(this, arguments); };
      const present = v.present;
      v.present = function () { if (W.cur && W.cur.kind === 'none') W.cur.kind = 'shown'; return present.apply(this, arguments); };
      const own = v.frame;
      v.frame = function () {
        const a = performance.now();
        const H = W.hover;
        const shown = this.display.hovered;
        // changed outside a pointer event (a move held over to the next frame): the last move made it
        if (H && shown !== H.known) { H.known = shown; H.cause = H.last; H.handlerOf = 0; }
        // (what the frame had waiting: a picture started again, rounded edges or finer meshes that came, or none)
        const why = this.changed ? 'changed' : this.edgesCame ? 'edges' : this.finerCame ? 'meshes' : this.pipe.samples === 0 ? 'new' : 'finer';
        W.cur = { model: 0, overlay: 0, other: 0, overlayDraws: 0, modelDraws: 0, otherDraws: 0, kind: 'none', mask: false };
        const L = W.log;
        let rec = null;
        let q = null;
        if (L) {
          // (posed: nothing but the dragged parts' pose changed since the frame before)
          rec = { ts: R.ts, work: 0, kind: 'none', posed: !!this.changed && !this.changedElse, mask: false, model: 0, overlay: 0, other: 0, input: I.ms, inputs: I.n, gpu: undefined };
          I.ms = 0;
          I.n = 0;
          if (tq) {
            pollGpu();
            q = gl.createQuery();
            gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
          }
        }
        try {
          return own.call(this);
        } finally {
          const b = performance.now();
          if (q) {
            gl.endQuery(tq.TIME_ELAPSED_EXT);
            queued.push([q, rec]);
          }
          if (rec) {
            const c = W.cur;
            Object.assign(rec, { work: b - a, kind: c.kind, mask: c.mask, model: c.model, overlay: c.overlay, other: c.other, draws: [c.modelDraws, c.otherDraws, c.overlayDraws] });
            L.push(rec);
          }
          (W.by[window.__m.phase] ??= []).push(b - a);
          (W.split[window.__m.phase] ??= []).push(W.cur);
          W.cur = null;
          if (H && shown !== H.drawn) {
            H.drawn = shown;
            H.changes.push([b - H.cause, b - a + H.handlerOf]);
            // the hover's frame drew the model too: why
            const k = (W.split[window.__m.phase].at(-1)?.model ?? 0) > 0 ? why : 'only the hover';
            H.drew[k] = (H.drew[k] ?? 0) + 1;
          }
        }
      };
      // the frame's drawing split by what is drawn: the model (its samples, shadows and masks), the overlay scene
      // drawn over it (handles, cables, previews) and the rest (the passes that put the picture together)
      const r = v.renderer;
      const render = r.render;
      r.render = function (scene, camera) {
        const c = W.cur;
        if (!c) return render.call(this, scene, camera);
        const t = performance.now();
        try {
          return render.call(this, scene, camera);
        } finally {
          const k = scene === v.overlay ? 'overlay' : scene === v.scene ? 'model' : 'other';
          c[k] += performance.now() - t;
          c[`${k}Draws`] += this.info.render.calls;
        }
      };
    }, !!process.env.NOCARD);
    const q = (list, p) => { const g = list.slice().sort((a, b) => a - b); return g.length ? Math.round(g[Math.min(g.length - 1, Math.floor(g.length * p))] * 10) / 10 : null; };
    const spread = (list) => ({ median: q(list, 0.5), p95: q(list, 0.95), worst: q(list, 1) });
    const workIn = async (name) => spread(await page.evaluate((n) => window.__work.by[n] ?? [], name));
    const drawingIn = async (name) => {
      const f = await page.evaluate((n) => window.__work.split[n] ?? [], name);
      return { modelMs: spread(f.map((x) => x.model)), overlayMs: spread(f.map((x) => x.overlay)), otherMs: spread(f.map((x) => x.other)), overlayDraws: spread(f.map((x) => x.overlayDraws)) };
    };
    const view = await page.evaluate(() => { const r = window.__kerfViewport.renderer.domElement.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    await page.waitForTimeout(3000);
    // the model at rest first, as the targets have it: its rounded edges and finer meshes all come, its picture
    // finished, the view asleep (at most half a minute; else what keeps it awake is noted)
    const rest0 = Date.now();
    let rested = false;
    for (let i = 0; i < 150 && !rested; i++) {
      rested = await page.evaluate(() => !!window.__kerfViewport.sleeping);
      if (!rested) await page.waitForTimeout(200);
    }
    const rest = { asleep: rested, afterMs: Date.now() - rest0, awake: rested ? null : await page.evaluate(whyAwake) };

    // 1. over the parts, as a person moves the pointer across them: rows across the middle of the view
    await phase('hover');
    await page.evaluate(() => {
      const v = window.__kerfViewport;
      const H = (window.__work.hover = { last: 0, cause: 0, t0: 0, handlerOf: 0, known: v.display.hovered, drawn: v.display.hovered, changes: [], handlers: [], drew: {} });
      window.addEventListener('pointermove', (e) => { H.t0 = performance.now(); H.last = e.timeStamp; }, { capture: true });
      window.addEventListener('pointermove', (e) => {
        const ms = performance.now() - H.t0;
        H.handlers.push(ms);
        if (v.display.hovered !== H.known) { H.known = v.display.hovered; H.cause = e.timeStamp; H.handlerOf = ms; }
      });
    });
    // (MOVES=<n>: fewer moves, to try the script where frames are slow)
    const few = +(process.env.MOVES || 0);
    const rows = few ? 2 : 6;
    const per = few || 90;
    for (let row = 0; row < rows; row++) {
      const y = view.y + view.h * (0.28 + 0.09 * row);
      for (let i = 0; i <= per; i++) {
        await page.mouse.move(view.x + view.w * (0.18 + 0.64 * (row % 2 ? 1 - i / per : i / per)), y);
        await page.waitForTimeout(10);
      }
    }
    await page.waitForTimeout(500);
    const hov = await page.evaluate(() => { const H = window.__work.hover; window.__work.hover = null; return { handlers: H.handlers, toShown: H.changes.map((c) => c[0]), work: H.changes.map((c) => c[1]), drew: H.drew }; });
    out.phases.hover = {
      restedFirst: rest,
      moves: hov.handlers.length,
      hoverChanges: hov.toShown.length,
      moveHandlersMs: spread(hov.handlers),
      eventToFrameShownMs: spread(hov.toShown),
      shownWithin8_3ms: hov.toShown.filter((x) => x <= 8.3).length,
      handlersAndFrameMs: spread(hov.work),
      // what each hover's frame drew besides the hover: the model's picture started again (and what for) or made finer
      hoverFramesDrew: hov.drew,
      frameWorkMs: await workIn('hover'),
      drawing: await drawingIn('hover'),
    };
    await page.mouse.move(view.x + 4, view.y + view.h - 4);
    await page.waitForTimeout(1500);

    // 2. a part near the middle of the view picked: its move arrows and turn rings
    // (the part at the middle, or where there is none, the nearest found going out from it: the robot dog has one
    // there, the arm not)
    const part = await page.evaluate(([x, y]) => {
      const v = window.__kerfViewport;
      for (let k = 0; k <= 40; k++)
        for (const [dx, dy] of k ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]] : [[0, 0]]) {
          const id = v.rayHit(x + dx * k * 8, y + dy * k * 8)?.object.userData.partId ?? null;
          if (id) return id;
        }
      return null;
    }, [view.x + view.w / 2, view.y + view.h / 2]);
    if (!part) { out.phases['move drag'] = { error: 'no part at the middle of the view' }; return; }
    // picking it, and what follows (its handles made and shown) has a phase of its own
    await phase('select');
    await page.evaluate((id) => window.__kerfDbg.View.useView.setState({ selected: [id] }), part);
    await page.waitForTimeout(3000);
    await page.evaluate(() => {
      const { E } = window.__kerfDbg;
      const D = (window.__drag = { sources: 0, models: 0 });
      E.useDesign.subscribe((s, p) => { if (s.source !== p.source) D.sources++; if (s.model !== p.model) D.models++; });
    });
    // where on the page a handle of a kind can be grabbed: points along an arrow or round a ring, from the handle
    // that shows longest on screen, each tried with the pointer until the overlay says the pointer is over it
    const spots = (kind) => page.evaluate((kind) => {
      const v = window.__kerfViewport;
      const o = [...v.overlays].find((x) => x.object && x.object.name === 'handles');
      if (!o || !o.items) return [];
      const r = v.renderer.domElement.getBoundingClientRect();
      const scr = (p) => { const s = p.clone().project(v.camera); return [r.left + (s.x * 0.5 + 0.5) * r.width, r.top + (-s.y * 0.5 + 0.5) * r.height]; };
      const out = [];
      for (const it of o.items.values()) {
        if (it.spec.kind !== kind || it.spec.off || !it.group.visible) continue;
        const V = it.spec.at.constructor;
        it.group.updateMatrixWorld(true);
        if (kind === 'arrow') {
          const k = o.pxAt(it.spec.at);
          const line = [];
          for (const d of [70, 60, 80, 50, 40]) line.push(scr(it.spec.at.clone().addScaledVector(it.spec.dir, k * d)));
          const a = scr(it.spec.at.clone().addScaledVector(it.spec.dir, k * 50));
          const b = scr(it.spec.at.clone().addScaledVector(it.spec.dir, k * 90));
          const size = Math.hypot(b[0] - a[0], b[1] - a[1]);
          out.push({ id: it.spec.id, size, tries: line, dir: [(b[0] - a[0]) / Math.max(1e-6, size), (b[1] - a[1]) / Math.max(1e-6, size)] });
        } else {
          // round the ring, every 5 degrees (its group is sized to the screen: the torus's radius is 70 pixels)
          const ring = [];
          for (let d = 0; d < 360; d += 5) ring.push(scr(it.group.localToWorld(new V(70 * Math.cos((d * Math.PI) / 180), 70 * Math.sin((d * Math.PI) / 180), 0))));
          let area = 0;
          for (let i = 0; i < ring.length; i++) { const [x0, y0] = ring[i]; const [x1, y1] = ring[(i + 1) % ring.length]; area += x0 * y1 - x1 * y0; }
          out.push({ id: it.spec.id, size: Math.abs(area) / 2, ring });
        }
      }
      return out.sort((a, b) => b.size - a.size);
    }, kind);
    const over = () => page.evaluate(() => [...window.__kerfViewport.overlays].find((x) => x.object && x.object.name === 'handles')?.hoveredId ?? null);
    const drag = async (name, kind) => {
      for (const h of await spots(kind)) {
        // a point on the handle the pointer finds it at, and the way to drag from there
        let at = -1;
        const tries = kind === 'arrow' ? h.tries : [45, 135, 225, 315, 20, 70, 110, 160, 200, 250, 290, 340].map((d) => h.ring[d / 5]);
        for (let i = 0; i < tries.length && at < 0; i++) {
          await page.mouse.move(tries[i][0], tries[i][1], { steps: 3 });
          await page.waitForTimeout(400);
          if ((await over()) === h.id) at = i;
        }
        if (at < 0) continue;
        const from = tries[at];
        const d0 = await page.evaluate(() => ({ sources: window.__drag.sources, models: window.__drag.models }));
        let during = null;
        let work = null;
        let drawing = null;
        // each frame of the drag logged (see the view's frame above), and with DRAGTRACE a trace of it
        await page.evaluate(() => { const W = window.__work; W.inputEnds(); W.raf.byTs = []; W.log = []; });
        const trace = dragTraces.has(name) ? (cdp ??= await ctx.newCDPSession(page)) : null;
        if (trace) await trace.send('Tracing.start', { traceConfig: { includedCategories: ['-*', 'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'gpu', 'viz'], recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
        await frames(name, async () => {
          await page.mouse.down();
          for (let i = 1; i <= (few || 240); i++) {
            const k = Math.sin(i / 30);
            if (kind === 'arrow') await page.mouse.move(from[0] + h.dir[0] * 140 * k, from[1] + h.dir[1] * 140 * k);
            else {
              // along the ring, a quarter of the way round each way
              const deg = ([45, 135, 225, 315, 20, 70, 110, 160, 200, 250, 290, 340][at] + 90 * k + 360) % 360;
              const p = h.ring[Math.round(deg / 5) % h.ring.length];
              await page.mouse.move(p[0], p[1]);
            }
            await page.waitForTimeout(8);
          }
          // (the log and the trace's frames end here, before letting go)
          await page.evaluate(() => { const W = window.__work; W.logged = W.log; W.log = null; window.__frames.mark = false; });
          during = await page.evaluate(() => ({ sources: window.__drag.sources, models: window.__drag.models }));
          work = await workIn(name);
          drawing = await drawingIn(name);
          // what the page does once the drag is let go, from the pointer's release on, has a phase of its own (its
          // stops are listed under it; no comma in its name, so CPUPROFILE can name it)
          await phase(`${name} let go`);
          await page.mouse.up();
        }, !!trace);
        const logged = await page.evaluate(() => { const F = window.__frames, W = window.__work; W.pollGpu(); return { gaps: F.gaps, ts: F.ts, log: W.logged, js: W.raf.byTs, gpuTimer: W.gpuTimer }; });
        const each = byFrame(logged);
        const traced = trace ? framesTraced(await traceRead(trace)) : undefined;
        // (the edit's build and checks start a moment after the drag is let go)
        await page.waitForTimeout(500);
        const after = await settle();
        const d1 = await page.evaluate(() => ({ sources: window.__drag.sources, models: window.__drag.models }));
        out.phases[name] = {
          ...out.phases[name],
          handle: h.id,
          frameWorkMs: work,
          drawing,
          whileDragging: { textChanges: during.sources - d0.sources, modelChanges: during.models - d0.models },
          afterLettingGo: { textChanges: d1.sources - during.sources, modelChanges: d1.models - during.models, checkedAfterMs: after.checkedAfterMs },
          byFrame: each,
          traced,
        };
        await page.waitForTimeout(2500);
        return;
      }
      out.phases[name] = { error: `no ${kind} the pointer could find` };
    };
    await drag('move drag', 'arrow');
    await drag('turn drag', 'ring');
  };

  // 1. open the design from cold
  await phase('open');
  await page.evaluate(async ([src]) => { const { P } = window.__kerfDbg; const p = await P.createProject('blank', 'measure', src); window.__project = p.id; await P.openProject(p.id); }, [src]);
  out.phases.open = await settle();
  await page.waitForTimeout(4000);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  // ONLY=open: no more than the open (to compare first opens with an empty profile, which take minutes each);
  // ONLY=orbit: no more than the open and turning the view; ONLY=handles: the open, then hovering over the parts and
  // dragging a part's handles (handles below)
  const more = process.env.ONLY !== 'open' && process.env.ONLY !== 'handles';
  const past = process.env.ONLY !== 'orbit';
  let box = null;
  if (more) {
  // 2. nothing happening
  await phase('idle');
  await page.waitForTimeout(5000);
  out.phases.idle = {};

  // 3. turning the view with the mouse
  box = await page.evaluate(() => { const c = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? document.querySelector('.viewport') ?? document.body; const r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; });
  // Before turning: whether the view went to sleep (and else what for), and whether the lots' outlines and the
  // decorations are drawn together (each is a draw of its own until they are). While turning: how often the copies
  // were sorted again (each sort has those drawn on their own again for a while) and how many draws a frame took.
  const view = await page.evaluate(() => {
    const v = window.__kerfViewport;
    if (!v) return null;
    const W = (window.__turn = { sorts: 0, draws: 0 });
    const sort = v.sortCopies;
    v.sortCopies = function () { W.sorts++; return sort.apply(this, arguments); };
    const r = v.renderer;
    const draw = r.renderBufferDirect;
    r.renderBufferDirect = function () { W.draws++; return draw.apply(this, arguments); };
    return { asleep: !!v.sleeping, outlinesTogether: !!v.outlines?.whole, decorationsTogether: !!v.decorTogether?.whole };
  });
  if (view && !view.asleep) view.awake = await page.evaluate(whyAwake);
  // ORBITTRACE=1: a trace of the turn, for where each frame's time went (busyOf)
  const tracing = process.env.ORBITTRACE === '1' ? (cdp ??= await ctx.newCDPSession(page)) : null;
  if (tracing) await tracing.send('Tracing.start', { traceConfig: { includedCategories: ['-*', 'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'gpu', 'viz'], recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
  await frames('orbit', async () => {
    await page.mouse.move(box.x, box.y);
    await page.mouse.down();
    for (let i = 0; i < 240; i++) { await page.mouse.move(box.x + Math.sin(i / 20) * box.w * 0.25, box.y + Math.cos(i / 27) * box.h * 0.2); await page.waitForTimeout(12); }
    await page.mouse.up();
  });
  if (tracing) {
    const done = new Promise((ok) => tracing.once('Tracing.tracingComplete', ok));
    await tracing.send('Tracing.end');
    const { stream } = await done;
    // (read as it comes: the whole trace of a long turn is more than one string can hold)
    const { events, read } = busyEvents();
    for (;;) {
      const c = await tracing.send('IO.read', { handle: stream, size: 1 << 22 });
      read(c.base64Encoded ? Buffer.from(c.data, 'base64').toString() : c.data);
      if (c.eof) break;
    }
    await tracing.send('IO.close', { handle: stream });
    out.phases.orbit.busy = busyOf(events, out.phases.orbit.frames);
  }
  if (view) {
    const after = await page.evaluate(() => { const v = window.__kerfViewport; return { sorts: window.__turn.sorts, draws: window.__turn.draws, outlinesTogether: !!v.outlines?.whole, decorationsTogether: !!v.decorTogether?.whole }; });
    out.phases.orbit.view = { before: view, sortsWhileTurning: after.sorts, drawsAFrame: Math.round(after.draws / Math.max(1, out.phases.orbit.frames)), after: { outlinesTogether: after.outlinesTogether, decorationsTogether: after.decorationsTogether } };
  }
  await page.waitForTimeout(2500);
  }
  if (more && past) {

  // 4. picking parts, x-ray and a section: each can need a shader the card has not built yet
  await phase('select');
  await page.evaluate(() => { const { E, View } = window.__kerfDbg; if (View) View.useView.setState({ selected: [(E.useDesign.getState().model.parts[3] ?? E.useDesign.getState().model.parts[0]).id] }); });
  await page.waitForTimeout(2500);
  out.phases.select = {};
  if (await page.evaluate(() => !!window.__kerfDbg.View)) {
    await phase('xray');
    await page.evaluate(() => window.__kerfDbg.View.useView.setState({ xray: true }));
    await page.waitForTimeout(3500);
    await page.evaluate(() => window.__kerfDbg.View.useView.setState({ xray: false, selected: [] }));
    await page.waitForTimeout(1500);
    out.phases.xray = {};
    await phase('section');
    await page.evaluate(() => window.__kerfDbg.View.useView.setState({ section: { on: true, axis: 'x', t: 0.5, flip: false } }));
    await page.waitForTimeout(4000);
    await frames('section orbit', async () => {
      await page.mouse.move(box.x, box.y);
      await page.mouse.down();
      for (let i = 0; i < 120; i++) { await page.mouse.move(box.x + Math.sin(i / 20) * box.w * 0.2, box.y + Math.cos(i / 27) * box.h * 0.15); await page.waitForTimeout(12); }
      await page.mouse.up();
    });
    await page.evaluate(() => window.__kerfDbg.View.useView.setState({ section: { on: false, axis: 'x', t: 0.5, flip: false } }));
    await page.waitForTimeout(2500);
    out.phases.section = {};
  }

  // CODE=1: with the design's text on show (the editor is hidden otherwise, and left alone while it is)
  if (process.env.CODE && (await page.evaluate(() => !!window.__kerfDbg.View))) {
    await page.evaluate(() => window.__kerfDbg.View.useView.setState({ dockTab: 'code', dockOpen: true }));
    await page.waitForTimeout(2500);
  }

  // 5. edits: one part, the same edit undone (everything was worked out before), and one that rebuilds 14 parts
  if (src.includes(ONE[0])) {
    await edit('edit one part', ONE[0], ONE[1]);
    await edit('edit it back', ONE[1], ONE[0]);
  }
  const thigh = /(\n\s*param\s+thigh_l\s*=\s*)([-\d.]+)/.exec(src);
  if (thigh) await edit('edit 14 parts', thigh[0], thigh[1] + (Number(thigh[2]) + 2));

  // 6. turning the view while the checks of an edit run
  if (src.includes(ONE[0])) {
    await phase('orbit during checks');
    await page.evaluate(([from, to]) => { const { E } = window.__kerfDbg; E.setSource(E.useDesign.getState().source.replace(from, to)); }, [ONE[0], ONE[1].replace('44', '46')]);
    await frames('orbit during checks', async () => {
      await page.mouse.move(box.x, box.y);
      await page.mouse.down();
      for (let i = 0; i < 300; i++) { await page.mouse.move(box.x + Math.sin(i / 20) * box.w * 0.25, box.y + Math.cos(i / 27) * box.h * 0.2); await page.waitForTimeout(12); }
      await page.mouse.up();
    });
    await settle();
    await page.waitForTimeout(2000);
  }
  }

  if (process.env.ONLY === 'handles') await handles();

  await phase('end');
  const m = await page.evaluate(() => {
    const M = window.__m;
    // a notice still up now is written down as far as it got
    if (M.noticeUp) M.notice.push(['still up at the end', Math.round(performance.now() - M.noticeUp), Math.round(M.noticeUp)]);
    return { m: M, now: performance.now(), builds: window.__kerfDbg.Gate ? window.__kerfDbg.Gate.shaderBuilds : null, record: window.__kerfDbg.St && window.__kerfDbg.St.stallReport ? window.__kerfDbg.St.stallReport([]) : null };
  });
  // the page's stops, per phase: long tasks of 100 ms or more (a long frame and the task inside it count once)
  const stops = {};
  const tasks = m.m.longs.filter((l) => l[0] === 't' && l[2] >= 100);
  for (const [, , ms, ph] of tasks) { const s = (stops[ph] ??= { stops: 0, totalMs: 0, worstMs: 0 }); s.stops++; s.totalMs += ms; s.worstMs = Math.max(s.worstMs, ms); }
  const waits = {};
  for (const [ph, name, ms] of m.m.waits) { const w = ((waits[ph] ??= {})[name] ??= { times: 0, totalMs: 0, worstMs: 0 }); w.times++; w.totalMs += ms; w.worstMs = Math.max(w.worstMs, ms); }
  Object.assign(out, { stops, graphicsCardWaits: waits, notice: m.m.notice.length ? m.m.notice : undefined, shaderBuilds: m.builds, shaderLinks: m.m.links, contextLost: m.m.lost, errors: errs.slice(0, 20), freezeRecord: m.record, longFrames: m.m.frames, longs: m.m.longs });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
  // a short account to read
  const atOnce = (n) => (Number.isFinite(n) ? n : 'all');
  const p = out.phases;
  const line = (k) => p[k] && p[k].timings ? `${k}: checks ${Math.round(p[k].timings.checksMs)} ms, build ${Math.round(p[k].timings.buildMs)} ms, read ${Math.round(p[k].timings.evalMs)} ms; checked ${p[k].checkedAfterMs} ms after, all settled ${p[k].refinedAfterMs} ms after; counts ${JSON.stringify(p[k].counts)}${p[k].timings.checkSteps ? `; the checks' time by step (kernel, of it the kernel's own work, making checks, fits, holds, report): ${['kernel', 'kernelOwn', 'process', 'fits', 'holds', 'report'].map((x) => Math.round(p[k].timings.checkSteps[x] ?? 0)).join(', ')} ms` : ''}` : `${k}: ${JSON.stringify(p[k])}`;
  console.log(`== ${label} ${out.design} on ${out.gpu} (${out.cores} threads, ${out.cpu}), ${out.browser}${kept ? ', kept profile' : ', fresh profile'}${out.uncapped ? ', frames not held to the screen' : ''}${out.floorGloss ? '' : ', no floor mirror (GLOSS=0)'}${out.flat ? (out.flat.startsWith('no ') ? `, ${out.flat}` : `, flat values from the ${out.flat}`) : ''}${process.env.NOCARD ? ', card not timed' : ''}${process.env.HIDE ? `, left out: ${process.env.HIDE}` : ''}${process.env.CLASHSHARE ? `, clash test's share of a frame ${process.env.CLASHSHARE}` : ''}`);
  for (const k of ['open', 'edit one part', 'edit it back', 'edit 14 parts']) if (p[k]) console.log(line(k));
  for (const k of ['orbit', 'section orbit', 'orbit during checks', 'hover', 'move drag', 'turn drag']) if (p[k]) { const { byFrame: _f, traced: _t, ...rest } = p[k]; console.log(`${k}: ${JSON.stringify(rest)}`); }
  for (const k of ['move drag', 'turn drag']) {
    const f = p[k]?.byFrame;
    if (f && !f.error) {
      const { slowest, ...rest } = f;
      console.log(`${k}, frame by frame (gaps over 8.4 ms beside the others; "before": what the view's frame that began each gap drew): ${JSON.stringify(rest)}`);
      console.log(`${k}, the 12 longest gaps (ms; the frame that began it: what it drew, its work, model, overlay, other ms, the card's ms; all callbacks of that frame ms; pointer events handled in the gap ms (how many); the rest of the gap ms; that frame's draws of the model, other passes and the overlay): ${JSON.stringify(slowest)}`);
    } else if (f) console.log(`${k}, frame by frame: ${f.error}`);
    if (p[k]?.traced) console.log(`${k}, traced (ms a gap, of the gaps over 8.4 ms and of the others): ${JSON.stringify(p[k].traced)}`);
  }
  const tv = p.orbit?.view;
  if (tv) {
    const yes = (x) => (x ? 'yes' : 'no');
    console.log(`before turning: the 3D view ${tv.before.asleep ? 'asleep' : `awake (${tv.before.awake?.join('; ') || 'nothing it says'})`}; outlines drawn together ${yes(tv.before.outlinesTogether)}, decorations ${yes(tv.before.decorationsTogether)}. While turning: copies sorted again ${tv.sortsWhileTurning} times, ${tv.drawsAFrame} draws a frame; after: outlines together ${yes(tv.after.outlinesTogether)}, decorations ${yes(tv.after.decorationsTogether)}`);
  }
  console.log('stops of 100 ms or more, by phase: ' + JSON.stringify(stops));
  console.log('graphics card waits of 8 ms or more, by phase: ' + JSON.stringify(waits));
  console.log(`shader links ${out.shaderLinks}${m.builds ? ` (${m.builds.ahead} handed to the card ahead, ${m.builds.late} met at a draw: ${JSON.stringify(m.builds.lateFor)}${m.builds.atOnce ? `; ${atOnce(m.builds.atOnce)} at once${m.builds.atOnceIdle && m.builds.atOnceIdle !== m.builds.atOnce ? ` (${atOnce(m.builds.atOnceIdle)} with the design built and checked)` : ''}, ${m.builds.heldBack} held back for their turn, ${m.builds.mostHeld} at most at one time` : ''})` : ''}, context lost ${out.contextLost}, errors ${JSON.stringify(out.errors)}`);
  if (m.builds && m.builds.waits) console.log(`waits for a shader build at a draw: ${Math.round(m.builds.waitedMs)} ms in all; the last of them: ${JSON.stringify(m.builds.waits)}`);
  if (out.notice) console.log(`the view said it was waiting for the graphics card: ${JSON.stringify(out.notice)} (the phase it ended in, ms it was up, when it went up in ms since the page opened)`);
  // every shader build the card finished: which kinds cost the most, and how the builds went over time
  const built = (m.builds && m.builds.built) || [];
  if (built.length) {
    const kinds = {};
    for (const [what, , ms] of built) { const k = (kinds[what.split(' ').slice(0, what.includes('(') ? 2 : 1).join(' ')] ??= { builds: 0, totalMs: 0, longestMs: 0 }); k.builds++; k.totalMs += ms; k.longestMs = Math.max(k.longestMs, ms); }
    const total = built.reduce((a, b) => a + b[2], 0);
    const waited = built.filter((b) => b[3]);
    const last = (list) => list.reduce((a, b) => Math.max(a, b[1] + b[2]), 0);
    console.log(`shader builds the card finished: ${built.length}, ${Math.round(total / 100) / 10} s of building in all (builds side by side each count in full); ${waited.length} a picture waited for, the last of those done ${Math.round(last(waited) / 100) / 10} s after the page opened, the last of all ${Math.round(last(built) / 100) / 10} s after`);
    console.log('by kind of shader (builds, s in all, longest s): ' + Object.entries(kinds).sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, 24).map(([k, v]) => `${k}: ${v.builds}, ${Math.round(v.totalMs / 100) / 10}, ${Math.round(v.longestMs / 100) / 10}`).join(' | '));
    console.log('the 30 that took longest (what, sent at ms, took ms, a picture waited, what asked for it): ' + JSON.stringify(built.slice().sort((a, b) => b[2] - a[2]).slice(0, 30)));
  }
  if (m.record) console.log(m.record.split('\n').slice(0, 45).join('\n'));
  // the longest frames, with what ran in each
  const longest = m.m.frames.slice().sort((a, b) => b[1] - a[1]).slice(0, 30).sort((a, b) => a[0] - b[0]);
  if (longest.length) console.log('the 30 longest frames (s, ms, phase: what ran):\n' + longest.map(([at, ms, ph, scripts]) => `  ${(at / 1000).toFixed(1)} s  ${ms} ms  ${ph}: ${scripts.join('; ') || 'no script'}`).join('\n'));
  for (const text of profiled) console.log(text);
  // leave nothing behind in a kept profile
  await page.evaluate(async () => { const { P } = window.__kerfDbg; try { await P.closeProject(); await P.deleteProject(window.__project); } catch {} }).catch(() => {});
  await ctx.close();
  if (browser) await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
