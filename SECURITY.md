# Security

This project can control a Mac from the internet, so security reports are taken seriously.

## Reporting a vulnerability

Please report it privately through GitHub: **Security > Report a vulnerability** on this repository.
Do not open a public issue for anything that could be exploited. Include what you found, how to reproduce it, and the version
(commit hash). You should get a first reply within a few days.

## What is in scope

- The sign-in flow (passwords, authenticator codes, passkeys, sessions, rate limits) in `accel/server/auth.mjs` and `accel/web/`.
- The WebSocket and WebRTC signaling in `accel/server/server.mjs`, including origin and session checks.
- Input handling (`accel/server/input.mjs`) and the native helper (`accel/host/`, `accel/launcher/`).

## Supported versions

Only the latest commit on `main` is supported.

## Checks that run on every change

- gitleaks scans the whole history for secrets (CI, and a local commit hook in `.githooks/`).
- `npm audit` for production dependencies, CodeQL, and dependency review on pull requests.
- Dependabot opens weekly pull requests for npm packages and GitHub Actions (pinned to commit hashes).
