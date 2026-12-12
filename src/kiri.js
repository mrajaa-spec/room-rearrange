// KIRI Engine cloud 3D: upload a walk-around video, poll until the Gaussian-splat scan is
// ready, download and unzip it. Jobs are remembered so you can close the app meanwhile.
import { unzipSync } from 'fflate';

const DIRECT = 'https://api.kiriengine.app';
export const kiriSettings = {
  get key() { return localStorage.getItem('rr.kiriKey') || ''; },
  set key(v) { localStorage.setItem('rr.kiriKey', v.trim()); },
  get proxy() { return localStorage.getItem('rr.kiriProxy') || ''; },
  set proxy(v) { localStorage.setItem('rr.kiriProxy', v.trim().replace(/\/$/, '')); },
};
const base = () => kiriSettings.proxy || DIRECT;
const headers = () => (kiriSettings.key ? { Authorization: `Bearer ${kiriSettings.key}` } : {});

export const STATUS = { '-1': 'Uploading', 0: 'Processing', 1: 'Failed', 2: 'Ready', 3: 'Queued', 4: 'Expired' };

export function jobs() { try { return JSON.parse(localStorage.getItem('rr.kiriJobs') || '[]'); } catch { return []; } }
function saveJobs(j) { localStorage.setItem('rr.kiriJobs', JSON.stringify(j)); }
export function updateJob(serial, patch) { saveJobs(jobs().map((j) => (j.serial === serial ? { ...j, ...patch } : j))); }
export function removeJob(serial) { saveJobs(jobs().filter((j) => j.serial !== serial)); }

async function call(path, opts = {}) {
  let r;
  try { r = await fetch(base() + path, { ...opts, headers: { ...headers(), ...(opts.headers || {}) } }); }
  catch (e) { throw new Error(kiriSettings.proxy ? 'Could not reach the proxy' : 'The browser blocked the call to KIRI (CORS). Set a proxy URL in Settings.'); }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.ok === false || (j.code !== 0 && j.code !== 200)) throw new Error((j && j.msg) || `KIRI error ${r.status}`);
  return j.data;
}

export async function balance() { return (await call('/api/v1/open/balance')).balance; }

/** Upload a video (≤1080p, ≤3 min). onProgress(fraction). Returns the job. */
export function uploadVideo(file, name, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('videoFile', file, file.name || 'scan.mp4');
    fd.append('isMesh', '0');
    fd.append('isMask', '0');
    const xhr = new XMLHttpRequest();
    xhr.open('POST', base() + '/api/v1/open/3dgs/video');
    for (const [k, v] of Object.entries(headers())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new Error(kiriSettings.proxy ? 'Upload failed (proxy unreachable)' : 'Upload blocked by the browser (CORS). Set a proxy URL in Settings.'));
    xhr.onload = () => {
      let j = null; try { j = JSON.parse(xhr.responseText); } catch { /* */ }
      if (xhr.status >= 300 || !j || j.ok === false || !j.data) return reject(new Error((j && j.msg) || `Upload failed (${xhr.status})`));
      const job = { serial: j.data.serialize, name, created: Date.now(), status: 3 };
      saveJobs([job, ...jobs()]);
      resolve(job);
    };
    xhr.send(fd);
  });
}

export async function status(serial) {
  const d = await call(`/api/v1/open/model/getStatus?serialize=${encodeURIComponent(serial)}`);
  updateJob(serial, { status: d.status, checked: Date.now() });
  return d.status;
}

/** Download the finished scan and return { bytes, fileName } of the splat file inside the zip. */
export async function download(serial, onProgress) {
  const d = await call(`/api/v1/open/model/getModelZip?serialize=${encodeURIComponent(serial)}`);
  const url = kiriSettings.proxy ? `${kiriSettings.proxy}/download?url=${encodeURIComponent(d.modelUrl)}` : d.modelUrl;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const total = Number(r.headers.get('content-length')) || 0;
  const reader = r.body.getReader(); const chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onProgress && total && onProgress(got / total); }
  const buf = new Uint8Array(got); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
  return extractSplat(buf, 'scan.zip');
}

/** Accepts a zip or a bare splat file; returns the largest splat inside. */
export function extractSplat(bytes, name = '') {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!isZip) return { bytes, fileName: name || 'scan.ply' };
  const files = unzipSync(bytes, { filter: (f) => /\.(ply|spz|splat|ksplat|sog)$/i.test(f.name) && !/__MACOSX/.test(f.name) });
  const entries = Object.entries(files).sort((a, b) => b[1].length - a[1].length);
  if (!entries.length) throw new Error('No splat file (.ply/.spz) inside the zip');
  return { bytes: entries[0][1], fileName: entries[0][0].split('/').pop() };
}
