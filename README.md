# mac-remote-desktop

Control your Mac from a browser (for example an iPad), even on a slow network.

It streams your screen as video over WebRTC (`accel/`). [Apache Guacamole](https://guacamole.apache.org/) runs next to it
and only handles user accounts and login.

```
iPad  --video and input (WebRTC, UDP)-->  accel server  -->  macrd-host (captures screen, types and clicks)
iPad  --login (HTTPS tunnel)------------>  accel server  -->  Guacamole (local only)
```

## What you need

- A Mac with Docker (or OrbStack), Homebrew, Node 20+ and Xcode command line tools (`xcode-select --install`)
- A domain on Cloudflare (for the tunnel)
- Tested on macOS 27, Apple Silicon only

## Setup

**1. Start Guacamole (the login backend)**

```sh
cp .env.example .env        # set POSTGRES_PASSWORD (openssl rand -hex 24)
./init-db.sh
docker compose up -d        # runs on localhost:8080 only
./set-admin-password.sh     # replace the default guacadmin/guacadmin login
```

Create an account in the Guacamole admin page (`http://localhost:8080/guacamole`) for each person who may use the Mac.

**2. Create the tunnel**

```sh
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create mac-remote
cloudflared tunnel route dns mac-remote remote.example.com
cp cloudflared-config.example.yml ~/.cloudflared/config.yml     # fill in the placeholders
```

Start it at login with `launchd/cloudflared.plist.example`.

**3. Install the fast path**

```sh
./accel/install.sh --tunnel remote.example.com
```

This builds everything, starts the server at login, and adds the `/fast` route to your tunnel. Safe to run again.

**4. Give MacRD two permissions** (macOS does not allow scripts to do this)

The installer opens the settings for you. In each one, press **+**, add `~/Applications/MacRD.app`, and turn it on:

1. **Screen Recording**
2. **Device Control and Data Access** (called Accessibility before macOS 27)

Run `./accel/install.sh` again. It prints "All set" when both are on.

**5. Connect**

On the iPad open `https://remote.example.com/fast/` and sign in with a Guacamole account.
Use Share > Add to Home Screen for full screen.

## Options

Set these before running the installer, for example `FPS=30 ./accel/install.sh`. It saves them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAX_WIDTH` | 1920 | Largest video width |
| `FPS` | 60 | Frames per second |
| `START_BITRATE`, `MAX_BITRATE` | 3 and 8 Mbps | Video bitrate range (it adapts to the network) |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | none | Cloudflare TURN. Needed only if a network blocks direct UDP |
| `TOTP_ENABLED` | true | Two-factor login. Set in `.env`, then `docker compose up -d guacamole` |

## Problems

| You see | Fix |
| --- | --- |
| Black screen | Allow MacRD in **Screen Recording** (step 4) |
| Picture works, clicks and keys do nothing | Allow MacRD in **Device Control and Data Access** (step 4) |
| Never connects, or the stats say "relay" | Direct UDP is blocked. Set up TURN (see Options) |
| `/fast/` shows 502 | Run `./accel/install.sh`, then read `~/Library/Logs/macrd-accel.log` |
| Sign-in fails | Test the same login at `localhost:8080/guacamole` |

## Security

- Anyone who gets past Guacamole gets your Mac. Use long unique passwords and MFA.
- Every Guacamole account can control the Mac. Only create accounts you trust with it.
- The tunnel shows only `/fast/*` and the login call. Guacamole itself is not public. Never publish port 8080.
- With `TOTP_ENABLED=false`, a password is the only protection.

## Notes

- This folder is the live setup. Run `docker compose` here. The database volume is named `guacamole_pgdata` and the project name is pinned,
  so moving the folder will not lose data. Back up with `docker compose exec -T postgres pg_dump -U guacamole guacamole_db > backup.sql`.
- Everything runs only while you are logged in, and the Mac must stay awake.
- One viewer at a time. No audio or clipboard sync yet.
- Remove the login agent with `./accel/install.sh --uninstall`. Run the tests with `cd accel/server && npm test`.
- `auto-resolution.sh`, `build-guacd-arm64.sh`, `tune-vnc-connection.sql` and `patches/` belong to the old VNC route.
  The fast path does not need them.

## License

MIT
