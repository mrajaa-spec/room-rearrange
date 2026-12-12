// Pure-JS analysis of a Gaussian-splat room scan:
//  - finds the big planes (floor, walls, ceiling) with RANSAC
//  - aligns the scan so the floor is y=0, +Y up, walls along X/Z
//  - estimates metric scale (ceiling height or a user-provided length)
//  - clusters what's left above the floor into movable objects.
// Input: centers Float32Array(n*3), opacity Float32Array(n). No three.js needed (testable in node).

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

const ptOf = (P, i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
function rng(seed = 1) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

/** Robust extent of a point set (2nd–98th percentile box diagonal). */
export function sceneSize(P, idx) {
  const q = (arr, t) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(t * (arr.length - 1))))];
  const ax = [[], [], []];
  for (const i of idx) for (let k = 0; k < 3; k++) ax[k].push(P[i * 3 + k]);
  ax.forEach((a) => a.sort((x, y) => x - y));
  const lo = ax.map((a) => q(a, 0.02)), hi = ax.map((a) => q(a, 0.98));
  return { size: len(sub(hi, lo)), lo, hi };
}

/** Sequential RANSAC: returns up to maxPlanes {n, d, count} with n·p + d = 0. */
export function findPlanes(P, idx, { maxPlanes = 6, tol, iters = 400, minFrac = 0.03, seed = 7 } = {}) {
  const r = rng(seed);
  let remaining = idx.slice();
  const planes = [];
  const total = idx.length;
  for (let k = 0; k < maxPlanes && remaining.length > 100; k++) {
    let best = null, bestCount = 0;
    const m = remaining.length;
    const stride = Math.max(1, Math.floor(m / 20000));
    for (let it = 0; it < iters; it++) {
      const a = remaining[(r() * m) | 0], b = remaining[(r() * m) | 0], c = remaining[(r() * m) | 0];
      const pa = [P[a * 3], P[a * 3 + 1], P[a * 3 + 2]], pb = [P[b * 3], P[b * 3 + 1], P[b * 3 + 2]], pc = [P[c * 3], P[c * 3 + 1], P[c * 3 + 2]];
      const n0 = cross(sub(pb, pa), sub(pc, pa));
      if (len(n0) < 1e-12) continue;
      const n = norm(n0), d = -dot(n, pa);
      let count = 0;
      for (let j = 0; j < m; j += stride) { const i = remaining[j]; if (Math.abs(n[0] * P[i * 3] + n[1] * P[i * 3 + 1] + n[2] * P[i * 3 + 2] + d) < tol) count++; }
      if (count > bestCount) { bestCount = count; best = { n, d }; }
    }
    if (!best) break;
    // refine with least squares on inliers (normal from covariance)
    const inl = [], rest = [];
    for (const i of remaining) (Math.abs(dot(best.n, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]) + best.d) < tol ? inl : rest).push(i);
    if (inl.length < total * minFrac) break;
    const ref = fitPlaneLS(P, inl) || best;
    // re-split with refined plane
    const inl2 = [], rest2 = [];
    for (const i of remaining) (Math.abs(dot(ref.n, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]) + ref.d) < tol ? inl2 : rest2).push(i);
    planes.push({ ...ref, count: inl2.length, inliers: inl2 });
    remaining = rest2;
  }
  return planes;
}

export function fitPlaneLS(P, ids) {
  const n = ids.length; if (n < 3) return null;
  let cx = 0, cy = 0, cz = 0;
  for (const i of ids) { cx += P[i * 3]; cy += P[i * 3 + 1]; cz += P[i * 3 + 2]; }
  cx /= n; cy /= n; cz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const i of ids) {
    const x = P[i * 3] - cx, y = P[i * 3 + 1] - cy, z = P[i * 3 + 2] - cz;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  // smallest eigenvector via inverse power iteration on the covariance
  const M = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]];
  const nrm = smallestEigen(M);
  return { n: nrm, d: -(nrm[0] * cx + nrm[1] * cy + nrm[2] * cz) };
}

function smallestEigen(M) {
  // Jacobi eigenvalue algorithm for symmetric 3x3
  const a = M.map((r) => r.slice());
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-15) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  let mi = 0; for (let k = 1; k < 3; k++) if (a[k][k] < a[mi][mi]) mi = k;
  return norm([v[0][mi], v[1][mi], v[2][mi]]);
}

/**
 * Choose the floor among planes. If hint (a 3D point on the floor) is given, the plane nearest to it wins.
 * Otherwise: a plane with (almost) everything on one side, preferring one with a parallel partner (ceiling)
 * and with its normal closest to the scan's vertical guess (COLMAP-style scans are roughly -Y up).
 */
export function chooseFloor(P, idx, planes, { hint = null, upGuess = [0, -1, 0] } = {}) {
  const oriented = planes.map((pl) => {
    // orient normal toward the majority of points
    let pos = 0, neg = 0;
    const stride = Math.max(1, Math.floor(idx.length / 20000));
    for (let j = 0; j < idx.length; j += stride) { const i = idx[j]; const s = dot(pl.n, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]) + pl.d; if (s > 0) pos++; else neg++; }
    const flip = neg > pos;
    return { ...pl, n: flip ? pl.n.map((x) => -x) : pl.n, d: flip ? -pl.d : pl.d, oneSided: Math.max(pos, neg) / (pos + neg) };
  });
  if (hint) {
    let best = null, bd = Infinity;
    for (const pl of oriented) { const dd = Math.abs(dot(pl.n, hint) + pl.d); if (dd < bd) { bd = dd; best = pl; } }
    return { floor: best, planes: oriented };
  }
  let best = null, bestScore = -Infinity;
  for (const pl of oriented) {
    const parallel = oriented.some((o) => o !== pl && Math.abs(dot(o.n, pl.n)) > 0.95);
    const align = Math.abs(dot(pl.n, norm(upGuess)));
    const perpCount = oriented.filter((o) => o !== pl && Math.abs(dot(o.n, pl.n)) < 0.2).length;
    const score = pl.oneSided * 2 + (parallel ? 0.5 : 0) + align * 1.5 + Math.min(2, perpCount) * 0.3 + Math.log10(pl.count + 1) * 0.2;
    if (score > bestScore) { bestScore = score; best = pl; }
  }
  // Floor vs ceiling: furniture sits on the floor, so the band just above the floor is denser.
  const partner = oriented.filter((o) => o !== best && dot(o.n, best.n) < -0.95).sort((a, b) => b.count - a.count)[0];
  if (partner) {
    const H = Math.abs(dot(best.n, ptOf(P, partner.inliers[0])) + best.d);
    const band = (pl) => {
      let c = 0; const stride = Math.max(1, Math.floor(idx.length / 40000));
      for (let j = 0; j < idx.length; j += stride) { const i = idx[j]; const sd = dot(pl.n, ptOf(P, i)) + pl.d; if (sd > 0.04 * H && sd < 0.4 * H) c++; }
      return c;
    };
    if (band(partner) > band(best) * 1.15) best = partner;
  }
  return { floor: best, planes: oriented };
}

/**
 * Build a similarity transform (rotation, translation, uniform scale) taking scan coords to room coords:
 * floor at y=0, +Y up, dominant wall normal along +Z, room centred on x/z = 0.
 */
export function alignment(P, idx, floor, planes) {
  const up = floor.n;
  // dominant wall: largest plane perpendicular to the floor
  const walls = planes.filter((p) => p !== floor && Math.abs(dot(p.n, up)) < 0.25).sort((a, b) => b.count - a.count);
  let fwd;
  if (walls.length) { const w = walls[0].n; fwd = norm(sub(w, up.map((u) => u * dot(w, up)))); }
  else { const t = Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1]; fwd = norm(cross(up, t)); }
  const right = norm(cross(up, fwd)); // X
  // rows of R map scan -> room: x = right·p, y = up·p + d, z = fwd·p
  const R = [right, up, fwd];
  // centre on the floor inliers' x/z median
  const xs = [], zs = [];
  for (const i of floor.inliers.length > 5000 ? floor.inliers.filter((_, k) => k % 7 === 0) : floor.inliers) {
    const p = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
    xs.push(dot(right, p)); zs.push(dot(fwd, p));
  }
  xs.sort((a, b) => a - b); zs.sort((a, b) => a - b);
  const t = [-(xs[xs.length >> 1] || 0), floor.d, -(zs[zs.length >> 1] || 0)];
  // ceiling: plane parallel to the floor, on the inside, farthest away
  let ceilingH = null;
  for (const p of planes) {
    if (p === floor || Math.abs(dot(p.n, up)) < 0.95) continue;
    // height of plane above floor: take a point on it
    const i = p.inliers[0]; const q = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
    const h = dot(up, q) + floor.d;
    if (h > 0 && (!ceilingH || h > ceilingH) && p.count > idx.length * 0.02) ceilingH = h;
  }
  return { R, t, ceilingH, walls };
}

export function applyTransform(T, p) {
  const { R, t, s } = T;
  return [(dot(R[0], p) + t[0]) * s, (dot(R[1], p) + t[1]) * s, (dot(R[2], p) + t[2]) * s];
}

/**
 * Full analysis. Returns transform (scan -> room metres), room bounds, wall planes and object clusters
 * (arrays of splat indices with footprint & height).
 */
export function analyzeScan({ centers, opacity, n }, { hint = null, assumedCeiling = 2.5, scale = null } = {}) {
  const P = centers;
  const all = [];
  for (let i = 0; i < n; i++) if (!opacity || opacity[i] > 0.15) all.push(i);
  // subsample for plane finding
  const step = Math.max(1, Math.floor(all.length / 150000));
  const sample = all.filter((_, k) => k % step === 0);
  const { size } = sceneSize(P, sample);
  const planes0 = findPlanes(P, sample, { tol: size * 0.006, maxPlanes: 7 });
  if (!planes0.length) throw new Error('No floor found in this scan');
  const { floor, planes } = chooseFloor(P, sample, planes0, { hint });
  const A = alignment(P, sample, floor, planes);
  let s = scale || (A.ceilingH ? assumedCeiling / A.ceilingH : null);
  if (!s) {
    // no ceiling: assume the 97th percentile of point heights is ~2.3 m
    const hs = sample.map((i) => dot(A.R[1], [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]) + A.t[1]).filter((h) => h > 0).sort((a, b) => a - b);
    s = 2.3 / (hs[Math.floor(hs.length * 0.97)] || 1);
  }
  const T = { R: A.R, t: A.t, s, scaleSource: scale ? 'user' : A.ceilingH ? 'ceiling' : 'heights' };
  return { T, ...segment(P, all, T, planes, floor), floorPlane: floor };
}

/** Transform all points, find wall planes in room coords, and cluster objects above the floor. */
export function segment(P, all, T, planes, floor) {
  const n = P.length / 3;
  const Q = new Float32Array(n * 3);
  for (const i of all) { const q = applyTransform(T, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]); Q[i * 3] = q[0]; Q[i * 3 + 1] = q[1]; Q[i * 3 + 2] = q[2]; }
  // room bounds from floor points
  const fx = [], fz = [];
  for (const i of all) if (Math.abs(Q[i * 3 + 1]) < 0.03) { fx.push(Q[i * 3]); fz.push(Q[i * 3 + 2]); }
  fx.sort((a, b) => a - b); fz.sort((a, b) => a - b);
  const q = (a, t) => a[Math.min(a.length - 1, Math.max(0, Math.round(t * (a.length - 1))))] ?? 0;
  const bounds = { x0: q(fx, 0.005), x1: q(fx, 0.995), z0: q(fz, 0.005), z1: q(fz, 0.995) };
  // vertical planes in room coords (walls): x = c or z = c
  const wallLines = [];
  for (const p of planes) {
    if (p === floor) continue;
    const nr = [T.R[0], T.R[1], T.R[2]].map((r) => dot(r, p.n));
    if (Math.abs(nr[1]) > 0.25) continue;
    const i = p.inliers[0];
    const pt = applyTransform(T, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]);
    if (Math.abs(nr[0]) > Math.abs(nr[2])) wallLines.push({ axis: 'x', c: pt[0] }); else wallLines.push({ axis: 'z', c: pt[2] });
  }
  for (const w of wallLines) {
    // walls tighten the bounds
    if (w.axis === 'x') { if (w.c < 0) bounds.x0 = Math.max(bounds.x0, w.c); else bounds.x1 = Math.min(bounds.x1, w.c); }
    else { if (w.c < 0) bounds.z0 = Math.max(bounds.z0, w.c); else bounds.z1 = Math.min(bounds.z1, w.c); }
  }
  const nearWall = (x, z, m) => x < bounds.x0 + m || x > bounds.x1 - m || z < bounds.z0 + m || z > bounds.z1 - m;
  // voxelise candidate object points
  const V = 0.04, maxH = 2.1;
  const vox = new Map();
  const key = (a, b, c) => `${a},${b},${c}`;
  for (const i of all) {
    const x = Q[i * 3], y = Q[i * 3 + 1], z = Q[i * 3 + 2];
    if (y < 0.035 || y > maxH) continue;
    if (nearWall(x, z, 0.05)) continue;
    const k = key(Math.floor(x / V), Math.floor(y / V), Math.floor(z / V));
    vox.set(k, (vox.get(k) || 0) + 1);
  }
  // connected components over occupied voxels (26-neighbourhood), ignoring sparse noise voxels
  const comp = new Map();
  const clusters = [];
  for (const [k, cnt] of vox) {
    if (comp.has(k) || cnt < 2) continue;
    const id = clusters.length, stack = [k], cells = [];
    comp.set(k, id);
    while (stack.length) {
      const c = stack.pop(); cells.push(c);
      const [a, b, d] = c.split(',').map(Number);
      for (let da = -1; da <= 1; da++) for (let db = -1; db <= 1; db++) for (let dd = -1; dd <= 1; dd++) {
        const nk = key(a + da, b + db, d + dd);
        if (!comp.has(nk) && (vox.get(nk) || 0) >= 2) { comp.set(nk, id); stack.push(nk); }
      }
    }
    clusters.push({ id, cells });
  }
  // cluster stats; drop tiny and room-sized ones
  const roomArea = (bounds.x1 - bounds.x0) * (bounds.z1 - bounds.z0);
  const objs = [];
  for (const c of clusters) {
    if (c.cells.length < 25) continue;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const cell of c.cells) { const [a, b, d] = cell.split(',').map(Number); x0 = Math.min(x0, a); x1 = Math.max(x1, a); y0 = Math.min(y0, b); y1 = Math.max(y1, b); z0 = Math.min(z0, d); z1 = Math.max(z1, d); }
    const box = { x0: x0 * V, x1: (x1 + 1) * V, y0: y0 * V, y1: (y1 + 1) * V, z0: z0 * V, z1: (z1 + 1) * V };
    if ((box.x1 - box.x0) * (box.z1 - box.z0) > roomArea * 0.5) continue;
    if (box.y1 - box.y0 < 0.12) continue;
    objs.push({ cid: c.id, box, indices: [] });
  }
  const byCid = new Map(objs.map((o, k) => [o.cid, o]));
  const objIndex = new Map(objs.map((o, k) => [o, k]));
  // assign every splat (incl. faint ones) to an object if its voxel or a neighbour belongs to it
  const owner = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const y = Q[i * 3 + 1];
    if (y < 0.015 || y > maxH + V) continue;
    const a = Math.floor(Q[i * 3] / V), b = Math.floor(y / V), d = Math.floor(Q[i * 3 + 2] / V);
    let id = comp.get(key(a, b, d));
    if (id === undefined) for (let da = -1; da <= 1 && id === undefined; da++) for (let dd = -1; dd <= 1 && id === undefined; dd++) id = comp.get(key(a + da, b, d + dd));
    if (id === undefined) continue;
    const o = byCid.get(id); if (!o) continue;
    o.indices.push(i); owner[i] = objIndex.get(o);
  }
  // footprint (oriented rectangle from PCA of x/z) & base height
  for (const o of objs) {
    let mx = 0, mz = 0, k = 0, minY = Infinity, maxY = -Infinity;
    for (const i of o.indices) { mx += Q[i * 3]; mz += Q[i * 3 + 2]; k++; minY = Math.min(minY, Q[i * 3 + 1]); maxY = Math.max(maxY, Q[i * 3 + 1]); }
    mx /= k; mz /= k;
    // minimum-area footprint rectangle (brute-force angle search on a subsample)
    const st = Math.max(1, Math.floor(o.indices.length / 1500));
    const extent = (a) => {
      const c = Math.cos(a), s = Math.sin(a);
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (let j = 0; j < o.indices.length; j += st) {
        const i = o.indices[j], x = Q[i * 3] - mx, z = Q[i * 3 + 2] - mz;
        const u = x * c + z * s, v = -x * s + z * c;
        if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
      }
      return (u1 - u0) * (v1 - v0);
    };
    let yaw = 0, bestA = extent(0);
    for (let deg = 1; deg < 90; deg++) { const a = (deg * Math.PI) / 180, A = extent(a); if (A < bestA * 0.985) { bestA = A; yaw = a; } }
    if (yaw > Math.PI / 4) yaw -= Math.PI / 2;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const i of o.indices) {
      const x = Q[i * 3] - mx, z = Q[i * 3 + 2] - mz;
      const u = x * c + z * s, v = -x * s + z * c;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
    o.center = [mx + cu * c - cv * s, mz + cu * s + cv * c];
    o.yaw = yaw; o.w = u1 - u0; o.d = v1 - v0;
    o.base = Math.max(0, minY); o.h = maxY - Math.max(0, minY);
    o.grounded = minY < 0.12;
    delete o.cid;
  }
  return { Q, bounds, wallLines, objects: objs, owner };
}
