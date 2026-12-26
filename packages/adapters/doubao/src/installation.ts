import {
  createInstallationManager,
  newerInstallationVersion,
  npmInstallation,
  runInstallationCommand,
  versionFromOutput,
} from "@codexhost/harness-discovery";
import { DOUBAO_NPM_PACKAGE, doubaoEnvironment, resolveDoubaoExecutable } from "./command.js";

/** Version check and update for the official npm distribution `@bytedance/doubao-cli`. */
export function createDoubaoInstallation(environment: NodeJS.ProcessEnv, command?: string) {
  let update: ((version: string) => Promise<void>) | undefined;
  return createInstallationManager({
    async check() {
      const executable = resolveDoubaoExecutable(environment, command);
      const currentVersion = versionFromOutput(
        await runInstallationCommand(executable, ["--version"], doubaoEnvironment(environment)),
      );
      // The package's postinstall script downloads the native runtime.
      const npm = await npmInstallation(executable, [DOUBAO_NPM_PACKAGE], environment, {
        allowScripts: DOUBAO_NPM_PACKAGE,
      });
      update = npm?.canUpdate ? npm.update : undefined;
      const latestVersion = npm ? await npm.latest().catch(() => "Unknown") : "Unknown";
      const known = latestVersion !== "Unknown";
      const canUpdate = Boolean(npm?.canUpdate);
      return {
        currentVersion,
        latestVersion,
        updateAvailable: known && newerInstallationVersion(currentVersion, latestVersion),
        canUpdate,
        ...(known ? {} : { latestVersionKind: "unknown" as const }),
        ...(canUpdate
          ? {}
          : {
              messageCode: "doubao-npm-required",
              notice: {
                en: "Update with doubao update or the original package manager. Updates here require a global npm installation of @bytedance/doubao-cli.",
                es: "Actualiza con doubao update o con el gestor de paquetes original. Aquí la actualización solo admite @bytedance/doubao-cli instalado globalmente mediante npm.",
                "zh-CN":
                  "请使用 doubao update 或原包管理器更新。此处更新仅支持全局 npm 安装的 @bytedance/doubao-cli。",
              },
              message:
                "Update with doubao update or the original package manager. Updates here require a global npm installation of @bytedance/doubao-cli.",
            }),
      };
    },
    async update(state) {
      if (!update) throw new Error("This Doubao CLI installation requires a manual update");
      await update(state.latestVersion);
    },
  });
}
