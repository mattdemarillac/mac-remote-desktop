import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitize } from './input.mjs';

const j = (o) => JSON.stringify(o);

test('pointer move: valid is passed through, out-of-range is clamped to the screen', () => {
  assert.deepEqual(sanitize(j({ t: 'm', x: 0.25, y: 0.5 })), { t: 'm', x: 0.25, y: 0.5 });
  assert.deepEqual(sanitize(j({ t: 'm', x: 9, y: -3 })), { t: 'm', x: 1, y: 0 });
});

test('pointer move: non-numbers and missing coordinates are dropped', () => {
  for (const o of [{ t: 'm', x: '0.5', y: 0.5 }, { t: 'm', x: 0.5 }, { t: 'm', x: null, y: 0 }, { t: 'm', x: NaN, y: 0 }, { t: 'm', x: {}, y: [] }]) assert.equal(sanitize(j(o)), null);
});

test('button down/up: button limited to 0, 1, 2 (unknown becomes 0), position clamped', () => {
  assert.deepEqual(sanitize(j({ t: 'd', b: 2, x: 0.1, y: 0.2 })), { t: 'd', b: 2, x: 0.1, y: 0.2 });
  assert.deepEqual(sanitize(j({ t: 'u', b: 7, x: 2, y: 2 })), { t: 'u', b: 0, x: 1, y: 1 });
  assert.deepEqual(sanitize(j({ t: 'd', x: 0, y: 0 })), { t: 'd', b: 0, x: 0, y: 0 });
  assert.equal(sanitize(j({ t: 'd', b: 0, x: 'a', y: 0 })), null);
});

test('scroll: clamped to +-2000, needs both deltas', () => {
  assert.deepEqual(sanitize(j({ t: 's', dx: 5, dy: -5 })), { t: 's', dx: 5, dy: -5 });
  assert.deepEqual(sanitize(j({ t: 's', dx: 1e9, dy: -1e9 })), { t: 's', dx: 2000, dy: -2000 });
  assert.equal(sanitize(j({ t: 's', dx: 1 })), null);
});

test('keys: only plain alphanumeric key codes up to 16 characters; d defaults to down', () => {
  assert.deepEqual(sanitize(j({ t: 'k', c: 'KeyA', d: 1 })), { t: 'k', c: 'KeyA', d: 1 });
  assert.deepEqual(sanitize(j({ t: 'k', c: 'KeyA', d: 0 })), { t: 'k', c: 'KeyA', d: 0 });
  assert.deepEqual(sanitize(j({ t: 'k', c: 'Enter' })), { t: 'k', c: 'Enter', d: 1 });
  for (const c of ['../../etc', 'Key A', '', 'a'.repeat(17), 'Key;rm', 5, null, ['KeyA']]) assert.equal(sanitize(j({ t: 'k', c, d: 1 })), null, String(c));
});

test('typed text: non-empty strings up to 4096 characters', () => {
  assert.deepEqual(sanitize(j({ t: 'c', s: 'héllo ✓' })), { t: 'c', s: 'héllo ✓' });
  assert.equal(sanitize(j({ t: 'c', s: '' })), null);
  assert.equal(sanitize(j({ t: 'c', s: 'x'.repeat(4097) })), null);
  assert.notEqual(sanitize(j({ t: 'c', s: 'x'.repeat(4096) })), null);
  assert.equal(sanitize(j({ t: 'c', s: 5 })), null);
});

test('extra fields never reach the helper', () => {
  assert.deepEqual(sanitize(j({ t: 'm', x: 0, y: 0, cmd: 'rm -rf', __proto__: { a: 1 } })), { t: 'm', x: 0, y: 0 });
});

test('garbage is dropped: unknown type, bad JSON, non-objects, non-strings', () => {
  for (const raw of [j({ t: 'bogus' }), j({}), 'not json', '', 'null', '5', '"str"', '[]', j([1, 2]), Buffer.from('{}'), 42, null, undefined, {}]) assert.equal(sanitize(raw), null);
});
