#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo "usage: scripts/release/macos/package.sh <payload-root> <app-path> <dmg-path> <bundle-version>" >&2
  exit 2
fi

PAYLOAD_ROOT="$1"
APP_PATH="$2"
DMG_PATH="$3"
BUNDLE_VERSION="$4"

case "$APP_PATH" in
  */codexhost.app) ;;
  *) echo "error: app output must end with /codexhost.app" >&2; exit 2 ;;
esac
case "$DMG_PATH" in
  *.dmg) ;;
  *) echo "error: DMG output must end with .dmg" >&2; exit 2 ;;
esac

for relative in \
  bin/codexhost \
  libexec/codexhost-shim \
  libexec/codexhost-updater \
  runtime/node \
  app/codexhost-distribution.json \
  app/console-server.mjs \
  app/console-web.js \
  app/desktop-controller.mjs \
  app/desktop-mcp-client.mjs \
  app/host-runtime.mjs \
  app/web-server.mjs \
  app/web/index.html \
  app/web/plugins.json \
  app/web-modules/server.mjs \
  app/web-modules/subprocess-runner.mjs \
  app/web-modules/office-engines.json \
  app/web-modules/node_modules/node-pty/package.json \
  app/web-modules/node_modules/koffi/package.json \
  app/renderer-extension.js \
  licenses/Node.js-LICENSE.txt \
  licenses/Anthropic-SDK-LICENSE.txt \
  licenses/Claude-Agent-SDK-LICENSE.md \
  licenses/MCP-SDK-LICENSE.txt \
  licenses/diff-LICENSE.txt \
  licenses/image-size-LICENSE.txt \
  licenses/zod-LICENSE.txt \
  THIRD_PARTY_NOTICES.txt; do
  test -f "$PAYLOAD_ROOT/$relative" || {
    echo "error: missing Payload file: $relative" >&2
    exit 1
  }
done

OUTPUT_DIRECTORY="$(dirname "$DMG_PATH")"
DMG_STAGE="$OUTPUT_DIRECTORY/.codexhost-dmg-stage-$$"
ASSETS_DIR="$OUTPUT_DIRECTORY/.codexhost-dmg-assets-$$"
cleanup() {
  rm -rf "$DMG_STAGE" "$ASSETS_DIR"
}
trap cleanup EXIT

CONTENTS="$APP_PATH/Contents"
RESOURCES="$CONTENTS/Resources"
rm -rf "$APP_PATH" "$DMG_STAGE"
rm -f "$DMG_PATH"
mkdir -p "$CONTENTS/MacOS" "$RESOURCES" "$OUTPUT_DIRECTORY"

cp "$PAYLOAD_ROOT/bin/codexhost" "$CONTENTS/MacOS/codexhost"
cp -R "$PAYLOAD_ROOT/libexec" "$RESOURCES/libexec"
cp -R "$PAYLOAD_ROOT/runtime" "$RESOURCES/runtime"
cp -R "$PAYLOAD_ROOT/app" "$RESOURCES/app"
cp -R "$PAYLOAD_ROOT/licenses" "$RESOURCES/licenses"
cp "$PAYLOAD_ROOT/THIRD_PARTY_NOTICES.txt" "$RESOURCES/THIRD_PARTY_NOTICES.txt"
chmod 755 \
  "$CONTENTS/MacOS/codexhost" \
  "$RESOURCES/libexec/codexhost-shim" \
  "$RESOURCES/libexec/codexhost-updater" \
  "$RESOURCES/runtime/node"

# Move the embedded desktop shell bundle into Contents/Helpers so strict
# macOS deep signing accepts the nested app bundle.
if [[ -d "$RESOURCES/libexec/CodexHost.app" ]]; then
  mkdir -p "$CONTENTS/Helpers"
  mv "$RESOURCES/libexec/CodexHost.app" "$CONTENTS/Helpers/CodexHost.app"
  chmod 755 "$CONTENTS/Helpers/CodexHost.app/Contents/MacOS/CodexHost"
  /usr/bin/plutil -lint "$CONTENTS/Helpers/CodexHost.app/Contents/Info.plist" >/dev/null
elif [[ -f "$PAYLOAD_ROOT/libexec/codexhost-shell" ]]; then
  chmod 755 "$RESOURCES/libexec/codexhost-shell"
fi

mkdir -p "$ASSETS_DIR"
node "$(cd "$(dirname "$0")" && pwd)/assets.mjs" --output "$ASSETS_DIR"
mkdir -p "$ASSETS_DIR/codexhost.iconset"
for size in 16 32 128 256 512; do
  /usr/bin/sips -z "$size" "$size" "$ASSETS_DIR/codexhost-icon.png" \
    --out "$ASSETS_DIR/codexhost.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  /usr/bin/sips -z "$double" "$double" "$ASSETS_DIR/codexhost-icon.png" \
    --out "$ASSETS_DIR/codexhost.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
/usr/bin/iconutil -c icns "$ASSETS_DIR/codexhost.iconset" -o "$ASSETS_DIR/codexhost.icns"
cp "$ASSETS_DIR/codexhost.icns" "$RESOURCES/codexhost.icns"
printf 'APPL????' > "$CONTENTS/PkgInfo"

cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>codexhost</string>
  <key>CFBundleAllowMixedLocalizations</key>
  <true/>
  <key>CFBundleLocalizations</key>
  <array>
    <string>ar</string>
    <string>ca</string>
    <string>cs</string>
    <string>da</string>
    <string>de</string>
    <string>el</string>
    <string>en</string>
    <string>en-AU</string>
    <string>en-GB</string>
    <string>es</string>
    <string>es-419</string>
    <string>fi</string>
    <string>fr</string>
    <string>fr-CA</string>
    <string>he</string>
    <string>hi</string>
    <string>hr</string>
    <string>hu</string>
    <string>id</string>
    <string>it</string>
    <string>ja</string>
    <string>ko</string>
    <string>ms</string>
    <string>nl</string>
    <string>no</string>
    <string>pl</string>
    <string>pt</string>
    <string>pt-PT</string>
    <string>ro</string>
    <string>ru</string>
    <string>sk</string>
    <string>sl</string>
    <string>sv</string>
    <string>th</string>
    <string>tr</string>
    <string>uk</string>
    <string>vi</string>
    <string>zh-Hans</string>
    <string>zh-Hant</string>
    <string>zh-HK</string>
  </array>
  <key>CFBundleExecutable</key>
  <string>codexhost</string>
  <key>CFBundleIconFile</key>
  <string>codexhost.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.codexhost.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>codexhost</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$BUNDLE_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$BUNDLE_VERSION</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>CodexHost uses the microphone for voice input.</string>
</dict>
</plist>
PLIST

/usr/bin/plutil -lint "$CONTENTS/Info.plist" >/dev/null
SIGN_IDENTITY="${CODEXHOST_MACOS_SIGN_IDENTITY:--}"

/usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$RESOURCES/runtime/node"
/usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$RESOURCES/libexec/codexhost-shim"
/usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$RESOURCES/libexec/codexhost-updater"
if [[ -d "$CONTENTS/Helpers/CodexHost.app" ]]; then
  /usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$CONTENTS/Helpers/CodexHost.app/Contents/MacOS/CodexHost"
  /usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$CONTENTS/Helpers/CodexHost.app"
elif [[ -f "$RESOURCES/libexec/codexhost-shell" ]]; then
  /usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$RESOURCES/libexec/codexhost-shell"
fi
/usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$CONTENTS/MacOS/codexhost"
/usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$APP_PATH"
/usr/bin/codesign --verify --deep --strict --verbose=2 "$APP_PATH"
"$RESOURCES/runtime/node" -e 'if (process.version !== "v24.22.1") process.exit(1)'

mkdir -p "$DMG_STAGE"
/usr/bin/ditto "$APP_PATH" "$DMG_STAGE/codexhost.app"
/usr/bin/codesign --verify --deep --strict "$DMG_STAGE/codexhost.app"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# create-dmg (https://github.com/create-dmg/create-dmg) builds the styled
# standard DMG: window size, icon positions, Applications drop link, volume
# icon and background are matched to the official example template.
create-dmg \
  --volname "codexhost" \
  --volicon "$RESOURCES/codexhost.icns" \
  --background "$SCRIPT_DIR/assets/installer-background.png" \
  --window-pos 200 120 \
  --window-size 800 400 \
  --icon-size 100 \
  --icon "codexhost.app" 200 190 \
  --hide-extension "codexhost.app" \
  --app-drop-link 600 185 \
  "$DMG_PATH" \
  "$DMG_STAGE" >/dev/null
/usr/bin/hdiutil verify "$DMG_PATH" >/dev/null

test -s "$DMG_PATH" || {
  echo "error: macOS DMG is missing or empty: $DMG_PATH" >&2
  exit 1
}
