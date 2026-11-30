import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';

test('defaults match the README', () => {
  const c = loadConfig({}, '/app/accel/server');
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8090);
  assert.equal(c.publicUrl, 'http://localhost:8090');
  assert.equal(c.base, '/fast');
  assert.equal(c.fps, 60);
  assert.equal(c.maxWidth, 1920);
  assert.equal(c.startBitrate, 3_000_000);
  assert.equal(c.maxBitrate, 8_000_000);
  assert.equal(c.audio, true);
  assert.equal(c.micDevice, 'BlackHole');
  assert.equal(c.localCursor, true);
  assert.equal(c.pbcopy, '/usr/bin/pbcopy'); assert.equal(c.pbpaste, '/usr/bin/pbpaste');
  assert.equal(c.display, '');
  assert.equal(c.dataDir, '/app/accel/data');
  assert.equal(c.hostBin, '/app/accel/bin/macrd-host');
  assert.deepEqual(c.stun, ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']);
});

test('environment overrides, with numbers converted', () => {
  const c = loadConfig({ PORT: '9000', FPS: '30', MAX_WIDTH: '1280', START_BITRATE: '1000000', MAX_BITRATE: '2000000', DISPLAY_ID: '3',
    MIC_DEVICE: 'Loopback', DATA_DIR: '/d', HOST_BIN: '/h', BASE_PATH: '/x', ICE_PORT_BEGIN: '50000', ICE_PORT_END: '50100' }, '/app');
  assert.deepEqual([c.port, c.fps, c.maxWidth, c.startBitrate, c.maxBitrate], [9000, 30, 1280, 1_000_000, 2_000_000]);
  assert.deepEqual([c.display, c.micDevice, c.dataDir, c.hostBin, c.base, c.portBegin, c.portEnd], ['3', 'Loopback', '/d', '/h', '/x', 50000, 50100]);
});

test('PUBLIC_URL loses a trailing slash (passkeys and origin checks compare it exactly)', () => {
  assert.equal(loadConfig({ PUBLIC_URL: 'https://remote.example.com/' }).publicUrl, 'https://remote.example.com');
  assert.equal(loadConfig({ PUBLIC_URL: 'https://remote.example.com' }).publicUrl, 'https://remote.example.com');
});

test('AUDIO=0 turns sound off; any other value leaves it on', () => {
  assert.equal(loadConfig({ AUDIO: '0' }).audio, false);
  assert.equal(loadConfig({ AUDIO: '1' }).audio, true);
  assert.equal(loadConfig({}).audio, true);
});

test('CURSOR=remote draws the cursor in the video instead of locally', () => {
  assert.equal(loadConfig({ CURSOR: 'remote' }).localCursor, false);
  assert.equal(loadConfig({ CURSOR: 'local' }).localCursor, true);
});

test('STUN_URLS can be emptied (no STUN) or listed; blanks are dropped', () => {
  assert.deepEqual(loadConfig({ STUN_URLS: '' }).stun, []);
  assert.deepEqual(loadConfig({ STUN_URLS: 'stun:a:1,,stun:b:2' }).stun, ['stun:a:1', 'stun:b:2']);
});

test('TURN settings are read as given', () => {
  const c = loadConfig({ TURN_URLS: 'turn:t:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p', CF_TURN_KEY_ID: 'k', CF_TURN_API_TOKEN: 't' });
  assert.deepEqual([c.turnUrls, c.turnUser, c.turnCred, c.cfTurnKey, c.cfTurnToken], ['turn:t:3478', 'u', 'p', 'k', 't']);
});

test('clipboard tool paths can be replaced (used by tests)', () => {
  const c = loadConfig({ PBCOPY: '/t/copy', PBPASTE: '/t/paste' });
  assert.deepEqual([c.pbcopy, c.pbpaste], ['/t/copy', '/t/paste']);
});

test('the clipboard guard is on unless CLIP_GUARD=0', () => {
  assert.equal(loadConfig({}).clipGuard, true); assert.equal(loadConfig({ CLIP_GUARD: '1' }).clipGuard, true); assert.equal(loadConfig({ CLIP_GUARD: '0' }).clipGuard, false);
});
