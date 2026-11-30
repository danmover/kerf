// Picture tests: opens tests/looks/index.html (a scene under every lighting set, a ball of every material and finish,
// copies faded back) in Chromium with software graphics, and fails when a picture looks different from its reference
// in ./ref by more than LIMIT (mean FLIP). Pictures go to ./out, with a report.
//   node tests/looks/run.cjs [--update] [--only <name part>]
// --update writes the pictures as the new references (after a change that is meant to change the look).
// Needs playwright (CI: npm i --no-save playwright && npx playwright install --with-deps chromium).
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

/** the most a picture may differ from its reference (mean FLIP): software graphics on another processor differs by
 * a little; a change to a material or light differs by more */
const LIMIT = 0.02;
const root = path.resolve(__dirname, '..', '..');
const here = __dirname;
const args = process.argv.slice(2);
const update = args.includes('--update');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';

(async () => {
  const t0 = Date.now();
  const { createServer } = await import('vite');
  const server = await createServer({ root, configFile: path.join(root, 'vite.config.ts'), logLevel: 'error', server: { port: 5390, strictPort: false, hmr: false } });
  await server.listen();
  const base = server.resolvedUrls.local[0];
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  let failed = false;
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
    page.on('console', (m) => { if (m.type() === 'error') console.log('page error:', m.text().slice(0, 400)); });
    page.on('pageerror', (e) => console.log('page error:', String(e).slice(0, 400)));
    await page.goto(`${base}tests/looks/index.html${only ? `?only=${encodeURIComponent(only)}` : ''}`);
    await page.waitForFunction(() => window.__looks && window.__looks.done, null, { timeout: 40 * 60 * 1000, polling: 1000 });
    const res = await page.evaluate(() => window.__looks);
    if (res.error) {
      console.log('the page failed:', res.error);
      failed = true;
    }
    const outDir = path.join(here, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const rows = [];
    for (const r of res.results) {
      const file = `${r.name}.png`;
      const png = Buffer.from(r.png.split(',')[1], 'base64');
      fs.writeFileSync(path.join(outDir, file), png);
      if (update) fs.writeFileSync(path.join(here, 'ref', file), png);
      const bad = !update && (r.score === null || r.score > LIMIT);
      if (bad) failed = true;
      rows.push({ name: r.name, score: r.score, ms: r.ms, bad });
      console.log(`${bad ? 'FAIL' : 'ok  '} ${r.name.padEnd(34)} ${r.score === null ? 'no reference' : r.score.toFixed(4)}  ${r.ms} ms${r.note ? `  (${r.note})` : ''}`);
    }
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ limit: LIMIT, rows }, null, 1));
    if (!res.results.length) failed = true;
    console.log(`${res.results.length} pictures, ${rows.filter((r) => r.bad).length} different, worst ${Math.max(0, ...rows.map((r) => r.score ?? 0)).toFixed(4)} (limit ${LIMIT}), ${((Date.now() - t0) / 1000).toFixed(0)} s${update ? '; references written' : ''}`);
  } finally {
    await browser.close();
    await server.close();
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
