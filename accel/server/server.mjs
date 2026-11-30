// macrd accel server: remote desktop over WebRTC.
//   browser <== WebRTC (UDP, P2P via ICE; TURN only if needed) ==> this process <== pipes ==> macrd-host
// Signaling and the web client ride the HTTPS tunnel under /fast/. Login (password, TOTP, passkeys) is
// Better Auth (auth.mjs); the WebSocket is only accepted for a valid session cookie.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import nodeDataChannel from 'node-datachannel';
import { Abr } from './abr.mjs';
import { sanitize } from './input.mjs';
import { toNodeHandler } from 'better-auth/node';
import { createAuth, sessionFromHeaders, listUsers, BASE_PATH } from './auth.mjs';

const { PeerConnection, Video, RtpPacketizationConfig, H264RtpPacketizer, RtcpSrReporter, RtcpNackResponder, PacingHandler } = nodeDataChannel;
const here = path.dirname(fileURLToPath(import.meta.url));
const env = (k, d) => process.env[k] ?? d;

const cfg = {
  host: env('HOST', '127.0.0.1'),
  port: +env('PORT', 8090),
  publicUrl: env('PUBLIC_URL', 'http://localhost:8090').replace(/\/$/, ''),  // what the iPad opens; passkeys bind to its hostname
  dataDir: env('DATA_DIR', path.join(here, '../data')),
  hostBin: env('HOST_BIN', path.join(here, '../bin/macrd-host')),
  display: env('DISPLAY_ID', ''),
  fps: +env('FPS', 60),
  maxWidth: +env('MAX_WIDTH', 1920),
  maxBitrate: +env('MAX_BITRATE', 8_000_000),
  startBitrate: +env('START_BITRATE', 3_000_000),
  localCursor: env('CURSOR', 'local') === 'local',
  stun: env('STUN_URLS', 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302').split(',').filter(Boolean),
  turnUrls: env('TURN_URLS', ''), turnUser: env('TURN_USERNAME', ''), turnCred: env('TURN_CREDENTIAL', ''),
  cfTurnKey: env('CF_TURN_KEY_ID', ''), cfTurnToken: env('CF_TURN_API_TOKEN', ''),
  portBegin: +env('ICE_PORT_BEGIN', 0), portEnd: +env('ICE_PORT_END', 0),
  base: env('BASE_PATH', '/fast'),
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- auth ----------
const auth = await createAuth({ dataDir: cfg.dataDir, publicUrl: cfg.publicUrl });
const authHandler = toNodeHandler(auth);
const origin = new URL(cfg.publicUrl).origin;

// ---------- ICE servers ----------
// Returns [browserIceServers, serverIceStrings]. Cloudflare TURN credentials are minted per session.
async function iceServers() {
  const browser = cfg.stun.length ? [{ urls: cfg.stun }] : [];  // an entry with no URLs makes RTCPeerConnection throw
  const server = [...cfg.stun];
  const add = (urls, username, credential) => {
    browser.push({ urls, username, credential });
    for (const u of urls) {
      const m = /^(turns?):(.+)$/.exec(u);
      if (m) server.push(`${m[1]}:${encodeURIComponent(username)}:${encodeURIComponent(credential)}@${m[2]}`);
    }
  };
  if (cfg.cfTurnKey && cfg.cfTurnToken) {
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfg.cfTurnKey}/credentials/generate-ice-servers`, {
        method: 'POST', signal: AbortSignal.timeout(4000),
        headers: { Authorization: `Bearer ${cfg.cfTurnToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 3600 }),
      });
      const j = await r.json();
      for (const s of j.iceServers ?? []) {
        const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]);
        if (s.username) add(urls.filter((u) => u.startsWith('turn')), s.username, s.credential);
      }
    } catch (e) { log('cloudflare TURN failed:', e.message); }
  } else if (cfg.turnUrls) add(cfg.turnUrls.split(','), cfg.turnUser, cfg.turnCred);
  return [browser, server];
}

// ---------- host helper processes ----------
class FrameReader {  // parses [u32 len][u8 flags][u64 us][annexb]
  constructor(onFrame) { this.buf = Buffer.alloc(0); this.onFrame = onFrame; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) return;
      const key = (this.buf[4] & 1) === 1;
      const us = Number(this.buf.readBigUInt64BE(5));
      this.onFrame(this.buf.subarray(13, 4 + len), key, us);
      this.buf = this.buf.subarray(4 + len);
    }
  }
}

// ---------- one viewer at a time; a new one replaces the old ----------
let active = null;

class Session {
  constructor(ws) {
    this.ws = ws;
    this.abr = new Abr({ start: cfg.startBitrate, max: cfg.maxBitrate, maxWidth: cfg.maxWidth });
    this.closed = false;
    this.lastKey = 0;
    this.stats = { frames: 0, bytes: 0 };
    this.lastBytes = 0;
  }

  send(o) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }

  async start() {
    const [browserIce, serverIce] = await iceServers();
    this.send({ type: 'config', iceServers: browserIce, localCursor: cfg.localCursor, fps: cfg.fps });
    // Negotiate once, explicitly, after the video track and channels exist. With auto-negotiation libdatachannel offers
    // as soon as the first channel is created, racing addTrack: the client can then answer an offer with no video.
    const pc = this.pc = new PeerConnection('macrd', {
      iceServers: serverIce,
      disableAutoNegotiation: true,
      ...(cfg.portBegin ? { portRangeBegin: cfg.portBegin, portRangeEnd: cfg.portEnd } : {}),
    });
    pc.onLocalDescription((sdp, type) => this.send({ type: 'sdp', sdp, sdpType: type }));
    pc.onLocalCandidate((candidate, mid) => this.send({ type: 'ice', candidate, mid }));
    pc.onStateChange((s) => {
      log('pc', s);
      if (s === 'connected') this.onConnected();
      if (s === 'failed' || s === 'closed') this.close();
      if (s === 'disconnected') setTimeout(() => !this.closed && pc.state() === 'disconnected' && this.close(), 8000);
    });

    // Reliable channel for clicks/keys/control; unreliable+unordered one for pointer moves, so a lost
    // move packet is never waited for (no head-of-line blocking: the point of not using a WebSocket).
    const ctl = this.ctl = pc.createDataChannel('ctl', { ordered: true });
    const ptr = pc.createDataChannel('ptr', { ordered: false, maxRetransmits: 0 });
    ctl.onMessage((m) => this.onCtl(m));
    ptr.onMessage((m) => this.onInput(m));

    const video = new Video('video', 'SendOnly');
    video.addH264Codec(102, '42e01f');
    const ssrc = 0x4d52440 + (Math.random() * 0xffff | 0);
    this.rtp = new RtpPacketizationConfig(ssrc, 'macrd', 102, 90000);
    const track = this.track = pc.addTrack(video);
    const pack = new H264RtpPacketizer('StartSequence', this.rtp, 1200);
    pack.addToChain(new RtcpSrReporter(this.rtp));
    pack.addToChain(new RtcpNackResponder(512));  // retransmit lost packets: cheap recovery within one RTT
    pack.addToChain(new PacingHandler(cfg.maxBitrate * 1.3, 5));  // smooth keyframe bursts
    track.setMediaHandler(pack);
    pc.setLocalDescription();
  }

  onConnected() {
    const sel = this.pc.getSelectedCandidatePair();
    const path = sel ? `${sel.local.type}->${sel.remote.type}` : 'unknown';
    this.route = sel && (sel.local.type === 'relay' || sel.remote.type === 'relay') ? 'relay' : 'p2p';
    log(`connected via ${path} (${this.route})`);
    this.send({ type: 'route', route: this.route, path });
    this.checkPerms();
    this.startHost();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  checkPerms() {  // macOS drops injected input silently without Accessibility, so surface it in the UI
    execFile(cfg.hostBin, ['check'], { timeout: 5000 }, (err, out) => {
      try { const p = JSON.parse(out); this.send({ type: 'perm', ...p }); if (!p.accessibility) log('Accessibility NOT granted: input will be ignored'); } catch {}
    });
  }

  startHost() {
    const a = ['capture', '--fps', cfg.fps, '--bitrate', this.abr.bitrate, '--max-width', this.abr.width, '--cursor', cfg.localCursor ? 0 : 1];
    if (cfg.display) a.push('--display', cfg.display);
    this.cap = spawn(cfg.hostBin, a.map(String), { stdio: ['pipe', 'pipe', 'inherit'] });
    const reader = new FrameReader((au, key, us) => this.onFrame(au, key, us));
    this.cap.stdout.on('data', (d) => reader.push(d));
    this.cap.stdin.on('error', () => {});
    this.cap.on('exit', (c) => { log('capture exited', c); if (!this.closed) setTimeout(() => !this.closed && this.startHost(), 1500); });
    // One input helper per session. Capture may restart many times; spawning input here each time leaked a helper per restart.
    if (!this.inp || this.inp.exitCode !== null) {
      this.inp = spawn(cfg.hostBin, ['input', ...(cfg.display ? ['--display', cfg.display] : [])], { stdio: ['pipe', 'ignore', 'inherit'] });
      this.inp.stdin.on('error', () => {});
    }
  }

  host(cmd) { this.cap?.stdin.writable && this.cap.stdin.write(cmd + '\n'); }
  keyframe() { const n = Date.now(); if (n - this.lastKey > 400) { this.lastKey = n; this.host('keyframe'); } }

  onFrame(au, key, us) {
    if (this.closed || !this.track?.isOpen()) return;
    // No send-queue backpressure here: the encoder caps bursts (1.5x target) and the ABR loop reacts to
    // loss/RTT growth, which is where a congested link actually shows up.
    this.rtp.timestamp = Math.floor((us * 9) / 100) >>> 0;  // 90 kHz clock from capture time
    this.track.sendMessageBinary(au);
    this.stats.frames++; this.stats.bytes += au.length;
  }

  onInput(m) {
    const e = sanitize(typeof m === 'string' ? m : m.toString());
    if (e && this.inp?.stdin.writable) this.inp.stdin.write(JSON.stringify(e) + '\n');
  }

  onCtl(m) {
    const s = typeof m === 'string' ? m : m.toString();
    let o; try { o = JSON.parse(s); } catch { return; }
    if (o?.t === 'stats') {  // client receive-side view, once per second
      const sample = { lossPct: +o.lossPct || 0, freezes: +o.freezes || 0, rttMs: this.pc.rtt() ?? null };
      const r = this.abr.update(sample);
      if (r.bitrate !== this.lastBitrate) { this.host(`bitrate ${r.bitrate}`); this.lastBitrate = r.bitrate; }
      if (r.width !== this.lastWidth) { this.host(`width ${r.width}`); this.lastWidth = r.width; }
      if (r.keyframe) this.keyframe();
      this.send({ type: 'status', bitrate: r.bitrate, width: r.width, rtt: sample.rttMs, route: this.route, congested: r.congested });
    } else if (o?.t === 'key') this.keyframe();
    else if (o?.t === 'fps') this.host(`fps ${Math.max(5, Math.min(cfg.fps, +o.v || cfg.fps))}`);
    else this.onInput(s);  // clicks/keys/scroll/text travel here (reliable, ordered)
  }

  tick() { /* reserved for server-side stats/log */ }

  signal(m) {
    try {
      if (m.type === 'sdp') this.pc.setRemoteDescription(m.sdp, m.sdpType);
      else if (m.type === 'ice' && m.candidate) this.pc.addRemoteCandidate(m.candidate, m.mid ?? '0');
    } catch (e) { log('signal error:', e.message); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const p of [this.cap, this.inp]) { try { p?.stdin.end(); p?.kill(); } catch {} }
    try { this.pc?.close(); } catch {}
    try { this.ws.close(); } catch {}
    if (active === this) active = null;
    log('session closed', JSON.stringify(this.stats));
  }
}

// ---------- http + websocket ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const webDir = path.join(here, '../web');

// Cloudflare's Browser Cache TTL can override our headers and keep scripts in browsers for weeks, which left an iPad
// running a stale client.js. Scripts are therefore referenced by content hash: a changed file is a new URL.
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'";
const hashCache = new Map();
function versioned(file) {
  const st = fs.statSync(file), c = hashCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c.v;
  const v = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
  hashCache.set(file, { mtime: st.mtimeMs, v });
  return v;
}
function sendIndex(res) {
  let html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const assets = { 'client.js': path.join(webDir, 'client.js'), 'vendor/webauthn.js': path.join(here, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js') };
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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  let p = u.pathname;
  const hasVersion = /^[0-9a-f]{10}$/.test(u.searchParams.get('v') || '');
  if (p.startsWith(BASE_PATH + '/')) return authHandler(req, res);
  if (p === cfg.base) { res.writeHead(301, { Location: cfg.base + '/' }).end(); return; }
  if (p.startsWith(cfg.base + '/')) p = p.slice(cfg.base.length);
  if (p === '/healthz') { res.writeHead(200).end('ok'); return; }
  if (p === '/') p = '/index.html';
  if (p === '/index.html') return sendIndex(res);
  if (p === '/vendor/webauthn.js') {  // SimpleWebAuthn browser bundle, served locally (no CDN, no build step)
    return sendFile(res, path.join(here, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js'), { 'Content-Type': MIME['.js'], 'Cache-Control': hasVersion ? 'public, max-age=31536000, immutable' : 'no-store', 'X-Content-Type-Options': 'nosniff' });
  }
  const file = path.normalize(path.join(webDir, p));
  if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hasVersion ? 'public, max-age=31536000, immutable' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': CSP,
  });
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', async (req, sock, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  const deny = (code, why) => { log('websocket refused:', why); sock.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); sock.destroy(); };
  if (p !== '/ws' && p !== cfg.base + '/ws') return sock.destroy();
  if (req.headers.origin !== origin) return deny('403 Forbidden', `bad origin ${req.headers.origin}`);  // blocks other sites riding your cookie
  const sess = await sessionFromHeaders(auth, req.headers);
  if (!sess) return deny('401 Unauthorized', 'no valid session');
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, sess.user));
});

wss.on('connection', (ws, user) => {
  active?.close();  // newest viewer wins: reconnecting from the iPad never waits for a stale session
  const session = active = new Session(ws);
  log(`viewer connected: ${user.username || user.name}`);
  session.start().catch((e) => { log('start failed:', e); session.close(); });
  ws.on('message', (data) => { let m; try { m = JSON.parse(data.toString()); } catch { return; } session.signal(m); });
  ws.on('close', () => session.close());
});

execFile(cfg.hostBin, ['check'], { timeout: 5000 }, (e, out) => log('macOS permissions for this process:', e ? 'check failed: ' + e.message : out.trim()));
const accounts = await listUsers(auth);
if (!accounts.length) log(`NO ACCOUNTS: nobody can sign in. Create one: PUBLIC_URL=${cfg.publicUrl} node ${path.join(here, 'users.mjs')} add <username>`);
else log(`accounts: ${accounts.map((u) => u.username + (u.twoFactor ? ' (2fa)' : '')).join(', ')}`);
server.listen(cfg.port, cfg.host, () => log(`macrd accel on http://${cfg.host}:${cfg.port}${cfg.base}/ (public url: ${cfg.publicUrl})`));
process.on('SIGINT', () => { active?.close(); process.exit(0); });
process.on('SIGTERM', () => { active?.close(); process.exit(0); });
