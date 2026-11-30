// macrd accel server: WebRTC fast path next to Guacamole.
//   browser <== WebRTC (UDP, P2P via ICE; TURN only if needed) ==> this process <== pipes ==> macrd-host
// Signaling and the web client ride the existing HTTPS tunnel under /fast/. Auth is Guacamole's own
// login (incl. TOTP): the client sends its Guacamole token and we validate it against Guacamole.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import nodeDataChannel from 'node-datachannel';
import { Abr } from './abr.mjs';
import { sanitize } from './input.mjs';

const { PeerConnection, Video, RtpPacketizationConfig, H264RtpPacketizer, RtcpSrReporter, RtcpNackResponder, PacingHandler } = nodeDataChannel;
const here = path.dirname(fileURLToPath(import.meta.url));
const env = (k, d) => process.env[k] ?? d;

const cfg = {
  host: env('HOST', '127.0.0.1'),
  port: +env('PORT', 8090),
  guacUrl: env('GUAC_URL', 'http://127.0.0.1:8080/guacamole').replace(/\/$/, ''),
  guacSource: env('GUAC_DATASOURCE', 'postgresql'),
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
async function validToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9]{16,128}$/.test(token)) return false;
  try {
    const r = await fetch(`${cfg.guacUrl}/api/session/data/${cfg.guacSource}/connectionGroups/ROOT/tree?token=${token}`,
      { signal: AbortSignal.timeout(4000) });
    return r.ok;
  } catch (e) { log('guacamole auth check failed:', e.message); return false; }
}

// ---------- ICE servers ----------
// Returns [browserIceServers, serverIceStrings]. Cloudflare TURN credentials are minted per session.
async function iceServers() {
  const browser = [{ urls: cfg.stun }];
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
    const pc = this.pc = new PeerConnection('macrd', {
      iceServers: serverIce,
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
    this.inp = spawn(cfg.hostBin, ['input', ...(cfg.display ? ['--display', cfg.display] : [])], { stdio: ['pipe', 'ignore', 'inherit'] });
    this.inp.stdin.on('error', () => {});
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

const server = http.createServer(async (req, res) => {
  let p = new URL(req.url, 'http://x').pathname;
  // Login is Guacamole's own endpoint. Forward only that one call, so the page can sign in when it is
  // opened directly on this port (behind the tunnel /guacamole goes to Guacamole itself).
  if (req.method === 'POST' && p === '/guacamole/api/tokens') {
    const chunks = []; let n = 0;
    for await (const c of req) { if ((n += c.length) > 4096) { res.writeHead(413).end(); return; } chunks.push(c); }
    try {
      const h = { 'Content-Type': 'application/x-www-form-urlencoded' };
      if (req.headers['cf-connecting-ip']) h['CF-Connecting-IP'] = req.headers['cf-connecting-ip'];  // keep the real IP for Guacamole's ban logic
      const r = await fetch(`${cfg.guacUrl}/api/tokens`, { method: 'POST', headers: h, body: Buffer.concat(chunks), signal: AbortSignal.timeout(8000) });
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' }).end(Buffer.from(await r.arrayBuffer()));
    } catch { res.writeHead(502).end(); }
    return;
  }
  if (p === cfg.base) { res.writeHead(301, { Location: cfg.base + '/' }).end(); return; }
  if (p.startsWith(cfg.base + '/')) p = p.slice(cfg.base.length);
  if (p === '/healthz') { res.writeHead(200).end('ok'); return; }
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(webDir, p));
  if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, sock, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p !== '/ws' && p !== cfg.base + '/ws') { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws) => {
  let session = null, authed = false;
  const dropTimer = setTimeout(() => !authed && ws.close(), 10_000);  // must authenticate quickly
  ws.on('message', async (data) => {
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (!authed) {
      if (m.type !== 'hello') return;
      if (!(await validToken(m.token))) { ws.send(JSON.stringify({ type: 'denied' })); ws.close(); return; }
      authed = true; clearTimeout(dropTimer);
      active?.close();  // newest viewer wins: reconnecting from the iPad never waits for a stale session
      session = active = new Session(ws);
      session.start().catch((e) => { log('start failed:', e); session.close(); });
      return;
    }
    session?.signal(m);
  });
  ws.on('close', () => { clearTimeout(dropTimer); session?.close(); });
});

execFile(cfg.hostBin, ['check'], { timeout: 5000 }, (e, out) => log('macOS permissions for this process:', e ? 'check failed: ' + e.message : out.trim()));
server.listen(cfg.port, cfg.host, () => log(`macrd accel on http://${cfg.host}:${cfg.port}${cfg.base}/ (guacamole: ${cfg.guacUrl})`));
process.on('SIGINT', () => { active?.close(); process.exit(0); });
process.on('SIGTERM', () => { active?.close(); process.exit(0); });
