// install.sh: only the paths that stop before it builds or touches launchd (so the tests never disturb a running install).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '../install.sh');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-inst-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const run = (args, env = {}) => spawnSync('sh', [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp, AGENT_DIR: tmp, APP_DIR: tmp, ...env } });

test('--help prints the usage block and exits 0', () => {
  const r = run(['--help']); assert.equal(r.status, 0);
  assert.match(r.stdout, /One-shot setup/); assert.match(r.stdout, /--tunnel remote\.example\.com/); assert.match(r.stdout, /--uninstall/);
});

test('an unknown option exits 64 and names it', () => {
  const r = run(['--frobnicate']); assert.equal(r.status, 64); assert.match(r.stderr, /unknown option: --frobnicate/);
});

test('--tunnel without a hostname is an error', () => {
  const r = run(['--tunnel']); assert.notEqual(r.status, 0); assert.match(r.stderr, /--tunnel needs a hostname/);
});

test('without a public address (no --tunnel, PUBLIC_URL or earlier install) it stops and says what to do', { skip: process.platform !== 'darwin' }, () => {
  const r = run([]); assert.equal(r.status, 1);
  assert.match(r.stderr, /Which address will you open on the iPad\? Run again with --tunnel/);
  assert.ok(!fs.existsSync(path.join(tmp, 'local.macrd-accel.plist')), 'nothing is written before the address is known');
});

test('the script is valid shell and executable by sh', () => assert.equal(spawnSync('sh', ['-n', script]).status, 0));
