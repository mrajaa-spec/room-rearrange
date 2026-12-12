// In-app camera with a live level, recording phone tilt at the moment of capture.
import { upFromDeviceOrientation, pitchRollFromUp } from './geometry.js';

let stream = null, orient = null, listening = false;

function onOrient(e) { if (e.beta != null) orient = { beta: e.beta, gamma: e.gamma }; }
const screenAngle = () => (screen.orientation && screen.orientation.angle) || window.orientation || 0;

/** Must be called from a user gesture (iOS permission prompt). */
export async function requestOrientation() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') return false;
    }
  } catch { return false; }
  if (!listening) { window.addEventListener('deviceorientation', onOrient); listening = true; }
  return true;
}

export function currentTilt() {
  if (!orient) return null;
  const up = upFromDeviceOrientation(orient.beta, orient.gamma, screenAngle());
  return { up, ...pitchRollFromUp(up) };
}

export async function startCamera(video) {
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false,
  });
  video.srcObject = stream;
  await video.play().catch(() => {});
  await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
}

export function stopCamera() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }

export function grabFrame(video) {
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  return { canvas: c, tilt: currentTilt() };
}
