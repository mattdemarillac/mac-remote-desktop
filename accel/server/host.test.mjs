// Tests of the native helper binary. They run only where it has been built (accel/build-host.sh) and need no permissions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.join(here, '../bin/macrd-host');
const skip = !fs.existsSync(bin) && 'macrd-host is not built (accel/build-host.sh)';
const run = (args, opts = {}) => spawnSync(bin, args, { encoding: 'utf8', timeout: 20000, ...opts });

test('selftest: Opus encodes and decodes a 1 kHz tone at the right pitch and level', { skip }, () => {
  const r = run(['selftest']); assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true); assert.equal(j.packets, 50);
  assert.ok(Math.abs(j.freq - 1000) < 40, `frequency ${j.freq}`);
  assert.ok(j.rms > 0.3 && j.rms < 0.4, `level ${j.rms}`);
  assert.ok(j.avgBytes > 10 && j.avgBytes < 400, `packet size ${j.avgBytes}`);
});

test('check: reports the two permissions as booleans', { skip }, () => {
  const j = JSON.parse(run(['check']).stdout);
  assert.deepEqual(Object.keys(j).sort(), ['accessibility', 'screen']);
  assert.equal(typeof j.accessibility, 'boolean'); assert.equal(typeof j.screen, 'boolean');
});

test('devices: JSON list of output device names', { skip }, () => {
  const j = JSON.parse(run(['devices']).stdout);
  assert.ok(Array.isArray(j.outputs)); assert.ok(j.outputs.every((n) => typeof n === 'string' && n.length > 0));
});

test('displays: lists at least the main display with its size', { skip }, () => {
  const lines = run(['displays']).stdout.trim().split('\n');
  assert.ok(lines.some((l) => /^\d+ \d+ \d+ main$/.test(l)), lines.join('|'));
});

test('an unknown command prints usage and exits 64', { skip }, () => {
  const r = run(['bogus']); assert.equal(r.status, 64); assert.match(r.stderr, /usage: macrd-host/);
  assert.equal(run([]).status, 64);
});

test('audio-out exits 3 when no device matches the name', { skip }, () => {
  const r = run(['audio-out', '--device', 'NoSuchDevice-' + process.pid], { input: '' });
  assert.equal(r.status, 3); assert.match(r.stderr, /no audio output device named like/);
});

test('audio-out decodes real Opus packets from stdin (fixture of captured Mac audio) to float PCM', { skip }, () => {
  const fixture = fs.readFileSync(path.join(here, 'fixtures/opus-packets.bin'));
  const dump = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-host-')), 'out.f32');
  const r = run(['audio-out', '--dump', dump], { input: fixture }); assert.equal(r.status, 0, r.stderr);
  const pcm = fs.readFileSync(dump);
  const frames = pcm.length / 8;  // stereo float32
  assert.ok(frames >= 59 * 960 && frames <= 60 * 960, `decoded ${frames} frames from 60 packets`);
  let peak = 0; for (let i = 0; i < pcm.length; i += 4) peak = Math.max(peak, Math.abs(pcm.readFloatLE(i)));
  assert.ok(peak > 0.05 && peak < 1.5, `peak level ${peak}`);
  fs.rmSync(path.dirname(dump), { recursive: true, force: true });
});

test('audio-out skips a corrupt packet and keeps going', { skip }, () => {
  const fixture = fs.readFileSync(path.join(here, 'fixtures/opus-packets.bin'));
  const bad = Buffer.concat([Buffer.from([0, 4]), Buffer.from([255, 255, 255, 255])]);
  const dump = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-host-')), 'out.f32');
  const r = run(['audio-out', '--dump', dump], { input: Buffer.concat([bad, fixture]) }); assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(dump).size > 50 * 960 * 8);
  fs.rmSync(path.dirname(dump), { recursive: true, force: true });
});

// ---- clipboard guard: tested on private, named clipboards, never the real one ----
const pbName = () => `macrd-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const clipSet = (name, text, remote = false) => run(['clip-set', '--pasteboard', name, '--text', text, ...(remote ? ['--remote'] : [])]);
const clipGet = (name) => JSON.parse(run(['clip-get', '--pasteboard', name]).stdout);
const release = (name) => run(['clip-set', '--pasteboard', name, '--release']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startGuard = async (name) => { const g = spawn(bin, ['clip-guard', '--pasteboard', name, '--poll', '20'], { stdio: ['pipe', 'ignore', 'pipe'] }); let log = ''; g.stderr.on('data', (d) => (log += d)); await sleep(400); return { g, log: () => log }; };

test('clip-set / clip-get: text and the remote marker round-trip', { skip }, () => {
  const n = pbName();
  clipSet(n, 'plain "quoted" \\ text'); const a = clipGet(n); assert.equal(a.remote, false); assert.equal(a.text, 'plain "quoted" \\ text');
  clipSet(n, 'from iPad', true); assert.equal(clipGet(n).remote, true);
  release(n);
});

test('clip-guard: iPad (remote) content is replaced by what the Mac last copied', { skip }, async () => {
  const n = pbName(); clipSet(n, 'mac text');
  const { g, log } = await startGuard(n);
  try {
    clipSet(n, 'IPAD TEXT', true); await sleep(300);
    const c = clipGet(n); assert.equal(c.text, 'mac text'); assert.equal(c.remote, false);
    clipSet(n, 'a newer Mac copy'); await sleep(200);          // a local copy is remembered...
    clipSet(n, 'IPAD AGAIN', true); await sleep(300);          // ...and restored over the next iPad push
    assert.equal(clipGet(n).text, 'a newer Mac copy');
    assert.match(log(), /ignored iPad clipboard, kept the Mac's own/);
  } finally { g.kill(); release(n); }
});

test('clip-guard: Mac copies are never touched, and the iPad push is cleared when the Mac had nothing of its own', { skip }, async () => {
  const n = pbName();
  const { g, log } = await startGuard(n);
  try {
    clipSet(n, 'copied on the Mac'); await sleep(200); assert.equal(clipGet(n).text, 'copied on the Mac');
    release(n); const m = pbName();
    clipSet(m, 'IPAD FIRST', true);                              // iPad content is already there when the guard starts
    const g2 = await startGuard(m);
    try { assert.equal(clipGet(m).text, '', 'cleared'); assert.match(g2.log(), /the Mac had nothing of its own/); } finally { g2.g.kill(); release(m); }
    assert.doesNotMatch(log(), /ignored iPad/);
  } finally { g.kill(); release(n); }
});

test('clip-guard exits when its parent closes stdin', { skip }, async () => {
  const n = pbName(); const g = spawn(bin, ['clip-guard', '--pasteboard', n], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = new Promise((r) => g.on('exit', (code) => r(code)));
  await sleep(300); g.stdin.end();
  assert.equal(await Promise.race([exited, sleep(3000).then(() => 'still running')]), 0); release(n);
});
