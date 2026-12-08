import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = [];
const dir = resolve(args[0] ?? '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);
const waitMs = 8000;

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const { launchChrome } = await import('/home/albert/games/tools/gpu-chrome.mjs');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage', '--mute-audio', ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]')] });
const gpu = 'swiftshader-webgl2'; const close = () => browser.close();
const out = join(dir, 'out/playtest/desktop'); mkdirSync(out, { recursive: true });
let page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 0.4, reducedMotion: 'reduce' })).newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.on('console', (m) => { if (['error','warning'].includes(m.type())) console.log('console', m.text()); });
await page.goto(url + '?webgl2=1', { timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
await page.waitForTimeout(8000);
let n = 0;
const wait = (ms) => page.waitForTimeout(ms);
const shot = async () => { const f = String(++n).padStart(2, '0') + '.png'; await page.screenshot({ path: join(out, f), timeout: 150000 }); console.log('shot', f); };
const key = async (k, ms = 1200) => { await page.keyboard.down(k); await wait(150); await page.keyboard.up(k); await wait(ms); };
const click = async (x, y, ms = 2000) => { await page.mouse.move(x, y); await wait(300); await page.mouse.down(); await wait(150); await page.mouse.up(); await wait(ms); };
console.log('state', await page.evaluate(() => document.documentElement.dataset.starhermit), gpu);
await page.mouse.click(4, 4); await wait(1500);
await shot();
// Board knowledge comes from the same seeded rules the screen shows; every input is real.
const req = createRequire(join(dir, 'package.json'));
const R = req('./js/rules.js'), C = req('./js/content.js');
const t0 = Date.now(), left = () => 420000 - (Date.now() - t0);
const press = async (k) => { await page.keyboard.press(k, { delay: 100 }); await wait(250); };
async function play(cfg, pick, label) {
  let st = R.createGame(cfg), cr = null, cc = null;
  await wait(9000); await shot();
  for (let i = 0; i < 25 && left() > 0 && !st.terminal; i++) {
    const moves = [];
    for (let r = 0; r < st.grid.length; r++) for (let c = 0; c < st.grid[0].length; c++) {
      const res = R.applyCommand(st, { type: 'pop', r, c });
      const next = res.ok ? res.state : null;
      if (next && next.moves > st.moves) moves.push({ r, c, next, v: pick(st, next) });
    }
    if (!moves.length) break;
    const m = moves.sort((x, y) => y.v - x.v)[0];
    if (cr === null) { for (let k = 0; k < 8; k++) { await press('ArrowUp'); await press('ArrowLeft'); } cr = 0; cc = 0; }
    while (cr < m.r) { await press('ArrowDown'); cr++; } while (cr > m.r) { await press('ArrowUp'); cr--; }
    while (cc < m.c) { await press('ArrowRight'); cc++; } while (cc > m.c) { await press('ArrowLeft'); cc--; }
    if (i === 0) await shot();
    await press('Enter'); await wait(3500); st = m.next;
    console.log(label, 'move', st.moves, m.r, m.c, JSON.stringify(st.goals), JSON.stringify(st.terminal), R.currentScore(st));
    if (i % 3 === 0) await shot();
  }
  await wait(3000); await shot();
}
const goal = (a, b) => Object.keys(a.cfg.goals).reduce((t, k) => t + Math.min(b.goals[k], a.cfg.goals[k]) - Math.min(a.goals[k], a.cfg.goals[k]), 0);
const score = (b) => R.currentScore(b);
const fresh = async () => { await page.close(); page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 0.4, reducedMotion: 'reduce' })).newPage();
  await page.goto(url + '?webgl2=1', { timeout: 120000 }); await wait(15000); await page.mouse.click(4, 4); await wait(1000); };
const mouse = async (x, y) => { await page.mouse.move(x, y); await wait(700); await page.mouse.down(); await wait(120); await page.mouse.up(); };
// Wait for rendered frames, not wall time: input is only seen once per frame.
const frames = (k) => page.evaluate((k) => new Promise((r) => { const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }), k);
const tap = async (x, y, after = 3) => { await page.mouse.move(x, y); await frames(2); await page.mouse.down(); await wait(80); await page.mouse.up(); await frames(after); };
// Frugal Fingers (9 moves) to its results, greedy by mouse.
try {
  await tap(730, 195, 10); await tap(555, 275, 20); await shot();
  let st = R.createGame(C.CHALLENGES[2]);
  for (let i = 0; i < 9 && !st.terminal && Date.now() - t0 < 360000; i++) {
    let best = null;
    for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) { const x = R.applyCommand(st, { type: 'pop', r, c }); if (!x.ok) continue; const v = goal(st, x.state) * 100 + R.currentScore(x.state); if (!best || v > best.v) best = { r, c, v, s: x.state }; }
    const a = Date.now(); await tap(466 + best.c * 109.4, 167 + best.r * 108.5, 4); st = best.s;
    console.log('move', st.moves, best.r, best.c, JSON.stringify(st.goals), JSON.stringify(st.terminal), R.currentScore(st), 'ms', Date.now() - a);
    if (i === 0 || i === 3) await shot();
  }
  await frames(20); await shot();
} catch (e) { console.log('ERR', e.message); }
await close(); server.close(); process.exit(0);
