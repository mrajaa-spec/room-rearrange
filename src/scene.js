// Room model: turns segmentation masks into physical items on a measured floor,
// and runs the drag/collision/gravity simulation. Drawing lives in view3d.js.
import { Camera } from './geometry.js';
import { depthPrior, PRIORS } from './labels.js';
import { dilate, inpaint } from './inpaint.js';
import { buildShell } from './shell.js';

const FLAT_LABELS = new Set(['rug', 'carpet', 'mat']);
const WALL_LABELS = new Set(['television', 'monitor', 'painting', 'mirror', 'speaker']);
const G = 9.81;
const uid = () => Math.random().toString(36).slice(2, 10);

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** Cut an item out of the photo. m = cropped mask {x,y,w,h,data,area}. */
export function makePhotoItem(src, w, h, m, label, extra = {}, taken = null) {
  const pad = Math.max(2, Math.round(Math.max(w, h) / 400));
  const full = new Uint8Array(w * h);
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) full[(y + m.y) * w + x + m.x] = 1;
  const dil = dilate(full, w, h, pad);
  const x0 = Math.max(0, m.x - pad - 2), y0 = Math.max(0, m.y - pad - 2);
  const x1 = Math.min(w, m.x + m.w + pad + 2), y1 = Math.min(h, m.y + m.h + pad + 2);
  const sw = x1 - x0, sh = y1 - y0;
  const sprite = makeCanvas(sw, sh);
  const sctx = sprite.getContext('2d');
  const sd = sctx.createImageData(sw, sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const gi = (y + y0) * w + x + x0;
    if (!dil[gi] || (taken && !full[gi] && taken[gi])) continue;
    const o = (y * sw + x) * 4;
    sd.data[o] = src.data[gi * 4]; sd.data[o + 1] = src.data[gi * 4 + 1]; sd.data[o + 2] = src.data[gi * 4 + 2];
    // feather: pixels in the dilation ring are semi-transparent
    sd.data[o + 3] = full[gi] ? 255 : 170;
  }
  sctx.putImageData(sd, 0, 0);
  // bottom-centre of the mask = front contact point; top row = top of the object
  let vb = -1, uSum = 0, uN = 0, vt = m.h;
  // lowest row with a real run of pixels (ignores 1-px slivers along occluder edges)
  const minRun = Math.max(3, Math.round(m.w * 0.04));
  for (let y = m.h - 1; y >= 0 && vb < 0; y--) { let n = 0; for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) n++; if (n >= minRun) vb = y; }
  if (vb < 0) vb = m.h - 1;
  for (let y = vb; y >= Math.max(0, vb - Math.max(3, m.h * 0.05)); y--) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) { uSum += x; uN++; }
  for (let y = 0; y < m.h; y++) { let any = false; for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) { any = true; break; } if (any) { vt = y; break; } }
  return {
    id: uid(), label, kind: 'photo', ...extra, mask: m,
    sprite, spriteBox: { x: x0, y: y0, w: sw, h: sh },
    maskBox: { x: m.x, y: m.y, w: m.w, h: m.h },
    px: { u: m.x + m.w / 2, uBottom: m.x + (uN ? uSum / uN : m.w / 2), vBottom: m.y + vb + 0.5, vTop: m.y + vt, widthPx: m.w, area: m.area },
    flipped: false, hidden: false, rot: 0,
  };
}

/** Pixels covered by any cut-out item. */
export function holeMask(w, h, items) {
  const hole = new Uint8Array(w * h);
  for (const it of items) {
    if (it.kind !== 'photo') continue;
    const r = it.spriteBox, a = it._alpha || (it._alpha = it.sprite.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, r.w, r.h).data);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (a[(y * r.w + x) * 4 + 3]) hole[(y + r.y) * w + x + r.x] = 1;
  }
  return hole;
}

/**
 * Background = the photo with every cut-out item removed and filled in (fast local fill).
 * With the room's geometry (shell) the floor is filled only from floor and the walls only from
 * walls, so wall colour never smears across the floor where a piece of furniture stood.
 */
export function makeBackground(imageCanvas, items, shell) {
  const w = imageCanvas.width, h = imageCanvas.height;
  const ctx = imageCanvas.getContext('2d', { willReadFrequently: true });
  const src = ctx.getImageData(0, 0, w, h);
  const exact = holeMask(w, h, items);
  // replace a little more than the cut-outs (soft object edges), and don't copy from right next to
  // them: that band holds the furniture's own shadow and would be smeared into the fill
  const hole = dilate(exact, w, h, Math.max(2, Math.round(w / 400)));
  const avoid = dilate(exact, w, h, Math.max(8, Math.round(w / 70)));
  const put = (from) => { for (let i = 0; i < w * h; i++) if (hole[i]) { const o = i * 4; src.data[o] = from[o]; src.data[o + 1] = from[o + 1]; src.data[o + 2] = from[o + 2]; } };
  const done = () => { const bg = makeCanvas(w, h); bg.getContext('2d').putImageData(src, 0, 0); return bg; };
  if (shell) {
    const seam = new Float32Array(w);
    const last = (w - 1) - ((w - 1) % 4);
    for (let u = 0; u < w; u += 4) seam[u] = shell.seamRow(u);
    for (let u = 0; u < w; u++) if (u % 4) { const a = Math.min(last, u - (u % 4)), b = Math.min(a + 4, last); seam[u] = b > a ? seam[a] + ((seam[b] - seam[a]) * (u - a)) / (b - a) : seam[a]; }
    const fl = ctx.getImageData(0, 0, w, h), wl = ctx.getImageData(0, 0, w, h);
    const hf = new Uint8Array(w * h), hw = new Uint8Array(w * h);
    let nf = 0, nw = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, floor = y > seam[x]; hf[i] = avoid[i] || !floor ? 1 : 0; hw[i] = avoid[i] || floor ? 1 : 0; if (!hf[i]) nf++; if (!hw[i]) nw++; }
    // each side needs something to copy from
    if (nf > w * h * 0.01 && nw > w * h * 0.01) {
      inpaint(fl, hf); inpaint(wl, hw);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x; if (!hole[i]) continue;
        const s = y > seam[x] ? fl.data : wl.data, o = i * 4;
        src.data[o] = s[o]; src.data[o + 1] = s[o + 1]; src.data[o + 2] = s[o + 2];
      }
      return done();
    }
  }
  const tmp = ctx.getImageData(0, 0, w, h);
  inpaint(tmp, avoid); put(tmp.data);
  return done();
}

/**
 * Parts of an item hidden behind something nearer were never photographed, which leaves a bite
 * out of it once the thing in front moves or the view turns. Fill those bites (inside the item's
 * measured volume) by continuing the item's own colours. Stored as it.fill / it.fillMask.
 */
export function completeOccluded(room) {
  const { w, h, camera: cam } = room;
  const photo = room.items.filter((i) => i.kind === 'photo' && i.sprite);
  const owner = new Int16Array(w * h).fill(-1);
  photo.forEach((it, k) => { const m = it.mask; for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) owner[(y + m.y) * w + x + m.x] = k; });
  let src = null;
  photo.forEach((it, k) => {
    it.fill = null; it.fillMask = null;
    if (it.mode !== 'floor' || !it.home || !(it.dims.w > 0)) return;
    const [hx, hy, hz] = it.home, { w: bw, d: bd, h: bh } = it.dims;
    const pts = [];
    for (const y of [hy, hy + bh]) for (const [x, z] of [[hx - bw / 2, hz], [hx + bw / 2, hz], [hx + bw / 2, hz + bd], [hx - bw / 2, hz + bd]]) { const p = cam.project([x, y, z]); if (p[2] > 0.05) pts.push(p); }
    if (pts.length < 8) return;
    // convex hull (monotone chain)
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (const p of pts.slice().reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    const hull = lo.slice(0, -1).concat(up.slice(0, -1));
    const inHull = (x, y) => { for (let i = 0; i < hull.length; i++) if (cr(hull[i], hull[(i + 1) % hull.length], [x, y]) < 0) return false; return true; };
    const sb = it.spriteBox, mask = new Uint8Array(sb.w * sb.h);
    const flatIt = photo.map((o) => o.mode === 'floor' && room.isFlat(o));
    const nearer = photo.map((o, j) => o !== it && o.mode === 'floor' && !flatIt[j] && o.home && o.home[2] < hz + bd * 0.5);
    let n = 0;
    for (let y = 0; y < sb.h; y++) for (let x = 0; x < sb.w; x++) {
      const o = owner[(y + sb.y) * w + x + sb.x];
      if (o < 0 || o === k || !nearer[o] || !inHull(x + sb.x, y + sb.y)) continue;
      mask[y * sb.w + x] = 1; n++;
    }
    // the item ends where its visible base says it ends: carry the base line straight across behind
    // whatever stands in front instead of letting the fill run down to the bottom of the measured box
    const m0 = it.mask, base = new Float32Array(sb.w).fill(NaN), probe = Math.max(8, Math.round(h / 50));
    for (let x = 0; x < sb.w; x++) {
      const mx = x + sb.x - m0.x; if (mx < 0 || mx >= m0.w) continue;
      let yb = -1; for (let y = m0.h - 1; y >= 0; y--) if (m0.data[y * m0.w + mx]) { yb = y; break; }
      if (yb < 0) continue;
      let free = true;
      for (let q = 2; q <= probe && free; q += 2) { const gy = yb + m0.y + q; if (gy >= h) break; const o = owner[gy * w + x + sb.x]; if (o >= 0 && o !== k && !flatIt[o]) free = false; }
      if (free) base[x] = yb + m0.y - sb.y;
    }
    // one straight line through the lowest visible base point on the left and on the right
    const free = []; for (let x = 0; x < sb.w; x++) if (base[x] === base[x]) free.push(x);
    if (free.length >= 2) {
      const third = Math.max(1, Math.floor(free.length / 3));
      const low = (xs) => xs.reduce((a, x) => (base[x] > base[a] ? x : a), xs[0]);
      const xa = low(free.slice(0, third)), xb = low(free.slice(-third)), ya = base[xa], yb2 = base[xb];
      for (let x = 0; x < sb.w; x++) base[x] = xb > xa ? ya + ((yb2 - ya) * (x - xa)) / (xb - xa) : Math.max(ya, yb2);
    } else base.fill(NaN);
    n = 0;
    for (let y = 0; y < sb.h; y++) for (let x = 0; x < sb.w; x++) { const i = y * sb.w + x; if (mask[i] && base[x] === base[x] && y > base[x] + 1) mask[i] = 0; else if (mask[i]) n++; }
    if (n < 40) return;
    // the item's own pixels right beside the thing in front carry that thing's soft edge: repaint them too
    const edge = dilate(mask, sb.w, sb.h, Math.max(2, Math.round(w / 300)));
    for (let y = 0; y < sb.h; y++) for (let x = 0; x < sb.w; x++) { const i = y * sb.w + x; if (edge[i] && !mask[i]) { const o = owner[(y + sb.y) * w + x + sb.x]; if (o === k || o < 0) mask[i] = 1; } }
    src = src || room.image.getContext('2d', { willReadFrequently: true });
    const img = src.getImageData(sb.x, sb.y, sb.w, sb.h), holeA = new Uint8Array(sb.w * sb.h);
    const m = it.mask;
    // copy only from the item's own pixels, and not from right beside whatever stands in front (its shadow falls there)
    const other = new Uint8Array(sb.w * sb.h);
    for (let y = 0; y < sb.h; y++) for (let x = 0; x < sb.w; x++) { const o = owner[(y + sb.y) * w + x + sb.x]; if (o >= 0 && o !== k) other[y * sb.w + x] = 1; }
    const shade = dilate(other, sb.w, sb.h, Math.max(8, Math.round(w / 70)));
    let known = 0;
    for (let y = 0; y < sb.h; y++) for (let x = 0; x < sb.w; x++) { const mx = x + sb.x - m.x, my = y + sb.y - m.y, i = y * sb.w + x; holeA[i] = mx >= 0 && my >= 0 && mx < m.w && my < m.h && m.data[my * m.w + mx] && !shade[i] ? 0 : 1; if (!holeA[i]) known++; }
    if (known < 50) return;
    inpaint(img, holeA);
    for (let i = 0; i < mask.length; i++) img.data[i * 4 + 3] = mask[i] ? 255 : 0;
    const c = makeCanvas(sb.w, sb.h); c.getContext('2d').putImageData(img, 0, 0);
    it.fill = c; it.fillMask = mask;
  });
}

export function buildRoom({ id, name, imageCanvas, analysis, camera, credit }) {
  const w = imageCanvas.width, h = imageCanvas.height;
  const src = imageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  // pixels that belong to some item: no other item's soft edge may borrow them
  const taken = new Uint8Array(w * h);
  for (const { mask: m } of analysis.items) for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) taken[(y + m.y) * w + x + m.x] = 1;
  const items = analysis.items.map((it) => makePhotoItem(src, w, h, it.mask, it.label, { source: it.source, score: it.score, dispPts: it.dispPts || null }, taken));
  const room = new Room({ id, name, w, h, image: imageCanvas, background: imageCanvas, floor: analysis.floor, camera, items, disp: analysis.disp || null, credit });
  room.alignToWalls();
  room.layoutFromCamera();
  room.background = makeBackground(imageCanvas, items, room.shell);
  return room;
}

export class Room {
  constructor({ id, name, w, h, image, background, floor, camera, items, disp = null, credit = null }) {
    Object.assign(this, { id, name, w, h, image, background, floor, camera, items, disp, credit });
    this.shell = null;
    this.drag = null;
    this.selected = null;
    this.showGrid = false;
    this.showDims = true;
    this.measure = null; // {a:[x,y,z], b:[x,y,z]}
    this.history = [];
  }

  // --------------------------------------------------------------- geometry
  /** (Re)derive every item's real-world placement & size from pixels and the camera. Resets positions. */
  layoutFromCamera() {
    const cam = this.camera;
    const photo = this.items.filter((i) => i.kind === 'photo');
    for (const it of photo) {
      const front = cam.unproject(it.px.u, it.px.vBottom, 0);
      it.parentId = null;
      if (!front) { it.mode = 'wall'; it.dims = { w: 0, d: 0, h: 0 }; continue; }
      if (FLAT_LABELS.has(it.label)) {
        // lies on the floor: its far edge is simply where the top of its outline meets the floor
        const back = cam.unproject(it.px.u, it.px.vTop + 1, 0);
        const dd = back ? Math.min(8, Math.max(0.2, back[2] - front[2])) : 1.2, zm = front[2] + dd / 2;
        const xl = this.xAt(it.maskBox.x, zm), xr = this.xAt(it.maskBox.x + it.maskBox.w, zm);
        it.dims = { w: Math.max(0.2, xr - xl), d: dd, h: 0.012 }; it.home = [(xl + xr) / 2, 0, front[2]]; it.mode = 'floor';
        continue;
      }
      const zc = cam.toCam(front)[2];
      let wm = (it.px.widthPx * zc) / cam.f;
      let d = depthPrior(it.label, wm);
      // The silhouette includes a side face on the side away from the image centre;
      // that edge is the back corner, so measure it at the back depth.
      let hm = cam.heightAt(front[0], front[2] + d * 0.85, it.px.vTop);
      if (!(hm > 0)) hm = PRIORS[it.label]?.h || 0.5;
      const ex = this.edgeWidth(it, front[2], d, 0, hm);
      if (ex && ex.w > wm * 0.4) { wm = ex.w; d = depthPrior(it.label, wm); front[0] = ex.cx; }
      // Metric depth sees through occlusion and cropping: if the object's nearest surface is
      // clearly closer than its visible "floor contact" says, the base is hidden (legs cut off
      // by the frame, or behind something), so place it by depth instead.
      const dz = this.depthFront(it);
      if (dz && dz.z < front[2] * 0.85) {
        front[2] = dz.z; front[0] = dz.x;
        const zc2 = cam.toCam([dz.x, 0, dz.z])[2];
        wm = (it.px.widthPx * zc2) / cam.f;
        d = depthPrior(it.label, wm);
        hm = dz.top > 0.05 && dz.top < 2.6 ? dz.top : cam.heightAt(front[0], front[2] + d * 0.85, it.px.vTop) || hm;
        const ex2 = this.edgeWidth(it, front[2], d, 0, hm);
        if (ex2 && ex2.w > wm * 0.4) { wm = ex2.w; d = depthPrior(it.label, wm); front[0] = ex2.cx; }
        it.placedBy = 'depth';
      }
      it.dims = { w: wm, d, h: hm };
      it.home = [front[0], 0, front[2]];
      it.mode = 'floor';
    }
    // Stacked items: contact point sits on top of another item's mask, above that item's base.
    for (const it of photo) {
      if (it.mode !== 'floor') continue;
      let best = null;
      for (const p of photo) {
        if (p === it || p.mode !== 'floor' || FLAT_LABELS.has(p.label)) continue;
        const b = p.maskBox;
        const inX = it.px.u > b.x && it.px.u < b.x + b.w;
        const above = it.px.vBottom < p.px.vBottom - (p.px.vBottom - p.px.vTop) * 0.12 && it.px.vBottom > p.px.vTop - 4;
        if (inX && above && (p.dims.h > 0.15) && (!best || p.px.area > best.px.area)) best = p;
      }
      if (best && it.px.area < best.px.area * 0.5) {
        const top = Math.min(best.dims.h, 1.4);
        const at = cam.unproject(it.px.u, it.px.vBottom, top);
        // physically plausible only if the contact point lands on the parent's top surface
        const onTop = at && at[0] > best.home[0] - best.dims.w / 2 - 0.1 && at[0] < best.home[0] + best.dims.w / 2 + 0.1 &&
          at[2] > best.home[2] - 0.15 && at[2] < best.home[2] + best.dims.d + 0.15;
        if (onTop) {
          const zc = cam.toCam(at)[2];
          const wm = (it.px.widthPx * zc) / cam.f;
          it.dims = { w: wm, d: Math.min(depthPrior(it.label, wm), best.dims.d), h: Math.max(0.05, cam.heightAt(at[0], at[2] + 0.1, it.px.vTop) - top) };
          it.home = at;
          it.parentId = best.id;
        }
      }
    }
    // Nothing stands beyond the walls. Pictures, TVs and the like whose "floor contact" lands out
    // there hang on the wall; furniture that lands there had its base hidden, so bring it (and its
    // size, which was measured at that distance) in to where it fits.
    this.computeBounds();
    const sh = this.rebuildShell();
    for (const it of photo) {
      if (it.mode !== 'floor' || it.parentId || !sh.seen) continue;
      const [x, , z] = it.home, zc = z + it.dims.d / 2;
      if (sh.inside(x, zc) > -0.15) continue;
      if (WALL_LABELS.has(it.label)) { it.mode = 'wall'; continue; }
      let lo = 0.1, hi = 1;
      for (let i = 0; i < 20; i++) { const m = (lo + hi) / 2; if (sh.inside(x * m, zc * m) > it.dims.d * m * 0.5) lo = m; else hi = m; }
      it.home = [x * lo, it.home[1], z * lo];
      it.dims = { w: it.dims.w * lo, d: it.dims.d * lo, h: it.dims.h * lo };
      it.placedBy = 'wall-limit';
    }
    for (const it of this.items) this.resetItem(it);
    this.computeBounds();
    // where the walls are known they are the limit; the box around the visible floor only needs to be a loose backstop
    if (this.rebuildShell().seen) { const b = this.bounds; b.x0 -= 0.3; b.x1 += 0.3; b.z1 += 0.3; }
    completeOccluded(this);
  }

  /**
   * Turn the world's axes to run along the walls. Furniture mostly stands square to the walls, so its
   * measured box, its collisions and the plan view are all right even when the photo was taken at an angle.
   */
  alignToWalls() {
    const flat = this.camera.clone({ yaw: 0 });
    const sh = buildShell(flat, this.floor, this.w, this.h, holeMask(this.w, this.h, this.items), null);
    let yaw = 0;
    if (sh.seen) {
      let C = 0, S = 0;
      for (let i = 1; i < sh.poly.length; i++) {
        const dx = sh.poly[i].x - sh.poly[i - 1].x, dz = sh.poly[i].z - sh.poly[i - 1].z, len = Math.hypot(dx, dz);
        if (len < 0.3) continue;
        const a = Math.atan2(dz, dx) * 4; C += Math.cos(a) * len; S += Math.sin(a) * len;
      }
      if (C || S) yaw = (-Math.atan2(S, C) / 4) * (180 / Math.PI);
    }
    this.camera = this.camera.clone({ yaw });
    return yaw;
  }

  /** Floor and walls as real geometry (see shell.js). Needs the camera, floor mask and item cut-outs. */
  rebuildShell() {
    this.shell = buildShell(this.camera, this.floor, this.w, this.h, holeMask(this.w, this.h, this.items), this.bounds);
    return this.shell;
  }

  /** Nearest-surface floor position and top height of an item from relative depth, or null. */
  depthFront(it) {
    const cam = this.camera, P = it.dispPts, k = cam.dispScale;
    if (!k || !P || P.length < 60) return null;
    const xs = [], ys = [], zs = [];
    for (let i = 0; i < P.length; i += 3) {
      const z = 1 / (k * P[i + 2]);
      const wp = cam.fromCam([((P[i] - cam.cx) / cam.f) * z, ((P[i + 1] - cam.cy) / cam.f) * z, z]);
      xs.push(wp[0]); ys.push(wp[1]); zs.push(wp[2]);
    }
    const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    const z = q(zs, 0.08);
    if (!(z > 0.3)) return null;
    return { z, x: q(xs, 0.5), top: q(ys, 0.97) };
  }

  /** Real-world X of image column u at floor depth z and height y. */
  xAt(u, z, y = 0) {
    const cam = this.camera;
    let a = -1, b = 1, ua = cam.project([a, y, z])[0], ub = cam.project([b, y, z])[0];
    for (let i = 0; i < 4; i++) { const x = a + ((u - ua) * (b - a)) / (ub - ua || 1e-9); a = b; ua = ub; b = x; ub = cam.project([b, y, z])[0]; }
    return b;
  }
  edgeWidth(it, z, d, y, h = 0) {
    // Every corner of the box must project inside the silhouette; the corner that
    // touches each silhouette edge pins that side of the object.
    const L = it.maskBox.x, R = it.maskBox.x + it.maskBox.w;
    const corners = [[z, y], [z + d, y], [z, y + h], [z + d, y + h]];
    const xL = Math.max(...corners.map(([zz, yy]) => this.xAt(L, zz, yy)));
    const xR = Math.min(...corners.map(([zz, yy]) => this.xAt(R, zz, yy)));
    if (!(xR > xL)) return null;
    return { w: xR - xL, cx: (xL + xR) / 2 };
  }

  computeBounds() {
    const cam = this.camera, { w, h } = this;
    const xs = [], zs = [];
    if (this.floor) {
      const step = Math.max(2, Math.round(Math.sqrt((w * h) / 4000)));
      for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
        if (!this.floor[y * w + x]) continue;
        const p = cam.unproject(x, y, 0);
        if (p && p[2] < 30) { xs.push(p[0]); zs.push(p[2]); }
      }
    }
    for (const it of this.items) if (it.mode === 'floor' && it.home && !it.parentId) {
      xs.push(it.home[0] - it.dims.w / 2, it.home[0] + it.dims.w / 2); zs.push(it.home[2], it.home[2] + it.dims.d);
    }
    const q = (a, t) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.round(t * (s.length - 1))))]; };
    // near edge: the bottom of the photo
    const near = cam.unproject(w / 2, h - 1, 0);
    const b = {
      x0: Math.min(q(xs, 0.01), -0.5) - 0.1, x1: Math.max(q(xs, 0.99), 0.5) + 0.1,
      z0: near ? Math.max(0.2, near[2] * 0.7) : 0.5, z1: Math.max(q(zs, 0.995), (near ? near[2] : 1) + 1) + 0.05,
    };
    for (const it of this.items) if (it.mode === 'floor' && it.home && !it.parentId && it.dims) {
      b.x0 = Math.min(b.x0, it.home[0] - it.dims.w / 2); b.x1 = Math.max(b.x1, it.home[0] + it.dims.w / 2);
      b.z0 = Math.min(b.z0, it.home[2]); b.z1 = Math.max(b.z1, it.home[2] + it.dims.d);
    }
    this.bounds = b;
  }

  setCamera(cam) { this.camera = cam; this.alignToWalls(); this.layoutFromCamera(); this.version = (this.version || 0) + 1; }

  resetItem(it) {
    if (it.kind === 'box') return;
    it.pos = it.home ? [it.home[0], it.home[2]] : [0, 0];
    it.y = it.home ? it.home[1] : 0;
    it.vel = [0, 0]; it.vy = 0; it.lift = 0; it.off2d = [0, 0]; it.rot = 0;
    it.restParent = it.parentId;
  }
  resetAll() { this.pushHistory(); for (const it of this.items) { if (it.kind === 'photo') { this.resetItem(it); it.hidden = false; it.flipped = false; } } }

  addBox({ name, w, d, h, color }) {
    const b = this.bounds;
    const it = {
      id: uid(), label: name, kind: 'box', mode: 'floor', color,
      dims: { w: w / 100, d: d / 100, h: h / 100 }, y: 0, vy: 0, vel: [0, 0], lift: 0,
      pos: [ (b.x0 + b.x1) / 2, Math.min(b.z1 - d / 100, Math.max(b.z0, (b.z0 + b.z1) / 2 - d / 200)) ],
      flipped: false, hidden: false, rot: 0,
    };
    this.items.push(it);
    // find a free spot near the middle
    this.separate(it, 60);
    this.selected = it;
    return it;
  }

  addPhotoMask(m, label = 'item') {
    const src = this.image.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, this.w, this.h);
    const it = makePhotoItem(src, this.w, this.h, m, label, { source: 'tap' });
    // keep current positions of existing items while re-deriving layout for the new one
    const saved = this.exportState();
    this.items.push(it);
    this.layoutFromCamera();
    this.background = makeBackground(this.image, this.items, this.shell);
    this.version = (this.version || 0) + 1;
    for (const s of saved) { const i = this.items.find((x) => x.id === s.id); if (i) Object.assign(i, s); }
    this.selected = it;
    return it;
  }

  /** Nudge an item to the nearest free floor spot (spiral search). */
  separate(it, tries = 60) {
    const b = this.bounds, start = [...it.pos];
    const free = () => {
      const f = this.footprint(it);
      if (f.x0 < b.x0 || f.x1 > b.x1 || f.z0 < b.z0 || f.z1 > b.z1 || this.wallExcess(f)) return false;
      return !this.items.some((o) => o !== it && this.solid(o) && this.overlapsVert(o, it) && (() => { const g = this.footprint(o); return Math.min(f.x1, g.x1) > Math.max(f.x0, g.x0) && Math.min(f.z1, g.z1) > Math.max(f.z0, g.z0); })());
    };
    for (let k = 0; k < tries; k++) {
      const r = 0.1 * k, a = k * 2.4;
      it.pos = [start[0] + r * Math.cos(a), start[1] + r * Math.sin(a)];
      if (free()) return true;
    }
    it.pos = start;
    return false;
  }

  // --------------------------------------------------------------- physics
  /** Floor rectangle the item covers. pos = [centre x, front z] of the unrotated item; turning it 90° swaps width and depth about the centre. */
  footprint(it) {
    const q = Math.round((it.rot || 0) / 90) % 2 !== 0;
    const w = q ? it.dims.d : it.dims.w, d = q ? it.dims.w : it.dims.d, cz = it.pos[1] + it.dims.d / 2;
    return { x0: it.pos[0] - w / 2, x1: it.pos[0] + w / 2, z0: cz - d / 2, z1: cz + d / 2 };
  }
  centre(it) { return [it.pos[0], it.pos[1] + it.dims.d / 2]; }
  /** If a footprint pokes through a wall: the vector that brings it back inside, else null. */
  wallExcess(f) {
    const sh = this.shell; if (!sh) return null;
    let worst = 0, px = 0, pz = 0;
    for (const [x, z] of [[f.x0, f.z0], [f.x1, f.z0], [f.x1, f.z1], [f.x0, f.z1]]) {
      const e = sh.inside(x, z) - 0.02;
      if (e >= worst) continue;
      // push straight off the wall (not toward the camera), so things slide along walls instead of creeping
      const q = 0.03, gx = sh.inside(x + q, z) - sh.inside(x - q, z), gz = sh.inside(x, z + q) - sh.inside(x, z - q), g = Math.hypot(gx, gz);
      if (g < 1e-6) continue;
      const k = (-e * 2 * q) / (g * g);
      worst = e; px = gx * k; pz = gz * k;
    }
    return worst < 0 ? [px, pz] : null;
  }

  isFlat(it) { return it.dims.h < 0.04 || FLAT_LABELS.has(it.label); }
  solid(it) { return it.mode === 'floor' && !it.hidden && !this.isFlat(it); }

  children(it) { return this.items.filter((c) => c.restParent === it.id && c !== it && !c.hidden); }

  step(dt) {
    let active = false;
    const b = this.bounds;
    for (const it of this.items) {
      if (it.hidden || it.mode !== 'floor') continue;
      const dragging = this.drag && this.drag.item === it;
      // things nobody has touched stay exactly where the photo shows them
      if (!dragging && !this.isMoved(it) && !it.vy && !(it.vel[0] || it.vel[1]) && !it.lift) continue;
      const before = [it.pos[0], it.pos[1], it.y];
      if (dragging) {
        const t = this.drag.target;
        if (t) {
          const k = 22;
          it.vel = [(t[0] - it.pos[0]) * k, (t[1] - it.pos[1]) * k];
        }
        it.lift += (0.05 - it.lift) * Math.min(1, dt * 12);
      } else {
        const fr = Math.exp(-7 * dt);
        it.vel = [it.vel[0] * fr, it.vel[1] * fr];
        if (Math.hypot(...it.vel) < 0.01) it.vel = [0, 0];
        it.lift += (0 - it.lift) * Math.min(1, dt * 14);
        if (it.lift < 0.001) it.lift = 0;
      }
      const carried = it.restParent && !dragging; // horizontal motion comes from the parent
      if (!carried) { it.pos[0] += it.vel[0] * dt; it.pos[1] += it.vel[1] * dt; }
      // gravity toward the supporting surface
      const sup = dragging ? null : this.supportFor(it);
      const ground = dragging ? it.y : sup ? sup.y + sup.dims.h : 0;
      if (!dragging) {
        if (it.y > ground + 1e-4 || it.vy > 0) {
          it.vy -= G * dt; it.y += it.vy * dt;
          if (it.y <= ground) { it.y = ground; it.vy = Math.abs(it.vy) > 0.6 ? -it.vy * 0.25 : 0; }
          active = true;
        } else { it.y = ground; it.vy = 0; }
        it.restParent = sup ? sup.id : null;
      }
      if (carried) { if (it.y !== before[2]) active = true; continue; }
      // keep inside the room: the visible floor area, and the real walls
      for (let k = 0; k < 2; k++) {
        const f = this.footprint(it);
        if (f.x0 < b.x0) { it.pos[0] += b.x0 - f.x0; it.vel[0] = Math.abs(it.vel[0]) * 0.3; }
        if (f.x1 > b.x1) { it.pos[0] -= f.x1 - b.x1; it.vel[0] = -Math.abs(it.vel[0]) * 0.3; }
        if (f.z0 < b.z0) { it.pos[1] += b.z0 - f.z0; it.vel[1] = Math.abs(it.vel[1]) * 0.3; }
        if (f.z1 > b.z1) { it.pos[1] -= f.z1 - b.z1; it.vel[1] = -Math.abs(it.vel[1]) * 0.3; }
        const ex = this.wallExcess(this.footprint(it));
        if (!ex) break;
        it.pos[0] += ex[0]; it.pos[1] += ex[1];
        if (!dragging) it.vel = [0, 0];
      }
      // move whatever sits on top along with it
      const dx = it.pos[0] - before[0], dz = it.pos[1] - before[1];
      if (dx || dz) this.carry(it, dx, dz);
      if (dx || dz || it.lift > 0 || dragging) active = true;
    }
    this.collide();
    return active;
  }

  carry(it, dx, dz, depth = 0) {
    if (depth > 4) return;
    for (const c of this.children(it)) {
      if (this.drag && this.drag.item === c) continue;
      c.pos[0] += dx; c.pos[1] += dz;
      this.carry(c, dx, dz, depth + 1);
    }
  }

  supportFor(it) {
    const cx = it.pos[0], cz = it.pos[1] + it.dims.d / 2;
    let best = null;
    for (const o of this.items) {
      if (o === it || !this.solid(o)) continue;
      const f = this.footprint(o);
      if (cx < f.x0 || cx > f.x1 || cz < f.z0 || cz > f.z1) continue;
      const top = o.y + o.dims.h;
      if (top <= it.y + 0.06 && (!best || top > best.y + best.dims.h)) best = o;
    }
    return best;
  }

  overlapsVert(a, b) { return a.y < b.y + b.dims.h - 0.02 && b.y < a.y + a.dims.h - 0.02; }

  collide() {
    const list = this.items.filter((i) => this.solid(i));
    const dragged = this.drag && this.drag.item;
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (!this.overlapsVert(a, b)) continue;
        const fa = this.footprint(a), fb = this.footprint(b);
        const ox = Math.min(fa.x1, fb.x1) - Math.max(fa.x0, fb.x0);
        const oz = Math.min(fa.z1, fb.z1) - Math.max(fa.z0, fb.z0);
        if (ox <= 0 || oz <= 0) continue;
        // only resolve collisions that involve something moving; untouched items from the photo may legitimately overlap
        const aMov = this.isMoved(a), bMov = this.isMoved(b);
        if (!aMov && !bMov) continue;
        let wa = a === dragged ? 0 : 1, wb = b === dragged ? 0 : 1;
        // heavy things (unmoved photo furniture) resist being pushed
        if (!aMov) wa *= 0.15; if (!bMov) wb *= 0.15;
        if (wa + wb === 0) { wa = wb = 1; }
        const s = wa + wb;
        if (ox < oz) {
          const dir = (fa.x0 + fa.x1) / 2 < (fb.x0 + fb.x1) / 2 ? -1 : 1;
          this.shift(a, dir * ox * (wa / s), 0); this.shift(b, -dir * ox * (wb / s), 0);
        } else {
          const dir = (fa.z0 + fa.z1) / 2 < (fb.z0 + fb.z1) / 2 ? -1 : 1;
          this.shift(a, 0, dir * oz * (wa / s)); this.shift(b, 0, -dir * oz * (wb / s));
        }
      }
    }
  }
  shift(it, dx, dz) {
    if (!dx && !dz) return;
    it.pos[0] += dx; it.pos[1] += dz;
    it.moved = true;
    this.carry(it, dx, dz);
  }
  isMoved(it) {
    if (it.kind === 'box') return true;
    if (!it.home) return false;
    return it.moved || Math.hypot(it.pos[0] - it.home[0], it.pos[1] - it.home[2]) > 0.01 || Math.abs(it.y - it.home[1]) > 0.01;
  }

  // --------------------------------------------------------------- interaction
  /** pt: world [x, z] under the finger at the item's height (floor items) or photo pixel [u, v] (wall items). */
  startDrag(it, pt) {
    this.pushHistory();
    this.selected = it;
    if (it.mode === 'wall') { this.drag = { item: it, wall: true, start: pt, off0: [...it.off2d] }; return; }
    const grab = pt ? [pt[0] - it.pos[0], pt[1] - it.pos[1]] : [0, 0];
    // lifting an item off its support makes it free
    it.restParent = null;
    this.drag = { item: it, grab, target: [...it.pos] };
  }
  moveDrag(pt) {
    const d = this.drag; if (!d || !pt) return;
    if (d.wall) { d.item.off2d = [d.off0[0] + pt[0] - d.start[0], d.off0[1] + pt[1] - d.start[1]]; d.item.moved = true; return; }
    if (Math.hypot(pt[0], pt[1]) > 60) return;
    d.target = [pt[0] - d.grab[0], pt[1] - d.grab[1]];
    d.item.moved = true;
  }
  endDrag() { if (this.drag) this.drag.item.vel = [0, 0]; this.drag = null; }

  /** Turn an item in 90° steps about its centre, then make room for it. */
  rotate(it, deg = 90) {
    this.pushHistory();
    it.rot = (((it.rot || 0) + deg) % 360 + 360) % 360;
    it.moved = true;
    const f = this.footprint(it), b = this.bounds;
    if (f.x0 < b.x0) it.pos[0] += b.x0 - f.x0; if (f.x1 > b.x1) it.pos[0] -= f.x1 - b.x1;
    if (f.z0 < b.z0) it.pos[1] += b.z0 - f.z0; if (f.z1 > b.z1) it.pos[1] -= f.z1 - b.z1;
    const ex = this.wallExcess(this.footprint(it)); if (ex) { it.pos[0] += ex[0]; it.pos[1] += ex[1]; }
  }

  pushHistory() {
    this.history.push(this.items.map((i) => ({ i, pos: i.pos && [...i.pos], y: i.y, hidden: i.hidden, flipped: i.flipped, rot: i.rot || 0, off2d: i.off2d && [...i.off2d], restParent: i.restParent })));
    if (this.history.length > 40) this.history.shift();
  }
  undo() {
    const h = this.history.pop(); if (!h) return false;
    for (const s of h) Object.assign(s.i, { pos: s.pos, y: s.y, hidden: s.hidden, flipped: s.flipped, rot: s.rot, off2d: s.off2d, restParent: s.restParent, vel: [0, 0], vy: 0 });
    return true;
  }

  /** Free distances from an item to its neighbours / the room's edge: [{a:[x,y,z], b:[x,y,z], d}] */
  gaps(it) {
    const f = this.footprint(it), b = this.bounds, sh = this.shell;
    const zc = (f.z0 + f.z1) / 2, xc = (f.x0 + f.x1) / 2;
    // distance to the wall along one axis from a point on the footprint's edge
    const toWall = (x, z, dx, dz, max) => {
      if (!sh) return max;
      let lo = 0, hi = Math.max(0, max);
      if (sh.inside(x + dx * hi, z + dz * hi) >= 0) return hi;
      for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (sh.inside(x + dx * m, z + dz * m) >= 0) lo = m; else hi = m; }
      return lo;
    };
    let left = toWall(f.x0, zc, -1, 0, 12), right = toWall(f.x1, zc, 1, 0, 12), back = toWall(xc, f.z1, 0, 1, 12);
    void b;
    for (const o of this.items) {
      if (o === it || !this.solid(o) || !this.overlapsVert(it, o)) continue;
      const g = this.footprint(o);
      const zOverlap = Math.min(f.z1, g.z1) > Math.max(f.z0, g.z0);
      const xOverlap = Math.min(f.x1, g.x1) > Math.max(f.x0, g.x0);
      if (zOverlap && g.x1 <= f.x0 + 1e-3) left = Math.min(left, f.x0 - g.x1);
      if (zOverlap && g.x0 >= f.x1 - 1e-3) right = Math.min(right, g.x0 - f.x1);
      if (xOverlap && g.z0 >= f.z1 - 1e-3) back = Math.min(back, g.z0 - f.z1);
    }
    const y = 0.01, out = [];
    if (left > 0.005 && left < 11.9) out.push({ a: [f.x0 - left, y, zc], b: [f.x0, y, zc], d: left });
    if (right > 0.005 && right < 11.9) out.push({ a: [f.x1, y, zc], b: [f.x1 + right, y, zc], d: right });
    if (back > 0.005 && back < 11.9) out.push({ a: [xc, y, f.z1], b: [xc, y, f.z1 + back], d: back });
    return out;
  }

  exportState() {
    return this.items.map((i) => ({ id: i.id, pos: i.pos, y: i.y, hidden: i.hidden, flipped: i.flipped, rot: i.rot || 0, off2d: i.off2d, restParent: i.restParent, moved: i.moved }));
  }
}

export function fmtLen(m) { return m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(2)} m`; }

export { Camera };
