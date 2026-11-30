import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const lib = createRequire(import.meta.url)('../web/lib.js');

test('fitRect: a 16:9 video in a taller (iPad-shaped) box is letterboxed top and bottom', () => {
  const r = lib.fitRect({ left: 0, top: 0, width: 1194, height: 834 }, 1920, 1080);
  assert.equal(r.w, 1194); assert.ok(Math.abs(r.h - 671.625) < 1e-9);
  assert.equal(r.x, 0); assert.ok(Math.abs(r.y - (834 - 671.625) / 2) < 1e-9);
});

test('fitRect: a wide box pillarboxes left and right; offsets include the element position', () => {
  const r = lib.fitRect({ left: 10, top: 20, width: 2000, height: 500 }, 1600, 900);
  assert.ok(Math.abs(r.h - 500) < 1e-9); assert.ok(Math.abs(r.w - 500 * 16 / 9) < 1e-9);
  assert.ok(Math.abs(r.x - (10 + (2000 - r.w) / 2)) < 1e-9); assert.equal(r.y, 20);
});

test('fitRect: exact fit leaves no bars', () => assert.deepEqual(lib.fitRect({ left: 0, top: 0, width: 1920, height: 1080 }, 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 }));

test('normPoint maps page coordinates to 0..1 of the picture and clamps outside it', () => {
  const c = { x: 100, y: 50, w: 800, h: 400 };
  assert.deepEqual(lib.normPoint(c, 500, 250), { x: 0.5, y: 0.5 });
  assert.deepEqual(lib.normPoint(c, 100, 50), { x: 0, y: 0 });
  assert.deepEqual(lib.normPoint(c, 900, 450), { x: 1, y: 1 });
  assert.deepEqual(lib.normPoint(c, -500, 9999), { x: 0, y: 1 });
});

test('clamp01', () => { assert.equal(lib.clamp01(-1), 0); assert.equal(lib.clamp01(0.3), 0.3); assert.equal(lib.clamp01(7), 1); });

test('nextInCycle wraps around and recovers from an unknown value', () => {
  const q = ['low', 'auto', 'sharp', 'max'];
  assert.equal(lib.nextInCycle(q, 'low'), 'auto');
  assert.equal(lib.nextInCycle(q, 'max'), 'low');
  assert.equal(lib.nextInCycle(q, 'bogus'), 'low');
});

test('pickStored keeps allowed saved values and falls back otherwise', () => {
  const q = ['low', 'auto'];
  assert.equal(lib.pickStored('low', q, 'auto'), 'low');
  assert.equal(lib.pickStored('evil<script>', q, 'auto'), 'auto');
  assert.equal(lib.pickStored(null, q, 'auto'), 'auto');
});

test('label capitalises the value', () => { assert.equal(lib.label('Quality', 'sharp'), 'Quality: Sharp'); assert.equal(lib.label('Text', 'normal'), 'Text: Normal'); });

test('soundLine: healthy, with sound', () => {
  const s = lib.soundLine({ packetsReceived: 500, packetsLost: 0, jitter: 0.004, totalSamplesReceived: 48000, concealedSamples: 0, totalAudioEnergy: 2 }, 1, false);
  assert.equal(s, 'sound 500 pkts, lost 0.0%, jitter 4 ms, concealed 0% ♪');
});

test('soundLine: silent when the energy did not grow, and on the first reading', () => {
  assert.match(lib.soundLine({ packetsReceived: 1, totalAudioEnergy: 5 }, 5, false), / silent$/);
  assert.match(lib.soundLine({ packetsReceived: 1, totalAudioEnergy: 5 }, null, false), / silent$/);
});

test('soundLine: loss, concealment and a blocked player are reported', () => {
  const s = lib.soundLine({ packetsReceived: 90, packetsLost: 10, jitter: 0.0123, totalSamplesReceived: 1000, concealedSamples: 250 }, 0, true);
  assert.match(s, /lost 10\.0%/); assert.match(s, /jitter 12 ms/); assert.match(s, /concealed 25%/); assert.match(s, /\(blocked: tap the page\)/);
});

test('soundLine tolerates missing fields', () => assert.equal(lib.soundLine({}, null, false), 'sound 0 pkts, lost 0%, jitter 0 ms, concealed 0% silent'));

test('clipNotice: a message for each outcome, and a generic one otherwise', () => {
  for (const k of ['copied', 'too-large', 'empty', 'timeout', 'blocked']) assert.ok(lib.clipNotice(k).length > 10, k);
  assert.match(lib.clipNotice('too-large'), /200 KB/);
  assert.equal(lib.clipNotice('nonsense'), 'Clipboard error.');
});

const ev = (o = {}) => ({ metaKey: false, shiftKey: false, altKey: false, ctrlKey: false, ...o });
const set = (...a) => new Set(a);

test('modifierChanges: Cmd is pressed on the Mac when the event says so, even if no Cmd key-down ever arrived (iPadOS)', () => {
  assert.deepEqual(lib.modifierChanges(ev({ metaKey: true }), set(), set()), [['MetaLeft', 1]]);
});

test('modifierChanges: nothing to do when the Mac already agrees', () => {
  assert.deepEqual(lib.modifierChanges(ev({ metaKey: true }), set('MetaLeft'), set()), []);
  assert.deepEqual(lib.modifierChanges(ev({ metaKey: true }), set('MetaRight'), set()), [], 'right Cmd counts as Cmd');
  assert.deepEqual(lib.modifierChanges(ev(), set(), set()), []);
});

test('modifierChanges: a modifier the Mac thinks is held but the event says is up gets released (no stuck Cmd)', () => {
  assert.deepEqual(lib.modifierChanges(ev(), set('MetaLeft'), set()), [['MetaLeft', 0]]);
  assert.deepEqual(lib.modifierChanges(ev({ shiftKey: true }), set('MetaLeft', 'MetaRight', 'ShiftLeft'), set()), [['MetaLeft', 0], ['MetaRight', 0]]);
});

test('modifierChanges: latched on-screen modifiers stay down, and are pressed if missing', () => {
  assert.deepEqual(lib.modifierChanges(ev(), set('MetaLeft'), set('MetaLeft')), []);
  assert.deepEqual(lib.modifierChanges(ev(), set(), set('ShiftLeft')), [['ShiftLeft', 1]]);
});

test('modifierChanges: several modifiers at once, in a fixed order', () => {
  assert.deepEqual(lib.modifierChanges(ev({ metaKey: true, shiftKey: true, altKey: true, ctrlKey: true }), set(), set()),
    [['MetaLeft', 1], ['ShiftLeft', 1], ['AltLeft', 1], ['ControlLeft', 1]]);
});

test('isModifier recognises the eight modifier key codes and nothing else', () => {
  for (const c of ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']) assert.equal(lib.isModifier(c), true, c);
  for (const c of ['KeyV', 'Enter', 'Meta', 'MetaLeftX', '', 'CapsLock']) assert.equal(lib.isModifier(c), false, c);
});
