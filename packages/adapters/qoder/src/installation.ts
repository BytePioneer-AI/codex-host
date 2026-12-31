import {
  createInstallationManager,
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  formatManualUpdateCommand,
  installationVersion,
  newerInstallationVersion,
  runInstallationCommand,
  versionFromOutput,
} from "@codexhost/harness-discovery";
import { resolveQoderExecutable } from "./qoder-command.js";
import type { QoderVariant } from "./qoder-runtime.js";

export function createQoderInstallation(
  environment: NodeJS.ProcessEnv,
  command?: string,
  variant: QoderVariant = "global",
) {
  let selectedExecutable: string | undefined;
  const run = (args: string[], timeout?: number) => {
    const executable = resolveQoderExecutable({
      environment,
      variant,
      ...(command ? { command } : {}),
    });
    selectedExecutable = executable;
    return runInstallationCommand(executable, args, environment, timeout);
  };
  return createInstallationManager({
    async check() {
      const currentVersion = versionFromOutput(await run(["--version"]));
      if (
        variant === "cn" &&
        !(await run(["update", "--help"]).catch(() => "")).includes("--check")
      )
        return {
          currentVersion,
          latestVersion: "Unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "qoder-check-unavailable",
          notice: {
            en: "This Qoder China release does not expose a non-installing update check. Use its original installer.",
            "zh-CN": "此 Qoder 中国版尚不支持只检查、不安装的更新查询，请使用原安装方式更新。",
          },
          message:
            "This Qoder China release does not expose a non-installing update check. Use its original installer.",
        };
      const output = await run(["update", "--check"]);
      if (/unable to determine installation method/i.test(output))
        return {
          currentVersion,
          latestVersion: "Unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "qoder-check-unavailable",
          notice: {
            en: "This Qoder CLI cannot determine how it was installed and cannot check for updates. Use the installer or application that installed it.",
            "zh-CN":
              "当前 Qoder CLI 无法识别自身的安装方式，不能检查更新。请使用安装它的安装程序或应用进行更新。",
          },
          message:
            "This Qoder CLI cannot determine how it was installed and cannot check for updates.",
        };
      const available = output.match(/Update available:\s*\S+\s*(?:->|\u2192)\s*(\S+)/i);
      if (available?.[1])
        return {
          currentVersion,
          latestVersion: installationVersion(available[1]),
          updateAvailable: newerInstallationVersion(
            currentVersion,
            installationVersion(available[1]),
          ),
          canUpdate: true,
        };
      if (
        !/already\s+(?:on|at)\s+(?:the\s+)?latest|up.to.date|no updates?\s+available/i.test(output)
      )
        throw new Error("Qoder update check returned an unknown response");
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        canUpdate: true,
      };
    },
    manualUpdateCommand: () =>
      selectedExecutable
        ? formatManualUpdateCommand(selectedExecutable, ["update"])
        : variant === "cn"
          ? "qoderclicn update"
          : "qodercli update",
    async update() {
      await run(["update"], DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS);
    },
  });
}
