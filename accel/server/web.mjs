// HTTP side: the page, its scripts and the auth routes. Everything here is plain request/response, so it is unit-tested
// against a real http server in web.test.mjs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
export const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'";
const IMMUTABLE = 'public, max-age=31536000, immutable';

// Cloudflare's Browser Cache TTL can override our headers and keep scripts in browsers for weeks, which left an iPad
// running a stale client.js. Scripts are therefore referenced by content hash: a changed file is a new URL.
const hashCache = new Map();
export function versioned(file) {
  const st = fs.statSync(file), c = hashCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c.v;
  const v = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
  hashCache.set(file, { mtime: st.mtimeMs, v });
  return v;
}

// opts: webDir (static files), vendorDir (SimpleWebAuthn bundle folder), base ('/fast'), authBase ('/fast/auth'), authHandler(req, res)
export function createWebHandler({ webDir, vendorDir, base, authBase, authHandler }) {
  const vendorFile = path.join(vendorDir, 'index.umd.min.js');
  const assets = { 'client.js': path.join(webDir, 'client.js'), 'lib.js': path.join(webDir, 'lib.js'), 'vendor/webauthn.js': vendorFile };

  function sendIndex(res) {
    let html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    for (const [src, file] of Object.entries(assets)) if (fs.existsSync(file)) html = html.replace(`src="${src}"`, `src="${src}?v=${versioned(file)}"`);
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': CSP });
    res.end(html);
  }

  function sendFile(res, file, headers) {  // a missing or unreadable file is a 404, never a crash
    if (!fs.existsSync(file)) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, headers);
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  return async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = u.pathname;
    const hasVersion = /^[0-9a-f]{10}$/.test(u.searchParams.get('v') || '');
    if (p.startsWith(authBase + '/')) return authHandler(req, res);
    if (p === base) { res.writeHead(301, { Location: base + '/' }).end(); return; }
    if (p.startsWith(base + '/')) p = p.slice(base.length);
    if (p === '/healthz') { res.writeHead(200).end('ok'); return; }
    if (p === '/') p = '/index.html';
    if (p === '/index.html') return sendIndex(res);
    if (p === '/vendor/webauthn.js') {  // SimpleWebAuthn browser bundle, served locally (no CDN, no build step)
      return sendFile(res, vendorFile, { 'Content-Type': MIME['.js'], 'Cache-Control': hasVersion ? IMMUTABLE : 'no-store', 'X-Content-Type-Options': 'nosniff' });
    }
    const file = path.normalize(path.join(webDir, p));
    if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': hasVersion ? IMMUTABLE : 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': CSP,
    });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  };
}
