// End-to-end check of the real pipeline on this Mac: Guacamole auth -> signaling -> WebRTC (loopback ICE)
// -> hardware-encoded video RTP -> data-channel input -> sanitiser. Input injection is replaced by a logger
// so running this never moves your real mouse. Needs Screen Recording permission for the capture half.
//   node selftest.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import nodeDataChannel from 'node-datachannel';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-'));
const inputLog = path.join(tmp, 'input.log');
const GOOD = 'goodtoken0123456789abcd';
const real = path.join(here, '../bin/macrd-host');
const wrapper = path.join(tmp, 'host.sh');
fs.writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = input ] && exec cat >> "${inputLog}"\nexec "${real}" "$@"\n`, { mode: 0o755 });

const guac = http.createServer((req, res) => {
  const ok = req.url.includes(`token=${GOOD}`) && req.url.includes('/connectionGroups/ROOT/tree');
  res.writeHead(ok ? 200 : 403).end('{}');
}).listen(18080, '127.0.0.1');

const srv = spawn('node', [path.join(here, 'server.mjs')], {
  env: { ...process.env, PORT: '18090', GUAC_URL: 'http://127.0.0.1:18080/guacamole', HOST_BIN: wrapper, STUN_URLS: '' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const cleanup = () => { srv.kill(); guac.close(); };
const fail = (e) => { console.error('FAIL:', e); cleanup(); process.exit(1); };
setTimeout(() => fail('timeout'), 40_000);
await new Promise((r) => setTimeout(r, 1200));

const open = () => new Promise((res) => { const w = new WebSocket('ws://127.0.0.1:18090/fast/ws'); w.on('open', () => res(w)); });

// 1. a bad token is refused
{
  const w = await open();
  const denied = new Promise((r) => w.on('message', (d) => JSON.parse(d).type === 'denied' && r(true)));
  w.send(JSON.stringify({ type: 'hello', token: 'x'.repeat(20) }));
  assert.ok(await denied); console.log('ok  bad token refused');
}

// 2. a good token negotiates a session
const w = await open();
const pc = new nodeDataChannel.PeerConnection('client', { iceServers: [] });
let rtpBytes = 0, rtpPackets = 0, ctl, ptr, route, statusMsg;
pc.onLocalDescription((sdp, type) => w.send(JSON.stringify({ type: 'sdp', sdp, sdpType: type })));
pc.onLocalCandidate((candidate, mid) => w.send(JSON.stringify({ type: 'ice', candidate, mid })));
pc.onTrack((t) => t.onMessage((m) => { rtpBytes += m.length; rtpPackets++; }));
pc.onDataChannel((dc) => { if (dc.getLabel() === 'ctl') { ctl = dc; dc.onMessage(() => {}); } else ptr = dc; });
w.on('message', (d) => {
  const m = JSON.parse(d);
  if (m.type === 'sdp') pc.setRemoteDescription(m.sdp, m.sdpType);
  else if (m.type === 'ice') pc.addRemoteCandidate(m.candidate, m.mid);
  else if (m.type === 'route') route = m.route;
  else if (m.type === 'status') statusMsg = m;
});
w.send(JSON.stringify({ type: 'hello', token: GOOD }));

const until = async (f, ms = 15000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('waiting: ' + f); await new Promise((r) => setTimeout(r, 100)); } };
await until(() => ctl?.isOpen() && ptr?.isOpen());
console.log('ok  data channels open, route =', route ?? '(pending)');

// 3. input: valid events pass, hostile ones are dropped before the OS helper sees them
ctl.sendMessage(JSON.stringify({ t: 'd', b: 0, x: 0.25, y: 0.5 }));
ctl.sendMessage(JSON.stringify({ t: 'k', c: 'KeyA', d: 1 }));
ctl.sendMessage(JSON.stringify({ t: 'k', c: '../../etc', d: 1 }));
ctl.sendMessage(JSON.stringify({ t: 'bogus' }));
ctl.sendMessage('not json');
ptr.sendMessage(JSON.stringify({ t: 'm', x: 9, y: -3 }));  // clamped to 1,0
ctl.sendMessage(JSON.stringify({ t: 'stats', lossPct: 0, freezes: 0 }));

// 4. video flows (screen changes are needed to produce frames; the first keyframe always comes)
await until(() => rtpPackets > 0 && statusMsg && fs.existsSync(inputLog) && fs.readFileSync(inputLog, 'utf8').includes('"t":"m"'), 20000);
const lines = fs.readFileSync(inputLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.deepEqual(lines.find((l) => l.t === 'd'), { t: 'd', b: 0, x: 0.25, y: 0.5 });
assert.ok(lines.find((l) => l.t === 'k' && l.c === 'KeyA'));
assert.ok(!lines.find((l) => l.c === '../../etc' || l.t === 'bogus'), 'hostile input leaked');
assert.deepEqual(lines.find((l) => l.t === 'm'), { t: 'm', x: 1, y: 0 });
console.log(`ok  input sanitised (${lines.length} events forwarded of 6 sent, 3 rejected)`);
console.log(`ok  video: ${rtpPackets} RTP packets, ${(rtpBytes / 1024).toFixed(0)} KiB;  route=${route}  abr=${JSON.stringify(statusMsg)}`);
assert.ok(rtpBytes > 5000);

cleanup(); fs.rmSync(tmp, { recursive: true, force: true });
console.log('PASS'); process.exit(0);
