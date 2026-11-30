import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'users.mjs');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-cli-'));
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const PW = 'correct horse battery staple';
const run = (args, input = '') => spawnSync('node', [cli, ...args], { env: { ...process.env, DATA_DIR: dataDir, PUBLIC_URL: 'https://remote.example.com' }, input, encoding: 'utf8' });

test('no arguments, unknown command, or a missing name print usage and exit 64', () => {
  for (const args of [[], ['bogus'], ['add'], ['remove'], ['passwd'], ['reset-2fa']]) {
    const r = run(args); assert.equal(r.status, 64, args.join(' ')); assert.match(r.stderr, /usage/);
  }
});

test('list on an empty folder prints nothing', () => { const r = run(['list']); assert.equal(r.status, 0); assert.equal(r.stdout, ''); });

test('add reads the password from piped input and says where to sign in', () => {
  const r = run(['add', 'matt'], PW + '\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Created "matt"\. Sign in at https:\/\/remote\.example\.com\/fast\//);
  assert.match(run(['list']).stdout, /^matt\t2fa:off$/m);
});

test('add refuses a duplicate, a short password, a bad name, and an empty password', () => {
  assert.match(run(['add', 'matt'], PW + '\n').stderr, /already exists/);
  assert.match(run(['add', 'sam'], 'short\n').stderr, /at least 12/);
  assert.match(run(['add', 'Bad Name'], PW + '\n').stderr, /username/);
  const r = run(['add', 'sam'], '');
  assert.equal(r.status, 1); assert.match(r.stderr, /no terminal/);
});

test('passwd changes the password and says sessions ended; unknown users fail', () => {
  assert.match(run(['passwd', 'matt'], 'another long password\n').stdout, /Password changed for "matt" and all sessions ended/);
  assert.match(run(['passwd', 'ghost'], PW + '\n').stderr, /no such user/);
});

test('reset-2fa and remove report what they did; unknown users fail', () => {
  assert.match(run(['reset-2fa', 'matt']).stdout, /Two-factor turned off for "matt"/);
  assert.match(run(['reset-2fa', 'ghost']).stderr, /no such user/);
  run(['add', 'sam'], PW + '\n');
  assert.match(run(['remove', 'sam']).stdout, /Removed "sam"/);
  assert.match(run(['remove', 'sam']).stderr, /no such user/);
  assert.equal(run(['list']).stdout.trim().split('\n').length, 1);
});

// The interactive prompt, run for real inside a pseudo-terminal (Python's pty module drives the typing).
const driver = path.join(path.dirname(cli), 'fixtures/pty_run.py');
const tty = (args, steps) => spawnSync('python3', [driver, JSON.stringify(steps), 'node', cli, ...args], { env: { ...process.env, DATA_DIR: dataDir, PUBLIC_URL: 'https://remote.example.com' }, encoding: 'utf8', timeout: 30000 });
const skipTty = spawnSync('python3', ['-c', 'import pty']).status !== 0 && 'needs python3 with the pty module';

test('terminal prompt: asks twice, hides what is typed, and creates the account', { skip: skipTty }, () => {
  const r = tty(['add', 'tty_user'], [['Password (12+', 'an interactive password\r'], ['Repeat password:', 'an interactive password\r']]);
  assert.match(r.stdout, /Password \(12\+ characters\):/); assert.match(r.stdout, /Repeat password:/);
  assert.ok(!r.stdout.includes('an interactive password'), 'the password must never be echoed');
  assert.match(r.stdout, /Created "tty_user"/); assert.equal(r.status, 0);
  assert.match(run(['list']).stdout, /tty_user/);
});

test('terminal prompt: mismatching passwords are refused and nothing is created', { skip: skipTty }, () => {
  const r = tty(['add', 'tty_mismatch'], [['Password (12+', 'one long password!\r'], ['Repeat password:', 'two long password!\r']]);
  assert.match(r.stdout, /passwords do not match/); assert.equal(r.status, 1);
  assert.ok(!run(['list']).stdout.includes('tty_mismatch'));
});

test('terminal prompt: backspace edits the password', { skip: skipTty }, () => {
  const r = tty(['add', 'tty_edit'], [['Password (12+', 'a password xx\x7f\x7f!\r'], ['Repeat password:', 'a password !\r']]);
  assert.match(r.stdout, /Created "tty_edit"/);
});

test('terminal prompt: Ctrl-C cancels with status 130 and creates nothing', { skip: skipTty }, () => {
  const r = tty(['add', 'tty_cancel'], [['Password (12+', 'partial\x03']]);
  assert.equal(r.status, 130); assert.ok(!run(['list']).stdout.includes('tty_cancel'));
});

test('terminal prompt: changing a password asks twice as well', { skip: skipTty }, () => {
  const r = tty(['passwd', 'tty_user'], [['Password (12+', 'a different password\r'], ['Repeat password:', 'a different password\r']]);
  assert.match(r.stdout, /Password changed for "tty_user"/);
});
