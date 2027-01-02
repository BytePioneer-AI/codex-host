import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import {
  MACOS_APP_ENTITLEMENTS_PATH,
  MACOS_ELECTRON_ENTITLEMENTS_PATH,
  MACOS_ELECTRON_HELPER_ENTITLEMENTS_PATH,
  MACOS_LIVE_ACTIVITY_ENTITLEMENTS_PATH,
  MACOS_LIVE_ACTIVITY_APPEX_RELATIVE,
  MACOS_SHELL_APP_RELATIVE,
  MACOS_SHELL_SIGNATURE_PATH,
  createMacosShellInfoPlist,
  signMacosShellBundle,
  stageMacosShellBundle,
  syncMacosLiveActivityExtensionVersion,
} from "../../scripts/release/macos-shell-bundle.mjs";
import {
  createLiveActivityExtensionInfoPlist,
  normalizeMacosBundleVersion,
} from "../../apps/desktop-shell/scripts/build-macos-live-activity-extension.mjs";
import { signMacosNpmPackage } from "../../scripts/release/prepare-npm.mjs";

const root = path.resolve(import.meta.dirname, "../..");

describe("platform packagers", () => {
  it("signs macOS app and DMG with hardened runtime, minimal entitlements, and ad-hoc fallback", async () => {
    const [
      source,
      nodeEntitlements,
      appEntitlements,
      electronEntitlements,
      helperEntitlements,
      liveActivityEntitlements,
    ] = await Promise.all([
      readFile(path.join(root, "scripts/release/macos/package.sh"), "utf8"),
      readFile(path.join(root, "scripts/release/macos/entitlements-node.plist"), "utf8"),
      readFile(path.join(root, "scripts/release/macos/entitlements-app.plist"), "utf8"),
      readFile(path.join(root, "scripts/release/macos/entitlements-electron.plist"), "utf8"),
      readFile(path.join(root, "scripts/release/macos/entitlements-electron-helper.plist"), "utf8"),
      readFile(path.join(root, "scripts/release/macos/entitlements-live-activity.plist"), "utf8"),
    ]);
    expect(source).toContain('CONTENTS="$APP_PATH/Contents"');
    expect(source).toContain('RESOURCES="$CONTENTS/Resources"');
    expect(source).toContain('"$CONTENTS/Helpers/CodexHost.app"');
    expect(source).toContain('/usr/bin/ditto "$entry" "$CONTENTS/Helpers/CodexHost.app"');
    expect(source).toContain('SIGN_IDENTITY="${CODEXHOST_MACOS_SIGN_IDENTITY:--}"');
    expect(source).toContain("--options runtime");
    expect(source).toContain("--timestamp");
    expect(source).toContain("--entitlements");
    expect(source).toContain("entitlements-node.plist");
    expect(source).toContain("entitlements-app.plist");
    expect(source).toContain("entitlements-electron.plist");
    expect(source).toContain("entitlements-electron-helper.plist");
    expect(source).toContain("entitlements-live-activity.plist");
    expect(source).toContain("Contents/PlugIns");
    expect(source).toContain("pty.node");
    expect(source).toContain("spawn-helper");
    expect(source).toContain("koffi.node");
    expect(source).toContain("libexec/codexhost-chrome-host");
    expect(source).toContain("app/chrome-extension/manifest.json");
    expect(source).toContain('codesign_executable "$RESOURCES/libexec/codexhost-chrome-host"');
    expect(source).toContain("com.apple.security.get-task-allow");
    expect(source).not.toContain("--preserve-metadata=entitlements");
    expect(source).toContain("codesign --verify --deep --strict");
    expect(source).toContain('runtime/node" -e');
    expect(source).toContain(
      '/usr/bin/codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_PATH"',
    );
    expect(source).toContain('/usr/bin/codesign --verify --verbose=2 "$DMG_PATH"');
    expect(source).toContain('"$ASSETS_DIR/codexhost-icon.png"');
    expect(source).not.toContain("sips -s format png");
    expect(source).toContain("iconutil -c icns");
    expect(source).toContain("CFBundleIconFile");
    expect(source).toContain("codexhost.icns");
    expect(source).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>CodexHost<\/string>/u);
    expect(source).toMatch(/<key>CFBundleName<\/key>\s*<string>CodexHost<\/string>/u);
    expect(source).toMatch(/<key>CFBundleExecutable<\/key>\s*<string>codexhost<\/string>/u);
    expect(source).toMatch(
      /<key>CFBundleIdentifier<\/key>\s*<string>com\.codexhost\.app<\/string>/u,
    );
    expect(source).toContain("NSMicrophoneUsageDescription");
    expect(source).toMatch(/<key>LSMinimumSystemVersion<\/key>\s*<string>13\.0<\/string>/u);
    const shellPlist = createMacosShellInfoPlist("0.26.1");
    expect(shellPlist).toContain("NSMicrophoneUsageDescription");
    expect(shellPlist).toMatch(/<key>NSSupportsLiveActivities<\/key>\s*<true\/>/u);
    expect(shellPlist).toMatch(/<key>LSMinimumSystemVersion<\/key>\s*<string>13\.0<\/string>/u);
    expect(source).toContain("create-dmg");
    expect(source).toContain('--volname "CodexHost"');
    expect(source).toContain("--window-size 800 400");
    expect(source).toContain("--window-pos 200 120");
    expect(source).toContain('--icon "codexhost.app" 200 190');
    expect(source).toContain("--app-drop-link 600 185");
    expect(source).toContain("installer-background.png");
    expect(source).not.toContain("layout_dmg_window");
    expect(source).not.toContain("osascript");
    expect(source).not.toContain("hdiutil convert");
    expect(source).not.toContain("ln -s /Applications");
    expect(source).toContain("hdiutil verify");
    expect(source).not.toContain("ditto -c -k");
    expect(source).not.toContain("cargo-packager");

    // Ensure minimal entitlements without get-task-allow (which Apple notarization rejects).
    expect(nodeEntitlements).toContain("<key>com.apple.security.cs.allow-jit</key>");
    expect(nodeEntitlements).toContain(
      "<key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    );
    expect(nodeEntitlements).toContain(
      "<key>com.apple.security.cs.disable-library-validation</key>",
    );
    expect(nodeEntitlements).not.toContain("com.apple.security.get-task-allow");
    expect(appEntitlements).toContain("<key>com.apple.security.device.audio-input</key>");
    expect(appEntitlements).not.toContain("com.apple.security.get-task-allow");
    expect(electronEntitlements).toContain("<key>com.apple.security.cs.allow-jit</key>");
    expect(electronEntitlements).toContain(
      "<key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    );
    expect(electronEntitlements).toContain(
      "<key>com.apple.security.cs.disable-library-validation</key>",
    );
    expect(electronEntitlements).toContain("<key>com.apple.security.device.audio-input</key>");
    expect(electronEntitlements).not.toContain("com.apple.security.get-task-allow");
    expect(helperEntitlements).toContain("<key>com.apple.security.cs.allow-jit</key>");
    expect(helperEntitlements).toContain(
      "<key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    );
    expect(helperEntitlements).toContain(
      "<key>com.apple.security.cs.disable-library-validation</key>",
    );
    expect(helperEntitlements).not.toContain("com.apple.security.device.audio-input");
    expect(helperEntitlements).not.toContain("com.apple.security.get-task-allow");
    expect(liveActivityEntitlements).toContain("<key>com.apple.security.app-sandbox</key>");
    expect(liveActivityEntitlements).not.toContain("com.apple.security.get-task-allow");
    if (process.platform === "darwin") {
      for (const plist of [
        "scripts/release/macos/entitlements-node.plist",
        "scripts/release/macos/entitlements-app.plist",
        "scripts/release/macos/entitlements-electron.plist",
        "scripts/release/macos/entitlements-electron-helper.plist",
        "scripts/release/macos/entitlements-live-activity.plist",
      ]) {
        execFileSync("/usr/bin/plutil", ["-lint", path.join(root, plist)], { stdio: "pipe" });
      }
    }
  });

  it("preserves binary Live Activity plists when syncing bundle versions", async () => {
    const app = await mkdtemp(path.join(os.tmpdir(), "codexhost-binary-plist-"));
    try {
      const plist = path.join(app, MACOS_LIVE_ACTIVITY_APPEX_RELATIVE, "Contents", "Info.plist");
      await mkdir(path.dirname(plist), { recursive: true });
      if (process.platform !== "darwin") {
        const binary = Buffer.from("bplist00");
        await writeFile(plist, binary);
        await expect(syncMacosLiveActivityExtensionVersion(app, "1.2.3")).rejects.toThrow(
          /binary plist/iu,
        );
        expect(await readFile(plist)).toEqual(binary);
        await writeFile(plist, "<plist><dict></dict></plist>");
        await expect(syncMacosLiveActivityExtensionVersion(app, "1.2.3")).rejects.toThrow(
          /CFBundle/u,
        );
        return;
      }
      const plutil = (...args) =>
        execFileSync("/usr/bin/plutil", [...args, plist], { encoding: "utf8" }).trim();
      await writeFile(plist, createLiveActivityExtensionInfoPlist("1.0.0"));
      plutil("-convert", "binary1");
      expect(await syncMacosLiveActivityExtensionVersion(app, "1.2.3-4")).toBe(true);
      plutil("-lint");
      expect((await readFile(plist)).subarray(0, 8).toString("ascii")).toBe("bplist00");
      expect(plutil("-extract", "CFBundleShortVersionString", "raw")).toBe("1.2.3");
      expect(plutil("-extract", "CFBundleVersion", "raw")).toBe("1.2.3.4");
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  });

  it("signs macOS Electron shell bundle bottom-up and signs lightweight npm platform package without shell binaries", async () => {
    const work = await mkdtemp(path.join(os.tmpdir(), "codexhost-npm-sign-test-"));
    try {
      const shellAppPath = path.join(work, "libexec", "CodexHost.app");
      for (const relative of [
        "Contents/Resources/app/native/codexhost_macos_bridge.node",
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
        "Contents/Frameworks/CodexHost Helper.app/Contents/MacOS/CodexHost Helper",
        "Contents/PlugIns/CodexHostLiveActivity.appex/Contents/MacOS/CodexHostLiveActivity",
        "Contents/MacOS/CodexHost",
      ]) {
        const full = path.join(shellAppPath, relative);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, "fixture");
      }

      const identity = "DEADBEEF0123456789ABCDEF0123456789ABCDEF";
      const shellCalls = [];
      signMacosShellBundle(shellAppPath, {
        signIdentity: identity,
        execFile: (command, args) => shellCalls.push([command, args]),
      });

      const signedOrder = shellCalls
        .filter(([, args]) => args.includes("--sign"))
        .map(
          ([, args]) => path.relative(shellAppPath, args.at(-1)).split(path.sep).join("/") || ".",
        );
      expect(signedOrder).toEqual([
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
        "Contents/Resources/app/native/codexhost_macos_bridge.node",
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
        "Contents/Frameworks/Electron Framework.framework",
        "Contents/Frameworks/CodexHost Helper.app",
        "Contents/PlugIns/CodexHostLiveActivity.appex",
        "Contents/MacOS/CodexHost",
        ".",
      ]);
      // Helper app receives helper entitlements (without microphone); Live Activity extension receives app-sandbox entitlements; main app receives Electron entitlements.
      const helperCall = shellCalls.find(([, args]) =>
        args.at(-1).endsWith("CodexHost Helper.app"),
      );
      expect(helperCall[1]).toContain(MACOS_ELECTRON_HELPER_ENTITLEMENTS_PATH);
      const appexCall = shellCalls.find(([, args]) =>
        args.at(-1).endsWith("CodexHostLiveActivity.appex"),
      );
      expect(appexCall[1]).toContain(MACOS_LIVE_ACTIVITY_ENTITLEMENTS_PATH);

      // Ad-hoc signing must preserve the sandbox entitlement on the Live Activity .appex.
      const adHocCalls = [];
      signMacosShellBundle(shellAppPath, {
        signIdentity: "-",
        execFile: (command, args) => adHocCalls.push([command, args]),
      });
      const adHocAppexCall = adHocCalls.find(([, args]) =>
        args.at(-1).endsWith("CodexHostLiveActivity.appex"),
      );
      expect(adHocAppexCall[1]).toContain("--entitlements");
      expect(adHocAppexCall[1]).toContain(MACOS_LIVE_ACTIVITY_ENTITLEMENTS_PATH);

      // Extension Info.plist converts prerelease/runtime tags to Apple-valid numeric versions and syncs to product version.
      expect(normalizeMacosBundleVersion("45.8.2-1")).toEqual({
        shortVersion: "45.8.2",
        bundleVersion: "45.8.2.1",
      });
      const extPlistPath = path.join(
        shellAppPath,
        "Contents/PlugIns/CodexHostLiveActivity.appex/Contents/Info.plist",
      );
      await writeFile(extPlistPath, createLiveActivityExtensionInfoPlist("45.8.2-1"), "utf8");
      const rawExtPlist = await readFile(extPlistPath, "utf8");
      expect(rawExtPlist).toMatch(
        /<key>CFBundleShortVersionString<\/key>\s*<string>45\.8\.2<\/string>/u,
      );
      expect(rawExtPlist).toMatch(/<key>CFBundleVersion<\/key>\s*<string>45\.8\.2\.1<\/string>/u);
      expect(await syncMacosLiveActivityExtensionVersion(shellAppPath, "0.66.0")).toBe(true);
      const syncedExtPlist = await readFile(extPlistPath, "utf8");
      expect(syncedExtPlist).toMatch(
        /<key>CFBundleShortVersionString<\/key>\s*<string>0\.66\.0<\/string>/u,
      );
      expect(syncedExtPlist).toMatch(/<key>CFBundleVersion<\/key>\s*<string>0\.66\.0<\/string>/u);
      const mainAppCall = shellCalls.find(
        ([, args]) => args.includes("--sign") && args.at(-1) === shellAppPath,
      );
      expect(mainAppCall[1]).toContain(MACOS_ELECTRON_ENTITLEMENTS_PATH);
      expect(shellCalls.at(-1)).toEqual([
        "/usr/bin/codesign",
        ["--verify", "--deep", "--strict", shellAppPath],
      ]);

      const npmWork = path.join(work, "npm-pkg");
      const fixtureFiles = [
        "app/web-modules/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
        "app/web-modules/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
        "app/web-modules/node_modules/@koromix/koffi-darwin-arm64/koffi.node",
        "libexec/codexhost-shim",
        "libexec/codexhost-updater",
        "libexec/codexhost-chrome-host",
        "bin/codexhost",
      ];
      for (const relative of fixtureFiles) {
        const full = path.join(npmWork, relative);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, "fixture");
      }

      const skippedCalls = [];
      const skipped = await signMacosNpmPackage({
        packageRoot: npmWork,
        signIdentity: "-",
        execFile: (command, args) => skippedCalls.push([command, args]),
      });
      expect(skipped.signed).toBe(false);
      expect(skippedCalls).toEqual([]);

      const npmCalls = [];
      const signed = await signMacosNpmPackage({
        packageRoot: npmWork,
        signIdentity: identity,
        execFile: (command, args) => npmCalls.push([command, args]),
      });
      expect(signed.signed).toBe(true);
      const signedTargets = npmCalls
        .filter(([, args]) => args.includes("--sign"))
        .map(([, args]) => path.relative(npmWork, args.at(-1)).split(path.sep).join("/"));
      expect(signedTargets).toEqual([
        "app/web-modules/node_modules/@koromix/koffi-darwin-arm64/koffi.node",
        "app/web-modules/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
        "app/web-modules/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
        "libexec/codexhost-shim",
        "libexec/codexhost-updater",
        "libexec/codexhost-chrome-host",
        "bin/codexhost",
      ]);
      // Native .node libraries must not receive --options runtime, whereas executables must.
      expect(npmCalls[0][1]).not.toContain("--options");
      expect(npmCalls[2][1]).toContain("--options");
      expect(npmCalls[2][1]).toContain("runtime");
      expect(npmCalls.at(-1)[1]).toContain(MACOS_APP_ENTITLEMENTS_PATH);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "darwin")(
    "ad-hoc signs staged macOS CodexHost.app with com.codexhost.shell identifier",
    async () => {
      const work = await mkdtemp(path.join(os.tmpdir(), "codexhost-shell-bundle-test-"));
      try {
        await stageMacosShellBundle({
          sourceExecutable: "/usr/bin/true",
          iconSource: path.join(root, "apps/desktop-shell/icons/AppIcon.icns"),
          destinationRoot: work,
          version: "0.29.0",
        });
        const appPath = path.join(work, MACOS_SHELL_APP_RELATIVE);
        const signatureStats = await stat(path.join(work, MACOS_SHELL_SIGNATURE_PATH));
        expect(signatureStats.isFile()).toBe(true);
        execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], {
          stdio: "pipe",
        });
        const details = spawnSync("/usr/bin/codesign", ["-dvv", appPath], {
          encoding: "utf8",
        });
        expect(details.status).toBe(0);
        const signatureOutput = `${details.stdout}${details.stderr}`;
        expect(signatureOutput).toContain("Identifier=com.codexhost.shell");
        expect(signatureOutput).toMatch(/Info\.plist entries=\d+/u);
        expect(signatureOutput).not.toContain("Info.plist=not bound");
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "allows ad-hoc signing only when all Apple secrets are empty",
    async ({ onTestFinished }) => {
      const work = await mkdtemp(path.join(os.tmpdir(), "codexhost-signing-env-"));
      onTestFinished(() => rm(work, { recursive: true, force: true }));
      const githubEnv = path.join(work, "github-env");
      const workflow = await readFile(
        path.join(root, ".github/workflows/release-packages.yml"),
        "utf8",
      );
      const step = workflow
        .split("Import macOS signing certificate")[1]
        .split("run: |")[1]
        .split("KC_PATH=")[0];
      const check = (issuer) =>
        spawnSync("bash", ["-c", step], {
          encoding: "utf8",
          env: {
            GITHUB_ENV: githubEnv,
            MACOS_SIGN_P12_BASE64: "",
            MACOS_SIGN_P12_PASSWORD: "",
            APPLE_API_KEY_P8_BASE64: "",
            APPLE_API_KEY_ID: "",
            APPLE_API_ISSUER_ID: issuer,
          },
        });
      const empty = check("");
      expect(empty.status).toBe(0);
      expect(await readFile(githubEnv, "utf8")).toContain("CODEXHOST_MACOS_SIGN_IDENTITY=-");
      const partial = check("issuer");
      expect(partial.status).toBe(1);
      for (const name of [
        "MACOS_SIGN_P12_BASE64",
        "MACOS_SIGN_P12_PASSWORD",
        "APPLE_API_KEY_P8_BASE64",
        "APPLE_API_KEY_ID",
      ]) {
        expect(partial.stderr).toContain(name);
      }
    },
  );

  it("publishes one tag-bound four-platform installer and npm release", async () => {
    const [workflow, releaseBuilder, releaseClient, releaseValidation] = await Promise.all([
      readFile(path.join(root, ".github/workflows/release-packages.yml"), "utf8"),
      readFile(path.join(root, "scripts/release/prepare-payload.mjs"), "utf8"),
      readFile(path.join(root, "packages/update-manager/src/github-release.ts"), "utf8"),
      readFile(path.join(root, "packages/repository-automation/src/release.mjs"), "utf8"),
    ]);
    expect(workflow).toContain('tags:\n      - "v*"');
    expect(workflow).not.toContain("types: [published]");
    expect(workflow).toContain("Resolve release metadata");
    expect(releaseValidation).toContain("does not match package.json version");
    expect(releaseValidation).toContain("does not match Cargo workspace version");
    expect(releaseValidation).toContain("must be an annotated tag with release notes");
    expect(releaseValidation).toContain("%(contents:body)");
    expect(workflow).toContain("npm_tag: result.npmTag");
    expect(workflow).toContain("ref: ${{ needs.prepare.outputs.commit_sha }}");
    expect(workflow).not.toContain("ref: ${{ needs.prepare.outputs.tag }}");
    expect(workflow).toContain(
      "Revalidate tag and selected CI policy immediately before npm publication",
    );
    expect(workflow).toContain(
      "Revalidate tag and selected CI policy immediately before GitHub publication",
    );

    expect(workflow).toContain("codexhost-*.dmg");
    expect(workflow).toContain('targets: "macos-arm64 macos-x64"');
    expect(workflow).toContain("rustTarget: aarch64-apple-darwin,x86_64-apple-darwin");
    expect(workflow).toContain("inputs.macos_runner || 'macos-26'");
    expect(workflow).toContain("Import macOS signing certificate");
    expect(workflow).toContain("secrets.MACOS_SIGN_P12_BASE64");
    expect(workflow).toContain("secrets.MACOS_SIGN_P12_PASSWORD");
    expect(workflow).toContain("secrets.APPLE_API_KEY_P8_BASE64");
    expect(workflow).toContain("secrets.APPLE_API_KEY_ID");
    expect(workflow).toContain("secrets.APPLE_API_ISSUER_ID");
    expect(workflow).toContain(
      'security import "$P12_PATH" -P "$MACOS_SIGN_P12_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security',
    );
    expect(workflow).toContain(`trap 'rm -f "$KEY_PATH" "$NOTARY_OUTPUT"' EXIT`);
    expect(workflow).toContain("security set-key-partition-list -S apple-tool:,apple:,codesign:");
    expect(workflow).toContain("Notarize and staple macOS DMG");
    expect(workflow).toContain("xcrun notarytool submit");
    expect(workflow).toContain("xcrun notarytool log");
    expect(workflow).toContain("xcrun stapler staple");
    expect(workflow).toContain("xcrun stapler validate");
    expect(workflow).toContain("spctl --assess --type open --context context:primary-signature");
    expect(workflow).toContain("Clean up macOS signing keychain and credentials");
    expect(workflow).toContain("if: always() && runner.os == 'macOS'");
    expect(workflow).toContain("codexhost-*.exe");
    expect(workflow).toContain("codexhost-*.tar.gz");
    expect(workflow).not.toContain("codexhost-*.msi");
    expect(workflow).toContain("npm run release:npm --");
    expect(workflow).toContain("Build npm package from installer outputs");
    expect(workflow).toContain("Build and smoke-test Linux npm package");
    const linuxPackageStep = workflow.slice(
      workflow.indexOf("Build and smoke-test Linux npm package"),
    );
    const linuxPackageCommand = linuxPackageStep.slice(0, linuxPackageStep.indexOf("- name:", 1));
    expect(linuxPackageCommand).toContain("scripts/release/smoke-npm-package.mjs");
    expect(linuxPackageCommand).not.toContain("--skip-build");
    expect(workflow).toContain("--skip-build");
    expect(workflow).toContain("--pack");
    expect(workflow).toContain("codexhost-cli-*-${{ matrix.target }}.tgz");
    expect(workflow).toContain("Fetch and unpack prebuilt Electron runtime skeleton");
    expect(workflow).toContain("--electron-runtime-dir");
    expect(workflow).toContain("--electron-runtime-manifest");
    expect(workflow).not.toContain("apps/desktop-shell/src-tauri");
    expect(workflow).toContain("Build installer package");
    expect(workflow).toContain("if: runner.os != 'Linux'");
    expect(workflow).toContain("target: linux-x64");
    expect(workflow).toContain("runner: ubuntu-22.04");
    expect(workflow).toContain(
      "--require-hashes --only-binary :all: -r scripts/release/linux-zigbuild-requirements.txt",
    );
    expect(workflow).toContain("rustTarget: x86_64-unknown-linux-gnu");
    expect(workflow).toContain("target: linux-arm64");
    expect(workflow).toContain("runner: ubuntu-22.04-arm");
    expect(workflow).toContain("rustTarget: aarch64-unknown-linux-gnu");
    expect(workflow).toContain("Build npm package");
    expect(workflow).toContain("release:npm:meta");
    expect(workflow).toContain("release:npm:publish");
    expect(workflow).toContain('--tag "$NPM_TAG"');
    expect(workflow).not.toContain("secrets.NPM_TOKEN");
    expect(workflow).not.toContain("NODE_AUTH_TOKEN");
    expect(workflow).toContain("id-token: write");

    expect(workflow).not.toContain("smoke-npm:");
    expect(workflow).not.toContain("npm view");
    expect(workflow).toContain("relay-v2-binaries:");
    expect(workflow).toContain("publish-release:");
    const publishRelease = workflow.slice(workflow.indexOf("  publish-release:"));
    expect(publishRelease).toContain("gh release create");
    expect(publishRelease).toContain('"codexhost-${VERSION}-windows-x64.exe"');
    expect(publishRelease).toContain('"codexhost-${VERSION}-windows-arm64.exe"');
    expect(publishRelease).toContain('"codexhost-${VERSION}-macos-x64.dmg"');
    expect(publishRelease).toContain('"codexhost-${VERSION}-macos-arm64.dmg"');
    expect(publishRelease).toContain('"codexhost-${VERSION}-linux-x64.tar.gz"');
    expect(publishRelease).toContain('"codexhost-${VERSION}-linux-arm64.tar.gz"');
    expect(publishRelease).toContain('"codexhost-relay-v2-linux-amd64"');
    expect(publishRelease).toContain('"codexhost-relay-v2-linux-arm64"');
    expect(publishRelease).not.toContain('"codexhost-cli-${VERSION}');
    expect(workflow).not.toContain("softprops/action-gh-release");
    expect(workflow).not.toContain("codexhost-*.sha256");
    expect(workflow).not.toContain("checksums.txt");
    expect(workflow).not.toContain("update.json");
    expect(releaseBuilder).not.toContain("checksumPath");
    expect(releaseBuilder).not.toContain("sha256=${result.checksum}");
    expect(releaseClient).toContain("assets");
    expect(releaseClient).toContain("size");
    expect(releaseClient).toContain("digest");
    expect(releaseClient).toContain("sha256:");
  });

  it("prepares Windows process shutdown only after Install, using the bundled temporary helper", async () => {
    const installer = await readFile(
      path.join(root, "scripts/release/windows/Installer.iss"),
      "utf8",
    );
    const helper =
      'Source: "{#PayloadRoot}\\libexec\\codexhost-updater.exe"; DestName: "codexhost-install-helper.exe"; Flags: dontcopy';
    expect(installer).toContain(helper);
    expect(installer.indexOf(helper)).toBeLessThan(
      installer.indexOf('Source: "{#PayloadRoot}\\*"'),
    );
    const [initialize, code] = installer
      .split("[Code]")[1]
      .split("function PrepareToInstall(var NeedsRestart: Boolean): String;");
    // Initializing the destination must not start shutdown or change other wizard controls.
    expect(initialize).toContain("procedure InitializeWizard;");
    expect(initialize).toContain("WizardDirValue");
    expect(initialize).toContain("'\\\\?\\'");
    expect(initialize).toContain("WizardForm.DirEdit.Text := Copy(Dir, 5, MaxInt)");
    expect(initialize).toContain("Length(Dir) > 8");
    expect(initialize).toContain("WizardForm.DirEdit.Text := '\\\\' + Copy(Dir, 9, MaxInt)");
    expect(initialize).not.toMatch(
      /Exec|ExtractTemporaryFile|PrepareToInstall|prepare-install|WizardForm\.(?!DirEdit\.Text :=)/i,
    );
    expect(installer).not.toMatch(/InitializeSetup|MsgBox/i);
    expect(code).not.toMatch(/InitializeWizard|WizardForm/i);
    expect(code).toContain("ExtractTemporaryFile('codexhost-install-helper.exe')");
    expect(code).toContain("ExpandConstant('{tmp}\\codexhost-install-helper.exe')");
    expect(code).toContain(
      "'prepare-install --install-root ' + AddQuotes(AddBackslash(ExpandConstant('{app}')) + '.')",
    );
    expect(code).toContain("ExecAndLogOutput(");
    expect(code).toContain("ewWaitUntilTerminated, ResultCode, nil");
    expect(code).toContain("else if ResultCode <> 0 then begin");
    expect(code).toContain("Could not close the running CodexHost installation");
    expect(installer).not.toMatch(/CloseApplications\s*=\s*no/i);
    expect(installer).not.toMatch(/taskkill|powershell|\[Run\]/i);
  });

  it("grants read and execute access to the Windows Electron shell after extraction", async () => {
    const installer = await readFile(
      path.join(root, "scripts/release/windows/Installer.iss"),
      "utf8",
    );
    const postInstall =
      installer.match(
        /procedure CurStepChanged\(CurStep: TSetupStep\);([\s\S]*?)\r?\nend;/u,
      )?.[1] ?? "";
    expect(postInstall).toContain("if CurStep <> ssPostInstall then");
    expect(postInstall).toContain("ShellDir := ExpandConstant('{app}\\libexec\\codexhost-shell')");
    expect(postInstall).toContain("ExpandConstant('{sys}\\icacls.exe')");
    expect(postInstall).toContain("AddQuotes(ShellDir) + ' /grant *S-1-15-2-1:(OI)(CI)(RX)'");
  });

  it("stops services and removes autostart and the optional taskbar shortcut only on uninstall", async () => {
    const installer = await readFile(
      path.join(root, "scripts/release/windows/Installer.iss"),
      "utf8",
    );
    const uninstall = installer.split(/\[UninstallRun\]\r?\n/u)[1].split(/\r?\n\[/u)[0];
    expect(uninstall.trim().split(/\r?\n/u)).toEqual([
      'Filename: "{app}\\bin\\codexhost.exe"; Parameters: "stop"; Flags: runhidden; RunOnceId: "StopCodexhostServices"',
      'Filename: "{app}\\bin\\codexhost.exe"; Parameters: "autostart off"; Flags: runhidden; RunOnceId: "DisableCodexhostAutostart"',
      'Filename: "{app}\\bin\\codexhost.exe"; Parameters: "shortcut remove --windows-taskbar"; Flags: runhidden; RunOnceId: "RemoveCodexhostTaskbarShortcut"',
    ]);
    const codeSection = installer.split("[Code]")[1];
    expect(codeSection).not.toMatch(/autostart|Serve/u);
    expect(installer).not.toMatch(/\[Registry\]|taskkill|powershell/iu);
    expect(installer).toContain("UninstalledAll=%1 was successfully removed");
    expect(installer).toContain("Tailscale Serve configuration is still retained");
    expect(installer).toContain("tailscale serve --https=443 --set-path=/ off");
    // Conditionally removes HKCU AppUserModelId\com.codexhost.shell on uninstall only if a non-empty IconUri belongs to {app}.
    expect(codeSection).toContain(
      "procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);",
    );
    expect(codeSection).toContain("if CurUninstallStep <> usPostUninstall then");
    expect(codeSection).toContain("Software\\Classes\\AppUserModelId\\com.codexhost.shell");
    expect(codeSection).toContain(
      "RegQueryStringValue(HKEY_CURRENT_USER, AumidSubKey, 'IconUri', IconUri)",
    );
    expect(codeSection).toContain("AppPrefix := AddBackslash(ExpandConstant('{app}'));");
    expect(codeSection).toContain("if (NormalizedIconUri <> '') and");
    expect(codeSection).not.toContain("(NormalizedIconUri = '') or");
    expect(codeSection).toContain(
      "CompareText(Copy(NormalizedIconUri, 1, Length(AppPrefix)), AppPrefix) = 0",
    );
    expect(codeSection).toContain("RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, AumidSubKey)");
  });

  it("statically links the MSVC runtime so Windows executables need no VC++ Redistributable", async () => {
    const config = await readFile(path.join(root, ".cargo/config.toml"), "utf8");
    for (const target of ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"]) {
      expect(config).toContain(
        `[target.${target}]\nrustflags = ["-C", "target-feature=+crt-static"]`,
      );
    }
  });

  it("builds a standard Inno Setup installer for both Windows architectures", async () => {
    const [script, installer] = await Promise.all([
      readFile(path.join(root, "scripts/release/windows/package.ps1"), "utf8"),
      readFile(path.join(root, "scripts/release/windows/Installer.iss"), "utf8"),
    ]);
    expect(script).toContain('ValidateSet("x64", "arm64")');
    expect(script).toContain("Inno Setup 6\\ISCC.exe");
    expect(script).toContain("Inno Setup build");
    expect(installer).toContain("AppId={{8A7B4E80-A650-4D47-9D05-8D4D7F13E67E}");
    expect(installer).toContain("AppName=CodexHost");
    expect(installer).toContain("AppPublisher=CodexHost");
    expect(installer).toContain("DefaultDirName={localappdata}\\Programs\\codexhost");
    expect(installer).toContain("DefaultGroupName=CodexHost");
    expect(installer).toContain("UninstallDisplayName=CodexHost");
    expect(installer).toContain("PrivilegesRequired=lowest");
    expect(installer).toContain("DisableProgramGroupPage=yes");
    expect(installer.split(/\r?\n/)).toContain(
      'Type: files; Name: "{userdesktop}\\codexhost.lnk"; Check: ReplaceDesktopShortcut',
    );
    expect(installer.split(/\r?\n/)).toContain(
      'Type: files; Name: "{userprograms}\\codexhost.lnk"',
    );
    expect(installer.split(/\r?\n/)).toContain(
      'Type: files; Name: "{userprograms}\\codexhost console.lnk"',
    );
    expect(installer).toContain("UsePreviousTasks=yes");
    expect(installer).toContain('Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"');
    expect(installer.split(/\r?\n/)).toContain(
      'Name: "{userdesktop}\\CodexHost"; Filename: "{app}\\bin\\codexhost-start.exe"; WorkingDir: "{app}"; Tasks: desktopicon',
    );
    expect(installer).toContain("CurPageID <> wpSelectTasks");
    expect(installer).toContain("FileExists(ExpandConstant('{app}\\bin\\codexhost-start.exe'))");
    expect(installer).toContain("not FileExists(ExpandConstant('{userdesktop}\\CodexHost.lnk'))");
    expect(installer).toContain("WizardSelectTasks('!desktopicon')");
    expect(installer.split(/\r?\n/)).toContain(
      'Name: "{userprograms}\\CodexHost"; Filename: "{app}\\bin\\codexhost-start.exe"; WorkingDir: "{app}"; AppUserModelID: "com.codexhost.shell"',
    );
    expect(installer.split(/\r?\n/)).toContain(
      'Name: "{userprograms}\\CodexHost Console"; Filename: "{app}\\bin\\codexhost-start.exe"; Parameters: "--console"; WorkingDir: "{app}"',
    );
    expect(installer).toContain("ArchitecturesAllowed=x64compatible");
    expect(installer).toContain("ArchitecturesAllowed=arm64");
    expect(installer).toContain('Type: filesandordirs; Name: "{app}\\libexec\\codexhost-shell"');
  });
});
