// The room's real geometry, recovered from one photo.
//
// Seen from above, the room is described around the camera's foot point as a
// radius-per-bearing curve r(θ): the distance to the base of the wall in every
// direction. The floor is the plane y = 0 inside that curve and the walls rise
// vertically from it. Every photo pixel then has an exact 3D position: its ray
// either lands on the floor or on the wall behind it. Because walls are fitted
// as straight lines where the floor meets them in the photo, they stay straight
// when the view moves.
//
// World frame (same as geometry.js): origin on the floor under the camera,
// X right, Y up, Z forward.

const DEG = Math.PI / 180;
const TH0 = -110 * DEG, TH1 = 110 * DEG, NB = 880;
const MAX_R = 14, MIN_R = 0.4;

/** World-space direction of the ray through pixel (u, v). Not normalised. */
export function rayDir(cam, u, v) {
  const d = [(u - cam.cx) / cam.f, (v - cam.cy) / cam.f, 1];
  const { X, U, F } = cam;
  return [d[0] * X[0] + d[1] * X[1] + d[2] * X[2], d[0] * U[0] + d[1] * U[1] + d[2] * U[2], d[0] * F[0] + d[1] * F[1] + d[2] * F[2]];
}

function median3(a) {
  const out = a.slice();
  for (let i = 1; i < a.length - 1; i++) { const x = a[i - 1], y = a[i], z = a[i + 1]; out[i] = Math.max(Math.min(x, y), Math.min(Math.max(x, y), z)); }
  return out;
}

/** Douglas-Peucker on [[u, v], ...]. */
function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    let worst = -1, wd = tol;
    for (let i = a + 1; i < b; i++) { const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len; if (d > wd) { wd = d; worst = i; } }
    if (worst > 0) { keep[worst] = 1; stack.push([a, worst], [worst, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Where the floor meets the wall in each image column: [[u, v], ...] for columns where that line is visible. */
export function floorEdge(floor, w, h, hole, horizonAt) {
  const pts = [];
  if (!floor) return pts;
  const step = Math.max(1, Math.round(w / 320));
  const minRun = Math.max(3, Math.round(h * 0.006));
  for (let u = 0; u < w; u += step) {
    // topmost floor pixel that starts a solid run (ignores specks)
    let vb = -1;
    for (let v = Math.max(0, Math.ceil(horizonAt(u)) + 2); v < h - minRun; v++) {
      if (!floor[v * w + u]) continue;
      let ok = true;
      for (let k = 1; k < minRun; k++) if (!floor[(v + k) * w + u]) { ok = false; break; }
      if (ok) { vb = v; break; }
    }
    if (vb < 0) continue;
    // if furniture sits right on that line, the real edge is hidden behind it
    let hidden = false;
    if (hole) for (let k = 1; k <= 4 && !hidden; k++) { const y = vb - k * 2; if (y >= 0 && hole[y * w + u]) hidden = true; }
    if (!hidden) pts.push([u, vb]);
  }
  return pts;
}

function lineHit(th, a, b) {
  // ray from origin at bearing th against the infinite line through a and b (XZ plane)
  const dx = Math.sin(th), dz = Math.cos(th);
  const ex = b[0] - a[0], ez = b[1] - a[1];
  const den = dx * ez - dz * ex;
  if (Math.abs(den) < 1e-9) return NaN;
  return (a[0] * ez - a[1] * ex) / den;
}

/**
 * @param cam    Camera (geometry.js)
 * @param floor  Uint8Array w*h floor mask, or null
 * @param hole   Uint8Array w*h of pixels covered by cut-out items, or null
 * @param bounds fallback room box {x0,x1,z0,z1} used when the floor edge can't be seen
 */
export function buildShell(cam, floor, w, h, hole, bounds) {
  const horizonAt = (u) => {
    // row where the ray through column u is horizontal
    let a = -h, b = 2 * h;
    const fy = (v) => rayDir(cam, u, v)[1];
    if (!(fy(a) > 0 && fy(b) < 0)) return fy(h / 2) < 0 ? -1e9 : 1e9;
    for (let i = 0; i < 30; i++) { const m = (a + b) / 2; if (fy(m) > 0) a = m; else b = m; }
    return (a + b) / 2;
  };
  const edge = floorEdge(floor, w, h, hole, horizonAt);
  let poly = [];
  if (edge.length >= 8) {
    // split into stretches where the wall base is actually visible
    const gap = Math.max(3, Math.round(w / 320)) * 3.5, runs = [[]];
    for (const p of edge) { const r = runs[runs.length - 1]; if (r.length && p[0] - r[r.length - 1][0] > gap) runs.push([p]); else r.push(p); }
    const world = (u, v) => {
      const p = cam.unproject(u, v, 0); if (!p) return null;
      const r = Math.hypot(p[0], p[2]), k = r > MAX_R ? MAX_R / r : 1;
      return { x: p[0] * k, z: p[2] * k, th: Math.atan2(p[0], p[2]) };
    };
    let prev = null;
    for (const run of runs) {
      if (run.length < 3) continue;
      const vs = median3(median3(run.map((p) => p[1])));
      const pts = simplify(run.map((p, i) => [p[0], vs[i]]), Math.max(2.5, h * 0.005)).map(([u, v]) => world(u, v)).filter(Boolean);
      if (pts.length < 2) continue;
      if (prev) {
        // furniture hides the wall base between two visible stretches. Walls are straight, so carry both
        // on until they meet: that is the hidden corner. (A straight bridge would slice the corner off.)
        const a0 = prev[prev.length - 2], a1 = prev[prev.length - 1], b0 = pts[0], b1 = pts[1];
        const ax = a1.x - a0.x, az = a1.z - a0.z, bx = b1.x - b0.x, bz = b1.z - b0.z, den = ax * bz - az * bx;
        const long = (p, q) => Math.hypot(q.x - p.x, q.z - p.z) > 0.25;
        if (Math.abs(den) > 1e-6 && long(a0, a1) && long(b0, b1)) {
          const s = ((b0.x - a1.x) * bz - (b0.z - a1.z) * bx) / den;
          const c = { x: a1.x + ax * s, z: a1.z + az * s }; c.th = Math.atan2(c.x, c.z);
          const r = Math.hypot(c.x, c.z), chord = lineHit(c.th, [a1.x, a1.z], [b0.x, b0.z]);
          if (s > 0 && c.th > a1.th && c.th < b0.th && r <= MAX_R && r > chord) poly.push(c);
        }
      }
      poly.push(...pts); prev = pts;
    }
    poly.sort((a, b) => a.th - b.th);
    poly = poly.filter((p, i) => i === 0 || p.th - poly[i - 1].th > 1e-4);
  }
  const seen = poly.length >= 2;
  if (!seen) {
    const b = bounds || { x0: -2, x1: 2, z0: 0.5, z1: 4 };
    poly = [[b.x0, 0.05], [b.x0, b.z1], [b.x1, b.z1], [b.x1, 0.05]].map(([x, z]) => ({ x, z, th: Math.atan2(x, z) }));
  }
  const r = new Float32Array(NB + 1);
  const first = poly[0], last = poly[poly.length - 1];
  let k = 0;
  for (let i = 0; i <= NB; i++) {
    const th = TH0 + ((TH1 - TH0) * i) / NB;
    let v;
    if (th <= first.th) v = lineHit(th, [first.x, first.z], [poly[1].x, poly[1].z]);
    else if (th >= last.th) v = lineHit(th, [poly[poly.length - 2].x, poly[poly.length - 2].z], [last.x, last.z]);
    else {
      while (k < poly.length - 2 && poly[k + 1].th < th) k++;
      v = lineHit(th, [poly[k].x, poly[k].z], [poly[k + 1].x, poly[k + 1].z]);
    }
    // outside what the photo shows the wall line is only a guess: never let it fold back onto the camera
    if (!(v > 0)) v = MAX_R;
    if (th < first.th) v = Math.max(v, Math.min(Math.hypot(first.x, first.z), 1.2));
    if (th > last.th) v = Math.max(v, Math.min(Math.hypot(last.x, last.z), 1.2));
    r[i] = Math.min(MAX_R, Math.max(MIN_R, v));
  }
  const shell = {
    seen, poly, r, h: cam.h, cam, thSeen: [first.th, last.th],
    radiusAt(th) {
      const f = ((Math.min(TH1, Math.max(TH0, th)) - TH0) / (TH1 - TH0)) * NB;
      const i = Math.min(NB - 1, Math.floor(f)), t = f - i;
      return r[i] * (1 - t) + r[i + 1] * t;
    },
    /** Distance along a (not normalised) world ray from the camera to the room surface, and which surface. */
    hit(d) {
      const dh = Math.hypot(d[0], d[2]);
      const R = shell.radiusAt(Math.atan2(d[0], d[2]));
      if (d[1] < 0) { const tf = cam.h / -d[1]; if (tf * dh <= R) return { t: tf, kind: 'floor' }; }
      return { t: R / Math.max(dh, 1e-6), kind: 'wall' };
    },
    /** 3D point seen at photo pixel (u, v) with all furniture removed. */
    pointPx(u, v) {
      const d = rayDir(cam, u, v), { t, kind } = shell.hit(d);
      return { p: [d[0] * t, cam.h + d[1] * t, d[2] * t], t, kind, d };
    },
    /** Image row where the floor meets the wall in column u (rows below it are floor). */
    seamRow(u) {
      const floorAt = (v) => { const d = rayDir(cam, u, v); if (d[1] >= 0) return false; const tf = cam.h / -d[1]; return tf * Math.hypot(d[0], d[2]) <= shell.radiusAt(Math.atan2(d[0], d[2])); };
      if (!floorAt(h * 3)) return h * 3;
      let a = -h, b = h * 3;
      for (let i = 0; i < 26; i++) { const m = (a + b) / 2; if (floorAt(m)) b = m; else a = m; }
      return b;
    },
    /** How far (m) a floor point is inside the walls; negative = outside. */
    inside(x, z) { return shell.radiusAt(Math.atan2(x, z)) - Math.hypot(x, z); },
  };
  return shell;
}
