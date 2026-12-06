// Runs the wind tunnel on this computer's graphics card on cases with a known answer, and writes how close each came,
// how long it took and how fast the solver stepped on each level of the tunnel.
//   node bench/aero.cjs <out.json> <case>:<Re>:<quality>[:<cells>] ...
// e.g. sphere:1e4:standard sphere:1e5:fine sphere:200:standard:2e6 ahmed25:0:standard. A sphere's drag is compared
// with Clift, Grace and Weber's correlation of the measured data, the Ahmed car body's (ahmed25, ahmed35: its slant)
// with Ahmed, Ramm and Faltin's measurements. WALL=0 runs without the wall model, LEVELS=0 without the finer cells
// near the walls, HALF=0 with 32-bit lattices, BACKEND=cpu on the page's CPU solver, MINUTES=<n> stops a case after
// n minutes (30).
// Run it from the repository (it builds bench/aero-page.ts with the repository's esbuild) with playwright-core (or
// playwright) where Node finds it (NODE_PATH, as for measure.cjs). On Windows it drives the installed Microsoft Edge
// in a window (its WebGPU on the graphics card); leave the window alone. Elsewhere a bundled Chromium with software
// WebGPU (SwiftShader): right answers, but its times mean nothing.
const find = (name) => { try { return require(name); } catch { try { return require(require.resolve(name, { paths: [process.cwd()] })); } catch { return null; } } };
const pw = find('playwright-core') ?? find('playwright');
if (!pw) { console.error('playwright-core is not installed here: run this from a folder that has it (npm i playwright-core)'); process.exit(1); }
const esbuild = find('esbuild');
if (!esbuild) { console.error('esbuild was not found: run this from the repository after npm install'); process.exit(1); }
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const [outFile, ...specs] = process.argv.slice(2);
if (!outFile || !specs.length) { console.error('usage: node bench/aero.cjs <out.json> <case>:<Re>:<quality>[:<cells>] ...'); process.exit(1); }
const WIN = process.platform === 'win32';
const minutes = Number(process.env.MINUTES || 30);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kerf-aero-bench-'));
  const page = { entryPoints: [path.join(__dirname, 'aero-page.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022' };
  await esbuild.build({ ...page, outfile: path.join(dir, 'page.js'), logLevel: 'warning' });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Wind tunnel bench</title><script type="module" src="page.js"></script>');
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname === '/page.js' ? 'page.js' : 'index.html';
    res.setHeader('content-type', name.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(fs.readFileSync(path.join(dir, name)));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  const launch = WIN
    ? { channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist', '--force_high_performance_gpu'] }
    : { args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--disable-vulkan-surface'] };
  const browser = await pw.chromium.launch(launch);
  const results = [];
  try {
    for (const spec of specs) {
      const [name, re, quality = 'standard', cells = ''] = spec.split(':');
      const q = new URLSearchParams({ case: name, re, quality, minutes: String(minutes) });
      if (cells) q.set('cells', cells);
      if (process.env.WALL === '0') q.set('wall', '0');
      if (process.env.LEVELS) q.set('levels', process.env.LEVELS);
      if (process.env.HALF === '0') q.set('half', '0');
      if (process.env.BACKEND) q.set('backend', process.env.BACKEND);
      const page = await browser.newPage();
      page.on('console', (m) => console.log(`  [${spec}] ${m.text()}`));
      page.on('pageerror', (e) => console.log(`  [${spec}] page error: ${e.message}`));
      const started = Date.now();
      await page.goto(`http://127.0.0.1:${port}/?${q}`);
      await page.waitForFunction(() => window.__aero && window.__aero.done, null, { timeout: (minutes + 10) * 60e3, polling: 1000 });
      const got = await page.evaluate(() => window.__aero);
      await page.close();
      const r = got.error ? { spec, error: got.error } : { spec, ...got.result, wallClock: Math.round((Date.now() - started) / 1e3) };
      console.log(JSON.stringify(r));
      results.push(r);
      fs.writeFileSync(outFile, JSON.stringify(results, null, 1));
    }
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
