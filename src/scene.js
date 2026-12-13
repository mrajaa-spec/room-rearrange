// Room model: turns segmentation masks into physical items on a measured floor,
// runs the drag/collision/gravity simulation, and renders the composited view.
import { Camera } from './geometry.js';
import { depthPrior, PRIORS } from './labels.js';
import { dilate, inpaint } from './inpaint.js';

const WALL_LABELS = new Set(['television', 'monitor', 'painting', 'mirror', 'speaker']);
const G = 9.81;
const uid = () => Math.random().toString(36).slice(2, 10);

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** Cut an item out of the photo. m = cropped mask {x,y,w,h,data,area}. */
export function makePhotoItem(src, w, h, m, label, extra = {}) {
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
    if (!dil[gi]) continue;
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
    flipped: false, hidden: false,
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

/** Background = the photo with every cut-out item removed and filled in (fast local fill). */
export function makeBackground(imageCanvas, items) {
  const w = imageCanvas.width, h = imageCanvas.height;
  const src = imageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  inpaint(src, holeMask(w, h, items));
  const bg = makeCanvas(w, h);
  bg.getContext('2d').putImageData(src, 0, 0);
  return bg;
}

export function buildRoom({ id, name, imageCanvas, analysis, camera }) {
  const w = imageCanvas.width, h = imageCanvas.height;
  const src = imageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  const items = analysis.items.map((it) => makePhotoItem(src, w, h, it.mask, it.label, { source: it.source, score: it.score, dispPts: it.dispPts || null }));
  const background = makeBackground(imageCanvas, items);
  const room = new Room({ id, name, w, h, image: imageCanvas, background, floor: analysis.floor, camera, items });
  room.layoutFromCamera();
  return room;
}

export class Room {
  constructor({ id, name, w, h, image, background, floor, camera, items }) {
    Object.assign(this, { id, name, w, h, image, background, floor, camera, items });
    this.drag = null;
    this.selected = null;
    this.showGrid = false;
    this.showDims = true;
    this.measure = null; // {a:[x,z], b:[x,z]}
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
        if (p === it || p.mode !== 'floor' || p.label === 'rug') continue;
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
    // Things whose "floor contact" is beyond the far end of the floor are on the wall.
    this.computeBounds();
    for (const it of photo) {
      if (it.mode !== 'floor' || it.parentId) continue;
      if (WALL_LABELS.has(it.label) && it.home[2] > this.bounds.z1 + 0.3) it.mode = 'wall';
    }
    for (const it of this.items) this.resetItem(it);
    this.computeBounds();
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

  setCamera(cam) { this.camera = cam; this.layoutFromCamera(); }

  resetItem(it) {
    if (it.kind === 'box') return;
    it.pos = it.home ? [it.home[0], it.home[2]] : [0, 0];
    it.y = it.home ? it.home[1] : 0;
    it.vel = [0, 0]; it.vy = 0; it.lift = 0; it.off2d = [0, 0];
    it.restParent = it.parentId;
  }
  resetAll() { this.pushHistory(); for (const it of this.items) { if (it.kind === 'photo') { this.resetItem(it); it.hidden = false; it.flipped = false; } } }

  addBox({ name, w, d, h, color }) {
    const b = this.bounds;
    const it = {
      id: uid(), label: name, kind: 'box', mode: 'floor', color,
      dims: { w: w / 100, d: d / 100, h: h / 100 }, y: 0, vy: 0, vel: [0, 0], lift: 0,
      pos: [ (b.x0 + b.x1) / 2, Math.min(b.z1 - d / 100, Math.max(b.z0, (b.z0 + b.z1) / 2 - d / 200)) ],
      flipped: false, hidden: false,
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
    this.background = makeBackground(this.image, this.items);
    this.layoutFromCamera();
    for (const s of saved) { const i = this.items.find((x) => x.id === s.id); if (i) Object.assign(i, s); }
    this.selected = it;
    return it;
  }

  /** Nudge an item to the nearest free floor spot (spiral search). */
  separate(it, tries = 60) {
    const b = this.bounds, start = [...it.pos];
    const free = () => {
      const f = this.footprint(it);
      if (f.x0 < b.x0 || f.x1 > b.x1 || f.z0 < b.z0 || f.z1 > b.z1) return false;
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
  footprint(it) { return { x0: it.pos[0] - it.dims.w / 2, x1: it.pos[0] + it.dims.w / 2, z0: it.pos[1], z1: it.pos[1] + it.dims.d }; }
  isFlat(it) { return it.dims.h < 0.04 || it.label === 'rug'; }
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
      // keep inside the room
      const hw = it.dims.w / 2;
      if (it.pos[0] - hw < b.x0) { it.pos[0] = b.x0 + hw; it.vel[0] = Math.abs(it.vel[0]) * 0.3; }
      if (it.pos[0] + hw > b.x1) { it.pos[0] = b.x1 - hw; it.vel[0] = -Math.abs(it.vel[0]) * 0.3; }
      if (it.pos[1] < b.z0) { it.pos[1] = b.z0; it.vel[1] = Math.abs(it.vel[1]) * 0.3; }
      if (it.pos[1] + it.dims.d > b.z1) { it.pos[1] = b.z1 - it.dims.d; it.vel[1] = -Math.abs(it.vel[1]) * 0.3; }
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
  hitTest(u, v) {
    const order = this.drawOrder().slice().reverse();
    for (const it of order) {
      if (it.hidden) continue;
      const r = this.screenRect(it);
      if (!r || u < r.x || v < r.y || u > r.x + r.w || v > r.y + r.h) continue;
      if (it.kind === 'box') return it;
      // alpha test on the sprite
      let sx = ((u - r.x) / r.w) * it.sprite.width;
      if (it.flipped) sx = it.sprite.width - sx;
      const sy = ((v - r.y) / r.h) * it.sprite.height;
      if (!it._alpha) it._alpha = it.sprite.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, it.sprite.width, it.sprite.height).data;
      // generous hit area for small items: check a small neighbourhood
      const rad = 6;
      for (let dy = -rad; dy <= rad; dy += 3) for (let dx = -rad; dx <= rad; dx += 3) {
        const xx = Math.round(sx + dx), yy = Math.round(sy + dy);
        if (xx < 0 || yy < 0 || xx >= it.sprite.width || yy >= it.sprite.height) continue;
        if (it._alpha[(yy * it.sprite.width + xx) * 4 + 3] > 100) return it;
      }
    }
    return null;
  }

  startDrag(it, u, v) {
    this.pushHistory();
    this.selected = it;
    if (it.mode === 'wall') { this.drag = { item: it, wall: true, start: [u, v], off0: [...it.off2d] }; return; }
    const p = this.camera.unproject(u, v, it.y);
    const grab = p ? [p[0] - it.pos[0], p[2] - it.pos[1]] : [0, 0];
    // lifting an item off its support makes it free
    it.restParent = null;
    this.drag = { item: it, grab, target: [...it.pos] };
  }
  moveDrag(u, v) {
    const d = this.drag; if (!d) return;
    if (d.wall) { d.item.off2d = [d.off0[0] + u - d.start[0], d.off0[1] + v - d.start[1]]; return; }
    const p = this.camera.unproject(u, v, d.item.y);
    if (!p || p[2] > 60) return;
    d.target = [p[0] - d.grab[0], p[2] - d.grab[1]];
    d.item.moved = true;
  }
  endDrag() { this.drag = null; }

  pushHistory() {
    this.history.push(this.items.map((i) => ({ i, pos: i.pos && [...i.pos], y: i.y, hidden: i.hidden, flipped: i.flipped, off2d: i.off2d && [...i.off2d], restParent: i.restParent })));
    if (this.history.length > 40) this.history.shift();
  }
  undo() {
    const h = this.history.pop(); if (!h) return false;
    for (const s of h) Object.assign(s.i, { pos: s.pos, y: s.y, hidden: s.hidden, flipped: s.flipped, off2d: s.off2d, restParent: s.restParent, vel: [0, 0], vy: 0 });
    return true;
  }

  // --------------------------------------------------------------- rendering
  screenRect(it) {
    if (it.kind === 'box') return this.boxScreenRect(it);
    const sb = it.spriteBox;
    if (it.mode === 'wall' || !it.home) return { x: sb.x + it.off2d[0], y: sb.y + it.off2d[1], w: sb.w, h: sb.h, s: 1 };
    const cam = this.camera;
    const [u0, v0, z0] = cam.project(it.home);
    const [u1, v1, z1] = cam.project([it.pos[0], it.y + it.lift, it.pos[1]]);
    if (!(z1 > 0.05)) return null;
    const s = z0 / z1;
    return { x: u1 + (sb.x - u0) * s, y: v1 + (sb.y - v0) * s, w: sb.w * s, h: sb.h * s, s, anchor: [u1, v1] };
  }

  boxCorners(it, lift = it.lift) {
    const f = this.footprint(it), y0 = it.y + lift, y1 = y0 + it.dims.h;
    const P = [];
    for (const y of [y0, y1]) for (const [x, z] of [[f.x0, f.z0], [f.x1, f.z0], [f.x1, f.z1], [f.x0, f.z1]]) P.push(this.camera.project([x, y, z]));
    return P;
  }
  boxScreenRect(it) {
    const P = this.boxCorners(it);
    if (P.some((p) => p[2] <= 0.05)) return null;
    const xs = P.map((p) => p[0]), ys = P.map((p) => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, s: 1 };
  }

  depthKey(it) {
    if (it.mode === 'wall') return 1e6;
    // distance of the footprint's nearest edge; things in front are drawn later
    return this.camera.toCam([it.pos[0], 0, it.pos[1] + it.dims.d * 0.5])[2];
  }
  drawOrder() {
    const flat = (i) => this.isFlat(i) && i.mode === 'floor';
    const list = this.items.filter((i) => !i.hidden);
    const key = (it) => {
      let k = this.depthKey(it), p = it, n = 0;
      // children render right after (in front of) what they rest on
      while (p.restParent && n++ < 5) { const par = this.items.find((x) => x.id === p.restParent); if (!par) break; k = this.depthKey(par) - 0.001 * n; p = par; }
      return k;
    };
    return list.sort((a, b) => (flat(b) - flat(a)) || (key(b) - key(a)));
  }

  render(ctx, { shadowsOnly = false } = {}) {
    const { w, h } = this;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.background, 0, 0);
    if (this.showGrid) this.drawGrid(ctx);
    const order = this.drawOrder();
    for (const it of order) if (it.mode === 'floor' && (this.isMoved(it) || it.kind === 'box')) this.drawShadow(ctx, it);
    for (const it of order) {
      if (it.kind === 'box') this.drawBox(ctx, it);
      else this.drawSprite(ctx, it);
    }
    if (this.selected && !this.selected.hidden) this.drawSelection(ctx, this.selected);
    if (this.drag && this.drag.item.mode === 'floor') this.drawGaps(ctx, this.drag.item);
    if (this.measure) this.drawMeasure(ctx);
  }

  drawSprite(ctx, it) {
    const r = this.screenRect(it); if (!r) return;
    ctx.save();
    if (it.lift > 0.002) { ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 18 * r.s; ctx.shadowOffsetY = 10 * r.s; }
    if (it.flipped) { ctx.translate(r.x + r.w, r.y); ctx.scale(-1, 1); ctx.drawImage(it.sprite, 0, 0, r.w, r.h); }
    else ctx.drawImage(it.sprite, r.x, r.y, r.w, r.h);
    ctx.restore();
  }

  drawShadow(ctx, it) {
    const cam = this.camera;
    const f = this.footprint(it);
    const cx = (f.x0 + f.x1) / 2, cz = (f.z0 + f.z1) / 2;
    const c = cam.project([cx, it.y, cz]);
    const l = cam.project([f.x0, it.y, cz]), r = cam.project([f.x1, it.y, cz]);
    const n = cam.project([cx, it.y, f.z0]), fa = cam.project([cx, it.y, f.z1]);
    if (c[2] <= 0) return;
    const rx = Math.max(4, Math.abs(r[0] - l[0]) / 2 * 1.05), ry = Math.max(3, Math.abs(n[1] - fa[1]) / 2 * 1.05);
    ctx.save();
    ctx.translate(c[0], c[1]); ctx.scale(1, ry / rx);
    const g = ctx.createRadialGradient(0, 0, rx * 0.2, 0, 0, rx);
    const a = 0.32 - Math.min(0.2, it.lift * 3);
    g.addColorStop(0, `rgba(0,0,0,${a})`); g.addColorStop(0.7, `rgba(0,0,0,${a * 0.5})`); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  drawBox(ctx, it) {
    const P = this.boxCorners(it);
    if (P.some((p) => p[2] <= 0.05)) return;
    // faces: bottom 0-3, top 4-7
    const faces = [
      { idx: [4, 5, 6, 7], shade: 1.15 }, // top
      { idx: [0, 1, 5, 4], shade: 0.95 }, // front (z0)
      { idx: [1, 2, 6, 5], shade: 0.8 }, // right
      { idx: [3, 0, 4, 7], shade: 0.8 }, // left
      { idx: [2, 3, 7, 6], shade: 0.7 }, // back
    ];
    const base = hexToRgb(it.color || '#8899aa');
    const visible = faces.filter((fc) => {
      const [a, b, c] = fc.idx.map((i) => P[i]);
      return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0;
    });
    ctx.save();
    ctx.lineJoin = 'round';
    for (const fc of visible) {
      ctx.beginPath();
      fc.idx.forEach((i, k) => (k ? ctx.lineTo(P[i][0], P[i][1]) : ctx.moveTo(P[i][0], P[i][1])));
      ctx.closePath();
      const [r, g, b] = base.map((v) => Math.min(255, v * fc.shade));
      ctx.fillStyle = `rgba(${r | 0},${g | 0},${b | 0},0.9)`;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = 1.5; ctx.stroke();
    }
    ctx.restore();
  }

  drawSelection(ctx, it) {
    const r = this.screenRect(it); if (!r) return;
    ctx.save();
    if (it.mode === 'floor') {
      // footprint outline on the floor
      const f = this.footprint(it), cam = this.camera, y = it.y;
      const pts = [[f.x0, f.z0], [f.x1, f.z0], [f.x1, f.z1], [f.x0, f.z1]].map(([x, z]) => cam.project([x, y, z]));
      if (pts.every((p) => p[2] > 0)) {
        ctx.beginPath(); pts.forEach((p, k) => (k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath();
        ctx.fillStyle = 'rgba(56,189,248,0.18)'; ctx.fill();
        ctx.setLineDash([8, 6]); ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2.5; ctx.stroke();
      }
    } else {
      ctx.setLineDash([8, 6]); ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2.5; ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
    ctx.restore();
    if (this.showDims && it.mode === 'floor') {
      const d = it.dims;
      const txt = `${Math.round(d.w * 100)} × ${Math.round(d.d * 100)} × ${Math.round(d.h * 100)} cm`;
      pill(ctx, txt, r.x + r.w / 2, Math.max(18, r.y - 14), this.w);
    }
  }

  /** Distances from a dragged item to its nearest neighbours/room edges along x and z. */
  drawGaps(ctx, it) {
    const f = this.footprint(it), cam = this.camera, b = this.bounds;
    let left = { d: f.x0 - b.x0, x: b.x0 }, right = { d: b.x1 - f.x1, x: b.x1 }, back = { d: b.z1 - f.z1, z: b.z1 };
    for (const o of this.items) {
      if (o === it || !this.solid(o) || !this.overlapsVert(it, o)) continue;
      const g = this.footprint(o);
      const zOverlap = Math.min(f.z1, g.z1) > Math.max(f.z0, g.z0);
      const xOverlap = Math.min(f.x1, g.x1) > Math.max(f.x0, g.x0);
      if (zOverlap && g.x1 <= f.x0 + 1e-3 && f.x0 - g.x1 < left.d) left = { d: f.x0 - g.x1, x: g.x1 };
      if (zOverlap && g.x0 >= f.x1 - 1e-3 && g.x0 - f.x1 < right.d) right = { d: g.x0 - f.x1, x: g.x0 };
      if (xOverlap && g.z0 >= f.z1 - 1e-3 && g.z0 - f.z1 < back.d) back = { d: g.z0 - f.z1, z: g.z0 };
    }
    const zc = (f.z0 + f.z1) / 2, y = 0;
    const seg = (a, bb, d) => {
      const p = cam.project(a), q = cam.project(bb);
      if (p[2] <= 0 || q[2] <= 0 || d < 0.005) return;
      ctx.save(); ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 2; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke(); ctx.restore();
      pill(ctx, fmtLen(d), (p[0] + q[0]) / 2, (p[1] + q[1]) / 2, this.w, '#fbbf24', '#111');
    };
    seg([left.x, y, zc], [f.x0, y, zc], left.d);
    seg([f.x1, y, zc], [right.x, y, zc], right.d);
    seg([it.pos[0], y, f.z1], [it.pos[0], y, back.z], back.d);
  }

  drawGrid(ctx) {
    const cam = this.camera, b = this.bounds;
    ctx.save(); ctx.strokeStyle = 'rgba(56,189,248,0.55)'; ctx.lineWidth = 1;
    const line = (a, c) => {
      // clip to near plane by sampling
      const N = 40; ctx.beginPath(); let started = false;
      for (let i = 0; i <= N; i++) {
        const t = i / N, p = cam.project([a[0] + (c[0] - a[0]) * t, 0, a[2] + (c[2] - a[2]) * t]);
        if (p[2] <= 0.05) { started = false; continue; }
        if (!started) { ctx.moveTo(p[0], p[1]); started = true; } else ctx.lineTo(p[0], p[1]);
      }
      ctx.stroke();
    };
    for (let x = Math.ceil(b.x0 * 2) / 2; x <= b.x1; x += 0.5) line([x, 0, b.z0], [x, 0, b.z1]);
    for (let z = Math.ceil(b.z0 * 2) / 2; z <= b.z1; z += 0.5) line([b.x0, 0, z], [b.x1, 0, z]);
    // horizon
    const hz = cam.horizon();
    if (hz.length === 2) { ctx.setLineDash([10, 8]); ctx.strokeStyle = 'rgba(251,191,36,0.9)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(...hz[0]); ctx.lineTo(...hz[1]); ctx.stroke(); }
    ctx.restore();
  }

  drawMeasure(ctx) {
    const m = this.measure, cam = this.camera;
    const pts = [m.a, m.b].filter(Boolean).map((p) => cam.project([p[0], 0, p[1]]));
    ctx.save(); ctx.fillStyle = '#f472b6'; ctx.strokeStyle = '#f472b6'; ctx.lineWidth = 3;
    for (const p of pts) { ctx.beginPath(); ctx.arc(p[0], p[1], 7, 0, Math.PI * 2); ctx.fill(); }
    if (pts.length === 2) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.lineTo(pts[1][0], pts[1][1]); ctx.stroke();
      pill(ctx, fmtLen(Math.hypot(m.a[0] - m.b[0], m.a[1] - m.b[1])), (pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2 - 16, this.w, '#f472b6', '#111');
    }
    ctx.restore();
  }

  exportState() {
    return this.items.map((i) => ({ id: i.id, pos: i.pos, y: i.y, hidden: i.hidden, flipped: i.flipped, off2d: i.off2d, restParent: i.restParent, moved: i.moved }));
  }
}

export function fmtLen(m) { return m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(2)} m`; }

function pill(ctx, text, x, y, maxW, bg = 'rgba(15,23,42,0.85)', fg = '#fff') {
  ctx.save();
  const fs = Math.max(13, Math.round(maxW / 70));
  ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
  const tw = ctx.measureText(text).width, pw = tw + fs, ph = fs * 1.7;
  x = Math.min(maxW - pw / 2 - 2, Math.max(pw / 2 + 2, x));
  ctx.fillStyle = bg; roundRect(ctx, x - pw / 2, y - ph / 2, pw, ph, ph / 2); ctx.fill();
  ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y + 1);
  ctx.restore();
}
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
export { Camera };
