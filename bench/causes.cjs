// Why the 3D view's picture starts again, in a hooked build: each time it does, what was marked changed since the
// time before and by whom (method names survive minifying; a short name, a function of its own, has its place), with
// the design's meshes coming in, the stage of the build, rounded edges arriving, the sky map drawn and frames with a
// draw left out (what it was drawn with).
//   await page.evaluate(install) before what is to be watched; then text(await page.evaluate(() => window.__causes),
//   t0, untilMs) for the lines, t0 being performance.now() in the page when it started.

/** In the page: the counters on the view (false when there is no view yet, or they are on already). */
function install() {
  const v = window.__kerfViewport;
  if (!v || window.__causes) return false;
  const c = (window.__causes = { ev: [] });
  const frames = () => {
    const out = [];
    // (past the error's own line and this function's)
    for (const raw of new Error().stack.split('\n').slice(2)) {
      const s = raw.trim();
      if (s.includes('__kerf')) continue;
      const m = /^at (?:async )?(.+?) \((.*):(\d+):(\d+)\)$/.exec(s) || /^at (.*):(\d+):(\d+)$/.exec(s);
      if (!m) continue;
      let fn = m.length === 5 ? m[1] : '';
      const as = /\[as ([^\]]+)\]/.exec(fn);
      if (as) fn = as[1];
      fn = fn.replace(/^.*\./, '');
      const at = m.length === 5 ? `${m[3]}:${m[4]}` : `${m[2]}:${m[3]}`;
      out.push(fn.length > 2 && fn !== '<computed>' && fn !== '<anonymous>' ? fn : `${fn || '?'}@${at}`);
      if (out.length === 2) break;
    }
    return out.join(' < ');
  };
  const note = (kind, who = '') => c.ev.push([performance.now(), kind, who]);
  // the view's flags: each time one goes from false to true, and who set it (changed is an accessor of the class)
  for (const k of ['changed', 'sceneMoved', 'edgesCame', 'finerCame']) {
    let o = v;
    while (o && !Object.getOwnPropertyDescriptor(o, k)) o = Object.getPrototypeOf(o);
    const d = o ? Object.getOwnPropertyDescriptor(o, k) : null;
    if (!d) continue;
    if (d.set) Object.defineProperty(v, k, { configurable: true, enumerable: true, get() { return d.get.call(this); }, set: function __kerfSet(x) { if (x && !d.get.call(this)) note(k, frames()); d.set.call(this, x); } });
    else {
      let val = v[k];
      Object.defineProperty(v, k, { configurable: true, enumerable: true, get: () => val, set: function __kerfSet(x) { if (x && !val) note(k, frames()); val = x; } });
    }
  }
  const wrap = (o, k, kind, withWho = true, test = null) => {
    if (!o || typeof o[k] !== 'function') return;
    const f = o[k];
    o[k] = function __kerfWrap(...a) {
      if (!test || test.call(this)) note(kind, withWho ? frames() : '');
      return f.apply(this, a);
    };
  };
  wrap(v.pipe, 'reset', 'started again');
  wrap(v, 'setParts', 'parts taken in');
  wrap(v, 'overlaysChanged', 'overlays changed');
  wrap(v, 'syncOverlays', 'overlays synced');
  wrap(v, 'layoutStage', 'stage laid out');
  wrap(v, 'bevelReady', 'rounded edges', false);
  wrap(v, 'repickMeshes', 'meshes picked again');
  wrap(v.sky, 'render', 'sky map heights', false, function () { return this.dirty; });
  wrap(v.sky, 'render', 'sky map ground', false, function () { return !this.dirty; });
  if (v.photo) wrap(v.photo, 'sync', 'tracer takes the model');
  // a frame with a draw left out (the shader gate met a material it had not been handed): drawn again, whole
  const sb = window.__kerfDbg?.Gate?.shaderBuilds;
  if (typeof v.pipe?.frameDrawn === 'function') {
    const f = v.pipe.frameDrawn;
    v.pipe.frameDrawn = function __kerfWrap(...a) {
      const l = sb?.leftOut;
      const last = l?.length ? l[l.length - 1] : null;
      const partial = f.apply(this, a);
      if (partial) note('a draw left out of the frame', l ? l.slice(last ? l.lastIndexOf(last) + 1 : 0).map((x) => x.replace(/^\S+ s /, '')).join('; ').slice(0, 200) : '');
      return partial;
    };
  }
  const E = window.__kerfDbg?.E;
  if (E?.useDesign) E.useDesign.subscribe((s, p) => {
    if (s.meshVersion !== p.meshVersion) note('meshes', String(s.meshVersion));
    if (s.stage !== p.stage) note('stage', s.stage);
  });
  return true;
}

/** The lines: each time the picture started again (ms after t0), with what came since the time before; alike ones in a row as one. */
function text(causes, t0, untilMs = Infinity) {
  if (!causes) return '  (not watched)';
  const ev = causes.ev.map(([t, k, w]) => [t - t0, k, w]).filter(([t]) => t >= 0 && t <= untilMs);
  const rows = [];
  let since = [];
  for (const [t, k, w] of ev) {
    if (k === 'started again') {
      const what = [...new Set(since.map(([, kk, ww]) => (kk === 'meshes' ? 'meshes' : ww ? `${kk} ← ${ww}` : kk)))];
      rows.push({ t, line: `started again by ${w}${what.length ? `; since the last: ${what.join('; ')}` : ''}`, meshes: since.filter(([, kk]) => kk === 'meshes').map(([, , ww]) => ww) });
      since = [];
    } else since.push([t, k, w]);
  }
  const out = [];
  for (let i = 0; i < rows.length; ) {
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].line === rows[i].line) j++;
    const n = j - i + 1;
    const meshes = rows.slice(i, j + 1).flatMap((r) => r.meshes);
    out.push(`  ${n > 1 ? `${rows[i].t.toFixed(0)} to ${rows[j].t.toFixed(0)} ms, ${n} times` : `${rows[i].t.toFixed(0)} ms`}: ${rows[i].line}${meshes.length ? ` (meshes ${meshes[0]}${meshes.length > 1 ? ` to ${meshes[meshes.length - 1]}` : ''})` : ''}`);
    i = j + 1;
  }
  const rest = [...new Set(since.map(([, k, w]) => (w ? `${k} ← ${w}` : k)))];
  if (rest.length) out.push(`  after the last: ${rest.join('; ')}`);
  return out.length ? out.join('\n') : '  it did not start again';
}

module.exports = { install, text };
