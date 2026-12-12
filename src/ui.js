export const $ = (id) => document.getElementById(id);
// ------------------------------------------------------------------ UI helpers
export function show(screen) { for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === screen); }
export function busy(text) { if (text == null) { $('busy').hidden = true; return; } $('busy').hidden = false; $('busy-text').textContent = text; }
let toastT;
export function toast(text, ms = 3200) { const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms); }
export function sheet(html, onMount) {
  $('sheet-body').innerHTML = html; $('sheet').hidden = false;
  onMount && onMount($('sheet-body'));
}
export function closeSheet() { $('sheet').hidden = true; }
$('sheet').addEventListener('pointerdown', (e) => { if (e.target === $('sheet')) closeSheet(); });


const dl = {};
export function onProgress(m) {
  if (m.done) return;
  dl[m.model + m.file] = [m.loaded, m.total];
  let a = 0, b = 0; for (const [x, y] of Object.values(dl)) { a += x; b += y; }
  $('busy-bar').style.width = `${Math.round((a / b) * 100)}%`;
  $('busy-sub').textContent = `Downloading AI models (first time only): ${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} MB`;
}
export function progress(frac, text) { $('busy-bar').style.width = `${Math.round(frac * 100)}%`; if (text != null) $('busy-sub').textContent = text; }
