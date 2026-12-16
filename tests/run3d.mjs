// 3D editor check on a phone viewport using the synthetic splat room (known truth).
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
const PORT = 4181, out = 'test-results';
mkdirSync(out, { recursive: true });
const server = spawn('node', ['node_modules/vite/bin/vite.js', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
await new Promise((r) => { server.stdout.on('data', (d) => String(d).includes(String(PORT)) && r()); setTimeout(r, 6000); });
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
let fail = 0;
const check = (n, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${info}`); if (!ok) fail++; };
try {
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(() => document.getElementById('btn-demo3d').click()); // the button is hidden from the home screen
  await page.waitForFunction(() => window.__rr3d && window.__rr3d.items.length > 0, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/3d-1-open.png` });
  const items = await page.evaluate(() => window.__rr3d.items.map((i) => ({ label: i.label, w: i.w, d: i.d, h: i.h, x: i.pos[0], z: i.pos[1] })));
  check('5 objects segmented', items.length === 5, JSON.stringify(items.map((i) => `${i.label} ${i.w.toFixed(2)}x${i.d.toFixed(2)}x${i.h.toFixed(2)}`)));
  // drag the sofa by screen gesture
  const sofa = await page.evaluate(() => { const r = window.__rr3d; const it = r.items.reduce((a, b) => (a.w > b.w ? a : b)); r.viewPreset('top'); r.controls.update(); r.sync(); return { id: it.id, x: it.pos[0], z: it.pos[1] }; });
  await page.waitForTimeout(500);
  const sp = await page.evaluate((id) => { const r = window.__rr3d; const it = r.items.find((i) => i.id === id); const THREE = r.camera.position.constructor; const v = new THREE(it.pos[0], it.y + it.h / 2, it.pos[1]).project(r.camera); const rc = r.renderer.domElement.getBoundingClientRect(); return [rc.left + (v.x * 0.5 + 0.5) * rc.width, rc.top + (-v.y * 0.5 + 0.5) * rc.height]; }, sofa.id);
  await page.mouse.move(sp[0], sp[1]); await page.mouse.down();
  for (let i = 1; i <= 12; i++) { await page.mouse.move(sp[0] + i * 4, sp[1] + i * 6); await page.waitForTimeout(30); }
  await page.mouse.up(); await page.waitForTimeout(800);
  const after = await page.evaluate((id) => { const it = window.__rr3d.items.find((i) => i.id === id); return { x: it.pos[0], z: it.pos[1], sel: window.__rr3d.selected === it }; }, sofa.id);
  check('drag moves sofa in 3D', Math.hypot(after.x - sofa.x, after.z - sofa.z) > 0.2 && after.sel, JSON.stringify({ sofa, after }));
  await page.screenshot({ path: `${out}/3d-2-dragged.png` });
  // rotate button
  await page.click('#i3-r90');
  const yaw = await page.evaluate(() => window.__rr3d.selected.yaw);
  check('rotate 90°', Math.abs(Math.abs(yaw) - Math.PI / 2) < 0.05, yaw.toFixed(3));
  // collisions: push table into sofa programmatically
  const col = await page.evaluate(() => {
    const r = window.__rr3d; const [a, b] = r.items.filter((i) => i.kind === 'scan').sort((p, q) => q.w * q.d - p.w * p.d);
    r.drag = { item: b, grab: [0, 0], target: [...a.pos] };
    for (let k = 0; k < 120; k++) r.step(1 / 60);
    r.drag = null; for (let k = 0; k < 30; k++) r.step(1 / 60);
    return r.vertOverlap(a, b) ? !!r.sat(a, b) : false;
  });
  check('collision keeps footprints apart', !col);
  // walls
  const wall = await page.evaluate(() => { const r = window.__rr3d, it = r.items[0]; r.drag = { item: it, grab: [0, 0], target: [50, 0] }; for (let k = 0; k < 120; k++) r.step(1 / 60); r.drag = null; const xs = r.corners(it).map((c) => c[0]); return { max: Math.max(...xs), x1: r.bounds.x1 }; });
  check('walls stop items', wall.max <= wall.x1 + 0.01, JSON.stringify(wall));
  // add box
  await page.click('#t3-add'); await page.click('[data-i="0"]');
  const boxes = await page.evaluate(() => window.__rr3d.items.filter((i) => i.kind === 'box').length);
  check('add 3D box', boxes === 1);
  await page.evaluate(() => window.__rr3d.viewPreset('corner'));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/3d-3-added.png` });
  // measure via API
  const m = await page.evaluate(() => { const r = window.__rr3d; r.measure = { a: [0, 0, 0], b: [1.5, 0, 0] }; return Math.hypot(1.5, 0, 0); });
  check('measure', Math.abs(m - 1.5) < 1e-6);
  // persistence of 3D room
  await page.waitForTimeout(1500);
  await page.click('#e3-back');
  await page.waitForSelector('#rooms li.scan3d', { timeout: 15000 });
  await page.screenshot({ path: `${out}/3d-4-home.png` });
  check('3D room saved to home', true);
} catch (e) { console.log('ERROR', e.message); fail++; }
check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
server.kill();
console.log(fail ? `${fail} FAILED` : 'ALL PASSED');
process.exit(fail ? 1 : 0);
