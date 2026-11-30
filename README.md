# mac-remote-desktop

Control your Mac from a browser (for example an iPad), even on a slow network.

Your screen is streamed as video over WebRTC. Sign-in uses [Better Auth](https://www.better-auth.com/):
password, authenticator app (TOTP) and passkeys. There is no database server to run.

```
iPad  --video and input (WebRTC, UDP)-->  accel server  -->  macrd-host (captures screen, types and clicks)
iPad  --page and sign-in (HTTPS tunnel)->  accel server       accounts live in a local SQLite file
```

## What you need

- A Mac with Homebrew, Node 24+ and Xcode command line tools (`xcode-select --install`)
- A domain on Cloudflare (for the tunnel)
- Tested on macOS 27, Apple Silicon only

## Setup

**1. Create the tunnel**

```sh
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create mac-remote
cloudflared tunnel route dns mac-remote remote.example.com
cp cloudflared-config.example.yml ~/.cloudflared/config.yml     # fill in the placeholders
```

Start it at login with `launchd/cloudflared.plist.example`.

**2. Install**

```sh
./accel/install.sh --tunnel remote.example.com
```

This builds everything, starts the server at login, and adds the `/fast` route to your tunnel. Safe to run again.
Use the same address every time: passkeys are tied to it.

**3. Give MacRD two permissions** (macOS does not allow scripts to do this)

The installer opens the settings for you. In each one, press **+**, add `~/Applications/MacRD.app`, and turn it on:

1. **Screen Recording**
2. **Device Control and Data Access** (called Accessibility before macOS 27)

Run `./accel/install.sh` again. It prints "All set" when both are on.

**4. Create your account**

The installer prints the exact command. It asks for a password (12+ characters):

```sh
PUBLIC_URL=https://remote.example.com node accel/server/users.mjs add <username>
```

Nobody can sign up from the web page. Only this command creates accounts.

**5. Connect and secure it**

On the iPad open `https://remote.example.com/fast/` and sign in. Use Share > Add to Home Screen for full screen.
Then tap **Security** (top bar) and add:

- a **passkey** (Face ID or Touch ID, then you can sign in without a password), and
- an **authenticator app** (asks for a code after your password; save the backup codes).

## Managing accounts

```sh
PUBLIC_URL=https://remote.example.com node accel/server/users.mjs <command> <username>
```

| Command | What it does |
| --- | --- |
| `add` | Create an account |
| `passwd` | Change the password and sign the user out everywhere |
| `reset-2fa` | Turn off the authenticator app (lost phone and backup codes) |
| `remove` | Delete the account |
| `list` | Show accounts and whether the authenticator app is on |

## Options

Set these before running the installer, for example `FPS=30 ./accel/install.sh`. It saves them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAX_WIDTH` | 1920 | Largest video width |
| `FPS` | 60 | Frames per second |
| `START_BITRATE`, `MAX_BITRATE` | 3 and 8 Mbps | Video bitrate range (it adapts to the network) |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | none | Cloudflare TURN. Needed only if a network blocks direct UDP |

## Problems

| You see | Fix |
| --- | --- |
| Black screen | Allow MacRD in **Screen Recording** (step 3) |
| Picture works, clicks and keys do nothing | Allow MacRD in **Device Control and Data Access** (step 3) |
| Never connects, or the stats say "relay" | Direct UDP is blocked. Set up TURN (see Options) |
| `/fast/` shows 502 | Run `./accel/install.sh`, then read `~/Library/Logs/macrd-accel.log` |
| "Too many attempts" | Wait 5 minutes. Sign-in is limited to 5 tries per 5 minutes |
| Forgot the password | `users.mjs passwd <username>` |
| Passkey stopped working | The address changed. Sign in with your password and add a new passkey |

## Security

- Anyone who gets past sign-in gets your Mac. Use a long unique password, an authenticator app and a passkey.
- Every account controls the Mac. Only create accounts you trust with it.
- The tunnel shows only `/fast/*`. Sessions are 7 days. Sign-ups are closed. Wrong passwords are rate limited.
- Accounts and the signing secret are in `accel/data/` (private, not in git). Back it up with the folder.

## Notes

- Everything runs only while you are logged in, and the Mac must stay awake.
- One viewer at a time. No audio or clipboard sync yet.
- Remove the login agent with `./accel/install.sh --uninstall`. Run the tests with `cd accel/server && npm test`.
- `docker-compose.yml`, `init-db.sh`, `set-admin-password.sh`, `auto-resolution.sh`, `build-guacd-arm64.sh`, `tune-vnc-connection.sql`
  and `patches/` belong to the old Guacamole setup. The fast path does not use them.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Free to use, change and share for personal and other noncommercial purposes
(hobby use, research, education, charities). Commercial use needs separate permission.
Versions published earlier under the MIT license stay MIT for those who already have them.
Dependencies keep their own licenses.
