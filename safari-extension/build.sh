#!/usr/bin/env bash
set -euo pipefail

# Generate a Safari-specific extension payload, convert it into a Safari Web
# Extension Xcode project,
# build it, and copy the resulting .app into safari-extension/build/.
#
# The Xcode project is a GENERATED artifact (xcrun safari-web-extension-
# converter) and is NOT tracked in git — it is regenerated on demand here.
# Treat safari-extension/xcode/ as build output, like build/.
#
# Requirements:
#   - Xcode installed (xcrun + xcodebuild must work)
#   - macOS 13+ recommended (Safari 16.4+ supports MV3 service workers)
#
# Usage:
#   ./safari-extension/build.sh [--rebuild]
#
#   --rebuild   regenerate the Xcode project from scratch. Implied when the
#               existing project was generated under a different app name or
#               when extension/ has gained or lost files.

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE_EXT_DIR="$ROOT_DIR/extension"
EXT_DIR="$ROOT_DIR/dist/safari"
SAFARI_DIR="$ROOT_DIR/safari-extension"
PROJECT_DIR="$SAFARI_DIR/xcode"
BUILD_DIR="$SAFARI_DIR/build"

APP_NAME="BrowserCTRL"
BUNDLE_ID="us.teckmedia.browserctrl"
NODE_BIN="${GEMMA_DOM_BRIDGE_NODE:-${BROWSERCTRL_NODE_PATH:-node}}"

if [[ ! -d "$SOURCE_EXT_DIR" ]]; then
  echo "Cannot find extension/ at $SOURCE_EXT_DIR" >&2
  exit 1
fi

# Generate a Safari-clean manifest (no Chromium-only debugger/service-worker
# keys) and the MAIN-world capture loader before conversion.
"$NODE_BIN" "$ROOT_DIR/tools/build-extension-targets.mjs"
EXT_VERSION="$("$NODE_BIN" -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version)' "$EXT_DIR/manifest.json")"
BUILD_VERSION="$("$NODE_BIN" -e 'const [a=0,b=0,c=0]=process.argv[1].split(".").map(Number); console.log(a*1000000+b*1000+c)' "$EXT_VERSION")"

if ! command -v xcrun >/dev/null 2>&1; then
  echo "xcrun not found. Install Xcode + Command Line Tools first." >&2
  exit 1
fi

REBUILD=0
for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=1 ;;
    -h|--help)
      sed -n '4,20p' "$0"
      exit 0
      ;;
  esac
done

# Where the converter puts the copied web-extension payload.
RESOURCES_DIR="$PROJECT_DIR/$APP_NAME/Shared (Extension)/Resources"

# --- Decide whether the existing project is still usable ---------------------
#
# Two things force a regenerate beyond an explicit --rebuild:
#
#   1. A project generated under a DIFFERENT app name. This project was called
#      WebCTRL before the rename, so an older checkout has a stale
#      xcode/WebCTRL/ tree whose scheme no longer matches $APP_NAME.
#   2. extension/ gaining or losing files. The converter writes the file list
#      into project.pbxproj at generation time, so a newly added content
#      script would be copied into Resources/ but never built into the .appex.
#
# Content-only edits to existing files do NOT need a regenerate — the resource
# re-sync below handles those.
if [[ "$REBUILD" == "0" && -d "$PROJECT_DIR" && ! -d "$PROJECT_DIR/$APP_NAME" ]]; then
  echo "Existing Xcode project was generated under a different app name; regenerating for $APP_NAME."
  REBUILD=1
fi

if [[ "$REBUILD" == "0" && -d "$RESOURCES_DIR" ]]; then
  ext_files="$(cd "$EXT_DIR" && /usr/bin/find . -type f | LC_ALL=C sort)"
  res_files="$(cd "$RESOURCES_DIR" && /usr/bin/find . -type f | LC_ALL=C sort)"
  if [[ "$ext_files" != "$res_files" ]]; then
    echo "extension/ file list changed since the project was generated; regenerating."
    REBUILD=1
  fi
fi

if [[ "$REBUILD" == "1" ]]; then
  echo "Removing existing Xcode project..."
  rm -rf "$PROJECT_DIR"
fi

if [[ ! -d "$PROJECT_DIR" ]]; then
  echo "Generating Safari Web Extension Xcode project..."
  mkdir -p "$PROJECT_DIR"
  xcrun safari-web-extension-converter "$EXT_DIR" \
    --project-location "$PROJECT_DIR" \
    --app-name "$APP_NAME" \
    --bundle-identifier "$BUNDLE_ID" \
    --swift \
    --no-open \
    --no-prompt \
    --copy-resources
else
  # Re-sync extension/ into the project on EVERY build.
  #
  # --copy-resources snapshots extension/ at generation time, so without this
  # the project silently keeps serving whatever the extension looked like on
  # the day it was generated. That is exactly how the previously-committed
  # project drifted ~2200 lines behind extension/background.js. The file-list
  # check above already forced a full regenerate if anything was added or
  # removed, so a content-level sync is enough here.
  echo "Reusing existing Xcode project; re-syncing extension/ into it..."
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$EXT_DIR/" "$RESOURCES_DIR/"
  else
    rm -rf "$RESOURCES_DIR"
    mkdir -p "$RESOURCES_DIR"
    /bin/cp -R "$EXT_DIR/." "$RESOURCES_DIR/"
  fi
fi

XCODEPROJ="$(/usr/bin/find "$PROJECT_DIR" -maxdepth 3 -name "*.xcodeproj" -print -quit || true)"
if [[ -z "$XCODEPROJ" ]]; then
  echo "Could not find a generated .xcodeproj under $PROJECT_DIR" >&2
  exit 1
fi

SCHEME="$APP_NAME (macOS)"
echo "Building $XCODEPROJ (scheme: $SCHEME) ..."
mkdir -p "$BUILD_DIR"
xcodebuild \
  -project "$XCODEPROJ" \
  -scheme "$SCHEME" \
  -configuration Debug \
  -derivedDataPath "$BUILD_DIR/derived" \
  -destination "platform=macOS" \
  MARKETING_VERSION="$EXT_VERSION" \
  CURRENT_PROJECT_VERSION="$BUILD_VERSION" \
  build | tail -n 80

PRODUCT_APP="$(/usr/bin/find "$BUILD_DIR/derived/Build/Products" -maxdepth 3 -name "$APP_NAME.app" -print -quit || true)"
if [[ -z "$PRODUCT_APP" || ! -d "$PRODUCT_APP" ]]; then
  echo "Build succeeded but $APP_NAME.app not found under $BUILD_DIR/derived/Build/Products" >&2
  exit 1
fi

OUT_APP="$BUILD_DIR/$APP_NAME.app"
rm -rf "$OUT_APP"
/bin/cp -R "$PRODUCT_APP" "$OUT_APP"

# The converter defaults every native target to version 1.0. Keep the host,
# embedded extension, and WebExtension manifest synchronized with BrowserCTRL
# so Safari's Extensions UI and crash logs identify the actual release.
OUT_APPEX="$(/usr/bin/find "$OUT_APP/Contents/PlugIns" -maxdepth 1 -name "*.appex" -print -quit || true)"
OUT_RESOURCES="$OUT_APPEX/Contents/Resources"
HOST_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$OUT_APP/Contents/Info.plist")"
APPEX_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$OUT_APPEX/Contents/Info.plist")"
BUNDLED_VERSION="$("$NODE_BIN" -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version)' "$OUT_RESOURCES/manifest.json")"
if [[ "$HOST_VERSION" != "$EXT_VERSION" || "$APPEX_VERSION" != "$EXT_VERSION" || "$BUNDLED_VERSION" != "$EXT_VERSION" ]]; then
  echo "Safari version mismatch: source=$EXT_VERSION host=$HOST_VERSION appex=$APPEX_VERSION manifest=$BUNDLED_VERSION" >&2
  exit 1
fi
for resource in manifest.json background.js content.js capture-loader.js; do
  if ! cmp -s "$EXT_DIR/$resource" "$OUT_RESOURCES/$resource"; then
    echo "Safari payload mismatch: built $resource differs from dist/safari/$resource" >&2
    exit 1
  fi
done
/usr/bin/codesign --verify --deep --strict "$OUT_APP"

echo
echo "Built Safari extension host app:"
echo "  $OUT_APP"
echo "  version $EXT_VERSION (build $BUILD_VERSION), payload and code signature verified"
echo
echo "Next steps:"
echo "  1) open \"$OUT_APP\"   # launch the host app once to register it"
echo "  2) Safari → Settings → Advanced → enable 'Show features for web developers'"
echo "  3) Safari → Settings → Developer → enable 'Allow unsigned extensions'"
echo "  4) Safari → Settings → Extensions → tick '$APP_NAME'"
echo "  5) Grant the extension permission to 'Always allow on every website'"
