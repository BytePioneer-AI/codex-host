import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createInstallationManager,
  fetchInstallationText,
  installationVersion,
  newerInstallationVersion,
  npmInstallation,
  runInstallationCommand,
  versionFromOutput,
} from "@codexhost/harness-discovery";
import type { HarnessInstallationState } from "@codexhost/shared-contracts";
import {
  deepSeekEnvironment,
  deepSeekNpxVersionFile,
  resolveDeepSeekCommand,
  type DeepSeekCommandInvocation,
} from "./executable.js";
import {
  DEEPSEEK_NEWEST_VERIFIED_VERSION,
  DEEPSEEK_VERIFIED_VERSIONS,
} from "./generation-selector.js";

const DESKTOP_UPDATE_NOTICE = {
  en: "Quit CodexHost and any DSH commands. Update in the DeepSeek Harness desktop app, then reopen CodexHost.",
  es: "Para actualizar, sal de CodexHost y finaliza los demás comandos de DSH. Actualiza desde la app de escritorio de DeepSeek Harness y vuelve a abrir CodexHost.",
  "zh-CN":
    "如需更新，请退出 CodexHost 并结束其他 DSH 命令。在 DeepSeek Harness 桌面端更新后，重新打开 CodexHost。",
} as const;

function installationNotice(
  version: string,
  invocation: DeepSeekCommandInvocation,
  canUpdate: boolean,
) {
  const verified = DEEPSEEK_VERIFIED_VERSIONS.includes(version);
  const desktop = invocation.desktopBundle;
  const source = desktop
    ? "Bundled desktop CLI"
    : invocation.kind === "npx"
      ? "npx"
      : "Standalone CLI";
  const esSource = desktop
    ? "CLI incluida en la aplicación de escritorio"
    : invocation.kind === "npx"
      ? "npx"
      : "CLI independiente";
  const zhSource = desktop ? "桌面端内置 CLI" : invocation.kind === "npx" ? "npx" : "独立 CLI";
  const guidance = desktop
    ? DESKTOP_UPDATE_NOTICE
    : canUpdate
      ? undefined
      : {
          en: "Update with the original installer.",
          es: "Actualiza con el método de instalación original.",
          "zh-CN": "请使用原安装方式更新。",
        };
  return {
    en: `${source} · ${verified ? "verified" : "not verified"}${guidance ? "\n" + guidance.en : ""}`,
    es: `${esSource} · ${verified ? "versión verificada" : "versión sin verificar"}${guidance ? "\n" + guidance.es : ""}`,
    "zh-CN": `${zhSource} · ${verified ? "已验证" : "尚未验证"}${guidance ? "\n" + guidance["zh-CN"] : ""}`,
  };
}

async function checkDesktopInstallation(
  invocation: DeepSeekCommandInvocation,
  environment: NodeJS.ProcessEnv,
): Promise<HarnessInstallationState> {
  const commandEnvironment = deepSeekEnvironment(invocation.command, environment);
  const currentVersion = versionFromOutput(
    await runInstallationCommand(
      invocation.command,
      [...invocation.arguments, "--version"],
      commandEnvironment,
    ),
  );
  return {
    currentVersion,
    versionKind: "application",
    latestVersion: "Unknown",
    latestVersionKind: "unknown",
    updateAvailable: false,
    canUpdate: false,
    messageCode: "deepseek-desktop-updater",
    notice: installationNotice(currentVersion, invocation, false),
    message: DESKTOP_UPDATE_NOTICE.en,
  };
}

export function createDeepSeekInstallation(
  environment: NodeJS.ProcessEnv,
  command?: string,
): (action: "check" | "update", confirmedVersion?: string) => Promise<HarnessInstallationState> {
  let update: ((version: string) => Promise<void>) | undefined;
  let desktopChecking: Promise<HarnessInstallationState> | undefined;
  const manager = createInstallationManager({
    async check() {
      const invocation = resolveDeepSeekCommand(command, environment);
      if (!invocation) throw new Error("DeepSeek Harness is not installed");
      const commandEnvironment = deepSeekEnvironment(invocation.command, environment);
      const currentVersion = versionFromOutput(
        await runInstallationCommand(
          invocation.command,
          [...invocation.arguments, "--version"],
          commandEnvironment,
        ),
      );
      // Version discovery is independent of whether this installation can be updated.
      const metadata = JSON.parse(
        await fetchInstallationText("https://registry.npmjs.org/%40deepseek-ai%2Fdsh/latest"),
      ) as { version?: unknown };
      const latestVersion = installationVersion(metadata.version);
      const isNpx = invocation.kind === "npx";
      const npm = isNpx
        ? null
        : await npmInstallation(invocation.command, ["@deepseek-ai/dsh"], commandEnvironment);
      update = isNpx
        ? async (version) => {
            const specifier = `@deepseek-ai/dsh@${version}`;
            const output = await runInstallationCommand(
              invocation.command,
              ["--yes", "--prefer-online", specifier, "--version"],
              commandEnvironment,
              600_000,
            );
            if (versionFromOutput(output) !== version)
              throw new Error("DSH npx update did not select the requested version");
            const offline = await runInstallationCommand(
              invocation.command,
              ["--offline", "--no-install", specifier, "--version"],
              commandEnvironment,
            );
            if (versionFromOutput(offline) !== version)
              throw new Error("DSH offline npx launch still selects a different version");

            // Publish the new launch spec only after its own cache is verified offline.
            const destination = deepSeekNpxVersionFile(environment);
            const temporary = `${destination}.${randomUUID()}.tmp`;
            await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
            try {
              await writeFile(temporary, `${version}\n`, { flag: "wx", mode: 0o600 });
              await rename(temporary, destination);
            } finally {
              await rm(temporary, { force: true }).catch(() => undefined);
            }
          }
        : npm?.update;
      const canUpdate = isNpx || (npm?.canUpdate ?? false);
      const updateAvailable = newerInstallationVersion(currentVersion, latestVersion);
      return {
        currentVersion,
        latestVersion,
        updateAvailable,
        canUpdate,
        ...(updateAvailable && !DEEPSEEK_VERIFIED_VERSIONS.includes(latestVersion)
          ? { latestVerifiedVersion: DEEPSEEK_NEWEST_VERIFIED_VERSION }
          : {}),
        notice: installationNotice(currentVersion, invocation, canUpdate),
        ...(!canUpdate
          ? {
              messageCode: "deepseek-original-installer",
              message:
                "Update with the original installer. Python, desktop, and project-local installations are not upgraded through global npm.",
            }
          : {}),
      };
    },
    async update(state) {
      if (!update) throw new Error("This DeepSeek installation requires a manual update");
      await update(state.latestVersion);
    },
  });

  return (action, confirmedVersion) => {
    const invocation = resolveDeepSeekCommand(command, environment);
    if (!invocation) return Promise.reject(new Error("DeepSeek Harness is not installed"));
    if (invocation.desktopBundle) {
      if (action === "update") return Promise.reject(new Error(DESKTOP_UPDATE_NOTICE.en));
      return (desktopChecking ??= checkDesktopInstallation(invocation, environment).finally(() => {
        desktopChecking = undefined;
      }));
    }
    return manager(action, confirmedVersion);
  };
}
