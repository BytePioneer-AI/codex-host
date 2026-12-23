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
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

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
node "$SCRIPT_DIR/assets.mjs" --output "$ASSETS_DIR"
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
ENTITLEMENTS_NODE="$SCRIPT_DIR/entitlements-node.plist"
ENTITLEMENTS_APP="$SCRIPT_DIR/entitlements-app.plist"

codesign_library() {
  local target="$1"
  if [[ "$SIGN_IDENTITY" == "-" ]]; then
    /usr/bin/codesign --force --sign - "$target"
  else
    /usr/bin/codesign --force --timestamp --sign "$SIGN_IDENTITY" "$target"
  fi
}

codesign_executable() {
  local target="$1"
  local entitlements="${2:-}"
  if [[ "$SIGN_IDENTITY" == "-" ]]; then
    /usr/bin/codesign --force --sign - "$target"
  elif [[ -n "$entitlements" ]]; then
    /usr/bin/codesign --force --options runtime --timestamp --entitlements "$entitlements" --sign "$SIGN_IDENTITY" "$target"
  else
    /usr/bin/codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$target"
  fi
}

WEB_MODULES_DIR="$RESOURCES/app/web-modules"
found_pty_node=0
found_spawn_helper=0
found_koffi_node=0
while IFS= read -r -d '' native_lib; do
  case "$(basename "$native_lib")" in
    pty.node) found_pty_node=1 ;;
    koffi.node) found_koffi_node=1 ;;
  esac
  codesign_library "$native_lib"
done < <(find "$WEB_MODULES_DIR" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' \) -print0)

while IFS= read -r -d '' helper_bin; do
  found_spawn_helper=1
  chmod 755 "$helper_bin"
  codesign_executable "$helper_bin"
done < <(find "$WEB_MODULES_DIR" -type f -name 'spawn-helper' -print0)

if [[ "$found_pty_node" -eq 0 ]]; then
  echo "error: missing native module pty.node under $WEB_MODULES_DIR" >&2
  exit 1
fi
if [[ "$found_spawn_helper" -eq 0 ]]; then
  echo "error: missing native helper spawn-helper under $WEB_MODULES_DIR" >&2
  exit 1
fi
if [[ "$found_koffi_node" -eq 0 ]]; then
  echo "error: missing native module koffi.node under $WEB_MODULES_DIR" >&2
  exit 1
fi

codesign_executable "$RESOURCES/runtime/node" "$ENTITLEMENTS_NODE"
codesign_executable "$RESOURCES/libexec/codexhost-shim"
codesign_executable "$RESOURCES/libexec/codexhost-updater"
if [[ -d "$CONTENTS/Helpers/CodexHost.app" ]]; then
  codesign_executable "$CONTENTS/Helpers/CodexHost.app/Contents/MacOS/CodexHost" "$ENTITLEMENTS_APP"
  codesign_executable "$CONTENTS/Helpers/CodexHost.app" "$ENTITLEMENTS_APP"
elif [[ -f "$RESOURCES/libexec/codexhost-shell" ]]; then
  codesign_executable "$RESOURCES/libexec/codexhost-shell" "$ENTITLEMENTS_APP"
fi
codesign_executable "$CONTENTS/MacOS/codexhost" "$ENTITLEMENTS_APP"
codesign_executable "$APP_PATH" "$ENTITLEMENTS_APP"
/usr/bin/codesign --verify --deep --strict --verbose=2 "$APP_PATH"
if [[ "$SIGN_IDENTITY" != "-" ]]; then
  NODE_ENTITLEMENTS="$(/usr/bin/codesign -d --entitlements - --xml "$RESOURCES/runtime/node")"
  if grep -Fq "com.apple.security.get-task-allow" <<< "$NODE_ENTITLEMENTS"; then
    echo "error: runtime/node must not retain com.apple.security.get-task-allow" >&2
    exit 1
  fi
  if ! grep -Fq "com.apple.security.cs.allow-jit" <<< "$NODE_ENTITLEMENTS"; then
    echo "error: runtime/node is missing required Hardened Runtime entitlements" >&2
    exit 1
  fi
fi
"$RESOURCES/runtime/node" -e 'if (process.version !== "v24.22.1") process.exit(1)'

mkdir -p "$DMG_STAGE"
/usr/bin/ditto "$APP_PATH" "$DMG_STAGE/codexhost.app"
/usr/bin/codesign --verify --deep --strict "$DMG_STAGE/codexhost.app"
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
if [[ "$SIGN_IDENTITY" != "-" ]]; then
  /usr/bin/codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_PATH"
  /usr/bin/codesign --verify --verbose=2 "$DMG_PATH"
fi

test -s "$DMG_PATH" || {
  echo "error: macOS DMG is missing or empty: $DMG_PATH" >&2
  exit 1
}
