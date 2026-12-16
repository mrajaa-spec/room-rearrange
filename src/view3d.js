// Real 3D view of a photographed room.
//
// The photo is laid over the room's recovered geometry (floor plane + walls, see
// shell.js) and every cut-out item is a textured relief standing in the room (see
// relief.js). From the photo's own viewpoint the picture is reproduced exactly; the
// view can then orbit, rise to a plan view and zoom, and furniture moves through real
// space with correct perspective, occlusion and contact shadows.
import * as THREE from 'three';
import { buildRelief, homeBox } from './relief.js';
import { rayDir } from './shell.js';

const V = (p) => new THREE.Vector3(p[0], p[1], -p[2]);
const R = (v) => [v.x, v.y, -v.z];
const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const fmtLen = (m) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(2)} m`);

const VERT = /* glsl */ `
  attribute vec3 ph;
  varying vec3 vPh;
  void main() { vPh = ph; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
// ph = (u*z, v*z, z) in photo pixels: dividing after interpolation gives the exact photo pixel for
// every point of a flat triangle, whatever the current viewpoint.
const FRAG_BG = /* glsl */ `
  uniform sampler2D map; uniform vec2 size;
  varying vec3 vPh;
  void main() {
    vec2 uv = vPh.xy / vPh.z / size;
    vec2 over = max(vec2(0.0), max(-uv, uv - 1.0));
    float o = max(over.x, over.y);
    vec2 m = clamp(uv, 0.004, 0.996);
    vec4 c = texture2D(map, vec2(m.x, 1.0 - m.y), o > 0.0 ? 2.0 + 14.0 * o : 0.0);
    // beyond the edge of the photo nothing was seen: continue the last colours, soft and dim
    c.rgb *= mix(1.0, 0.25, smoothstep(0.0, 0.35, o));
    gl_FragColor = vec4(c.rgb, 1.0);
    #include <colorspace_fragment>
  }`;
const FRAG_ITEM = /* glsl */ `
  uniform sampler2D map; uniform vec4 rect; uniform float cut; uniform float shade;
  varying vec3 vPh;
  void main() {
    vec2 uv = (vPh.xy / vPh.z - rect.xy) / rect.zw;
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) discard;
    vec4 c = texture2D(map, vec2(uv.x, 1.0 - uv.y));
    float a = clamp((c.a - cut) / max(fwidth(c.a), 1e-4) + 0.5, 0.0, 1.0);
    if (a < 0.02) discard;
    gl_FragColor = vec4(c.rgb * shade, a);
    #include <colorspace_fragment>
  }`;

let shadowTex = null;
function getShadowTex() {
  if (shadowTex) return shadowTex;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  g.filter = 'blur(13px)'; g.fillStyle = '#000';
  g.beginPath(); g.roundRect(26, 26, 76, 76, 14); g.fill();
  shadowTex = new THREE.CanvasTexture(c);
  return shadowTex;
}

export class RoomView {
  constructor(host, { onFrame } = {}) {
    this.host = host; this.onFrame = onFrame || (() => {});
    const renderer = (this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false }));
    renderer.setClearColor(0x05070d, 1);
    this.canvas = renderer.domElement; this.canvas.id = 'view';
    host.appendChild(this.canvas);
    this.labels = document.createElement('div'); this.labels.className = 'labels3d'; host.appendChild(this.labels);
    this.scene = new THREE.Scene();
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8172, 2.4));
    const sun = new THREE.DirectionalLight(0xffffff, 1.3); sun.position.set(1.5, 4, 2); this.scene.add(sun);
    this.cam = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
    this.photoCam = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
    this.raycaster = new THREE.Raycaster();
    this.root = new THREE.Group(); this.scene.add(this.root);
    this.overlay = new THREE.Group(); this.scene.add(this.overlay);
    this.view = { mode: 'photo', yaw: 0, pitch: 0, zoom: 1, ox: 0.5, oy: 0.5 };
    this.anim = null; this.room = null; this.meshes = new Map(); this.pills = [];
    this._ro = new ResizeObserver(() => { this.resize(); this.render(); });
    this._ro.observe(host);
  }

  // ------------------------------------------------------------------ build
  setRoom(room) {
    this.room = room;
    this.view = { mode: 'photo', yaw: 0, pitch: 0, zoom: 1, ox: 0.5, oy: 0.5 };
    this.anim = null;
    this.rebuild();
    this.resize();
    this.applyView();
  }

  rebuild() {
    const room = this.room; if (!room) return;
    this._ver = room.version; this._bg = room.background; this._n = room.items.length;
    for (const o of [...this.root.children]) { this.root.remove(o); o.traverse((x) => { x.geometry && x.geometry.dispose(); if (x.material) { x.material.map && x.material.map !== shadowTex && x.material.map.dispose(); x.material.uniforms && x.material.uniforms.map && x.material.uniforms.map.value.dispose(); x.material.dispose(); } }); }
    this.meshes.clear();
    if (this.bgTex) for (const t of this.bgTex) t.dispose();
    const c = room.camera, { w, h } = room;
    if (!room.shell) room.rebuildShell();
    // the photo's own camera
    const ax = (i) => new THREE.Vector3(c.X[i], c.U[i], -c.F[i]);
    const m = new THREE.Matrix4().makeBasis(ax(0), ax(1).negate(), ax(2).negate());
    const pc = this.photoCam;
    pc.fov = (2 * Math.atan(h / 2 / c.f)) / DEG; pc.aspect = w / h; pc.position.set(0, c.h, 0); pc.quaternion.setFromRotationMatrix(m);
    pc.updateProjectionMatrix(); pc.updateMatrixWorld(true);
    // orbit pivot: the floor in the middle of the view
    const mid = room.shell.pointPx(w / 2, h * 0.58);
    const k = Math.min(1, 5 / Math.max(1e-6, Math.hypot(mid.p[0], mid.p[2]))) * (mid.kind === 'floor' ? 1 : 0.7);
    this.pivot = V([mid.p[0] * k, 0, mid.p[2] * k]);
    this.buildBackground();
    for (const it of room.items) this.addItem(it);
    this.buildGrid();
    this.sync();
  }

  buildBackground() {
    const room = this.room, sh = room.shell, c = room.camera, { w, h } = room;
    const EX = 0.6, u0 = -EX * w, u1 = (1 + EX) * w, v0 = -0.45 * h, v1 = (1 + EX) * h;
    const nx = 150, ny = 130;
    const pos = new Float32Array(nx * ny * 3), ph = new Float32Array(nx * ny * 3);
    const floorR = (u, v) => { const d = rayDir(c, u, v); if (d[1] >= 0) return Infinity; const t = c.h / -d[1]; return t * Math.hypot(d[0], d[2]) - sh.radiusAt(Math.atan2(d[0], d[2])); };
    for (let i = 0; i < nx; i++) {
      const u = u0 + ((u1 - u0) * i) / (nx - 1);
      const vs = new Float32Array(ny);
      for (let j = 0; j < ny; j++) vs[j] = v0 + ((v1 - v0) * j) / (ny - 1);
      // put one row of vertices exactly on the crease where the floor meets the wall
      if (floorR(u, v1) < 0) {
        let a = v0, b = v1;
        for (let q = 0; q < 28; q++) { const mm = (a + b) / 2; if (floorR(u, mm) < 0) b = mm; else a = mm; }
        const j = clamp(Math.round(((b - v0) / (v1 - v0)) * (ny - 1)), 1, ny - 2);
        vs[j] = b;
      }
      for (let j = 0; j < ny; j++) {
        const k = j * nx + i, q = sh.pointPx(u, vs[j]);
        const t = Math.min(q.t, 60);
        pos[k * 3] = q.d[0] * t; pos[k * 3 + 1] = c.h + q.d[1] * t; pos[k * 3 + 2] = -q.d[2] * t;
        ph[k * 3] = u * t; ph[k * 3 + 1] = vs[j] * t; ph[k * 3 + 2] = t;
      }
    }
    const index = [];
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i; index.push(a, a + nx, a + 1, a + 1, a + nx, a + nx + 1); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('ph', new THREE.BufferAttribute(ph, 3)); geo.setIndex(index);
    const mk = (cv) => { const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = this.renderer.capabilities.getMaxAnisotropy(); return t; };
    const tex = mk(room.background);
    this.bgTex = [tex, room.image === room.background ? tex : mk(room.image)];
        const mat = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG_BG, uniforms: { map: { value: tex }, size: { value: new THREE.Vector2(w, h) } }, side: THREE.DoubleSide });
    this.bg = new THREE.Mesh(geo, mat); this.bg.frustumCulled = false;
    this.root.add(this.bg);
  }

  addItem(it) {
    const room = this.room;
    const g = new THREE.Group(); g.userData.item = it;
    const rec = { group: g, it };
    if (it.kind === 'box') {
      const { w, d, h } = it.dims;
      const col = new THREE.Color(it.color || '#8899aa');
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color: col }));
      mesh.position.y = h / 2; mesh.userData.item = it;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 }));
      edges.position.y = h / 2;
      g.add(mesh, edges); rec.pick = [mesh]; rec.dims = `${w},${d},${h}`;
    } else {
      const tex = new THREE.CanvasTexture(it.sprite);
      tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
      const sb = it.spriteBox;
      const mat = new THREE.ShaderMaterial({
        vertexShader: VERT, fragmentShader: FRAG_ITEM, side: THREE.DoubleSide, alphaToCoverage: true,
        uniforms: { map: { value: tex }, rect: { value: new THREE.Vector4(sb.x, sb.y, sb.w, sb.h) }, cut: { value: 0.3 }, shade: { value: 1 } },
      });
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat); mesh.userData.item = it; mesh.frustumCulled = false;
      g.add(mesh); rec.mesh = mesh; rec.pick = [mesh];
      if (it.mode === 'floor' && it.home) {
        // the sides nobody photographed: the same relief turned half-way round, tucked just inside
        const twin = new THREE.Mesh(mesh.geometry, mat.clone()); twin.material.uniforms.map.value = tex; twin.material.uniforms.shade.value = 0.82;
        twin.rotation.y = Math.PI; twin.scale.setScalar(0.975); twin.userData.item = it; twin.frustumCulled = false; twin.visible = false;
        g.add(twin); rec.twin = twin; rec.pick.push(twin);
      }
      if (it.fill) {
        const ft = new THREE.CanvasTexture(it.fill); ft.colorSpace = THREE.SRGBColorSpace; ft.generateMipmaps = false; ft.minFilter = THREE.LinearFilter;
        const fm = new THREE.Mesh(mesh.geometry, mat.clone()); fm.material.uniforms.map.value = ft; fm.material.uniforms.cut.value = 0.5; fm.material.uniforms.shade.value = 0.94;
        fm.material.polygonOffset = true; fm.material.polygonOffsetFactor = -2; fm.material.polygonOffsetUnits = -2;
        fm.frustumCulled = false; fm.visible = false; g.add(fm); rec.fill = fm;
      }
      this.reliefFor(rec);
    }
    if (it.mode === 'floor') {
      // drawn floor-plan block for the view from above
      const pm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: this.meanColor(it), transparent: true, opacity: it.kind === 'box' ? 0 : 0.92 }));
      pm.rotation.x = -Math.PI / 2; pm.userData.item = it; pm.userData.plan = true; pm.visible = false; rec.plan = pm; this.root.add(pm);
      const sm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: getShadowTex(), transparent: true, depthWrite: false, opacity: 0.4, color: 0x000000 }));
      sm.rotation.x = -Math.PI / 2; sm.renderOrder = 1; rec.shadow = sm; this.root.add(sm);
    }
    this.root.add(g);
    this.meshes.set(it.id, rec);
    return rec;
  }

  meanColor(it) {
    if (it.kind === 'box' || !it.sprite) return new THREE.Color(it.color || '#8899aa');
    const sp = it.sprite, d = sp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sp.width, sp.height).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) if (d[i + 3] > 200) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    return new THREE.Color().setRGB(r / (n || 1) / 255, g / (n || 1) / 255, b / (n || 1) / 255, THREE.SRGBColorSpace);
  }

  reliefFor(rec) {
    const it = rec.it, room = this.room;
    const off = it.mode === 'floor' ? [0, 0] : it.off2d || [0, 0];
    const r = buildRelief(room.camera, room.shell, it, room.disp, off);
    const n = r.nx * r.ny, pos = new Float32Array(n * 3), ph = new Float32Array(n * 3), uv = new Float32Array(n * 2);
    const sb = it.spriteBox;
    const o = it.mode === 'floor' && it.home ? homeBox(it).centre : [0, 0, 0];
    for (let k = 0; k < n; k++) {
      pos[k * 3] = r.pos[k * 3] - o[0]; pos[k * 3 + 1] = r.pos[k * 3 + 1] - o[1]; pos[k * 3 + 2] = -(r.pos[k * 3 + 2] - o[2]);
      const t = r.t[k];
      ph[k * 3] = r.px[k * 2] * t; ph[k * 3 + 1] = r.px[k * 2 + 1] * t; ph[k * 3 + 2] = t;
      uv[k * 2] = (r.px[k * 2] - sb.x) / sb.w; uv[k * 2 + 1] = (r.px[k * 2 + 1] - sb.y) / sb.h;
    }
    const geo = rec.mesh.geometry;
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('ph', new THREE.BufferAttribute(ph, 3)); geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(r.index); geo.computeBoundingSphere();
    rec.off = [...off];
  }

  buildGrid() {
    const room = this.room, b = room.bounds, sh = room.shell, pts = [];
    const seg = (x0, z0, x1, z1) => {
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 0.1));
      for (let i = 0; i < n; i++) {
        const ax = x0 + ((x1 - x0) * i) / n, az = z0 + ((z1 - z0) * i) / n, bx = x0 + ((x1 - x0) * (i + 1)) / n, bz = z0 + ((z1 - z0) * (i + 1)) / n;
        if (sh.inside(ax, az) > 0 && sh.inside(bx, bz) > 0) pts.push(ax, 0.004, -az, bx, 0.004, -bz);
      }
    };
    const X0 = Math.floor(b.x0 * 2) / 2 - 1, X1 = Math.ceil(b.x1 * 2) / 2 + 1, Z0 = 0.5, Z1 = Math.ceil(b.z1 * 2) / 2 + 1;
    for (let x = X0; x <= X1 + 1e-6; x += 0.5) seg(x, Z0, x, Z1);
    for (let z = Z0; z <= Z1 + 1e-6; z += 0.5) seg(X0, z, X1, z);
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.grid = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.6 }));
    this.grid.visible = false; this.grid.renderOrder = 1;
    this.root.add(this.grid);
  }

  // ------------------------------------------------------------------ per-frame state
  sync() {
    const room = this.room; if (!room) return;
    if (room.version !== this._ver || room.background !== this._bg) this.rebuild();
    for (const it of room.items) if (!this.meshes.has(it.id)) this.addItem(it);
    // untouched and seen from the photo's own spot: show exactly the photo, no guessed pixels
    const pristine = this.atPhoto && !this.anim && room.items.every((i) => !i.hidden && !room.isMoved(i) && !i.flipped && !(i.rot || 0));
    for (const [id, rec] of this.meshes) {
      const it = rec.it, g = rec.group;
      if (rec.fill) rec.fill.visible = !pristine;
      this.bg.material.uniforms.map.value = this.bgTex[pristine ? 1 : 0];
      if (!room.items.includes(it)) { this.root.remove(g); rec.shadow && this.root.remove(rec.shadow); rec.plan && this.root.remove(rec.plan); this.meshes.delete(id); continue; }
      const planView = this.view.mode === 'top' && !this.anim;
      g.visible = !it.hidden && !(planView && rec.plan && it.kind !== 'box');
      if (rec.plan) {
        rec.plan.visible = planView && !it.hidden && it.kind !== 'box';
        if (rec.plan.visible) { const f = room.footprint(it); rec.plan.position.set((f.x0 + f.x1) / 2, it.y + Math.min(it.dims.h, 2.2) + (room.isFlat(it) ? 0.002 : 0.004), -(f.z0 + f.z1) / 2); rec.plan.scale.set(f.x1 - f.x0, f.z1 - f.z0, 1); }
      }
      if (rec.shadow) rec.shadow.visible = false;
      if (it.hidden) continue;
      if (it.kind === 'box' && rec.dims !== `${it.dims.w},${it.dims.d},${it.dims.h}`) { this.root.remove(g); rec.shadow && this.root.remove(rec.shadow); rec.plan && this.root.remove(rec.plan); this.meshes.delete(id); this.addItem(it); continue; }
      if (it.mode !== 'floor') {
        const off = it.off2d || [0, 0];
        if (off[0] !== rec.off[0] || off[1] !== rec.off[1]) this.reliefFor(rec);
        rec.mesh.material.uniforms.cut.value = pristine ? 0.3 : 0.8;
        continue;
      }
      const [cx, cz] = room.centre(it);
      g.position.set(cx, it.y + (it.lift || 0), -cz);
      g.rotation.y = -(it.rot || 0) * DEG;
      g.scale.x = it.flipped ? -1 : 1;
      const moved = room.isMoved(it) || it.flipped || (it.rot || 0) !== 0;
      if (rec.mesh) rec.mesh.material.uniforms.cut.value = pristine ? 0.3 : 0.8;
      if (rec.twin) { rec.twin.visible = (it.rot || 0) !== 0; rec.twin.material.uniforms.cut.value = 0.8; }
      if (rec.shadow && (moved || it.kind === 'box') && !room.isFlat(it)) {
        const f = room.footprint(it), s = rec.shadow;
        s.visible = true;
        s.position.set((f.x0 + f.x1) / 2, it.y + 0.006, -(f.z0 + f.z1) / 2);
        s.scale.set((f.x1 - f.x0) * 1.55 + 0.1, (f.z1 - f.z0) * 1.55 + 0.1, 1);
        s.material.opacity = clamp(0.42 - (it.lift || 0) * 3, 0.12, 0.42);
      }
    }
    this.grid.visible = !!room.showGrid;
    this.syncOverlay();
  }

  syncOverlay() {
    const room = this.room, ov = this.overlay;
    for (const o of [...ov.children]) { ov.remove(o); o.geometry.dispose(); o.material.dispose(); }
    this.pillData = [];
    const line = (pts, color, dashed) => {
      const geo = new THREE.BufferGeometry().setFromPoints(pts.map(V));
      const mat = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 0.08, gapSize: 0.06, depthTest: false, transparent: true }) : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true });
      const l = new THREE.Line(geo, mat); if (dashed) l.computeLineDistances(); l.renderOrder = 10; ov.add(l); return l;
    };
    const sel = room.selected;
    if (sel && !sel.hidden && sel.mode === 'floor') {
      const f = room.footprint(sel), y = sel.y + 0.012;
      const P = [[f.x0, y, f.z0], [f.x1, y, f.z0], [f.x1, y, f.z1], [f.x0, y, f.z1]];
      line([...P, P[0]], 0x38bdf8, true);
      const fill = new THREE.Mesh(new THREE.BufferGeometry().setFromPoints(P.map(V)), new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide }));
      fill.geometry.setIndex([0, 1, 2, 0, 2, 3]); fill.renderOrder = 9; ov.add(fill);
      if (room.showDims !== false) {
        const d = sel.dims;
        this.pillData.push({ p: [(f.x0 + f.x1) / 2, sel.y + d.h + 0.12, (f.z0 + f.z1) / 2], text: `${Math.round(d.w * 100)} × ${Math.round(d.d * 100)} × ${Math.round(d.h * 100)} cm`, cls: '' });
      }
    }
    if (this.view.mode === 'top') {
      for (const it of room.items) {
        if (it.hidden || it.mode !== 'floor' || it === sel) continue;
        const f = room.footprint(it);
        this.pillData.push({ p: [(f.x0 + f.x1) / 2, it.y + it.dims.h, (f.z0 + f.z1) / 2], text: `${it.label} ${Math.round((f.x1 - f.x0) * 100)}×${Math.round((f.z1 - f.z0) * 100)}`, cls: 'plan' });
      }
    }
    if (room.drag && room.drag.item.mode === 'floor') {
      for (const g of room.gaps(room.drag.item)) {
        line([g.a, g.b], 0xfbbf24, true);
        this.pillData.push({ p: [(g.a[0] + g.b[0]) / 2, g.a[1], (g.a[2] + g.b[2]) / 2], text: fmtLen(g.d), cls: 'gap' });
      }
    }
    const ms = room.measure;
    if (ms) {
      for (const p of [ms.a, ms.b]) {
        if (!p) continue;
        const dot = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), new THREE.MeshBasicMaterial({ color: 0xf472b6, depthTest: false, transparent: true }));
        dot.position.copy(V(p)); dot.renderOrder = 11; ov.add(dot);
      }
      if (ms.a && ms.b) {
        line([ms.a, ms.b], 0xf472b6, false);
        this.pillData.push({ p: ms.a.map((v, i) => (v + ms.b[i]) / 2), text: fmtLen(Math.hypot(...ms.a.map((v, i) => v - ms.b[i]))), cls: 'measure' });
      }
    }
  }

  // ------------------------------------------------------------------ camera
  resize() {
    const room = this.room, host = this.host;
    if (!room || !host.clientWidth) return;
    const W = host.clientWidth, H = host.clientHeight, a = room.w / room.h;
    let cw = W, ch = W / a;
    if (ch > H) { ch = H; cw = H * a; }
    cw = Math.max(1, Math.round(cw)); ch = Math.max(1, Math.round(ch));
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(cw, ch);
    this.labels.style.width = cw + 'px'; this.labels.style.height = ch + 'px';
    this.css = [cw, ch];
    this.applyView();
  }

  pose(v) {
    if (v.mode === 'top') {
      const b = this.room.bounds, sh = this.room.shell;
      // frame the part of the floor the photo shows
      const far = Math.min(b.z1, 9), cx = (b.x0 + b.x1) / 2, cz = far / 2;
      const span = Math.max((b.x1 - b.x0) / this.cam.aspect, far) * 1.12;
      void sh;
      // a long lens from high up: close to a drawn floor plan, walls nearly edge-on
      const fov = 16, hgt = span / 2 / Math.tan((fov * DEG) / 2);
      const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)));
      return { pos: new THREE.Vector3(cx, hgt, -cz), quat: q, fov };
    }
    const pc = this.photoCam, off = pc.position.clone().sub(this.pivot);
    const axis = new THREE.Vector3().crossVectors(off, new THREE.Vector3(0, 1, 0)).normalize();
    const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), v.yaw * DEG).multiply(new THREE.Quaternion().setFromAxisAngle(axis, v.pitch * DEG));
    return { pos: this.pivot.clone().add(off.applyQuaternion(rot)), quat: rot.multiply(pc.quaternion), fov: pc.fov };
  }

  applyView() {
    if (!this.room || !this.css) return;
    const cam = this.cam, v = this.view;
    cam.aspect = this.room.w / this.room.h;
    let p = this.pose(v);
    if (this.anim) {
      const t = clamp((performance.now() - this.anim.t0) / this.anim.dur, 0, 1), e = t * t * (3 - 2 * t);
      p = { pos: this.anim.pos.clone().lerp(p.pos, e), quat: this.anim.quat.clone().slerp(p.quat, e), fov: this.anim.fov + (p.fov - this.anim.fov) * e };
      if (t >= 1) this.anim = null;
    }
    cam.position.copy(p.pos); cam.quaternion.copy(p.quat); cam.fov = p.fov;
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2()), z = v.zoom;
    if (z > 1.001) {
      const w = size.x / z, h = size.y / z;
      v.ox = clamp(v.ox, 0.5 / z, 1 - 0.5 / z); v.oy = clamp(v.oy, 0.5 / z, 1 - 0.5 / z);
      cam.setViewOffset(size.x, size.y, v.ox * size.x - w / 2, v.oy * size.y - h / 2, w, h);
    } else { v.zoom = 1; v.ox = v.oy = 0.5; cam.clearViewOffset(); }
    cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
  }

  /** Smoothly go to the exact photo viewpoint ('photo') or a plan view from above ('top'). */
  setView(mode) {
    this.anim = { pos: this.cam.position.clone(), quat: this.cam.quaternion.clone(), fov: this.cam.fov, t0: performance.now(), dur: 450 };
    this.view = { mode, yaw: 0, pitch: 0, zoom: 1, ox: 0.5, oy: 0.5 };
  }
  get busy() { return !!this.anim; }
  get atPhoto() { const v = this.view; return v.mode === 'photo' && !v.yaw && !v.pitch && v.zoom === 1; }

  /** Look around: degrees of swing sideways / upwards about the middle of the floor. */
  orbitBy(dyaw, dpitch) {
    const v = this.view;
    if (v.mode !== 'photo') return;
    // stay inside the room and above the floor
    const ok = () => { const p = this.pose(v).pos; return p.y > 0.3 && this.room.shell.inside(p.x, -p.z) > 0.15; };
    const y0 = v.yaw, p0 = v.pitch;
    v.yaw = clamp(y0 + dyaw, -50, 50); if (!ok()) v.yaw = y0;
    v.pitch = clamp(p0 + dpitch, -8, 42); if (!ok()) v.pitch = p0;
  }
  /** Zoom by factor f about a point given in CSS pixels of the canvas. */
  zoomAt(f, x, y) {
    const v = this.view, [cw, ch] = this.css, z0 = v.zoom, z1 = clamp(z0 * f, 1, 6);
    // keep the point under the fingers fixed
    const nx = x / cw, ny = y / ch, fx = v.ox + (nx - 0.5) / z0, fy = v.oy + (ny - 0.5) / z0;
    v.zoom = z1; v.ox = fx - (nx - 0.5) / z1; v.oy = fy - (ny - 0.5) / z1;
  }
  panBy(dx, dy) { const v = this.view, [cw, ch] = this.css; v.ox -= dx / cw / v.zoom; v.oy -= dy / ch / v.zoom; }

  // ------------------------------------------------------------------ picking
  ndc(clientX, clientY) { const r = this.canvas.getBoundingClientRect(); return new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1)); }
  castRay(clientX, clientY) { this.raycaster.setFromCamera(this.ndc(clientX, clientY), this.cam); return this.raycaster.ray; }
  alphaAt(it, uv) {
    const sp = it.sprite;
    if (!it._alpha) it._alpha = sp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sp.width, sp.height).data;
    const x = Math.round(uv.x * (sp.width - 1)), y = Math.round(uv.y * (sp.height - 1));
    if (x < 0 || y < 0 || x >= sp.width || y >= sp.height) return 0;
    return it._alpha[(y * sp.width + x) * 4 + 3];
  }
  hits(clientX, clientY) {
    this.castRay(clientX, clientY);
    const list = [];
    for (const rec of this.meshes.values()) if (!rec.it.hidden) { if (rec.plan && rec.plan.visible) list.push(rec.plan); else if (rec.group.visible) for (const m of rec.pick) if (m.visible) list.push(m); }
    return this.raycaster.intersectObjects(list, false).filter((h) => h.object.userData.plan || h.object.userData.item.kind === 'box' || (h.uv && this.alphaAt(h.object.userData.item, h.uv) > 100));
  }
  /** Item under the pointer (with a little slack for small things), or null. */
  pick(clientX, clientY) {
    for (const [dx, dy] of [[0, 0], [7, 0], [-7, 0], [0, 7], [0, -7]]) { const h = this.hits(clientX + dx, clientY + dy)[0]; if (h) return h.object.userData.item; }
    return null;
  }
  /** World [x, z] where the pointer's ray crosses the horizontal plane at height y. */
  floorPoint(clientX, clientY, y = 0) {
    const ray = this.castRay(clientX, clientY);
    if (Math.abs(ray.direction.y) < 1e-6) return null;
    const t = (y - ray.origin.y) / ray.direction.y;
    if (t <= 0 || t > 80) return null;
    return [ray.origin.x + ray.direction.x * t, -(ray.origin.z + ray.direction.z * t)];
  }
  /** World [x, y, z] of whatever is under the pointer: furniture, floor or wall. */
  surfacePoint(clientX, clientY) {
    const a = this.hits(clientX, clientY)[0];
    this.castRay(clientX, clientY);
    const b = this.raycaster.intersectObject(this.bg, false)[0];
    const h = a && (!b || a.distance < b.distance) ? a : b;
    return h ? R(h.point) : null;
  }
  /** Photo pixel [u, v] of the wall/floor point under the pointer. */
  photoPx(clientX, clientY) {
    this.castRay(clientX, clientY);
    const b = this.raycaster.intersectObject(this.bg, false)[0];
    if (!b) return null;
    const q = this.room.camera.project(R(b.point));
    return q[2] > 0 ? [q[0], q[1]] : null;
  }
  /** Canvas CSS pixel of a world point (for tests and labels). */
  toScreen(p) { const q = V(p).project(this.cam); return [((q.x + 1) / 2) * this.css[0], ((1 - q.y) / 2) * this.css[1], q.z]; }
  toClient(p) { const s = this.toScreen(p), r = this.canvas.getBoundingClientRect(); return [r.left + s[0], r.top + s[1]]; }

  // ------------------------------------------------------------------ draw
  render() {
    if (!this.room || !this.css) return;
    const moving = !!this.anim;
    this.sync();
    this.applyView();
    if (moving && !this.anim) this.sync(); // the view just arrived: switch to what belongs to it
    this.renderer.render(this.scene, this.cam);
    const data = this.pillData || [];
    while (this.pills.length < data.length) { const d = document.createElement('div'); this.labels.appendChild(d); this.pills.push(d); }
    this.pills.forEach((el, i) => {
      const d = data[i];
      if (!d) { el.hidden = true; return; }
      const s = this.toScreen(d.p);
      el.hidden = s[2] > 1; el.className = 'pill3d ' + d.cls; el.textContent = d.text;
      el.style.left = clamp(s[0], 40, this.css[0] - 40) + 'px'; el.style.top = clamp(s[1], 14, this.css[1] - 14) + 'px';
    });
    this.onFrame();
  }

  /** JPEG of the current view, with the measurement labels drawn in. */
  snapshot() {
    this.render();
    const src = this.canvas, c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
    const g = c.getContext('2d'); g.drawImage(src, 0, 0);
    const k = src.width / this.css[0];
    g.font = `600 ${13 * k}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    for (const d of this.pillData || []) {
      const s = this.toScreen(d.p); if (s[2] > 1) continue;
      const tw = g.measureText(d.text).width + 16 * k, th = 22 * k, x = s[0] * k, y = s[1] * k;
      g.fillStyle = d.cls === 'gap' ? '#fbbf24' : d.cls === 'measure' ? '#f472b6' : 'rgba(15,23,42,0.88)';
      g.beginPath(); g.roundRect(x - tw / 2, y - th / 2, tw, th, th / 2); g.fill();
      g.fillStyle = d.cls ? '#111' : '#fff'; g.fillText(d.text, x, y + k);
    }
    return c.toDataURL('image/jpeg', 0.92);
  }
}
