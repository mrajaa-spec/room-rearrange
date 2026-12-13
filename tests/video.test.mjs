// Video prep for KIRI: any recording (WebM, VP9-in-MP4, 4K) becomes a progressive H.264 MP4 within 1920x1080.
import { chromium } from 'playwright';
import { spawn } from 'child_process';
const srv = spawn('npx', ['vite', 'preview', '--port', '4190', '--strictPort', '--bypass-lock'], { cwd: '/home/user/room-rearrange', detached: true });
await new Promise(r => setTimeout(r, 5000));
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-gl=swiftshader','--enable-unsafe-swiftshader'] });
const p = await b.newPage();
await p.goto('http://localhost:4190/');
const r = await p.evaluate(async () => {
  const res = {};
  for (const [w,h,mime] of [[1080,1920,'video/webm;codecs=vp8'],[2160,3840,'video/mp4;codecs=avc1'],[1280,720,'video/mp4']]) {
    if (!MediaRecorder.isTypeSupported(mime)) { res[mime+w] = 'unsupported'; continue; }
    const c = document.createElement('canvas'); c.width=w; c.height=h; const ctx=c.getContext('2d');
    const st = c.captureStream(30); const rec = new MediaRecorder(st,{mimeType:mime}); const ch=[]; rec.ondataavailable=e=>ch.push(e.data);
    rec.start(500); const t0=performance.now();
    await new Promise(done => { const f=()=>{ const t=(performance.now()-t0)/1000; ctx.fillStyle=`hsl(${t*90},60%,50%)`; ctx.fillRect(0,0,w,h); ctx.fillStyle='#fff'; ctx.fillRect((t*300)%w,h/3,200,200); if(t<3) requestAnimationFrame(f); else done(); }; f(); });
    rec.stop(); await new Promise(r=>rec.onstop=r);
    const file = new File(ch,'t.'+(mime.includes('mp4')?'mp4':'webm'),{type:mime});
    try { const o = await window.__rrVideo.prepareForKiri(file); res[mime+w] = { converted:o.converted, info:o.info, problems: window.__rrVideo.problems(o.info), type:o.file.type, head: Array.from(new Uint8Array(await o.file.slice(0,12).arrayBuffer())).map(x=>x.toString(16)).join(' ') };
      if (o.converted) { const v=document.createElement('video'); v.src=URL.createObjectURL(o.file); await new Promise(r=>v.onloadedmetadata=r); res[mime+w].reread=[v.videoWidth,v.videoHeight,v.duration]; }
    } catch(e) { res[mime+w] = 'ERR '+e.message; }
  }
  return res;
});
let fail = 0;
for (const [k, v] of Object.entries(r)) {
  if (v === 'unsupported') { console.log('SKIP', k); continue; }
  const ok = v && v.converted && v.type === 'video/mp4' && v.head.includes('66 74 79 70') && v.reread && Math.max(v.reread[0], v.reread[1]) <= 1920 && Math.min(v.reread[0], v.reread[1]) <= 1080 && v.problems.length === 1;
  console.log(ok ? 'PASS' : 'FAIL', k, JSON.stringify(v && v.reread), v && v.info && v.info.codec);
  if (!ok) fail++;
}
console.log(fail ? 'FAILED' : 'ALL PASSED');
await b.close(); process.kill(-srv.pid);
process.exit(fail ? 1 : 0);
