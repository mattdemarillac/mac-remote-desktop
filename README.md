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

The live instance is **not** this checkout. It runs from `~/guacamole` (its own `.env`, `docker-compose.yml`, `init/`, and a copy of `auto-resolution.sh`),
and the tunnel runs from `~/.cloudflared/config.yml`. This repo is the shareable template, so a change made here does nothing until it is copied across.
Compose commands for the live stack must be run in `~/guacamole`; here they fail because there is no `.env`.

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
- **Auth:** the page signs in against Guacamole's own `/api/tokens` (including the TOTP code), and the server re-validates the token with
  Guacamole before it opens a session. Input messages are whitelisted and clamped (`server/input.mjs`) before they reach CGEvent.

Setup (on the Mac):

```sh
./accel/build-host.sh                 # compile the Swift helper
cd accel/server && npm install
npm test                              # unit tests + a real end-to-end session on loopback (never moves your mouse)
node server.mjs                       # run by hand, or at login via MacRD.app (below)
```

To run at login: `./accel/build-launcher.sh` builds `~/Applications/MacRD.app`, a tiny app that starts the server so macOS privacy grants
attach to a stable app instead of `node` (whose path changes on every Homebrew upgrade). Copy `launchd/macrd-accel.plist.example` to
`~/Library/LaunchAgents/local.macrd-accel.plist`, fix the paths, and `launchctl bootstrap gui/$(id -u)` it. Then allow **MacRD** in both lists
below. A shell-launched server uses Terminal's grants instead, which do not apply to launchd jobs.

1. Grant **Screen Recording** and **Accessibility** (called *Device Control and Data Access* on macOS 27) to the process that launches the server (Terminal for a manual run, MacRD.app under launchd).
2. Use the ingress from `cloudflared-config.example.yml` for the live tunnel and restart `cloudflared`. It publishes only `/fast/*` and the login call; the Guacamole web app is no longer reachable from the internet (open it locally at `localhost:8080/guacamole`).
3. On the iPad open `https://remote.example.com/fast/`, then Share -> Add to Home Screen for a full-screen app.
4. For restrictive networks create a Cloudflare Realtime TURN key and set `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (or `TURN_URLS`,
   `TURN_USERNAME`, `TURN_CREDENTIAL`). Without TURN it is STUN only, which is direct-or-nothing: the page just reconnects, and Guacamole still works.

Settings (environment): `FPS` (60), `MAX_WIDTH` (1920), `START_BITRATE` (3 Mbps), `MAX_BITRATE` (8 Mbps), `DISPLAY_ID`, `CURSOR=video` to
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
| `cloudflared-config.example.yml` | Tunnel ingress template |
| `accel/` | WebRTC fast path: Swift capture/encode/input helper, Node server, adaptive bitrate, iPad web client |
| `launchd/*.example` | Launch agent templates |

## License

MIT
