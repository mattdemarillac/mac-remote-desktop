// Builds the HTTP + WebSocket server around an auth instance. It does not listen, read the environment or install signal
// handlers (server.mjs does that), so tests can run it in-process on any port.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { toNodeHandler } from 'better-auth/node';
import { Session } from './session.mjs';
import { createWebHandler } from './web.mjs';
import { sessionFromHeaders, BASE_PATH } from './auth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// Decides what to do with a WebSocket upgrade before any session lookup.
//   { ok: true }                         path and origin are acceptable, go on to check the session cookie
//   { ok: false, drop: true }            not our path: close the socket silently
//   { ok: false, code, why }             refuse with an HTTP status
export function checkUpgrade(urlPath, originHeader, { base, origin }) {
  if (urlPath !== '/ws' && urlPath !== base + '/ws') return { ok: false, drop: true };
  if (originHeader !== origin) return { ok: false, code: '403 Forbidden', why: `bad origin ${originHeader}` };  // blocks other sites riding your cookie
  return { ok: true };
}

// The line the server logs about who can sign in.
export function accountsMessage(accounts, { publicUrl, usersScript }) {
  if (!accounts.length) return `NO ACCOUNTS: nobody can sign in. Create one: PUBLIC_URL=${publicUrl} node ${usersScript} add <username>`;
  return `accounts: ${accounts.map((u) => u.username + (u.twoFactor ? ' (2fa)' : '')).join(', ')}`;
}

export function createApp({ cfg, log = () => {}, auth, SessionClass = Session, vendorDir = path.join(here, 'node_modules/@simplewebauthn/browser/dist/bundle'), webDir = path.join(here, '../web') }) {
  const origin = new URL(cfg.publicUrl).origin;
  let active = null;  // one viewer at a time; a new one replaces the old

  const server = http.createServer(createWebHandler({ webDir, vendorDir, base: cfg.base, authBase: BASE_PATH, authHandler: toNodeHandler(auth) }));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', async (req, sock, head) => {
    const deny = (code, why) => { log('websocket refused:', why); sock.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); sock.destroy(); };
    const v = checkUpgrade(new URL(req.url, 'http://x').pathname, req.headers.origin, { base: cfg.base, origin });
    if (v.drop) return sock.destroy();
    if (!v.ok) return deny(v.code, v.why);
    const sess = await sessionFromHeaders(auth, req.headers);
    if (!sess) return deny('401 Unauthorized', 'no valid session');
    wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, sess.user));
  });

  wss.on('connection', (ws, user) => {
    active?.close();  // newest viewer wins: reconnecting from the iPad never waits for a stale session
    const session = active = new SessionClass(ws, { cfg, log, onClose: (x) => { if (active === x) active = null; } });
    log(`viewer connected: ${user.username || user.name}`);
    session.start().catch((e) => { log('start failed:', e); session.close(); });
    ws.on('message', (data) => { let m; try { m = JSON.parse(data.toString()); } catch { return; } session.signal(m); });
    ws.on('close', () => session.close());
  });

  return { server, wss, closeActive: () => active?.close(), get active() { return active; } };
}
