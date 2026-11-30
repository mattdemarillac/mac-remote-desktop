// Login for the fast path, built on Better Auth (passwords, TOTP, passkeys) with Node's built-in SQLite.
// Nothing here is hand-rolled crypto: hashing, sessions, TOTP and WebAuthn all come from the library.
//
// Accounts are created only from the command line (users.mjs). HTTP sign-up is disabled, because every
// account can control this Mac.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { username } from 'better-auth/plugins/username';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { passkey } from '@better-auth/passkey';

export const MIN_PASSWORD = 12;
export const BASE_PATH = '/fast/auth';

function secretFor(dataDir) {
  if (process.env.BETTER_AUTH_SECRET) return process.env.BETTER_AUTH_SECRET;
  const f = path.join(dataDir, 'secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}

// publicUrl is the address the iPad opens (https://remote.example.com). Passkeys are bound to its hostname,
// so changing it later makes existing passkeys stop working (passwords and TOTP keep working).
export async function createAuth({ dataDir, publicUrl }) {
  const url = new URL(publicUrl);
  const attempts = +(process.env.LOGIN_ATTEMPTS || 5);  // per 5 minutes per IP; raised only by tests
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'auth.db'));
  db.exec('PRAGMA journal_mode = WAL');
  fs.chmodSync(path.join(dataDir, 'auth.db'), 0o600);

  const auth = betterAuth({
    appName: 'MacRD',
    database: db,
    baseURL: url.origin,
    basePath: BASE_PATH,
    secret: secretFor(dataDir),
    trustedOrigins: [url.origin],
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: MIN_PASSWORD },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    advanced: {
      useSecureCookies: url.protocol === 'https:',
      // The tunnel sets CF-Connecting-IP; the server only listens on loopback, so it cannot be spoofed from outside.
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
    },
    rateLimit: {
      enabled: true, window: 60, max: 60,
      customRules: {
        '/sign-in/username': { window: 300, max: attempts },
        '/two-factor/verify-totp': { window: 300, max: attempts },
        '/two-factor/verify-backup-code': { window: 300, max: attempts },
        '/passkey/verify-authentication': { window: 60, max: 10 },
      },
    },
    plugins: [
      username(),
      // No "trust this device": every password sign-in asks for the code. (A 1 second lifetime makes a trust useless even
      // if a client asks for one.) Passkey sign-in is the convenient path, and it needs no code.
      twoFactor({ issuer: 'MacRD', trustDeviceMaxAge: 1 }),
      passkey({ rpID: url.hostname, rpName: 'MacRD', origin: url.origin }),
    ],
  });
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  // Remove trust records created by earlier versions, so a device that was trusted before is asked for the code again.
  try { db.exec("DELETE FROM verification WHERE identifier LIKE 'trust-device-%'"); } catch {}
  return auth;
}

// ---- account management (command line only) ----
const fakeEmail = (name) => `${name}@macrd.invalid`;  // Better Auth wants an email; this one is never used
const NAME = /^[a-z0-9][a-z0-9._]{1,31}$/;  // what the sign-in library's username plugin accepts (no hyphen)

export async function addUser(auth, name, password) {
  name = name.toLowerCase();
  if (!NAME.test(name)) throw new Error('username: 2-32 characters, lowercase letters, digits, . _');
  if (password.length < MIN_PASSWORD) throw new Error(`password must be at least ${MIN_PASSWORD} characters`);
  const ctx = await auth.$context;
  if (await ctx.internalAdapter.findUserByEmail(fakeEmail(name))) throw new Error(`user "${name}" already exists`);
  const user = await ctx.internalAdapter.createUser({ email: fakeEmail(name), name, username: name, emailVerified: true });
  await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: await ctx.password.hash(password) });
  return user;
}

async function revokeSessions(ctx, userId) {
  const sessions = await ctx.internalAdapter.listSessions(userId);
  if (sessions.length) await ctx.internalAdapter.deleteSessions(sessions.map((x) => x.token));
}

async function find(auth, name) {
  const ctx = await auth.$context;
  const r = await ctx.internalAdapter.findUserByEmail(fakeEmail(name.toLowerCase()));
  if (!r) throw new Error(`no such user "${name}"`);
  return { ctx, user: r.user };
}

export async function setPassword(auth, name, password) {
  if (password.length < MIN_PASSWORD) throw new Error(`password must be at least ${MIN_PASSWORD} characters`);
  const { ctx, user } = await find(auth, name);
  await ctx.internalAdapter.updatePassword(user.id, await ctx.password.hash(password));
  await revokeSessions(ctx, user.id);  // sign out everywhere
}

export async function removeUser(auth, name) {
  const { ctx, user } = await find(auth, name);
  await revokeSessions(ctx, user.id);
  await ctx.internalAdapter.deleteUser(user.id);
}

// Lost your authenticator and backup codes? This turns two-factor off for the user (passkeys stay; password still required).
export async function resetTwoFactor(auth, name) {
  const { ctx, user } = await find(auth, name);
  await ctx.adapter.deleteMany({ model: 'twoFactor', where: [{ field: 'userId', value: user.id }] });
  await ctx.adapter.update({ model: 'user', where: [{ field: 'id', value: user.id }], update: { twoFactorEnabled: false } });
  await revokeSessions(ctx, user.id);
}

export async function listUsers(auth) {
  const ctx = await auth.$context;
  const users = await ctx.internalAdapter.listUsers();
  return users.map((u) => ({ username: u.username || u.name, twoFactor: !!u.twoFactorEnabled }));
}

export async function sessionFromHeaders(auth, headers) {
  try { return await auth.api.getSession({ headers: new Headers(headers) }); } catch { return null; }
}
