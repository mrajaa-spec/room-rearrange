// Pinhole camera over a flat floor.
// Camera coords: x right, y down, z forward. World: origin on the floor directly
// below the camera, Y up, Z forward (horizontal), X right (horizontal).

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Up vector in camera coords from pitch (deg, + = looking down) and roll (deg, + = clockwise). */
export function upFromPitchRoll(pitchDeg, rollDeg = 0) {
  const p = (pitchDeg * Math.PI) / 180, r = (rollDeg * Math.PI) / 180;
  // Level camera: up = (0,-1,0). Looking down (p > 0) the optical axis points away
  // from up, so up gains a negative z component.
  const up = [0, -Math.cos(p), -Math.sin(p)];
  // roll about the optical axis (positive = image rotated clockwise)
  return [up[0] * Math.cos(r) - up[1] * Math.sin(r), up[0] * Math.sin(r) + up[1] * Math.cos(r), up[2]];
}

export function pitchRollFromUp(up) {
  const u = norm(up);
  const pitch = (Math.asin(Math.max(-1, Math.min(1, -u[2]))) * 180) / Math.PI;
  const roll = (Math.atan2(u[0], -u[1]) * 180) / Math.PI;
  return { pitch, roll };
}

/** World-up vector in rear-camera image coords from DeviceOrientation beta/gamma and screen angle. */
export function upFromDeviceOrientation(betaDeg, gammaDeg, screenAngle = 0) {
  const b = (betaDeg * Math.PI) / 180, g = (gammaDeg * Math.PI) / 180;
  const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b), uz = Math.cos(b) * Math.cos(g);
  const a = ((Math.round(screenAngle / 90) * 90) % 360 + 360) % 360;
  let ix, iy;
  if (a === 0) { ix = ux; iy = -uy; }
  else if (a === 90) { ix = -uy; iy = -ux; }
  else if (a === 180) { ix = -ux; iy = uy; }
  else { ix = uy; iy = ux; }
  return [ix, iy, -uz];
}

/** Focal length in pixels from a 35mm-equivalent focal length. */
export function focalPxFrom35mm(f35, width, height) {
  const diag = Math.hypot(width, height);
  return (f35 / 43.2666) * diag;
}

export class Camera {
  /** @param {{width:number,height:number,f:number,h:number,pitch:number,roll?:number}} o */
  constructor(o) {
    this.width = o.width; this.height = o.height;
    this.f = o.f; this.h = o.h; this.pitch = o.pitch; this.roll = o.roll || 0;
    // degrees the world's Z axis is turned (about vertical) away from the viewing direction, so that
    // X and Z run along the room's walls even when the photo was taken at an angle to them
    this.yaw = o.yaw || 0;
    // relative depth (Depth Anything disparity) -> metres: z = 1 / (dispScale * d); 0 = none
    this.dispScale = o.dispScale || 0;
    this.cx = o.width / 2; this.cy = o.height / 2;
    this.update();
  }
  clone(over = {}) {
    const o = { ...this.toJSON(), ...over };
    // disparity scale is calibrated against this camera's floor; any manual change invalidates it
    if (('h' in over && over.h !== this.h) || ('pitch' in over && over.pitch !== this.pitch) || ('roll' in over && over.roll !== this.roll)) {
      if (!('dispScale' in over)) o.dispScale = this.dispScale && over.h && over.pitch === undefined && over.roll === undefined ? this.dispScale * (this.h / over.h) : 0;
    }
    return new Camera(o);
  }
  toJSON() { return { width: this.width, height: this.height, f: this.f, h: this.h, pitch: this.pitch, roll: this.roll, yaw: this.yaw, dispScale: this.dispScale }; }
  /** Camera coords -> world (X right, Y up from floor, Z forward along the floor). */
  fromCam(c) { const { X, U, F, h } = this; return [dot(c, X), h + dot(c, U), dot(c, F)]; }
  update() {
    const U = norm(upFromPitchRoll(this.pitch, this.roll));
    // forward = optical axis projected onto the floor plane
    const z = [0, 0, 1];
    let F = [z[0] - dot(z, U) * U[0], z[1] - dot(z, U) * U[1], z[2] - dot(z, U) * U[2]];
    F = norm(F);
    let X = norm(cross(F, U));
    if (this.yaw) {
      const a = (this.yaw * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
      const F2 = [F[0] * c + X[0] * sn, F[1] * c + X[1] * sn, F[2] * c + X[2] * sn];
      X = [X[0] * c - F[0] * sn, X[1] * c - F[1] * sn, X[2] * c - F[2] * sn]; F = F2;
    }
    this.U = U; this.F = F; this.X = X;
    // horizon: image of points at infinity in the floor plane -> v where ray·U = 0
    return this;
  }
  /** World (X,Y,Z) -> camera coords */
  toCam([x, y, z]) {
    const { X, U, F, h } = this;
    const yy = y - h;
    return [x * X[0] + yy * U[0] + z * F[0], x * X[1] + yy * U[1] + z * F[1], x * X[2] + yy * U[2] + z * F[2]];
  }
  /** World -> pixel. Returns [u, v, depthAlongOpticalAxis]. */
  project(p) {
    const c = this.toCam(p);
    return [this.cx + (this.f * c[0]) / c[2], this.cy + (this.f * c[1]) / c[2], c[2]];
  }
  ray(u, v) { return [(u - this.cx) / this.f, (v - this.cy) / this.f, 1]; }
  /** Pixel -> point on horizontal plane at height y (default floor). null if above horizon. */
  unproject(u, v, y = 0) {
    const d = this.ray(u, v);
    const dY = dot(d, this.U);
    const dh = y - this.h; // need t*dY = dh
    if (Math.abs(dY) < 1e-9) return null;
    const t = dh / dY;
    if (t <= 0) return null;
    return [t * dot(d, this.X), y, t * dot(d, this.F)];
  }
  /** Height above the floor of the point seen at pixel row vTop, vertically above floor point (x,z). */
  heightAt(x, z, vTop) {
    const A = this.toCam([x, 0, z]);
    const U = this.U, f = this.f, k = vTop - this.cy;
    const den = k * U[2] - f * U[1];
    if (Math.abs(den) < 1e-9) return 0;
    return (f * A[1] - k * A[2]) / den;
  }
  /** v coordinate of the horizon at image column u (line). Returns two points spanning the image. */
  horizon() {
    // points at infinity along F rotated: direction vectors with dot(d,U)=0
    const pts = [];
    for (const ang of [-1.2, 1.2]) {
      const dir = [Math.sin(ang) * this.X[0] + Math.cos(ang) * this.F[0], Math.sin(ang) * this.X[1] + Math.cos(ang) * this.F[1], Math.sin(ang) * this.X[2] + Math.cos(ang) * this.F[2]];
      if (dir[2] <= 0) continue;
      pts.push([this.cx + (this.f * dir[0]) / dir[2], this.cy + (this.f * dir[1]) / dir[2]]);
    }
    return pts;
  }
  /** Set pitch so the horizon passes through image row v at the centre column. */
  setHorizonRow(v) {
    // Horizon above centre (v < cy) means looking down -> positive pitch.
    this.pitch = (Math.atan((this.cy - v) / this.f) * 180) / Math.PI;
    return this.update();
  }
  horizonRow() { return this.cy - Math.tan((this.pitch * Math.PI) / 180) * this.f; }
}

/**
 * Fit the floor plane to 3D points (camera coords) with RANSAC.
 * Returns {up (unit normal pointing toward camera side), h (camera height)} or null.
 */
export function fitFloorPlane(points, iters = 300, tol = 0.03) {
  const n = points.length;
  if (n < 50) return null;
  let best = null, bestCount = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let it = 0; it < iters; it++) {
    const a = points[(rnd() * n) | 0], b = points[(rnd() * n) | 0], c = points[(rnd() * n) | 0];
    let nrm = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    const l = Math.hypot(...nrm);
    if (l < 1e-9) continue;
    nrm = [nrm[0] / l, nrm[1] / l, nrm[2] / l];
    let d = -dot(nrm, a);
    // orient so the camera (origin) is on the positive side: dot(n,0)+d > 0
    if (d < 0) { nrm = nrm.map((x) => -x); d = -d; }
    // the floor normal must point roughly "up" in the image (-y)
    if (nrm[1] > -0.5) continue;
    const t = tol * d;
    let count = 0;
    for (let i = 0; i < n; i += 2) if (Math.abs(dot(nrm, points[i]) + d) < t) count++;
    if (count > bestCount) { bestCount = count; best = { up: nrm, h: d }; }
  }
  if (!best || bestCount < n * 0.15) return null;
  return best;
}

export { dot, norm, cross };

function median(a) { const s = Float64Array.from(a).sort(); return s.length ? s[s.length >> 1] : NaN; }

/** RANSAC the dominant near-vertical planes (walls) in a point cloud; returns unit normals. */
export function fitWallNormals(points, maxPlanes = 2, iters = 300, tol = 0.03) {
  let pts = points.slice();
  const normals = [];
  let seed = 777;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < maxPlanes && pts.length >= 60; k++) {
    let best = null, bestCount = 0;
    for (let it = 0; it < iters; it++) {
      const a = pts[(rnd() * pts.length) | 0], b = pts[(rnd() * pts.length) | 0], c = pts[(rnd() * pts.length) | 0];
      let n = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
      const l = Math.hypot(...n);
      if (l < 1e-9) continue;
      n = n.map((x) => x / l);
      if (Math.abs(n[1]) > 0.45) continue; // walls are roughly vertical in the image
      const d = -dot(n, a);
      if (Math.abs(d) < 0.3) continue; // planes through the camera are back-projection artefacts
      const t = tol * Math.abs(d);
      let count = 0;
      for (let i = 0; i < pts.length; i += 2) if (Math.abs(dot(n, pts[i]) + d) < t) count++;
      if (count > bestCount) { bestCount = count; best = { n, d }; }
    }
    if (!best || bestCount * 2 < pts.length * 0.25 || bestCount < 30) break;
    if (normals.some((m) => Math.abs(dot(m, best.n)) > 0.87)) break; // same wall again
    normals.push(best.n);
    const t = tol * Math.abs(best.d);
    pts = pts.filter((p) => Math.abs(dot(best.n, p) + best.d) >= t);
  }
  return normals;
}

/**
 * Camera up vector and height from metric depth samples of floor (and wall) pixels.
 * A thin strip of visible floor makes a direct plane fit unreliable, so the up vector
 * comes from the best-conditioned source: the floor plane if it is sane, else the
 * walls (which must be vertical), else the prior pitch. Height is the robust median
 * distance of floor points along that up vector.
 */
export function estimateCameraFromDepth(floorPts, wallPts, { pitch = 10, roll = 0 } = {}) {
  if (!floorPts || floorPts.length < 30) return null;
  const sane = (up) => { const pr = pitchRollFromUp(up); return pr.pitch > -15 && pr.pitch < 40 && Math.abs(pr.roll) < 15; };
  let up = null, how = 'prior';
  const fit = fitFloorPlane(floorPts, 600, 0.03);
  if (fit && sane(fit.up)) {
    // only trust the floor normal when the floor spans enough depth to pin down the tilt
    const zs = floorPts.map((p) => p[2]).sort((a, b) => a - b);
    const z10 = zs[(zs.length * 0.1) | 0], z90 = zs[(zs.length * 0.9) | 0];
    if (z90 / z10 > 1.8) { up = fit.up; how = 'floor'; }
  }
  if (!up && wallPts && wallPts.length >= 60) {
    const ns = fitWallNormals(wallPts);
    if (ns.length >= 2) {
      let u = norm(cross(ns[0], ns[1]));
      if (u[1] > 0) u = u.map((x) => -x);
      if (sane(u)) { up = u; how = 'walls'; }
    }
    if (!up && ns.length === 1) {
      const prior = upFromPitchRoll(pitch, roll);
      const n = ns[0];
      const k = dot(prior, n);
      const u = norm([prior[0] - k * n[0], prior[1] - k * n[1], prior[2] - k * n[2]]);
      if (sane(u)) { up = u; how = 'wall'; }
    }
  }
  if (!up) up = upFromPitchRoll(pitch, roll);
  const h = median(floorPts.map((p) => -dot(up, p)));
  if (!(h > 0.2 && h < 3)) return null;
  return { up, h, how };
}

/**
 * Scale for relative disparity so that z = 1 / (k * d) matches the floor geometry of `cam`.
 * floorDisp: [u, v, d, ...]. Uses the median ratio over floor pixels below the horizon.
 */
export function fitDisparityScale(cam, floorDisp) {
  if (!floorDisp || floorDisp.length < 90) return 0;
  const ks = [];
  for (let i = 0; i < floorDisp.length; i += 3) {
    const p = cam.unproject(floorDisp[i], floorDisp[i + 1], 0);
    if (!p) continue;
    const z = cam.toCam(p)[2];
    if (z > 0.2 && z < 15) ks.push(1 / (z * floorDisp[i + 2]));
  }
  if (ks.length < 30) return 0;
  return median(ks);
}
