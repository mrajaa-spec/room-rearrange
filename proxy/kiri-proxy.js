// Optional Cloudflare Worker that forwards the app's calls to KIRI Engine and adds CORS
// headers. Keeps your API key server-side: set it with `wrangler secret put KIRI_KEY`.
// Deploy: npx wrangler deploy proxy/kiri-proxy.js --name room-rearrange-kiri
// Then paste the worker URL into the app's Settings → "KIRI proxy URL" (leave the key empty there).
const ALLOWED_ORIGINS = ['https://mrajaa-spec.github.io', 'http://localhost:5173'];

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);
    let upstream;
    if (url.pathname === '/download') {
      const target = url.searchParams.get('url') || '';
      if (!/^https:\/\/[^/]*(kiriengine|amazonaws|aliyuncs|cloudfront)[^/]*\//.test(target)) return new Response('bad url', { status: 400, headers: cors });
      upstream = await fetch(target);
    } else if (url.pathname.startsWith('/api/v1/open/')) {
      const h = new Headers(req.headers);
      h.set('Authorization', `Bearer ${env.KIRI_KEY || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '')}`);
      h.delete('Origin');
      upstream = await fetch('https://api.kiriengine.app' + url.pathname + url.search, { method: req.method, headers: h, body: req.method === 'GET' ? undefined : req.body });
    } else return new Response('not found', { status: 404, headers: cors });
    const out = new Response(upstream.body, upstream);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
