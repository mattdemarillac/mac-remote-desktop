import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createWebHandler, versioned, CSP, MIME } from './web.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-web-'));
const webDir = path.join(root, 'web'), vendorDir = path.join(root, 'vendor');
fs.mkdirSync(webDir); fs.mkdirSync(vendorDir); fs.mkdirSync(path.join(webDir, 'sub'));
const write = (f, c) => fs.writeFileSync(f, c);
write(path.join(webDir, 'index.html'), '<script src="vendor/webauthn.js"></script><script src="lib.js"></script><script src="client.js" type="module"></script>');
write(path.join(webDir, 'client.js'), 'console.log("client")');
write(path.join(webDir, 'lib.js'), 'console.log("lib")');
write(path.join(webDir, 'manifest.webmanifest'), '{}');
write(path.join(webDir, 'icon.svg'), '<svg/>');
write(path.join(webDir, 'data.bin'), 'x');
write(path.join(vendorDir, 'index.umd.min.js'), 'window.vendor=1');
write(path.join(root, 'secret.txt'), 'top secret');
fs.mkdirSync(path.join(webDir, 'dir.js'));

let authCalls = [];
const handler = createWebHandler({ webDir, vendorDir, base: '/fast', authBase: '/fast/auth', authHandler: (req, res) => { authCalls.push(req.url); res.writeHead(200).end('auth'); } });
const srv = http.createServer(handler);
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
test.after(() => { srv.close(); fs.rmSync(root, { recursive: true, force: true }); });

// raw request so paths are sent exactly as written (fetch would normalise ../)
const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => {
  let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
}).on('error', reject));

test('the page: no-store, security headers, scripts referenced by content hash', async () => {
  const r = await get('/fast/');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(r.headers['content-security-policy'], CSP);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.match(r.body, /src="client\.js\?v=[0-9a-f]{10}"/);
  assert.match(r.body, /src="lib\.js\?v=[0-9a-f]{10}"/);
  assert.match(r.body, /src="vendor\/webauthn\.js\?v=[0-9a-f]{10}"/);
});

test('/fast/index.html is the same page', async () => assert.match((await get('/fast/index.html')).body, /client\.js\?v=/));

test('the hash changes when a script changes, so caches can never serve a stale one', async () => {
  const v1 = /client\.js\?v=([0-9a-f]{10})/.exec((await get('/fast/')).body)[1];
  const f = path.join(webDir, 'client.js');
  write(f, 'console.log("changed")'); fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  const v2 = /client\.js\?v=([0-9a-f]{10})/.exec((await get('/fast/')).body)[1];
  assert.notEqual(v1, v2);
  assert.equal(versioned(f), v2);
});

test('versioned scripts are immutable, unversioned ones never cached', async () => {
  const a = await get('/fast/client.js?v=0123456789');
  assert.equal(a.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal((await get('/fast/client.js')).headers['cache-control'], 'no-store');
  assert.equal((await get('/fast/client.js?v=short')).headers['cache-control'], 'no-store');
  assert.equal((await get('/fast/client.js?v=ZZZZZZZZZZ')).headers['cache-control'], 'no-store');
});

test('content types by extension', async () => {
  assert.equal((await get('/fast/client.js')).headers['content-type'], MIME['.js']);
  assert.equal((await get('/fast/manifest.webmanifest')).headers['content-type'], 'application/manifest+json');
  assert.equal((await get('/fast/icon.svg')).headers['content-type'], 'image/svg+xml');
  assert.equal((await get('/fast/data.bin')).headers['content-type'], 'application/octet-stream');
});

test('the vendored WebAuthn bundle is served from node_modules, versioned or not', async () => {
  const r = await get('/fast/vendor/webauthn.js');
  assert.equal(r.status, 200); assert.equal(r.body, 'window.vendor=1'); assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await get('/fast/vendor/webauthn.js?v=0123456789')).headers['cache-control'], 'public, max-age=31536000, immutable');
});

test('a missing vendor file is a 404, not a crash', async () => {
  const h = http.createServer(createWebHandler({ webDir, vendorDir: path.join(root, 'nope'), base: '/fast', authBase: '/fast/auth', authHandler() {} }));
  await new Promise((r) => h.listen(0, '127.0.0.1', r));
  const status = await new Promise((r) => http.get({ host: '127.0.0.1', port: h.address().port, path: '/fast/vendor/webauthn.js' }, (res) => { res.resume(); r(res.statusCode); }));
  h.close();
  assert.equal(status, 404);
});

test('/fast redirects to /fast/; /fast/healthz answers ok', async () => {
  const r = await get('/fast'); assert.equal(r.status, 301); assert.equal(r.headers.location, '/fast/');
  const h = await get('/fast/healthz'); assert.equal(h.status, 200); assert.equal(h.body, 'ok');
});

test('auth routes are handed to the auth handler, and only under the auth base', async () => {
  authCalls = [];
  assert.equal((await get('/fast/auth/sign-in/username')).body, 'auth');
  assert.deepEqual(authCalls, ['/fast/auth/sign-in/username']);
  await get('/fast/authx'); await get('/fast/client.js');
  assert.equal(authCalls.length, 1);
});

test('path traversal and unknown files are 404', async () => {
  for (const p of ['/fast/../secret.txt', '/fast/%2e%2e/secret.txt', '/fast/..%2fsecret.txt', '/fast/sub/../../secret.txt', '/fast/nope.js', '/fast/sub', '/fast/dir.js', '/other']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.ok(!r.body.includes('top secret'), p);
  }
});

test('the bare root serves the page too (the tunnel only publishes /fast, so this is local-only)', async () => assert.equal((await get('/')).status, 200));
