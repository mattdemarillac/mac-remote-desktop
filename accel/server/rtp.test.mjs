import test from 'node:test';
import assert from 'node:assert/strict';
import { opusPayload, isLate } from './rtp.mjs';

const pkt = (payload, { pt = 111, cc = 0, ext = 0, pad = 0 } = {}) => {
  const h = Buffer.alloc(12 + cc * 4); h[0] = 0x80 | cc | (ext ? 0x10 : 0) | (pad ? 0x20 : 0); h[1] = pt;
  const parts = [h];
  if (ext) { const e = Buffer.alloc(8); e.writeUInt16BE(0xbede, 0); e.writeUInt16BE(1, 2); parts.push(e); }  // one 32-bit word of extension data
  parts.push(Buffer.from(payload));
  if (pad) parts.push(Buffer.concat([Buffer.alloc(pad - 1), Buffer.from([pad])]));
  return Buffer.concat(parts);
};

test('extracts the payload from a plain packet', () => assert.equal(opusPayload(pkt('opus!')).toString(), 'opus!'));
test('skips CSRC entries and header extensions', () => assert.equal(opusPayload(pkt('xyz', { cc: 2, ext: 1 })).toString(), 'xyz'));
test('removes padding', () => assert.equal(opusPayload(pkt('data', { pad: 4 })).toString(), 'data'));
test('rejects other payload types, wrong version, short and oversized packets', () => {
  assert.equal(opusPayload(pkt('a', { pt: 96 })), null);
  const bad = pkt('abc'); bad[0] = 0x40; assert.equal(opusPayload(bad), null);
  assert.equal(opusPayload(Buffer.alloc(12)), null);
  assert.equal(opusPayload(pkt(Buffer.alloc(2000))), null);
  assert.equal(opusPayload('not a buffer'), null);
});
test('late packets are detected, including across the 16-bit wrap', () => {
  assert.equal(isLate(5, 10), true); assert.equal(isLate(10, 10), true); assert.equal(isLate(11, 10), false);
  assert.equal(isLate(2, 65534), false); assert.equal(isLate(65534, 2), true); assert.equal(isLate(1, -1), false);
});
