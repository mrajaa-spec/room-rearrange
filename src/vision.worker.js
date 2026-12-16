// Runs all vision models off the main thread.
import { env, pipeline, SamModel, AutoProcessor, RawImage, Tensor } from '@huggingface/transformers';
import * as ort from 'onnxruntime-web/webgpu';
import { DETECT_PROMPTS, ADE_MOVABLE, ADE_FLOOR, ADE_WALL, normalizeLabel } from './labels.js';

env.allowLocalModels = false;

export const MODELS = {
  scene: 'Xenova/segformer-b2-finetuned-ade-512-512',
  detector: 'onnx-community/grounding-dino-tiny-ONNX',
  sam: 'Xenova/slimsam-77-uniform',
  depth: 'onnx-community/metric3d-vit-small',
  reldepth: 'onnx-community/depth-anything-v2-small',
};

let device = null;
const cache = {};
const post = (type, data = {}) => self.postMessage({ type, ...data });

async function pickDevice() {
  if (device) return device;
  device = 'wasm';
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) device = 'webgpu';
    }
  } catch { /* ignore */ }
  return device;
}

function progressCb(name) {
  return (p) => {
    if (p.status === 'progress' && p.total) post('progress', { model: name, file: p.file, loaded: p.loaded, total: p.total });
    if (p.status === 'ready') post('progress', { model: name, done: true });
  };
}

async function withDtypes(name, dtypes, fn) {
  let lastErr;
  for (const dtype of dtypes) {
    try { return await fn(dtype); } catch (e) { lastErr = e; console.warn(`[vision] ${name} ${dtype} failed`, e); }
  }
  throw lastErr;
}

async function getPipe(key, task, dtypesGpu, dtypesCpu) {
  if (cache[key]) return cache[key];
  const dev = await pickDevice();
  const tryLoad = (d, list) => withDtypes(key, list, (dtype) => pipeline(task, MODELS[key], { device: d, dtype, progress_callback: progressCb(key) }));
  cache[key] = (async () => {
    if (dev === 'webgpu') {
      try { return await tryLoad('webgpu', dtypesGpu); } catch (e) { console.warn('[vision] webgpu failed, falling back to wasm', e); }
    }
    return tryLoad('wasm', dtypesCpu);
  })();
  try { return await cache[key]; } catch (e) { delete cache[key]; throw e; }
}

async function getSam() {
  if (cache.sam) return cache.sam;
  const dev = await pickDevice();
  cache.sam = (async () => {
    const processor = await AutoProcessor.from_pretrained(MODELS.sam);
    const load = (d, dtype) => SamModel.from_pretrained(MODELS.sam, { device: d, dtype, progress_callback: progressCb('sam') });
    let model;
    if (dev === 'webgpu') { try { model = await load('webgpu', 'fp32'); } catch (e) { console.warn(e); } }
    if (!model) model = await withDtypes('sam', ['q8', 'fp32'], (dt) => load('wasm', dt));
    return { processor, model };
  })();
  try { return await cache.sam; } catch (e) { delete cache.sam; throw e; }
}

// ---------------------------------------------------------------- helpers
function toBinary(maskImg, w, h) {
  // RawImage (1 channel) -> Uint8Array 0/1 at w×h
  let m = maskImg;
  const out = new Uint8Array(w * h);
  if (m.width !== w || m.height !== h) {
    // nearest neighbour resample
    for (let y = 0; y < h; y++) {
      const sy = Math.min(m.height - 1, Math.floor((y * m.height) / h));
      for (let x = 0; x < w; x++) {
        const sx = Math.min(m.width - 1, Math.floor((x * m.width) / w));
        out[y * w + x] = m.data[(sy * m.width + sx) * m.channels] > 127 ? 1 : 0;
      }
    }
    return out;
  }
  for (let i = 0; i < w * h; i++) out[i] = m.data[i * m.channels] > 127 ? 1 : 0;
  return out;
}

function components(mask, w, h, minArea) {
  const labels = new Int32Array(w * h);
  const comps = [];
  let next = 1;
  const stack = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || labels[i]) continue;
    let area = 0, x0 = w, y0 = h, x1 = 0, y1 = 0, sx = 0, sy = 0;
    labels[i] = next; stack.push(i);
    while (stack.length) {
      const p = stack.pop();
      const x = p % w, y = (p / w) | 0;
      area++; sx += x; sy += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      const nb = [p - 1, p + 1, p - w, p + w];
      for (let k = 0; k < 4; k++) {
        const q = nb[k];
        if (q < 0 || q >= w * h) continue;
        if ((k === 0 && x === 0) || (k === 1 && x === w - 1)) continue;
        if (mask[q] && !labels[q]) { labels[q] = next; stack.push(q); }
      }
    }
    if (area >= minArea) comps.push({ id: next, area, box: [x0, y0, x1, y1], c: [sx / area, sy / area] });
    next++;
  }
  return { labels, comps };
}

const boxArea = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
function iou(a, b) {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  return inter / (boxArea(a) + boxArea(b) - inter + 1e-9);
}
function containment(inner, outer) {
  const ix = Math.max(0, Math.min(inner[2], outer[2]) - Math.max(inner[0], outer[0]));
  const iy = Math.max(0, Math.min(inner[3], outer[3]) - Math.max(inner[1], outer[1]));
  return (ix * iy) / (boxArea(inner) + 1e-9);
}

function cropMask(full, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (full[y * w + x]) {
    area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const data = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) data.set(full.subarray((y + y0) * w + x0, (y + y0) * w + x0 + cw), y * cw);
  return { x: x0, y: y0, w: cw, h: ch, data, area };
}

// ---------------------------------------------------------------- SAM
let samState = null; // { key, inputs, emb, w, h }

async function samEmbed(raw, key) {
  if (samState && samState.key === key) return samState;
  const { processor, model } = await getSam();
  const inputs = await processor(raw);
  const emb = await model.get_image_embeddings(inputs);
  samState = { key, inputs, emb, w: raw.width, h: raw.height };
  return samState;
}

/** points: [[x,y],...], labels: [1|0,...]; box optional to rank masks. Returns Uint8Array w*h */
async function samSegment(points, labels, box) {
  const { processor, model } = await getSam();
  const { inputs, emb, w, h } = samState;
  const input_points = await processor.reshape_input_points([[points]], inputs.original_sizes, inputs.reshaped_input_sizes);
  const input_labels = new Tensor('int64', BigInt64Array.from(labels.map((l) => BigInt(l))), [1, 1, labels.length]);
  const out = await model({ ...emb, input_points, input_labels });
  const masks = await processor.post_process_masks(out.pred_masks, inputs.original_sizes, inputs.reshaped_input_sizes);
  const m = masks[0]; // [1, 3, H, W] bool
  const scores = out.iou_scores.data;
  const plane = w * h;
  let best = -1, bestScore = -Infinity;
  for (let k = 0; k < 3; k++) {
    let s = scores[k];
    if (box) {
      // prefer masks that fill the detection box without spilling out of it
      let inside = 0, total = 0;
      const off = k * plane;
      for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
        if (m.data[off + y * w + x]) { total++; if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) inside++; }
      }
      const boxCells = boxArea(box) / 16;
      const prec = inside / (total + 1e-9), rec = inside / (boxCells + 1e-9);
      s = 0.4 * s + prec * 0.4 + Math.min(1, rec / 0.6) * 0.2;
    }
    if (s > bestScore) { bestScore = s; best = k; }
  }
  const outMask = new Uint8Array(plane);
  const off = best * plane;
  for (let i = 0; i < plane; i++) outMask[i] = m.data[off + i] ? 1 : 0;
  if (box) {
    const pad = 0.04;
    const bx0 = box[0] - (box[2] - box[0]) * pad, bx1 = box[2] + (box[2] - box[0]) * pad;
    const by0 = box[1] - (box[3] - box[1]) * pad, by1 = box[3] + (box[3] - box[1]) * pad;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < bx0 || x > bx1 || y < by0 || y > by1) outMask[y * w + x] = 0;
  }
  return { mask: outMask, score: scores[best] };
}

// ---------------------------------------------------------------- analysis
async function analyze({ image, mode, key, focal }) {
  const { width: w, height: h } = image;
  const raw = new RawImage(new Uint8ClampedArray(image.data), w, h, 4).rgb();
  const best = mode === 'best';
  const t0 = performance.now();

  // 1. Scene parsing (floor / walls / furniture classes)
  post('status', { text: 'Understanding the room…' });
  const seg = await getPipe('scene', 'image-segmentation', ['fp32'], ['q8', 'fp32']);
  const segs = await seg(raw);
  const floor = new Uint8Array(w * h), wall = new Uint8Array(w * h), furn = new Uint8Array(w * h);
  const adeItems = [];
  post('debug', { scene: segs.map((s) => String(s.label).trim()) });
  for (const s of segs) {
    const label = String(s.label).trim().toLowerCase();
    const bin = toBinary(s.mask, w, h);
    if (ADE_FLOOR.has(label)) for (let i = 0; i < bin.length; i++) floor[i] |= bin[i];
    else if (ADE_WALL.has(label)) for (let i = 0; i < bin.length; i++) wall[i] |= bin[i];
    const mv = ADE_MOVABLE[label];
    if (mv) {
      for (let i = 0; i < bin.length; i++) furn[i] |= bin[i];
      const { comps, labels } = components(bin, w, h, w * h * 0.003);
      for (const c of comps) adeItems.push({ label: mv, box: c.box, comp: c, labels, area: c.area });
    }
  }

  // 2. Open-vocabulary instance detection
  let dets = [];
  if (best) {
    post('status', { text: 'Finding furniture…' });
    try {
      const det = await getPipe('detector', 'zero-shot-object-detection', ['q4f16', 'fp16', 'q8'], ['q8', 'q4']);
      // Grounding DINO loses recall with long prompts, so ask in small groups.
      const res = [];
      for (let i = 0; i < DETECT_PROMPTS.length; i += 6) {
        const text = DETECT_PROMPTS.slice(i, i + 6).map((p) => p + '.').join(' ');
        res.push(...(await det(raw, [text], { threshold: 0.25 })));
      }
      post('debug', { detections: res.map((r) => `${r.label}:${r.score.toFixed(2)}`) });
      dets = res.map((r) => ({ label: normalizeLabel(r.label), score: r.score, box: [r.box.xmin, r.box.ymin, r.box.xmax, r.box.ymax] }))
        .filter((d) => boxArea(d.box) < w * h * 0.9 && boxArea(d.box) > w * h * 0.002 && d.label !== 'rug');
      // class-agnostic NMS
      dets.sort((a, b) => b.score - a.score);
      const kept = [];
      for (const d of dets) if (!kept.some((k) => iou(k.box, d.box) > 0.6 || (containment(d.box, k.box) > 0.9 && k.label === d.label))) kept.push(d);
      dets = kept;
    } catch (e) {
      console.warn('[vision] detector unavailable', e);
      post('warn', { text: 'Detector failed to load; using scene parsing only.' });
    }
  }

  // 3. Merge detections with scene-parsing components
  const cands = dets.map((d) => ({ ...d, source: 'detector' }));
  for (const a of adeItems) {
    if (cands.some((c) => iou(c.box, a.box) > 0.3 || containment(a.box, c.box) > 0.7)) continue;
    // cushions/pillows lying on a sofa or bed belong to it
    if (a.label === 'cushion' && adeItems.some((o) => o !== a && o.area > a.area * 2 && containment(a.box, o.box) > 0.6)) continue;
    cands.push({ label: a.label, score: 0.5, box: a.box, source: 'scene', comp: a.comp, compLabels: a.labels });
  }

  // 4. Precise masks with SAM
  post('status', { text: `Cutting out ${cands.length} items…` });
  let samOk = true;
  try { await samEmbed(raw, key); } catch (e) { samOk = false; console.warn('[vision] SAM unavailable', e); }
  const items = [], fulls = [];
  for (const c of cands) {
    let full = null;
    if (samOk) {
      const pts = pickPoints(c, furn, w, h);
      try { full = (await samSegment(pts, pts.map(() => 1), c.box)).mask; } catch (e) { console.warn(e); }
    }
    if (!full) {
      full = new Uint8Array(w * h);
      if (c.compLabels) { for (let i = 0; i < full.length; i++) full[i] = c.compLabels[i] === c.comp.id ? 1 : 0; }
      else for (let y = Math.max(0, c.box[1] | 0); y < Math.min(h, c.box[3]); y++) for (let x = Math.max(0, c.box[0] | 0); x < Math.min(w, c.box[2]); x++) full[y * w + x] = furn[y * w + x] || 1;
    }
    fulls.push({ c, full });
  }
  // Cushions sitting on a sofa/bed/armchair move with it: fold their pixels into that item.
  const SEATS = new Set(['sofa', 'armchair', 'bed', 'chair', 'bench', 'ottoman']);
  for (const f of fulls) {
    if (f.c.label !== 'cushion') continue;
    const host = fulls.filter((o) => SEATS.has(o.c.label) && containment(f.c.box, o.c.box) > 0.6)
      .sort((a, b) => boxArea(b.c.box) - boxArea(a.c.box))[0];
    if (!host) continue;
    for (let i = 0; i < host.full.length; i++) host.full[i] |= f.full[i];
    f.merged = true;
  }
  for (const { c, full, merged } of fulls) {
    if (merged) continue;
    const m = cropMask(full, w, h);
    if (!m || m.area < w * h * 0.0015) continue;
    items.push({ label: c.label, score: c.score, source: c.source, mask: m });
  }

  // 5. Metric depth -> floor plane
  let plane = null, disp = null;
  if (best) {
    post('status', { text: 'Measuring depth…' });
    try {
      const dp = await getPipe('depth', 'depth-estimation', ['fp32'], ['q8', 'fp32']);
      const out = await dp(raw);
      plane = floorPlaneFromDepth(out.predicted_depth, floor, w, h, focal, wall);
      const D = out.predicted_depth.data; let mn = Infinity, mx = -Infinity; for (let i = 0; i < D.length; i += 97) { mn = Math.min(mn, D[i]); mx = Math.max(mx, D[i]); }
      post('debug', { depth: { dims: out.predicted_depth.dims, min: mn, max: mx, floorSamples: plane.points, wallSamples: plane.wallSamples ? plane.wallSamples.length : 0 } });
    } catch (e) { console.warn('[vision] depth unavailable', e); }
    // Metric3D is good enough for the room's planes but noisy on individual objects
    // (it put a blurred coffee table behind the sofa). Depth Anything V2 gives clean
    // relative depth; it is scaled to metres later from the floor's known geometry.
    try {
      post('status', { text: 'Ordering items by depth…' });
      const rp = await getPipe('reldepth', 'depth-estimation', ['fp32'], ['q8', 'fp32']);
      const out = await rp(raw);
      // pixels claimed by two items (e.g. a sofa mask that runs behind the table) say nothing
      // about either item's depth, so sample only pixels owned by one item
      const cover = new Uint8Array(w * h);
      for (const it of items) { const m = it.mask; for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) { const g = (m.y + y) * w + m.x + x; if (cover[g] < 255) cover[g]++; } }
      for (const it of items) it.dispPts = maskDisparity(out.predicted_depth, it.mask, w, h, 400, cover);
      plane = plane || { points: 0, samples: null };
      plane.floorDisp = maskDisparity(out.predicted_depth, cropMask(floor, w, h), w, h, 800);
      disp = packDisparity(out.predicted_depth, 256);
    } catch (e) { console.warn('[vision] relative depth unavailable', e); }
  }

  post('status', { text: 'Done' });
  return { items, floor: packMask(floor), wall: packMask(wall), plane, disp, ms: performance.now() - t0, device };
}

function packMask(m) { return m; }

function pickPoints(c, furn, w, h) {
  const [x0, y0, x1, y1] = c.box;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const pts = [];
  if (c.comp) {
    // points from the component near its centroid
    const L = c.compLabels, id = c.comp.id;
    let best = null, bd = Infinity;
    for (let y = y0; y <= y1; y += 2) for (let x = x0; x <= x1; x += 2) if (L[y * w + x] === id) {
      const d = (x - c.comp.c[0]) ** 2 + (y - c.comp.c[1]) ** 2;
      if (d < bd) { bd = d; best = [x, y]; }
    }
    if (best) pts.push(best);
  } else {
    // furniture-class pixels inside the box, nearest to a few anchor positions
    const anchors = [[cx, cy], [cx, y0 + (y1 - y0) * 0.65], [cx, y0 + (y1 - y0) * 0.35]];
    for (const [ax, ay] of anchors) {
      let best = null, bd = Infinity;
      const step = Math.max(2, ((x1 - x0) / 40) | 0);
      for (let y = y0 | 0; y <= y1; y += step) for (let x = x0 | 0; x <= x1; x += step) {
        if (!furn[(y | 0) * w + (x | 0)]) continue;
        const d = (x - ax) ** 2 + (y - ay) ** 2;
        if (d < bd) { bd = d; best = [x, y]; }
      }
      if (best && bd < ((x1 - x0) * 0.3) ** 2 && !pts.some((p) => p[0] === best[0] && p[1] === best[1])) pts.push(best);
    }
  }
  if (!pts.length) pts.push([cx, cy]);
  return pts;
}

/** Up to ~n samples [u, v, disparity, ...] (image px) inside a cropped mask. */
function maskDisparity(t, m, w, h, n, cover) {
  if (!m) return null;
  const [dh, dw] = t.dims.slice(-2);
  const D = t.data, sx = dw / w, sy = dh / h;
  const step = Math.max(1, Math.round(Math.sqrt(m.area / n)));
  const out = [];
  for (let y = 0; y < m.h; y += step) for (let x = 0; x < m.w; x += step) {
    if (!m.data[y * m.w + x]) continue;
    const gx = m.x + x, gy = m.y + y;
    if (cover && cover[gy * w + gx] > 1) continue;
    const d = D[Math.min(dh - 1, (gy * sy) | 0) * dw + Math.min(dw - 1, (gx * sx) | 0)];
    if (d > 0) out.push(gx, gy, +d.toFixed(4));
  }
  return out;
}

/** Whole-photo relative disparity at a small fixed width, used to give cut-outs their real shape in 3D. */
function packDisparity(t, tw) {
  const [dh, dw] = t.dims.slice(-2);
  const D = t.data, w = Math.min(tw, dw), h = Math.max(1, Math.round((w * dh) / dw));
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = D[Math.min(dh - 1, Math.floor(((y + 0.5) * dh) / h)) * dw + Math.min(dw - 1, Math.floor(((x + 0.5) * dw) / w))];
  return { w, h, data };
}

function floorPlaneFromDepth(depthT, floor, w, h, focal, wall) {
  // depthT: Tensor [H, W] metric z-depth. Back-project floor (and wall) pixels.
  const [dh, dw] = depthT.dims.slice(-2);
  const D = depthT.data;
  const step = Math.max(2, Math.round(Math.sqrt((w * h) / 6000)));
  const sx = dw / w, sy = dh / h;
  const sample = (mask, st) => {
    const pts = [];
    if (!mask) return pts;
    for (let y = 0; y < h; y += st) for (let x = 0; x < w; x += st) {
      if (!mask[y * w + x]) continue;
      const z = D[Math.min(dh - 1, (y * sy) | 0) * dw + Math.min(dw - 1, (x * sx) | 0)];
      if (!(z > 0.05)) continue;
      pts.push([((x - w / 2) / focal) * z, ((y - h / 2) / focal) * z, z]);
    }
    return pts;
  };
  const pts = sample(floor, step);
  const wallPts = sample(wall, step * 2);
  return { points: pts.length, samples: pts.length >= 30 ? pts : null, wallSamples: wallPts.length >= 60 ? wallPts : null };
}

// ---------------------------------------------------------------- LaMa inpainting
const LAMA_URL = 'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx';
async function fetchCached(url, name) {
  const cacheStore = await caches.open('rr-models');
  let resp = await cacheStore.match(url);
  if (!resp) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`download failed ${r.status}`);
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const chunks = []; let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); loaded += value.length;
      if (total) post('progress', { model: name, file: 'model', loaded, total });
    }
    const blob = new Blob(chunks);
    await cacheStore.put(url, new Response(blob)).catch(() => {});
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Uint8Array(await resp.arrayBuffer());
}
async function getLama() {
  if (cache.lama) return cache.lama;
  cache.lama = (async () => {
    const bytes = await fetchCached(LAMA_URL, 'lama');
    const dev = await pickDevice();
    if (dev === 'webgpu') {
      try { return await ort.InferenceSession.create(bytes, { executionProviders: ['webgpu'] }); } catch (e) { console.warn('[lama] webgpu failed', e); }
    }
    return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  })();
  try { return await cache.lama; } catch (e) { delete cache.lama; throw e; }
}

/** Fill hole regions with LaMa, one 512×512 crop per region. */
async function lamaInpaint({ image, hole }) {
  const { width: w, height: h } = image;
  const data = new Uint8ClampedArray(image.data);
  const sess = await getLama();
  const { comps } = components(hole, w, h, 30);
  const S = 512;
  // merge overlapping crop squares
  let boxes = comps.map((c) => {
    const [x0, y0, x1, y1] = c.box;
    const side = Math.min(Math.max(w, h), Math.max(128, Math.round(Math.max(x1 - x0, y1 - y0) * 1.8)));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return [Math.round(cx - side / 2), Math.round(cy - side / 2), side];
  });
  post('status', { text: `Repainting ${boxes.length} spots…` });
  const srcCanvas = new OffscreenCanvas(w, h);
  for (const [bx, by, side] of boxes) {
    const x = Math.max(0, Math.min(w - side, bx)), y = Math.max(0, Math.min(h - side, by));
    const cw = Math.min(side, w), ch = Math.min(side, h);
    srcCanvas.getContext('2d').putImageData(new ImageData(data, w, h), 0, 0);
    const oc = new OffscreenCanvas(S, S), octx = oc.getContext('2d', { willReadFrequently: true });
    octx.drawImage(srcCanvas, x, y, cw, ch, 0, 0, S, S);
    const px = octx.getImageData(0, 0, S, S).data;
    const img = new Float32Array(3 * S * S), msk = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++) {
      img[i] = px[i * 4] / 255; img[S * S + i] = px[i * 4 + 1] / 255; img[2 * S * S + i] = px[i * 4 + 2] / 255;
      const sx = x + Math.min(cw - 1, Math.floor(((i % S) * cw) / S)), sy = y + Math.min(ch - 1, Math.floor((((i / S) | 0) * ch) / S));
      msk[i] = hole[sy * w + sx] ? 1 : 0;
    }
    // dilate mask a little in model space
    const m2 = msk.slice();
    for (let yy = 1; yy < S - 1; yy++) for (let xx = 1; xx < S - 1; xx++) { const i = yy * S + xx; if (msk[i - 1] || msk[i + 1] || msk[i - S] || msk[i + S]) m2[i] = 1; }
    // blank out the hole (LaMa expects a masked image) and feed inputs by name
    for (let i = 0; i < S * S; i++) if (m2[i]) { img[i] = 0; img[S * S + i] = 0; img[2 * S * S + i] = 0; }
    const names = sess.inputNames;
    const maskName = names.find((n) => /mask/i.test(n)) || names[1];
    const imgName = names.find((n) => n !== maskName) || names[0];
    const feeds = { [imgName]: new ort.Tensor('float32', img, [1, 3, S, S]), [maskName]: new ort.Tensor('float32', m2, [1, 1, S, S]) };
    post('debug', { lama: { inputs: names, outputs: sess.outputNames } });
    const out = (await sess.run(feeds))[sess.outputNames[0]];
    const o = out.data;
    let mx = 0; for (let i = 0; i < 1000; i++) mx = Math.max(mx, o[i * 97 % o.length]);
    const k = mx <= 1.5 ? 255 : 1;
    const res = new ImageData(S, S);
    for (let i = 0; i < S * S; i++) {
      res.data[i * 4] = o[i] * k; res.data[i * 4 + 1] = o[S * S + i] * k; res.data[i * 4 + 2] = o[2 * S * S + i] * k; res.data[i * 4 + 3] = 255;
    }
    const rc = new OffscreenCanvas(S, S); rc.getContext('2d').putImageData(res, 0, 0);
    const back = new OffscreenCanvas(cw, ch), bctx = back.getContext('2d', { willReadFrequently: true });
    bctx.drawImage(rc, 0, 0, cw, ch);
    const bd = bctx.getImageData(0, 0, cw, ch).data;
    for (let yy = 0; yy < ch; yy++) for (let xx = 0; xx < cw; xx++) {
      const gi = (y + yy) * w + x + xx;
      if (!hole[gi]) continue;
      const li = (yy * cw + xx) * 4;
      data[gi * 4] = bd[li]; data[gi * 4 + 1] = bd[li + 1]; data[gi * 4 + 2] = bd[li + 2];
    }
  }
  return { data, width: w, height: h };
}

// ---------------------------------------------------------------- messaging
self.onmessage = async (e) => {
  const { id, cmd, args } = e.data;
  try {
    let result;
    if (cmd === 'analyze') result = await analyze(args);
    else if (cmd === 'segmentAt') {
      const { image, key, points, labels } = args;
      if (!samState || samState.key !== key) {
        const raw = new RawImage(new Uint8ClampedArray(image.data), image.width, image.height, 4).rgb();
        await samEmbed(raw, key);
      }
      const { mask, score } = await samSegment(points, labels);
      result = { mask: cropMask(mask, samState.w, samState.h), score };
    } else if (cmd === 'inpaint') result = await lamaInpaint(args);
    else if (cmd === 'device') result = await pickDevice();
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    console.error(err);
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
