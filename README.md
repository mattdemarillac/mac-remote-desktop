# mac-remote-desktop

Reach your Mac's screen from a browser (an iPad, say) using open-source parts you run yourself:

- [Apache Guacamole](https://guacamole.apache.org/): clientless remote desktop gateway (web app + `guacd`)
- macOS built-in **Screen Sharing** (VNC) as the target. This is the one non-open-source piece; macOS has no open-source VNC server.
- [cloudflared](https://github.com/cloudflare/cloudflared) tunnel to publish it over HTTPS with no port forwarding (optional: any reverse proxy works)
- [displayplacer](https://github.com/jakehilborn/displayplacer) to enlarge the screen only while a remote session is active

```
browser -> HTTPS (tunnel) -> Guacamole (127.0.0.1:8080) -> guacd -> macOS Screen Sharing (:5900)
```

## Status

Working end to end. **Input lag is the open problem**: Apple's VNC server through a browser canvas can feel slow,
especially on older iPads, because a Retina Mac streams millions of pixels per frame. See [Performance](#performance).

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

## Performance

Measured on an Apple Silicon Mac: network to the tunnel edge ~13 ms, `guacd` ~16% CPU, `screensharingd` ~10% CPU,
so neither the network nor the Mac was the bottleneck. Native `guacd` helped but did not fix lag. Remaining suspects and ideas:

- Smaller framebuffer: lower the "looks like" resolution while connected (`REMOTE_RES`), or add a 1x virtual display
  (e.g. BetterDisplay, not open source) and make it the main display while away.
- Colour depth 16 and local cursor (`tune-vnc-connection.sql`).
- A codec-based tool (for example [RustDesk](https://github.com/rustdesk/rustdesk), self-hostable) typically feels smoother than VNC in a browser.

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
| `launchd/*.example` | Launch agent templates |

## License

MIT
