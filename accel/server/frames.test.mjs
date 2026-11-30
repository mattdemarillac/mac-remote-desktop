import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameReader } from './frames.mjs';

// [u32 BE len][u8 flags][u64 BE microseconds][payload]; len counts flags + time + payload
function frame(payload, { key = false, audio = false, us = 1234567890123n } = {}) {
  const body = Buffer.from(payload);
  const h = Buffer.alloc(13);
  h.writeUInt32BE(body.length + 9, 0);
  h[4] = (key ? 1 : 0) | (audio ? 2 : 0);
  h.writeBigUInt64BE(BigInt(us), 5);
  return Buffer.concat([h, body]);
}
const collect = () => { const got = []; return { got, r: new FrameReader((au, key, us, audio) => got.push({ au: Buffer.from(au).toString(), key, us, audio })) }; };

test('parses one frame: payload, key flag, time and audio flag', () => {
  const { got, r } = collect();
  r.push(frame('video', { key: true }));
  r.push(frame('opus', { audio: true, us: 5n }));
  assert.deepEqual(got, [{ au: 'video', key: true, us: 1234567890123, audio: false }, { au: 'opus', key: false, us: 5, audio: true }]);
});

test('several frames in one chunk', () => {
  const { got, r } = collect();
  r.push(Buffer.concat([frame('a'), frame('bb'), frame('ccc', { key: true })]));
  assert.deepEqual(got.map((g) => g.au), ['a', 'bb', 'ccc']);
  assert.deepEqual(got.map((g) => g.key), [false, false, true]);
});

test('a frame split across chunks, down to single bytes', () => {
  const { got, r } = collect();
  const all = Buffer.concat([frame('hello world'), frame('second')]);
  for (const b of all) r.push(Buffer.from([b]));
  assert.deepEqual(got.map((g) => g.au), ['hello world', 'second']);
});

test('an incomplete frame waits; nothing is delivered early', () => {
  const { got, r } = collect();
  const f = frame('partial');
  r.push(f.subarray(0, 3));   // less than the length prefix
  r.push(f.subarray(3, 10));  // header but not the whole payload
  assert.equal(got.length, 0);
  r.push(f.subarray(10));
  assert.equal(got.length, 1);
});

test('empty payload is a valid frame; large frames work', () => {
  const { got, r } = collect();
  r.push(frame(''));
  r.push(frame(Buffer.alloc(300_000, 7)));
  assert.equal(got[0].au, '');
  assert.equal(got[1].au.length, 300_000);
});
