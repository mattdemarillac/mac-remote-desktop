# mac-remote-desktop

Reach your Mac's screen from a browser (an iPad, say) using open-source parts you run yourself:

- [Apache Guacamole](https://guacamole.apache.org/): clientless remote desktop gateway (web app + `guacd`)
- macOS built-in **Screen Sharing** (VNC) as the target. This is the one non-open-source piece; macOS has no open-source VNC server.
- [cloudflared](https://github.com/cloudflare/cloudflared) tunnel to publish it over HTTPS with no port forwarding (optional: any reverse proxy works)
- [displayplacer](https://github.com/jakehilborn/displayplacer) to enlarge the screen only while a remote session is active

```
browser -> HTTPS (tunnel) -> Guacamole (127.0.0.1:8080) -> guacd -> macOS Screen Sharing (:5900)
```

## Where it actually runs

The live instance runs **from this checkout**. `docker compose up -d` here is the live stack, `.env` (git-ignored) holds its settings, and the
launch agents (`local.macrd-accel`, `local.auto-resolution`) point at scripts in this folder. The tunnel config stays in `~/.cloudflared/config.yml`.
Edit, commit, and re-apply here; there is no second copy to keep in sync.

- `docker-compose.yml` pins `name: guacamole`, so the database volume `guacamole_pgdata` is the same wherever the checkout lives. Without that pin
  Compose names the project after the folder and a moved checkout silently starts an empty database.
- Per-machine settings go in `.env`: `POSTGRES_PASSWORD`, `GUACD_IMAGE` (the native arm64 build), `TOTP_ENABLED`. Never commit it.
- Back up the database before risky changes: `docker compose exec -T postgres pg_dump -U guacamole guacamole_db > backup.sql`.

## Setup

Requirements: Docker or OrbStack, Homebrew, a domain on Cloudflare (for the tunnel).

1. **Screen Sharing:** System Settings -> General -> Sharing -> Screen Sharing on, allow only your user.
2. **Config:** `cp .env.example .env`, then set `POSTGRES_PASSWORD` (`openssl rand -hex 24`).
3. **Database schema:** `./init-db.sh`
4. **Optional, Apple Silicon:** `./build-guacd-arm64.sh`, then put `GUACD_IMAGE=guacd-local:1.6.0-arm64` in `.env`.
   The official `guacd` image is Intel-only and runs emulated on ARM.
5. **Start:** `docker compose up -d`, then open <http://localhost:8080/guacamole>.
6. **Change the default login immediately** (`guacadmin` / `guacadmin`): `./set-admin-password.sh`.
   Enrol your authenticator when prompted (TOTP is enabled).
7. **Add the connection:** Settings -> Connections -> New: protocol VNC, hostname `host.docker.internal`,
   port `5900`, your macOS username and password. Then run `tune-vnc-connection.sql` (see the file header).

### Publish with a Cloudflare Tunnel

```sh
brew install cloudflared
cloudflared tunnel login                      # browser approval, pick your zone
cloudflared tunnel create mac-remote
cloudflared tunnel route dns mac-remote remote.example.com
cp cloudflared-config.example.yml ~/.cloudflared/config.yml   # fill in the placeholders
```

Run it at login with a launch agent (`launchd/cloudflared.plist.example`). Note that
`cloudflared service install` on macOS writes a plist **without** the `tunnel run <name>` arguments,
so the service crash-loops until you add them.

### Larger text only while connected

`auto-resolution.sh` polls for an established connection on the VNC port and switches the built-in display
between `LOCAL_RES` and `REMOTE_RES` (with a ~10 s grace period). Install via `launchd/auto-resolution.plist.example`.
Needs `brew install displayplacer`. A bare `nc 127.0.0.1 5900` is enough to simulate a session when testing.

## Fast path: WebRTC (`accel/`)

Guacamole draws the screen as image tiles and ships them over one TCP WebSocket through the tunnel. On a high-latency or lossy
link that design is the bottleneck, and no setting fixes it. `accel/` is a second route to the same Mac, built for that case.
Guacamole stays: it is the login (with TOTP) and the fallback.

```
iPad Safari <== WebRTC, UDP, direct (P2P) or TURN ==> accel server <== pipes ==> macrd-host (Swift)
     \__ login + signaling over the existing tunnel at /fast/ __/        ScreenCaptureKit -> VideoToolbox H.264
```

What it adds over Guacamole's VNC path:

- **Hardware H.264 from the Mac's GPU** instead of VNC tiles re-encoded as PNG/JPEG: far fewer bytes for the same picture. Frames are only
  produced when the screen changes, so an idle desktop uses about no bandwidth.
- **Peer-to-peer media over UDP** (ICE with STUN hole punching, IPv6 direct when available). No TCP head-of-line blocking, and the video
  no longer crosses the tunnel. **TURN fallback** (Cloudflare Realtime TURN or your own) for networks that block direct UDP.
- **Adaptive bitrate and resolution** (`server/abr.mjs`): the iPad reports loss and freezes each second, the server watches RTT growth,
  and it cuts bitrate fast, probes up slowly, and steps resolution down immediately but up only after it has held. Lost packets are
  retransmitted (NACK) and the decoder is resynced with a keyframe when needed.
- **Input on its own channels:** pointer moves ride an unordered, no-retransmit channel so a lost move is never waited for; clicks and
  keys ride a reliable one. The cursor is drawn **locally on the iPad**, so it moves with zero network delay.
- **iPad input:** direct touch mode by default (tap where you touch, long-press = right click, two-finger drag = scroll)
  or trackpad mode (one finger moves, tap = click, two-finger tap = right click, tap-then-drag = drag), Apple Pencil, Magic Keyboard/trackpad, hardware and software keyboards (text is typed
  layout-independently), sticky ⌘ ⌃ ⌥ ⇧ buttons, and a stats HUD showing direct vs relay, RTT, fps, bitrate and loss.
- **Auth:** the page signs in against Guacamole's own `/api/tokens` (including the TOTP code if you have it enabled), and the server re-validates the token with
  Guacamole before it opens a session. Input messages are whitelisted and clamped (`server/input.mjs`) before they reach CGEvent.

### Setup (automatic)

Prerequisites on the Mac: Guacamole running locally (the steps above), Node 20+, Xcode command line tools (`xcode-select --install`), and for the
public route a Cloudflare tunnel (see "Publish with a Cloudflare Tunnel"). Then one command:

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
page shows a red banner (input blocked) or a black screen (capture blocked). Then open `https://remote.example.com/fast/` on the iPad, sign in
with your Guacamole login, and use Share -> Add to Home Screen for a full-screen app.

Why a launcher app: macOS ties those permissions to the app that owns the process tree. Under launchd that would be the bare `node` binary, whose
path changes on every Homebrew upgrade and which Terminal's grants do not cover. MacRD.app is a stable identity that spawns the server.

What the tunnel exposes: only `/fast/*` and the single login call (`/guacamole/api/tokens`). Guacamole stays on `127.0.0.1:8080` and
backs authentication only; its web UI is not reachable from the internet (use `http://localhost:8080/guacamole` on the Mac).

Other commands: `./accel/install.sh --uninstall` removes the login agent. `./accel/install.sh --no-load` writes everything without starting
it. `cd accel/server && npm test` runs the unit tests plus a real end-to-end session on loopback (never moves your mouse). Logs:
`~/Library/Logs/macrd-accel.log`.

For networks that block direct UDP, add a TURN fallback: create a Cloudflare Realtime TURN key and set `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`
(or `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`) in the environment when you run the installer (for example `CF_TURN_KEY_ID=... CF_TURN_API_TOKEN=... ./accel/install.sh`); it bakes them into the login agent and re-runs keep them. Without TURN it is
STUN only, which is direct-or-nothing: the page just reconnects.

Settings (same way, as environment variables when running the installer): `FPS` (60), `MAX_WIDTH` (1920), `START_BITRATE` (3 Mbps), `MAX_BITRATE` (8 Mbps), `DISPLAY_ID`, `CURSOR=video` to
draw the real macOS cursor in the video instead of locally, `ICE_PORT_BEGIN`/`ICE_PORT_END` to pin a UDP range you can forward.

Known limits: one viewer at a time (a new one replaces the old); no audio, clipboard sync back to the iPad, or file transfer yet; the
local cursor is always an arrow; Safari may claim some ⌘ shortcuts before the page sees them (use the on-screen ⌘ button).

## Security notes

- Guacamole binds to `127.0.0.1` only; the tunnel is the only way in. Never publish port 8080 directly.
- TOTP is mandatory for all users, and `BAN_*` locks out an IP after 5 failures for 30 minutes.
- `REMOTE_IP_VALVE_ENABLED` + `PROXY_IP_HEADER=CF-Connecting-IP` makes the lockout and logs use the visitor's real IP.
  Without it every visitor looks like the proxy, so one attacker's failures lock everybody out.
  Only trust that header because the port is loopback-only.
- Consider Cloudflare Access (Zero Trust) in front of the hostname as a second login. Its free plan may require a payment method.
- Anyone who gets past Guacamole gets your Mac. Use long unique passwords.

## Gotchas

- **Subdomain redirects to your main site:** a zone-wide redirect rule, bulk redirect, page rule or a Worker route can intercept the
  new hostname before it reaches the tunnel. Exclude the hostname (or add a more specific route with no Worker).
- **Default admin login:** change it before publishing, not after.
- **Web UI refuses the password change** when TOTP is enabled: use `set-admin-password.sh`.
- **A 403 on `/api/tokens` is ambiguous** with TOTP on: it is also what a correct login without a code returns.
- **Tunnel and containers only run while you are logged in** (user launch agents; Docker/OrbStack also needs a login).
  The Mac must stay awake.
- **Building guacd from source (ARM)** currently fails upstream without two workarounds, applied in `build-guacd-arm64.sh`:
  newest libwebsockets needs GnuTLS (pinned to v4.3.3), and the newest FreeRDP is a dev snapshot (`--enable-allow-freerdp-snapshots`).
- A Retina panel offers no 1x display modes, so the VNC framebuffer is always 2x the "looks like" size.

## Files

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Guacamole + guacd + Postgres, hardened defaults |
| `.env.example` | Database password placeholder |
| `init-db.sh` | Generate the Guacamole DB schema |
| `build-guacd-arm64.sh` | Native arm64 `guacd` build with upstream workarounds |
| `set-admin-password.sh` | Replace the default admin password via the database |
| `tune-vnc-connection.sql` | Colour depth and cursor tuning for the VNC connection |
| `auto-resolution.sh` | Switch display size only during remote sessions |
| `restore-resolution.sh` | Put the display back to its normal size by hand |
| `cloudflared-config.example.yml` | Tunnel ingress template |
| `accel/` | WebRTC fast path: Swift capture/encode/input helper, Node server, adaptive bitrate, iPad web client |
| `accel/install.sh` | One-command setup: build, login agent, tunnel route, permission walkthrough |
| `launchd/*.example` | Launch agent templates (the installer writes the real one) |

## License

MIT
