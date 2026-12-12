import { makeSyntheticScan, SYN_TRUTH } from '../src/three/synthetic.js';
import { analyzeScan } from '../src/three/analyze.js';
const t0 = Date.now();
const scan = makeSyntheticScan();
const res = analyzeScan(scan);
console.log('splats', scan.n, 'ms', Date.now() - t0, 'scale', res.T.s.toFixed(3), 'expected', (1 / SYN_TRUTH.scanScale).toFixed(3), res.T.scaleSource);
console.log('bounds', JSON.stringify(res.bounds));
let fail = 0;
for (const o of res.objects) console.log('obj', o.indices.length, o.center.map((v) => v.toFixed(2)), 'w', o.w.toFixed(2), 'd', o.d.toFixed(2), 'h', o.h.toFixed(2), 'yaw', (o.yaw * 180 / Math.PI).toFixed(0));
if (res.objects.length !== SYN_TRUTH.items.length) { console.log('FAIL object count', res.objects.length); fail++; }
// purity: fraction of each object's splats from a single true item
for (const o of res.objects) {
  const counts = {}; for (const i of o.indices) counts[scan.labels[i]] = (counts[scan.labels[i]] || 0) + 1;
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const purity = best[1] / o.indices.length;
  const it = SYN_TRUTH.items[best[0]];
  if (!it) { console.log('FAIL object is not furniture', best); fail++; continue; }
  const sizeOk = Math.abs(o.h - it.h) / it.h < 0.1;
  const swap = Math.abs(o.w - it.w) > Math.abs(o.w - it.d);
  const [ww, dd] = swap ? [o.d, o.w] : [o.w, o.d];
  const wOk = Math.abs(ww - it.w) / it.w < 0.12 && Math.abs(dd - it.d) / it.d < 0.15;
  console.log(purity > 0.97 && sizeOk && wOk ? 'PASS' : 'FAIL', it.label, 'purity', purity.toFixed(3), 'w', ww.toFixed(2), '/', it.w, 'd', dd.toFixed(2), '/', it.d, 'h', o.h.toFixed(2), '/', it.h);
  if (!(purity > 0.97 && sizeOk && wOk)) fail++;
}
console.log(fail ? `${fail} FAILED` : 'ALL PASSED');
process.exit(fail ? 1 : 0);
