// 3D flow: record video -> KIRI Engine -> photoreal editable 3D room. Also opens splat files directly.
import { $, show, busy, toast, sheet, closeSheet, progress } from './ui.js';
import { Room3D, readSplatFile, fmt } from './three/viewer.js';
import { makeSyntheticScan } from './three/synthetic.js';
import * as kiri from './kiri.js';
import { startPreview, startRecording, stopRecording, stopPreview, elapsed } from './video.js';
import { saveScan, loadScan, listScans, deleteScan, saveVideo, loadVideo, deleteVideo } from './store.js';
import { prepareForKiri, problems } from './videoprep.js';
import { ADD_PRESETS } from './labels.js';

let room3d = null, current = null, saveT = 0;
const MAX_SEC = 170;

// ------------------------------------------------------------------ settings
$('set-kiri').value = kiri.kiriSettings.key;
$('set-kiri').onchange = (e) => { kiri.kiriSettings.key = e.target.value; toast('KIRI key saved on this device'); };
$('set-proxy').value = kiri.kiriSettings.proxy;
$('set-proxy').onchange = (e) => { kiri.kiriSettings.proxy = e.target.value; };

// ------------------------------------------------------------------ home lists
export async function refresh3d() {
  const js = kiri.jobs();
  $('jobs-title').hidden = !js.length;
  const ul = $('jobs'); ul.innerHTML = '';
  for (const j of js) {
    const li = document.createElement('li');
    li.innerHTML = `<span><b></b><br><small class="muted"></small></span><span><button class="open">Open</button><button class="why">Why?</button> <button class="del ghost">✕</button></span>`;
    li.querySelector('b').textContent = j.name;
    li.querySelector('small').textContent = `${kiri.STATUS[j.status] ?? 'Unknown'} · started ${new Date(j.created).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    li.querySelector('.open').hidden = j.status !== 2;
    li.querySelector('.open').onclick = () => openJob(j);
    li.querySelector('.why').hidden = j.status !== 1;
    li.querySelector('.why').onclick = () => explainFailure(j);
    li.querySelector('.del').onclick = () => { kiri.removeJob(j.serial); deleteVideo(j.serial).catch(() => {}); refresh3d(); };
    ul.appendChild(li);
  }
  // saved 3D rooms go into the same grid as photo rooms
  const scans = await listScans().catch(() => []);
  const grid = $('rooms');
  grid.querySelectorAll('li.scan3d').forEach((n) => n.remove());
  for (const r of scans) {
    const li = document.createElement('li'); li.className = 'scan3d';
    li.innerHTML = `<img alt=""><div class="meta"><span></span><button class="del ghost" aria-label="Delete">✕</button></div>`;
    if (r.thumb) li.querySelector('img').src = r.thumb;
    li.querySelector('span').textContent = '🧊 ' + r.name;
    li.querySelector('img').onclick = () => openSaved(r.id);
    li.querySelector('.del').onclick = async () => { if (confirm(`Delete "${r.name}"?`)) { await deleteScan(r.id); refresh3d(); } };
    grid.prepend(li);
  }
  if (scans.length) $('rooms-title').hidden = false;
}
let polling = 0;
async function pollJobs() {
  clearTimeout(polling);
  const pending = kiri.jobs().filter((j) => [-1, 0, 3].includes(j.status));
  for (const j of pending) { try { await kiri.status(j.serial); } catch (e) { console.warn(e); } }
  if (pending.length) { refresh3d(); polling = setTimeout(pollJobs, 30000); }
}
refresh3d(); pollJobs();
const homeObserver = new MutationObserver(() => { if ($('home').classList.contains('active')) refresh3d(); });
homeObserver.observe($('home'), { attributes: true, attributeFilter: ['class'] });

// ------------------------------------------------------------------ recording
const GUIDE = [
  [0, 'Start in a doorway. Hold the phone at chest height, <b>landscape</b>, pointing into the room.'],
  [8, 'Walk <b>slowly</b> along the walls, keeping the camera pointed at the middle of the room.'],
  [35, 'Keep going around. Make sure every piece of furniture is seen from <b>at least two sides</b>.'],
  [75, 'Now sweep lower: capture the <b>floor around and between</b> the furniture.'],
  [110, 'Finish where you started. Tap stop when the loop is closed (max 3 min).'],
];
let recTimer = 0;
$('btn-video').onclick = async () => {
  if (!kiri.kiriSettings.key && !kiri.kiriSettings.proxy) {
    sheet(`<h3>Connect KIRI Engine</h3><p class="muted">3D reconstruction runs on KIRI Engine's servers. Create a free account (10 free scans), copy your API key from the API page and paste it here. It's stored only on this device.</p>
      <label>API key<input id="k-key" type="password" autocomplete="off"></label>
      <p class="muted"><a href="https://kiriengine.app/api" target="_blank" rel="noopener" style="color:var(--accent)">Get a KIRI API key ↗</a></p>
      <div class="foot"><button id="k-later">Record anyway</button><button id="k-ok" class="primary">Save</button></div>`, (b) => {
      b.querySelector('#k-ok').onclick = () => { kiri.kiriSettings.key = b.querySelector('#k-key').value; $('set-kiri').value = kiri.kiriSettings.key; closeSheet(); beginRecord(); };
      b.querySelector('#k-later').onclick = () => { closeSheet(); beginRecord(); };
    });
    return;
  }
  beginRecord();
};
async function beginRecord() {
  try { show('record'); await startPreview($('rec-video')); }
  catch { show('home'); toast('Camera unavailable. You can upload an existing video instead.', 5000); return pickVideoFile(); }
  $('rec-guide').innerHTML = GUIDE[0][1]; $('rec-hud').textContent = 'Tap the red button to start';
  $('rec-shoot').classList.remove('on');
}
$('rec-cancel').onclick = async () => { clearInterval(recTimer); await stopRecording(); stopPreview(); show('home'); };
$('rec-shoot').onclick = async () => {
  const btn = $('rec-shoot');
  if (!btn.classList.contains('on')) {
    startRecording(); btn.classList.add('on');
    recTimer = setInterval(() => {
      const t = elapsed();
      $('rec-hud').textContent = `● ${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')} / 2:50`;
      const g = GUIDE.filter((x) => x[0] <= t).pop(); $('rec-guide').innerHTML = g[1];
      if (t >= MAX_SEC) btn.click();
    }, 500);
    return;
  }
  clearInterval(recTimer); btn.classList.remove('on');
  const file = await stopRecording(); stopPreview();
  show('home');
  if (file) sendVideo(file);
};
function pickVideoFile() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'video/*';
  inp.onchange = () => inp.files[0] && sendVideo(inp.files[0]); inp.click();
}
const fmtDur = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
function describe(info) {
  if (!info) return 'No details were recorded for this scan.';
  const res = info.outWidth ? `${info.outWidth}×${info.outHeight}` : `${info.width}×${info.height}`;
  const mb = ((info.outSize || info.size) / 1e6).toFixed(0);
  return `Sent ${fmtDur(info.duration)} of video, ${res}, ${mb} MB MP4${info.width && info.outWidth && info.outWidth !== info.width ? ` (recorded at ${info.width}×${info.height})` : ''}.`;
}

async function sendVideo(file, { skipChecks = false } = {}) {
  const name = `Room scan ${new Date().toLocaleDateString()}`;
  // 1. convert to an MP4 KIRI accepts and check the length
  busy('Preparing video for 3D…'); progress(0, '');
  let prepared;
  try { prepared = await prepareForKiri(file, (f) => progress(f, `${Math.round(f * 100)}%`)); }
  catch (e) { console.warn('[video] convert failed', e); prepared = { file, info: null, converted: false, note: e.message }; }
  busy(null);
  console.info('[video]', JSON.stringify({ converted: prepared.converted, info: prepared.info, note: prepared.note }));
  const issues = prepared.info ? problems(prepared.info) : [];
  if (issues.length && !skipChecks) {
    const go = await new Promise((res) => sheet(`<h3>This video may not scan well</h3><p class="muted"></p><p class="muted">Sending it uses one KIRI credit.</p><div class="foot"><button id="v-again">Record again</button><button id="v-send" class="primary">Send anyway</button></div>`, (b) => {
      b.querySelector('p').textContent = issues.join(' ');
      b.querySelector('#v-again').onclick = () => { closeSheet(); res(false); };
      b.querySelector('#v-send').onclick = () => { closeSheet(); res(true); };
    }));
    if (!go) return null;
  }
  return upload(prepared.file, name, prepared.info);
}

async function upload(file, name, info) {
  busy('Uploading video to KIRI Engine…'); progress(0, `${(file.size / 1e6).toFixed(0)} MB`);
  try {
    const job = await kiri.uploadVideo(file, name, (f) => progress(f, `${Math.round(f * 100)}% of ${(file.size / 1e6).toFixed(0)} MB`));
    kiri.updateJob(job.serial, { info });
    await saveVideo(job.serial, file).catch((e) => console.warn('keep video failed', e));
    busy(null);
    toast('Uploaded. KIRI is building your 3D room (usually 10–30 min). You can close the app; it will show up on the home screen.', 8000);
    refresh3d(); pollJobs();
    return job;
  } catch (e) {
    busy(null);
    // keep the video so it isn't lost
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name;
    sheet(`<h3>Upload didn't go through</h3><p class="muted"></p><div class="foot"><button id="v-save">Save video</button><button id="v-close" class="primary">OK</button></div>`, (b) => {
      b.querySelector('p').textContent = e.message;
      b.querySelector('#v-save').onclick = () => a.click();
      b.querySelector('#v-close').onclick = closeSheet;
    });
    return null;
  }
}

async function explainFailure(j) {
  const video = await loadVideo(j.serial).catch(() => null);
  sheet(`<h3>KIRI couldn't build this scan</h3>
    <p class="muted">KIRI's servers accepted the video but couldn't reconstruct the room. KIRI doesn't report a reason. <span class="sent"></span></p>
    <p class="muted">The usual causes: walking or turning too fast (blurry frames), too little overlap between views, a very short clip, dim light, or mostly blank walls. Walk slowly, hold the phone steady and keep furniture in view.</p>
    <div class="foot"><button id="f-save" ${video ? '' : 'hidden'}>Save video</button><button id="f-retry" ${video ? '' : 'hidden'}>Retry upload</button><button id="f-new" class="primary">Record again</button></div>`, (b) => {
    b.querySelector('.sent').textContent = describe(j.info);
    b.querySelector('#f-save').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(video); a.download = video.name || 'room-scan.mp4'; a.click(); };
    b.querySelector('#f-retry').onclick = async () => { closeSheet(); const job = await upload(video, j.name, j.info); if (job) { kiri.removeJob(j.serial); deleteVideo(j.serial).catch(() => {}); refresh3d(); } };
    b.querySelector('#f-new').onclick = () => { closeSheet(); $('btn-video').click(); };
  });
}

async function openJob(j) {
  busy('Downloading your 3D scan…'); progress(0, '');
  try {
    const { bytes, fileName } = await kiri.download(j.serial, (f) => progress(f, `${Math.round(f * 100)}%`));
    await openBytes(bytes, fileName, j.name, 'kiri-' + j.serial);
    deleteVideo(j.serial).catch(() => {});
  } catch (e) { busy(null); toast('Download failed: ' + e.message, 6000); }
}

// ------------------------------------------------------------------ open files / demo
$('scan-input').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  busy('Reading scan…');
  try {
    const raw = new Uint8Array(await f.arrayBuffer());
    const { bytes, fileName } = kiri.extractSplat(raw, f.name);
    await openBytes(bytes, fileName, f.name.replace(/\.[^.]+$/, ''), 'file-' + Date.now());
  } catch (err) { busy(null); toast('Could not open: ' + err.message, 6000); }
};
$('btn-demo3d').onclick = async () => {
  busy('Building 3D demo room…');
  await new Promise((r) => setTimeout(r, 30));
  const scan = makeSyntheticScan();
  current = { id: 'demo3d', name: '3D demo room', synthetic: true, opts: {} };
  openEditor(scan, current);
};

async function openBytes(bytes, fileName, name, id) {
  busy('Decoding splats…');
  const scan = await readSplatFile(bytes, fileName);
  current = { id, name, fileName, bytes, opts: {} };
  openEditor(scan, current);
  await persist(true);
}

async function openSaved(id) {
  busy('Opening…');
  try {
    const rec = await loadScan(id);
    current = rec;
    const scan = rec.synthetic ? makeSyntheticScan() : await readSplatFile(rec.bytes, rec.fileName);
    openEditor(scan, rec);
  } catch (e) { busy(null); toast('Could not open: ' + e.message, 6000); }
}

// ------------------------------------------------------------------ editor
function openEditor(scan, rec) {
  show('editor3d');
  $('e3-name').value = rec.name;
  busy('Finding floor, walls and furniture…');
  setTimeout(() => {
    try {
      if (!room3d) room3d = new Room3D($('stage3d'), { onSelect, onChange: () => schedule(), onHint: (t) => hint(t, 6000) });
      room3d.load(scan, rec.opts || {});
      if (rec.state) room3d.importState(rec.state);
      busy(null);
      const a = room3d.analysis;
      hint(`${room3d.items.length} items found · scale from ${a.T.scaleSource === 'ceiling' ? 'ceiling height (2.5 m assumed)' : a.T.scaleSource === 'user' ? 'your measurement' : 'room height estimate'}. Drag to move, two fingers to rotate.`, 7000);
      window.__rr3d = room3d;
      if (rec.synthetic) persist(true);
    } catch (e) { busy(null); console.error(e); toast('Could not analyse this scan: ' + e.message, 7000); }
  }, 30);
}
let hintT;
function hint(t, ms) { $('hint3d').textContent = t; clearTimeout(hintT); if (ms) hintT = setTimeout(() => ($('hint3d').textContent = ''), ms); }

function onSelect(it, sp) {
  $('item3d').hidden = !it;
  const tag = $('tag3d');
  if (!it) { tag.hidden = true; return; }
  $('i3-name').textContent = it.label;
  $('i3-dims').textContent = `${Math.round(it.w * 100)} W × ${Math.round(it.d * 100)} D × ${Math.round(it.h * 100)} H cm`;
  $('i3-ref').hidden = it.kind === 'box';
  if (sp && sp.visible) { tag.hidden = false; tag.style.left = sp.x + 'px'; tag.style.top = sp.y + 'px'; tag.textContent = `${it.label} · ${Math.round(it.w * 100)}×${Math.round(it.d * 100)}×${Math.round(it.h * 100)}`; }
  else tag.hidden = true;
}

function schedule() { clearTimeout(saveT); saveT = setTimeout(() => persist(), 1000); }
async function persist(withThumb = false) {
  if (!room3d || !current) return;
  current.state = room3d.exportState();
  current.opts = { ...room3d.opts, scale: room3d.analysis.T.s };
  if (withThumb || !current.thumb) {
    const big = room3d.snapshot();
    const img = new Image(); img.src = big; await img.decode().catch(() => {});
    const c = document.createElement('canvas'); c.width = 320; c.height = Math.round((320 * img.height) / (img.width || 1)) || 240;
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); current.thumb = c.toDataURL('image/jpeg', 0.8);
  }
  await saveScan(current).catch((e) => console.warn('save scan failed', e));
}

$('e3-back').onclick = async () => { clearTimeout(saveT); await persist(true); room3d.select(null); show('home'); };
$('e3-name').onchange = (e) => { if (current) { current.name = e.target.value; schedule(); } };
$('e3-undo').onclick = () => { if (!room3d.undo()) toast('Nothing to undo'); schedule(); };
$('e3-export').onclick = async () => {
  room3d.select(null);
  const blob = await (await fetch(room3d.snapshot())).blob();
  const file = new File([blob], `${current?.name || 'room'}-3d.jpg`, { type: 'image/jpeg' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch { /* */ } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
};
document.querySelectorAll('#stage3d .views button').forEach((b) => (b.onclick = () => room3d.viewPreset(b.dataset.view)));

$('i3-rl').onclick = () => room3d.rotateBy(room3d.selected, -15);
$('i3-rr').onclick = () => room3d.rotateBy(room3d.selected, 15);
$('i3-r90').onclick = () => room3d.rotateBy(room3d.selected, 90);
$('i3-hide').onclick = () => { room3d.hide(room3d.selected); toast('Removed. Undo (↶) to bring it back.'); };
$('i3-rename').onclick = () => { const it = room3d.selected; const n = prompt('Name', it.label); if (n) { it.label = n; schedule(); } };
$('i3-ref').onclick = () => {
  const it = room3d.selected;
  sheet(`<h3>Known size</h3><p class="muted">Enter the real width of the ${it.label}. The whole room is rescaled so every measurement matches.</p>
    <label>Real width (cm)<input id="r-w" type="number" value="${Math.round(it.w * 100)}"></label>
    <div class="foot"><button id="r-c">Cancel</button><button id="r-ok" class="primary">Apply</button></div>`, (b) => {
    b.querySelector('#r-c').onclick = closeSheet;
    b.querySelector('#r-ok').onclick = () => { const v = +b.querySelector('#r-w').value / 100; if (v > 0) rescale(v / it.w); closeSheet(); };
  });
};
function rescale(k) { busy('Rescaling…'); setTimeout(() => { room3d.setScale(k); busy(null); toast(`Scale corrected ×${k.toFixed(2)}`); schedule(); }, 30); }

$('t3-measure').onclick = () => {
  const on = room3d.mode !== 'measure';
  room3d.setMode(on ? 'measure' : 'move'); $('t3-measure').classList.toggle('on', on);
  hint(on ? 'Tap two points to measure' : '', on ? 0 : 1);
};
$('t3-grid').onclick = () => { room3d.showGrid = !room3d.showGrid; $('t3-grid').classList.toggle('on', room3d.showGrid); };
$('t3-reset').onclick = () => { room3d.resetAll(); toast('Back to the scanned layout. Undo (↶) to revert.'); schedule(); };
$('t3-scale').onclick = () => {
  const m = room3d.measure && room3d.measure.b ? Math.hypot(...room3d.measure.a.map((v, i) => v - room3d.measure.b[i])) : null;
  sheet(`<h3>Real-world scale</h3>
    <p class="muted">Video scans have no built-in size. The app guessed from the ${room3d.analysis.T.scaleSource === 'ceiling' ? 'ceiling height' : 'room height'}. Correct it with something you know:</p>
    ${m ? `<label>Your measurement reads <b>${fmt(m)}</b>. Real length (cm):<input id="s-real" type="number"></label>` : '<p class="muted">Use 📏 Measure on a door, rug or tile first, or select an item and tap 📐 Known size.</p>'}
    <label>Or ceiling height (cm)<input id="s-ceil" type="number" placeholder="250"></label>
    <div class="foot"><button id="s-c">Cancel</button><button id="s-ok" class="primary">Apply</button></div>`, (b) => {
    b.querySelector('#s-c').onclick = closeSheet;
    b.querySelector('#s-ok').onclick = () => {
      const real = b.querySelector('#s-real'), ceil = +b.querySelector('#s-ceil').value;
      closeSheet();
      if (real && +real.value > 0 && m) rescale(+real.value / 100 / m);
      else if (ceil > 0) { const ch = room3d.analysis.T.scaleSource === 'ceiling' ? 2.5 : null; if (ch) rescale(ceil / 100 / ch); else toast('No ceiling was detected in this scan; use a measured length instead.'); }
    };
  });
};
$('t3-floor').onclick = () => {
  hint('Tap a spot on the floor', 0);
  room3d.setMode('pickfloor');
  const el = room3d.renderer.domElement;
  const once = (e) => {
    e.stopImmediatePropagation();
    el.removeEventListener('pointerdown', once, true);
    const p = room3d.surfaceHit(e); room3d.setMode('move');
    if (!p) return hint('', 1);
    // convert the picked room point back to scan coordinates for the floor hint
    const T = room3d.analysis.T, q = [p.x / T.s - T.t[0], p.y / T.s - T.t[1], p.z / T.s - T.t[2]];
    const R = T.R, sp = [0, 1, 2].map((k) => R[0][k] * q[0] + R[1][k] * q[1] + R[2][k] * q[2]);
    busy('Re-analysing…');
    setTimeout(() => { room3d.load(room3d.scan, { ...room3d.opts, hint: sp, scale: null }); busy(null); hint('Floor updated', 3000); schedule(); }, 30);
  };
  el.addEventListener('pointerdown', once, true);
};
$('t3-add').onclick = () => {
  sheet(`<h3>Add furniture</h3><p class="muted">Drops a true-size 3D box you can move and rotate.</p>
    <div class="grid">${ADD_PRESETS.map((p, i) => `<button data-i="${i}">${p.name}<br><small class="muted">${p.w}×${p.d}×${p.h}</small></button>`).join('')}</div>
    <h3 style="margin-top:14px">Custom size (cm)</h3>
    <label>Name<input id="a3-name" type="text" value="My item"></label>
    <div class="dims"><label>Width<input id="a3-w" type="number" value="100"></label><label>Depth<input id="a3-d" type="number" value="50"></label><label>Height<input id="a3-h" type="number" value="80"></label></div>
    <div class="foot"><button id="a3-c">Cancel</button><button id="a3-ok" class="primary">Add</button></div>`, (b) => {
    b.querySelectorAll('[data-i]').forEach((btn) => (btn.onclick = () => { room3d.addBox(ADD_PRESETS[+btn.dataset.i]); closeSheet(); schedule(); }));
    b.querySelector('#a3-c').onclick = closeSheet;
    b.querySelector('#a3-ok').onclick = () => { room3d.addBox({ name: b.querySelector('#a3-name').value || 'Item', w: +b.querySelector('#a3-w').value, d: +b.querySelector('#a3-d').value, h: +b.querySelector('#a3-h').value, color: '#7c8db5' }); closeSheet(); schedule(); };
  });
};

// test hook
window.__rrVideo = { prepareForKiri, problems, sendVideo };
