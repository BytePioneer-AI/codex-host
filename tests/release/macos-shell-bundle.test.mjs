import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import {
  MACOS_SHELL_APP_RELATIVE,
  stageMacosShellBundle,
} from "../../scripts/release/macos-shell-bundle.mjs";

it("lets macOS localize native menus in the staged shell and installer app", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-shell-bundle-"));
  try {
    const sourceExecutable = path.join(root, "shell");
    const iconSource = path.join(root, "icon.icns");
    await writeFile(sourceExecutable, "fixture executable");
    await writeFile(iconSource, "fixture icon");
    await stageMacosShellBundle({
      sourceExecutable,
      iconSource,
      destinationRoot: root,
      version: "1.2.3",
      sign: false,
    });
    const contents = path.join(root, MACOS_SHELL_APP_RELATIVE, "Contents");
    let languages;
    for (const plist of [
      await readFile(path.join(contents, "Info.plist"), "utf8"),
      await readFile(new URL("../../scripts/release/macos/package.sh", import.meta.url), "utf8"),
    ]) {
      expect(plist).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>CodexHost<\/string>/u);
      expect(plist).toMatch(/<key>CFBundleName<\/key>\s*<string>CodexHost<\/string>/u);
      expect(plist).toMatch(/<key>LSMinimumSystemVersion<\/key>\s*<string>13\.0<\/string>/u);
      expect(plist).toMatch(/<key>CFBundleAllowMixedLocalizations<\/key>\s*<true\/>/u);
      const localized = plist.match(
        /<key>CFBundleLocalizations<\/key>\s*<array>([\s\S]*?)<\/array>/u,
      )?.[1];
      expect(localized).toBeDefined();
      const declared = [...localized.matchAll(/<string>(.*?)<\/string>/gu)].map(
        (match) => match[1],
      );
      expect(declared).toEqual(
        expect.arrayContaining(["en", "zh-Hans", "zh-Hant", "es", "ja", "de"]),
      );
      if (languages) expect(declared).toEqual(languages);
      languages = declared;
    }
    const shellPlist = await readFile(path.join(contents, "Info.plist"), "utf8");
    expect(shellPlist).toContain("<string>com.codexhost.shell</string>");
    expect(shellPlist).toContain("<string>codexhost</string>");
    expect(shellPlist).toContain("<key>LSUIElement</key>");
    expect(shellPlist).toContain("<key>NSMicrophoneUsageDescription</key>");
    expect(await readFile(path.join(contents, "MacOS/CodexHost"), "utf8")).toBe(
      "fixture executable",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
