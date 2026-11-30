// End-to-end check of the real pipeline on this Mac: account created with the CLI -> password login ->
// TOTP -> session cookie -> WebSocket -> WebRTC (loopback ICE) -> hardware-encoded video RTP -> data-channel
// input -> sanitiser. Input injection is replaced by a logger, so running this never moves your real mouse.
// Needs Screen Recording permission for the capture half.
//   node selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as OTPAuth from 'otpauth';
import nodeDataChannel from 'node-datachannel';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-'));
const dataDir = path.join(tmp, 'data');
const inputLog = path.join(tmp, 'input.log');
const PORT = 18090, URL_ = `http://localhost:${PORT}`, PW = 'correct horse battery staple';
const real = path.join(here, '../bin/macrd-host');
const wrapper = path.join(tmp, 'host.sh');
const micLog = path.join(tmp, 'mic.bin');
fs.writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = input ] && exec cat >> "${inputLog}"\n[ "$1" = audio-out ] && exec cat >> "${micLog}"\nexec "${real}" "$@"\n`, { mode: 0o755 });

const env = { ...process.env, DATA_DIR: dataDir, PUBLIC_URL: URL_, PORT: String(PORT), HOST_BIN: wrapper, STUN_URLS: '' };
const add = spawnSync('node', [path.join(here, 'users.mjs'), 'add', 'tester'], { env, input: PW + '\n', encoding: 'utf8' });
assert.equal(add.status, 0, add.stderr);
console.log('ok  account created with users.mjs');

const srv = spawn('node', [path.join(here, 'server.mjs')], { env, stdio: ['ignore', 'inherit', 'inherit'] });
const cleanup = () => { srv.kill(); fs.rmSync(tmp, { recursive: true, force: true }); };
const fail = (e) => { console.error('FAIL:', e); cleanup(); process.exit(1); };
setTimeout(() => fail('timeout'), 60_000);
process.on('uncaughtException', (e) => fail(e.stack || e));  // never leave the server child running
process.on('unhandledRejection', (e) => fail(e?.stack || e));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i++) { try { if ((await fetch(`${URL_}/fast/healthz`)).ok) break; } catch {} await sleep(250); }

const post = async (p, body, cookie) => {
  const r = await fetch(`${URL_}/fast/auth${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: URL_, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null), cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
};
const wsTry = (cookie, origin = URL_) => new Promise((res) => {
  const w = new WebSocket(`ws://localhost:${PORT}/fast/ws`, { headers: { origin, ...(cookie ? { cookie } : {}) } });
  w.on('open', () => res({ ok: true, w })); w.on('unexpected-response', (_q, r) => res({ ok: false, status: r.statusCode })); w.on('error', () => {});
});

// 0. scripts are referenced by content hash, so a CDN or browser cache can never serve a stale client.js
{
  const html = await (await fetch(`${URL_}/fast/`)).text();
  const m = /src="(client\.js\?v=[0-9a-f]{10})"/.exec(html);
  assert.ok(m, 'index.html must reference client.js by content hash');
  const js = await fetch(`${URL_}/fast/${m[1]}`);
  assert.match(js.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(`${URL_}/fast/client.js`)).headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${URL_}/fast/`)).headers.get('cache-control'), 'no-store');
  console.log('ok  page references client.js by content hash; unversioned requests are never cached');
}

// 1. account rules
assert.equal((await post('/sign-in/username', { username: 'tester', password: 'wrong wrong wrong' })).status, 401);
assert.notEqual((await post('/sign-up/email', { email: 'x@macrd.invalid', password: 'password-123456', name: 'x' })).status, 200, 'public sign-up must be closed');
console.log('ok  wrong password refused, public sign-up closed');

// 2. password login, then add TOTP like the Security panel does
let s = await post('/sign-in/username', { username: 'tester', password: PW });
assert.equal(s.status, 200); assert.ok(s.cookie);
assert.equal((await wsTry(null)).status, 401);
assert.equal((await wsTry(s.cookie, 'https://evil.example')).status, 403);
console.log('ok  websocket refused without a session (401) and from another origin (403)');
const en = await post('/two-factor/enable', { password: PW }, s.cookie);
assert.equal(en.status, 200);
const totp = OTPAuth.URI.parse(en.json.totpURI);
assert.equal((await post('/two-factor/verify-totp', { code: totp.generate() }, s.cookie)).status, 200);
s = await post('/sign-in/username', { username: 'tester', password: PW });
assert.equal(s.json.twoFactorRedirect, true, 'TOTP must now be required');
assert.equal((await post('/two-factor/verify-totp', { code: '000000' }, s.cookie)).status === 200, false);
const v = await post('/two-factor/verify-totp', { code: totp.generate() }, s.cookie);
assert.equal(v.status, 200);
const session = v.cookie || s.cookie;
// "Trust this device" is disabled: even a client that asks for it must be asked for the code again next time
s = await post('/sign-in/username', { username: 'tester', password: PW });
const t1 = await post('/two-factor/verify-totp', { code: totp.generate(), trustDevice: true }, s.cookie);
assert.equal(t1.status, 200);
await sleep(1500);  // the trust lifetime is 1 second
const again = await post('/sign-in/username', { username: 'tester', password: PW }, `${s.cookie}; ${t1.cookie}`);
assert.equal(again.json.twoFactorRedirect, true, 'a trusted-device request must not skip the code');
console.log('ok  trusted devices are off: the code is asked again even when a client requests trust');
console.log('ok  TOTP required after password, wrong code refused, right code gives a session');

// 3. authenticated websocket negotiates a WebRTC session
const { ok, w } = await wsTry(session);
assert.ok(ok, 'websocket should open with a valid session');
const pc = new nodeDataChannel.PeerConnection('client', { iceServers: [] });
let rtpBytes = 0, rtpPackets = 0, ctl, ptr, route, statusMsg;
pc.onLocalDescription((sdp, type) => w.send(JSON.stringify({ type: 'sdp', sdp, sdpType: type })));
pc.onLocalCandidate((candidate, mid) => w.send(JSON.stringify({ type: 'ice', candidate, mid })));
let trackSeen = false, firstRtpAt = 0, audioPackets = 0, audioTrack, audioMsg;
let trk; pc.onTrack((t) => {
  if (t.type() === 'audio') { audioTrack = t; try { t.setDirection('SendRecv'); } catch {} t.onMessage(() => audioPackets++); return; }
  trk = t; trackSeen = true; t.onMessage((m) => { if (!rtpPackets) firstRtpAt = Date.now(); rtpBytes += m.length; rtpPackets++; });
});
pc.onDataChannel((dc) => { if (dc.getLabel() === 'ctl') { ctl = dc; dc.onMessage(() => {}); } else ptr = dc; });
w.on('message', (d) => {
  const m = JSON.parse(d);
  if (m.type === 'sdp') pc.setRemoteDescription(m.sdp, m.sdpType);
  else if (m.type === 'ice') pc.addRemoteCandidate(m.candidate, m.mid);
  else if (m.type === 'route') route = m.route;
  else if (m.type === 'status') statusMsg = m;
  else if (m.type === 'audio') audioMsg = m;
});
const until = async (f, ms = 15000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('waiting: ' + f); await sleep(100); } };
await until(() => ctl?.isOpen() && ptr?.isOpen());
console.log('ok  data channels open, route =', route ?? '(pending)');

// 4. input: valid events pass, hostile ones are dropped before the OS helper sees them
ctl.sendMessage(JSON.stringify({ t: 'd', b: 0, x: 0.25, y: 0.5 }));
ctl.sendMessage(JSON.stringify({ t: 'k', c: 'KeyA', d: 1 }));
ctl.sendMessage(JSON.stringify({ t: 'k', c: '../../etc', d: 1 }));
ctl.sendMessage(JSON.stringify({ t: 'bogus' }));
ctl.sendMessage('not json');
ptr.sendMessage(JSON.stringify({ t: 'm', x: 9, y: -3 }));  // clamped to 1,0
ctl.sendMessage(JSON.stringify({ t: 'stats', lossPct: 0, freezes: 0 }));

// 4b. sound: the Mac's audio arrives as Opus RTP; asking for the microphone starts the audio-out helper
ctl.sendMessage(JSON.stringify({ t: 'mic', v: 1 }));
await until(() => audioPackets > 10 && audioMsg, 15000).catch((e) => { console.error('audio diagnostics:', { audioPackets, audioMsg, hasTrack: !!audioTrack, open: audioTrack?.isOpen?.() }); throw e; });
assert.equal(typeof audioMsg.mic, 'boolean');
await until(() => fs.existsSync(micLog), 8000);  // turning the microphone on starts the audio-out helper
console.log(`ok  sound: ${audioPackets} Opus packets from the Mac; microphone request starts the audio helper`);

// 5. video flows
await until(() => rtpPackets > 0 && statusMsg && fs.existsSync(inputLog) && fs.readFileSync(inputLog, 'utf8').includes('"t":"m"'), 20000).catch((e) => {
  console.error('diagnostics:', { trackOpen: trk?.isOpen?.(), pcState: pc.state(), bytesReceived: pc.bytesReceived(), bytesSent: pc.bytesSent(), sel: pc.getSelectedCandidatePair(), trackSeen, rtpPackets, statusMsg, inputLog: fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8') : '(none)' });
  throw e;
});
const lines = fs.readFileSync(inputLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.deepEqual(lines.find((l) => l.t === 'd'), { t: 'd', b: 0, x: 0.25, y: 0.5 });
assert.ok(lines.find((l) => l.t === 'k' && l.c === 'KeyA'));
assert.ok(!lines.find((l) => l.c === '../../etc' || l.t === 'bogus'), 'hostile input leaked');
assert.deepEqual(lines.find((l) => l.t === 'm'), { t: 'm', x: 1, y: 0 });
console.log(`ok  input sanitised (${lines.length} events forwarded, hostile ones dropped)`);
console.log(`ok  video: ${rtpPackets} RTP packets, ${(rtpBytes / 1024).toFixed(0)} KiB;  route=${route}  abr=${JSON.stringify(statusMsg)}`);
assert.ok(rtpBytes > 5000);

// 6. brute force is throttled: repeated wrong passwords hit the rate limit
let limited = 0;
for (let i = 0; i < 10 && !limited; i++) if ((await post('/sign-in/username', { username: 'tester', password: 'wrong wrong wrong' })).status === 429) limited = i + 1;
assert.ok(limited, 'repeated wrong passwords must be rate limited (429)');
console.log(`ok  brute force throttled: 429 after ${limited} more wrong passwords`);

cleanup();
console.log('PASS'); process.exit(0);
