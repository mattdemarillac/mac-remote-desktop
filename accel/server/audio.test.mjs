import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioClock, micFrame } from './audio.mjs';

test('AudioClock: first packet follows the capture clock at 48 kHz, then exact 960-sample steps', () => {
  const c = new AudioClock();
  assert.equal(c.stamp(5_000_000), 240_000);
  assert.equal(c.stamp(5_000_001), 240_960);
  assert.equal(c.stamp(5_000_002), 241_920);
});

test('AudioClock: a burst of packets with the same time still gets increasing stamps', () => {
  const c = new AudioClock(); const t = [1, 2, 3, 4, 5].map(() => c.stamp(9_000_000));
  assert.deepEqual(t.map((x, i) => x - t[0] - i * 960), [0, 0, 0, 0, 0]);
});

test('AudioClock: re-anchors after a gap longer than 200 ms, not after a shorter one', () => {
  const c = new AudioClock(); c.stamp(1_000_000);
  assert.equal(c.stamp(1_200_000), 48_960);  // exactly 200 ms: still continuous
  assert.equal(c.stamp(1_500_000), 72_000);  // 300 ms later: back to the clock
});

test('AudioClock: reset starts a new timeline; timestamps wrap at 32 bits', () => {
  const c = new AudioClock(); c.stamp(1_000_000); c.reset();
  assert.equal(c.stamp(1_020_000), 48_960);
  const w = new AudioClock(); const first = w.stamp(89_478_485_000_000);  // wraps in uint32
  assert.ok(first >= 0 && first < 2 ** 32); assert.equal(w.stamp(89_478_485_000_001), (first + 960) >>> 0);
});

const rtp = (seq, payload, pt = 111) => { const h = Buffer.alloc(12); h[0] = 0x80; h[1] = pt; h.writeUInt16BE(seq, 2); return Buffer.concat([h, Buffer.from(payload)]); };

test('micFrame: payload framed as [u16 length][opus], with the sequence number', () => {
  const r = micFrame(rtp(10, 'abc'), -1);
  assert.equal(r.seq, 10); assert.deepEqual(r.frame, Buffer.concat([Buffer.from([0, 3]), Buffer.from('abc')]));
  assert.deepEqual(micFrame(rtp(11, Buffer.alloc(300, 1)), 10).frame.subarray(0, 2), Buffer.from([1, 44]));  // 300 = 0x012c
});

test('micFrame: late, duplicate, foreign and malformed packets give null', () => {
  assert.equal(micFrame(rtp(10, 'x'), 10), null);
  assert.equal(micFrame(rtp(5, 'x'), 10), null);
  assert.equal(micFrame(rtp(11, 'x', 96), 10), null);
  assert.equal(micFrame(Buffer.from('short'), 10), null);
  assert.ok(micFrame(rtp(0, 'x'), 65535), 'sequence numbers wrap');
});
