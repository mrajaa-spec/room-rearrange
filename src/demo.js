// Synthetic demo room with known geometry, so the app can be tried (and tested)
// without downloading any models. Masks come from the renderer as ground truth.
import { Camera } from './geometry.js';

export const DEMO_TRUTH = {
  camera: { h: 1.45, pitch: 14, roll: 0 },
  items: [
    { label: 'sofa', x: -0.55, z: 3.55, w: 2.1, d: 0.9, h: 0.85, color: [92, 112, 140] },
    { label: 'armchair', x: 1.35, z: 2.75, w: 0.85, d: 0.85, h: 0.9, color: [168, 120, 92] },
    { label: 'coffee table', x: -0.45, z: 2.35, w: 1.1, d: 0.6, h: 0.45, color: [120, 86, 58] },
    { label: 'bookshelf', x: 1.55, z: 4.55, w: 0.8, d: 0.3, h: 1.8, color: [96, 76, 60] },
    { label: 'potted plant', x: -1.55, z: 2.9, w: 0.45, d: 0.45, h: 0.95, color: [64, 130, 70] },
  ],
  room: { x0: -2.3, x1: 2.3, z1: 4.9, wallH: 2.6 },
};

export function makeDemo(W = 1280, H = 960) {
  const T = DEMO_TRUTH;
  const cam = new Camera({ width: W, height: H, f: 0.75 * W, ...T.camera });
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const ids = document.createElement('canvas'); ids.width = W; ids.height = H;
  const ictx = ids.getContext('2d');
  ictx.imageSmoothingEnabled = false;
  const P = (x, y, z) => cam.project([x, y, z]);
  const poly = (g, pts, fill) => { g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); g.fillStyle = fill; g.fill(); };
  const { x0, x1, z1, wallH } = T.room;
  const zn = 0.3;
  // walls
  poly(ctx, [P(x0, 0, z1), P(x1, 0, z1), P(x1, wallH, z1), P(x0, wallH, z1)], '#e9e4da');
  poly(ctx, [P(x0, 0, zn), P(x0, 0, z1), P(x0, wallH, z1), P(x0, wallH, zn)], '#ddd6ca');
  poly(ctx, [P(x1, 0, zn), P(x1, 0, z1), P(x1, wallH, z1), P(x1, wallH, zn)], '#d6cfc2');
  // window on the back wall
  poly(ctx, [P(-0.9, 1.0, z1), P(0.3, 1.0, z1), P(0.3, 2.1, z1), P(-0.9, 2.1, z1)], '#bcd7ea');
  // floor planks
  poly(ctx, [P(x0, 0, zn), P(x1, 0, zn), P(x1, 0, z1), P(x0, 0, z1)], '#b08a5e');
  ctx.strokeStyle = 'rgba(70,45,20,0.35)'; ctx.lineWidth = 1;
  for (let x = x0; x <= x1; x += 0.18) { const a = P(x, 0, zn), b = P(x, 0, z1); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
  // floor id = 1
  poly(ictx, [P(x0, 0, zn), P(x1, 0, zn), P(x1, 0, z1), P(x0, 0, z1)], 'rgb(1,0,0)');
  // furniture, far to near
  const full = T.items.map(() => new Uint8Array(W * H));
  const layer = document.createElement('canvas'); layer.width = W; layer.height = H;
  const lctx = layer.getContext('2d', { willReadFrequently: true });
  const order = T.items.map((it, i) => ({ ...it, i })).sort((a, b) => (b.z + b.d / 2) - (a.z + a.d / 2));
  for (const it of order) {
    const fx0 = it.x - it.w / 2, fx1 = it.x + it.w / 2, fz0 = it.z, fz1 = it.z + it.d;
    const shade = (k) => `rgb(${it.color.map((v) => Math.min(255, v * k) | 0).join(',')})`;
    lctx.clearRect(0, 0, W, H);
    // contact shadow
    ctx.save(); ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.filter = 'blur(6px)';
    poly(ctx, [P(fx0 - 0.05, 0, fz0 - 0.05), P(fx1 + 0.05, 0, fz0 - 0.05), P(fx1 + 0.05, 0, fz1 + 0.05), P(fx0 - 0.05, 0, fz1 + 0.05)], 'rgba(0,0,0,0.25)');
    ctx.restore();
    const faces = [
      [[fx1, 0, fz0], [fx1, 0, fz1], [fx1, it.h, fz1], [fx1, it.h, fz0], 0.75],
      [[fx0, 0, fz0], [fx0, 0, fz1], [fx0, it.h, fz1], [fx0, it.h, fz0], 0.75],
      [[fx0, it.h, fz0], [fx1, it.h, fz0], [fx1, it.h, fz1], [fx0, it.h, fz1], 1.2],
      [[fx0, 0, fz0], [fx1, 0, fz0], [fx1, it.h, fz0], [fx0, it.h, fz0], 1.0],
    ];
    for (const f of faces) {
      const pts = f.slice(0, 4).map((p) => P(...p));
      const [a, b, cc] = pts;
      const cr = (b[0] - a[0]) * (cc[1] - a[1]) - (b[1] - a[1]) * (cc[0] - a[0]);
      // draw both orientations for side faces only when facing camera
      if (f[4] === 0.75 && ((f[0][0] === fx1 && it.x + it.w / 2 > 0) || (f[0][0] === fx0 && it.x - it.w / 2 < 0))) continue;
      void cr;
      poly(ctx, pts, shade(f[4]));
      poly(lctx, pts, '#fff');
    }
    // a little detail: cushions / shelves stripes
    ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.lineWidth = 2;
    for (let k = 1; k < 4; k++) { const y = (it.h * k) / 4; const a = P(fx0, y, fz0), b = P(fx1, y, fz0); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
    // this item's silhouette; it hides whatever was drawn before it
    const ld = lctx.getImageData(0, 0, W, H).data;
    const m = full[it.i];
    for (let i = 0; i < W * H; i++) if (ld[i * 4 + 3] >= 128) { for (const o of full) o[i] = 0; m[i] = 1; }
  }
  const id = ictx.getImageData(0, 0, W, H).data;
  const floor = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) if (id[i * 4 + 3] >= 128 && !full.some((m) => m[i])) floor[i] = 1;
  const items = T.items.map((it, k) => ({ label: it.label, score: 1, source: 'demo', mask: crop(full[k], W, H) }));
  return { canvas: c, analysis: { items, floor, plane: null }, camera: cam };
}

function crop(full, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (full[y * w + x]) { area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1, data = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) data.set(full.subarray((y + y0) * w + x0, (y + y0) * w + x0 + cw), y * cw);
  return { x: x0, y: y0, w: cw, h: ch, data, area };
}

/** A real photographed room with ready-made cut-outs (public/demo, built by tools/make-demo.py), so the 3D view can be tried without downloading the AI models. */
export async function loadSampleRoom() {
  const img = (url) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not load the sample room')); i.src = url; });
  const [meta, photo, lab] = await Promise.all([fetch('./demo/room.json').then((r) => r.json()), img('./demo/room.jpg'), img('./demo/masks.png')]);
  const W = photo.naturalWidth, H = photo.naturalHeight;
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  canvas.getContext('2d').drawImage(photo, 0, 0);
  const lc = document.createElement('canvas'); lc.width = W; lc.height = H;
  const lctx = lc.getContext('2d', { willReadFrequently: true }); lctx.imageSmoothingEnabled = false; lctx.drawImage(lab, 0, 0);
  const L = lctx.getImageData(0, 0, W, H).data;
  const floor = new Uint8Array(W * H), fulls = meta.items.map(() => new Uint8Array(W * H));
  for (let i = 0; i < W * H; i++) { const v = L[i * 4]; if (v === 255) floor[i] = 1; else if (v > 0 && v <= fulls.length) fulls[v - 1][i] = 1; }
  const items = meta.items.map((label, k) => ({ label, score: 1, source: 'demo', mask: crop(fulls[k], W, H) }));
  const camera = new Camera({ width: W, height: H, ...meta.camera });
  return { canvas, analysis: { items, floor, plane: null }, camera, name: meta.name, credit: meta.credit };
}
