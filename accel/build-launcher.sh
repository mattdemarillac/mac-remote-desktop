#!/bin/sh
# Build ~/Applications/MacRD.app, the app that owns the Screen Recording + Accessibility grants when the server runs at login.
set -eu
cd "$(dirname "$0")"
APP="${APP_DIR:-$HOME/Applications}/MacRD.app"
mkdir -p "$APP/Contents/MacOS"
swiftc -O -swift-version 5 launcher/macrd-launcher.swift -o "$APP/Contents/MacOS/macrd-launcher"
cat > "$APP/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.macrd.accel</string>
<key>CFBundleName</key><string>MacRD</string>
<key>CFBundleExecutable</key><string>macrd-launcher</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PL
codesign --force --sign - "$APP"
echo "Built $APP"
