# mac-remote-desktop

Control your Mac from a browser (an iPad, say) over a slow or distant network, using parts you run yourself.

The product is the **WebRTC fast path** in `accel/`: hardware-encoded H.264 video streamed peer-to-peer over UDP, with an iPad-first
touch and keyboard client. [Apache Guacamole](https://guacamole.apache.org/) runs alongside it as the **backend**: it holds the user
accounts and passwords and answers login checks. It no longer carries the screen.

```
                         HTTPS tunnel: only /fast/* and the login call are public
iPad Safari ──────────────────────────────────────────────────────────┐
     │  video + input: WebRTC over UDP, direct (P2P) or via TURN      ▼
     └───────────────────────────────────────────► accel server (Node, :8090) ──► macrd-host (Swift)
                                                         │  validates logins            ScreenCaptureKit -> VideoToolbox H.264
                                                         ▼                              CGEvent input injection
                                              Guacamole (127.0.0.1:8080, local only)
                                              users, passwords, optional TOTP, IP lockout
```

Parts: the fast path (`accel/`, Swift + Node), Guacamole + Postgres in Docker (backend), a [cloudflared](https://github.com/cloudflare/cloudflared)
tunnel for the HTTPS side (any reverse proxy works), and macOS **Screen Recording** and **Accessibility** permissions for the capture and input helper.

## Where it actually runs

The live instance runs **from this checkout**. `docker compose up -d` here is the live backend, `.env` (git-ignored) holds its settings, and the
launch agents (`local.macrd-accel`, `local.auto-resolution`) point at scripts in this folder. The tunnel config stays in `~/.cloudflared/config.yml`.
Edit, commit, and re-apply here; there is no second copy to keep in sync.

- `docker-compose.yml` pins `name: guacamole`, so the database volume `guacamole_pgdata` is the same wherever the checkout lives. Without that pin
  Compose names the project after the folder and a moved checkout silently starts an empty database.
- Per-machine settings go in `.env`: `POSTGRES_PASSWORD`, `GUACD_IMAGE` (the native arm64 build), `TOTP_ENABLED`. Never commit it.
- Back up the database before risky changes: `docker compose exec -T postgres pg_dump -U guacamole guacamole_db > backup.sql`.

## Setup

Requirements: a Mac running a macOS with ScreenCaptureKit (built and tested on macOS 27, Apple Silicon; other versions are untested), Docker or OrbStack,
Homebrew, Node 20+, Xcode command line tools (`xcode-select --install`), and a domain on Cloudflare for the tunnel.

### 1. Backend: Guacamole (accounts and login)

1. **Config:** `cp .env.example .env`, then set `POSTGRES_PASSWORD` (`openssl rand -hex 24`).
2. **Database schema:** `./init-db.sh`
3. **Start:** `docker compose up -d`. Guacamole answers on <http://localhost:8080/guacamole> (loopback only).
4. **Change the default login immediately** (`guacadmin` / `guacadmin`): `./set-admin-password.sh`.
   If TOTP is on (`TOTP_ENABLED`, default true), enrol your authenticator when prompted.
5. **Add users** in the Guacamole admin UI for everyone who may drive the Mac. Read "Who can log in" under Security notes first.

The fast path needs only the user database and login from this. The VNC pieces in "Legacy VNC path" below are optional.

### 2. Tunnel: publish the fast path

```sh
brew install cloudflared
cloudflared tunnel login                      # browser approval, pick your zone
cloudflared tunnel create mac-remote
cloudflared tunnel route dns mac-remote remote.example.com
cp cloudflared-config.example.yml ~/.cloudflared/config.yml   # fill in the placeholders, or let step 3 write the ingress
```

Run it at login with a launch agent (`launchd/cloudflared.plist.example`). Note that `cloudflared service install` on macOS writes a plist
**without** the `tunnel run <name>` arguments, so the service crash-loops until you add them.

### 3. Fast path: one command

```sh
./accel/install.sh --tunnel remote.example.com
```

It builds the Swift helper, installs the Node dependencies, builds `~/Applications/MacRD.app`, writes and loads a login agent
(`~/Library/LaunchAgents/local.macrd-accel.plist`, starts at login, restarts if it dies), points the tunnel at it (backup saved as
`config.yml.bak-pre-macrd`) and restarts `cloudflared`. Leave off `--tunnel` to skip the tunnel step. It is safe to re-run, and it does
not rebuild MacRD.app unless the source changed (a rebuild makes macOS ask for the permissions again).

**The one manual step.** macOS will not let a script grant screen or input access. The installer opens both panes; add **MacRD.app** with **+**
and switch it on in each:

1. **Screen Recording**
2. **Device Control and Data Access** (called *Accessibility* before macOS 27)

Run `./accel/install.sh` again: it prints `permissions: {"accessibility":true,"screen":true}` and "All set" when both are in. Until then the
page shows a red banner (input blocked) or a black screen (capture blocked).

Then open `https://remote.example.com/fast/` on the iPad, sign in with a Guacamole account, and use Share -> Add to Home Screen for a
full-screen app.

Why a launcher app: macOS ties those permissions to the app that owns the process tree. Under launchd that would be the bare `node` binary, whose
path changes on every Homebrew upgrade and which Terminal's grants do not cover. MacRD.app is a stable identity that spawns the server.

Other commands: `./accel/install.sh --uninstall` removes the login agent. `./accel/install.sh --no-load` writes everything without starting
it. `cd accel/server && npm test` runs the unit tests plus a real end-to-end session on loopback (never moves your mouse). Logs:
`~/Library/Logs/macrd-accel.log`.

## How the fast path works

Guacamole's own transport draws the screen as image tiles and ships them over one TCP WebSocket through the tunnel. On a high-latency or lossy
link that design is the bottleneck, and no setting fixes it. The fast path replaces the transport:

- **Hardware H.264 from the Mac's GPU** instead of VNC tiles re-encoded as PNG/JPEG: far fewer bytes for the same picture. Frames are only
  produced when the screen changes, so an idle desktop uses about no bandwidth.
- **Peer-to-peer media over UDP** (ICE with STUN hole punching, IPv6 direct when available). No TCP head-of-line blocking, and the video
  no longer crosses the tunnel. **TURN fallback** (Cloudflare Realtime TURN or your own) for networks that block direct UDP.
- **Adaptive bitrate and resolution** (`server/abr.mjs`): the iPad reports loss and freezes each second, the server watches RTT growth,
  and it cuts bitrate fast, probes up slowly, and steps resolution down immediately but up only after it has held. Lost packets are
  retransmitted (NACK) and the decoder is resynced with a keyframe when needed.
- **Input on its own channels:** pointer moves ride an unordered, no-retransmit channel so a lost move is never waited for; clicks and
  keys ride a reliable one. The cursor is drawn **locally on the iPad**, so it moves with zero network delay.
- **iPad input:** direct touch mode by default (tap where you touch, long-press = right click, two-finger drag = scroll), or trackpad mode
  (one finger moves, tap = click, two-finger tap = right click, tap-then-drag = drag). Apple Pencil, Magic Keyboard/trackpad, hardware and software
  keyboards (text is typed layout-independently), sticky ⌘ ⌃ ⌥ ⇧ buttons, and a stats HUD showing direct vs relay, RTT, fps, bitrate and loss.
- **Auth through the backend:** the page signs in against Guacamole's own `/api/tokens` (with the TOTP code if enabled), and the server
  re-validates the token with Guacamole before it opens a session. Input messages are whitelisted and clamped (`server/input.mjs`) before
  they reach CGEvent.

What the tunnel exposes: only `/fast/*` and the single login call (`/guacamole/api/tokens`, forwarded by the accel server). Guacamole's
web UI, API and VNC client are not reachable from the internet. Open the admin UI locally at `http://localhost:8080/guacamole`.

### Configuration

Server settings are environment variables given to the installer, which bakes them into the login agent so re-runs keep them:
`FPS` (60), `MAX_WIDTH` (1920), `START_BITRATE` (3 Mbps), `MAX_BITRATE` (8 Mbps), `DISPLAY_ID`, `CURSOR=video` to draw the real macOS cursor in
the video instead of locally, `ICE_PORT_BEGIN`/`ICE_PORT_END` to pin a UDP range you can forward, `GUAC_URL` and `PORT`.

For networks that block direct UDP, add a TURN fallback: create a Cloudflare Realtime TURN key and run
`CF_TURN_KEY_ID=... CF_TURN_API_TOKEN=... ./accel/install.sh` (or set `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`). Without TURN it is STUN
only, which is direct-or-nothing: the page just reconnects.

### Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Black screen, log says `declined TCCs` | Screen Recording is not granted to MacRD.app. See step 3. |
| Picture works, clicks and keys do nothing; red banner | Accessibility (Device Control and Data Access) is not granted to MacRD.app. |
| Stats overlay says **relay**, or it never connects | Direct UDP is blocked on that network: set up TURN. |
| Sign-in says wrong password | Guacamole rejected it; test the same login at `localhost:8080/guacamole`. A 403 is also what a correct login without a TOTP code returns. |
| `/fast/` returns 502 | The login agent is not running: `./accel/install.sh`, then read `~/Library/Logs/macrd-accel.log`. |

Known limits: one viewer at a time (a new one replaces the old); no audio, clipboard sync back to the iPad, or file transfer yet; the
local cursor is always an arrow; Safari may claim some ⌘ shortcuts before the page sees them (use the on-screen ⌘ button).

## Legacy VNC path (optional)

Everything below predates the fast path and is not needed for it. It is Guacamole's own route to the Mac (VNC through `guacd`), reachable only
locally now that the tunnel no longer publishes it. Keep it as an emergency local client, or ignore it.

- **Screen Sharing:** System Settings -> General -> Sharing -> Screen Sharing on, allow only your user.
- **Connection:** in the Guacamole UI add a connection: protocol VNC, hostname `host.docker.internal`, port `5900`, your macOS username and
  password. Then run `tune-vnc-connection.sql` (see the file header).
- **Apple Silicon:** `./build-guacd-arm64.sh`, then put `GUACD_IMAGE=guacd-local:1.6.0-arm64` in `.env`. The official `guacd` image is Intel-only
  and runs emulated on ARM. The build applies `patches/` (lossy image quality no longer collapses on high-latency links).
- **Larger text only while connected:** `auto-resolution.sh` polls for an established connection on the **VNC port** and switches the built-in
  display between `LOCAL_RES` and `REMOTE_RES` (about 10 s grace). It does **not** react to fast-path sessions. Install via
  `launchd/auto-resolution.plist.example`; needs `brew install displayplacer`. `restore-resolution.sh` puts the display back by hand.
- A Retina panel offers no 1x display modes, so the VNC framebuffer is always 2x the "looks like" size.
- Building guacd from source (ARM) fails upstream without two workarounds, applied in the build script: newest libwebsockets needs GnuTLS
  (pinned to v4.3.3), and the newest FreeRDP is a dev snapshot (`--enable-allow-freerdp-snapshots`).

## Security notes

- **Who can log in is who can drive the Mac.** The server checks only that the Guacamole token is valid, not that the account has any connection
  assigned. Every Guacamole account can control this Mac through `/fast/`, so only create accounts you would trust with it.
- Guacamole binds to `127.0.0.1` only and the tunnel publishes just `/fast/*` and the login call. Never publish port 8080 directly.
- Anyone who gets past Guacamole gets your Mac. Use long unique passwords and MFA.
- `TOTP_ENABLED` (default true in the template) turns on that second factor. With it off, a password is the only protection for control of
  the Mac. `BAN_*` locks out an IP after 5 failures for 30 minutes.
- `REMOTE_IP_VALVE_ENABLED` + `PROXY_IP_HEADER=CF-Connecting-IP` makes the lockout and logs use the visitor's real IP (the accel server forwards that
  header on the login call). Without it every visitor looks like the proxy, so one attacker's failures lock everybody out.
  Only trust that header because the ports are loopback-only.
- Input from the browser is whitelisted, clamped and size-limited by the server before it reaches the OS. A session ends when the page closes.
- Consider Cloudflare Access (Zero Trust) in front of the hostname as a second login. Its free plan may require a payment method.

## Gotchas

- **Subdomain redirects to your main site:** a zone-wide redirect rule, bulk redirect, page rule or a Worker route can intercept the
  new hostname before it reaches the tunnel. Exclude the hostname (or add a more specific route with no Worker).
- **Default admin login:** change it before publishing, not after.
- **Web UI refuses the password change** when TOTP is enabled: use `set-admin-password.sh`.
- **Everything runs only while you are logged in** (user launch agents; Docker/OrbStack also needs a login, and the permissions prompts need a
  desktop session). The Mac must stay awake.

## Files

| File | Role |
| --- | --- |
| `accel/` | **The fast path**: Swift capture/encode/input helper (`host/`), Node WebRTC server (`server/`), iPad web client (`web/`), `MacRD.app` launcher (`launcher/`) |
| `accel/install.sh` | One-command setup: build, login agent, tunnel route, permission walkthrough |
| `cloudflared-config.example.yml` | Tunnel ingress template (publishes only the fast path and login) |
| `launchd/*.example` | Launch agent templates (the installer writes the real accel one) |
| `docker-compose.yml` | Backend: Guacamole + guacd + Postgres, hardened defaults, pinned project name |
| `.env.example` | Backend settings template (`POSTGRES_PASSWORD`, `GUACD_IMAGE`, `TOTP_ENABLED`) |
| `init-db.sh` | Generate the Guacamole DB schema |
| `set-admin-password.sh` | Replace the default admin password via the database |
| `build-guacd-arm64.sh`, `patches/` | Legacy VNC path: native arm64 `guacd` build and its quality patch |
| `tune-vnc-connection.sql` | Legacy VNC path: colour depth and cursor tuning |
| `auto-resolution.sh`, `restore-resolution.sh` | Legacy VNC path: switch display size during VNC sessions, and restore it |

## License

MIT
