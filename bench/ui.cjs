// Kerf's interface on this computer's own graphics card, against stage 3's targets: any panel open in 50 ms or less,
// the command bar answering each keystroke within one frame, and every animation at 120 frames a second.
//   node bench/ui.cjs <url> <design.kerf> <out.json> [label]
// The url is a production build with bench/hook.cjs in it (as for measure.cjs). It opens the design and waits until
// it is checked, its cables are routed and checked, and it rests, then opens each of the dock's panels by its tab
// (from another one already open, so each is its first opening), opens the settings, then the command bar, and types
// into it letter by letter. For each input:
//   next paint  the browser's own time from the input to the first frame shown after it (Event Timing; it counts in
//               8 ms steps and says nothing under 16 ms, shown as "< 16")
//   first, all  from the input to the end of the frame that showed the page's first and its last change for it
//               (rows put in bit by bit included)
//   frames      the browser's own account of each frame (its pipeline reporter, from a trace) while an animation
//               ran: how many were shown and dropped, and the longest gap between two shown
//   stops       frames of 50 ms or more on the page's main thread (long animation frames)
// UNCAPPED=1: frames not held to the screen (as measure.cjs), so how long a frame really takes shows; held to the
// screen, a dropped frame is one the screen missed. PROFILE=<folder>: a kept browser profile, as measure.cjs.
// TABS=<id,...>: which panels (the dock's own ids, its data-tab; all it shows by default). WORDS=<word,...>: what is
// typed into the command bar. TRACE=0: no traces (no frame counts). NOGL=1 (not on Windows): no graphics card at all,
// to try the script out where there is none (the 3D view stays empty). CPUPROFILE=<what,...>: a CPU profile of the page
// while each of these opens (a panel's id, settings, commandbar), or over all the command bar's keys (keys): saved
// beside the results, and put after them by function, with its longest stretches of STRETCH ms or more (30 here).
// KEYTRACE=1: a trace over all the command bar's keys, and where the page's threads spent their time in it, by name,
// a key (script, the browser laying out, painting and layering the page, the graphics card's threads). PANELTRACE=1:
// the same for each panel, the settings and the command bar opening, from the click (or key) to the commit of the
// first frame after it. REFINING=1 (a hooked build): each panel clicked open and each word typed while the 3D view
// makes its picture finer, as after a change: its picture is started again 0.4 s before.
const find = (name) => { try { return require(name); } catch { try { return require(require.resolve(name, { paths: [process.cwd()] })); } catch { return null; } } };
const pw = find('playwright-core') ?? find('playwright');
if (!pw) { console.error('playwright-core is not installed here: run this from a folder that has it (npm i playwright-core)'); process.exit(1); }
const { chromium } = pw;
const fs = require('fs');
const path = require('path');
const { whyAwake } = require('./awake.cjs');
const { busiest, busyEvents, busyOf, keyWindows } = require('./profile.cjs');
const causes = require('./causes.cjs');

const [url, file, outFile, label = ''] = process.argv.slice(2);
if (!url || !file || !outFile) { console.error('usage: node bench/ui.cjs <url> <design.kerf> <out.json> [label]'); process.exit(1); }
const WIN = process.platform === 'win32';
/** one frame at 120 a second, ms */
const FRAME = 1000 / 120;
/** a longer gap between two animated frames than this is two animations, not a stall (a stall shows as a stop) */
const SAME_ANIMATION_MS = 250;
const WORDS = (process.env.WORDS || 'motor,battery,checks').split(',').map((w) => w.trim()).filter(Boolean);
const TRACING = process.env.TRACE !== '0';
const PANELTRACE = process.env.PANELTRACE === '1';
const TO_PROFILE = new Set((process.env.CPUPROFILE || '').split(',').map((s) => s.trim()).filter(Boolean));
const REFINING = process.env.REFINING === '1';
/** CAUSES=<panel ids>|all: under each of those panels, each time the 3D view's picture started again from its click to 2 s after, and why (causes.cjs) */
const CAUSES = new Set((process.env.CAUSES || '').split(',').map((s) => s.trim()).filter(Boolean));
/** REFINING: how long before each panel's click and each word the 3D view's picture is started again, ms */
const REFINE_LEAD_MS = 400;

/** The page's frames in a trace: each one the compositor began, whether it was shown or dropped, whether an
 * animation ran in it, and when it reached the screen (ms, the trace's clock). Only the busiest renderer's. */
function framesOf(raw) {
  const parsed = JSON.parse(raw);
  const events = Array.isArray(parsed) ? parsed : parsed.traceEvents;
  const renderers = new Set(events.filter((e) => e.ph === 'M' && e.name === 'process_name' && /renderer/i.test(e.args?.name ?? '')).map((e) => e.pid));
  const reports = events.filter((e) => e.name === 'PipelineReporter' && (e.ph === 'b' || e.ph === 'e') && (!renderers.size || renderers.has(e.pid)));
  const count = new Map();
  for (const e of reports) count.set(e.pid, (count.get(e.pid) || 0) + 1);
  const pid = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const open = new Map();
  const frames = [];
  for (const e of reports.filter((e) => e.pid === pid).sort((a, b) => a.ts - b.ts)) {
    const id = String(e.id2?.local ?? e.id2?.global ?? e.id);
    if (e.ph === 'b') open.set(id, e);
    else if (open.has(id)) {
      const b = open.get(id);
      open.delete(id);
      const r = b.args?.frame_reporter;
      if (r) frames.push({ end: e.ts / 1000, state: r.state, anim: !!(r.has_compositor_animation || r.has_main_animation) });
    }
  }
  return frames;
}

/**
 * Of the frames while animations ran: shown, dropped, and the gaps between two shown (ms). Frames not held to the
 * screen (UNCAPPED) are begun far more often than any screen shows them, so "dropped" means nothing there: null.
 */
function animation(frames) {
  const anim = frames.filter((f) => f.anim);
  const shown = anim.filter((f) => /PRESENTED/.test(f.state)).sort((a, b) => a.end - b.end);
  const gaps = [];
  for (let i = 1; i < shown.length; i++) {
    const g = shown[i].end - shown[i - 1].end;
    if (g <= SAME_ANIMATION_MS) gaps.push(g);
  }
  return { shown: shown.length, dropped: process.env.UNCAPPED ? null : anim.filter((f) => /DROPPED/.test(f.state)).length, longestGap: gaps.length ? +Math.max(...gaps).toFixed(1) : null, overFrame: gaps.filter((g) => g > FRAME + 0.5).length, gaps: gaps.length };
}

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

(async () => {
  const src = fs.readFileSync(file, 'utf8');
  const launch = WIN
    ? { channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist', '--force_high_performance_gpu', '--window-size=1650,1040'] }
    : { args: process.env.NOGL ? ['--disable-gpu', '--disable-webgl', '--disable-webgl2', '--disable-3d-apis'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] };
  if (process.env.UNCAPPED) launch.args.push('--disable-gpu-vsync', '--disable-frame-rate-limit');
  const size = { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 };
  const kept = process.env.PROFILE;
  const browser = kept ? null : await chromium.launch(launch);
  const ctx = kept ? await chromium.launchPersistentContext(kept, { ...launch, ...size }) : await browser.newContext(size);
  await ctx.addInitScript(() => {
    try { if (!localStorage.getItem('kerf.settings.v1')) localStorage.setItem('kerf.settings.v1', JSON.stringify({ onboarded: true, termsAccepted: '2026-10-draft-2' })); } catch {}
    const u = (window.__ui = { inputs: [], ev: [], loaf: [], t0: 0, inputAt: 0, shown: [], lastMut: 0, pending: 0 });
    u.reset = () => { u.inputs = []; u.ev = []; u.loaf = []; u.inputAt = 0; u.shown = []; u.lastMut = 0; u.t0 = performance.now(); };
    // a change shows in the frame after it: the frame after that one starts once it is drawn (when the change was made,
    // and when it was shown)
    const shown = (at) => {
      u.pending++;
      requestAnimationFrame(() => requestAnimationFrame((ts) => { u.pending--; u.shown.push([at, ts]); }));
    };
    const watch = () => new MutationObserver((recs) => {
      // (style alone: animations that set it)
      for (const r of recs) if (!(r.type === 'attributes' && r.attributeName === 'style')) {
        const now = performance.now();
        // a change made before the input is not its doing (counted, it made "first" come before the input)
        if (now < (u.inputAt || u.t0)) return;
        u.lastMut = now;
        shown(now);
        return;
      }
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    if (document.documentElement) watch();
    else document.addEventListener('DOMContentLoaded', watch);
    for (const type of ['pointerdown', 'keydown'])
      addEventListener(type, (e) => {
        u.inputs.push([type, e.timeStamp, e.key || '']);
        if (e.timeStamp >= u.t0) u.inputAt = e.timeStamp;
      }, true);
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) u.ev.push([e.name, e.startTime, e.duration]); }).observe({ type: 'event', durationThreshold: 16, buffered: true }); } catch {}
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) u.loaf.push([e.startTime, e.duration]); }).observe({ type: 'long-animation-frame', buffered: true }); } catch {}
  });
  const page = kept ? (ctx.pages()[0] ?? (await ctx.newPage())) : await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + String(e).slice(0, 300)));
  page.on('crash', () => errs.push('PAGE CRASHED'));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(`error: ${m.text().slice(0, 300)}`); });
  page.setDefaultTimeout(600_000);
  const started = Date.now();
  const at = () => `${Math.round((Date.now() - started) / 1000)} s`;
  await page.goto(url);
  await until(page, () => document.querySelector('#root')?.children.length > 0 && !!window.__kerfDbg, null, { timeout: 180000 });
  const out = { label, url, design: path.basename(file), when: new Date().toISOString(), cpu: require('os').cpus()[0].model, threads: require('os').cpus().length, keptProfile: !!kept, uncapped: !!process.env.UNCAPPED };
  out.gpu = await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'no webgl2'; });
  out.browser = (browser ?? ctx.browser())?.version() || (await page.evaluate(() => (/Edg\/[\d.]+|Chrome\/[\d.]+/.exec(navigator.userAgent) ?? [''])[0]));
  // a kept profile opens the design it had open last: not that one
  await page.evaluate(async () => { const { P, Set } = window.__kerfDbg; if (P.useProject.getState().current) await P.closeProject(); Set.updateSettings({ photoreal: false }); });
  await page.evaluate(async (src) => {
    const { P, E } = window.__kerfDbg;
    const p = await P.createProject('blank', 'interface timing', src);
    window.__project = p.id;
    await P.openProject(p.id);
    await E.whenChecked(1_800_000);
    if (E.whenRefined) await E.whenRefined(1_800_000);
    // the cables routed and checked as well (the robot dog's come in about 45 s after it opens on dan's PC): the wiring
    // panel opened before them, as in round 13, timed their answer coming in and every cable made from nothing
    const W = window.__kerfDbg.W;
    if (W?.whenWiringChecked) await W.whenWiringChecked(E.useDesign.getState().model, 1_800_000);
  }, src);
  console.log(`opened and checked, cables in, at ${at()}`);
  // at rest: nothing changed on the page for 3 s and the 3D view asleep (or 2 minutes)
  const rest = await page.evaluate(async () => {
    const u = window.__ui;
    const t0 = performance.now();
    while (performance.now() - t0 < 120_000) {
      const v = window.__kerfViewport;
      if (performance.now() - u.lastMut > 3000 && (!v || v.sleeping)) break;
      await new Promise((ok) => setTimeout(ok, 250));
    }
    return { waitedMs: Math.round(performance.now() - t0), asleep: !!window.__kerfViewport?.sleeping };
  });
  // still awake: what for
  if (!rest.asleep) rest.awake = await page.evaluate(whyAwake);
  out.rest = rest;
  console.log(`at rest at ${at()}: ${JSON.stringify(rest)}`);

  const cdp = TRACING || PANELTRACE ? await ctx.newCDPSession(page) : null;
  // (PANELTRACE: with where the page's threads spent their time)
  const traceStart = async () => {
    if (!cdp) return;
    const busy = PANELTRACE ? ['toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'gpu', 'viz'] : [];
    await cdp.send('Tracing.start', { traceConfig: { includedCategories: ['-*', 'disabled-by-default-devtools.timeline.frame', ...busy], recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
  };
  /** the frames shown, and with PANELTRACE where the threads' time went from the input of `type` to its first commit */
  const traceEnd = async (type) => {
    if (!cdp) return null;
    const done = new Promise((ok) => cdp.once('Tracing.tracingComplete', ok));
    await cdp.send('Tracing.end');
    const { stream } = await done;
    const parts = [];
    for (;;) {
      const c = await cdp.send('IO.read', { handle: stream, size: 1 << 22 });
      parts.push(c.base64Encoded ? Buffer.from(c.data, 'base64').toString() : c.data);
      if (c.eof) break;
    }
    await cdp.send('IO.close', { handle: stream });
    const text = parts.join('');
    const frames = TRACING ? framesOf(text) : null;
    if (!PANELTRACE) return { frames };
    const { events, read } = busyEvents();
    read(text);
    const windows = keyWindows(events, 'kerf-panel', type);
    return { frames, busy: windows.length ? { toCommitMs: +((windows[0][1] - windows[0][0]) / 1000).toFixed(1), ...busyOf(events, 0, windows.slice(0, 1)) } : null };
  };
  // CPUPROFILE: a profile of the page over one input (or all the keys), as text after the account
  const profiled = [];
  let prof = null;
  const profileStart = async (what) => {
    if (!TO_PROFILE.has(what)) return null;
    prof ??= await ctx.newCDPSession(page);
    await prof.send('Profiler.enable');
    await prof.send('Profiler.setSamplingInterval', { interval: 200 });
    await prof.send('Profiler.start');
    return what;
  };
  const profileEnd = async (what) => {
    if (!what) return;
    const { profile } = await prof.send('Profiler.stop');
    const to = outFile.replace(/\.json$/, '') + '.' + what.replace(/\W+/g, '-') + '.cpuprofile';
    fs.writeFileSync(to, JSON.stringify(profile));
    profiled.push(`CPU profile of ${what} (${to}):\n` + busiest(profile, +(process.env.STRETCH || 30)));
  };
  /** until nothing on the page has changed for `quiet` ms, at least `min` ms after the input (or 8 s) */
  const settle = (quiet, min) => page.evaluate(async ({ quiet, min }) => {
    const u = window.__ui;
    for (;;) {
      const now = performance.now();
      if ((now - u.t0 >= min && now - Math.max(u.lastMut, u.t0) >= quiet && !u.pending) || now - u.t0 > 8000) break;
      await new Promise((ok) => setTimeout(ok, 20));
    }
  }, { quiet, min });
  const read = () => page.evaluate(() => {
    const u = window.__ui;
    // the key itself (Control+k: the k), or the press of the button
    const keys = u.inputs.filter((i) => i[0] === 'keydown');
    const input = keys.length ? keys[keys.length - 1] : u.inputs[0] ?? null;
    const t = input ? input[1] : u.t0;
    const names = ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup', 'keypress'];
    const ev = u.ev.filter((e) => e[1] >= t - 1 && names.includes(e[0]));
    const loaf = u.loaf.filter((l) => l[0] + l[1] >= t);
    const r = (x) => Math.round(x * 10) / 10;
    // (changes made since the input: one made before it, the page still busy with the last, is not its doing and made
    // "first" come before it)
    const shown = u.shown.filter(([at, ts]) => at >= t && ts >= t).map((s) => s[1]);
    return {
      input: input ? input[0] : null,
      nextPaint: ev.length ? Math.max(...ev.map((e) => e[2])) : null,
      first: shown.length ? r(Math.min(...shown) - t) : null,
      all: shown.length ? r(Math.max(...shown) - t) : null,
      stops: loaf.length,
      longestStop: loaf.length ? Math.round(Math.max(...loaf.map((l) => l[1]))) : null,
    };
  });
  /** REFINING: the 3D view's picture started again, as after a change, a moment before an input */
  const refine = async () => {
    if (!REFINING) return;
    await page.evaluate(async (lead) => {
      const v = window.__kerfViewport;
      if (!v) return;
      v.changed = true;
      v.wake();
      await new Promise((ok) => setTimeout(ok, lead));
    }, REFINE_LEAD_MS);
  };
  /** one input, timed: `act` does it (`profile`: what to call it for CPUPROFILE; `type`: the input's event, for PANELTRACE) */
  const measure = async (act, { quiet = 500, min = 1200, trace = true, profile = '', type = 'click' } = {}) => {
    if (trace) await traceStart();
    const profiling = profile ? await profileStart(profile) : null;
    await page.evaluate(() => window.__ui.reset());
    // (marked in the trace: where this input's own work starts)
    if (trace && PANELTRACE) await page.evaluate(() => console.timeStamp('kerf-panel'));
    await act();
    await settle(quiet, min);
    const m = await read();
    await profileEnd(profiling);
    const traced = trace ? await traceEnd(type) : null;
    if (traced?.frames) m.frames = animation(traced.frames);
    if (traced?.busy) m.busy = traced.busy;
    return m;
  };

  // the dock's panels
  const tabs = await page.evaluate(() => [...document.querySelectorAll('.dock [data-tab]')].map((b) => b.getAttribute('data-tab')));
  const want = process.env.TABS ? process.env.TABS.split(',').map((s) => s.trim()) : tabs;
  out.panels = [];
  for (const id of want) {
    if (!tabs.includes(id)) { console.log(`no ${id} tab on this design`); continue; }
    // from another open panel
    const from = await page.evaluate((id) => {
      const act = document.querySelector('.dock .tab.active')?.getAttribute('data-tab');
      const all = [...document.querySelectorAll('.dock [data-tab]')].map((b) => b.getAttribute('data-tab'));
      return ['overview', 'bom', ...all].find((t) => t !== id && t !== act && all.includes(t));
    }, id);
    if (from) {
      await page.click(`.dock [data-tab="${from}"]`);
      await page.evaluate(() => window.__ui.reset());
      await settle(800, 1000);
    }
    await refine();
    const watched = CAUSES.has(id) || CAUSES.has('all');
    if (watched) await page.evaluate(causes.install);
    const t0 = await page.evaluate(() => performance.now());
    const m = await measure(() => page.click(`.dock [data-tab="${id}"]`), { profile: id });
    if (watched) m.causes = causes.text(await page.evaluate(() => window.__causes), t0, 2000);
    out.panels.push({ id, from, ...m });
    console.log(`panel ${id} at ${at()}`);
  }

  // the settings
  const settingsBtn = await page.$('[aria-label="Settings"]');
  if (settingsBtn) {
    out.settings = await measure(() => page.click('[aria-label="Settings"]'), { profile: 'settings' });
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__ui.reset());
    await settle(800, 1000);
  }

  // the command bar: opened, then typed into a letter at a time
  out.commandBar = await measure(() => page.keyboard.press('Control+k'), { profile: 'commandbar', type: 'keydown' });
  if (!(await page.$('.find input'))) {
    await page.evaluate(() => window.__kerfDbg.Ui.openFind?.());
    await page.waitForSelector('.find input', { timeout: 5000 }).catch(() => {});
    out.commandBar.openedBy = 'code (Ctrl+K did not open it)';
  }
  out.keys = [];
  if (await page.$('.find input')) {
    await page.focus('.find input');
    const profiling = await profileStart('keys');
    // KEYTRACE=1: where the keys' time went on the page's threads
    const keyTrace = process.env.KEYTRACE === '1' ? await ctx.newCDPSession(page) : null;
    if (keyTrace) await keyTrace.send('Tracing.start', { traceConfig: { includedCategories: ['-*', 'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'gpu', 'viz'], recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
    for (const word of WORDS) {
      await refine();
      for (const ch of word) {
        // (marked in the trace: where this key's own work starts)
        if (keyTrace) await page.evaluate(() => console.timeStamp('kerf-key'));
        const m = await measure(() => page.keyboard.press(ch), { quiet: 120, min: 60, trace: false });
        out.keys.push({ word, key: ch, ...m, rows: await page.evaluate(() => document.querySelectorAll('.find-row').length) });
        await page.waitForTimeout(80);
      }
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');
      await page.evaluate(() => window.__ui.reset());
      await settle(300, 300);
    }
    await profileEnd(profiling);
    if (keyTrace) {
      const done = new Promise((ok) => keyTrace.once('Tracing.tracingComplete', ok));
      await keyTrace.send('Tracing.end');
      const { stream } = await done;
      const { events, read } = busyEvents();
      for (;;) {
        const c = await keyTrace.send('IO.read', { handle: stream, size: 1 << 22 });
        read(c.base64Encoded ? Buffer.from(c.data, 'base64').toString() : c.data);
        if (c.eof) break;
      }
      await keyTrace.send('IO.close', { handle: stream });
      out.keysBusy = busyOf(events, out.keys.length);
      // each typed key alone, from its keydown to the commit of its first frame
      const windows = keyWindows(events);
      out.keysFirstBusy = windows.length ? { keys: windows.length, toCommitMs: windows.map(([a, b]) => +((b - a) / 1000).toFixed(1)), ...busyOf(events, 0, windows) } : null;
    }
    await page.keyboard.press('Escape');
  }
  out.errors = errs.slice(0, 20);
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1));

  // a short account to read
  const ms = (x) => (x === null || x === undefined ? '-' : `${x} ms`);
  const paint = (x) => (x === null ? '< 16 ms' : `${x} ms`);
  const frames = (f) => (!f ? '-' : f.shown || f.dropped ? `${f.shown} shown${f.dropped === null ? '' : `, ${f.dropped} dropped`}, longest gap ${ms(f.longestGap)}` : 'no animation');
  const row = (name, m) => `  ${name.padEnd(14)} next paint ${paint(m.nextPaint).padStart(8)}   first ${ms(m.first).padStart(9)}   all ${ms(m.all).padStart(9)}   frames: ${frames(m.frames)}${m.stops ? `   stops: ${m.stops}, longest ${m.longestStop} ms` : ''}`;
  console.log(`== ${label} ${out.design} on ${out.gpu} (${out.threads} threads, ${out.cpu}), ${out.browser}${kept ? ', kept profile' : ', fresh profile'}${out.uncapped ? ', frames not held to the screen' : ''}`);
  console.log(`before: ${out.rest.asleep ? `the 3D view asleep ${(out.rest.waitedMs / 1000).toFixed(1)} s after the design was checked` : `the 3D view still awake ${(out.rest.waitedMs / 1000).toFixed(0)} s after the design was checked: ${out.rest.awake?.join('; ') || 'nothing it says'}`}`);
  if (REFINING) console.log(`each panel clicked open and each word typed while the 3D view makes its picture finer: started again ${REFINE_LEAD_MS} ms before, as after a change`);
  console.log('panels, clicked open from another (plan: open in 50 ms or less):');
  // PANELTRACE: where the time from the input to its first frame went
  const busyRow = (m) => {
    if (!m.busy) return;
    const b = m.busy;
    console.log(`    traced, from the input to the commit of its first frame: ${b.toCommitMs} ms`);
    for (const n of ['CrRendererMain', 'CrGpuMain', 'VizCompositorThread']) if (b[n]) console.log(`      ${n} busy ${b[n].busyMsAFrame} ms; by name ${JSON.stringify(b[n].byName)}`);
    const m0 = b.CrRendererMain;
    if (m0?.styles) console.log(`      styles worked out (elements, ms): ${JSON.stringify(m0.styles)}; layouts (objects laid out, of the page's, ms): ${JSON.stringify(m0.layouts)}`);
  };
  for (const p of out.panels) {
    console.log(row(p.id, p));
    busyRow(p);
    if (p.causes) console.log(`    the 3D view's picture started again (ms after the click: by what; what was marked changed since, and by whom):\n${p.causes.replace(/^/gm, '  ')}`);
  }
  if (out.settings) {
    console.log(row('settings', out.settings));
    busyRow(out.settings);
  }
  console.log(row('command bar', out.commandBar) + (out.commandBar.openedBy ? ` (opened by ${out.commandBar.openedBy})` : ''));
  busyRow(out.commandBar);
  if (out.keys.length) {
    const all = out.keys.map((k) => k.all).filter((x) => x !== null).sort((a, b) => a - b);
    const q = (f) => all[Math.min(all.length - 1, Math.floor(all.length * f))];
    const first = out.keys.map((k) => k.first).filter((x) => x !== null).sort((a, b) => a - b);
    const fq = (f) => (first.length ? first[Math.min(first.length - 1, Math.floor(first.length * f))] : null);
    console.log(`command bar keys (plan: each within one frame; one frame at 120 a second is ${FRAME.toFixed(1)} ms): ${out.keys.length} typed, first shown: median ${ms(fq(0.5))}, longest ${ms(fq(1))}; all in: median ${ms(q(0.5))}, longest ${ms(q(1))}; next paint over 16 ms: ${out.keys.filter((k) => k.nextPaint !== null).length}`);
    for (const w of WORDS) console.log(`  ${w}: ${out.keys.filter((k) => k.word === w).map((k) => `${k.key} ${k.first ?? '-'}/${k.all ?? '-'}${k.nextPaint !== null ? ` (paint ${k.nextPaint})` : ''}`).join(', ')}  [${out.keys.filter((k) => k.word === w).map((k) => k.rows).join(' ')} rows] (first shown/all in, ms)`);
    if (out.keysFirstBusy) {
      const f = out.keysFirstBusy;
      const t = f.toCommitMs.slice().sort((a, b) => a - b);
      console.log(`  traced, each key from its keydown to the commit of its first frame (${f.keys} keys): median ${t[Math.floor(t.length / 2)]} ms, longest ${t[t.length - 1]} ms (${f.toCommitMs.join(' ')})`);
      for (const n of ['CrRendererMain', 'CrGpuMain', 'VizCompositorThread']) if (f[n]) console.log(`    ${n} busy ${f[n].busyMsAFrame} ms a key; by name ${JSON.stringify(f[n].byName)}`);
    }
    // (each key's share of everything over the keys, the waits between them included)
    if (out.keysBusy) for (const [thread, b] of Object.entries(out.keysBusy)) console.log(`  traced over all the typing (the clearing between words too), a key: ${thread} busy ${b.busyMsAFrame} ms; by name ${JSON.stringify(b.byName)}`);
  }
  const timed = [...out.panels, ...(out.settings ? [out.settings] : []), out.commandBar];
  const slow = timed.slice().sort((a, b) => (b.all ?? 0) - (a.all ?? 0))[0];
  if (slow) console.log(`slowest to open: ${slow.id ?? (slow === out.settings ? 'settings' : 'command bar')}, all in ${ms(slow.all)}, next paint ${paint(slow.nextPaint)}`);
  const f = timed.map((m) => m.frames).filter(Boolean);
  if (f.length) console.log(`animations (plan: 120 frames a second, a gap of ${FRAME.toFixed(1)} ms or less): ${f.reduce((a, x) => a + x.shown, 0)} frames shown, ${process.env.UNCAPPED ? 'dropped not counted (frames not held to the screen)' : `${f.reduce((a, x) => a + x.dropped, 0)} dropped`}, ${f.reduce((a, x) => a + x.overFrame, 0)} of ${f.reduce((a, x) => a + x.gaps, 0)} gaps longer, the longest ${ms(Math.max(0, ...f.map((x) => x.longestGap ?? 0)))}`);
  if (errs.length) console.log(`errors: ${JSON.stringify(errs.slice(0, 10))}`);
  for (const text of profiled) console.log(text);
  await page.evaluate(async () => { const { P } = window.__kerfDbg; try { await P.closeProject(); await P.deleteProject(window.__project); } catch {} }).catch(() => {});
  await ctx.close();
  if (browser) await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
