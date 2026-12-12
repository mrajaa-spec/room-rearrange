// Photoreal 3D room editor: renders the Gaussian-splat scan with Spark, splits it into
// a static background + one splat mesh per detected object, and runs floor/collision/
// gravity physics for dragging and rotating furniture.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SparkRenderer, SplatMesh, PackedSplats } from '@sparkjsdev/spark';
import { analyzeScan, applyTransform } from './analyze.js';

const G = 9.81;
const uid = () => Math.random().toString(36).slice(2, 10);

/** Decode any splat file Spark understands (.ply, .spz, .splat, .ksplat, .sog) into plain arrays. */
export async function readSplatFile(bytes, fileName) {
  const mesh = new SplatMesh({ fileBytes: bytes, fileName });
  await mesh.initialized;
  const ps = mesh.packedSplats;
  const n = ps.numSplats;
  const out = { n, centers: new Float32Array(n * 3), colors: new Float32Array(n * 3), opacity: new Float32Array(n), scales: new Float32Array(n * 3), quats: new Float32Array(n * 4) };
  ps.forEachSplat((i, c, s, q, o, col) => {
    out.centers[i * 3] = c.x; out.centers[i * 3 + 1] = c.y; out.centers[i * 3 + 2] = c.z;
    out.scales[i * 3] = s.x; out.scales[i * 3 + 1] = s.y; out.scales[i * 3 + 2] = s.z;
    out.quats[i * 4] = q.x; out.quats[i * 4 + 1] = q.y; out.quats[i * 4 + 2] = q.z; out.quats[i * 4 + 3] = q.w;
    out.opacity[i] = o; out.colors[i * 3] = col.r; out.colors[i * 3 + 1] = col.g; out.colors[i * 3 + 2] = col.b;
  });
  mesh.dispose();
  return out;
}

const LABEL_GUESS = (o) => {
  const { w, d, h } = o; const big = Math.max(w, d), small = Math.min(w, d);
  if (h > 1.4 && small < 0.5) return 'bookshelf';
  if (h > 1.3) return 'cabinet';
  if (big > 1.6 && h > 0.6) return 'sofa';
  if (big > 1.6 && h <= 0.6) return 'bed';
  if (h < 0.55 && big > 0.7) return 'coffee table';
  if (h > 0.65 && h < 0.85 && big > 1) return 'table';
  if (big < 0.6 && h > 0.6) return 'plant';
  if (big < 1.1 && h > 0.7) return 'armchair';
  return 'item';
};

export class Room3D {
  constructor(host, { onSelect, onChange, onHint } = {}) {
    this.host = host; this.onSelect = onSelect || (() => {}); this.onChange = onChange || (() => {}); this.onHint = onHint || (() => {});
    const renderer = (this.renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true }));
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    host.appendChild(renderer.domElement);
    renderer.domElement.style.touchAction = 'none';
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#0b1220');
    this.spark = new SparkRenderer({ renderer });
    this.scene.add(this.spark);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2.2));
    const dl = new THREE.DirectionalLight(0xffffff, 1.2); dl.position.set(2, 4, 1); this.scene.add(dl);
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.03, 200);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.raycaster = new THREE.Raycaster();
    this.items = [];
    this.selected = null; this.drag = null; this.mode = 'move';
    this.helpers = new THREE.Group(); this.scene.add(this.helpers);
    this.clock = new THREE.Clock();
    this.history = [];
    this._bind();
    this.resize();
    this._ro = new ResizeObserver(() => this.resize()); this._ro.observe(host);
    renderer.setAnimationLoop(() => this.frame());
  }

  dispose() { this.renderer.setAnimationLoop(null); this._ro.disconnect(); this.renderer.dispose(); this.host.removeChild(this.renderer.domElement); }

  resize() {
    const w = this.host.clientWidth || 1, h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%'; this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  // ------------------------------------------------------------------ building
  /** scan: arrays from readSplatFile or synthetic; opts: { hint, scale } */
  load(scan, opts = {}) {
    this.scan = scan; this.opts = { ...opts };
    this.analysis = analyzeScan(scan, opts);
    this.build();
    this.viewPreset('corner');
  }

  setScale(k) {
    // k multiplies the current scale (e.g. from a known length)
    const s = this.analysis.T.s * k;
    const saved = this.exportState();
    this.load(this.scan, { ...this.opts, scale: s });
    this.importState(saved, k);
  }

  clearMeshes() {
    for (const m of [...Object.values(this.bgParts || {}), ...this.items.map((i) => i.mesh), ...this.items.map((i) => i.proxy)]) if (m) { this.scene.remove(m); m.dispose?.(); }
    this.items = []; this.helpers.clear(); this.selected = null;
  }

  build() {
    this.clearMeshes();
    const { scan } = this;
    const { T, Q, objects, owner, bounds } = this.analysis;
    this.bounds = bounds;
    const Rm = new THREE.Matrix4().set(...T.R[0], 0, ...T.R[1], 0, ...T.R[2], 0, 0, 0, 0, 1);
    const qR = new THREE.Quaternion().setFromRotationMatrix(Rm);
    const s = T.s;
    const tmpC = new THREE.Vector3(), tmpS = new THREE.Vector3(), tmpQ = new THREE.Quaternion(), tmpCol = new THREE.Color();
    const splat = (i, off, ps) => {
      tmpC.set(Q[i * 3] - off[0], Q[i * 3 + 1] - off[1], Q[i * 3 + 2] - off[2]);
      if (scan.scales) tmpS.set(scan.scales[i * 3] * s, scan.scales[i * 3 + 1] * s, scan.scales[i * 3 + 2] * s); else tmpS.set(0.01, 0.01, 0.01);
      if (scan.quats) { tmpQ.set(scan.quats[i * 4], scan.quats[i * 4 + 1], scan.quats[i * 4 + 2], scan.quats[i * 4 + 3]); tmpQ.premultiply(qR); } else tmpQ.identity();
      tmpCol.setRGB(scan.colors[i * 3], scan.colors[i * 3 + 1], scan.colors[i * 3 + 2]);
      ps.pushSplat(tmpC, tmpS, tmpQ, scan.opacity ? scan.opacity[i] : 1, tmpCol);
    };
    // Background is split into floor/contents, ceiling and four walls so the walls facing the
    // camera can be cut away (dollhouse view) when looking in from outside.
    const fill = this.floorFill(objects, owner);
    const b = bounds, M = 0.08;
    let H = 0; { const hs = []; for (let i = 0; i < scan.n; i += 7) if (owner[i] < 0) hs.push(Q[i * 3 + 1]); hs.sort((x, y) => x - y); H = hs[Math.floor(hs.length * 0.985)] || 2.5; }
    this.roomH = H;
    const groupOf = (i) => {
      const x = Q[i * 3], y = Q[i * 3 + 1], z = Q[i * 3 + 2];
      if (y > H - 0.1 && y > 1.6) return 'ceiling';
      if (x < b.x0 + M) return 'x0'; if (x > b.x1 - M) return 'x1';
      if (z < b.z0 + M) return 'z0'; if (z > b.z1 - M) return 'z1';
      return 'main';
    };
    const groups = { main: [], ceiling: [], x0: [], x1: [], z0: [], z1: [] };
    for (let i = 0; i < scan.n; i++) if (owner[i] < 0 && (!scan.opacity || scan.opacity[i] > 0.02)) groups[groupOf(i)].push(i);
    this.bgParts = {};
    for (const [g, ids] of Object.entries(groups)) {
      const ps = new PackedSplats({
        construct: (p) => {
          for (const i of ids) splat(i, [0, 0, 0], p);
          if (g === 'main') for (const f of fill) p.pushSplat(tmpC.set(f[0], 0.002, f[1]), tmpS.set(f[5], 0.002, f[5]), tmpQ.identity(), 1, tmpCol.setRGB(f[2], f[3], f[4]));
        },
      });
      const m = new SplatMesh({ packedSplats: ps });
      this.scene.add(m); this.bgParts[g] = m;
    }
    this.bg = this.bgParts.main;
    objects.forEach((o, k) => {
      const off = [o.center[0], o.base, o.center[1]];
      const ps = new PackedSplats({ construct: (p) => { for (const i of o.indices) splat(i, off, p); } });
      const mesh = new SplatMesh({ packedSplats: ps });
      mesh.position.set(...off);
      this.scene.add(mesh);
      const item = {
        id: 'o' + k, kind: 'scan', label: LABEL_GUESS(o), mesh, home: { x: off[0], z: off[2], y: o.base, yaw: o.yaw },
        pos: [off[0], off[2]], y: o.base, yaw: o.yaw, yaw0: o.yaw, w: o.w, d: o.d, h: o.h, vel: [0, 0], vy: 0, lift: 0,
        grounded: o.grounded, restParent: null, hidden: false,
      };
      item.proxy = this.makeProxy(item);
      this.items.push(item);
    });
    // items that start above the floor rest on whatever is under them
    for (const it of this.items) if (!it.grounded) { const sup = this.supportFor(it); if (sup) it.restParent = sup.id; }
    this.sync();
  }

  /** Splats that paint the floor where objects used to stand (sampled from the surrounding floor). */
  floorFill(objects, owner) {
    const { Q } = this.analysis, scan = this.scan, C = 0.1;
    const cells = new Map();
    for (let i = 0; i < scan.n; i++) {
      if (owner[i] >= 0 || Math.abs(Q[i * 3 + 1]) > 0.025) continue;
      const k = `${Math.floor(Q[i * 3] / C)},${Math.floor(Q[i * 3 + 2] / C)}`;
      const c = cells.get(k) || [0, 0, 0, 0];
      c[0] += scan.colors[i * 3]; c[1] += scan.colors[i * 3 + 1]; c[2] += scan.colors[i * 3 + 2]; c[3]++;
      cells.set(k, c);
    }
    const colorAt = (x, z) => {
      const cx = Math.floor(x / C), cz = Math.floor(z / C);
      for (let r = 0; r < 12; r++) {
        let acc = [0, 0, 0, 0];
        for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
          if (Math.max(Math.abs(a), Math.abs(b)) !== r) continue;
          const c = cells.get(`${cx + a},${cz + b}`);
          if (c && c[3] > 3) { acc[0] += c[0] / c[3]; acc[1] += c[1] / c[3]; acc[2] += c[2] / c[3]; acc[3]++; }
        }
        if (acc[3]) return [acc[0] / acc[3], acc[1] / acc[3], acc[2] / acc[3]];
      }
      return [0.5, 0.45, 0.4];
    };
    const out = [], step = 0.025;
    let seed = 5; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    for (const o of objects) {
      if (!o.grounded) continue;
      const c = Math.cos(o.yaw), s = Math.sin(o.yaw);
      for (let u = -o.w / 2 - 0.03; u <= o.w / 2 + 0.03; u += step) for (let v = -o.d / 2 - 0.03; v <= o.d / 2 + 0.03; v += step) {
        const x = o.center[0] + u * c - v * s, z = o.center[1] + u * s + v * c;
        const k = `${Math.floor(x / C)},${Math.floor(z / C)}`;
        const cell = cells.get(k);
        if (cell && cell[3] > 20) continue; // floor is already visible here
        const col = colorAt(x, z);
        const j = (rnd() - 0.5) * 0.03;
        out.push([x, z, col[0] + j, col[1] + j, col[2] + j, step * 0.75]);
      }
    }
    return out;
  }

  makeProxy(it) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ visible: false }));
    m.userData.item = it;
    this.scene.add(m);
    return m;
  }

  addBox({ name, w, d, h, color }) {
    this.pushHistory();
    const b = this.bounds;
    const geo = new THREE.BoxGeometry(w / 100, h / 100, d / 100); geo.translate(0, h / 200, 0);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.75, transparent: true, opacity: 0.92 }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 }));
    mesh.add(edges);
    this.scene.add(mesh);
    const it = { id: uid(), kind: 'box', label: name, mesh, pos: [(b.x0 + b.x1) / 2, (b.z0 + b.z1) / 2], y: 0, yaw: 0, yaw0: 0, w: w / 100, d: d / 100, h: h / 100, vel: [0, 0], vy: 0, lift: 0, grounded: true, hidden: false, color };
    it.proxy = this.makeProxy(it);
    this.items.push(it);
    this.separate(it);
    this.select(it); this.sync();
    return it;
  }

  // ------------------------------------------------------------------ physics
  corners(it, pos = it.pos, yaw = it.yaw) {
    const c = Math.cos(yaw), s = Math.sin(yaw), hw = it.w / 2, hd = it.d / 2;
    return [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]].map(([u, v]) => [pos[0] + u * c - v * s, pos[1] + u * s + v * c]);
  }
  solid(it) { return !it.hidden && it.h > 0.04; }
  vertOverlap(a, b) { return a.y < b.y + b.h - 0.02 && b.y < a.y + a.h - 0.02; }

  /** Separating-axis test for two footprints. Returns minimum translation [dx,dz] for a, or null. */
  sat(a, b) {
    const A = this.corners(a), B = this.corners(b);
    let best = null, bestD = Infinity;
    for (const yaw of [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2]) {
      const ax = [Math.cos(yaw), Math.sin(yaw)];
      const proj = (P) => { let lo = Infinity, hi = -Infinity; for (const p of P) { const d = p[0] * ax[0] + p[1] * ax[1]; lo = Math.min(lo, d); hi = Math.max(hi, d); } return [lo, hi]; };
      const [a0, a1] = proj(A), [b0, b1] = proj(B);
      const o = Math.min(a1, b1) - Math.max(a0, b0);
      if (o <= 0) return null;
      if (o < bestD) { bestD = o; const dir = (a0 + a1) / 2 < (b0 + b1) / 2 ? -1 : 1; best = [ax[0] * o * dir, ax[1] * o * dir]; }
    }
    return best;
  }

  supportFor(it) {
    let best = null;
    for (const o of this.items) {
      if (o === it || !this.solid(o)) continue;
      const top = o.y + o.h;
      if (top > it.y + 0.06) continue;
      // centre of it inside o's footprint
      const c = Math.cos(-o.yaw), s = Math.sin(-o.yaw), dx = it.pos[0] - o.pos[0], dz = it.pos[1] - o.pos[1];
      const u = dx * c - dz * s, v = dx * s + dz * c;
      if (Math.abs(u) > o.w / 2 || Math.abs(v) > o.d / 2) continue;
      if (!best || top > best.y + best.h) best = o;
    }
    return best;
  }
  children(it) { return this.items.filter((c) => c.restParent === it.id && !c.hidden); }
  carry(it, dx, dz, dyaw = 0, depth = 0) {
    if (depth > 4) return;
    for (const c of this.children(it)) {
      if (this.drag && this.drag.item === c) continue;
      if (dyaw) { // orbit around the parent
        const rx = c.pos[0] - it.pos[0], rz = c.pos[1] - it.pos[1], cs = Math.cos(dyaw), sn = Math.sin(dyaw);
        c.pos = [it.pos[0] + rx * cs - rz * sn, it.pos[1] + rx * sn + rz * cs]; c.yaw += dyaw;
      }
      c.pos[0] += dx; c.pos[1] += dz;
      this.carry(c, dx, dz, dyaw, depth + 1);
    }
  }
  isMoved(it) { if (it.kind === 'box') return true; const h = it.home; return Math.hypot(it.pos[0] - h.x, it.pos[1] - h.z) > 0.01 || Math.abs(it.yaw - h.yaw) > 0.01 || Math.abs(it.y - h.y) > 0.01; }

  step(dt) {
    const b = this.bounds;
    for (const it of this.items) {
      if (it.hidden) continue;
      const dragging = this.drag && this.drag.item === it;
      const before = [it.pos[0], it.pos[1]];
      if (dragging && this.drag.target) { const t = this.drag.target; it.vel = [(t[0] - it.pos[0]) * 20, (t[1] - it.pos[1]) * 20]; }
      else { const f = Math.exp(-7 * dt); it.vel = [it.vel[0] * f, it.vel[1] * f]; if (Math.hypot(...it.vel) < 0.01) it.vel = [0, 0]; }
      it.lift += ((dragging ? 0.05 : 0) - it.lift) * Math.min(1, dt * 12);
      const carried = it.restParent && !dragging;
      if (!carried) { it.pos[0] += it.vel[0] * dt; it.pos[1] += it.vel[1] * dt; }
      if (!dragging) {
        const sup = this.supportFor(it), ground = sup ? sup.y + sup.h : 0;
        if (it.y > ground + 1e-4 || it.vy > 0) { it.vy -= G * dt; it.y += it.vy * dt; if (it.y <= ground) { it.y = ground; it.vy = Math.abs(it.vy) > 0.6 ? -it.vy * 0.25 : 0; } }
        else { it.y = ground; it.vy = 0; }
        it.restParent = sup ? sup.id : null;
      }
      if (carried) continue;
      // walls
      const C = this.corners(it);
      let px = 0, pz = 0;
      const xs = C.map((c) => c[0]), zs = C.map((c) => c[1]);
      if (Math.min(...xs) < b.x0) px = b.x0 - Math.min(...xs); else if (Math.max(...xs) > b.x1) px = b.x1 - Math.max(...xs); else px = 0;
      if (Math.min(...zs) < b.z0) pz = b.z0 - Math.min(...zs); else if (Math.max(...zs) > b.z1) pz = b.z1 - Math.max(...zs); else pz = 0;
      if (px || pz) { it.pos[0] += px; it.pos[1] += pz; if (px) it.vel[0] *= -0.3; if (pz) it.vel[1] *= -0.3; }
      const dx = it.pos[0] - before[0], dz = it.pos[1] - before[1];
      if (dx || dz) this.carry(it, dx, dz);
    }
    // collisions
    const list = this.items.filter((i) => this.solid(i));
    const dragged = this.drag && this.drag.item;
    for (let pass = 0; pass < 3; pass++) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], c = list[j];
      if (!this.vertOverlap(a, c) || a.restParent === c.id || c.restParent === a.id) continue;
      const mtv = this.sat(a, c); if (!mtv) continue;
      const am = this.isMoved(a), cm = this.isMoved(c);
      if (!am && !cm) continue;
      let wa = a === dragged ? 0 : am ? 1 : 0.15, wc = c === dragged ? 0 : cm ? 1 : 0.15;
      if (!wa && !wc) wa = wc = 1;
      const S = wa + wc;
      a.pos[0] += mtv[0] * wa / S; a.pos[1] += mtv[1] * wa / S; this.carry(a, mtv[0] * wa / S, mtv[1] * wa / S);
      c.pos[0] -= mtv[0] * wc / S; c.pos[1] -= mtv[1] * wc / S; this.carry(c, -mtv[0] * wc / S, -mtv[1] * wc / S);
    }
  }

  sync() {
    for (const it of this.items) {
      it.mesh.visible = !it.hidden;
      const yOff = it.kind === 'scan' ? it.y + it.lift : it.y + it.lift;
      it.mesh.position.set(it.pos[0], yOff, it.pos[1]);
      it.mesh.rotation.y = -(it.yaw - (it.kind === 'scan' ? it.yaw0 : 0));
      it.proxy.position.set(it.pos[0], it.y + it.h / 2, it.pos[1]);
      it.proxy.rotation.y = -it.yaw;
      it.proxy.scale.set(Math.max(0.05, it.w), Math.max(0.05, it.h), Math.max(0.05, it.d));
      it.proxy.visible = false;
      it.proxy.updateMatrixWorld();
    }
    this.drawHelpers();
  }

  frame() {
    const dt = Math.min(0.05, this.clock.getDelta());
    const n = Math.max(1, Math.ceil(dt / 0.008));
    for (let i = 0; i < n; i++) this.step(dt / n);
    this.sync();
    this.controls.update();
    this.cutaway();
    this.renderer.render(this.scene, this.camera);
    if (this.selected) this.onSelect(this.selected, this.screenPos(this.selected));
  }

  /** Hide the ceiling and any wall between the camera and the room (dollhouse view). */
  cutaway() {
    const P = this.bgParts; if (!P) return;
    const c = this.camera.position, b = this.bounds, m = 0.15;
    const inside = c.x > b.x0 && c.x < b.x1 && c.z > b.z0 && c.z < b.z1;
    P.ceiling.visible = inside && c.y < this.roomH - 0.2;
    P.x0.visible = c.x > b.x0 + m; P.x1.visible = c.x < b.x1 - m;
    P.z0.visible = c.z > b.z0 + m; P.z1.visible = c.z < b.z1 - m;
  }

  screenPos(it) {
    const v = new THREE.Vector3(it.pos[0], it.y + it.h + 0.08, it.pos[1]).project(this.camera);
    return { x: (v.x * 0.5 + 0.5) * this.host.clientWidth, y: (-v.y * 0.5 + 0.5) * this.host.clientHeight, visible: v.z < 1 };
  }

  drawHelpers() {
    this.helpers.clear();
    const it = this.selected;
    if (it && !it.hidden) {
      const C = this.corners(it), y0 = it.y + it.lift + 0.003, y1 = it.y + it.lift + it.h;
      const pts = [];
      for (let k = 0; k < 4; k++) { const a = C[k], b = C[(k + 1) % 4]; pts.push(a[0], y0, a[1], b[0], y0, b[1], a[0], y1, a[1], b[0], y1, b[1], a[0], y0, a[1], a[0], y1, a[1]); }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.helpers.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false, transparent: true })));
    }
    if (this.showGrid) {
      const b = this.bounds, pts = [];
      for (let x = Math.ceil(b.x0 * 2) / 2; x <= b.x1; x += 0.5) pts.push(x, 0.004, b.z0, x, 0.004, b.z1);
      for (let z = Math.ceil(b.z0 * 2) / 2; z <= b.z1; z += 0.5) pts.push(b.x0, 0.004, z, b.x1, 0.004, z);
      pts.push(b.x0, 0.005, b.z0, b.x1, 0.005, b.z0, b.x1, 0.005, b.z0, b.x1, 0.005, b.z1, b.x1, 0.005, b.z1, b.x0, 0.005, b.z1, b.x0, 0.005, b.z1, b.x0, 0.005, b.z0);
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.helpers.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.6 })));
    }
    if (this.measure && this.measure.a) {
      const pts = [this.measure.a, this.measure.b || this.measure.a].flat();
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.helpers.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf472b6, depthTest: false, transparent: true })));
      for (const p of [this.measure.a, this.measure.b].filter(Boolean)) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(0.025), new THREE.MeshBasicMaterial({ color: 0xf472b6, depthTest: false, transparent: true }));
        s.position.set(...p); this.helpers.add(s);
      }
    }
  }

  // ------------------------------------------------------------------ interaction
  ndc(e) { const r = this.renderer.domElement.getBoundingClientRect(); return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); }
  floorHit(e, y = 0) {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const p = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), p) ? p : null;
  }
  pick(e) {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const proxies = this.items.filter((i) => !i.hidden).map((i) => i.proxy);
    proxies.forEach((p) => (p.visible = true));
    const hit = this.raycaster.intersectObjects(proxies, false)[0];
    proxies.forEach((p) => (p.visible = false));
    return hit ? { item: hit.object.userData.item, point: hit.point } : null;
  }
  surfaceHit(e) {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const meshes = [...Object.values(this.bgParts || {}).filter((m) => m.visible), ...this.items.filter((i) => !i.hidden).map((i) => i.mesh)];
    try { const h = this.raycaster.intersectObjects(meshes, false)[0]; if (h) return h.point; } catch { /* splat raycast unsupported */ }
    const pk = this.pick(e); if (pk) return pk.point;
    return this.floorHit(e);
  }

  _bind() {
    const el = this.renderer.domElement;
    const touches = new Map();
    let twist = null;
    el.addEventListener('pointerdown', (e) => {
      touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (touches.size === 2 && this.selected) {
        const [a, b] = [...touches.values()];
        twist = { ang: Math.atan2(b[1] - a[1], b[0] - a[0]), yaw: this.selected.yaw };
        if (this.drag) this.drag.target = null;
        this.controls.enabled = false; return;
      }
      if (touches.size > 1) return;
      if (this.mode === 'measure') {
        const p = this.surfaceHit(e); if (!p) return;
        const pt = [p.x, p.y, p.z];
        if (!this.measure || this.measure.b) this.measure = { a: pt }; else { this.measure.b = pt; this.onHint(`${fmt(dist(this.measure.a, pt))}`); this.onChange('measure'); }
        return;
      }
      const hit = this.pick(e);
      if (hit) {
        this.controls.enabled = false;
        this.pushHistory();
        const it = hit.item;
        this.select(it);
        it.restParent = null;
        const p = this.floorHit(e, it.y);
        this.drag = { item: it, grab: p ? [p.x - it.pos[0], p.z - it.pos[1]] : [0, 0], target: [...it.pos] };
        el.setPointerCapture(e.pointerId);
      } else { this.select(null); this.controls.enabled = true; }
    });
    el.addEventListener('pointermove', (e) => {
      if (touches.has(e.pointerId)) touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (twist && touches.size === 2 && this.selected) {
        const [a, b] = [...touches.values()];
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        this.rotateTo(this.selected, twist.yaw - (ang - twist.ang)); return;
      }
      if (this.drag && touches.size === 1) {
        const p = this.floorHit(e, this.drag.item.y);
        if (p && p.distanceTo(this.camera.position) < 40) this.drag.target = [p.x - this.drag.grab[0], p.z - this.drag.grab[1]];
      }
    });
    const up = (e) => {
      touches.delete(e.pointerId);
      if (touches.size < 2) twist = null;
      if (touches.size === 0) { if (this.drag) { this.drag = null; this.onChange('move'); } this.controls.enabled = true; }
    };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  }

  rotateTo(it, yaw) {
    const d = yaw - it.yaw; it.yaw = yaw; this.carry(it, 0, 0, d);
    // resolve any overlap created by the rotation
    for (let k = 0; k < 4; k++) this.step(0);
  }
  rotateBy(it, deg) { this.pushHistory(); this.rotateTo(it, it.yaw + (deg * Math.PI) / 180); this.onChange('rotate'); }

  select(it) { this.selected = it; this.onSelect(it, it ? this.screenPos(it) : null); }

  separate(it) {
    const start = [...it.pos];
    const free = () => !this.items.some((o) => o !== it && this.solid(o) && this.vertOverlap(o, it) && this.sat(it, o));
    for (let k = 0; k < 80; k++) { const r = 0.1 * k, a = k * 2.4; it.pos = [start[0] + r * Math.cos(a), start[1] + r * Math.sin(a)]; if (free()) return; }
    it.pos = start;
  }

  setMode(m) { this.mode = m; if (m !== 'measure') this.measure = null; }

  viewPreset(name) {
    const b = this.bounds, cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2;
    const W = b.x1 - b.x0, D = b.z1 - b.z0;
    this.controls.target.set(cx, 0.6, cz);
    if (name === 'top') this.camera.position.set(cx, Math.max(W, D) * 1.25, cz + 0.01);
    else if (name === 'eye') this.camera.position.set(b.x0 + 0.3, 1.55, b.z0 + 0.3);
    else this.camera.position.set(b.x0 - W * 0.15, Math.max(2.4, Math.max(W, D) * 0.6), b.z0 - D * 0.15);
    this.controls.update();
  }

  pushHistory() { this.history.push(this.exportState()); if (this.history.length > 40) this.history.shift(); }
  undo() { const h = this.history.pop(); if (!h) return false; this.importState(h); return true; }
  resetAll() {
    this.pushHistory();
    this.items = this.items.filter((i) => { if (i.kind === 'box') { this.scene.remove(i.mesh); this.scene.remove(i.proxy); return false; } return true; });
    for (const it of this.items) { it.pos = [it.home.x, it.home.z]; it.y = it.home.y; it.yaw = it.home.yaw; it.hidden = false; it.vel = [0, 0]; it.vy = 0; }
    this.select(null);
  }
  hide(it) { this.pushHistory(); if (it.kind === 'box') { this.scene.remove(it.mesh); this.scene.remove(it.proxy); this.items = this.items.filter((x) => x !== it); } else it.hidden = true; this.select(null); this.onChange('hide'); }

  exportState() {
    return {
      items: this.items.filter((i) => i.kind === 'scan').map((i) => ({ id: i.id, pos: [...i.pos], y: i.y, yaw: i.yaw, hidden: i.hidden, label: i.label })),
      boxes: this.items.filter((i) => i.kind === 'box').map((i) => ({ id: i.id, name: i.label, w: i.w * 100, d: i.d * 100, h: i.h * 100, color: i.color, pos: [...i.pos], y: i.y, yaw: i.yaw })),
    };
  }
  importState(st, k = 1) {
    if (!st) return;
    for (const s of st.items || []) { const it = this.items.find((i) => i.id === s.id); if (it) Object.assign(it, { pos: s.pos.map((v) => v * k), y: s.y * k, yaw: s.yaw, hidden: s.hidden, label: s.label || it.label, vel: [0, 0], vy: 0 }); }
    for (const it of this.items.filter((i) => i.kind === 'box')) { this.scene.remove(it.mesh); this.scene.remove(it.proxy); }
    this.items = this.items.filter((i) => i.kind !== 'box');
    for (const bx of st.boxes || []) { const it = this.addBox(bx); Object.assign(it, { id: bx.id, pos: bx.pos.map((v) => v * k), y: bx.y * k, yaw: bx.yaw }); }
    this.select(null);
  }
  snapshot() { this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL('image/jpeg', 0.92); }
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const fmt = (m) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(2)} m`);
export { applyTransform };
