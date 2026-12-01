// Times the photoreal view on this computer's graphics card, and how soon its picture is clean. It opens a design in a
// production build of the app (hooked first: hook.cjs), pins the 3D view at a size (2560 x 1440 by default) and a
// camera, and lets it rest until the path tracer has been made ahead of time and, as for anyone who has used photoreal
// in the last 30 days, has taken in the model (its BVH built), as it is in the app. Then:
//  1. it switches photoreal on with the view's own button and writes down when each sample came in, what the view
//     did on the way (the scene copied in, its BVH built, the first sample) and every stop of the page, until the
//     picture is finished (512 samples at the app's own quality);
//  2. it switches photoreal off and on again (the tracer is kept warm in between, as in the app) and holds the tracer
//     at 0, 1, 2, 4, ... samples, taking a picture of what is on the screen at each, up to the finished picture;
//  3. it scores each picture against the finished one by FLIP (tests/looks/flip.mjs).
// Clean is the first picture within 0.02 of the finished one (the picture tests' limit for two pictures that look the
// same); its time is when the first run had that many samples on the screen.
//   node photoreal.cjs <url> <design.kerf> <out prefix> [label]
// SIZE=<w>x<h> (2560x1440). CAMERA=<file.json> ({ pos, up, target, fov }; by default <design>.camera.json beside the
// design, if there is one, else the view's own). PROFILE=<folder> as in measure.cjs. PICTURES=0 leaves out 2 and 3.
// QUALITY=draft|balanced|high: the view's quality setting for the run (the person's own otherwise: balanced unless
// changed, which traces 512 samples). MAX=<n>: count the picture finished at n samples (a quick try on software
// graphics, where every sample takes seconds). FIRST=1: as someone switching photoreal on for the first time (the
// model is taken in when it is switched on, not ahead). The page's stops while it rested before switching on are
// given too; CPUPROFILE=rest: a CPU profile of that rest (where the tracer is made and takes the model in), saved
// beside the results and put after them by function, with its stretches of STRETCH ms or more (50 here);
// CPUPROFILE=on: one of the first ONSECS seconds (8) after switching on. Both: CPUPROFILE=rest,on. CAUSES=1: each time
// the live view's picture started again in those seconds, and why (causes.cjs). GPUTRACE=1: a trace of those seconds
// with the graphics process in it, and for each long task of the page where its time and the graphics process's went.
// On Windows it drives the installed Microsoft Edge in a window, as measure.cjs does; leave the window alone.
const find = (name) => { try { return require(name); } catch { try { return require(require.resolve(name, { paths: [process.cwd()] })); } catch { return null; } } };
const pw = find('playwright-core') ?? find('playwright');
if (!pw) { console.error('playwright-core is not installed here: run this from a folder that has it (npm i playwright-core)'); process.exit(1); }
const { chromium } = pw;
const fs = require('fs');
const { whyAwake } = require('./awake.cjs');
const { busiest, GPU_CATEGORIES, gpuWaits } = require('./profile.cjs');
const causes = require('./causes.cjs');
const path = require('path');
const zlib = require('zlib');
const { pathToFileURL } = require('url');

const [url, file, out, label = ''] = process.argv.slice(2);
if (!url || !file || !out) { console.error('usage: node photoreal.cjs <url> <design.kerf> <out prefix> [label]'); process.exit(1); }
const WIN = process.platform === 'win32';
const [W, H] = (process.env.SIZE || '2560x1440').split('x').map(Number);
/** FLIP from the finished picture at which a picture counts as clean (and a stricter one) */
const CLEAN = [0.02, 0.01];

/** A PNG as Chromium writes a screenshot (8 bits a channel, RGB or RGBA, not interlaced): sRGB 0..1, 3 floats a pixel. */
function readPng(buf) {
  let o = 8, w = 0, h = 0, type = 0;
  const data = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const kind = buf.toString('latin1', o + 4, o + 8);
    const body = buf.subarray(o + 8, o + 8 + len);
    if (kind === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error('readPng: only 8 bits a channel, not interlaced');
      type = body[9];
    } else if (kind === 'IDAT') data.push(body);
    else if (kind === 'IEND') break;
    o += 12 + len;
  }
  const ch = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!ch) throw new Error(`readPng: colour type ${type}`);
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = w * ch;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const s = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[row + x - ch] : 0;
      const b = y ? px[row - stride + x] : 0;
      const c = x >= ch && y ? px[row - stride + x - ch] : 0;
      let v = raw[s + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[row + x] = v;
    }
  }
  const rgb = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = px[i * ch + k] / 255;
  return { w, h, rgb };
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
  const camFile = process.env.CAMERA || file.replace(/\.kerf$/, '.camera.json');
  const cam = fs.existsSync(camFile) ? JSON.parse(fs.readFileSync(camFile, 'utf8')) : null;
  const launch = WIN
    ? { channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist', '--force_high_performance_gpu'] }
    : { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] };
  // (the page no smaller than a laptop's, so the app is laid out as usual under the pinned view)
  const size = { viewport: { width: Math.max(W, 1280), height: Math.max(H, 800) }, deviceScaleFactor: 1 };
  const kept = process.env.PROFILE;
  const browser = kept ? null : await chromium.launch(launch);
  const ctx = kept ? await chromium.launchPersistentContext(kept, { ...launch, ...size }) : await browser.newContext(size);
  await ctx.addInitScript(([soft, first]) => {
    try {
      if (!localStorage.getItem('kerf.settings.v1')) localStorage.setItem('kerf.settings.v1', JSON.stringify({ onboarded: true, termsAccepted: '2026-10-draft-2' }));
      // software graphics (a test in the cloud): the view path traces only when told it may
      if (soft) localStorage.setItem('kerf.photoreal.software', 'allow');
      // someone who has used photoreal lately: the view keeps its scene ready at rest (or not: FIRST=1)
      if (first) localStorage.removeItem('kerf.photoreal.used');
      else localStorage.setItem('kerf.photoreal.used', String(Date.now()));
    } catch {}
    // every stop of the page of 50 ms or more: [ms since the page opened, ms]; and each frame of 50 ms or more with what
    // ran in it: [ms since the page opened, ms, of it from the start of drawing, its longest scripts]
    const M = (window.__m = { longs: [], frames: [] });
    try {
      new PerformanceObserver((l) => { for (const e of l.getEntries()) M.longs.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) {
          if (e.duration < 50 || M.frames.length >= 400) continue;
          const ran = [...(e.scripts || [])].sort((a, b) => b.duration - a.duration).slice(0, 3);
          const what = ran.map((x) => `${x.invoker || x.invokerType} ${x.sourceFunctionName || '?'}@${(x.sourceURL || '').split('/').pop()}:${x.sourceCharPosition} ${Math.round(x.duration)} ms`).join('; ');
          // and Kerf's own named work in it (app/stalls: during, noteWork), the names readable in a build as shipped too
          const named = (window.__kerfDbg?.St?.workIn?.(e.startTime, e.startTime + e.duration) ?? []).slice(0, 4).map((w) => `${w.name} ${w.ms} ms`).join('; ');
          M.frames.push([Math.round(e.startTime), Math.round(e.duration), e.renderStart ? Math.round(e.startTime + e.duration - e.renderStart) : 0, what, named]);
        }
      }).observe({ type: 'long-animation-frame', buffered: true });
    } catch {}
  }, [!WIN, process.env.FIRST === '1']);
  const page = kept ? (ctx.pages()[0] ?? (await ctx.newPage())) : await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + String(e).slice(0, 300)));
  page.on('crash', () => errs.push('PAGE CRASHED'));
  page.on('console', (m) => { if (m.type() === 'error' || /Photoreal/.test(m.text())) errs.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
  page.setDefaultTimeout(3_600_000);
  const started = Date.now();
  const at = () => `${Math.round((Date.now() - started) / 1000)} s`;
  await page.goto(url);
  await until(page, () => document.querySelector('#root')?.children.length > 0 && !!window.__kerfDbg, null, { timeout: 180000 });
  const res = { label, url, design: path.basename(file), when: new Date().toISOString(), size: [W, H], cpu: require('os').cpus()[0].model, threads: require('os').cpus().length, keptProfile: !!kept };
  res.gpu = await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'no webgl2'; });
  res.browser = (browser ?? ctx.browser())?.version() || (await page.evaluate(() => (/Edg\/[\d.]+|Chrome\/[\d.]+/.exec(navigator.userAgent) ?? [''])[0]));
  // a kept profile opens the design it had open last, perhaps with photoreal on: neither
  const quality = await page.evaluate(async (q) => {
    const { P, Set } = window.__kerfDbg;
    if (P.useProject.getState().current) await P.closeProject();
    const was = Set.getSettings ? Set.getSettings().quality : Set.useSettings?.getState?.().quality;
    Set.updateSettings({ photoreal: false, ...(q ? { quality: q } : {}) });
    return was;
  }, process.env.QUALITY || '');
  await page.waitForTimeout(1000);

  // the design, built and checked, every part drawn with its rounded edges
  await page.evaluate(async (src) => {
    const { P, E } = window.__kerfDbg;
    const p = await P.createProject('blank', 'photoreal timing', src);
    window.__project = p.id;
    await P.openProject(p.id);
    await E.whenChecked(1_800_000);
    await E.whenRefined(1_800_000);
  }, src);
  if (!(await page.evaluate(() => !!window.__kerfViewport))) {
    console.error('The build has no window.__kerfViewport: hook it with this bench/hook.cjs (it puts the 3D view there) and build again.');
    process.exit(1);
  }
  await until(page, () => window.__kerfViewport.parts.size > 0, null, { timeout: 600000, every: 500 });
  console.log(`opened and checked at ${at()}`);
  // the view's box pinned at the size wanted, at the top left, with everything else in it hidden
  await page.evaluate(([w, h]) => {
    const v = window.__kerfViewport;
    v.container.setAttribute('data-bench-host', '');
    v.renderer.domElement.setAttribute('data-bench-main', '');
    v.container.style.cssText += `;position:fixed !important;left:0 !important;top:0 !important;width:${w}px !important;height:${h}px !important;z-index:2147483000 !important;`;
    const st = document.createElement('style');
    st.textContent = '[data-bench-host] > *:not([data-bench-main]) { visibility: hidden !important; }';
    document.head.appendChild(st);
  }, [W, H]);
  await until(page, ([w, h]) => { const c = window.__kerfViewport.renderer.domElement; return c.width === w && c.height === h; }, [W, H], { timeout: 60000, every: 200 });
  console.log(`view pinned at ${W} x ${H} at ${at()}`);
  await until(page, () => { const v = window.__kerfViewport; return !(v.bevels?.pending > 0) && !(v.togetherDue?.length > 0); }, null, { timeout: 1_200_000, every: 1000 });
  console.log(`rounded edges and lots in at ${at()}`);
  // from here to switching on, the page rests: what it stops for meanwhile (making the tracer, taking the model in)
  const restFrom = await page.evaluate(() => performance.now());
  const profiled = (what) => (process.env.CPUPROFILE || '').split(',').map((x) => x.trim()).includes(what);
  const restProfile = profiled('rest') ? await ctx.newCDPSession(page) : null;
  if (restProfile) {
    await restProfile.send('Profiler.enable');
    await restProfile.send('Profiler.setSamplingInterval', { interval: 500 });
    await restProfile.send('Profiler.start');
  }
  if (cam) {
    await page.evaluate((cam) => {
      const v = window.__kerfViewport;
      v.autoFit = false;
      v.camera.position.fromArray(cam.pos);
      v.camera.up.fromArray(cam.up);
      if (cam.fov && Math.abs(v.camera.fov - cam.fov) > 1e-6) {
        v.camera.fov = cam.fov;
        v.camera.updateProjectionMatrix();
      }
      v.controls.target.fromArray(cam.target);
      v.controls.update();
      v.changed = true;
      v.wake();
    }, cam);
  }
  res.camera = cam ? path.basename(camFile) : "the view's own";

  // at rest: the live picture finished, the view asleep, and the path tracer made ahead (its shader built) where the
  // card builds shaders alongside the page, and (but FIRST=1) the model taken in, its BVH built
  res.rest = await page.evaluate(async (first) => {
    const v = window.__kerfViewport;
    const t = performance.now();
    const parallel = v.renderer.extensions.has('KHR_parallel_shader_compile');
    await new Promise((ok) => setTimeout(ok, 1500));
    while (performance.now() - t < 180_000) {
      if (v.sleeping && (!parallel || (v.photo && !v.photo.busy && (first || v.photo.prepared)))) break;
      await new Promise((ok) => setTimeout(ok, 250));
    }
    return { asleep: v.sleeping, tracerMadeAhead: !!v.photo, shaderBuilt: !!v.photo && !v.photo.busy, sceneTakenIn: !!v.photo?.prepared, build: v.photo?.lastBuild ?? null, parallelShaderBuilds: parallel, waitedMs: Math.round(performance.now() - t) };
  }, process.env.FIRST === '1');
  // still awake: what for
  if (!res.rest.asleep) res.rest.awake = await page.evaluate(whyAwake);
  res.first = process.env.FIRST === '1';
  await page.waitForTimeout(3000);
  console.log(`at rest at ${at()}: ${JSON.stringify(res.rest)}`);
  let restText = '';
  if (restProfile) {
    const { profile } = await restProfile.send('Profiler.stop');
    fs.writeFileSync(`${out}-rest.cpuprofile`, JSON.stringify(profile));
    restText = busiest(profile, +(process.env.STRETCH || 50));
  }

  // 1. photoreal on, from rest, timed
  const cap = +(process.env.MAX || 0) || Infinity;
  const onProfile = profiled('on') ? await ctx.newCDPSession(page) : null;
  const onSecs = +(process.env.ONSECS || 8);
  if (process.env.CAUSES === '1') await page.evaluate(causes.install);
  const gpuTrace = process.env.GPUTRACE === '1' ? await ctx.newCDPSession(page) : null;
  if (gpuTrace) await gpuTrace.send('Tracing.start', { traceConfig: { includedCategories: GPU_CATEGORIES, recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
  if (onProfile) {
    await onProfile.send('Profiler.enable');
    await onProfile.send('Profiler.setSamplingInterval', { interval: 500 });
    await onProfile.send('Profiler.start');
  }
  const running = page.evaluate(async (cap) => {
    const v = window.__kerfViewport;
    const rec = { events: [], samples: [], gaps: [] };
    let t0 = 0;
    const ms = () => +(performance.now() - t0).toFixed(1);
    const mark = (what) => rec.events.push([what, ms()]);
    let last = { photo: !!v.photo, building: false, compiling: v.photo?.compiling ?? 0, n: 0, mix: 0, state: v.photoStatus?.state ?? '' };
    let prev = 0;
    let stop = false;
    const watch = () => {
      const p = v.photo;
      const now = { photo: !!p, building: !!p?.building, compiling: p?.compiling ?? 0, n: p ? Math.floor(p.samples + 1e-6) : 0, mix: v.photoMix ?? 0, state: v.photoStatus?.state ?? '' };
      if (now.photo && !last.photo) mark('tracer made');
      if (now.building !== last.building) mark(now.building ? 'scene and BVH build starts' : 'scene and BVH built');
      if (now.compiling !== last.compiling) mark(`shader builds running: ${now.compiling}`);
      if (now.state !== last.state) mark(`state ${now.state}`);
      if (now.n !== last.n) rec.samples.push([now.n, ms(), p?.tiles ?? 0, p?.perFrame ?? 0]);
      if (now.mix >= 0.499 && last.mix < 0.499) mark('traced picture half shown');
      if (now.mix >= 0.999 && last.mix < 0.999) mark('traced picture wholly shown');
      const t = performance.now();
      if (prev) rec.gaps.push(+(t - prev).toFixed(1));
      prev = t;
      last = now;
      if (!stop) requestAnimationFrame(watch);
    };
    t0 = performance.now();
    rec.t0 = t0;
    mark('photoreal on');
    // (for GPUTRACE)
    console.timeStamp('kerf-photo-on');
    document.querySelector('.vp-photo-btn').click();
    requestAnimationFrame(watch);
    // (until it is finished, or the view says it can't path trace here)
    const finished = () => v.photo && (v.photo.done || Math.floor(v.photo.samples + 1e-6) >= cap) && v.photoMix >= 0.999;
    while (!finished() && !v.photoError && performance.now() - t0 < 1_800_000) await new Promise((ok) => setTimeout(ok, 50));
    stop = true;
    // the last sample and state as well, when this wait saw them before a frame's watch did
    watch();
    rec.finishedMs = ms();
    rec.error = v.photoError || null;
    rec.status = v.photoStatus ?? null;
    const p = v.photo;
    rec.bvh = p?.builder?.last ?? null;
    // frames the tracer sent no tiles in, the card still busy with the last ones (PhotoRenderer.render)
    rec.cardWaits = p?.waits ?? null;
    // how the tracer's pace set out (TilePace.log)
    rec.pace = (p?.paceLog ?? []).map((r) => [+(r[0] - t0).toFixed(1), +r[1].toFixed(1), +r[2].toFixed(1), r[3], r[4], +r[5].toFixed(1), +r[6].toFixed(1), r[7], r[8]]);
    // each time the picture started again, and what the tracer saw change
    rec.restarts = (p?.restarts ?? []).filter((r) => r.at >= t0 - 1).map((r) => [+(r.at - t0).toFixed(1), r.why]);
    rec.quality = p?.quality ?? null;
    rec.trace = p ? [Math.round(v.renderer.domElement.width * p.quality.scale), Math.round(v.renderer.domElement.height * p.quality.scale)] : null;
    rec.takeover = v.photoTakeover;
    return rec;
  }, cap);
  // (the first seconds after switching on, while it runs)
  let onText = '';
  if (onProfile) {
    await Promise.race([running.catch(() => {}), new Promise((ok) => setTimeout(ok, onSecs * 1000))]);
    const { profile } = await onProfile.send('Profiler.stop');
    fs.writeFileSync(`${out}-on.cpuprofile`, JSON.stringify(profile));
    onText = busiest(profile, +(process.env.STRETCH || 50));
  }
  let gpuText = '';
  if (gpuTrace) {
    if (!onProfile) await Promise.race([running.catch(() => {}), new Promise((ok) => setTimeout(ok, onSecs * 1000))]);
    gpuText = await gpuWaits(gpuTrace, 'kerf-photo-on', onSecs);
  }
  const run = await running;
  if (process.env.CAUSES === '1') run.causes = causes.text(await page.evaluate(() => window.__causes), run.t0, onSecs * 1000);
  // the shaders the card built from switching on (BUILDS=1): those met at a draw, and every build it finished
  if (process.env.BUILDS === '1')
    run.builds = await page.evaluate((t0) => {
      const sb = window.__kerfDbg?.Gate?.shaderBuilds;
      if (!sb) return null;
      return {
        met: sb.lateFor.filter((l) => parseFloat(l) * 1000 >= t0 - 50).map((l) => l.replace(/^[\d.]+ s/, (t) => `${Math.round(parseFloat(t) * 1000 - t0)} ms`)),
        built: sb.built.filter((b) => b[1] >= t0 - 50).map(([what, at, took, waited, by]) => [what, Math.round(at - t0), took, waited, by]),
      };
    }, run.t0);
  const longs = await page.evaluate(() => window.__m.longs);
  run.stops = longs.filter(([t, d]) => t + d >= run.t0 && t <= run.t0 + run.finishedMs).map(([t, d]) => [Math.round(t - run.t0), d]);
  res.restStops = longs.filter(([t, d]) => t + d >= restFrom && t < run.t0).map(([t, d]) => [Math.round(t - run.t0), d]);
  // what ran in the long frames: at rest before switching on, and in the first 20 after
  const frames = await page.evaluate(() => window.__m.frames);
  res.restFrames = frames.filter(([t, d]) => t + d >= restFrom && t < run.t0).map(([t, d, r, w, n]) => [Math.round(run.t0 - t), d, r, w, n]);
  run.longFrames = frames.filter(([t, d]) => t + d >= run.t0 && t <= run.t0 + run.finishedMs).slice(0, 20).map(([t, d, r, w, n]) => [Math.round(t - run.t0), d, r, w, n]);
  res.run = run;
  console.log(`run 1 finished at ${at()}: ${run.samples.length ? run.samples[run.samples.length - 1][0] : 0} samples in ${(run.finishedMs / 1000).toFixed(2)} s${run.error ? `; the view said: ${run.error}` : ''}`);
  if (run.error) process.exitCode = 2;
  /** when the first run had k samples on the screen: the sample in, and the traced picture shown as much as it is with them */
  const ev = (what) => (run.events.find((e) => e[0] === what) ?? [what, null])[1];
  const sampleIn = (k) => { if (k <= 0) return 0; const s = run.samples.find((x) => x[0] >= k); return s ? s[1] : null; };
  const onScreen = (k) => {
    const t = sampleIn(k);
    if (t === null || k <= 0) return t;
    const shown = k >= run.takeover ? ev('traced picture wholly shown') : ev('traced picture half shown');
    return shown === null ? t : Math.max(t, shown);
  };

  // 2. the same again, held at each count of samples for a picture of what is on the screen
  const pics = [];
  if (process.env.PICTURES !== '0' && !run.error) {
    await page.evaluate(() => document.querySelector('.vp-photo-btn').click());
    await page.waitForTimeout(1500);
    const ok = await page.evaluate(() => {
      const v = window.__kerfViewport;
      const p = v.photo;
      if (!p) return false;
      // the screen's dither the same in every picture (its pattern moves with the clock otherwise)
      const pipe = v.pipe;
      const composite = pipe.composite.bind(pipe);
      pipe.composite = (o, opts) => composite(o, { ...(opts || {}), time: 0 });
      window.__holdAt = 0;
      const render = p.render.bind(p);
      p.render = (ms) => (Math.floor(p.samples + 1e-6) >= window.__holdAt ? false : render(ms));
      document.querySelector('.vp-photo-btn').click();
      return true;
    });
    if (!ok) console.log('the tracer was not kept after switching off: no pictures');
    const max = Math.min(run.quality?.maxSamples ?? 512, cap);
    const counts = ok ? [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, max].filter((n, i, a) => n <= max && a.indexOf(n) === i) : [];
    for (const n of counts) {
      const got = await page.evaluate(async (n) => {
        const v = window.__kerfViewport;
        const p = v.photo;
        window.__holdAt = n;
        const t = performance.now();
        const settled = () => {
          const k = Math.floor(p.samples + 1e-6);
          if (k < n && !p.done) return false;
          if (v.needComposite) return false;
          if (Math.abs(v.photoMix - (k >= 1 ? Math.min(1, k / v.photoTakeover) : 0)) > 1e-3) return false;
          // before the first sample: the live view's preview under the photoreal look, finished
          return k > 0 || v.pipe.samples >= Math.min(v.pipe.maxSamples, 8);
        };
        while (!settled() && performance.now() - t < 1_800_000) await new Promise((ok) => setTimeout(ok, 30));
        await new Promise((ok) => setTimeout(ok, 300));
        return { n: Math.floor(p.samples + 1e-6), mix: +v.photoMix.toFixed(3) };
      }, n);
      const png = await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } });
      fs.writeFileSync(`${out}-n${String(got.n).padStart(4, '0')}.png`, png);
      pics.push({ ...got, png });
    }
    console.log(`pictures taken at ${at()}`);
  }

  // 3. each picture against the finished one
  if (pics.length) {
    const { flip } = await import(pathToFileURL(path.join(__dirname, '..', 'tests', 'looks', 'flip.mjs')).href);
    const ref = readPng(pics[pics.length - 1].png);
    for (const p of pics) {
      const img = readPng(p.png);
      p.flip = img.w === ref.w && img.h === ref.h ? +flip(ref.rgb, img.rgb, ref.w, ref.h).mean.toFixed(4) : null;
      p.onScreenMs = onScreen(p.n);
      delete p.png;
    }
    console.log(`scored at ${at()}`);
  }
  res.pictures = pics;
  res.errors = errs.slice(0, 20);
  fs.writeFileSync(`${out}.json`, JSON.stringify(res, null, 1));

  // a short account to read
  const s = (t) => (t === null || t === undefined ? '-' : `${(t / 1000).toFixed(2)} s`);
  console.log(`== ${label} ${res.design} at ${W} x ${H} (traced at ${run.trace ? run.trace.join(' x ') : '?'}, ${run.quality?.maxSamples ?? '?'} samples, ${run.quality?.bounces ?? '?'} bounces) on ${res.gpu} (${res.threads} threads, ${res.cpu}), ${res.browser}${kept ? ', kept profile' : ', fresh profile'}; camera ${res.camera}`);
  console.log(`at rest before: ${res.rest.tracerMadeAhead ? `the tracer was made ahead${res.rest.shaderBuilt ? ', its shader built' : ', its shader still building'}${res.rest.sceneTakenIn ? ', the model taken in' : ', the model not taken in'}` : 'no tracer made ahead'}${res.rest.parallelShaderBuilds ? '' : ' (this card builds no shaders alongside the page)'}; ${res.first ? 'as a first switch-on (FIRST=1)' : 'as someone who uses photoreal'}; ${res.rest.asleep ? `the 3D view asleep after ${(res.rest.waitedMs / 1000).toFixed(1)} s` : `the 3D view still awake after ${(res.rest.waitedMs / 1000).toFixed(0)} s: ${res.rest.awake?.join('; ') || 'nothing it says'}`}`);
  console.log(`from switching on: scene and BVH built ${s(ev('scene and BVH built'))} (BVH ${run.bvh ? `${run.bvh.ms} ms, ${run.bvh.built} of ${run.bvh.shapes} shapes built, ${run.bvh.tris} triangles` : '-'}), first sample ${s(sampleIn(1))}, the traced picture wholly shown ${s(ev('traced picture wholly shown'))} (${run.takeover} samples), finished ${s(run.finishedMs)}`);
  if (pics.length) {
    console.log("picture by picture (samples, on the screen at, FLIP against the finished picture):");
    for (const p of pics) console.log(`  ${String(p.n).padStart(4)}${p.n === 0 ? ' (the live preview)' : ''}  ${s(p.onScreenMs).padStart(8)}  ${p.flip ?? '-'}`);
    const scored = pics.filter((p) => p.flip !== null && p.onScreenMs !== null);
    for (const lim of CLEAN) {
      const c = scored.find((p) => p.flip <= lim && p.n > 0);
      console.log(`clean to ${lim} (FLIP from the finished picture): ${c ? `${c.n} samples, on the screen ${s(c.onScreenMs)} after switching on` : 'not reached'}`);
    }
    const half = scored.filter((p) => p.onScreenMs <= 500).pop();
    console.log(`on the screen 0.5 s after switching on: ${half ? `${half.n} samples, FLIP ${half.flip}` : 'not yet the live preview'}; 1 s: ${(() => { const q = scored.filter((p) => p.onScreenMs <= 1000).pop(); return q ? `${q.n} samples, FLIP ${q.flip}` : '-'; })()}; 3 s: ${(() => { const q = scored.filter((p) => p.onScreenMs <= 3000).pop(); return q ? `${q.n} samples, FLIP ${q.flip}` : '-'; })()}`);
  }
  const gaps = run.gaps.slice().sort((a, b) => a - b);
  const q = (f) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * f))] : 0);
  console.log(`frames while it traced: ${gaps.length}, median ${q(0.5)} ms, 95th ${q(0.95)} ms, longest ${q(1)} ms${run.cardWaits !== null && run.cardWaits !== undefined ? `; frames it sent no tiles in, the card still busy with the last ones: ${run.cardWaits}` : ''}`);
  console.log(`page stops of 50 ms or more while it rested before (ms before switching on, ms): ${JSON.stringify(res.restStops.map(([t, d]) => [-t, d]))}`);
  if (res.restFrames?.length) console.log(`  frames of 50 ms or more then, and what ran (ms before switching on, ms, of it from the start of drawing, the longest scripts, Kerf's own work in it): ${JSON.stringify(res.restFrames)}`);
  const b = res.rest.build;
  if (b?.slices) console.log(`the model taken in at rest a slice at a time (${b.meshes} meshes, ${b.materials} materials, ${b.triangles} triangles): ${b.slices} slices over ${(b.ms / 1000).toFixed(2)} s, the longest ${b.longest} ms; those over twice their time (step, ms): ${JSON.stringify(b.long)}`);
  console.log(`page stops of 50 ms or more from switching on to finished (ms after switching on, ms): ${JSON.stringify(run.stops)}`);
  if (run.longFrames?.length) console.log(`  the first frames of 50 ms or more, and what ran (ms after switching on, ms, of it from the start of drawing, the longest scripts, Kerf's own work in it): ${JSON.stringify(run.longFrames)}`);
  console.log(`events (ms after switching on): ${JSON.stringify(run.events)}`);
  if (run.restarts) console.log(`the picture started again (ms after switching on, why): ${JSON.stringify(run.restarts.slice(0, 20))}`);
  if (run.builds) console.log(`shaders built from switching on: met at a draw (ms after switching on, what, where) ${JSON.stringify(run.builds.met)}; every build the card finished (what, sent at ms after switching on, took ms, a picture waited, what asked for it) ${JSON.stringify(run.builds.built)}`);
  else if (process.env.BUILDS === '1') console.log('shaders built from switching on: not watched (no shader gate on this card)');
  if (run.causes) console.log(`the live view's picture started again in the first ${onSecs} s (ms after switching on: by what; what was marked changed since, and by whom):\n${run.causes}`);
  console.log(`samples (count, ms, tiles across, tiles a frame): ${JSON.stringify(run.samples.slice(0, 24))}${run.samples.length > 24 ? ' ...' : ''}`);
  if (run.pace?.length) console.log(`the tracer's pace, ${run.pace.length} of its looks at the card, the first and those around each change of the tiles' size (ms after switching on, ms since the frame before, the page's own work before the tracer's turn, watched 1 or not 0, tiles the card had traced, their ms as seen, the page's own work taken off that, then tiles a frame, tiles across): ${JSON.stringify(run.pace)}`);
  if (errs.length) console.log(`errors: ${JSON.stringify(errs.slice(0, 10))}`);
  if (restText) console.log(`CPU profile while it rested before switching on (${out}-rest.cpuprofile):\n${restText}`);
  if (onText) console.log(`CPU profile of the first ${onSecs} s after switching on (${out}-on.cpuprofile):\n${onText}`);
  if (gpuText) console.log(`traced, the first ${onSecs} s after switching on: the page's tasks of 50 ms or more (ms after switching on), where its main thread and the graphics process's main thread spent each (ms by name):\n${gpuText}`);
  await page.evaluate(async (was) => { const { P, Set } = window.__kerfDbg; try { Set.updateSettings({ photoreal: false, ...(was ? { quality: was } : {}) }); await P.closeProject(); await P.deleteProject(window.__project); } catch {} }, quality).catch(() => {});
  await ctx.close();
  if (browser) await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
