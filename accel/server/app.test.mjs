import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { createApp, checkUpgrade, accountsMessage } from './app.mjs';
import { createAuth, addUser } from './auth.mjs';
import { loadConfig } from './config.mjs';

const PW = 'correct horse battery staple';

test('checkUpgrade: only /ws (or <base>/ws) from the public origin may continue', () => {
  const o = { base: '/fast', origin: 'https://r.example.com' };
  assert.deepEqual(checkUpgrade('/fast/ws', 'https://r.example.com', o), { ok: true });
  assert.deepEqual(checkUpgrade('/ws', 'https://r.example.com', o), { ok: true });
  assert.deepEqual(checkUpgrade('/fast/other', 'https://r.example.com', o), { ok: false, drop: true });
  assert.deepEqual(checkUpgrade('/', 'https://r.example.com', o), { ok: false, drop: true });
  for (const bad of ['https://evil.example', undefined, 'null', 'https://r.example.com.evil.example', 'http://r.example.com']) {
    const r = checkUpgrade('/fast/ws', bad, o); assert.equal(r.ok, false); assert.equal(r.code, '403 Forbidden'); assert.match(r.why, /bad origin/);
  }
});

test('accountsMessage: warns loudly with the exact command when nobody can sign in', () => {
  const o = { publicUrl: 'https://r.example.com', usersScript: '/app/users.mjs' };
  assert.equal(accountsMessage([], o), 'NO ACCOUNTS: nobody can sign in. Create one: PUBLIC_URL=https://r.example.com node /app/users.mjs add <username>');
  assert.equal(accountsMessage([{ username: 'matt', twoFactor: true }, { username: 'sam', twoFactor: false }], o), 'accounts: matt (2fa), sam');
});

// ---- the running app, in-process ----
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-app-'));
const PUBLIC = 'http://localhost:0';
const auth = await createAuth({ dataDir, publicUrl: 'http://localhost:19191' });
await addUser(auth, 'matt', PW);
const sessions = [];
class FakeSession extends EventEmitter {
  constructor(ws, opts) { super(); this.ws = ws; this.opts = opts; this.signals = []; this.closed = 0; sessions.push(this); }
  async start() { this.started = true; } signal(m) { this.signals.push(m); }
  close() { this.closed++; this.opts.onClose(this); }
}
const cfg = loadConfig({ PUBLIC_URL: 'http://localhost:19191', HOST: '127.0.0.1' }, '/app');
const logs = [];
const app = createApp({ cfg, log: (...a) => logs.push(a.join(' ')), auth, SessionClass: FakeSession });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const port = app.server.address().port;
test.after(() => { app.server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const cookie = async () => {
  const res = await auth.api.signInUsername({ body: { username: 'matt', password: PW }, asResponse: true });
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
};
const connect = (headers, p = '/fast/ws') => new Promise((resolve) => {
  const w = new WebSocket(`ws://127.0.0.1:${port}${p}`, { headers });
  w.on('open', () => resolve({ ok: true, w }));
  w.on('unexpected-response', (_q, r) => resolve({ ok: false, status: r.statusCode }));
  w.on('error', () => resolve({ ok: false, status: 0 }));
});

test('a WebSocket without a session cookie gets 401; from another origin 403; on another path it is dropped', async () => {
  assert.equal((await connect({ origin: 'http://localhost:19191' })).status, 401);
  assert.equal((await connect({ origin: 'https://evil.example', cookie: await cookie() })).status, 403);
  assert.equal((await connect({ origin: 'http://localhost:19191', cookie: await cookie() }, '/fast/nope')).status, 0);
  assert.equal(sessions.length, 0);
  assert.ok(logs.some((l) => /websocket refused: no valid session/.test(l)) && logs.some((l) => /bad origin https:\/\/evil\.example/.test(l)));
});

test('a forged or tampered cookie is refused', async () => {
  assert.equal((await connect({ origin: 'http://localhost:19191', cookie: 'better-auth.session_token=forged' })).status, 401);
});

test('a valid session starts a Session, forwards signalling JSON to it, ignores junk, and closes it with the socket', async () => {
  const { ok, w } = await connect({ origin: 'http://localhost:19191', cookie: await cookie() });
  assert.ok(ok);
  await new Promise((r) => setTimeout(r, 50));
  const s = sessions.at(-1);
  assert.equal(s.started, true); assert.match(logs.at(-1), /viewer connected: matt/);
  w.send(JSON.stringify({ type: 'ice', candidate: 'c' })); w.send('not json'); w.send(JSON.stringify({ type: 'sdp', sdp: 'x' }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(s.signals, [{ type: 'ice', candidate: 'c' }, { type: 'sdp', sdp: 'x' }]);
  w.close(); await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.closed, 1); assert.equal(app.active, null);
});

test('the newest viewer wins: connecting again closes the previous session', async () => {
  const c = await cookie();
  const a = await connect({ origin: 'http://localhost:19191', cookie: c }); await new Promise((r) => setTimeout(r, 50));
  const first = sessions.at(-1);
  const b = await connect({ origin: 'http://localhost:19191', cookie: c }); await new Promise((r) => setTimeout(r, 50));
  assert.equal(first.closed >= 1, true); assert.notEqual(app.active, first); assert.equal(app.active, sessions.at(-1));
  app.closeActive(); assert.equal(app.active, null);
  a.w.close(); b.w.close();
});

test('a Session that fails to start is closed and logged', async () => {
  const failing = createApp({ cfg, log: (...a) => logs.push(a.join(' ')), auth, SessionClass: class extends FakeSession { async start() { throw new Error('no capture'); } } });
  await new Promise((r) => failing.server.listen(0, '127.0.0.1', r));
  const w = new WebSocket(`ws://127.0.0.1:${failing.server.address().port}/fast/ws`, { headers: { origin: 'http://localhost:19191', cookie: await cookie() } });
  await new Promise((r) => w.on('open', r)); await new Promise((r) => setTimeout(r, 80));
  assert.ok(logs.some((l) => /start failed: Error: no capture/.test(l))); assert.equal(sessions.at(-1).closed, 1);
  w.close(); failing.server.close();
});

test('the HTTP side is wired: page, health check and auth routes answer', async () => {
  assert.equal((await fetch(`http://127.0.0.1:${port}/fast/healthz`)).status, 200);
  assert.match(await (await fetch(`http://127.0.0.1:${port}/fast/`)).text(), /client\.js\?v=[0-9a-f]{10}/);
  const r = await fetch(`http://127.0.0.1:${port}/fast/auth/sign-in/username`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:19191' }, body: JSON.stringify({ username: 'matt', password: 'wrong wrong wrong' }) });
  assert.equal(r.status, 401);
});
