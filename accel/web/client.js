// Browser client: WebRTC video in, input out over data channels. iPad-first.
const $ = (s) => document.querySelector(s);
const video = $('#v'), stage = $('#stage'), cursorEl = $('#cursor'), bar = $('#bar'), hud = $('#hud');
let ws, pc, ctl, ptr, cfg = { localCursor: true }, status = {}, route = '', retryTimer, wantRetry = true, gotConfig = false;

// ---------- login: Better Auth (password, authenticator code, passkey). The session is an httpOnly cookie. ----------
const WA = window.SimpleWebAuthnBrowser;
async function api(path, body, method = body ? 'POST' : 'GET') {
  const r = await fetch('auth' + path, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch {}
  return { ok: r.ok, status: r.status, data };
}
const errText = (r) => (r.status === 429 ? 'Too many attempts. Wait a few minutes.' : r.data?.message || 'That did not work');
const err = (t = '') => { $('#err').textContent = t; };
function showLogin(msg = '') {
  teardown(); wantRetry = false;
  $('#login').classList.add('show'); twoStep = false; useBackup = false;
  $('#t').placeholder = '6-digit code'; $('#t').setAttribute('inputmode', 'numeric'); $('#bk').textContent = 'Use a backup code instead';
  for (const id of ['#u', '#p']) $(id).style.display = ''; for (const id of ['#t', '#bk']) $(id).style.display = 'none';
  $('#pk').style.display = WA?.browserSupportsWebAuthn?.() ? '' : 'none';
  err(msg);
}
function loggedIn() { $('#login').classList.remove('show'); $('#p').value = ''; $('#t').value = ''; connect(); }

var twoStep = false, useBackup = false;
$('#lf').addEventListener('submit', async (e) => {
  e.preventDefault(); err();
  if (twoStep) {
    const code = $('#t').value.trim().replace(/\s/g, '');
    const r = useBackup ? await api('/two-factor/verify-backup-code', { code }) : await api('/two-factor/verify-totp', { code });
    return r.ok ? loggedIn() : err(errText(r));
  }
  const r = await api('/sign-in/username', { username: $('#u').value.trim().toLowerCase(), password: $('#p').value });
  if (r.ok && r.data?.twoFactorRedirect) {
    twoStep = true;
    for (const id of ['#u', '#p', '#pk']) $(id).style.display = 'none';
    for (const id of ['#t', '#bk']) $(id).style.display = '';
    $('#t').focus(); err('Enter the code from your authenticator app');
  } else if (r.ok) loggedIn(); else err(errText(r));
});
$('#bk').onclick = (e) => {
  e.preventDefault(); useBackup = !useBackup;
  $('#t').placeholder = useBackup ? 'Backup code' : '6-digit code'; $('#t').removeAttribute('inputmode');
  $('#bk').textContent = useBackup ? 'Use the authenticator code instead' : 'Use a backup code instead';
};
$('#pk').onclick = async () => {
  err();
  const o = await api('/passkey/generate-authenticate-options');
  if (!o.ok) return err(errText(o));
  let res; try { res = await WA.startAuthentication({ optionsJSON: o.data }); } catch { return err('Passkey cancelled'); }
  const { clientExtensionResults, ...response } = res;
  const v = await api('/passkey/verify-authentication', { response });
  v.ok ? loggedIn() : err(errText(v));
};

// ---------- security panel: add a passkey, set up an authenticator app, sign out ----------
const secMsg = (t) => { $('#secMsg').textContent = t || ''; };
$('#bSec').onclick = () => { $('#sec').classList.add('show'); secMsg(); };
$('#secClose').onclick = () => $('#sec').classList.remove('show');
$('#signOut').onclick = async () => { await api('/sign-out', {}); $('#sec').classList.remove('show'); showLogin('Signed out'); };
$('#addPk').onclick = async () => {
  secMsg(); const name = $('#pkName').value.trim() || 'This device';
  const o = await api('/passkey/generate-register-options?name=' + encodeURIComponent(name));
  if (!o.ok) return secMsg(errText(o));
  let res; try { res = await WA.startRegistration({ optionsJSON: o.data }); } catch (e) { return secMsg(e.name === 'InvalidStateError' ? 'This device already has a passkey' : 'Passkey cancelled'); }
  const { clientExtensionResults, ...response } = res;
  const v = await api('/passkey/verify-registration', { response, name });
  secMsg(v.ok ? `Passkey "${name}" added. You can now sign in with it.` : errText(v));
};
$('#tpStart').onclick = async () => {
  secMsg(); const r = await api('/two-factor/enable', { password: $('#tpPw').value });
  if (!r.ok) return secMsg(errText(r));
  const uri = r.data.totpURI;
  $('#tpKey').textContent = new URL(uri).searchParams.get('secret'); $('#tpLink').href = uri;
  $('#tpBackup').textContent = (r.data.backupCodes || []).join('\n'); $('#tpBox').style.display = ''; $('#tpPw').value = '';
};
$('#tpVerify').onclick = async () => {
  const r = await api('/two-factor/verify-totp', { code: $('#tpCode').value.trim() });
  secMsg(r.ok ? 'Authenticator app is on. It will be asked at your next password sign-in.' : errText(r));
  if (r.ok) $('#tpBox').style.display = 'none';
};

// ---------- connection ----------
function setMsg(t) { $('#msgText').textContent = t || ''; $('#msg').classList.toggle('show', !!t); }
$('#retry').onclick = () => { setMsg(''); connect(); };

function connect() {
  teardown(); wantRetry = true; gotConfig = false;
  hudText('connecting…');
  const base = location.pathname.replace(/[^/]*$/, '');
  const mine = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}ws`);
  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'config') { gotConfig = true; cfg = m; startPeer(m.iceServers); }
    else if (m.type === 'sdp') {
      await pc.setRemoteDescription({ type: m.sdpType, sdp: m.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      ws.send(JSON.stringify({ type: 'sdp', sdp: pc.localDescription.sdp, sdpType: pc.localDescription.type }));
    } else if (m.type === 'ice') pc.addIceCandidate({ candidate: m.candidate, sdpMid: m.mid }).catch(() => {});
    else if (m.type === 'route') { route = m.route; $('#route').className = m.route; }
    else if (m.type === 'perm') permBanner(m);
    else if (m.type === 'clip') clipFromServer(m);
    else if (m.type === 'audio') { micAvailable = m.mic; micDevice = m.device || micDevice; if (!m.mic && micTrack) { micOff(); notice(`The Mac has no "${micDevice}" audio device for the microphone.`); } }
    else if (m.type === 'status') { status = m; renderHud(); }
  };
  ws.onclose = async () => {
    if (ws !== mine || !wantRetry) return;
    // The server refuses the WebSocket without a valid session cookie; tell "signed out" apart from "network blip".
    if (!gotConfig && !(await api('/get-session')).data?.session) return showLogin('Signed out. Sign in again.');
    scheduleRetry();
  };
}
function permBanner(m) {
  const t = !m.accessibility ? 'The Mac is blocking input (Accessibility permission missing). Allow it on the Mac: System Settings > Privacy & Security > Accessibility.'
    : !m.screen ? 'The Mac is blocking screen capture (Screen Recording permission missing).' : '';
  const el = $('#perm'); el.textContent = t; el.style.display = t ? 'block' : 'none';
}
function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => (document.hidden ? scheduleRetry() : connect()), 1500);
  hudText('reconnecting…');
}
function teardown() {
  wantRetry = false; clearInterval(statsTimer);
  try { ws?.close(); } catch {} try { pc?.close(); } catch {}
  ws = pc = ctl = ptr = null; route = ''; $('#route').className = '';
}

function startPeer(iceServers) {
  pc = new RTCPeerConnection({ iceServers });
  pc.onicecandidate = (e) => e.candidate && ws?.readyState === 1 &&
    ws.send(JSON.stringify({ type: 'ice', candidate: e.candidate.candidate, mid: e.candidate.sdpMid }));
  pc.ontrack = (e) => {
    if (e.track.kind === 'audio') {  // the Mac's sound; the same line carries the iPad microphone back when switched on
      snd.srcObject = new MediaStream([e.track]);
      try { e.receiver.jitterBufferTarget = 100; } catch {}
      try { e.transceiver.direction = 'sendrecv'; } catch {}
      audioSender = e.transceiver.sender;
      if (micTrack) audioSender.replaceTrack(micTrack).catch(() => {});
      snd.play().catch(() => {});
      return;
    }
    video.srcObject = e.streams[0] || new MediaStream([e.track]);
    // Ask the decoder/jitter buffer for the least possible buffering: latency over smoothness.
    try { e.receiver.jitterBufferTarget = 0; } catch {}
    try { e.receiver.playoutDelayHint = 0; } catch {}
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    if (e.channel.label === 'ctl') { ctl = e.channel; ctl.onopen = () => { sendQuality(); sendScreen(); if (micTrack) ctl.send(JSON.stringify({ t: 'mic', v: 1 })); }; }
    if (e.channel.label === 'ptr') ptr = e.channel;
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) { teardown(); wantRetry = true; scheduleRetry(); }
  };
  statsLoop();
}

// ---------- receive-side stats -> server (drives bitrate/resolution) ----------
let statsTimer, prev = null, stallSecs = 0, prevAudioEnergy = null;
function statsLoop() {
  clearInterval(statsTimer);
  statsTimer = setInterval(async () => {
    if (!pc) return;
    let s; try { s = (await pc.getStats()); } catch { return; }
    let r, a; s.forEach((v) => { if (v.type === 'inbound-rtp' && v.kind === 'video') r = v; else if (v.type === 'inbound-rtp' && v.kind === 'audio') a = v; });
    if (a) {  // "sound" in the Stats readout: packets arriving, loss, and whether the Mac is actually making any noise
      status.snd = soundLine(a, prevAudioEnergy, snd.paused);
      prevAudioEnergy = a.totalAudioEnergy ?? 0;
    }
    if (!r) return;
    if (prev) {
      const lost = r.packetsLost - prev.packetsLost, recv = r.packetsReceived - prev.packetsReceived;
      const dropped = (r.framesDropped || 0) - (prev.framesDropped || 0) + ((r.freezeCount || 0) - (prev.freezeCount || 0));
      const lossPct = lost + recv > 0 ? Math.max(0, (lost / (lost + recv)) * 100) : 0;
      if (ctl?.readyState === 'open') ctl.send(JSON.stringify({ t: 'stats', lossPct, freezes: dropped }));
      // Decoder wedged (packets arrive, no frames come out): ask for a fresh keyframe.
      stallSecs = recv > 20 && r.framesDecoded === prev.framesDecoded ? stallSecs + 1 : 0;
      if (stallSecs >= 3 && ctl?.readyState === 'open') { ctl.send(JSON.stringify({ t: 'key' })); stallSecs = 0; }
      status.fps = Math.round(r.framesPerSecond || 0);
      status.kbps = Math.round(((r.bytesReceived - prev.bytesReceived) * 8) / 1000);
      status.res = `${r.frameWidth || 0}x${r.frameHeight || 0}`;
      status.lossPct = lossPct;
      renderHud();
    }
    prev = r;
  }, 1000);
}
function hudText(t) { $('#hudText').textContent = t; }
function renderHud() {
  if (!status.fps && status.fps !== 0) return;
  hudText(`${route === 'p2p' ? 'direct' : route === 'relay' ? 'relay' : '…'}  ${status.rtt ?? '–'} ms  ${status.res}\n` +
    `${status.fps} fps  ${status.kbps} kbps  loss ${status.lossPct.toFixed(1)}%  target ${(status.bitrate / 1e6).toFixed(1)} Mbps` + (status.snd ? `\n${status.snd}` : '') + (status.key ? `\nlast key ${status.key}` : ''));
}

// ---------- input ----------
function send(o, unreliable = false) {
  const ch = unreliable && ptr?.readyState === 'open' ? ptr : ctl;
  if (ch?.readyState === 'open') ch.send(JSON.stringify(o));
}
// Where the video is actually drawn inside the letterboxed element.
const { clamp01, fitRect, normPoint, nextInCycle, pickStored, label, soundLine, clipNotice, modifierChanges, isModifier } = window.MacrdLib;
const content = () => fitRect(stage.getBoundingClientRect(), video.videoWidth || 16, video.videoHeight || 9);
const norm = (cx, cy) => normPoint(content(), cx, cy);

let pos = { x: 0.5, y: 0.5 };
let moveQueued = false;
function moveTo(p, show = true) {
  pos = p;
  if (cfg.localCursor && show) {  // drawn locally, so the cursor never waits for a network round trip
    const c = content();
    cursorEl.style.display = 'block';
    cursorEl.style.transform = `translate(${c.x + p.x * c.w - 2}px, ${c.y + p.y * c.h - 2}px)`;
  }
  if (!moveQueued) {  // coalesce to one move per frame
    moveQueued = true;
    requestAnimationFrame(() => { moveQueued = false; send({ t: 'm', ...pos }, true); });
  }
}
const click = (b = 0) => { send({ t: 'd', b, ...pos }); send({ t: 'u', b, ...pos }); };

let mode = localStorage.getItem('macrd-mode2') || 'direct';  // direct (tap where you touch) | trackpad
const setMode = (m) => { mode = m; localStorage.setItem('macrd-mode2', m); $('#bMode').textContent = m === 'trackpad' ? 'Mode: Trackpad' : 'Mode: Touch'; };
setMode(mode);
$('#bMode').onclick = () => setMode(mode === 'trackpad' ? 'direct' : 'trackpad');

const touches = new Map();  // pointerId -> {x,y,sx,sy,t,moved}
let tapEnd = 0, dragging = false, dragCandidate = false, twoMoved = false, twoStart = 0, longTimer = null, consumed = false;
const TAP_MS = 250, SLOP = 9;

stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  showBar();
  if (e.pointerType === 'mouse') {  // Magic Keyboard / trackpad / USB mouse: absolute, native buttons
    moveTo(norm(e.clientX, e.clientY), false); cursorEl.style.display = 'none';
    send({ t: 'd', b: e.button === 2 ? 2 : e.button === 1 ? 1 : 0, ...pos }); return;
  }
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: false });
  if (touches.size === 2) { twoMoved = false; twoStart = performance.now(); clearTimeout(longTimer); }
  if (touches.size === 1) {
    consumed = false; dragging = false;
    dragCandidate = performance.now() - tapEnd < 300;  // tap, then touch-and-drag = hold button down
    if (mode === 'direct' || e.pointerType === 'pen') {
      moveTo(norm(e.clientX, e.clientY));
      if (e.pointerType === 'pen') { send({ t: 'd', b: 0, ...pos }); dragging = true; }
      else longTimer = setTimeout(() => { consumed = true; click(2); }, 550);  // long press = right click
    }
  }
}, { passive: false });

stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') { moveTo(norm(e.clientX, e.clientY), false); return; }
  const t = touches.get(e.pointerId); if (!t) return;
  const dx = e.clientX - t.x, dy = e.clientY - t.y;
  t.x = e.clientX; t.y = e.clientY;
  if (Math.hypot(t.x - t.sx, t.y - t.sy) > SLOP) { t.moved = true; clearTimeout(longTimer); }
  if (touches.size >= 2) {  // two fingers: scroll, content follows the fingers
    twoMoved ||= t.moved;
    if (t.moved) send({ t: 's', dx: dx / touches.size * 1.6, dy: dy / touches.size * 1.6 }, false);
    return;
  }
  if (e.pointerType === 'pen') { moveTo(norm(e.clientX, e.clientY)); return; }
  if (mode === 'direct') {
    if (t.moved && !dragging && !consumed) { moveTo(norm(t.sx, t.sy)); send({ t: 'd', b: 0, ...pos }); dragging = true; }
    if (dragging) moveTo(norm(e.clientX, e.clientY));
  } else {
    if (t.moved && dragCandidate && !dragging) { send({ t: 'd', b: 0, ...pos }); dragging = true; }
    const c = content(), speed = Math.hypot(dx, dy);
    const gain = 1.1 + Math.min(speed, 40) / 14;  // pointer acceleration: precise when slow, fast when flicked
    moveTo({ x: clamp01(pos.x + (dx * gain) / c.w), y: clamp01(pos.y + (dy * gain) / c.h) });
  }
}, { passive: false });

function endPointer(e) {
  if (e.pointerType === 'mouse') { send({ t: 'u', b: e.button === 2 ? 2 : e.button === 1 ? 1 : 0, ...pos }); return; }
  const t = touches.get(e.pointerId); if (!t) return;
  clearTimeout(longTimer);
  const wasTwo = touches.size === 2, short = performance.now() - t.t < TAP_MS;
  touches.delete(e.pointerId);
  if (wasTwo) {
    if (!twoMoved && performance.now() - twoStart < TAP_MS + 100) click(2);  // two-finger tap = right click
    tapEnd = 0; return;
  }
  if (touches.size) return;
  if (dragging) { send({ t: 'u', b: 0, ...pos }); dragging = false; tapEnd = 0; return; }
  if (!consumed && !t.moved && short && e.type === 'pointerup') {
    if (mode === 'direct') moveTo(norm(t.sx, t.sy));
    click(0); tapEnd = performance.now();
  } else tapEnd = 0;
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', (e) => { if (e.pointerType !== 'mouse') { touches.delete(e.pointerId); if (dragging) send({ t: 'u', b: 0, ...pos }); dragging = false; } });
stage.addEventListener('wheel', (e) => { e.preventDefault(); send({ t: 's', dx: -e.deltaX, dy: -e.deltaY }); }, { passive: false });
stage.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---------- keyboard ----------
const kbd = $('#kbd');
const keyName = { Backspace: 'Backspace', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' };
const stickyDown = new Set();
const macMods = new Set();  // modifier keys the Mac currently believes are held
const synthMods = new Set();  // the ones this page pressed on its own because an event said so (no key-down of their own was seen)
function sendKey(c, d) { if (isModifier(c)) { if (d) macMods.add(c); else { macMods.delete(c); synthMods.delete(c); } } send({ t: 'k', c, d }); }
const syncMods = (e) => { for (const [c, d] of modifierChanges(e, macMods, stickyDown)) { sendKey(c, d); if (d) synthMods.add(c); } };
// iPadOS may never send the matching key-up for a modifier, so a modifier we pressed ourselves is released as soon as the
// key it was for is done. (If the user is still holding it, the next key press simply presses it again.)
const releaseSynth = () => { for (const c of [...synthMods]) sendKey(c, 0); };
function releaseSticky() {
  for (const c of stickyDown) sendKey(c, 0);
  stickyDown.clear();
  document.querySelectorAll('[data-mod].on').forEach((b) => b.classList.remove('on'));
}
document.querySelectorAll('[data-mod]').forEach((b) => (b.onclick = () => {
  const c = b.dataset.mod, on = !stickyDown.has(c);
  on ? stickyDown.add(c) : stickyDown.delete(c);
  b.classList.toggle('on', on); sendKey(c, on ? 1 : 0);
}));
document.querySelectorAll('[data-key]').forEach((b) => (b.onclick = () => { sendKey(b.dataset.key, 1); sendKey(b.dataset.key, 0); releaseSticky(); }));

function keyEvent(e, d) {
  const c = e.code || keyName[e.key];
  if (!c || !/^[A-Za-z0-9]+$/.test(c)) return;
  e.preventDefault();
  if (!isModifier(c)) syncMods(e);  // the event knows which modifiers are down even if their own key events never arrived
  sendKey(c, d);
  if (d === 0 && !c.match(/^(Shift|Control|Alt|Meta)/)) releaseSticky();
}
// ---------- clipboard: iPad <-> Mac text, by the Copy and Paste buttons ----------
// Keyboard shortcuts (Cmd+C, Cmd+X, Cmd+V) are NOT intercepted: they go to the Mac like any other key, so they copy from and
// paste into the Mac's own clipboard.
// Paste button: the iPad clipboard text is put on the Mac clipboard first, then Cmd+V is pressed on the Mac.
// Copy button: Cmd+C is pressed on the Mac, then the Mac's clipboard text is sent back and written to the iPad clipboard. The
// write is started inside the tap with a promise for the text (the form Safari allows), because the text arrives a moment later.
const pendingCopies = new Map();
let copySeq = 0;
function pasteToMac(text) {
  if (text) send({ t: 'clip', s: text });
  const had = macMods.has('MetaLeft') || macMods.has('MetaRight');
  if (!had) sendKey('MetaLeft', 1);  // Cmd is pressed here if the keyboard events did not already do it
  sendKey('KeyV', 1); sendKey('KeyV', 0);
  if (!had) sendKey('MetaLeft', 0);
  releaseSynth();
}
function copyFromMac() {  // must run inside a user gesture
  const id = ++copySeq;
  const answer = new Promise((resolve, reject) => {
    pendingCopies.set(id, { resolve, reject });
    setTimeout(() => { if (pendingCopies.delete(id)) reject(new Error('timeout')); }, 3000);
  });
  send({ t: 'copy', id });
  const blob = answer.then((s) => { if (!s) throw new Error('empty'); return new Blob([s], { type: 'text/plain' }); });
  blob.then(() => notice(clipNotice('copied'), true), (e) => notice(clipNotice(e.message === 'timeout' ? 'timeout' : e.message === 'too-large' ? 'too-large' : 'empty')));
  try { navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).catch(() => {}); } catch { /* clipboard writing not available */ }
}
function clipFromServer(m) {
  const p = pendingCopies.get(m.id);
  if (!p) { if (m.error) notice(clipNotice(m.error)); return; }
  pendingCopies.delete(m.id);
  m.error ? p.reject(new Error(m.error)) : p.resolve(m.s);
}
$('#bCopy').onclick = () => {
  copyFromMac();
  const had = macMods.has('MetaLeft') || macMods.has('MetaRight');
  if (!had) sendKey('MetaLeft', 1);
  sendKey('KeyC', 1); sendKey('KeyC', 0);
  if (!had) sendKey('MetaLeft', 0);
};
$('#bPaste').onclick = async () => {
  let t = ''; try { t = await navigator.clipboard.readText(); } catch { return notice(clipNotice('blocked')); }
  pasteToMac(t);
};

const typing = (e) => !$('#login').classList.contains('show') && e.target.tagName !== 'INPUT';
document.addEventListener('keydown', (e) => {
  if (!typing(e)) return;
  status.key = `${e.metaKey ? '⌘' : ''}${e.ctrlKey ? '⌃' : ''}${e.altKey ? '⌥' : ''}${e.shiftKey ? '⇧' : ''}${e.code || e.key}`;  // shown in Stats: what the keyboard really sent
  keyEvent(e, 1);
});
document.addEventListener('keyup', (e) => {
  if (!typing(e)) return;
  keyEvent(e, 0);
  if (!isModifier(e.code || '')) releaseSynth();
});
// Software keyboard / IME / paste: arrives as text, typed on the Mac layout-independently.
kbd.addEventListener('beforeinput', (e) => {
  if (e.inputType.startsWith('insert') && e.data) { e.preventDefault(); send({ t: 'c', s: e.data }); releaseSticky(); }
  else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') { e.preventDefault(); send({ t: 'k', c: 'Enter', d: 1 }); send({ t: 'k', c: 'Enter', d: 0 }); }
});
kbd.addEventListener('compositionend', (e) => { if (e.data) send({ t: 'c', s: e.data }); kbd.value = ''; });
$('#bKbd').onclick = () => { if (document.activeElement === kbd) kbd.blur(); else kbd.focus(); $('#bKbd').classList.toggle('on', document.activeElement === kbd); };
kbd.addEventListener('blur', () => $('#bKbd').classList.remove('on'));

// ---------- chrome ----------
let barTimer;
function showBar() { bar.classList.remove('hide'); clearTimeout(barTimer); barTimer = setTimeout(() => bar.classList.add('hide'), 3500); }
stage.addEventListener('pointermove', (e) => { if (e.clientY < 70) showBar(); });
bar.addEventListener('pointerdown', (e) => { e.stopPropagation(); showBar(); });
// Quality: Low (bad wifi) / Auto / Sharp / Max (good connection, easier to read). Remembered on this device.
const QUALITIES = ['low', 'auto', 'sharp', 'max'];
let quality = pickStored(localStorage.getItem('macrd-quality'), QUALITIES, 'auto');
const sendQuality = () => { $('#bQ').textContent = label('Quality', quality); if (ctl?.readyState === 'open') ctl.send(JSON.stringify({ t: 'q', v: quality })); };
$('#bQ').onclick = () => { quality = nextInCycle(QUALITIES, quality); localStorage.setItem('macrd-quality', quality); sendQuality(); };
sendQuality();
// Text size: makes the Mac itself draw bigger text while you are connected. The Mac goes back to normal when you disconnect.
const SCREENS = ['normal', 'large', 'larger', 'largest'];
let screenSize = pickStored(localStorage.getItem('macrd-screen'), SCREENS, 'normal');
const sendScreen = () => { $('#bScr').textContent = label('Text', screenSize); if (ctl?.readyState === 'open') ctl.send(JSON.stringify({ t: 'screen', v: screenSize })); };
$('#bScr').onclick = () => { screenSize = nextInCycle(SCREENS, screenSize); localStorage.setItem('macrd-screen', screenSize); sendScreen(); };
sendScreen();
// Sound (Mac -> iPad) and Mic (iPad -> Mac, e.g. for meetings). iOS only lets a page play sound after a tap, so the
// first touch anywhere unmutes it.
const snd = $('#snd');
let soundOn = localStorage.getItem('macrd-sound') !== '0', audioSender = null, micTrack = null, micAvailable = null, micDevice = 'BlackHole';
const showSound = () => { snd.muted = !soundOn; $('#bSnd').textContent = 'Sound: ' + (soundOn ? 'On' : 'Off'); };
showSound();
// iOS counts only a finished tap (touchend / click), not pointerdown, as the gesture that unlocks sound.
for (const ev of ['touchend', 'click', 'pointerup', 'keydown']) addEventListener(ev, () => { showSound(); if (snd.paused) snd.play().catch(() => {}); }, { capture: true, passive: true });
$('#bSnd').onclick = () => { soundOn = !soundOn; localStorage.setItem('macrd-sound', soundOn ? '1' : '0'); showSound(); snd.play().catch(() => {}); };
let noticeTimer;
function notice(t, good = false) {  // red for problems, green for a confirmation
  const el = $('#perm'); el.textContent = t; el.style.background = good ? '#248a3d' : '#ff453a'; el.style.display = 'block';
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => (el.style.display = 'none'), good ? 2000 : 7000);
}
async function micOff() {
  micTrack?.stop(); micTrack = null;
  try { await audioSender?.replaceTrack(null); } catch {}
  if (ctl?.readyState === 'open') ctl.send(JSON.stringify({ t: 'mic', v: 0 }));
  $('#bMic').textContent = 'Mic: Off';
}
$('#bMic').onclick = async () => {
  if (micTrack) return micOff();
  if (micAvailable === false) return notice(`The Mac has no "${micDevice}" audio device, so the microphone has nowhere to go. On the Mac: brew install blackhole-2ch (see the README).`);
  if (!audioSender) return notice('Sound is not connected yet.');
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    micTrack = st.getAudioTracks()[0];
    micTrack.onended = () => micOff();
    await audioSender.replaceTrack(micTrack);
    if (ctl?.readyState === 'open') ctl.send(JSON.stringify({ t: 'mic', v: 1 }));
    $('#bMic').textContent = 'Mic: On';
  } catch (e) { notice(e.name === 'NotAllowedError' ? 'Microphone blocked. Allow it for this site in Safari settings.' : 'Microphone error: ' + e.message); }
};
$('#bHud').onclick = () => { hud.style.display = hud.style.display === 'block' ? 'none' : 'block'; };
$('#bFull').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
document.addEventListener('visibilitychange', () => { if (!document.hidden && (!pc || pc.connectionState !== 'connected')) connect(); });
window.addEventListener('resize', () => moveTo(pos, cursorEl.style.display === 'block'));
video.addEventListener('resize', () => moveTo(pos, cursorEl.style.display === 'block'));

showBar();
(async () => { const r = await api('/get-session'); r.data?.session ? connect() : showLogin(); })();
