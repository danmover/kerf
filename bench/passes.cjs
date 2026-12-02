// Where a moved part's frame spends the graphics card's time, pass by pass, on this computer, and what each of a few
// changes to such frames would save, before any of them is made.
//   node passes.cjs <url> <design.kerf> <out.json> [label]
// It opens the design in a production build of the app (hooked first: hook.cjs), picks the part at the middle of the
// view and moves it a little at every frame, as dragging its handle does (the scene's own setPose, a person
// dragging, nothing else changing). Each pass of each frame is timed on the card, with timer queries one after
// another through the frame (none inside another), and on the page. Then the same with each change in turn: no
// ambient occlusion; the still parts left out of the frame's sample (at most what drawing only the moving parts over
// a kept picture of the rest could save); half, and a quarter, of the pixels; no multisampling; the opaque parts
// drawn nearest first. Besides those: a run with no timer queries (what timing them costs), one with each of the
// sample's draws timed on its own (which draws cost the most), and a traced run (the browser's own work a frame,
// in the page and in its graphics process). On Windows it drives the installed Microsoft Edge in a window
// (Direct3D, like the desktop app), as measure.cjs does. FRAMES=<n>: the frames timed a run (240).
const find = (name) => { try { return require(name); } catch { try { return require(require.resolve(name, { paths: [process.cwd()] })); } catch { return null; } } };
const pw = find('playwright-core') ?? find('playwright');
if (!pw) { console.error('playwright-core is not installed here: run this from a folder that has it (npm i playwright-core)'); process.exit(1); }
const { chromium } = pw;
const fs = require('fs');
const { busyEvents, busyOf } = require('./profile.cjs');
const [url, file, outFile, label = ''] = process.argv.slice(2);
const WIN = process.platform === 'win32';
const FRAMES = +(process.env.FRAMES || 240);
/** frames left out at the start of each run: what changing its setting set going settles in them (WARM=<n>) */
const WARM = +(process.env.WARM || 30);

/** Until `fn`, run in the page, comes back true, asked every `every` ms (the app's Content Security Policy forbids eval). */
async function until(page, fn, arg, { timeout = 600_000, every = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    if (await page.evaluate(fn, arg).catch((e) => { if (/context was destroyed|navigat/i.test(String(e))) return false; throw e; })) return;
    if (Date.now() - t0 > timeout) throw new Error(`still not so after ${timeout} ms: ${String(fn).slice(0, 160)}`);
    await new Promise((ok) => setTimeout(ok, every));
  }
}

const at = (list, p) => { const g = list.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b); return g.length ? Math.round(g[Math.min(g.length - 1, Math.floor(g.length * p))] * 100) / 100 : null; };
const total = (o) => Object.entries(o ?? {}).reduce((a, [k, v]) => (k === 'left out' ? a : a + v), 0);

/**
 * In the page: every pass of the view's frames timed (window.__seg), and the changes to try (window.__variants), for
 * the part `id` moved. A frame's time goes to one segment at a time: the frame's own work, the sample (of it the
 * lamps' shadow maps, the floor's mirror image, the contact shadow, the sky map, the ambient occlusion's passes, the
 * picture's accumulation), the selection's mask, the picture put on screen and the overlay drawn over it.
 */
function instrument(id) {
  const v = window.__kerfViewport;
  const pipe = v.pipe;
  const r = v.renderer;
  const gl = r.getContext();
  const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const S = (window.__seg = { on: false, timed: true, cur: null, q: null, t: 0, frame: null, queued: [], frames: [], mark: false, skip: null, eachDraw: false, disjoint: 0, missing: [] });
  // the segment running ends (its card time queried, its page time kept with the frame) and `k` begins (null: none)
  const seg = (k) => {
    const F = S.frame;
    const now = performance.now();
    if (S.cur !== null) {
      F.cpu[S.cur] = (F.cpu[S.cur] ?? 0) + (now - S.t);
      if (S.q) {
        gl.endQuery(tq.TIME_ELAPSED_EXT);
        F.qs.push([S.cur, S.q]);
        S.q = null;
      }
    }
    S.cur = k;
    S.t = now;
    if (k !== null && tq && S.timed) {
      S.q = gl.createQuery();
      gl.beginQuery(tq.TIME_ELAPSED_EXT, S.q);
    }
  };
  // a method of `obj` as a segment of its own (`k` a name, or of the call's arguments: none keeps the one running)
  const wrap = (obj, name, k) => {
    const f = obj && obj[name];
    if (typeof f !== 'function') return void S.missing.push(name);
    obj[name] = function (...a) {
      const key = typeof k === 'function' ? k(...a) : k;
      if (!S.frame || !key || key === S.cur) return f.apply(this, a);
      const was = S.cur;
      seg(key);
      try {
        return f.apply(this, a);
      } finally {
        seg(was);
      }
    };
  };
  // the card's answers for the frames before, in order (a frame's last query answered, so are the rest of it)
  const poll = (S.poll = () => {
    if (!tq) return;
    const disjoint = gl.getParameter(tq.GPU_DISJOINT_EXT);
    if (disjoint && S.queued.length) S.disjoint++;
    while (S.queued.length) {
      const F = S.queued[0];
      if (!disjoint && !gl.getQueryParameter(F.qs[F.qs.length - 1][1], gl.QUERY_RESULT_AVAILABLE)) break;
      F.gpu = disjoint ? null : {};
      for (const [k, q] of F.qs) {
        if (F.gpu) F.gpu[k] = (F.gpu[k] ?? 0) + gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(q);
      }
      F.qs = null;
      S.queued.shift();
    }
  });
  const passes = new Map([
    [pipe.aoMat, 'occlusion'],
    [pipe.blurMat, 'occlusion blur'],
    [pipe.aoOverMat, 'occlusion laid over'],
    [pipe.accumMat, 'accumulate'],
    [pipe.taaMat, 'accumulate (turning)'],
    [pipe.depthPackMat, 'depth kept'],
    [pipe.preMat, 'bloom'],
    [pipe.downMat, 'bloom'],
    [pipe.upMat, 'bloom'],
  ]);
  wrap(pipe, 'pass', (m) => passes.get(m));
  wrap(pipe, 'renderSample', 'sample');
  wrap(pipe, 'composite', 'composite');
  wrap(v, 'drawMirror', 'floor mirror');
  wrap(v, 'mirrorMoving', 'floor mirror, moving parts');
  wrap(v.contact, 'render', 'contact shadow');
  wrap(v.sky, 'render', 'sky map');
  wrap(v, 'drawChangeDepth', 'change depth');
  wrap(v, 'renderMask', 'mask');
  wrap(v, 'overlayDepth', 'overlay depth');
  wrap(v, 'present', 'present');
  wrap(r.shadowMap, 'render', 'shadow maps');
  // what a frame drew: a picture's first sample or a finer one
  const sample = pipe.renderSample;
  pipe.renderSample = function (...a) {
    if (S.frame) S.frame.kind = this.samples === 0 ? 'first' : 'finer';
    return sample.apply(this, a);
  };
  const render = r.render;
  r.render = function (scene, camera) {
    const F = S.frame;
    if (!F) return render.call(this, scene, camera);
    const k = scene === v.overlay ? 'overlay' : null;
    const main = scene === v.scene && S.cur === 'sample';
    const was = S.cur;
    if (k && k !== was) seg(k);
    try {
      return render.call(this, scene, camera);
    } finally {
      if (main) F.tris = (F.tris ?? 0) + this.info.render.triangles;
      if (k && k !== was) seg(was);
    }
  };
  // which of the parts' draws are of parts that stand still: all under the parts' root but the moved part's own
  const root = v.root;
  const moved = v.parts.get(id)?.group ?? null;
  const memo = new WeakMap();
  const still = (o) => {
    let m = memo.get(o);
    if (m === undefined) {
      m = false;
      for (let p = o; p; p = p.parent) {
        if (p === moved) break;
        if (p === root) { m = true; break; }
      }
      memo.set(o, m);
    }
    return m;
  };
  // each draw counted to its segment; the sample's still parts left out (a variant below); with eachDraw, each of the
  // sample's draws a segment of its own, by the object drawn
  const what = new WeakMap();
  const nameOf = (o, geo, mat) => {
    let n = what.get(o);
    if (!n) {
      const count = geo.index ? geo.index.count : geo.attributes.position ? geo.attributes.position.count : 0;
      const tris = o.isMesh ? Math.round((Math.min(count, geo.drawRange.count) / 3) * (o.isInstancedMesh ? o.count : 1)) : 0;
      n = `draw ${o.id}: ${o.type}${o.isInstancedMesh ? ` x${o.count}` : ''} "${o.name || ''}"${o.userData?.partId ? ` part ${o.userData.partId}` : ''} in "${o.parent?.name || o.parent?.type || ''}", ${mat.type}${mat.name ? ` "${mat.name}"` : ''}, ${tris} triangles${still(o) ? ', still' : o === moved || (moved && moved.getObjectById(o.id)) ? ', moved' : ''}`;
      what.set(o, n);
    }
    return n;
  };
  const rbd = r.renderBufferDirect;
  r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    const F = S.frame;
    if (!F) return rbd.call(this, camera, scene, geometry, material, object, group);
    if (S.skip && S.cur === 'sample' && S.skip(object)) {
      F.draws['left out'] = (F.draws['left out'] ?? 0) + 1;
      return;
    }
    F.draws[S.cur] = (F.draws[S.cur] ?? 0) + 1;
    if (!S.eachDraw || S.cur !== 'sample') return rbd.call(this, camera, scene, geometry, material, object, group);
    seg(nameOf(object, geometry, material));
    try {
      return rbd.call(this, camera, scene, geometry, material, object, group);
    } finally {
      seg('sample');
    }
  };
  const own = v.frame;
  v.frame = function () {
    if (!S.on) return own.call(this);
    poll();
    if (S.mark) console.timeStamp('kerf-frame');
    // (posed: nothing but the moved parts' pose changed since the frame before)
    const F = (S.frame = { posed: !!this.changed && !this.changedElse, kind: 'none', cpu: {}, draws: {}, qs: [], gpu: undefined, tris: null });
    seg('frame');
    try {
      return own.call(this);
    } finally {
      seg(null);
      S.frame = null;
      S.frames.push(F);
      if (F.qs.length) S.queued.push(F);
      else {
        F.gpu = null;
        F.qs = null;
      }
    }
  };

  // the changes, each [on, off]
  const pv = gl.getExtension('WEBGL_provoking_vertex');
  const corner = (last) => {
    if (!pv) throw new Error('no WEBGL_provoking_vertex here');
    pv.provokingVertexWEBGL(last ? pv.LAST_VERTEX_CONVENTION_WEBGL : pv.FIRST_VERTEX_CONVENTION_WEBGL);
  };
  const rt = pipe.sampleRT;
  const msaa = rt.samples;
  const ratio = r.getPixelRatio();
  let ao = pipe.look.ao;
  const sized = (f) => {
    r.setPixelRatio(ratio * f);
    v.resize();
  };
  // the scene's own order for opaque draws (batches.ts, byShader), and the same with the nearest drawn first
  const rank = (m) => m.kerfShaderRank ?? 0;
  const stencil = (a, b) => (a.material.stencilWrite ? 1 : 0) - (b.material.stencilWrite ? 1 : 0);
  const byShader = (a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || stencil(a, b) || rank(a.material) * 2 + (a.object.isInstancedMesh ? 1 : 0) - (rank(b.material) * 2 + (b.object.isInstancedMesh ? 1 : 0)) || a.material.id - b.material.id || a.z - b.z || a.id - b.id;
  const nearFirst = (a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || stencil(a, b) || a.z - b.z || a.id - b.id;
  window.__variants = {
    'as is': [() => {}, () => {}],
    'card not timed': [() => { S.timed = false; }, () => { S.timed = true; }],
    'each draw timed': [() => { S.eachDraw = true; }, () => { S.eachDraw = false; }],
    'no ambient occlusion': [() => { ao = pipe.look.ao; pipe.look.ao = 0; }, () => { pipe.look.ao = ao; }],
    'still parts left out of the sample': [() => { S.skip = still; }, () => { S.skip = null; }],
    'half the pixels': [() => sized(Math.SQRT1_2), () => sized(1)],
    'a quarter of the pixels': [() => sized(0.5), () => sized(1)],
    'no multisampling': [() => { rt.samples = 0; rt.dispose(); }, () => { rt.samples = msaa; rt.dispose(); }],
    'nearest first': [() => r.setOpaqueSort(nearFirst), () => r.setOpaqueSort(byShader)],
    // flat values from a triangle's last corner, WebGL's own rule, as the view had them before (firstCornerFlat)
    'flat from the last corner (as before)': [() => corner(true), () => corner(!v.flatFirst)],
    'flat from the last corner, card not timed': [() => { S.timed = false; corner(true); }, () => { S.timed = true; corner(!v.flatFirst); }],
  };
  return { timer: !!tq, moved: !!moved, missing: S.missing, pixelRatio: ratio, size: [pipe.width, pipe.height], samples: msaa, ao: pipe.look.ao, flatFirst: !!v.flatFirst, provoking: !!pv };
}

/** In the page: the part `id` moved a little at every frame, as a drag of its handle moves it, until __pose.on is false. */
function startPosing(id) {
  const v = window.__kerfViewport;
  const M = v.camera.matrix.constructor;
  const P = (window.__pose = { on: true, i: 0, gaps: [], last: 0 });
  const step = () => {
    if (!P.on) return;
    const now = performance.now();
    if (P.last) P.gaps.push(now - P.last);
    P.last = now;
    P.i++;
    v.setPose(new Map([[id, new M().makeTranslation(Math.sin(P.i / 12) * 30, 0, 0)]]), true);
    v.wake();
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** A run's frames summed up: the frames that drew the moved part's new pose, each pass's card and page time, and draws. */
function summary(frames, gaps) {
  const all = frames.slice(WARM);
  const pose = all.filter((f) => f.posed && f.kind === 'first');
  const timed = pose.filter((f) => f.gpu);
  const kinds = {};
  for (const f of all) { const k = `${f.kind}${f.posed ? ' posed' : ''}`; kinds[k] = (kinds[k] ?? 0) + 1; }
  const labels = [...new Set(pose.flatMap((f) => [...Object.keys(f.cpu), ...Object.keys(f.gpu ?? {})]))].filter((k) => !k.startsWith('draw '));
  const passes = {};
  for (const k of labels) {
    passes[k] = {
      card: at(timed.map((f) => f.gpu[k] ?? 0), 0.5),
      cardP90: at(timed.map((f) => f.gpu[k] ?? 0), 0.9),
      page: at(pose.map((f) => f.cpu[k] ?? 0), 0.5),
      draws: at(pose.map((f) => f.draws[k] ?? 0), 0.5),
    };
  }
  // with each draw timed: the draws that took the card longest (median a frame), and how much all of them took
  const draws = {};
  for (const f of timed) for (const [k, ms] of Object.entries(f.gpu)) if (k.startsWith('draw ')) (draws[k] ??= []).push(ms);
  const each = Object.entries(draws).map(([k, l]) => [k, at(l, 0.5), l.length]).sort((a, b) => b[1] - a[1]);
  const g = gaps.slice(WARM);
  return {
    frames: all.length,
    kinds,
    timedFrames: timed.length,
    cardMs: { median: at(timed.map((f) => total(f.gpu)), 0.5), p90: at(timed.map((f) => total(f.gpu)), 0.9) },
    pageMs: { median: at(pose.map((f) => total(f.cpu)), 0.5), p90: at(pose.map((f) => total(f.cpu)), 0.9) },
    draws: at(pose.map((f) => total(f.draws)), 0.5),
    leftOut: at(pose.map((f) => f.draws['left out'] ?? 0), 0.5),
    sampleTriangles: at(pose.map((f) => f.tris), 0.5),
    gapMs: { median: at(g, 0.5), p95: at(g, 0.95), over8_4: g.filter((x) => x > 8.4).length, of: g.length },
    passes,
    eachDraw: each.length ? { draws: each.length, allMs: Math.round(each.reduce((a, x) => a + x[1], 0) * 100) / 100, longest: each.slice(0, 25) } : undefined,
  };
}

(async () => {
  const src = fs.readFileSync(file, 'utf8');
  const launch = WIN
    ? { channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist', '--force_high_performance_gpu', '--window-size=1650,1040'] }
    : { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] };
  // PROFILE=<folder>: the browser keeps its files there between runs (the shaders built before among them)
  const kept = process.env.PROFILE;
  const browser = kept ? null : await chromium.launch(launch);
  const ctx = kept ? await chromium.launchPersistentContext(kept, { ...launch, viewport: { width: 1600, height: 900 } }) : await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.addInitScript(() => {
    try { if (!localStorage.getItem('kerf.settings.v1')) localStorage.setItem('kerf.settings.v1', JSON.stringify({ onboarded: true, termsAccepted: '2026-10-draft-2' })); } catch {}
  });
  const page = kept ? (ctx.pages()[0] ?? (await ctx.newPage())) : await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + String(e).slice(0, 300)));
  page.on('crash', () => errs.push('PAGE CRASHED'));
  page.setDefaultTimeout(1_800_000);
  await page.goto(url);
  await until(page, () => document.querySelector('#root')?.children.length > 0 && !!window.__kerfDbg, null, { timeout: 180000 });
  const out = { label, url, design: require('path').basename(file), when: new Date().toISOString(), cores: require('os').cpus().length, cpu: require('os').cpus()[0].model, framesARun: FRAMES, warm: WARM, runs: {} };
  out.gpu = await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'no webgl2'; });
  out.browser = (browser ?? ctx.browser())?.version() || (await page.evaluate(() => (/Edg\/[\d.]+|Chrome\/[\d.]+/.exec(navigator.userAgent) ?? [''])[0]));
  // a kept profile opens the design it had open last; the floor as the set has it (measure.cjs's GLOSS=0 kept off)
  await page.evaluate(async () => { const { P, Set } = window.__kerfDbg; if (P.useProject.getState().current) await P.closeProject(); Set?.updateSettings?.({ floorGloss: true }); });
  await page.waitForTimeout(1500);
  await page.evaluate(async ([src]) => { const { P } = window.__kerfDbg; const p = await P.createProject('blank', 'passes', src); window.__project = p.id; await P.openProject(p.id); }, [src]);
  out.opened = await page.evaluate(async () => {
    const { E, W } = window.__kerfDbg;
    const t0 = performance.now();
    await E.whenChecked(1_800_000);
    await W.whenWiringChecked(E.useDesign.getState().model, 1_800_000);
    for (let i = 0; i < 6000; i++) { const rep = E.useDesign.getState().report; if (rep && !rep.items.some((x) => x.status === 'pending')) break; await new Promise((ok) => setTimeout(ok, 100)); }
    await E.whenRefined(1_800_000);
    return { settledAfterMs: Math.round(performance.now() - t0), parts: E.useDesign.getState().model.parts.length };
  });
  // (the 3D view is made with the design's window)
  await until(page, () => !!window.__kerfViewport, null, { timeout: 120000 });
  await page.waitForTimeout(4000);
  // the model at rest first, its picture finished (at most half a minute)
  for (let i = 0; i < 150 && !(await page.evaluate(() => !!window.__kerfViewport.sleeping)); i++) await page.waitForTimeout(200);
  // the part at the middle of the view, or the nearest found going out from it, picked: its handles shown
  const view = await page.evaluate(() => { const r = window.__kerfViewport.renderer.domElement.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  const part = await page.evaluate(([x, y]) => {
    const v = window.__kerfViewport;
    for (let k = 0; k <= 40; k++)
      for (const [dx, dy] of k ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]] : [[0, 0]]) {
        const id = v.rayHit(x + dx * k * 8, y + dy * k * 8)?.object.userData.partId ?? null;
        if (id) return id;
      }
    return null;
  }, [view.x + view.w / 2, view.y + view.h / 2]);
  if (!part) throw new Error('no part at the middle of the view');
  out.part = part;
  await page.evaluate((id) => window.__kerfDbg.View.useView.setState({ selected: [id] }), part);
  await page.waitForTimeout(3000);
  out.view = await page.evaluate(instrument, part);
  if (!out.view.moved) throw new Error(`the part ${part} has no group in the view`);
  await page.evaluate(startPosing, part);
  await page.waitForTimeout(1500);

  let cdp = null;
  const run = async (name, variant = name, { trace = false } = {}) => {
    try {
      await page.evaluate((n) => window.__variants[n][0](), variant);
      if (trace) {
        cdp ??= await ctx.newCDPSession(page);
        await cdp.send('Tracing.start', { traceConfig: { includedCategories: ['-*', 'toplevel', 'gpu', 'viz', 'devtools.timeline', 'disabled-by-default-devtools.timeline'], recordMode: 'recordAsMuchAsPossible' }, transferMode: 'ReturnAsStream' });
      }
      await page.evaluate((mark) => { const S = window.__seg; S.frames = []; S.queued = []; S.mark = mark; window.__pose.gaps = []; S.on = true; }, trace);
      await until(page, (n) => window.__seg.frames.length >= n, WARM + FRAMES, { timeout: 180_000, every: 50 });
      // no more frames kept; the card's answers for the last of them come back a few frames later
      await page.evaluate(() => { window.__seg.on = false; window.__seg.mark = false; });
      let traced;
      if (trace) {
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
        const marks = events.filter((e) => e.name === 'TimeStamp' && e.args?.message === 'kerf-frame').map((e) => e.ts).sort((a, b) => a - b).slice(WARM);
        const windows = [];
        for (let i = 1; i < marks.length; i++) windows.push([marks[i - 1], marks[i]]);
        traced = windows.length ? busyOf(events, 0, windows) : { error: 'no frames marked in the trace' };
        if (traced.CrRendererMain) { delete traced.CrRendererMain.styles; delete traced.CrRendererMain.layouts; }
      }
      await page.waitForTimeout(300);
      const got = await page.evaluate(() => { const S = window.__seg; S.poll(); const r = { frames: S.frames.map(({ qs, ...f }) => f), gaps: window.__pose.gaps.slice(), disjoint: S.disjoint }; S.frames = []; S.queued = []; return r; });
      await page.evaluate((n) => window.__variants[n][1](), variant);
      out.runs[name] = { ...summary(got.frames, got.gaps), disjointPolls: got.disjoint, traced };
    } catch (e) {
      out.runs[name] = { error: String(e).slice(0, 400) };
      await page.evaluate((n) => { try { window.__variants[n][1](); } catch {} }, variant).catch(() => {});
    }
    // (as it goes, before the account: where a run that stops got to)
    const r = out.runs[name];
    console.log(`ran "${name}": ${r.error ? `ERROR ${r.error}` : `card ${r.cardMs.median ?? '-'} ms a frame, ${r.frames} frames`}`);
    await page.waitForTimeout(1000);
  };
  const ORDER = ['as is', 'card not timed', 'flat from the last corner (as before)', 'flat from the last corner, card not timed', 'still parts left out of the sample', 'no ambient occlusion', 'half the pixels', 'no multisampling', 'each draw timed'];
  for (const name of ORDER) await run(name);
  await run('as is, again', 'as is');
  await run('as is, traced', 'as is', { trace: true });
  // last: its way back is a copy of the scene's own order
  await run('nearest first');
  await page.evaluate(() => { window.__pose.on = false; window.__kerfViewport.setPose(null); });
  await page.waitForTimeout(1500);
  out.errors = errs.slice(0, 20);
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1));

  // a short account to read
  const R = out.runs;
  const v0 = out.view;
  console.log(`== ${label} ${out.design} on ${out.gpu} (${out.cores} threads, ${out.cpu}), ${out.browser}${kept ? ', kept profile' : ', fresh profile'}`);
  console.log(`the view ${v0.size[0]} x ${v0.size[1]} px (pixel ratio ${v0.pixelRatio}), ${v0.samples} samples a pixel, occlusion ${v0.ao}; card timer ${v0.timer ? 'yes' : 'NO'}; flat values from the first corner ${v0.flatFirst ? 'yes' : v0.provoking ? 'NO (the view left them at the last)' : 'NO (no WEBGL_provoking_vertex)'}${v0.missing.length ? `; not found to time: ${v0.missing.join(', ')}` : ''}; ${out.opened.parts} parts, settled in ${out.opened.settledAfterMs} ms; the part moved: ${out.part}; ${FRAMES} frames a run after ${WARM} left out`);
  console.log('each run: the card\'s ms a frame that drew a new pose, median (p90); the page\'s ms in that frame; draws; the sample\'s triangles; gaps between frames, median and p95 ms, and how many over 8.4 ms; what the frames drew');
  for (const [name, x] of Object.entries(R)) {
    if (x.error) { console.log(`  ${name}: ERROR ${x.error}`); continue; }
    console.log(`  ${name}: card ${x.cardMs.median ?? '-'} (${x.cardMs.p90 ?? '-'}); page ${x.pageMs.median} (${x.pageMs.p90}); ${x.draws} draws${x.leftOut ? ` (${x.leftOut} left out)` : ''}; ${x.sampleTriangles ?? '-'} triangles; gaps ${x.gapMs.median}, ${x.gapMs.p95}, ${x.gapMs.over8_4} of ${x.gapMs.of} over 8.4; ${JSON.stringify(x.kinds)}${x.disjointPolls ? `; ${x.disjointPolls} timings lost (disjoint)` : ''}`);
  }
  // each pass's card ms (median) in each run, the passes in the order of the time they took as is
  const cols = Object.keys(R).filter((k) => !R[k].error && R[k].cardMs.median != null);
  const base = R['as is']?.passes ?? {};
  const rows = [...new Set(Object.keys(R).filter((k) => !R[k].error).flatMap((k) => Object.keys(R[k].passes)))].sort((a, b) => (base[b]?.card ?? 0) - (base[a]?.card ?? 0) || (base[b]?.page ?? 0) - (base[a]?.page ?? 0));
  if (cols.length) {
    console.log(`the card's ms a frame by pass (median; p90 as is in brackets), in the runs: ${cols.map((k, i) => `[${i + 1}] ${k}`).join(', ')}`);
    for (const k of rows) console.log(`  ${k}: ${cols.map((c, i) => `[${i + 1}] ${R[c].passes[k]?.card ?? '-'}${c === 'as is' && R[c].passes[k] ? ` (${R[c].passes[k].cardP90})` : ''}`).join('  ')}`);
  } else console.log('the card\'s time by pass: none (no card timer here)');
  console.log('as is, by pass: the page\'s ms (median) and draws');
  for (const k of rows) if (base[k]) console.log(`  ${k}: page ${base[k].page}, ${base[k].draws} draws`);
  const each = R['each draw timed']?.eachDraw;
  if (each) {
    console.log(`each of the sample's ${each.draws} draws timed on its own: ${each.allMs} ms in all (median each, summed); the 25 longest (ms, frames):`);
    for (const [k, ms, n] of each.longest) console.log(`  ${ms}  ${k}  (${n})`);
  }
  const t = R['as is, traced']?.traced;
  if (t && !t.error) {
    for (const [th, b] of Object.entries(t)) console.log(`traced, ${th}: busy ${b.busyMsAFrame} ms a frame${b.viewFramesMsAFrame != null ? ` (the view's frames ${b.viewFramesMsAFrame})` : ''}${b.swapAndPresentMsAFrame != null ? ` (swapping and presenting ${b.swapAndPresentMsAFrame})` : ''}; by name: ${JSON.stringify(b.byName)}`);
  } else if (t) console.log(`traced: ${t.error}`);
  console.log(`errors ${JSON.stringify(out.errors)}`);
  await page.evaluate(async () => { const { P } = window.__kerfDbg; try { await P.closeProject(); await P.deleteProject(window.__project); } catch {} }).catch(() => {});
  await ctx.close();
  if (browser) await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
