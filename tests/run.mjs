// End-to-end check on a phone-sized viewport using the synthetic demo room
// (known ground-truth geometry), so no model downloads are needed.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const PORT = 4179;
const out = 'test-results';
mkdirSync(out, { recursive: true });
const server = spawn('node', ['node_modules/vite/bin/vite.js', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
await new Promise((r) => { server.stdout.on('data', (d) => /Local/.test(String(d)) && r()); setTimeout(r, 6000); });

// software WebGL so the 3D view renders on machines without a GPU
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (/save failed/.test(m.text())) console.log('SAVE', m.text()); }); page.on('console', (m) => m.type() === 'error' && !/adapter|GPU stall/i.test(m.text()) && errors.push(m.text()));
let fail = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fail++; };
const done = async () => { await browser.close(); server.kill(); console.log(fail ? `${fail} FAILED` : 'ALL PASSED'); process.exit(fail ? 1 : 0); };
const settle = (ms = 500) => page.waitForTimeout(ms);
/** How far the 3D view at the photo's own viewpoint is from the photo itself (mean abs difference, 0-255). */
const fidelity = () => page.evaluate(() => {
  const { room, view } = window.__rr; view.render();
  const c = document.createElement('canvas'); c.width = room.w; c.height = room.h; const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(view.canvas, 0, 0, room.w, room.h); const a = g.getImageData(0, 0, room.w, room.h).data;
  g.drawImage(room.image, 0, 0); const b = g.getImageData(0, 0, room.w, room.h).data;
  let s = 0; for (let i = 0; i < a.length; i += 4) s += (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
  return s / (a.length / 4);
});
const client = (p) => page.evaluate((p) => window.__rr.view.toClient(p), p);

await page.goto(`http://localhost:${PORT}/`);
await page.screenshot({ path: `${out}/1-home.png` });

// ---- the real-photo sample room
await page.click('#btn-sample');
await page.waitForSelector('#editor.active', { timeout: 20000 }).catch(() => { console.log('ERRORS', errors); process.exit(1); });
await settle(700);
await page.screenshot({ path: `${out}/2-sample-photo-view.png` });
const f1 = await fidelity();
check('sample room: 3D view from the photo spot matches the photo', f1 < 2.5, `mean diff ${f1.toFixed(2)}/255`);
const sample = await page.evaluate(() => { const r = window.__rr.room; return { n: r.items.length, seen: r.shell.seen, wall: r.items.filter((i) => i.mode === 'wall').map((i) => i.label), fills: r.items.filter((i) => i.fill).map((i) => i.label) }; });
check('sample room: walls recovered, picture hangs on the wall', sample.seen && sample.wall.includes('painting'), JSON.stringify(sample));
check('sample room: sofa hidden behind the ottoman is completed', sample.fills.includes('sofa'));
await page.evaluate(() => { const { view, kick } = window.__rr; view.orbitBy(-20, 10); kick(); });
await settle();
await page.screenshot({ path: `${out}/3-sample-look-around.png` });
await page.click('#ed-back');
await page.waitForSelector('#home.active');

// ---- synthetic room with known geometry
await page.evaluate(() => document.getElementById('btn-demo').click());
await page.waitForSelector('#editor.active', { timeout: 15000 });
await settle(600);
const f2 = await fidelity();
check('3D view from the photo spot matches the photo', f2 < 1.5, `mean diff ${f2.toFixed(2)}/255`);

// measurement accuracy vs ground truth
const dims = await page.evaluate(() => window.__rr.room.items.map((i) => ({ label: i.label, ...i.dims, x: i.pos[0], z: i.pos[1] })));
const { DEMO_TRUTH } = await import('../src/demo.js');
for (const t of DEMO_TRUTH.items) {
  const d = dims.find((x) => x.label === t.label);
  if (!d) { check(`detect ${t.label}`, false); continue; }
  const ew = Math.abs(d.w - t.w) / t.w, eh = Math.abs(d.h - t.h) / t.h, ez = Math.abs(d.z - t.z);
  check(`size ${t.label}`, ew < 0.1 && eh < 0.12 && ez < 0.15, `w ${d.w.toFixed(2)}/${t.w} h ${d.h.toFixed(2)}/${t.h} z ${d.z.toFixed(2)}/${t.z}`);
}
// the walls, including the corners hidden behind furniture
const walls = await page.evaluate(() => { const s = window.__rr.room.shell; return { back: s.radiusAt(0), left: s.radiusAt(Math.atan2(-2.3, 3.5)) * Math.sin(Math.atan2(2.3, 3.5)), cornerL: s.inside(-2.2, 4.8), beyond: s.inside(-2.4, 4.8), yaw: window.__rr.room.camera.yaw }; });
const R = DEMO_TRUTH.room;
check('back wall distance', Math.abs(walls.back - R.z1) < 0.08, `${walls.back.toFixed(2)} / ${R.z1}`);
check('side wall distance', Math.abs(walls.left - 2.3) < 0.08, `${walls.left.toFixed(2)} / 2.3`);
check('corner hidden by furniture is recovered', walls.cornerL > 0 && walls.beyond < 0, JSON.stringify(walls));
check('room axes follow the walls', Math.abs(walls.yaw) < 1.5, `yaw ${walls.yaw.toFixed(2)}°`);

// walls: an item cannot be pushed out of the room
const wall = await page.evaluate(() => {
  const r = window.__rr.room; const p = r.items.find((i) => i.label === 'potted plant');
  r.startDrag(p, null); r.drag.target = [-4, 3];
  for (let k = 0; k < 200; k++) r.step(1 / 60);
  r.endDrag(); for (let k = 0; k < 30; k++) r.step(1 / 60);
  const x0 = r.footprint(p).x0; r.undo();
  return x0;
});
check('walls stop furniture', wall > -2.33 && wall < -2.22, `left edge at x ${wall.toFixed(2)} (wall at -2.30)`);

// drag the armchair with a real pointer gesture
const chair = await page.evaluate(() => { const r = window.__rr.room; const it = r.items.find((i) => i.label === 'armchair'); return { x0: it.pos[0], z0: it.pos[1], grab: [it.pos[0], 0.45, it.pos[1]] }; });
const [sx, sy] = await client(chair.grab);
await page.mouse.move(sx, sy); await page.mouse.down();
for (let i = 1; i <= 15; i++) { await page.mouse.move(sx - i * 6, sy + i * 4); await page.waitForTimeout(16); }
await page.screenshot({ path: `${out}/4-dragging.png` });
await page.mouse.up();
await settle(800);
const after = await page.evaluate(() => { const r = window.__rr.room; const it = r.items.find((i) => i.label === 'armchair'); return { x: it.pos[0], z: it.pos[1], y: it.y, sel: r.selected === it }; });
check('drag moves item across the floor', after.x < chair.x0 - 0.2 && after.z < chair.z0 - 0.1 && after.sel, `x ${chair.x0.toFixed(2)} -> ${after.x.toFixed(2)}, z ${chair.z0.toFixed(2)} -> ${after.z.toFixed(2)}`);
check('item rests on floor', Math.abs(after.y) < 1e-3);
await page.screenshot({ path: `${out}/5-after-drag.png` });

// turn it 90°
const fp0 = await page.evaluate(() => { const r = window.__rr.room; return r.footprint(r.selected); });
await page.click('#ip-rot');
await settle(300);
const fp1 = await page.evaluate(() => { const r = window.__rr.room; const it = r.selected; return { f: r.footprint(it), rot: it.rot, w: it.dims.w, d: it.dims.d }; });
check('turn 90° swaps the footprint', fp1.rot === 90 && Math.abs((fp1.f.x1 - fp1.f.x0) - fp1.d) < 1e-6 && Math.abs((fp1.f.z1 - fp1.f.z0) - fp1.w) < 1e-6, JSON.stringify(fp0));

// look around by dragging empty floor, then back to the photo view
const [ex, ey] = await client([1.3, 0, 1.9]);
await page.mouse.move(ex, ey); await page.mouse.down();
for (let i = 1; i <= 10; i++) { await page.mouse.move(ex + i * 9, ey - i * 3); await page.waitForTimeout(16); }
await page.mouse.up();
await settle(300);
const yaw = await page.evaluate(() => window.__rr.view.view.yaw);
check('dragging the room looks around', Math.abs(yaw) > 5, `yaw ${yaw.toFixed(1)}°`);
await page.screenshot({ path: `${out}/6-look-around.png` });
await page.click('#vw-top'); await settle(800);
await page.screenshot({ path: `${out}/7-from-above.png` });
check('view from above', await page.evaluate(() => window.__rr.view.view.mode === 'top'));
await page.click('#vw-photo'); await settle(800);
check('back to the photo view', await page.evaluate(() => window.__rr.view.atPhoto));

// collision: push the coffee table into the sofa
const res = await page.evaluate(async () => {
  const r = window.__rr.room; const t = r.items.find((i) => i.label === 'coffee table'); const s = r.items.find((i) => i.label === 'sofa');
  r.startDrag(t, null); r.drag.target = [s.pos[0], s.pos[1] + 0.2];
  for (let k = 0; k < 120; k++) r.step(1 / 60);
  r.endDrag(); for (let k = 0; k < 60; k++) r.step(1 / 60);
  const a = r.footprint(t), b = r.footprint(s);
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), oz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
  window.__rr.kick();
  return { overlap: ox > 0.01 && oz > 0.01, ox, oz };
});
check('collision prevents overlap', !res.overlap, JSON.stringify(res));

// gravity: lift an item and let it fall
const fall = await page.evaluate(() => { const r = window.__rr.room; const p = r.items.find((i) => i.label === 'potted plant'); p.pos = [-1.5, 1.6]; p.y = 1; p.restParent = null; let t = 0; while (p.y > 0 && t < 200) { r.step(1 / 60); t++; } return { y: p.y, frames: t }; });
check('gravity drops item to floor', fall.y === 0 && fall.frames > 10, JSON.stringify(fall));

// stacking: put the plant on the coffee table
const stack = await page.evaluate(() => { const r = window.__rr.room; const p = r.items.find((i) => i.label === 'potted plant'); const t = r.items.find((i) => i.label === 'coffee table'); p.pos = [t.pos[0], t.pos[1] + t.dims.d / 2 - p.dims.d / 2]; p.y = t.dims.h + 0.3; p.restParent = null; for (let k = 0; k < 120; k++) r.step(1 / 60); window.__rr.kick(); return { y: p.y, top: t.dims.h, parent: p.restParent === t.id }; });
check('item lands on top of table', Math.abs(stack.y - stack.top) < 0.01 && stack.parent, JSON.stringify(stack));

// add a true-size box via the UI
await page.click('#tb-add');
await page.click('[data-i="2"]');
await page.waitForSelector('#sheet', { state: 'hidden' });
await settle(400);
const nBoxes = await page.evaluate(() => window.__rr.room.items.filter((i) => i.kind === 'box').length);
check('add furniture box', nBoxes === 1);
await page.screenshot({ path: `${out}/8-added-box.png` });

// measure tool: two taps on the floor, 2 m apart
await page.click('#tb-measure');
// pick two clear floor spots that are on screen and not covered by furniture
const spots = await page.evaluate(() => {
  const { view } = window.__rr;
  const ok = (p) => { const [x, y] = view.toClient(p); if (document.elementFromPoint(x, y) !== view.canvas) return null; const s = view.surfacePoint(x, y); return s && Math.abs(s[1]) < 0.02 && Math.hypot(s[0] - p[0], s[2] - p[2]) < 0.03 ? [x, y] : null; };
  for (let z = 1.3; z < 3.2; z += 0.1) for (let x = -2; x <= 0; x += 0.1) { const a = ok([x, 0, z]), b = ok([x + 2, 0, z]); if (a && b) return [a, b]; }
  return null;
});
check('two clear floor spots to measure between', !!spots);
for (const [x, y] of spots || []) { await page.mouse.click(x, y); await settle(150); }
const mlen = await page.evaluate(() => { const m = window.__rr.room.measure; return m && m.b ? Math.hypot(m.a[0] - m.b[0], m.a[1] - m.b[1], m.a[2] - m.b[2]) : -1; });
check('measure tool reads 2.00 m', Math.abs(mlen - 2) < 0.04, mlen.toFixed(3));
await page.screenshot({ path: `${out}/9-measure.png` });
await page.click('#tb-measure');

// calibrate sheet opens and the floor grid draws
await page.click('#tb-cal');
await settle(300);
await page.screenshot({ path: `${out}/10-calibrate.png` });
await page.click('#c-done');

// persistence: reload and reopen
await settle(1200);
await page.click('#ed-back');
await page.waitForSelector('#rooms li');
await page.evaluate(() => window.__rr.saved); // let the save finish
await page.reload();
await page.waitForSelector('#rooms li');
await page.click('#rooms li img');
await page.waitForSelector('#editor.active');
await settle(500);
const reloaded = await page.evaluate(() => { const r = window.__rr.room; return { n: r.items.length, rot: r.items.find((i) => i.label === 'armchair').rot }; });
check('room persists across reload', reloaded.n === 6 && reloaded.rot === 90, JSON.stringify(reloaded));
await page.screenshot({ path: `${out}/11-reloaded.png` });

check('no page errors', errors.length === 0, errors.join(' | '));
await done();
