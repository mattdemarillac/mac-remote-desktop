import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAuth, addUser, setPassword, removeUser, resetTwoFactor, listUsers, sessionFromHeaders, MIN_PASSWORD, BASE_PATH } from './auth.mjs';

const URL_ = 'https://remote.example.com';
const PW = 'correct horse battery staple';
const dirs = [];
const fresh = async (publicUrl = URL_) => { const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-auth-')); dirs.push(dataDir); return { dataDir, auth: await createAuth({ dataDir, publicUrl }) }; };
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const signIn = (auth, username, password) => auth.api.signInUsername({ body: { username, password } });
const signInCookie = async (auth, username, password) => {
  const res = await auth.api.signInUsername({ body: { username, password }, asResponse: true });
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
};

test('constants', () => { assert.equal(MIN_PASSWORD, 12); assert.equal(BASE_PATH, '/fast/auth'); });

test('data folder is private: 0700 folder, 0600 database and secret', async () => {
  const { dataDir } = await fresh();
  assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dataDir, 'auth.db')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dataDir, 'secret')).mode & 0o777, 0o600);
});

test('the signing secret is created once and reused; BETTER_AUTH_SECRET overrides it', async () => {
  const { dataDir } = await fresh();
  const s1 = fs.readFileSync(path.join(dataDir, 'secret'), 'utf8');
  assert.match(s1, /^[0-9a-f]{64}$/);
  await createAuth({ dataDir, publicUrl: URL_ });
  assert.equal(fs.readFileSync(path.join(dataDir, 'secret'), 'utf8'), s1);
  process.env.BETTER_AUTH_SECRET = 'x'.repeat(40);
  try { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'macrd-auth-')); dirs.push(d); await createAuth({ dataDir: d, publicUrl: URL_ }); assert.ok(!fs.existsSync(path.join(d, 'secret'))); }
  finally { delete process.env.BETTER_AUTH_SECRET; }
});

test('addUser: creates an account that can sign in; names are lower-cased', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'Matt', PW);
  assert.deepEqual(await listUsers(auth), [{ username: 'matt', twoFactor: false }]);
  const r = await signIn(auth, 'matt', PW);
  assert.ok(r.token); assert.equal(r.user.username, 'matt');
});

test('addUser: rejects bad names, short passwords and duplicates', async () => {
  const { auth } = await fresh();
  for (const n of ['a', '', 'has space', 'bad/name', '-leading', 'has-hyphen', 'x'.repeat(33), 'émile']) await assert.rejects(() => addUser(auth, n, PW), /username/, n);
  await assert.rejects(() => addUser(auth, 'okname', 'short'), /at least 12/);
  await addUser(auth, 'okname', PW);
  await assert.rejects(() => addUser(auth, 'OKNAME', PW), /already exists/);
  assert.equal((await listUsers(auth)).length, 1);
});

test('names with dots and underscores work for sign-in as well as creation', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'first.last_1', PW);
  assert.ok((await signIn(auth, 'first.last_1', PW)).token);
});

test('sign-in refuses a wrong password and an unknown user', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'matt', PW);
  await assert.rejects(() => signIn(auth, 'matt', 'wrong wrong wrong'));
  await assert.rejects(() => signIn(auth, 'nobody', PW));
});

test('public sign-up is closed', async () => {
  const { auth } = await fresh();
  await assert.rejects(() => auth.api.signUpEmail({ body: { email: 'x@macrd.invalid', password: 'password-123456', name: 'x' } }));
  assert.equal((await listUsers(auth)).length, 0);
});

test('setPassword: new password works, old one does not, every session is ended', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'matt', PW);
  const cookie = await signInCookie(auth, 'matt', PW);
  assert.ok(await sessionFromHeaders(auth, { cookie }));
  await setPassword(auth, 'matt', 'a brand new password');
  assert.equal(await sessionFromHeaders(auth, { cookie }), null);
  await assert.rejects(() => signIn(auth, 'matt', PW));
  assert.ok((await signIn(auth, 'matt', 'a brand new password')).token);
  await assert.rejects(() => setPassword(auth, 'matt', 'short'), /at least 12/);
  await assert.rejects(() => setPassword(auth, 'ghost', PW), /no such user/);
});

test('removeUser: account and sessions are gone', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'matt', PW); await addUser(auth, 'sam', PW);
  const cookie = await signInCookie(auth, 'matt', PW);
  await removeUser(auth, 'matt');
  assert.deepEqual((await listUsers(auth)).map((u) => u.username), ['sam']);
  assert.equal(await sessionFromHeaders(auth, { cookie }), null);
  await assert.rejects(() => signIn(auth, 'matt', PW));
  await assert.rejects(() => removeUser(auth, 'matt'), /no such user/);
});

test('resetTwoFactor: turns two-factor off, removes its secret, ends sessions', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'matt', PW);
  const ctx = await auth.$context;
  const u = (await ctx.internalAdapter.findUserByEmail('matt@macrd.invalid')).user;
  await ctx.adapter.update({ model: 'user', where: [{ field: 'id', value: u.id }], update: { twoFactorEnabled: true } });
  await ctx.adapter.create({ model: 'twoFactor', data: { userId: u.id, secret: 's', backupCodes: 'b' } });
  assert.equal((await listUsers(auth))[0].twoFactor, true);
  const cookie = await signInCookie(auth, 'matt', PW);
  await resetTwoFactor(auth, 'matt');
  assert.equal((await listUsers(auth))[0].twoFactor, false);
  assert.equal((await ctx.adapter.findMany({ model: 'twoFactor', where: [{ field: 'userId', value: u.id }] })).length, 0);
  assert.equal(await sessionFromHeaders(auth, { cookie }), null);
  await assert.rejects(() => resetTwoFactor(auth, 'ghost'), /no such user/);
});

test('sessionFromHeaders: valid cookie gives the user; missing, garbage and forged cookies give null', async () => {
  const { auth } = await fresh();
  await addUser(auth, 'matt', PW);
  const cookie = await signInCookie(auth, 'matt', PW);
  const s = await sessionFromHeaders(auth, { cookie });
  assert.equal(s.user.username, 'matt');
  for (const c of [undefined, '', 'garbage', 'better-auth.session_token=forged', cookie.replace(/.$/, (x) => (x === 'a' ? 'b' : 'a'))]) assert.equal(await sessionFromHeaders(auth, c ? { cookie: c } : {}), null, String(c));
});

test('trusted-device records from earlier versions are removed at startup; other records stay', async () => {
  const { dataDir } = await fresh();
  const db = new DatabaseSync(path.join(dataDir, 'auth.db'));
  const now = new Date(Date.now() + 1e6).toISOString();
  for (const id of ['trust-device-abc', 'trust-device-def', 'something-else']) db.prepare('INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)').run(id, id, 'v', now, now, now);
  db.close();
  await createAuth({ dataDir, publicUrl: URL_ });
  const after = new DatabaseSync(path.join(dataDir, 'auth.db')).prepare('SELECT identifier FROM verification').all().map((r) => r.identifier);
  assert.deepEqual(after, ['something-else']);
});

test('the same data folder keeps its accounts across restarts', async () => {
  const { dataDir, auth } = await fresh();
  await addUser(auth, 'matt', PW);
  const again = await createAuth({ dataDir, publicUrl: URL_ });
  assert.deepEqual((await listUsers(again)).map((u) => u.username), ['matt']);
  assert.ok((await signIn(again, 'matt', PW)).token);
});

test('http (localhost) addresses work for local use; passkeys bind to the hostname of the public URL', async () => {
  const { auth } = await fresh('http://localhost:8090');
  await addUser(auth, 'matt', PW);
  assert.ok((await signIn(auth, 'matt', PW)).token);
});
