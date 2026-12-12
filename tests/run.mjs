// End-to-end check on a phone-sized viewport using the synthetic demo room
// (known ground-truth geometry), so no model downloads are needed.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const PORT = 4179;
const out = 'test-results';
mkdirSync(out, { recursive: true });
const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
await new Promise((r) => { server.stdout.on('data', (d) => String(d).includes(String(PORT)) && r()); setTimeout(r, 5000); });

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
let fail = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fail++; };

await page.goto(`http://localhost:${PORT}/`);
await page.screenshot({ path: `${out}/1-home.png` });
await page.click('#btn-demo');
await page.waitForSelector('#editor.active', { timeout: 15000 }).catch(() => { console.log('ERRORS', errors); process.exit(1); });
await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/2-editor.png` });

// measurement accuracy vs ground truth
const dims = await page.evaluate(() => window.__rr.room.items.map((i) => ({ label: i.label, ...i.dims, x: i.pos[0], z: i.pos[1] })));
const { DEMO_TRUTH } = await import('../src/demo.js');
for (const t of DEMO_TRUTH.items) {
  const d = dims.find((x) => x.label === t.label);
  if (!d) { check(`detect ${t.label}`, false); continue; }
  const ew = Math.abs(d.w - t.w) / t.w, eh = Math.abs(d.h - t.h) / t.h, ez = Math.abs(d.z - t.z);
  check(`size ${t.label}`, ew < 0.1 && eh < 0.12 && ez < 0.15, `w ${d.w.toFixed(2)}/${t.w} h ${d.h.toFixed(2)}/${t.h} z ${d.z.toFixed(2)}/${t.z}`);
}

// drag the armchair left on the floor via touch-like pointer events
const box = await page.locator('#view').boundingBox();
const toScreen = async (u, v) => page.evaluate(([u, v]) => { const r = document.getElementById('view').getBoundingClientRect(); const c = document.getElementById('view'); return [r.left + (u * r.width) / c.width, r.top + (v * r.height) / c.height]; }, [u, v]);
const chair = await page.evaluate(() => { const r = window.__rr.room; const it = r.items.find((i) => i.label === 'armchair'); const s = r.screenRect(it); return { u: s.x + s.w / 2, v: s.y + s.h * 0.6, x0: it.pos[0], z0: it.pos[1], w0: s.w }; });
const [sx, sy] = await toScreen(chair.u, chair.v);
await page.mouse.move(sx, sy); await page.mouse.down();
for (let i = 1; i <= 15; i++) { await page.mouse.move(sx - i * 8, sy - i * 6); await page.waitForTimeout(16); }
await page.screenshot({ path: `${out}/3-dragging.png` });
await page.mouse.up();
await page.waitForTimeout(800);
const after = await page.evaluate(() => { const r = window.__rr.room; const it = r.items.find((i) => i.label === 'armchair'); const s = r.screenRect(it); return { x: it.pos[0], z: it.pos[1], w: s.w, y: it.y }; });
check('drag moves item in world', Math.abs(after.x - chair.x0) > 0.2, `x ${chair.x0.toFixed(2)} -> ${after.x.toFixed(2)}, z ${chair.z0.toFixed(2)} -> ${after.z.toFixed(2)}`);
check('perspective scaling (further = smaller)', after.z > chair.z0 ? after.w < chair.w0 : after.w >= chair.w0, `px width ${chair.w0.toFixed(0)} -> ${after.w.toFixed(0)}`);
check('item rests on floor', Math.abs(after.y) < 1e-3);
await page.screenshot({ path: `${out}/4-after-drag.png` });

// collision: push the coffee table into the sofa
const res = await page.evaluate(async () => {
  const r = window.__rr.room; const t = r.items.find((i) => i.label === 'coffee table'); const s = r.items.find((i) => i.label === 'sofa');
  r.startDrag(t, 0, 0); r.drag.grab = [0, 0]; r.drag.target = [s.pos[0], s.pos[1] + 0.2];
  for (let k = 0; k < 120; k++) r.step(1 / 60);
  r.endDrag(); for (let k = 0; k < 60; k++) r.step(1 / 60);
  const a = r.footprint(t), b = r.footprint(s);
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), oz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
  window.__rr.kick();
  return { overlap: ox > 0.01 && oz > 0.01, ox, oz };
});
check('collision prevents overlap', !res.overlap, JSON.stringify(res));

// gravity: lift an item and let it fall
const fall = await page.evaluate(() => { const r = window.__rr.room; const p = r.items.find((i) => i.label === 'potted plant'); p.y = 1; p.restParent = null; let t = 0; while (p.y > 0 && t < 200) { r.step(1 / 60); t++; } return { y: p.y, frames: t }; });
check('gravity drops item to floor', fall.y === 0 && fall.frames > 10, JSON.stringify(fall));

// stacking: put the plant on the coffee table
const stack = await page.evaluate(() => { const r = window.__rr.room; const p = r.items.find((i) => i.label === 'potted plant'); const t = r.items.find((i) => i.label === 'coffee table'); p.pos = [t.pos[0], t.pos[1] + t.dims.d / 2 - p.dims.d / 2]; p.y = t.dims.h + 0.3; p.restParent = null; for (let k = 0; k < 120; k++) r.step(1 / 60); return { y: p.y, top: t.dims.h, parent: p.restParent === t.id }; });
check('item lands on top of table', Math.abs(stack.y - stack.top) < 0.01 && stack.parent, JSON.stringify(stack));

// add a true-size box via the UI
await page.click('#tb-add');
await page.click('[data-i="2"]');
await page.waitForSelector('#sheet', { state: 'hidden' });
await page.waitForTimeout(400);
const nBoxes = await page.evaluate(() => window.__rr.room.items.filter((i) => i.kind === 'box').length);
check('add furniture box', nBoxes === 1);
await page.screenshot({ path: `${out}/5-added-box.png` });

// measure tool
await page.click('#tb-measure');
const m = await page.evaluate(() => { const r = window.__rr.room, c = r.camera; return [c.project([-1, 0, 2]), c.project([1, 0, 2])]; });
for (const p of m) { const [x, y] = await toScreen(p[0], p[1]); await page.mouse.click(x, y); }
const mlen = await page.evaluate(() => { const m = window.__rr.room.measure; return Math.hypot(m.a[0] - m.b[0], m.a[1] - m.b[1]); });
check('measure tool reads 2.00 m', Math.abs(mlen - 2) < 0.03, mlen.toFixed(3));
await page.click('#tb-measure');

// calibrate sheet opens and grid draws
await page.click('#tb-cal');
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/6-calibrate.png` });
await page.click('#c-done');

// persistence: reload and reopen
await page.waitForTimeout(1200);
await page.click('#ed-back');
await page.waitForSelector('#rooms li');
await page.reload();
await page.waitForSelector('#rooms li');
await page.click('#rooms li img');
await page.waitForSelector('#editor.active');
await page.waitForTimeout(300);
const reloaded = await page.evaluate(() => window.__rr.room.items.length);
check('room persists across reload', reloaded === 6, `items ${reloaded}`);
await page.screenshot({ path: `${out}/7-reloaded.png` });

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
server.kill();
console.log(fail ? `${fail} FAILED` : 'ALL PASSED');
process.exit(fail ? 1 : 0);
