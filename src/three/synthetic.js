// A synthetic Gaussian-splat "scan" of a furnished room, in arbitrary scan coordinates
// (rotated, scaled, shifted like a real photogrammetry result). Used for the 3D demo and tests.

export const SYN_TRUTH = {
  room: { w: 4.6, d: 4.0, h: 2.5 },
  items: [
    { label: 'sofa', x: -0.6, z: 1.45, w: 2.1, d: 0.9, h: 0.85, yaw: 0, color: [0.36, 0.44, 0.55] },
    { label: 'coffee table', x: -0.5, z: 0.2, w: 1.1, d: 0.6, h: 0.45, yaw: 0, color: [0.47, 0.34, 0.23] },
    { label: 'armchair', x: 1.4, z: 0.3, w: 0.85, d: 0.85, h: 0.9, yaw: -Math.PI / 4, color: [0.66, 0.47, 0.36] },
    { label: 'bookshelf', x: 1.6, z: 1.75, w: 0.8, d: 0.3, h: 1.8, yaw: 0, color: [0.38, 0.3, 0.24] },
    { label: 'plant', x: -1.9, z: -1.4, w: 0.45, d: 0.45, h: 0.95, yaw: 0, color: [0.25, 0.51, 0.27] },
  ],
  // scan-space similarity: p_scan = s * Rot * p_room + t
  scanScale: 0.37,
  scanRot: [0.3, 2.1, -0.15], // euler xyz radians
  scanT: [1.2, -0.4, 3.3],
};

function euler([a, b, c]) {
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
  const Rx = [[1, 0, 0], [0, ca, -sa], [0, sa, ca]], Ry = [[cb, 0, sb], [0, 1, 0], [-sb, 0, cb]], Rz = [[cc, -sc, 0], [sc, cc, 0], [0, 0, 1]];
  const mul = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
  return mul(Rz, mul(Ry, Rx));
}

export function makeSyntheticScan({ density = 900, seed = 3 } = {}) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const T = SYN_TRUTH;
  const pts = [], cols = [], label = [];
  const push = (p, c, l = -1) => { pts.push(p); cols.push(c.map((v) => Math.min(1, Math.max(0, v + (rnd() - 0.5) * 0.05)))); label.push(l); };
  const { w, d, h } = T.room;
  const area = (a, b) => Math.round(a * b * density);
  // floor with planks
  for (let k = 0; k < area(w, d); k++) {
    const x = (rnd() - 0.5) * w, z = (rnd() - 0.5) * d;
    const plank = Math.floor((x + 10) / 0.18) % 2;
    push([x, 0, z], plank ? [0.69, 0.54, 0.37] : [0.64, 0.49, 0.33]);
  }
  // walls & ceiling
  for (let k = 0; k < area(w, h); k++) { const x = (rnd() - 0.5) * w, y = rnd() * h; push([x, y, d / 2], [0.91, 0.89, 0.85]); push([x, y, -d / 2], [0.88, 0.86, 0.82]); }
  for (let k = 0; k < area(d, h); k++) { const z = (rnd() - 0.5) * d, y = rnd() * h; push([w / 2, y, z], [0.86, 0.84, 0.8]); push([-w / 2, y, z], [0.87, 0.85, 0.81]); }
  for (let k = 0; k < area(w, d) * 0.6; k++) push([(rnd() - 0.5) * w, h, (rnd() - 0.5) * d], [0.95, 0.95, 0.95]);
  // furniture: box surfaces
  T.items.forEach((it, li) => {
    const c = Math.cos(it.yaw), sn = Math.sin(it.yaw);
    const faces = [
      [it.w, it.d, (u, v) => [u, it.h, v], 1.1], // top
      [it.w, it.h, (u, v) => [u, v + it.h / 2, -it.d / 2], 0.95], [it.w, it.h, (u, v) => [u, v + it.h / 2, it.d / 2], 0.9],
      [it.d, it.h, (u, v) => [-it.w / 2, v + it.h / 2, u], 0.8], [it.d, it.h, (u, v) => [it.w / 2, v + it.h / 2, u], 0.8],
    ];
    for (const [a, b, f, shade] of faces) {
      for (let k = 0; k < area(a, b) * 1.5; k++) {
        const [lx, y, lz] = f((rnd() - 0.5) * a, (rnd() - 0.5) * b);
        push([it.x + lx * c - lz * sn, y, it.z + lx * sn + lz * c], it.color.map((v) => v * shade), li);
      }
    }
  });
  // to scan space
  const R = euler(T.scanRot), sc = T.scanScale, t = T.scanT;
  const n = pts.length;
  const centers = new Float32Array(n * 3), colors = new Float32Array(n * 3), opacity = new Float32Array(n), scales = new Float32Array(n * 3);
  const r = 0.022 * sc;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    for (let k = 0; k < 3; k++) {
      centers[i * 3 + k] = sc * (R[k][0] * p[0] + R[k][1] * p[1] + R[k][2] * p[2]) + t[k];
      colors[i * 3 + k] = cols[i][k];
      scales[i * 3 + k] = r;
    }
    opacity[i] = 0.9;
  }
  return { n, centers, colors, opacity, scales, labels: Int8Array.from(label) };
}
