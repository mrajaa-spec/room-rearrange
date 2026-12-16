import exifr from 'exifr';
import { Camera, focalPxFrom35mm, estimateCameraFromDepth, fitDisparityScale, pitchRollFromUp } from './geometry.js';
import { buildRoom, fmtLen, holeMask, makeCanvas } from './scene.js';
import { RoomView } from './view3d.js';
import { ADD_PRESETS } from './labels.js';
import { saveRoom, listRooms, loadRoom, deleteRoom } from './store.js';
import { startCamera, stopCamera, grabFrame, requestOrientation, currentTilt } from './camera.js';
import { makeDemo, loadSampleRoom } from './demo.js';

import { $, show, busy, toast, sheet, closeSheet } from './ui.js';
import './main3d.js';
const MAX_SIDE = 1280;
const settings = {
  mode: localStorage.getItem('rr.mode') || 'best',
  heightCm: Number(localStorage.getItem('rr.height') || 135),
};

// ------------------------------------------------------------------ worker RPC
let worker = null, rpcId = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./vision.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.ok ? p.res(m.result) : p.rej(new Error(m.error)); return; }
    if (m.type === 'status') busy(m.text);
    if (m.type === 'progress') onProgress(m);
    if (m.type === 'warn') toast(m.text);
    if (m.type === 'debug') console.info('[vision]', JSON.stringify(m));
  };
  return worker;
}
function rpc(cmd, args, transfer = []) {
  const id = ++rpcId;
  return new Promise((res, rej) => { pending.set(id, { res, rej }); getWorker().postMessage({ id, cmd, args }, transfer); });
}
const dl = {};
function onProgress(m) {
  if (m.done) return;
  dl[m.model + m.file] = [m.loaded, m.total];
  let a = 0, b = 0; for (const [x, y] of Object.values(dl)) { a += x; b += y; }
  $('busy-bar').style.width = `${Math.round((a / b) * 100)}%`;
  $('busy-sub').textContent = `Downloading AI models (first time only): ${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} MB`;
}

// ------------------------------------------------------------------ home
async function refreshRooms() {
  const rooms = await listRooms().catch(() => []);
  const ul = $('rooms');
  ul.querySelectorAll('li:not(.scan3d)').forEach((n) => n.remove());
  $('rooms-title').hidden = !rooms.length && !ul.querySelector('.scan3d');
  for (const r of rooms) {
    const li = document.createElement('li');
    const url = URL.createObjectURL(r.thumb);
    li.innerHTML = `<img alt=""><div class="meta"><span></span><button class="del ghost" aria-label="Delete">✕</button></div>`;
    li.querySelector('img').src = url;
    li.querySelector('span').textContent = r.name;
    li.querySelector('img').onclick = () => openRoom(r.id);
    li.querySelector('.del').onclick = async () => { if (confirmDelete(r.name)) { await deleteRoom(r.id); refreshRooms(); } };
    ul.appendChild(li);
  }
}
function confirmDelete(name) { return window.confirm(`Delete "${name}"?`); }

$('set-mode').value = settings.mode;
$('set-mode').onchange = (e) => { settings.mode = e.target.value; localStorage.setItem('rr.mode', settings.mode); };
$('set-height').value = settings.heightCm;
$('set-height').onchange = (e) => { settings.heightCm = Number(e.target.value) || 135; localStorage.setItem('rr.height', settings.heightCm); };
(async () => {
  const gpu = !!(navigator.gpu && (await navigator.gpu.requestAdapter().catch(() => null)));
  $('device-info').textContent = gpu ? 'WebGPU available: models run on your GPU.' : 'WebGPU not available: models run on the CPU (slower, ~1 min per photo).';
})();

$('btn-demo').onclick = async () => {
  busy('Building demo room…');
  await new Promise((r) => setTimeout(r, 30));
  const d = makeDemo();
  const room = buildRoom({ id: 'demo-' + Date.now(), name: 'Demo living room', imageCanvas: d.canvas, analysis: d.analysis, camera: d.camera });
  await saveRoom(room).catch(() => {});
  busy(null);
  openEditor(room);
};

$('btn-sample').onclick = async () => {
  busy('Opening the sample room…');
  try {
    const d = await loadSampleRoom();
    await new Promise((r) => setTimeout(r, 30));
    const room = buildRoom({ id: 'sample-room', name: d.name, imageCanvas: d.canvas, analysis: d.analysis, camera: d.camera, credit: d.credit });
    room.calibSource = 'manual';
    await saveRoom(room).catch(() => {});
    busy(null);
    openEditor(room);
  } catch (e) { busy(null); toast(e.message, 5000); }
};

$('file-input').onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  let last = null;
  for (const [i, f] of files.entries()) {
    try {
      busy(`Loading photo ${i + 1} of ${files.length}…`);
      const { canvas, focal } = await loadFile(f);
      last = await analyzeToRoom(canvas, { focal, name: (f.name || 'Room').replace(/\.[^.]+$/, '') });
    } catch (err) { console.error(err); toast(`Couldn't process ${f.name}: ${err.message}`, 6000); }
  }
  busy(null);
  if (last) openEditor(last); else refreshRooms();
};

async function loadFile(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
  const canvas = fitCanvas(bmp, bmp.width, bmp.height);
  let focal = null;
  try {
    const ex = await exifr.parse(file, ['FocalLengthIn35mmFilm', 'FocalLength']);
    if (ex && ex.FocalLengthIn35mmFilm) focal = focalPxFrom35mm(ex.FocalLengthIn35mmFilm, canvas.width, canvas.height);
  } catch { /* no exif */ }
  return { canvas, focal };
}

function fitCanvas(src, w, h) {
  const s = Math.min(1, MAX_SIDE / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}

// ------------------------------------------------------------------ guided capture
const GUIDE = [
  'Stand in a corner or doorway. Frame the <b>longest wall</b> with the floor in view.',
  'Turn to face the <b>next wall</b>. Keep the phone at the same height.',
  'Turn again: <b>third wall</b>. Include furniture fully (feet on the floor).',
  'Last one: <b>the wall behind where you started</b>. Tap Done when finished.',
];
let shots = [];
$('btn-camera').onclick = async () => {
  await requestOrientation();
  shots = [];
  updateCaptureUi();
  try {
    show('capture');
    await startCamera($('video'));
    levelLoop();
  } catch (err) {
    show('home');
    toast('Camera unavailable here. Use "Upload photos" instead.', 5000);
    $('file-input').setAttribute('capture', 'environment');
  }
};
function updateCaptureUi() {
  const n = shots.length;
  $('capture-guide').innerHTML = `<div class="muted">Photo ${n + 1} of 4 (guided)</div>` + GUIDE[Math.min(n, GUIDE.length - 1)];
  $('cap-done').hidden = n === 0; $('cap-spacer').hidden = n > 0;
  $('cap-done').textContent = `Done (${n})`;
  $('cap-cancel').textContent = n ? 'Discard' : 'Cancel';
}
let levelRaf = 0;
function levelLoop() {
  cancelAnimationFrame(levelRaf);
  const t = currentTilt();
  if (t) {
    $('level-line').style.transform = `translateY(${-Math.tan((t.pitch * Math.PI) / 180) * 0.75 * Math.max(innerWidth, innerHeight)}px) rotate(${-t.roll}deg)`;
    $('capture-hud').textContent = t.pitch < -5 ? 'Tilt down a little to include more floor' : t.pitch > 35 ? 'Too steep: raise the phone' : Math.abs(t.roll) > 6 ? 'Level the phone (yellow line flat)' : `Good · tilt ${Math.round(t.pitch)}°`;
  } else $('capture-hud').textContent = 'Include as much floor as you can';
  levelRaf = requestAnimationFrame(levelLoop);
}
$('cap-cancel').onclick = () => { cancelAnimationFrame(levelRaf); stopCamera(); shots = []; show('home'); };
$('cap-shoot').onclick = () => {
  const { canvas: full, tilt } = grabFrame($('video'));
  shots.push({ canvas: fitCanvas(full, full.width, full.height), tilt });
  $('capture').classList.remove('flash'); void $('capture').offsetWidth; $('capture').classList.add('flash');
  updateCaptureUi();
  if (shots.length >= GUIDE.length) $('cap-done').click();
};
$('cap-done').onclick = async () => {
  cancelAnimationFrame(levelRaf); stopCamera();
  const list = shots; shots = [];
  const base = `Room ${new Date().toLocaleDateString()}`;
  let first = null;
  for (const [i, s] of list.entries()) {
    try {
      busy(`Analysing photo ${i + 1} of ${list.length}…`);
      const room = await analyzeToRoom(s.canvas, { tilt: s.tilt, focal: 0.75 * Math.max(s.canvas.width, s.canvas.height), name: list.length > 1 ? `${base} · view ${i + 1}` : base });
      first = first || room;
    } catch (err) { console.error(err); toast('Analysis failed: ' + err.message, 6000); }
  }
  busy(null);
  if (first) openEditor(first); else { show('home'); refreshRooms(); }
};

// ------------------------------------------------------------------ analysis
async function analyzeToRoom(canvas, { focal, tilt, name }) {
  const w = canvas.width, h = canvas.height;
  focal = focal || 0.75 * Math.max(w, h);
  busy('Preparing AI models…');
  const image = canvas.getContext('2d').getImageData(0, 0, w, h);
  const key = 'img-' + Date.now();
  const analysis = await rpc('analyze', { image: { data: image.data, width: w, height: h }, mode: settings.mode, key, focal });
  const camera = chooseCamera({ w, h, focal, tilt, plane: analysis.plane });
  busy('Building your room…');
  await new Promise((r) => setTimeout(r, 20));
  const room = buildRoom({ id: key, name, imageCanvas: canvas, analysis, camera });
  room.lastKey = key;
  room.calibSource = camera.source;
  await saveRoom(room).catch((e) => console.warn('save failed', e));
  if (settings.mode === 'best' && room.items.length) await refineBackground(room);
  if (!room.items.length) toast('No movable items found. Use "Select missed" to tap on them.', 6000);
  return room;
}

/** Replace the quick fill with LaMa inpainting (best mode). Keeps the quick fill if it fails. */
async function refineBackground(room) {
  try {
    busy('Repainting the floor and walls behind furniture…');
    const image = room.image.getContext('2d').getImageData(0, 0, room.w, room.h);
    const hole = holeMask(room.w, room.h, room.items);
    const res = await rpc('inpaint', { image: { data: image.data, width: room.w, height: room.h }, hole });
    const bg = makeCanvas(room.w, room.h);
    bg.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(res.data), res.width, res.height), 0, 0);
    room.background = bg;
    kick();
    await saveRoom(room).catch(() => {});
  } catch (e) { console.warn('[lama] skipped', e); }
}

function chooseCamera({ w, h, focal, tilt, plane }) {
  const defH = settings.heightCm / 100;
  let pitch = 10, roll = 0, camH = defH, source = 'default';
  let fit = null;
  if (plane && plane.samples) fit = estimateCameraFromDepth(plane.samples, plane.wallSamples, { pitch });
  console.info('[camera]', JSON.stringify({ samples: plane && plane.points, walls: plane && plane.wallSamples && plane.wallSamples.length, fit }));
  if (fit) {
    const pr = pitchRollFromUp(fit.up);
    pitch = pr.pitch; roll = pr.roll; source = 'depth-' + fit.how;
    // Metric3D predicts depth for a canonical camera; try the plausible rescalings and keep the sane one.
    const long = Math.max(w, h);
    const cands = [fit.h, (fit.h * focal) / 1000, (fit.h * focal * (1064 / long)) / 1000];
    const sane = cands.filter((x) => x > 0.6 && x < 2.2).sort((a, b) => Math.abs(a - defH) - Math.abs(b - defH));
    if (sane.length) camH = sane[0];
  }
  if (tilt) { pitch = tilt.pitch; roll = tilt.roll; camH = defH; source = 'sensor'; }
  const cam = new Camera({ width: w, height: h, f: focal, h: camH, pitch, roll });
  cam.dispScale = fitDisparityScale(cam, plane && plane.floorDisp);
  console.info('[camera] dispScale', cam.dispScale);
  cam.source = source;
  return cam;
}

// ------------------------------------------------------------------ editor
let room = null, mode = 'move', raf = 0, dirty = true, saveT = 0, view3 = null;
const stage = $('stage');

async function openRoom(id) {
  busy('Opening…');
  try { const r = await loadRoom(id); busy(null); if (r) openEditor(r); } catch (e) { busy(null); toast('Could not open: ' + e.message); }
}

function openEditor(r) {
  room = r;
  $('ed-name').value = r.name;
  show('editor');
  if (!view3) { view3 = new RoomView(stage); bindGestures(view3.canvas); }
  view3.setRoom(r);
  setMode('move');
  updatePanel(); updateViewButtons();
  $('ed-credit').textContent = r.credit || ''; $('ed-credit').hidden = !r.credit;
  kick();
  const src = r.calibSource;
  if (src === 'default') hint('Drag furniture to move it. Drag the room to look around. Open Calibrate for exact sizes.', 6000);
  else hint('Drag furniture to move it. Drag the room to look around.', 5000);
}

let hintT;
function hint(text, ms) { $('hint').textContent = text; clearTimeout(hintT); if (ms) hintT = setTimeout(() => ($('hint').textContent = ''), ms); }

function kick() { dirty = true; if (!raf) { last = performance.now(); raf = requestAnimationFrame(loop); } }
let last = 0;
function loop(t) {
  const dt = Math.min(0.05, (t - last) / 1000); last = t;
  let active = false;
  if (room && view3) {
    // fixed sub-steps for stable collisions
    const n = Math.ceil(dt / 0.008);
    for (let i = 0; i < n; i++) active = room.step(dt / n) || active;
    active = active || view3.busy;
    if (active || dirty) { view3.render(); dirty = false; if (room.selected) updateDims(); }
  }
  if (active || (room && room.drag)) raf = requestAnimationFrame(loop);
  else { raf = 0; scheduleSave(); }
}
function scheduleSave() { clearTimeout(saveT); saveT = setTimeout(() => room && saveRoom(room).catch((e) => console.warn('save failed', e)), 800); }

function updateViewButtons() {
  if (!view3) return;
  $('vw-photo').classList.toggle('on', view3.atPhoto);
  $('vw-top').classList.toggle('on', view3.view.mode === 'top');
}
$('vw-photo').onclick = () => { view3.setView('photo'); updateViewButtons(); kick(); };
$('vw-top').onclick = () => { view3.setView(view3.view.mode === 'top' ? 'photo' : 'top'); updateViewButtons(); kick(); };

// One finger on furniture moves it; one finger on the room looks around (or pans when zoomed in);
// two fingers zoom and pan.
function bindGestures(el) {
  const touches = new Map();
  let pinch = null, look = null;
  const local = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const pinchState = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; };
  const dragPoint = (e) => { const it = room.drag.item; return it.mode === 'wall' ? view3.photoPx(e.clientX, e.clientY) : view3.floorPoint(e.clientX, e.clientY, it.y); };

  el.addEventListener('pointerdown', (e) => {
    if (!room) return;
    el.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      if (room.drag) { room.endDrag(); room.undo(); }
      look = null; pinch = pinchState();
      return;
    }
    if (touches.size > 2) return;
    if (mode === 'measure') return measureTap(e);
    if (mode === 'tap') { const p = view3.photoPx(e.clientX, e.clientY); return p ? tapSegment(p[0], p[1]) : null; }
    const it = view3.pick(e.clientX, e.clientY);
    // a rug fills half the floor: it only moves once it has been tapped, so the room can still be swung by dragging across it
    if (it && room.isFlat(it) && room.selected !== it) look = { x: e.clientX, y: e.clientY, moved: 0, tap: it };
    else if (it) {
      const pt = it.mode === 'wall' ? view3.photoPx(e.clientX, e.clientY) : view3.floorPoint(e.clientX, e.clientY, it.y);
      room.startDrag(it, pt); room.moveDrag(pt);
    } else look = { x: e.clientX, y: e.clientY, moved: 0 };
    updatePanel(); kick();
  });
  el.addEventListener('pointermove', (e) => {
    if (!room || !touches.has(e.pointerId)) return;
    const prev = touches.get(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && touches.size === 2) {
      const p = pinchState(), r = el.getBoundingClientRect();
      view3.panBy(p.cx - pinch.cx, p.cy - pinch.cy);
      view3.zoomAt(p.d / (pinch.d || 1), p.cx - r.left, p.cy - r.top);
      pinch = p; kick(); return;
    }
    if (room.drag) { room.moveDrag(dragPoint(e)); kick(); return; }
    if (look) {
      const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
      look.moved += Math.abs(dx) + Math.abs(dy);
      if (view3.view.zoom > 1) view3.panBy(dx, dy);
      else view3.orbitBy(-dx * 0.16, dy * 0.16);
      updateViewButtons(); kick();
    }
  });
  const end = (e) => {
    touches.delete(e.pointerId);
    if (touches.size < 2) pinch = null;
    if (room && room.drag) { room.endDrag(); kick(); }
    if (look && look.moved < 6 && room) { room.selected = look.tap || null; updatePanel(); kick(); }
    look = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = local(e); view3.zoomAt(Math.exp(-e.deltaY * 0.0015), x, y); updateViewButtons(); kick(); }, { passive: false });
  el.addEventListener('dblclick', () => { view3.setView('photo'); updateViewButtons(); kick(); });
}

function setMode(m) {
  mode = m;
  $('tb-measure').classList.toggle('on', m === 'measure');
  $('tb-tap').classList.toggle('on', m === 'tap');
  if (m === 'measure') { room.measure = null; hint('Tap two points to measure between them: floor, walls or furniture'); }
  else if (m === 'tap') hint('Tap an object the AI missed to cut it out');
  else { if (room) room.measure = null; hint(''); }
  kick();
}

function measureTap(e) {
  const p = view3.surfacePoint(e.clientX, e.clientY);
  if (!p) return toast('Tap on the room');
  if (!room.measure || room.measure.b) room.measure = { a: p };
  else {
    room.measure.b = p;
    hint(`${fmtLen(measured())}. Know the real length? Calibrate → "Correct with a known length"`);
  }
  kick();
}
function measured() { const m = room && room.measure; return m && m.b ? Math.hypot(m.a[0] - m.b[0], m.a[1] - m.b[1], m.a[2] - m.b[2]) : null; }

async function tapSegment(u, v) {
  busy('Cutting out item…');
  try {
    const image = room.image.getContext('2d').getImageData(0, 0, room.w, room.h);
    const key = room.lastKey || room.id;
    room.lastKey = key;
    const res = await rpc('segmentAt', { image: { data: image.data, width: room.w, height: room.h }, key, points: [[u, v]], labels: [1] });
    busy(null);
    if (!res.mask || res.mask.area < 200) return toast('Nothing found there. Try tapping the middle of the object.');
    if (res.mask.area > room.w * room.h * 0.5) return toast('That looks like the floor or a wall. Tap the object itself.');
    const name = prompt('What is it?', 'item') || 'item';
    room.addPhotoMask(res.mask, name.toLowerCase());
    setMode('move'); updatePanel(); kick(); scheduleSave();
  } catch (err) { busy(null); toast('Could not cut out: ' + err.message, 6000); }
}

// ------------------------------------------------------------------ item panel
function updatePanel() {
  const it = room && room.selected;
  $('item-panel').hidden = !it || it.hidden;
  if (!it) return;
  $('ip-name').textContent = it.label;
  $('ip-hide').textContent = it.kind === 'box' ? '🗑 Delete' : '🗑 Remove';
  $('ip-home').hidden = it.kind === 'box';
  $('ip-flip').hidden = it.kind === 'box' || it.mode !== 'floor';
  $('ip-rot').hidden = it.mode !== 'floor';
  $('ip-edit').hidden = it.kind === 'box' || it.mode !== 'floor';
  updateDims();
}
function updateDims() {
  const it = room.selected; if (!it) return;
  $('ip-dims').textContent = it.mode === 'floor' ? `${Math.round(it.dims.w * 100)} W × ${Math.round(it.dims.d * 100)} D × ${Math.round(it.dims.h * 100)} H cm` : 'wall item (moves flat)';
}
$('ip-flip').onclick = () => { const it = room.selected; room.pushHistory(); it.flipped = !it.flipped; kick(); };
$('ip-hide').onclick = () => {
  const it = room.selected; room.pushHistory();
  if (it.kind === 'box') room.items = room.items.filter((x) => x !== it); else it.hidden = true;
  room.selected = null; updatePanel(); kick(); toast(it.kind === 'box' ? 'Deleted' : 'Removed from the room. Undo (↶) or Reset to bring it back.');
};
$('ip-home').onclick = () => { const it = room.selected; room.pushHistory(); room.resetItem(it); it.moved = false; kick(); };
$('ip-rot').onclick = () => {
  const it = room.selected; room.rotate(it, 90); kick(); scheduleSave();
  if (it.kind === 'photo' && !room.rotHintShown) { room.rotHintShown = true; hint('Sides the photo never saw are filled in from the sides it did see.', 5000); }
};
$('ip-edit').onclick = () => sizeSheet(room.selected);

function sizeSheet(it) {
  const d = it.dims;
  sheet(`<h3>${it.label}: size</h3>
    <p class="muted">Estimated from the photo. If you know the real width, enter it and every measurement in this room is corrected.</p>
    <div class="dims"><label>Width cm<input id="sz-w" type="number" value="${Math.round(d.w * 100)}"></label>
    <label>Depth cm<input id="sz-d" type="number" value="${Math.round(d.d * 100)}"></label>
    <label>Height cm<input id="sz-h" type="number" value="${Math.round(d.h * 100)}"></label></div>
    <label style="display:flex;gap:8px;align-items:center"><input id="sz-ref" type="checkbox" checked> Use the width to correct the whole room's scale</label>
    <div class="foot"><button id="sz-cancel">Cancel</button><button id="sz-ok" class="primary">Apply</button></div>`, (b) => {
    b.querySelector('#sz-cancel').onclick = closeSheet;
    b.querySelector('#sz-ok').onclick = () => {
      const W = Number(b.querySelector('#sz-w').value) / 100, D = Number(b.querySelector('#sz-d').value) / 100, H = Number(b.querySelector('#sz-h').value) / 100;
      if (b.querySelector('#sz-ref').checked && W > 0 && Math.abs(W - d.w) > 0.005) {
        const k = W / d.w;
        room.setCamera(room.camera.clone({ h: room.camera.h * k }));
        toast(`Room rescaled ×${k.toFixed(2)} (camera height ${Math.round(room.camera.h * 100)} cm)`);
        const same = room.items.find((x) => x.id === it.id); if (same) same.dims.d = D || same.dims.d;
      } else { it.dims = { w: W || d.w, d: D || d.d, h: H || d.h }; }
      closeSheet(); updatePanel(); kick(); scheduleSave();
    };
  });
}

// ------------------------------------------------------------------ toolbar
$('tb-measure').onclick = () => setMode(mode === 'measure' ? 'move' : 'measure');
$('tb-tap').onclick = () => setMode(mode === 'tap' ? 'move' : 'tap');
$('tb-grid').onclick = () => { room.showGrid = !room.showGrid; $('tb-grid').classList.toggle('on', room.showGrid); kick(); };
$('tb-reset').onclick = () => { room.resetAll(); for (const it of room.items) it.moved = false; room.selected = null; updatePanel(); kick(); toast('Everything is back where it was. Undo (↶) to revert.'); };
$('ed-undo').onclick = () => { if (room.undo()) { updatePanel(); kick(); } else toast('Nothing to undo'); };
$('ed-back').onclick = async () => { clearTimeout(saveT); const r = room; room = null; show('home'); if (r) { window.__rr.saved = saveRoom(r).catch((e) => console.warn('save failed', e)); await window.__rr.saved; } refreshRooms(); };
$('ed-name').onchange = (e) => { room.name = e.target.value || 'Room'; scheduleSave(); };
$('ed-export').onclick = async () => {
  const sel = room.selected; room.selected = null;
  const blob = await (await fetch(view3.snapshot())).blob();
  room.selected = sel; kick();
  const file = new File([blob], `${room.name || 'room'}-layout.jpg`, { type: 'image/jpeg' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: room.name }); return; } catch { /* cancelled */ } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
};

$('tb-add').onclick = () => {
  sheet(`<h3>Add furniture</h3><p class="muted">Drops a true-to-size box into the room so you can check fit before buying.</p>
    <div class="grid">${ADD_PRESETS.map((p, i) => `<button data-i="${i}">${p.name}<br><small class="muted">${p.w}×${p.d}×${p.h}</small></button>`).join('')}</div>
    <h3 style="margin-top:14px">Custom size (cm)</h3>
    <label>Name<input id="ad-name" type="text" value="My item"></label>
    <div class="dims"><label>Width<input id="ad-w" type="number" value="100"></label><label>Depth<input id="ad-d" type="number" value="50"></label><label>Height<input id="ad-h" type="number" value="80"></label></div>
    <div class="foot"><button id="ad-cancel">Cancel</button><button id="ad-ok" class="primary">Add</button></div>`, (b) => {
    b.querySelectorAll('[data-i]').forEach((btn) => (btn.onclick = () => { addBox(ADD_PRESETS[+btn.dataset.i]); }));
    b.querySelector('#ad-cancel').onclick = closeSheet;
    b.querySelector('#ad-ok').onclick = () => addBox({ name: b.querySelector('#ad-name').value || 'Item', w: +b.querySelector('#ad-w').value, d: +b.querySelector('#ad-d').value, h: +b.querySelector('#ad-h').value, color: '#7c8db5' });
  });
};
function addBox(p) { room.pushHistory(); room.addBox(p); closeSheet(); updatePanel(); kick(); scheduleSave(); hint('Drag the box into place', 3000); }

$('tb-cal').onclick = () => {
  const c = room.camera;
  const fov = (2 * Math.atan(Math.max(room.w, room.h) / 2 / c.f) * 180) / Math.PI;
  const wasGrid = room.showGrid; room.showGrid = true; view3.setView('photo'); updateViewButtons(); kick();
  const meas = measured();
  sheet(`<h3>Calibrate measurements</h3>
    <p class="muted">Line up the blue 50 cm floor grid so it lies flat on the floor and its squares look square. Source: <b>${{ sensor: 'phone tilt sensor', depth: 'AI depth (Metric3D)', default: 'defaults' }[room.calibSource || c.source] || 'saved'}</b>.</p>
    <label>Camera height: <b id="cv-h"></b><input id="c-h" type="range" min="40" max="220" step="1" value="${Math.round(c.h * 100)}"></label>
    <label>Tilt down: <b id="cv-p"></b><input id="c-p" type="range" min="-15" max="70" step="0.5" value="${c.pitch.toFixed(1)}"></label>
    <label>Roll: <b id="cv-r"></b><input id="c-r" type="range" min="-20" max="20" step="0.5" value="${c.roll.toFixed(1)}"></label>
    <label>Field of view: <b id="cv-f"></b><input id="c-f" type="range" min="40" max="110" step="1" value="${fov.toFixed(0)}"></label>
    <h3 style="margin-top:14px">Correct with a known length</h3>
    <p class="muted">${meas ? `Your last measurement reads <b>${fmtLen(meas)}</b>. Enter its real length:` : 'Use 📏 Measure on something you know (a rug, tiles, a doorway), then come back here.'}</p>
    ${meas ? '<label>Real length (cm)<input id="c-real" type="number"></label>' : ''}
    <div class="foot"><button id="c-done" class="primary">Done</button></div>`, (b) => {
    const upd = () => {
      const h = +b.querySelector('#c-h').value / 100, p = +b.querySelector('#c-p').value, r = +b.querySelector('#c-r').value, fv = +b.querySelector('#c-f').value;
      b.querySelector('#cv-h').textContent = `${Math.round(h * 100)} cm`;
      b.querySelector('#cv-p').textContent = `${p.toFixed(1)}°`;
      b.querySelector('#cv-r').textContent = `${r.toFixed(1)}°`;
      b.querySelector('#cv-f').textContent = `${fv}°`;
      return { h, pitch: p, roll: r, f: Math.max(room.w, room.h) / 2 / Math.tan((fv * Math.PI) / 360) };
    };
    upd();
    b.querySelectorAll('input[type=range]').forEach((inp) => (inp.oninput = () => { room.setCamera(room.camera.clone(upd())); room.calibSource = 'manual'; room.measure = null; kick(); }));
    b.querySelector('#c-done').onclick = () => {
      const real = b.querySelector('#c-real');
      if (real && +real.value > 0 && meas) {
        const k = +real.value / 100 / meas;
        room.setCamera(room.camera.clone({ h: room.camera.h * k })); room.calibSource = 'manual';
        toast(`Scale corrected ×${k.toFixed(2)}`);
      }
      room.measure = null; room.showGrid = wasGrid; closeSheet(); updatePanel(); kick(); scheduleSave();
    };
  });
};

window.addEventListener('resize', kick);
refreshRooms();
// test hook
window.__rr = { get room() { return room; }, get view() { return view3; }, openEditor, makeDemo, buildRoom, kick };
