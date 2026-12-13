// Guided walk-around video recording for 3D scanning (≤1080p, ≤3 min as KIRI requires).
let stream = null, rec = null, chunks = [], t0 = 0;

export async function startPreview(video) {
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 30 } }, audio: false,
  });
  video.srcObject = stream; await video.play().catch(() => {});
}

function pickMime() {
  // plain 'video/mp4' in Chrome means VP9-in-MP4, which KIRI's servers may not decode; ask for H.264 explicitly
  const opts = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.4d0028', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return opts.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

export function startRecording() {
  chunks = [];
  const mimeType = pickMime();
  rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 12_000_000 });
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.start(1000); t0 = Date.now();
  return mimeType;
}
export const elapsed = () => (rec && rec.state === 'recording' ? (Date.now() - t0) / 1000 : 0);

export function stopRecording() {
  return new Promise((res) => {
    if (!rec) return res(null);
    rec.onstop = () => {
      const type = rec.mimeType || 'video/mp4';
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      res(new File(chunks, `room-scan-${Date.now()}.${ext}`, { type }));
      rec = null;
    };
    rec.stop();
  });
}
export function stopPreview() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
