// One remote-desktop viewer: WebRTC session, capture/input helper processes, quality and screen-size control, sound and microphone.
import { spawn, execFile } from 'node:child_process';
import nodeDataChannel from 'node-datachannel';
import { Abr, abrFor, PRESET_PEAK_BITRATE, QUALITIES } from './abr.mjs';
import { parseControl } from './control.mjs';
import { captureArgs, inputArgs, guardArgs, micArgs, qualityCommands, isScreenSize } from './capture.mjs';
import { AudioClock, micFrame } from './audio.mjs';
import { readClipboard, writeClipboard, waitForCopy, CLIP_MAX_BYTES } from './clipboard.mjs';
import { sanitize } from './input.mjs';
import { buildIceServers } from './ice.mjs';
import { FrameReader } from './frames.mjs';

export class Session {
  // deps are injectable so tests can run a Session with fakes instead of real WebRTC and child processes
  constructor(ws, { cfg, log = () => {}, onClose = () => {}, spawn: sp = spawn, execFile: ef = execFile, rtc = nodeDataChannel, ice = buildIceServers } = {}) {
    this.ws = ws; this.cfg = cfg; this.log = log; this.onCloseCb = onClose; this.spawn = sp; this.execFile = ef; this.rtc = rtc; this.ice = ice;
    this.baseAbr = { start: this.cfg.startBitrate, max: this.cfg.maxBitrate, maxWidth: this.cfg.maxWidth };
    this.abr = new Abr(this.baseAbr);
    this.quality = 'auto';
    this.audioClock = new AudioClock();
    this.screen = 'normal';
    this.closed = false;
    this.lastKey = 0;
    this.stats = { frames: 0, bytes: 0 };
    this.lastBytes = 0;
  }

  send(o) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }

  async start() {
    const [browserIce, serverIce] = await this.ice(this.cfg, { log: this.log });
    this.send({ type: 'config', iceServers: browserIce, localCursor: this.cfg.localCursor, fps: this.cfg.fps, audio: this.cfg.audio });
    // Negotiate once, explicitly, after the video track and channels exist. With auto-negotiation libdatachannel offers
    // as soon as the first channel is created, racing addTrack: the client can then answer an offer with no video.
    const pc = this.pc = new this.rtc.PeerConnection('macrd', {
      iceServers: serverIce,
      disableAutoNegotiation: true,
      ...(this.cfg.portBegin ? { portRangeBegin: this.cfg.portBegin, portRangeEnd: this.cfg.portEnd } : {}),
    });
    pc.onLocalDescription((sdp, type) => this.send({ type: 'sdp', sdp, sdpType: type }));
    pc.onLocalCandidate((candidate, mid) => this.send({ type: 'ice', candidate, mid }));
    pc.onStateChange((s) => {
      this.log('pc', s);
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

    const video = new this.rtc.Video('video', 'SendOnly');
    video.addH264Codec(102, '42e01f');
    const ssrc = 0x4d52440 + (Math.random() * 0xffff | 0);
    video.addSSRC(ssrc, 'macrd');  // declared in the SDP so the receiver can tell video and audio packets apart
    this.rtp = new this.rtc.RtpPacketizationConfig(ssrc, 'macrd', 102, 90000);
    const track = this.track = pc.addTrack(video);
    const pack = new this.rtc.H264RtpPacketizer('StartSequence', this.rtp, 1200);
    pack.addToChain(new this.rtc.RtcpSrReporter(this.rtp));
    pack.addToChain(new this.rtc.RtcpNackResponder(512));  // retransmit lost packets: cheap recovery within one RTT
    pack.addToChain(new this.rtc.PacingHandler(Math.max(this.cfg.maxBitrate, PRESET_PEAK_BITRATE) * 1.3, 5));  // smooth keyframe bursts
    track.setMediaHandler(pack);

    // Sound: Mac -> iPad as Opus. The same m-line is send+receive so the iPad microphone can come back on it later
    // (meetings); nothing is sent that way until the page asks for it.
    if (this.cfg.audio) {
      const au = new this.rtc.Audio('audio', 'SendRecv');
      au.addOpusCodec(111);
      au.addSSRC(ssrc + 1, 'macrd');
      this.artp = new this.rtc.RtpPacketizationConfig(ssrc + 1, 'macrd', 111, 48000);  // same cname as video: the browser lip-syncs them
      const at = this.atrack = pc.addTrack(au);
      const ap = new this.rtc.RtpPacketizer(this.artp);
      ap.addToChain(new this.rtc.RtcpSrReporter(this.artp));
      at.setMediaHandler(ap);
      at.onMessage((m) => this.onMicRtp(m));
    }
    pc.setLocalDescription();
  }

  onConnected() {
    const sel = this.pc.getSelectedCandidatePair();
    const path = sel ? `${sel.local.type}->${sel.remote.type}` : 'unknown';
    this.route = sel && (sel.local.type === 'relay' || sel.remote.type === 'relay') ? 'relay' : 'p2p';
    this.log(`connected via ${path} (${this.route})`);
    this.send({ type: 'route', route: this.route, path });
    this.checkPerms();
    this.checkAudio();
    this.startGuard();
    this.startHost();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  checkAudio() {  // tell the page whether the iPad microphone has somewhere to go on this Mac
    this.execFile(this.cfg.hostBin, ['devices'], { timeout: 5000 }, (err, out) => {
      try {
        const names = JSON.parse(out).outputs;
        this.send({ type: 'audio', mic: names.some((n) => n.toLowerCase().includes(this.cfg.micDevice.toLowerCase())), device: this.cfg.micDevice });
      } catch {}
    });
  }

  checkPerms() {  // macOS drops injected input silently without Accessibility, so surface it in the UI
    this.execFile(this.cfg.hostBin, ['check'], { timeout: 5000 }, (err, out) => {
      try { const p = JSON.parse(out); this.send({ type: 'perm', ...p }); if (!p.accessibility) this.log('Accessibility NOT granted: input will be ignored'); } catch {}
    });
  }

  startHost() {
    this.audioClock.reset();  // a new capture starts a new audio timeline
    this.cap = this.spawn(this.cfg.hostBin, captureArgs(this.cfg, { bitrate: this.abr.bitrate, width: this.abr.width, screen: this.screen, quality: this.quality }), { stdio: ['pipe', 'pipe', 'inherit'] });
    const reader = new FrameReader((au, key, us, audio) => (audio ? this.onAudio(au, us) : this.onFrame(au, key, us)));
    this.cap.stdout.on('data', (d) => reader.push(d));
    this.cap.stdin.on('error', () => {});
    this.cap.on('exit', (c) => { this.log('capture exited', c); if (!this.closed) setTimeout(() => !this.closed && this.startHost(), 1500); });
    // One input helper per session. Capture may restart many times; spawning input here each time leaked a helper per restart.
    if (!this.inp || this.inp.exitCode !== null) {
      this.inp = this.spawn(this.cfg.hostBin, inputArgs(this.cfg), { stdio: ['pipe', 'ignore', 'inherit'] });
      this.inp.stdin.on('error', () => {});
    }
  }

  // While connected, the Mac clipboard stays Mac-only: Handoff / Universal Clipboard would otherwise put what was last copied
  // on the iPad onto it, and Cmd+V would paste that. The helper restores the Mac's own content (see macrd-host clip-guard).
  startGuard() {
    if (!this.cfg.clipGuard || (this.guard && this.guard.exitCode === null)) return;
    this.guard = this.spawn(this.cfg.hostBin, guardArgs(), { stdio: ['pipe', 'ignore', 'inherit'] });
    this.guard.stdin.on('error', () => {});
  }

  // Bigger text: the Mac's screen is switched to a smaller "looks like" size by the capture helper. macOS undoes it
  // when that helper exits (session ends, server stops or crashes), so the Mac can never be left in the odd size.
  setScreen(v) {
    if (!isScreenSize(v) || v === this.screen) return;
    this.screen = v;
    this.log('screen size', v);
    if (this.cap) this.cap.kill();  // the exit handler starts a new capture with the new size
  }

  setQuality(q) {  // low | auto | sharp | max, chosen in the page
    if (!QUALITIES.includes(q) || q === this.quality) return;
    this.quality = q;
    this.abr = abrFor(q, this.baseAbr);
    this.lastBitrate = this.abr.bitrate; this.lastWidth = this.abr.width;
    for (const c of qualityCommands(this.abr, q)) this.host(c);
    this.keyframe();
    this.log('quality', q, `${this.abr.width}px @ ${this.abr.bitrate / 1e6} Mbps start`);
  }

  host(cmd) { this.cap?.stdin.writable && this.cap.stdin.write(cmd + '\n'); }
  keyframe() { if (!this.cap) return; const n = Date.now(); if (n - this.lastKey > 400) { this.lastKey = n; this.host('keyframe'); } }

  onFrame(au, key, us) {
    if (this.closed || !this.track?.isOpen()) return;
    // No send-queue backpressure here: the encoder caps bursts (1.5x target) and the ABR loop reacts to
    // loss/RTT growth, which is where a congested link actually shows up.
    this.rtp.timestamp = Math.floor((us * 9) / 100) >>> 0;  // 90 kHz clock from capture time
    this.track.sendMessageBinary(au);
    this.stats.frames++; this.stats.bytes += au.length;
  }

  onAudio(opus, us) {
    if (this.closed || !this.atrack?.isOpen()) return;
    this.artp.timestamp = this.audioClock.stamp(us);
    this.atrack.sendMessageBinary(opus);
  }

  // iPad microphone -> a virtual audio device on the Mac (BlackHole), which a meeting app picks as its microphone.
  micStart() {
    if (this.mic && this.mic.exitCode === null) return;
    const p = this.mic = this.spawn(this.cfg.hostBin, micArgs(this.cfg), { stdio: ['pipe', 'ignore', 'inherit'] });
    p.stdin.on('error', () => {});
    this.lastMicSeq = -1;
    p.on('exit', (code) => {
      if (this.mic === p) this.mic = null;
      if (code === 3) { this.log(`mic: no audio device named like "${this.cfg.micDevice}"`); this.send({ type: 'audio', mic: false, device: this.cfg.micDevice }); }
    });
  }
  micStop() { try { this.mic?.stdin.end(); this.mic?.kill(); } catch {} this.mic = null; }
  onMicRtp(m) {
    const p = this.mic;
    if (!p || p.exitCode !== null || !p.stdin.writable) return;
    const f = micFrame(m, this.lastMicSeq);
    if (!f) return;
    this.lastMicSeq = f.seq;
    p.stdin.write(f.frame);
  }

  // Work that must happen in order around a clipboard change: setting the Mac clipboard, and the key presses after it.
  // The queue only exists while there is work in it; otherwise input is written straight through.
  queue(task) {
    this.queueLen = (this.queueLen || 0) + 1;
    const p = (this.tail ?? Promise.resolve()).then(task).catch(() => {}).then(() => { if (--this.queueLen === 0) this.tail = null; });
    return (this.tail = p);
  }

  onInput(m) {
    const e = sanitize(typeof m === 'string' ? m : m.toString());
    if (!e) return;
    const write = () => { if (this.inp?.stdin.writable) this.inp.stdin.write(JSON.stringify(e) + '\n'); };
    // While the Mac clipboard is being replaced (paste), input waits behind it, so the Cmd+V that follows pastes the new text.
    if (this.queueLen > 0) this.queue(write); else write();
  }

  // iPad -> Mac: put the text on the Mac clipboard. Key presses sent after it are held until it is done.
  onClip(text) {
    if (text === null) { this.send({ type: 'clip', error: 'too-large' }); return; }
    this.queue(async () => { if (!(await writeClipboard(this.spawn, this.cfg.pbcopy, text))) this.log('clipboard: pbcopy failed'); });
  }

  // Mac -> iPad: the user pressed copy/cut. Wait for the Mac app to copy, then send the clipboard text back.
  async onCopy(id) {
    const before = await readClipboard(this.execFile, this.cfg.pbpaste);
    const text = await waitForCopy({ read: () => readClipboard(this.execFile, this.cfg.pbpaste), before });
    if (Buffer.byteLength(text) > CLIP_MAX_BYTES) return this.send({ type: 'clip', id, error: 'too-large' });
    this.send({ type: 'clip', id, s: text });
  }

  onCtl(m) {
    const c = parseControl(m, { maxFps: this.cfg.fps });
    if (!c) return;
    switch (c.kind) {
      case 'stats': return this.onStats(c);
      case 'key': return this.keyframe();
      case 'quality': return this.setQuality(c.value);
      case 'screen': return this.setScreen(c.value);
      case 'mic': return c.on ? this.micStart() : this.micStop();
      case 'clip': return this.onClip(c.text);
      case 'copy': return void this.onCopy(c.id);
      case 'fps': return this.host(`fps ${c.value}`);
      default: return this.onInput(c.raw);  // clicks/keys/scroll/text travel here (reliable, ordered)
    }
  }

  onStats({ lossPct, freezes }) {  // client receive-side view, once per second
    const sample = { lossPct, freezes, rttMs: this.pc.rtt() ?? null };
    const r = this.abr.update(sample);
    if (r.bitrate !== this.lastBitrate) { this.host(`bitrate ${r.bitrate}`); this.lastBitrate = r.bitrate; }
    if (r.width !== this.lastWidth) { this.host(`width ${r.width}`); this.lastWidth = r.width; }
    if (r.keyframe) this.keyframe();
    this.send({ type: 'status', bitrate: r.bitrate, width: r.width, rtt: sample.rttMs, route: this.route, congested: r.congested });
  }

  tick() { /* reserved for server-side stats/log */ }

  signal(m) {
    try {
      if (m.type === 'sdp') this.pc.setRemoteDescription(m.sdp, m.sdpType);
      else if (m.type === 'ice' && m.candidate) this.pc.addRemoteCandidate(m.candidate, m.mid ?? '0');
    } catch (e) { this.log('signal error:', e.message); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.micStop();
    for (const p of [this.cap, this.inp, this.guard]) { try { p?.stdin.end(); p?.kill(); } catch {} }
    try { this.pc?.close(); } catch {}
    try { this.ws.close(); } catch {}
    this.onCloseCb(this);
    this.log('session closed', JSON.stringify(this.stats));
  }
}
