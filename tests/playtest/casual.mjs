import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = [];
const dir = resolve(args[0] ?? '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);
const waitMs = Number(opt('--wait', '8000'));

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

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]')] });
const close = () => browser.close();
const out = 'out/playtest/casual';
mkdirSync(out, { recursive: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('console', m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(url + '?webgl2=1', { timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
await page.waitForTimeout(10000); await page.mouse.click(4, 4); await page.waitForTimeout(3000);
console.log('state', await page.evaluate(() => document.documentElement.dataset.starhermit + ' ' + document.body.innerText.slice(0, 300)));
let n = 0;
const shot = async () => { const f = `${out}/${String(++n).padStart(2, '0')}.png`; await page.screenshot({ path: f, timeout: 180000 }); console.log(f, Math.round(process.uptime())); };
const click = async (x, y, w = 1200) => { await page.mouse.move(x, y); await page.mouse.down(); await page.waitForTimeout(150); await page.mouse.up(); await page.waitForTimeout(w); };
await shot();
// STEPS: Play, then like a casual eye, read cube colours off the screen and tap a goal-coloured group.
await click(680, 83, 15000);
await shot();
const board = async () => {
  const b64 = (await page.screenshot({ timeout: 180000 })).toString('base64');
  return page.evaluate(async (d) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + d; await img.decode();
    const c = new OffscreenCanvas(img.width, img.height).getContext('2d'); c.drawImage(img, 0, 0);
    return [0, 1, 2, 3, 4, 5].map((j) => [0, 1, 2, 3, 4, 5].map((i) => {
      const [r, g, b] = c.getImageData(449 + 84 * i - 24, 140 + 84 * j, 1, 1).data;
      if (r > 170 && g > 140 && b < 110) return 'Y';
      if (r > 150 && g < 100) return 'R';
      if (g > r + 30 && g > b + 20) return 'G';
      if (b > r + 40) return 'B';
      return '.';
    }));
  }, b64);
};
const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
for (let m = 0; m < 14 && process.uptime() < 450; m++) {
  const g = await board(); const seen = new Set(); const groups = [];
  for (let j = 0; j < 6; j++) for (let i = 0; i < 6; i++) {
    if (g[j][i] === '.' || seen.has(i + ',' + j)) continue;
    const q = [[i, j]]; seen.add(i + ',' + j);
    for (let k = 0; k < q.length; k++) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = q[k][0] + dx, y = q[k][1] + dy;
      if (g[y]?.[x] === g[j][i] && !seen.has(x + ',' + y)) { seen.add(x + ',' + y); q.push([x, y]); }
    }
    if (q.length > 1) groups.push({ c: g[j][i], q });
  }
  const t = await text();
  console.log('move', m, g.map((r) => r.join('')).join('/'), t.slice(0, 300));
  if (!groups.length || !/Goals/.test(t)) break;
  const need = (c) => { const name = { R: 'Cherry', Y: 'Lemon' }[c]; const r = name && t.match(new RegExp(name + ' (\\d+) / (\\d+)')); return r && +r[1] < +r[2] ? 100 : 0; };
  groups.sort((a, b) => need(b.c) + b.q.length - need(a.c) - a.q.length);
  const [i, j] = groups[0].q[0];
  await click(449 + 84 * i, 140 + 84 * j, 10000); await shot();
}
await page.waitForTimeout(15000); await shot();
console.log('end', await text());
const next = page.getByRole('button', { name: /next|continue/i }).first();
if (await next.count()) { await next.click({ timeout: 60000 }); await page.waitForTimeout(20000); await shot(); console.log('next', await text()); }
await close(); server.close(); process.exit(0);
