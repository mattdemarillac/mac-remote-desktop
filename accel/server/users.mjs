#!/usr/bin/env node
// Manage who may log in. Run on the Mac; HTTP sign-up is disabled on purpose.
//   node users.mjs add <name>        create a user (asks for a password, 12+ characters)
//   node users.mjs passwd <name>     change a password (signs the user out everywhere)
//   node users.mjs reset-2fa <name>  turn off two-factor (lost authenticator and backup codes)
//   node users.mjs remove <name>     delete a user
//   node users.mjs list              show users and whether two-factor is on
// Set PUBLIC_URL (and DATA_DIR) the same way the server has them.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { typeInto } from './prompt.mjs';
import { createAuth, addUser, setPassword, removeUser, listUsers, resetTwoFactor } from './auth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [cmd, name] = process.argv.slice(2);
const publicUrl = process.env.PUBLIC_URL || 'http://localhost:8090';
const dataDir = process.env.DATA_DIR || path.join(here, '../data');

function readHidden(prompt) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {  // piped input (scripts, tests)
      let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => resolve(d.split('\n')[0]));
      return;
    }
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');  // hide input before the prompt appears, so early or pasted keys are never echoed
    process.stdout.write(prompt);
    let s = '';
    const onData = (ch) => {
      const r = typeInto(s, ch);
      s = r.text;
      if (r.cancelled) { process.stdout.write('\n'); process.exit(130); }
      if (r.done) { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stdout.write('\n'); resolve(s); }
    };
    process.stdin.on('data', onData);
  });
}

async function newPassword() {
  const a = await readHidden('Password (12+ characters): ');
  if (!process.stdin.isTTY && !a) throw new Error('no terminal to type a password in. Run this in Terminal.app (not a prompt without a terminal), or pipe it: read -rs P; printf %s "$P" | node users.mjs ' + cmd + ' ' + name);
  if (process.stdin.isTTY) { const b = await readHidden('Repeat password: '); if (a !== b) throw new Error('passwords do not match'); }
  return a;
}

try {
  if (!['add', 'passwd', 'remove', 'reset-2fa', 'list'].includes(cmd) || (cmd !== 'list' && !name)) {
    console.error('usage: node users.mjs add|passwd|reset-2fa|remove <name>   |   node users.mjs list'); process.exit(64);
  }
  const auth = await createAuth({ dataDir, publicUrl });
  if (cmd === 'add') { await addUser(auth, name, await newPassword()); console.log(`Created "${name}". Sign in at ${publicUrl}/fast/, then add a passkey or an authenticator app under Security.`); }
  else if (cmd === 'passwd') { await setPassword(auth, name, await newPassword()); console.log(`Password changed for "${name}" and all sessions ended.`); }
  else if (cmd === 'reset-2fa') { await resetTwoFactor(auth, name); console.log(`Two-factor turned off for "${name}" and all sessions ended. Set it up again under Security.`); }
  else if (cmd === 'remove') { await removeUser(auth, name); console.log(`Removed "${name}".`); }
  else for (const u of await listUsers(auth)) console.log(`${u.username}\t2fa:${u.twoFactor ? 'on' : 'off'}`);
  process.exit(0);
} catch (e) { console.error('error:', e.message); process.exit(1); }
