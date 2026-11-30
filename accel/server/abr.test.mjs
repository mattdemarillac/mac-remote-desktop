import test from 'node:test';
import assert from 'node:assert/strict';
import { Abr, abrFor, PRESETS } from './abr.mjs';

const clean = { lossPct: 0, rttMs: 30, freezes: 0 };

test('cuts hard on loss, harder on heavy loss, and asks for a keyframe', () => {
  const a = new Abr({ start: 4_000_000 });
  const r = a.update({ lossPct: 3, rttMs: 30 });
  assert.equal(r.bitrate, 2_880_000);
  assert.ok(r.keyframe && r.congested);
  const r2 = new Abr({ start: 4_000_000 }).update({ lossPct: 15, rttMs: 30 });
  assert.equal(r2.bitrate, 2_000_000);
});

test('treats a growing RTT as queueing even with zero loss', () => {
  const a = new Abr({ start: 4_000_000 });
  for (let i = 0; i < 5; i++) a.update(clean);
  const before = a.bitrate;
  const r = a.update({ lossPct: 0, rttMs: 200 });
  assert.ok(r.congested);
  assert.ok(r.bitrate < before);
});

test('probes up only after 3 clean seconds and never past the ceiling', () => {
  const a = new Abr({ start: 1_000_000, max: 1_200_000 });
  a.update(clean); a.update(clean);
  assert.equal(a.bitrate, 1_000_000);
  for (let i = 0; i < 40; i++) a.update(clean);
  assert.equal(a.bitrate, 1_200_000);
});

test('waits out the cooldown after a cut before probing', () => {
  const a = new Abr({ start: 4_000_000 });
  a.update({ lossPct: 3, rttMs: 30 });
  const cut = a.bitrate;
  for (let i = 0; i < 5; i++) a.update(clean);  // 3 cooldown + 2 clean: still no probe
  assert.equal(a.bitrate, cut);
});

test('drops resolution immediately but raises it only after it has held', () => {
  const a = new Abr({ start: 6_000_000 });
  assert.equal(a.width, 1920);
  let r = a.update({ lossPct: 20, rttMs: 30 });
  r = a.update({ lossPct: 20, rttMs: 30 });
  assert.ok(r.width < 1920);
  const low = r.width;
  // good link again: bitrate recovers, width must lag by at least the 8 s hold
  let widened = -1;
  for (let i = 0; i < 200 && widened < 0; i++) if (a.update(clean).width > low) widened = i;
  assert.ok(widened >= 8, `widened too fast: ${widened}`);
});

test('width is capped by maxWidth', () => {
  const a = new Abr({ start: 8_000_000, maxWidth: 1280 });
  assert.equal(a.width, 1280);
});

test('quality presets: low stays small, sharp and max go higher and still back off on loss', () => {
  const base = { start: 3_000_000, max: 8_000_000, maxWidth: 1920 };
  const low = abrFor('low', base), auto = abrFor('auto', base), sharp = abrFor('sharp', base), max = abrFor('max', base);
  assert.ok(low.width <= 1280 && low.bitrate <= 2_500_000);
  assert.equal(auto.width, new Abr(base).width);
  assert.ok(sharp.width > auto.width && max.bitrate > sharp.bitrate);
  assert.equal(max.width, 2560);
  assert.ok(max.update({ lossPct: 15, rttMs: 30 }).bitrate < PRESETS.max.start);
});
