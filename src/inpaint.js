// Fills masked regions of an image (the spots where furniture used to be).
// Multi-scale push-pull diffusion for colour + re-injected texture sampled
// from the surrounding floor/wall so the fill doesn't look like a smear.

export function dilate(mask, w, h, r) {
  if (r <= 0) return mask.slice();
  // separable box dilation
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let run = -1e9;
    for (let x = 0; x < w; x++) { if (mask[y * w + x]) run = x; if (x - run <= r) tmp[y * w + x] = 1; }
    run = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (mask[y * w + x]) run = x; if (run - x <= r) tmp[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let run = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) run = y; if (y - run <= r) out[y * w + x] = 1; }
    run = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) run = y; if (run - y <= r) out[y * w + x] = 1; }
  }
  return out;
}

/** img: ImageData (modified in place). hole: Uint8Array (1 = fill). */
export function inpaint(img, hole) {
  const { width: w, height: h, data } = img;
  // --- push: build pyramid of premultiplied colour + weight
  const levels = [];
  let lw = w, lh = h;
  let col = new Float32Array(w * h * 3), wt = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!hole[i]) { wt[i] = 1; col[i * 3] = data[i * 4]; col[i * 3 + 1] = data[i * 4 + 1]; col[i * 3 + 2] = data[i * 4 + 2]; }
  }
  levels.push({ w: lw, h: lh, col, wt });
  while (lw > 1 || lh > 1) {
    const nw = Math.max(1, lw >> 1), nh = Math.max(1, lh >> 1);
    const ncol = new Float32Array(nw * nh * 3), nwt = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      let s0 = 0, s1 = 0, s2 = 0, sw = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const sx = Math.min(lw - 1, x * 2 + dx), sy = Math.min(lh - 1, y * 2 + dy);
        const j = sy * lw + sx, ww = wt[j];
        s0 += col[j * 3] * ww; s1 += col[j * 3 + 1] * ww; s2 += col[j * 3 + 2] * ww; sw += ww;
      }
      const k = y * nw + x;
      if (sw > 0) { ncol[k * 3] = s0 / sw; ncol[k * 3 + 1] = s1 / sw; ncol[k * 3 + 2] = s2 / sw; }
      nwt[k] = Math.min(1, sw);
    }
    lw = nw; lh = nh; col = ncol; wt = nwt;
    levels.push({ w: lw, h: lh, col, wt });
  }
  // --- pull: fill low-weight pixels from the coarser level (bilinear)
  for (let l = levels.length - 2; l >= 0; l--) {
    const L = levels[l], C = levels[l + 1];
    for (let y = 0; y < L.h; y++) for (let x = 0; x < L.w; x++) {
      const k = y * L.w + x;
      const a = L.wt[k];
      if (a >= 1) continue;
      const fx = Math.min(C.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5)), fy = Math.min(C.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(C.w - 1, x0 + 1), y1 = Math.min(C.h - 1, y0 + 1);
      const tx = fx - x0, ty = fy - y0;
      for (let c = 0; c < 3; c++) {
        const v = (C.col[(y0 * C.w + x0) * 3 + c] * (1 - tx) + C.col[(y0 * C.w + x1) * 3 + c] * tx) * (1 - ty) +
          (C.col[(y1 * C.w + x0) * 3 + c] * (1 - tx) + C.col[(y1 * C.w + x1) * 3 + c] * tx) * ty;
        L.col[k * 3 + c] = L.col[k * 3 + c] * a + v * (1 - a);
      }
      L.wt[k] = 1;
    }
  }
  const base = levels[0].col;
  // --- texture: for each hole pixel, borrow the high-frequency detail of a
  // nearby known pixel (searching horizontally first, which follows floorboards / skirting).
  const blur = boxBlur(data, w, h, 3);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  for (let y = 0; y < h; y++) {
    // find extents of hole runs on this row
    let x = 0;
    while (x < w) {
      if (!hole[y * w + x]) { x++; continue; }
      let x2 = x; while (x2 < w && hole[y * w + x2]) x2++;
      const runLen = x2 - x;
      // choose a source run of the same length to the left or right
      const leftOk = x - runLen >= 0 && !anyHole(hole, w, y, x - runLen, x);
      const rightOk = x2 + runLen <= w && !anyHole(hole, w, y, x2, x2 + runLen);
      const preferLeft = leftOk && (!rightOk || rnd() < 0.5);
      for (let xi = x; xi < x2; xi++) {
        const k = y * w + xi;
        let dr = 0, dg = 0, db = 0;
        // mirror the source so seams line up with the hole edge; if the preferred side is itself
        // unknown at that spot, try the other side so partly blocked rows still get real texture
        const sl = x - 1 - (xi - x), sr = x2 + (x2 - 1 - xi);
        const okL = sl >= 0 && !hole[y * w + sl], okR = sr < w && !hole[y * w + sr];
        const sxi = (preferLeft && okL) || !okR ? (okL ? sl : -1) : sr;
        if (sxi >= 0) {
          const s = y * w + sxi;
          dr = data[s * 4] - blur[s * 3]; dg = data[s * 4 + 1] - blur[s * 3 + 1]; db = data[s * 4 + 2] - blur[s * 3 + 2];
        }
        data[k * 4] = clamp(base[k * 3] + dr * 0.9);
        data[k * 4 + 1] = clamp(base[k * 3 + 1] + dg * 0.9);
        data[k * 4 + 2] = clamp(base[k * 3 + 2] + db * 0.9);
        data[k * 4 + 3] = 255;
      }
      x = x2;
    }
  }
  return img;
}

function anyHole(hole, w, y, a, b) { for (let x = a; x < b; x++) if (hole[y * w + x]) return true; return false; }
const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

function boxBlur(data, w, h, r) {
  const out = new Float32Array(w * h * 3), tmp = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let x = -r; x < w; x++) {
      const add = x + r, rem = x - r - 1;
      if (add < w) { s += data[(y * w + add) * 4 + c]; n++; }
      if (rem >= 0) { s -= data[(y * w + rem) * 4 + c]; n--; }
      if (x >= 0) tmp[(y * w + x) * 3 + c] = s / n;
    }
  }
  for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let y = -r; y < h; y++) {
      const add = y + r, rem = y - r - 1;
      if (add < h) { s += tmp[(add * w + x) * 3 + c]; n++; }
      if (rem >= 0) { s -= tmp[(rem * w + x) * 3 + c]; n--; }
      if (y >= 0) out[(y * w + x) * 3 + c] = s / n;
    }
  }
  return out;
}
