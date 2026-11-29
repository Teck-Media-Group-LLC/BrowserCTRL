#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/mac-app"
APP_NAME="BrowserCTRL"
APP_VERSION="2.41.0"
BUILD_DIR="$APP_DIR/.build/release"
BUNDLE_PATH="$APP_DIR/$APP_NAME.app"
RUNTIME_PATH="$BUNDLE_PATH/Contents/Resources/browserctrl"

mkdir -p "$APP_DIR"
cd "$APP_DIR"

# Remove stale bundles from prior names so we don't ship two side by side.
rm -rf "$APP_DIR/GemmaDOMBridge.app" "$APP_DIR/BrowserCTRL.app"

# Build optimized binary.
swift build -c release

if [[ ! -x "$BUILD_DIR/$APP_NAME" ]]; then
  echo "Build output missing: $BUILD_DIR/$APP_NAME" >&2
  exit 1
fi

rm -rf "$BUNDLE_PATH"
mkdir -p "$BUNDLE_PATH/Contents/MacOS" "$BUNDLE_PATH/Contents/Resources"
cp "$BUILD_DIR/$APP_NAME" "$BUNDLE_PATH/Contents/MacOS/$APP_NAME"
cp "$APP_DIR/Resources/BrowserCTRL.icns" "$BUNDLE_PATH/Contents/Resources/BrowserCTRL.icns"

# Bundle the complete local runtime so BrowserCTRL.app can be moved to
# /Applications without depending on the source checkout remaining in place.
mkdir -p "$RUNTIME_PATH"
ditto "$ROOT_DIR/broker" "$RUNTIME_PATH/broker"
ditto "$ROOT_DIR/mcp-server" "$RUNTIME_PATH/mcp-server"
ditto "$ROOT_DIR/extension" "$RUNTIME_PATH/extension"
ditto "$ROOT_DIR/tools" "$RUNTIME_PATH/tools"
cp "$ROOT_DIR/start.sh" "$RUNTIME_PATH/start.sh"

cat > "$BUNDLE_PATH/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDisplayName</key>
    <string>BrowserCTRL</string>
    <key>CFBundleIdentifier</key>
    <string>us.teckmedia.browserctrl-menubar</string>
    <key>CFBundleName</key>
    <string>BrowserCTRL</string>
    <key>CFBundleExecutable</key>
    <string>BrowserCTRL</string>
    <key>CFBundleIconFile</key>
    <string>BrowserCTRL.icns</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSPrincipalClass</key>
    <string>NSApplication</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleVersion</key>
    <string>2.56.1</string>
    <key>CFBundleShortVersionString</key>
    <string>2.56.1</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
</dict>
</plist>
EOF

plutil -lint "$BUNDLE_PATH/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - "$BUNDLE_PATH"

echo "Created app bundle: $BUNDLE_PATH"
echo "Version: $APP_VERSION (portable runtime embedded, ad-hoc signed)"
echo "Tip: run 'open \"$BUNDLE_PATH\"' to launch"
