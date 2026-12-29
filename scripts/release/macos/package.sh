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
  libexec/codexhost-chrome-host \
  libexec/codexhost-shim \
  libexec/codexhost-updater \
  runtime/node \
  app/chrome-extension/manifest.json \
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
mkdir -p "$RESOURCES/libexec"
for entry in "$PAYLOAD_ROOT/libexec"/*; do
  [[ -e "$entry" || -L "$entry" ]] || continue
  base="$(basename "$entry")"
  if [[ "$base" == "CodexHost.app" ]]; then
    # Use ditto so nested Electron .framework relative symlinks remain intact.
    mkdir -p "$CONTENTS/Helpers"
    /usr/bin/ditto "$entry" "$CONTENTS/Helpers/CodexHost.app"
    chmod 755 "$CONTENTS/Helpers/CodexHost.app/Contents/MacOS/CodexHost"
    /usr/bin/plutil -lint "$CONTENTS/Helpers/CodexHost.app/Contents/Info.plist" >/dev/null
  else
    /usr/bin/ditto "$entry" "$RESOURCES/libexec/$base"
  fi
done
cp -R "$PAYLOAD_ROOT/runtime" "$RESOURCES/runtime"
cp -R "$PAYLOAD_ROOT/app" "$RESOURCES/app"
cp -R "$PAYLOAD_ROOT/licenses" "$RESOURCES/licenses"
cp "$PAYLOAD_ROOT/THIRD_PARTY_NOTICES.txt" "$RESOURCES/THIRD_PARTY_NOTICES.txt"
chmod 755 \
  "$CONTENTS/MacOS/codexhost" \
  "$RESOURCES/libexec/codexhost-chrome-host" \
  "$RESOURCES/libexec/codexhost-shim" \
  "$RESOURCES/libexec/codexhost-updater" \
  "$RESOURCES/runtime/node"

if [[ -f "$RESOURCES/libexec/codexhost-shell" ]]; then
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
  <string>CodexHost</string>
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
  <string>CodexHost</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$BUNDLE_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$BUNDLE_VERSION</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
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
ENTITLEMENTS_ELECTRON="$SCRIPT_DIR/entitlements-electron.plist"
ENTITLEMENTS_ELECTRON_HELPER="$SCRIPT_DIR/entitlements-electron-helper.plist"
ENTITLEMENTS_LIVE_ACTIVITY="$SCRIPT_DIR/entitlements-live-activity.plist"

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
codesign_executable "$RESOURCES/libexec/codexhost-chrome-host"
if [[ -d "$CONTENTS/Helpers/CodexHost.app" ]]; then
  SHELL_APP="$CONTENTS/Helpers/CodexHost.app"
  # Bottom-up deep signing for the nested Electron bundle:
  # 1. Native libraries (.dylib / .so / .node)
  while IFS= read -r -d '' shell_lib; do
    codesign_library "$shell_lib"
  done < <(find "$SHELL_APP" -type f \( -name '*.dylib' -o -name '*.so' -o -name '*.node' \) -print0 | LC_ALL=C sort -z)

  # 2. Standalone executables nested inside Frameworks (e.g. chrome_crashpad_handler, ShipIt)
  if [[ -d "$SHELL_APP/Contents/Frameworks" ]]; then
    while IFS= read -r -d '' fw_helper; do
      codesign_executable "$fw_helper" "$ENTITLEMENTS_ELECTRON_HELPER"
    done < <(
      find "$SHELL_APP/Contents/Frameworks" -type f \
        \( -name 'chrome_crashpad_handler' -o -name 'ShipIt' -o -path '*.framework/*/Helpers/*' \) \
        -print0 | LC_ALL=C sort -z
    )

    # 3. Nested .framework bundles (deepest first)
    while IFS= read -r -d '' framework_bundle; do
      codesign_library "$framework_bundle"
    done < <(find "$SHELL_APP/Contents/Frameworks" -type d -name '*.framework' -print0 | LC_ALL=C sort -z -r)

    # 4. Helper app bundles (*Helper*.app)
    while IFS= read -r -d '' helper_app; do
      codesign_executable "$helper_app" "$ENTITLEMENTS_ELECTRON_HELPER"
    done < <(find "$SHELL_APP/Contents/Frameworks" -maxdepth 1 -type d -name '*Helper*.app' -print0 | LC_ALL=C sort -z)
  fi

  # 4.5. Embedded app extensions (Contents/PlugIns/*.appex, e.g. macOS 27.3+ Live Activities)
  if [[ -d "$SHELL_APP/Contents/PlugIns" ]]; then
    while IFS= read -r -d '' app_ext; do
      if [[ "$SIGN_IDENTITY" == "-" ]]; then
        /usr/bin/codesign --force --entitlements "$ENTITLEMENTS_LIVE_ACTIVITY" --sign - "$app_ext"
      else
        codesign_executable "$app_ext" "$ENTITLEMENTS_LIVE_ACTIVITY"
      fi
    done < <(find "$SHELL_APP/Contents/PlugIns" -maxdepth 1 -type d -name '*.appex' -print0 | LC_ALL=C sort -z)
  fi

  # 5. Main CodexHost.app executable and bundle with Electron entitlements
  codesign_executable "$SHELL_APP/Contents/MacOS/CodexHost" "$ENTITLEMENTS_ELECTRON"
  codesign_executable "$SHELL_APP" "$ENTITLEMENTS_ELECTRON"
  /usr/bin/codesign --verify --deep --strict "$SHELL_APP"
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
"$RESOURCES/runtime/node" -e 'if (process.version !== "v24.24.0") process.exit(1)'

mkdir -p "$DMG_STAGE"
/usr/bin/ditto "$APP_PATH" "$DMG_STAGE/codexhost.app"
/usr/bin/codesign --verify --deep --strict "$DMG_STAGE/codexhost.app"
# create-dmg (https://github.com/create-dmg/create-dmg) builds the styled
# standard DMG: window size, icon positions, Applications drop link, volume
# icon and background are matched to the official example template.
create-dmg \
  --volname "CodexHost" \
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
