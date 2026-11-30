import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readClipboard, writeClipboard, waitForCopy, CLIP_MAX_BYTES } from './clipboard.mjs';

const fakeChild = () => { const c = new EventEmitter(); c.written = ''; c.stdin = Object.assign(new EventEmitter(), { end: (d, enc) => { c.written = d; c.enc = enc; } }); return c; };

test('readClipboard returns the tool output, or "" when it fails', async () => {
  let args;
  assert.equal(await readClipboard((bin, a, o, cb) => { args = [bin, a, o]; cb(null, 'héllo'); }, '/usr/bin/pbpaste'), 'héllo');
  assert.equal(args[0], '/usr/bin/pbpaste'); assert.deepEqual(args[1], []); assert.equal(args[2].env.LANG, 'en_US.UTF-8'); assert.equal(args[2].encoding, 'utf8');
  assert.equal(await readClipboard((b, a, o, cb) => cb(new Error('no pasteboard')), 'x'), '');
  assert.equal(await readClipboard((b, a, o, cb) => cb(null, undefined), 'x'), '');
});

test('writeClipboard sends the text to pbcopy as UTF-8 and resolves true on a clean exit', async () => {
  const c = fakeChild(); let call;
  const p = writeClipboard((bin, a, o) => { call = [bin, a, o]; return c; }, '/usr/bin/pbcopy', 'text ✓');
  c.emit('exit', 0);
  assert.equal(await p, true); assert.equal(c.written, 'text ✓'); assert.equal(c.enc, 'utf8'); assert.equal(call[2].env.LANG, 'en_US.UTF-8');
});

test('writeClipboard resolves false when pbcopy fails, errors, or cannot start', async () => {
  const a = fakeChild(); const pa = writeClipboard(() => a, 'x', 't'); a.emit('exit', 1); assert.equal(await pa, false);
  const b = fakeChild(); const pb = writeClipboard(() => b, 'x', 't'); b.emit('error', new Error('ENOENT')); assert.equal(await pb, false);
  assert.equal(await writeClipboard(() => { throw new Error('spawn failed'); }, 'x', 't'), false);
  const c = fakeChild(); const pc = writeClipboard(() => c, 'x', 't'); assert.doesNotThrow(() => c.stdin.emit('error', new Error('EPIPE'))); c.emit('exit', 0); await pc;
});

test('waitForCopy returns as soon as the clipboard text changes', async () => {
  const seq = ['old', 'old', 'new text']; let i = 0; let slept = 0;
  const t = await waitForCopy({ read: async () => seq[Math.min(i++, 2)], before: 'old', sleep: async () => { slept++; } });
  assert.equal(t, 'new text'); assert.equal(slept, 3);
});

test('waitForCopy gives the (unchanged) text after the timeout, e.g. when the same text is copied again', async () => {
  let reads = 0, slept = 0;
  const t = await waitForCopy({ read: async () => { reads++; return 'same'; }, before: 'same', timeoutMs: 300, intervalMs: 100, sleep: async () => { slept++; } });
  assert.equal(t, 'same'); assert.equal(reads, 4); assert.equal(slept, 4);
});

test('waitForCopy works with real timers too', async () => {
  let n = 0;
  assert.equal(await waitForCopy({ read: async () => (++n > 2 ? 'done' : 'before'), before: 'before', intervalMs: 5 }), 'done');
});

test('the size limit is one data-channel message', () => assert.equal(CLIP_MAX_BYTES, 200_000));
