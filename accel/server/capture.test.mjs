import test from 'node:test';
import assert from 'node:assert/strict';
import { captureArgs, inputArgs, guardArgs, micArgs, qualityCommands, isScreenSize } from './capture.mjs';
import { loadConfig } from './config.mjs';
import { Abr } from './abr.mjs';

const cfg = (e = {}) => loadConfig(e, '/app');
const state = { bitrate: 3_000_000, width: 1280, screen: 'normal', quality: 'auto' };
const flag = (a, k) => a[a.indexOf(k) + 1];

test('capture arguments: everything the helper needs, all strings', () => {
  const a = captureArgs(cfg(), state);
  assert.equal(a[0], 'capture'); assert.ok(a.every((x) => typeof x === 'string'));
  assert.deepEqual([flag(a, '--fps'), flag(a, '--bitrate'), flag(a, '--max-width'), flag(a, '--cursor'), flag(a, '--screen-width'), flag(a, '--refine'), flag(a, '--audio')],
    ['60', '3000000', '1280', '0', '0', '0', '1']);
  assert.ok(!a.includes('--display'));
});

test('capture arguments follow the settings: display, remote cursor, no audio, screen size, refine', () => {
  const a = captureArgs(cfg({ DISPLAY_ID: '2', CURSOR: 'remote', AUDIO: '0', FPS: '30' }), { ...state, screen: 'larger', quality: 'max' });
  assert.deepEqual([flag(a, '--display'), flag(a, '--cursor'), flag(a, '--audio'), flag(a, '--fps'), flag(a, '--screen-width'), flag(a, '--refine')], ['2', '1', '0', '30', '1440', '40000000']);
});

test('input and microphone helper arguments', () => {
  assert.deepEqual(inputArgs(cfg()), ['input']);
  assert.deepEqual(inputArgs(cfg({ DISPLAY_ID: '4' })), ['input', '--display', '4']);
  assert.deepEqual(micArgs(cfg()), ['audio-out', '--device', 'BlackHole']);
  assert.deepEqual(micArgs(cfg({ MIC_DEVICE: 'Loopback' })), ['audio-out', '--device', 'Loopback']);
});

test('quality commands retune bitrate, width and refine of a running capture', () => {
  const abr = new Abr({ start: 8_000_000, max: 16_000_000, maxWidth: 2560 });
  assert.deepEqual(qualityCommands(abr, 'sharp'), [`bitrate ${abr.bitrate}`, `width ${abr.width}`, 'refine 20000000']);
  assert.equal(qualityCommands(abr, 'low')[2], 'refine 0');
});

test('screen sizes: only the listed names; prototype names are refused', () => {
  for (const ok of ['normal', 'large', 'larger', 'largest']) assert.equal(isScreenSize(ok), true, ok);
  for (const bad of ['huge', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 5, null, undefined, ['large']]) assert.equal(isScreenSize(bad), false, String(bad));
});

test('the clipboard guard runs as the helper command clip-guard', () => assert.deepEqual(guardArgs(), ['clip-guard']));
