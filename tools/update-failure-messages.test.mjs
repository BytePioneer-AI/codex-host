import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

import { rendererSettingsMessages } from "../packages/renderer-extension/src/settings/localization.ts";
import {
  describeUpdateFailure,
  UPDATE_FAILURE_CHINESE,
} from "../packages/renderer-extension/src/settings/update-failure-messages.ts";

const repository = path.resolve(import.meta.dirname, "..");
/** Every place that words a failure the update page can show. */
const SOURCES = [
  "crates/updater/src/main.rs",
  "crates/updater/src/handoff.rs",
  "crates/updater/src/services.rs",
  "crates/updater/src/install.rs",
  "crates/updater/src/npm.rs",
  "crates/updater/src/restart.rs",
  "packages/update-manager/src/updater-ready.ts",
  "packages/update-manager/src/npm-registry.ts",
  "packages/update-manager/src/status.ts",
  "packages/host-runtime/src/update-coordinator.ts",
];
/** Built from a template in install.rs rather than written out. */
const TEMPLATED = new Map([["npm update failed with", "{label} failed with"]]);

// The page translates failures by their English wording, because the processes that report
// them have no locale. Rewording one must therefore update its translation as well.
it("translates only update failures that the code still produces", async () => {
  const code = (
    await Promise.all(SOURCES.map((source) => readFile(path.join(repository, source), "utf8")))
  ).join("\n");
  const stale = [
    ...Object.keys(UPDATE_FAILURE_CHINESE),
    "; previous installation restored",
    "; rolled back to ",
    "; rollback failed",
    "; service recovery succeeded",
    "; service recovery failed",
  ].filter((message) => !code.includes(TEMPLATED.get(message) ?? message));
  expect(stale).toEqual([]);
});

it.each([
  [
    "zh-CN",
    "codexhost services did not become ready after restart; service recovery succeeded",
    "新版本已安装，但服务未能在 2 分钟内以新版本就绪。服务已恢复，可继续使用。",
  ],
  [
    "zh-CN",
    "Error: npm update failed with exit status: 1; service recovery failed: codexhost restart exited with exit status: 2",
    "npm 安装失败，请检查网络和全局 npm 目录的写入权限。更新程序未能自动重启服务。",
  ],
  [
    "zh-CN",
    "pre-update service shutdown timed out after 60s; service recovery succeeded; updater log: /tmp/updater.log",
    "更新前停止 codexhost 服务超时，未进行安装。服务已恢复，可继续使用。",
  ],
  [
    "zh-CN",
    "macOS application is running from App Translocation (/private/var/folders/x/AppTranslocation/1/d/codexhost.app)",
    "当前应用正从系统临时隔离目录运行，无法自动更新。请将 codexhost.app 移至「应用程序」目录后重新打开再试。",
  ],
  [
    "zh-CN",
    "Background Updater stopped unexpectedly during installing; retry the update; updater log: /tmp/updater.log",
    "后台更新程序意外中止，请查看更新日志后重试。",
  ],
  ["zh-CN", "unexpected Updater output", "更新失败。"],
  [
    "zh-CN",
    "Directory not empty (os error 66); service recovery succeeded",
    "更新失败。服务已恢复，可继续使用。",
  ],
  [
    "en",
    "Directory not empty (os error 66); service recovery succeeded",
    "Update failed. Services are available again.",
  ],
  [
    "zh-CN",
    "could not activate updated macOS application: rename failed; previous installation restored; service recovery succeeded",
    "更新失败。已回滚到更新前的版本，可继续使用。",
  ],
  [
    "en",
    "Windows installer failed; rolled back to 0.48.0; service recovery succeeded",
    "Update failed. The previous version was restored and is available to use.",
  ],
  [
    "zh-CN",
    "Windows installer failed; rolled back to 0.48.0; service recovery failed: service did not start",
    "更新失败。已回滚到更新前的版本。更新程序未能自动重启服务。",
  ],
  [
    "en",
    "Windows installer failed; rollback failed",
    "Update failed. The previous version could not be restored. Reinstall using the instructions below.",
  ],
  [
    "en",
    "could not activate updated Linux installation: rename failed; rollback failed: access denied",
    "Update failed. The previous version could not be restored. Reinstall using the instructions below.",
  ],
  [
    "en",
    "codexhost services did not become ready after restart; service recovery succeeded",
    "Update failed. Services are available again.",
  ],
])("summarises a %s update failure", (locale, error, expected) => {
  expect(describeUpdateFailure({ error }, rendererSettingsMessages(locale))).toBe(expected);
});

it.each([
  [
    { error: "Installer error", rollback: "restored", serviceRecovery: "succeeded" },
    "Update failed. The previous version was restored and is available to use.",
  ],
  [
    { error: "Installer error; previous installation restored", rollback: "failed" },
    "Update failed. The previous version could not be restored. Reinstall using the instructions below.",
  ],
  [
    { error: "Installer error; previous installation restored", serviceRecovery: "succeeded" },
    "Update failed. Services are available again.",
  ],
  [
    { error: "Installer error; service recovery succeeded", serviceRecovery: "failed" },
    "Update failed. The updater could not restart services automatically.",
  ],
])("uses structured updater outcomes when present", (status, expected) => {
  expect(describeUpdateFailure(status, rendererSettingsMessages("en"))).toBe(expected);
});
