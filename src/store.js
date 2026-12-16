// IndexedDB persistence for rooms (photos, cut-outs, layout).
import { Room, makeCanvas, Camera, completeOccluded } from './scene.js';

const DB = 'room-rearrange', STORE = 'rooms';
function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('scans')) db.createObjectStore('scans', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn, store = STORE) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = () => rej(t.error);
  });
}
const toBlob = (c, type = 'image/png', q) => new Promise((r) => c.toBlob(r, type, q));
async function fromBlob(b) {
  const bmp = await createImageBitmap(b);
  const c = makeCanvas(bmp.width, bmp.height);
  c.getContext('2d').drawImage(bmp, 0, 0);
  return c;
}

export async function saveRoom(room) {
  const items = [];
  for (const it of room.items) {
    const { sprite, _alpha, mask, fill, fillMask, ...rest } = it;
    items.push({ ...JSON.parse(JSON.stringify(rest)), mask, spriteBlob: sprite ? await toBlob(sprite) : null });
  }
  const rec = {
    id: room.id, name: room.name, updated: Date.now(), w: room.w, h: room.h,
    image: await toBlob(room.image, 'image/jpeg', 0.9), background: await toBlob(room.background, 'image/jpeg', 0.9),
    thumb: await toBlob(thumb(room), 'image/jpeg', 0.8),
    floor: room.floor, camera: room.camera.toJSON(), bounds: room.bounds, items,
    disp: room.disp || null, credit: room.credit || null, calibSource: room.calibSource || null,
  };
  await tx('readwrite', (s) => s.put(rec));
}

function thumb(room) {
  const s = 240 / Math.max(room.w, room.h);
  const c = makeCanvas(Math.round(room.w * s), Math.round(room.h * s));
  c.getContext('2d').drawImage(room.image, 0, 0, c.width, c.height);
  return c;
}

export async function listRooms() {
  const all = await tx('readonly', (s) => s.getAll());
  return (all || []).map((r) => ({ id: r.id, name: r.name, updated: r.updated, thumb: r.thumb })).sort((a, b) => b.updated - a.updated);
}

export async function loadRoom(id) {
  const r = await tx('readonly', (s) => s.get(id));
  if (!r) return null;
  const items = [];
  for (const it of r.items) {
    const { spriteBlob, ...rest } = it;
    items.push({ ...rest, sprite: spriteBlob ? await fromBlob(spriteBlob) : null });
  }
  const room = new Room({
    id: r.id, name: r.name, w: r.w, h: r.h, image: await fromBlob(r.image), background: await fromBlob(r.background),
    floor: r.floor, camera: new Camera(r.camera), items, disp: r.disp || null, credit: r.credit || null,
  });
  room.calibSource = r.calibSource || null;
  room.bounds = r.bounds;
  if (!room.bounds) room.computeBounds();
  room.rebuildShell();
  completeOccluded(room);
  return room;
}

export async function deleteRoom(id) { await tx('readwrite', (s) => s.delete(id)); }

// ---- 3D scans: the splat file plus the user's layout
export async function saveScan(rec) { await tx('readwrite', (s) => s.put({ ...rec, updated: Date.now() }), 'scans'); }
export async function loadScan(id) { return tx('readonly', (s) => s.get(id), 'scans'); }
export async function deleteScan(id) { await tx('readwrite', (s) => s.delete(id), 'scans'); }
export async function listScans() {
  const all = await tx('readonly', (s) => s.getAll(), 'scans');
  return (all || []).map((r) => ({ id: r.id, name: r.name, updated: r.updated, thumb: r.thumb, is3d: true })).sort((a, b) => b.updated - a.updated);
}

// ---- videos sent to KIRI, kept so a failed scan can be retried or saved (separate DB, no migration)
function vdb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('room-rearrange-videos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('videos');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function vtx(mode, fn) {
  const db = await vdb();
  return new Promise((res, rej) => {
    const t = db.transaction('videos', mode); const q = fn(t.objectStore('videos'));
    t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
  });
}
export const saveVideo = (key, file) => vtx('readwrite', (s) => s.put(file, key));
export const loadVideo = (key) => vtx('readonly', (s) => s.get(key));
export const deleteVideo = (key) => vtx('readwrite', (s) => s.delete(key));
