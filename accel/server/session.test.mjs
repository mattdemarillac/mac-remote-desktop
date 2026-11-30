import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Session } from './session.mjs';
import { loadConfig } from './config.mjs';
import { QUALITIES, REFINE, SCREEN_WIDTHS } from './abr.mjs';

// ---- fakes ----
class FakeChild extends EventEmitter {
  constructor(cmd, args) { super(); this.cmd = cmd; this.args = args; this.exitCode = null; this.killed = false; this.written = []; this.ended = false;
    this.stdin = Object.assign(new EventEmitter(), { writable: true, write: (d) => this.written.push(d.toString()), end: (d) => { this.ended = true; if (d !== undefined) this.written.push(d.toString()); } });
    this.stdout = new EventEmitter(); }
  kill() { this.killed = true; }
  exit(code) { this.exitCode = code; this.emit('exit', code); }
}
function rig(env = {}, extra = {}) {
  const cfg = loadConfig({ STUN_URLS: '', ...env }, '/app');
  const children = [], sent = [], logs = [], closed = [];
  const ws = { readyState: 1, send: (s) => sent.push(JSON.parse(s)), close() { this.closedByUs = true; } };
  const s = new Session(ws, { cfg, log: (...a) => logs.push(a.join(' ')), onClose: (x) => closed.push(x),
    spawn: (cmd, args) => { const c = new FakeChild(cmd, args); children.push(c); return c; }, ...extra });
  return { s, cfg, children, sent, logs, closed, ws, caps: () => children.filter((c) => c.args[0] === 'capture'), mics: () => children.filter((c) => c.args[0] === 'audio-out') };
}
const track = (open = true) => ({ isOpen: () => open, sent: [], sendMessageBinary(b) { this.sent.push(b); } });
const ctl = (s, o) => s.onCtl(JSON.stringify(o));

test('a new session starts on Auto quality and Normal text size with the configured limits', () => {
  const { s } = rig({ START_BITRATE: '2000000', MAX_BITRATE: '6000000', MAX_WIDTH: '1280' });
  assert.equal(s.quality, 'auto'); assert.equal(s.screen, 'normal');
  assert.equal(s.abr.bitrate, 2_000_000); assert.ok(s.abr.width <= 1280);
});

test('send only writes while the websocket is open', () => {
  const { s, sent, ws } = rig();
  s.send({ a: 1 }); ws.readyState = 3; s.send({ a: 2 });
  assert.deepEqual(sent, [{ a: 1 }]);
});

test('startHost: capture arguments carry quality, screen size, refine, audio and display', () => {
  const { s, caps } = rig({ FPS: '30', DISPLAY_ID: '2', CURSOR: 'remote' });
  s.startHost();
  const a = caps()[0].args;
  assert.deepEqual(a.slice(0, 1), ['capture']);
  const get = (k) => a[a.indexOf(k) + 1];
  assert.equal(get('--fps'), '30'); assert.equal(get('--cursor'), '1'); assert.equal(get('--screen-width'), '0');
  assert.equal(get('--refine'), '0'); assert.equal(get('--audio'), '1'); assert.equal(get('--display'), '2');
  assert.equal(get('--bitrate'), String(s.abr.bitrate)); assert.equal(get('--max-width'), String(s.abr.width));
});

test('startHost: AUDIO=0 and local cursor are passed on; no --display when unset', () => {
  const { s, caps } = rig({ AUDIO: '0' });
  s.startHost();
  const a = caps()[0].args;
  assert.equal(a[a.indexOf('--audio') + 1], '0'); assert.equal(a[a.indexOf('--cursor') + 1], '0'); assert.ok(!a.includes('--display'));
});

test('startHost starts one input helper and reuses it when capture restarts', () => {
  const { s, children } = rig();
  s.startHost(); s.startHost(); s.startHost();
  assert.equal(children.filter((c) => c.args[0] === 'input').length, 1);
  s.inp.exit(1); s.startHost();  // a dead helper is replaced
  assert.equal(children.filter((c) => c.args[0] === 'input').length, 2);
});

test('capture that exits is restarted after 1.5 s, but not once the session is closed', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { s, caps } = rig();
    s.startHost(); caps()[0].exit(2);
    mock.timers.tick(1499); assert.equal(caps().length, 1);
    mock.timers.tick(1); assert.equal(caps().length, 2);
    s.closed = true; caps()[1].exit(0); mock.timers.tick(5000); assert.equal(caps().length, 2);
  } finally { mock.timers.reset(); }
});

test('setQuality: tells the helper bitrate, width and refine, in that order, then asks for a keyframe', () => {
  const { s } = rig(); s.startHost(); const cap = s.cap;
  s.setQuality('max');
  assert.equal(s.quality, 'max');
  assert.deepEqual(cap.written.map((l) => l.trim().split(' ')[0]), ['bitrate', 'width', 'refine', 'keyframe']);
  assert.equal(cap.written[2].trim(), `refine ${REFINE.max}`);
  assert.equal(cap.written[0].trim(), `bitrate ${s.abr.bitrate}`);
});

test('setQuality ignores unknown values and repeats', () => {
  const { s } = rig(); s.startHost(); const n = s.cap.written.length;
  s.setQuality('ultra'); s.setQuality(undefined); s.setQuality('auto');
  assert.equal(s.cap.written.length, n); assert.equal(s.quality, 'auto');
});

test('every quality has a refine setting, and only the sharp ones sharpen', () => {
  for (const q of QUALITIES) assert.ok(q in REFINE, q);
  assert.deepEqual([REFINE.low, REFINE.auto], [0, 0]); assert.ok(REFINE.sharp > 0 && REFINE.max > REFINE.sharp);
});

test('setScreen: records the size and restarts the capture so the new size applies', () => {
  const { s, caps } = rig(); s.startHost(); const old = caps()[0];
  s.setScreen('larger');
  assert.equal(s.screen, 'larger'); assert.ok(old.killed);
  s.startHost();
  const a = caps()[1].args; assert.equal(a[a.indexOf('--screen-width') + 1], String(SCREEN_WIDTHS.larger));
});

test('setScreen ignores unknown values and repeats', () => {
  const { s } = rig(); s.startHost();
  s.setScreen('huge'); s.setScreen('normal'); s.setScreen('__proto__');
  assert.equal(s.cap.killed, false); assert.equal(s.screen, 'normal');
});

test('screen sizes are ordered from normal to largest, and normal means "leave the screen alone"', () => {
  assert.equal(SCREEN_WIDTHS.normal, 0);
  assert.ok(SCREEN_WIDTHS.large > SCREEN_WIDTHS.larger && SCREEN_WIDTHS.larger > SCREEN_WIDTHS.largest);
});

test('host() and keyframe() do nothing without a capture process; keyframes are throttled to one per 400 ms', () => {
  const { s } = rig();
  s.host('x'); s.keyframe();  // no capture yet: must not throw
  s.startHost();
  let now = 10_000; mock.method(Date, 'now', () => now);
  try { s.keyframe(); s.keyframe(); now += 399; s.keyframe(); now += 2; s.keyframe(); }
  finally { mock.restoreAll(); }
  assert.equal(s.cap.written.filter((l) => l.trim() === 'keyframe').length, 2);
});

test('stats from the page drive the bitrate controller and the status message', () => {
  const { s, sent } = rig({ START_BITRATE: '4000000' }); s.startHost();
  s.pc = { rtt: () => 20 };
  ctl(s, { t: 'stats', lossPct: 12, freezes: 0 });  // heavy loss: bitrate halves, keyframe requested
  const st = sent.find((m) => m.type === 'status');
  assert.equal(st.bitrate, 2_000_000); assert.equal(st.congested, true); assert.equal(st.rtt, 20);
  assert.ok(s.cap.written.some((l) => l === 'bitrate 2000000\n'));
  assert.ok(s.cap.written.some((l) => l === 'keyframe\n'));
});

test('stats with a clean link change nothing; non-numeric stats are treated as zero', () => {
  const { s, sent } = rig(); s.startHost(); s.pc = { rtt: () => null };
  ctl(s, { t: 'stats', lossPct: 'abc', freezes: null });
  assert.equal(sent.at(-1).congested, false); assert.equal(sent.at(-1).rtt, null);
});

test('control messages: key, fps (clamped), quality, screen', () => {
  const { s } = rig({ FPS: '60' }); s.startHost();
  let now = 50_000; mock.method(Date, 'now', () => now);
  try { ctl(s, { t: 'key' }); } finally { mock.restoreAll(); }
  ctl(s, { t: 'fps', v: 1 }); ctl(s, { t: 'fps', v: 500 }); ctl(s, { t: 'fps', v: 'x' }); ctl(s, { t: 'fps', v: 24 });
  const w = s.cap.written;
  assert.ok(w.includes('keyframe\n'));
  assert.deepEqual(w.filter((l) => l.startsWith('fps')), ['fps 5\n', 'fps 60\n', 'fps 60\n', 'fps 24\n']);
  ctl(s, { t: 'q', v: 'low' }); ctl(s, { t: 'screen', v: 'large' });
  assert.equal(s.quality, 'low'); assert.equal(s.screen, 'large');
});

test('input messages are sanitised before they reach the input helper', () => {
  const { s } = rig(); s.startHost();
  ctl(s, { t: 'm', x: 5, y: -1 }); ctl(s, { t: 'k', c: '../../etc', d: 1 }); ctl(s, { t: 'bogus' }); s.onCtl('not json'); s.onCtl(Buffer.from('{"t":"k","c":"KeyA","d":1}'));
  s.onInput('{"t":"d","b":0,"x":0.5,"y":0.5}'); s.onInput(Buffer.from('{"t":"u","b":0,"x":0.5,"y":0.5}'));
  assert.deepEqual(s.inp.written.map((l) => JSON.parse(l)), [{ t: 'm', x: 1, y: 0 }, { t: 'k', c: 'KeyA', d: 1 }, { t: 'd', b: 0, x: 0.5, y: 0.5 }, { t: 'u', b: 0, x: 0.5, y: 0.5 }]);
});

test('input before the helper exists is ignored, not an error', () => { const { s } = rig(); assert.doesNotThrow(() => s.onInput('{"t":"m","x":0,"y":0}')); });

test('video frames: sent with a 90 kHz timestamp and counted; ignored when closed or the track is not open', () => {
  const { s } = rig(); s.rtp = {}; s.track = track();
  s.onFrame(Buffer.from('abc'), true, 1_000_000);
  assert.equal(s.rtp.timestamp, 90_000); assert.equal(s.track.sent.length, 1); assert.deepEqual(s.stats, { frames: 1, bytes: 3 });
  s.track = track(false); s.onFrame(Buffer.from('x'), false, 1); assert.equal(s.track.sent.length, 0);
  s.track = track(); s.closed = true; s.onFrame(Buffer.from('x'), false, 1); assert.equal(s.track.sent.length, 0);
});

test('audio packets are stamped in exact 960-sample steps even when they arrive in bursts', () => {
  const { s } = rig(); s.artp = {}; s.atrack = track();
  const ts = [];
  for (let i = 0; i < 4; i++) { s.onAudio(Buffer.from('p'), 5_000_000 + i); ts.push(s.artp.timestamp); }  // same instant: a burst
  assert.deepEqual(ts.map((t, i) => t - ts[0] - i * 960), [0, 0, 0, 0]);
  assert.equal(ts[0], 240_000);  // 5 s at 48 kHz
  assert.equal(s.atrack.sent.length, 4);
});

test('the audio timeline re-anchors after a gap of more than 200 ms and when capture restarts', () => {
  const { s } = rig(); s.artp = {}; s.atrack = track();
  s.onAudio(Buffer.from('a'), 1_000_000); s.onAudio(Buffer.from('b'), 1_020_000);
  assert.equal(s.artp.timestamp - 48_000, 960);
  s.onAudio(Buffer.from('c'), 2_000_000); assert.equal(s.artp.timestamp, 96_000);  // gap: back to wall clock
  s.startHost(); s.onAudio(Buffer.from('d'), 2_020_000); assert.equal(s.artp.timestamp, 96_960);
});

test('audio is dropped when closed or the track is not open', () => {
  const { s } = rig(); s.artp = {}; s.atrack = track(false); s.onAudio(Buffer.from('a'), 1); assert.equal(s.atrack.sent.length, 0);
  s.atrack = track(); s.closed = true; s.onAudio(Buffer.from('a'), 1); assert.equal(s.atrack.sent.length, 0);
});

// ---- microphone ----
const rtp = (seq, payload, pt = 111) => { const h = Buffer.alloc(12); h[0] = 0x80; h[1] = pt; h.writeUInt16BE(seq, 2); return Buffer.concat([h, Buffer.from(payload)]); };

test('mic on starts the audio helper for the configured device, once; mic off stops it', () => {
  const { s, mics } = rig({ MIC_DEVICE: 'Loopback' });
  ctl(s, { t: 'mic', v: 1 }); ctl(s, { t: 'mic', v: 1 });
  assert.equal(mics().length, 1); assert.deepEqual(mics()[0].args, ['audio-out', '--device', 'Loopback']);
  const m = mics()[0]; ctl(s, { t: 'mic', v: 0 });
  assert.ok(m.ended && m.killed); assert.equal(s.mic, null);
  ctl(s, { t: 'mic', v: 1 }); assert.equal(mics().length, 2);
});

test('microphone packets are forwarded as [u16 length][opus]; late, duplicate and foreign packets are dropped', () => {
  const { s, mics } = rig(); ctl(s, { t: 'mic', v: 1 }); const m = mics()[0];
  s.onMicRtp(rtp(10, 'abc')); s.onMicRtp(rtp(11, 'defg')); s.onMicRtp(rtp(11, 'dup')); s.onMicRtp(rtp(5, 'old')); s.onMicRtp(rtp(12, 'x', 96)); s.onMicRtp(Buffer.from('short'));
  assert.deepEqual(m.written.map((b) => b), [Buffer.concat([Buffer.from([0, 3]), Buffer.from('abc')]), Buffer.concat([Buffer.from([0, 4]), Buffer.from('defg')])].map((b) => b.toString()));
});

test('microphone packets are ignored while the mic is off', () => {
  const { s, mics } = rig(); assert.doesNotThrow(() => s.onMicRtp(rtp(1, 'abc'))); assert.equal(mics().length, 0);
  ctl(s, { t: 'mic', v: 1 }); const m = mics()[0]; ctl(s, { t: 'mic', v: 0 }); s.onMicRtp(rtp(2, 'abc')); assert.equal(m.written.length, 0);
});

test('a missing virtual microphone (helper exits with 3) is reported to the page', () => {
  const { s, mics, sent, logs } = rig({ MIC_DEVICE: 'BlackHole' });
  ctl(s, { t: 'mic', v: 1 }); mics()[0].exit(3);
  assert.deepEqual(sent.at(-1), { type: 'audio', mic: false, device: 'BlackHole' });
  assert.match(logs.at(-1), /no audio device named like "BlackHole"/);
  assert.equal(s.mic, null);
  const before = sent.length; ctl(s, { t: 'mic', v: 1 }); mics()[1].exit(0); assert.equal(sent.length, before);  // other exits are silent
});

// ---- clipboard ----
test('paste: the iPad text goes to pbcopy, and input sent after it waits until pbcopy is done', async () => {
  const { s, children } = rig(); s.startHost();
  ctl(s, { t: 'clip', s: 'pasted text' });
  ctl(s, { t: 'k', c: 'KeyV', d: 1 }); ctl(s, { t: 'k', c: 'KeyV', d: 0 });
  await new Promise((r) => setImmediate(r));
  const pb = children.find((c) => c.cmd === '/usr/bin/pbcopy');
  assert.ok(pb, 'pbcopy started'); assert.equal(s.inp.written.length, 0, 'keys are held until the clipboard is set');
  assert.equal(pb.written[0], 'pasted text');
  pb.emit('exit', 0); await s.tail;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(s.inp.written.map((l) => JSON.parse(l)), [{ t: 'k', c: 'KeyV', d: 1 }, { t: 'k', c: 'KeyV', d: 0 }]);
  assert.equal(s.queueLen, 0, 'the queue is empty again'); assert.equal(s.tail, null);
  ctl(s, { t: 'k', c: 'KeyA', d: 1 }); assert.equal(s.inp.written.length, 3);
});

test('a failed pbcopy is logged and input still continues', async () => {
  const { s, children, logs } = rig(); s.startHost();
  ctl(s, { t: 'clip', s: 'x' }); ctl(s, { t: 'k', c: 'KeyV', d: 1 });
  await new Promise((r) => setImmediate(r)); children.find((c) => c.cmd === '/usr/bin/pbcopy').emit('exit', 1); await s.tail;
  await new Promise((r) => setImmediate(r));
  assert.match(logs.at(-1), /pbcopy failed/); assert.equal(s.inp.written.length, 1);
});

test('two pastes in a row are written in order', async () => {
  const { s, children } = rig(); s.startHost();
  ctl(s, { t: 'clip', s: 'one' }); ctl(s, { t: 'clip', s: 'two' });
  await new Promise((r) => setImmediate(r));
  const pbs = () => children.filter((c) => c.cmd === '/usr/bin/pbcopy');
  assert.equal(pbs().length, 1, 'the second waits for the first'); pbs()[0].emit('exit', 0);
  await new Promise((r) => setTimeout(r, 5)); assert.equal(pbs().length, 2); assert.deepEqual(pbs()[1].written, ['two']);
});

test('too-large clipboard text is refused with a message to the page', () => {
  const { s, sent, children } = rig();
  ctl(s, { t: 'clip', s: 'x'.repeat(200_001) });
  assert.deepEqual(sent.at(-1), { type: 'clip', error: 'too-large' }); assert.equal(children.length, 0);
});

test('copy: waits for the Mac clipboard to change, then sends the new text with the request id', async () => {
  const reads = ['before', 'before', 'copied on the Mac']; let i = 0;
  const { s, sent } = rig({}, { execFile: (bin, a, o, cb) => { assert.equal(bin, '/usr/bin/pbpaste'); cb(null, reads[Math.min(i++, 2)]); } });
  ctl(s, { t: 'copy', id: 41 });
  for (let k = 0; k < 50 && !sent.some((m) => m.type === 'clip'); k++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.find((m) => m.type === 'clip'), { type: 'clip', id: 41, s: 'copied on the Mac' });
});

test('copy: an unchanged clipboard is still answered (after the wait); huge text is refused', async () => {
  const mk = (text) => rig({}, { execFile: (b, a, o, cb) => cb(null, text) });
  const same = mk('same'); ctl(same.s, { t: 'copy', id: 1 });
  for (let k = 0; k < 80 && !same.sent.length; k++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(same.sent[0], { type: 'clip', id: 1, s: 'same' });
  const big = mk('x'.repeat(200_001)); ctl(big.s, { t: 'copy', id: 2 });
  for (let k = 0; k < 80 && !big.sent.length; k++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(big.sent[0], { type: 'clip', id: 2, error: 'too-large' });
});

test('clipboard guard: started when connected, once, with the right command; stopped with the session', () => {
  const { s, children } = rig();
  s.startGuard(); s.startGuard();
  const g = children.filter((c) => c.args[0] === 'clip-guard');
  assert.equal(g.length, 1); assert.deepEqual(g[0].args, ['clip-guard']);
  s.close(); assert.ok(g[0].ended && g[0].killed);
});

test('clipboard guard: restarted if it died, and not started when CLIP_GUARD=0', () => {
  const a = rig(); a.s.startGuard(); a.s.guard.exit(1); a.s.startGuard();
  assert.equal(a.children.filter((c) => c.args[0] === 'clip-guard').length, 2);
  const b = rig({ CLIP_GUARD: '0' }); b.s.startGuard(); assert.equal(b.children.filter((c) => c.args[0] === 'clip-guard').length, 0);
});

test('connecting starts the clipboard guard together with the capture', async () => {
  const { rtc, made } = fakeRtc();
  const { s, children } = rig({}, { rtc, ice: async () => [[], []], execFile: (b, a, o, cb) => cb(null, '{}') });
  await s.start(); mock.timers.enable({ apis: ['setInterval'] });
  try { made.pc.handlers.state('connected'); assert.equal(children.filter((c) => c.args[0] === 'clip-guard').length, 1); } finally { s.close(); mock.timers.reset(); }
});

// ---- helper checks ----
test('checkAudio tells the page whether the virtual microphone exists (case-insensitive match)', () => {
  const run = (out, env) => { const { s, sent } = rig(env, { execFile: (bin, args, o, cb) => cb(null, out) }); s.checkAudio(); return sent; };
  assert.deepEqual(run('{"outputs":["iMac Speakers","BlackHole 2ch"]}', {}).at(-1), { type: 'audio', mic: true, device: 'BlackHole' });
  assert.equal(run('{"outputs":["iMac Speakers"]}', {}).at(-1).mic, false);
  assert.equal(run('{"outputs":["blackhole 16ch"]}', {}).at(-1).mic, true);
  assert.equal(run('{"outputs":["Loopback Audio"]}', { MIC_DEVICE: 'loopback' }).at(-1).mic, true);
  assert.deepEqual(run('not json', {}), []);  // a broken helper never crashes the session
});

test('checkPerms forwards the permission state and logs when Accessibility is missing', () => {
  const mk = (out) => { const r = rig({}, { execFile: (bin, args, o, cb) => { assert.deepEqual(args, ['check']); cb(null, out); } }); r.s.checkPerms(); return r; };
  const ok = mk('{"accessibility":true,"screen":true}'); assert.deepEqual(ok.sent.at(-1), { type: 'perm', accessibility: true, screen: true }); assert.equal(ok.logs.length, 0);
  const bad = mk('{"accessibility":false,"screen":true}'); assert.equal(bad.sent.at(-1).accessibility, false); assert.match(bad.logs[0], /Accessibility NOT granted/);
  assert.doesNotThrow(() => mk('garbage'));
});

// ---- signalling and lifecycle ----
test('signal passes the answer and ICE candidates to the peer connection; errors are logged, not thrown', () => {
  const { s, logs } = rig(); const calls = [];
  s.pc = { setRemoteDescription: (...a) => calls.push(['sdp', ...a]), addRemoteCandidate: (...a) => calls.push(['ice', ...a]) };
  s.signal({ type: 'sdp', sdp: 'v=0', sdpType: 'answer' }); s.signal({ type: 'ice', candidate: 'cand', mid: 'video' }); s.signal({ type: 'ice', candidate: 'c2' });
  s.signal({ type: 'ice' }); s.signal({ type: 'other' });
  assert.deepEqual(calls, [['sdp', 'v=0', 'answer'], ['ice', 'cand', 'video'], ['ice', 'c2', '0']]);
  s.pc = { setRemoteDescription() { throw new Error('boom'); } };
  assert.doesNotThrow(() => s.signal({ type: 'sdp', sdp: 'x', sdpType: 'answer' })); assert.match(logs.at(-1), /signal error: boom/);
});

test('close: stops every helper, closes the connection and socket, calls onClose once, and is idempotent', () => {
  const { s, children, closed, ws } = rig(); s.startHost(); ctl(s, { t: 'mic', v: 1 });
  let pcClosed = 0; s.pc = { close: () => pcClosed++ };
  s.close(); s.close();
  assert.ok(children.every((c) => c.killed), 'capture, input and audio helpers are killed');
  assert.equal(pcClosed, 1); assert.ok(ws.closedByUs); assert.deepEqual(closed, [s]); assert.equal(s.closed, true);
});

test('close tolerates a session that never connected', () => { const { s, closed } = rig(); assert.doesNotThrow(() => s.close()); assert.equal(closed.length, 1); });

// ---- negotiation (fake WebRTC) ----
function fakeRtc() {
  const made = { tracks: [], channels: [], ssrc: [], codecs: [], chains: [] };
  class PeerConnection { constructor(name, opts) { made.pc = this; made.opts = opts; this.handlers = {}; }
    onLocalDescription(f) { this.handlers.sdp = f; } onLocalCandidate(f) { this.handlers.ice = f; } onStateChange(f) { this.handlers.state = f; }
    createDataChannel(label, o) { const c = { label, o, onMessage(f) { this.cb = f; } }; made.channels.push(c); return c; }
    addTrack(m) { const t = { m, setMediaHandler(h) { this.handler = h; }, onMessage(f) { this.cb = f; } }; made.tracks.push(t); return t; }
    setLocalDescription() { made.offered = true; this.handlers.sdp?.('v=0 offer', 'offer'); }
    getSelectedCandidatePair() { return made.pair; } state() { return 'connected'; } rtt() { return 12; } close() { made.pcClosed = true; } }
  class Media { constructor(mid, dir) { this.mid = mid; this.dir = dir; made.ssrc.push(null); }
    addH264Codec(pt, p) { made.codecs.push(['h264', pt, p]); } addOpusCodec(pt) { made.codecs.push(['opus', pt]); } addSSRC(s, c) { this.ssrc = [s, c]; } }
  class Chain { constructor(...a) { this.args = a; this.chain = []; } addToChain(x) { this.chain.push(x); } }
  const mk = (n) => class extends Chain { constructor(...a) { super(...a); this.kind = n; } };
  return { made, rtc: { PeerConnection, Video: class extends Media {}, Audio: class extends Media {}, RtpPacketizer: mk('rtp'), H264RtpPacketizer: mk('h264'),
    RtpPacketizationConfig: class { constructor(ssrc, cname, pt, rate) { Object.assign(this, { ssrc, cname, pt, rate }); } }, RtcpSrReporter: mk('sr'), RtcpNackResponder: mk('nack'), PacingHandler: mk('pace') } };
}

test('start: sends the config, builds one video and one audio line plus two data channels, and offers once', async () => {
  const { rtc, made } = fakeRtc();
  const { s, sent } = rig({ STUN_URLS: 'stun:s:1' }, { rtc, ice: async () => [[{ urls: ['stun:s:1'] }], ['stun:s:1']] });
  await s.start();
  assert.deepEqual(sent[0], { type: 'config', iceServers: [{ urls: ['stun:s:1'] }], localCursor: true, fps: 60, audio: true });
  assert.equal(made.opts.disableAutoNegotiation, true); assert.deepEqual(made.opts.iceServers, ['stun:s:1']);
  assert.deepEqual(made.channels.map((c) => [c.label, c.o.ordered, c.o.maxRetransmits]), [['ctl', true, undefined], ['ptr', false, 0]]);
  assert.deepEqual(made.tracks.map((t) => [t.m.mid, t.m.dir]), [['video', 'SendOnly'], ['audio', 'SendRecv']]);
  assert.deepEqual(made.codecs, [['h264', 102, '42e01f'], ['opus', 111]]);
  assert.equal(made.tracks[0].m.ssrc[1], 'macrd'); assert.equal(made.tracks[1].m.ssrc[0], made.tracks[0].m.ssrc[0] + 1);
  assert.equal(s.rtp.cname, s.artp.cname, 'audio and video share a cname so the browser can lip-sync them');
  assert.deepEqual(made.tracks[0].handler.chain.map((c) => c.kind), ['sr', 'nack', 'pace']);
  assert.deepEqual(made.tracks[1].handler.chain.map((c) => c.kind), ['sr']);
  assert.equal(made.offered, true);
  assert.deepEqual(sent.at(-1), { type: 'sdp', sdp: 'v=0 offer', sdpType: 'offer' });
});

test('start with AUDIO=0 builds no audio line', async () => {
  const { rtc, made } = fakeRtc();
  const { s, sent } = rig({ AUDIO: '0' }, { rtc, ice: async () => [[], []] });
  await s.start();
  assert.deepEqual(made.tracks.map((t) => t.m.mid), ['video']); assert.equal(sent[0].audio, false); assert.equal(s.atrack, undefined);
});

test('start forwards the ICE port range when configured', async () => {
  const { rtc, made } = fakeRtc();
  await rig({ ICE_PORT_BEGIN: '50000', ICE_PORT_END: '50010' }, { rtc, ice: async () => [[], []] }).s.start();
  assert.deepEqual([made.opts.portRangeBegin, made.opts.portRangeEnd], [50000, 50010]);
});

test('the control channel feeds onCtl and the pointer channel feeds onInput; local candidates reach the page', async () => {
  const { rtc, made } = fakeRtc();
  const { s, sent } = rig({}, { rtc, ice: async () => [[], []] }); await s.start(); s.startHost();
  made.channels[0].cb(JSON.stringify({ t: 'q', v: 'sharp' })); assert.equal(s.quality, 'sharp');
  made.channels[1].cb('{"t":"m","x":0.5,"y":0.5}'); assert.equal(JSON.parse(s.inp.written[0]).t, 'm');
  made.pc.handlers.ice('cand', 'video'); assert.deepEqual(sent.at(-1), { type: 'ice', candidate: 'cand', mid: 'video' });
});

test('connecting reports the route (p2p or relay), checks permissions and microphone, and starts the helpers', async () => {
  for (const [pair, route] of [[{ local: { type: 'host' }, remote: { type: 'srflx' } }, 'p2p'], [{ local: { type: 'relay' }, remote: { type: 'host' } }, 'relay'], [undefined, 'p2p']]) {
    const { rtc, made } = fakeRtc(); made.pair = pair;
    const { s, sent, caps } = rig({}, { rtc, ice: async () => [[], []], execFile: (b, a, o, cb) => cb(null, '{}') });
    await s.start(); mock.timers.enable({ apis: ['setInterval'] });
    try { made.pc.handlers.state('connected'); assert.equal(sent.find((m) => m.type === 'route').route, route); assert.equal(caps().length, 1); } finally { s.close(); mock.timers.reset(); }
  }
});

test('a failed or closed connection ends the session', async () => {
  for (const st of ['failed', 'closed']) {
    const { rtc, made } = fakeRtc(); const { s } = rig({}, { rtc, ice: async () => [[], []] }); await s.start();
    made.pc.handlers.state(st); assert.equal(s.closed, true, st);
  }
});

test('a connection that stays disconnected for 8 s ends the session; one that recovers does not', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const a = fakeRtc(); const r1 = rig({}, { rtc: a.rtc, ice: async () => [[], []] }); await r1.s.start();
    a.made.pc.state = () => 'disconnected'; a.made.pc.handlers.state('disconnected'); mock.timers.tick(8000); assert.equal(r1.s.closed, true);
    const b = fakeRtc(); const r2 = rig({}, { rtc: b.rtc, ice: async () => [[], []] }); await r2.s.start();
    b.made.pc.handlers.state('disconnected'); mock.timers.tick(8000); assert.equal(r2.s.closed, false);  // state() says connected again
  } finally { mock.timers.reset(); }
});

test('microphone packets arriving on the audio track reach the mic helper', async () => {
  const { rtc, made } = fakeRtc(); const { s, mics } = rig({}, { rtc, ice: async () => [[], []] }); await s.start();
  ctl(s, { t: 'mic', v: 1 }); made.tracks[1].cb(rtp(1, 'hey'));
  assert.equal(mics()[0].written.length, 1);
});
