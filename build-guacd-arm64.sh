#!/bin/sh
# Build a native arm64 guacd. The official guacamole/guacd image is Intel-only, so on an
# Apple Silicon Mac it runs under emulation (slow screen encoding).
# Tested with Guacamole 1.6.0. Needs Docker (or OrbStack) and git.
#
# Also applies patches/*.patch (lossy image quality no longer collapses to 30 on high-latency links).
#
# Two upstream build problems are worked around here:
#  1. The newest libwebsockets needs GnuTLS, which the image lacks -> pin v4.3.3.
#  2. The newest FreeRDP is a development snapshot that configure refuses -> allow snapshots.
#     (Only VNC is used here, so RDP support is irrelevant.)
set -eu
VERSION=${GUAC_VERSION:-1.6.0}
SRC=${SRC_DIR:-./build-src}
mkdir -p "$SRC" && cd "$SRC"
[ -d guacamole-server ] || git clone --depth 1 --branch "$VERSION" https://github.com/apache/guacamole-server.git
cd guacamole-server
# Local patches (see patches/). Applied once; skipped if already present.
for p in "$OLDPWD/../patches/"*.patch; do
  [ -f "$p" ] || continue
  git apply --check "$p" 2>/dev/null && git apply "$p" && echo "Applied $(basename "$p")"
done
docker build --platform linux/arm64 \
  --build-arg WITH_LIBWEBSOCKETS='v4\.3\.3' \
  --build-arg GUACAMOLE_SERVER_ARM_OPTS='--enable-allow-freerdp-snapshots' \
  -t "guacd-local:${VERSION}-arm64" .
echo "Built guacd-local:${VERSION}-arm64"
echo "Use it with:  GUACD_IMAGE=guacd-local:${VERSION}-arm64 docker compose up -d"
