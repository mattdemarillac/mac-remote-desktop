// macrd accel server: remote desktop over WebRTC.
//   browser <== WebRTC (UDP, P2P via ICE; TURN only if needed) ==> this process <== pipes ==> macrd-host
// Signaling and the web client ride the HTTPS tunnel under /fast/. Login (password, TOTP, passkeys) is
// Better Auth (auth.mjs); the WebSocket is only accepted for a valid session cookie.
//
// This file is only the process entry point: read the environment, start listening, handle signals.
// Everything with logic in it lives in the modules it imports, which the tests cover.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { createAuth, listUsers } from './auth.mjs';
import { createApp, accountsMessage } from './app.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(process.env, here);
const log = (...a) => console.log(new Date().toISOString(), ...a);

const auth = await createAuth({ dataDir: cfg.dataDir, publicUrl: cfg.publicUrl });
const app = createApp({ cfg, log, auth });

execFile(cfg.hostBin, ['check'], { timeout: 5000 }, (e, out) => log('macOS permissions for this process:', e ? 'check failed: ' + e.message : out.trim()));
log(accountsMessage(await listUsers(auth), { publicUrl: cfg.publicUrl, usersScript: path.join(here, 'users.mjs') }));
app.server.listen(cfg.port, cfg.host, () => log(`macrd accel on http://${cfg.host}:${cfg.port}${cfg.base}/ (public url: ${cfg.publicUrl})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { app.closeActive(); process.exit(0); });
