// Phone first-timer playtest: touch only.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
const dir = resolve('.');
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
// Software WebGPU screenshots come out blank on the workers: try launches until a frame is drawn.
const extra = JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]');
const base = ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', ...extra];
const variants = [
  ['headed-gl-llvmpipe', false, ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist']],
  ['headed-swiftshader-webgl', false, ['--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist']],
  ['headless-gl-vulkan', true, ['--use-angle=swiftshader', '--ignore-gpu-blocklist']],
  ['headed-webgpu', false, ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--use-angle=vulkan', '--enable-features=Vulkan', '--ignore-gpu-blocklist']],
];
let browser, ctx, page, close;
for (const [name, headless, args] of variants) {
  let xvfb;
  if (!headless) { xvfb = (await import('node:child_process')).spawn('Xvfb', [':99', '-screen', '0', '1280x1000x24'], { stdio: 'ignore' }); xvfb.on('error', () => {}); await new Promise((r) => setTimeout(r, 2000)); }
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless, args: [...base, ...args], env: { ...process.env, DISPLAY: ':99' } });
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
    await page.waitForTimeout(8000);
    await page.mouse.click(4, 4); await page.waitForTimeout(3000);
    const size = (await page.screenshot()).length;
    const state = await page.evaluate(() => document.documentElement.dataset.starhermit);
    console.log('variant', name, state, size);
    close = async () => { await browser.close(); xvfb?.kill(); };
    if (state === 'running' && size > 15000) break;
  } catch (e) { console.log('variant', name, e.message.split('\n')[0]); }
  await browser?.close(); xvfb?.kill(); page = null;
}
if (!page) { console.log('no variant draws'); server.close(); process.exit(1); }
page.on('pageerror', (e) => console.log('pageerror', e.message));
mkdirSync('out/playtest/phone', { recursive: true });
let n = 0;
const wait = (ms) => page.waitForTimeout(ms);
const shot = async () => {
  const f = String(++n).padStart(2, '0');
  for (let i = 0; i < 8; i++) {
    try { await page.screenshot({ path: `out/playtest/phone/${f}.png` }); console.log('shot', f); return; } catch (e) { await wait(2000); }
  }
  console.log('shot failed', f);
};
const tap = async (x, y, ms = 1500) => { await page.touchscreen.tap(x, y); await wait(ms); };

// Look at the screen like a player: sample the 6x6 board, tap the best group.
const XS = [54, 110, 166, 222, 279, 335], YS = [280, 337, 393, 449, 504, 559];
// The board sits mid-canvas, and the canvas top moves with the tip panel.
const look = async () => {
  const b64 = (await page.screenshot()).toString('base64');
  const top = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const c = new OffscreenCanvas(390, 844).getContext('2d'); c.drawImage(img, 0, 0);
    for (let y = 60; y < 400; y++) { const [r, g, b] = c.getImageData(2, y, 1, 1).data; if (Math.abs(r - 210) < 12 && Math.abs(g - 194) < 12 && Math.abs(b - 170) < 12) return y; }
    return 103;
  }, b64);
  const mid = (top + 741) / 2; YS.forEach((_, i) => { YS[i] = Math.round(mid - 140 + i * 56); });
  return page.evaluate(async ([b64, XS, YS]) => {
    const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const c = new OffscreenCanvas(390, 844).getContext('2d'); c.drawImage(img, 0, 0);
    return YS.map((y) => XS.map((x) => {
      const [r, g, b] = c.getImageData(x - 14, y - 12, 1, 1).data;
      const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
      if (mx < 130 || d < 50) return '.';
      const h = (60 * (mx === r ? (g - b) / d : mx === g ? 2 + (b - r) / d : 4 + (r - g) / d) + 360) % 360;
      return h < 20 || h > 340 ? 'R' : h < 65 ? 'Y' : h < 170 ? 'G' : h < 260 ? 'B' : 'P';
    }));
  }, [b64, XS, YS]);
};
const best = (g, want) => {
  const seen = new Set(); let top = null;
  for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) {
    if (seen.has(r * 6 + c) || g[r][c] === '.') continue;
    const st = [[r, c]], cells = []; seen.add(r * 6 + c);
    while (st.length) { const [a, b] = st.pop(); cells.push([a, b]);
      for (const [x, y] of [[a + 1, b], [a - 1, b], [a, b + 1], [a, b - 1]]) if (g[x]?.[y] === g[r][c] && !seen.has(x * 6 + y)) { seen.add(x * 6 + y); st.push([x, y]); } }
    const v = cells.length * (want.includes(g[r][c]) ? 10 : 1);
    if (cells.length > 1 && (!top || v > top.v)) top = { v, r, c, n: cells.length, col: g[r][c] };
  }
  return top;
};
// Stage 4 is played carelessly (smallest group) to see a loss.
const worst = (g) => {
  for (let r = 5; r >= 0; r--) for (let c = 0; c < 6; c++) if (g[r][c] !== '.' && (g[r][c + 1] === g[r][c] || g[r + 1]?.[c] === g[r][c])) return { r, c, n: 2, col: g[r][c] };
  return null;
};
const play = async (want, label) => {
  for (let m = 1; m <= (label === 's4' ? 40 : 22); m++) {
    const g = await look(), t = label === 's4' ? worst(g) : best(g, want);
    console.log(label, m, g.map((r) => r.join('')).join('/'), t && t.col + t.n);
    if (!t || g.flat().filter((x) => x === '.').length > 8) break;
    await tap(XS[t.c], YS[t.r], 3000);
    if (m === 1 || m % 5 === 0) await shot();
  }
  await wait(8000); await shot();
};
await shot();                       // title
await tap(132, 299, 5000); await shot();   // Play (stage start)
await wait(9000);
await play(['R', 'Y'], 's1');
for (const [s, w] of [['s2', ['R', 'Y']], ['s3', ['R', 'G', 'B']], ['s4', ['R', 'Y', 'G', 'B']]]) { await tap(73, 621, 7000); await shot(); await wait(6000); await shot(); await play(w, s); }
await close(); server.close();
