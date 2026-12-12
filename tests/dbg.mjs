import { chromium } from 'playwright';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 1300, height: 1000 } });
await p.goto('http://localhost:4179/');
await p.click('#btn-demo'); await p.waitForSelector('#editor.active');
const r = await p.evaluate(() => { const r = window.__rr.room; const s = r.items.find(i => i.label === 'sofa'); const c = document.createElement('canvas'); c.width = r.w; c.height = r.h; const x = c.getContext('2d'); x.drawImage(r.image, 0, 0); x.globalAlpha = 0.8; x.fillStyle = 'red'; const m = s.mask; for (let y = 0; y < m.h; y++) for (let xx = 0; xx < m.w; xx++) if (m.data[y * m.w + xx]) x.fillRect(xx + m.x, y + m.y, 1, 1); return { url: c.toDataURL(), px: s.px, mb: s.maskBox }; });
console.log(JSON.stringify(r.px), JSON.stringify(r.mb));
const fs = await import('node:fs'); fs.writeFileSync('/tmp/sofa.png', Buffer.from(r.url.split(',')[1], 'base64'));
await b.close();
