import test from 'node:test';
import assert from 'node:assert/strict';
import { parseControl } from './control.mjs';

const p = (o, opts) => parseControl(JSON.stringify(o), opts);

test('stats: numbers are read, anything else becomes 0', () => {
  assert.deepEqual(p({ t: 'stats', lossPct: 2.5, freezes: 3 }), { kind: 'stats', lossPct: 2.5, freezes: 3 });
  assert.deepEqual(p({ t: 'stats', lossPct: 'abc', freezes: null }), { kind: 'stats', lossPct: 0, freezes: 0 });
  assert.deepEqual(p({ t: 'stats' }), { kind: 'stats', lossPct: 0, freezes: 0 });
});

test('key, quality, screen, mic', () => {
  assert.deepEqual(p({ t: 'key' }), { kind: 'key' });
  assert.deepEqual(p({ t: 'q', v: 'sharp' }), { kind: 'quality', value: 'sharp' });
  assert.deepEqual(p({ t: 'screen', v: 'large' }), { kind: 'screen', value: 'large' });
  assert.deepEqual(p({ t: 'mic', v: 1 }), { kind: 'mic', on: true });
  assert.deepEqual(p({ t: 'mic', v: 0 }), { kind: 'mic', on: false });
  assert.deepEqual(p({ t: 'mic' }), { kind: 'mic', on: false });
});

test('fps is clamped between 5 and the server limit; junk means the limit', () => {
  assert.equal(p({ t: 'fps', v: 1 }, { maxFps: 60 }).value, 5);
  assert.equal(p({ t: 'fps', v: 500 }, { maxFps: 60 }).value, 60);
  assert.equal(p({ t: 'fps', v: 24 }, { maxFps: 60 }).value, 24);
  assert.equal(p({ t: 'fps', v: 'x' }, { maxFps: 30 }).value, 30);
  assert.equal(p({ t: 'fps', v: 90 }, { maxFps: 120 }).value, 90);
});

test('everything else that is JSON goes to the input sanitiser, with the original text', () => {
  const raw = '{"t":"d","b":0,"x":0.5,"y":0.5}';
  assert.deepEqual(parseControl(raw), { kind: 'input', raw });
  assert.deepEqual(parseControl('{"t":"bogus"}'), { kind: 'input', raw: '{"t":"bogus"}' });
  assert.equal(parseControl('{}').kind, 'input'); assert.equal(parseControl('[]').kind, 'input'); assert.equal(parseControl('null').kind, 'input');
});

test('text that is not JSON is ignored; buffers are accepted', () => {
  for (const x of ['not json', '', '{', undefined, null]) assert.equal(parseControl(x), null, String(x));
  assert.deepEqual(parseControl(Buffer.from('{"t":"key"}')), { kind: 'key' });
});

test('clip: text up to the limit is accepted; larger or non-string text gives null text', () => {
  assert.deepEqual(p({ t: 'clip', s: 'héllo ✓' }), { kind: 'clip', text: 'héllo ✓' });
  assert.deepEqual(p({ t: 'clip', s: '' }), { kind: 'clip', text: '' });
  assert.equal(p({ t: 'clip', s: 'x'.repeat(200_000) }).text.length, 200_000);
  assert.equal(p({ t: 'clip', s: 'x'.repeat(200_001) }).text, null);
  assert.equal(p({ t: 'clip', s: '€'.repeat(70_000) }).text, null, 'the limit counts bytes, not characters');
  for (const s of [5, null, ['a'], {}, undefined]) assert.equal(p({ t: 'clip', s }).text, null);
});

test('copy: carries the request id (0 when missing or not an integer)', () => {
  assert.deepEqual(p({ t: 'copy', id: 7 }), { kind: 'copy', id: 7 });
  for (const id of [undefined, 'x', 1.5, null, NaN]) assert.deepEqual(p({ t: 'copy', id }), { kind: 'copy', id: 0 });
});
