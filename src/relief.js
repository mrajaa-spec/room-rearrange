// Gives a cut-out item real depth: every pixel of its photo cut-out is pushed back
// along its camera ray onto the item's measured 3D volume (and, when the depth model
// ran, onto the shape that model saw). From the photo's viewpoint the item looks
// exactly as photographed; from anywhere else it has thickness, a top and sides.
import { rayDir } from './shell.js';

function boxEntry(o, d, b) {
  let t0 = 0, t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-9) { if (o[a] < b.lo[a] || o[a] > b.hi[a]) return null; continue; }
    let x = (b.lo[a] - o[a]) / d[a], y = (b.hi[a] - o[a]) / d[a];
    if (x > y) { const s = x; x = y; y = s; }
    if (x > t0) t0 = x; if (y < t1) t1 = y;
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/** Ray parameter of the point on the ray that passes closest to the box (for rays that just miss it). */
function nearestT(o, d, b) {
  const c = [[b.lo[0], b.hi[0]], [b.lo[1], b.hi[1]], [b.lo[2], b.hi[2]]];
  const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  let best = Infinity, bt = NaN;
  for (let a = 0; a < 3; a++) for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
    // box edge along axis a
    const p = [0, 0, 0], e = [0, 0, 0], a1 = (a + 1) % 3, a2 = (a + 2) % 3;
    p[a] = c[a][0]; p[a1] = c[a1][i]; p[a2] = c[a2][j]; e[a] = c[a][1] - c[a][0];
    const r = [o[0] - p[0], o[1] - p[1], o[2] - p[2]];
    const ee = e[a] * e[a], de = d[a] * e[a], dr = d[0] * r[0] + d[1] * r[1] + d[2] * r[2], er = e[a] * r[a];
    const den = dd * ee - de * de;
    let sEdge = den > 1e-12 ? Math.min(1, Math.max(0, (dd * er - de * dr) / den)) : 0;
    const t = (de * sEdge - dr) / dd;
    if (!(t > 0)) continue;
    const q = [o[0] + d[0] * t - p[0], o[1] + d[1] * t - p[1], o[2] + d[2] * t - p[2]]; q[a] -= e[a] * sEdge;
    const dist = q[0] * q[0] + q[1] * q[1] + q[2] * q[2];
    if (dist < best) { best = dist; bt = t; }
  }
  return bt;
}

/** Fill NaN cells from their neighbours until none are left, then soften the filled cells. */
export function fillGrid(t, nx, ny) {
  const missing = new Uint8Array(nx * ny);
  let left = 0;
  for (let i = 0; i < t.length; i++) if (!(t[i] === t[i])) { missing[i] = 1; left++; }
  if (left === t.length) return false;
  while (left > 0) {
    const next = t.slice();
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      if (t[i] === t[i]) continue;
      let s = 0, n = 0;
      if (x > 0 && t[i - 1] === t[i - 1]) { s += t[i - 1]; n++; }
      if (x < nx - 1 && t[i + 1] === t[i + 1]) { s += t[i + 1]; n++; }
      if (y > 0 && t[i - nx] === t[i - nx]) { s += t[i - nx]; n++; }
      if (y < ny - 1 && t[i + nx] === t[i + nx]) { s += t[i + nx]; n++; }
      if (n) { next[i] = s / n; left--; }
    }
    t.set(next);
  }
  for (let pass = 0; pass < 2; pass++) {
    const src = t.slice();
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      if (!missing[i]) continue;
      let s = src[i], n = 1;
      if (x > 0) { s += src[i - 1]; n++; } if (x < nx - 1) { s += src[i + 1]; n++; }
      if (y > 0) { s += src[i - nx]; n++; } if (y < ny - 1) { s += src[i + nx]; n++; }
      t[i] = s / n;
    }
  }
  return true;
}

const med = (a) => { const s = Float64Array.from(a).sort(); return s.length ? s[s.length >> 1] : NaN; };

/** The item's measured volume at its photographed position. */
export function homeBox(it) {
  const [x, y, z] = it.home, { w, d, h } = it.dims;
  return { lo: [x - w / 2, y, z], hi: [x + w / 2, y + Math.max(h, 0.02), z + d], centre: [x, y, z + d / 2] };
}

/**
 * @param disp optional {w, h, data} relative disparity map covering the whole photo
 * @returns {nx, ny, px: Float32Array [u,v]*, pos: Float32Array world [x,y,z]*, t: depth along the optical axis, index: number[]}
 */
export function buildRelief(cam, shell, it, disp, off = [0, 0]) {
  const sb = it.spriteBox, m = it.mask;
  const cells = Math.max(8, Math.min(56, Math.round(Math.max(sb.w, sb.h) / 6)));
  const nx = Math.max(3, Math.round((cells * sb.w) / Math.max(sb.w, sb.h)) + 1), ny = Math.max(3, Math.round((cells * sb.h) / Math.max(sb.w, sb.h)) + 1);
  const px = new Float32Array(nx * ny * 2), t = new Float32Array(nx * ny).fill(NaN), dirs = new Float32Array(nx * ny * 3);
  const inMask = new Uint8Array(nx * ny), nearFill = new Uint8Array(nx * ny), near = new Float32Array(nx * ny);
  const o = [0, cam.h, 0];
  const wall = it.mode !== 'floor' || !it.home;
  const box = wall ? null : homeBox(it);
  const flat = !wall && it.dims.h < 0.04;
  let tLo = Infinity, tHi = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, u = sb.x + (sb.w * i) / (nx - 1), v = sb.y + (sb.h * j) / (ny - 1);
    px[k * 2] = u; px[k * 2 + 1] = v;
    const mx = Math.round(u - m.x), my = Math.round(v - m.y);
    inMask[k] = mx >= 0 && my >= 0 && mx < m.w && my < m.h && m.data[my * m.w + mx] ? 1 : 0;
    if (!inMask[k] && it.fillMask) { const fx = Math.round(u - sb.x), fy = Math.round(v - sb.y); if (fx >= 0 && fy >= 0 && fx < sb.w && fy < sb.h && it.fillMask[fy * sb.w + fx]) nearFill[k] = 1; }
    // wall items slide across the wall: they sit on whatever surface is behind their shifted position
    const d = rayDir(cam, u + off[0], v + off[1]);
    dirs.set(d, k * 3);
    if (wall) { t[k] = shell.hit(d).t * 0.985; continue; }
    if (flat) { near[k] = d[1] < -1e-6 ? (cam.h - box.hi[1]) / -d[1] : NaN; if (inMask[k] || nearFill[k]) t[k] = near[k]; if (near[k] < tLo) tLo = near[k]; if (near[k] > tHi) tHi = near[k]; continue; }
    const e = boxEntry(o, d, box);
    if (e) { if (e[0] < tLo) tLo = e[0]; if (e[1] > tHi) tHi = e[1]; }
    near[k] = e ? e[0] : nearestT(o, d, box);
    // only the item's own pixels get a depth of their own; everything around its outline continues
    // the depth at the outline, which keeps the cut edge smooth from any angle
    if (inMask[k]) t[k] = near[k];
  }
  if (!wall) {
    for (let k = 0; k < t.length; k++) if (nearFill[k]) t[k] = near[k];
    if (!fillGrid(t, nx, ny)) {
      // volume not on the rays at all (bad size estimate): stand it up as a flat card at its floor position
      const r = Math.hypot(box.centre[0], box.centre[2]);
      for (let k = 0; k < t.length; k++) t[k] = r / Math.max(1e-6, Math.hypot(dirs[k * 3], dirs[k * 3 + 2]));
      tLo = Math.min(...t); tHi = Math.max(...t);
    }
    // measured depth refines the shape inside the volume
    const ks = cam.dispScale;
    if (disp && ks > 0 && disp.data && tHi > tLo) {
      const td = new Float32Array(nx * ny).fill(NaN), diffs = [];
      for (let k = 0; k < t.length; k++) {
        if (!inMask[k]) continue;
        const dx = Math.min(disp.w - 1, Math.max(0, Math.round((px[k * 2] / cam.width) * disp.w))), dy = Math.min(disp.h - 1, Math.max(0, Math.round((px[k * 2 + 1] / cam.height) * disp.h)));
        const dv = disp.data[dy * disp.w + dx];
        if (dv > 0) { td[k] = 1 / (ks * dv); diffs.push(td[k] - t[k]); }
      }
      if (diffs.length > 12) {
        const shift = med(diffs), lo = tLo - 0.12, hi = tHi + 0.12;
        // 3x3 median inside the silhouette removes the spikes depth maps have at object edges
        const sm = td.slice();
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const k = j * nx + i; if (!(td[k] === td[k])) continue;
          const nb = [];
          for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const x = i + a, y = j + b; if (x >= 0 && y >= 0 && x < nx && y < ny && td[y * nx + x] === td[y * nx + x]) nb.push(td[y * nx + x]); }
          sm[k] = med(nb);
        }
        for (let k = 0; k < t.length; k++) sm[k] = sm[k] === sm[k] ? Math.min(hi, Math.max(lo, sm[k] - shift)) : NaN;
        if (fillGrid(sm, nx, ny)) t.set(sm);
      }
    }
    // never poke through the wall behind
    for (let k = 0; k < t.length; k++) { const lim = shell.hit([dirs[k * 3], dirs[k * 3 + 1], dirs[k * 3 + 2]]).t * 0.985; if (t[k] > lim) t[k] = lim; }
  }
  const pos = new Float32Array(nx * ny * 3);
  for (let k = 0; k < t.length; k++) { pos[k * 3] = dirs[k * 3] * t[k]; pos[k * 3 + 1] = cam.h + dirs[k * 3 + 1] * t[k]; pos[k * 3 + 2] = dirs[k * 3 + 2] * t[k]; }
  const index = [];
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
    // skip cells nowhere near the silhouette
    let near = false;
    for (let y = Math.max(0, j - 1); y <= Math.min(ny - 1, j + 2) && !near; y++) for (let x = Math.max(0, i - 1); x <= Math.min(nx - 1, i + 2); x++) if (inMask[y * nx + x] || nearFill[y * nx + x]) { near = true; break; }
    if (near) index.push(a, c, b, b, c, d);
  }
  return { nx, ny, px, pos, t, index };
}
