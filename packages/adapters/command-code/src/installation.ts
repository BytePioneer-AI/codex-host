import {
  createInstallationManager,
  newerInstallationVersion,
  npmInstallation,
} from "@codexhost/harness-discovery";
import { cliVersion, COMMAND_CODE_PACKAGE, resolveCommandCode } from "./command.js";

const MANUAL_UPDATE_NOTICE = {
  en: "Update with `command-code update` or the original package manager. Automatic updates here require an identified global npm installation of command-code.",
  es: "Actualiza con command-code update o con el gestor de paquetes original. Aquí la actualización automática solo admite instalaciones globales de command-code reconocidas mediante npm.",
  "zh-CN":
    "请使用 command-code update 或原包管理器更新。此处自动更新仅支持已识别的全局 npm 安装的 command-code。",
};

export function createCommandCodeInstallation(
  environment: NodeJS.ProcessEnv,
  launchCommand?: string,
) {
  let update: ((version: string) => Promise<void>) | undefined;
  return createInstallationManager({
    async check() {
      const invocation = resolveCommandCode(environment, launchCommand);
      const currentVersion = await cliVersion(invocation, environment);
      let npm: Awaited<ReturnType<typeof npmInstallation>> = null;
      const packageEntry = invocation.args.find((arg) => /\.[cm]?js$/iu.test(arg));
      try {
        npm = await npmInstallation(
          packageEntry ?? invocation.executable,
          [COMMAND_CODE_PACKAGE],
          environment,
        );
      } catch {
        npm = null;
      }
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
              message: MANUAL_UPDATE_NOTICE.en,
              notice: MANUAL_UPDATE_NOTICE,
            }),
      };
    },
    async update(state) {
      if (!update) throw new Error("This Command Code installation requires a manual update");
      await update(state.latestVersion);
    },
  });
}
