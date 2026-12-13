// Make a walk-around video safe for KIRI Engine before uploading it.
// KIRI only documents "at most 1920x1080 and 3 minutes" and reports a bare "Failed"
// otherwise, so every video is converted to a plain progressive H.264 MP4 inside
// those limits (phones record fragmented MP4/WebM, 4K, or rotation metadata).
import { Input, Output, Conversion, ALL_FORMATS, BlobSource, BufferTarget, Mp4OutputFormat, QUALITY_HIGH, canEncodeVideo } from 'mediabunny';

export const LIMITS = { long: 1920, short: 1080, maxSec: 180, minSec: 20 };

/** Read duration, display size, codec and container of a video file. */
export async function probe(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('No video track found in this file.');
    const duration = await input.computeDuration();
    return {
      duration, width: track.displayWidth, height: track.displayHeight, rotation: track.rotation,
      codec: track.codec, mime: await input.getMimeType().catch(() => file.type), size: file.size,
    };
  } finally { input.dispose?.(); }
}

/** Output size that fits the long side in 1920 and the short side in 1080, even numbers. */
export function fitSize(w, h) {
  const long = Math.max(w, h), short = Math.min(w, h);
  const s = Math.min(1, LIMITS.long / long, LIMITS.short / short);
  const even = (x) => Math.max(2, Math.round((x * s) / 2) * 2);
  return { width: even(w), height: even(h), scaled: s < 1 };
}

/** Problems that would make KIRI fail, in plain words. */
export function problems(info) {
  const out = [];
  if (info.duration < LIMITS.minSec) out.push(`The video is only ${Math.round(info.duration)} s long. KIRI needs a slow walk around the room, ideally 1 to 2 minutes.`);
  if (info.duration > LIMITS.maxSec) out.push(`The video is ${Math.round(info.duration)} s long; KIRI accepts at most 3 minutes.`);
  return out;
}

/**
 * Returns { file, info, converted } where file is an MP4 KIRI accepts.
 * onProgress(fraction). Falls back to the original file if this browser can't encode H.264.
 */
export async function prepareForKiri(file, onProgress) {
  const info = await probe(file);
  const size = fitSize(info.width, info.height);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const needsTranscode = info.codec !== 'avc' || size.scaled || info.rotation !== 0;
  if (needsTranscode && !(await canEncodeVideo('avc', { width: size.width, height: size.height }).catch(() => false))) {
    input.dispose?.();
    return { file, info, converted: false, note: 'This browser cannot convert video; sending the original.' };
  }
  const conv = await Conversion.init({
    input, output,
    video: {
      codec: 'avc', width: size.width, height: size.height, fit: 'contain',
      allowTransformationMetadata: false, // bake rotation into the pixels
      forceTranscode: needsTranscode, quality: QUALITY_HIGH, ...(needsTranscode ? { frameRate: 30 } : {}),
    },
    audio: { discard: true },
  });
  if (!conv.isValid) { input.dispose?.(); throw new Error('This video could not be read (' + conv.discardedTracks.map((d) => d.reason).join(', ') + ').'); }
  conv.onProgress = (p) => onProgress && onProgress(p);
  await conv.execute();
  input.dispose?.();
  const out = new File([target.buffer], file.name.replace(/\.\w+$/, '') + '-kiri.mp4', { type: 'video/mp4' });
  return { file: out, info: { ...info, outWidth: size.width, outHeight: size.height, outSize: out.size }, converted: true };
}
