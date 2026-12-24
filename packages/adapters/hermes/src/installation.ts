import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createInstallationManager,
  fetchInstallationText,
  runInstallationCommand,
} from "@codexhost/harness-discovery";
import { resolveHermesExecutable } from "./command.js";
import type { HermesSolsticeInstallProgress } from "./solstice.js";

let activeInstallProgress: HermesSolsticeInstallProgress | undefined;

export function getHermesInstallProgress(): HermesSolsticeInstallProgress | undefined {
  return activeInstallProgress ? { ...activeInstallProgress } : undefined;
}

function setHermesInstallStage(
  action: "install" | "update",
  stage: NonNullable<HermesSolsticeInstallProgress["stage"]>,
): void {
  activeInstallProgress = { action, stage };
}

function runStreamingCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  onOutput: (chunk: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderrTail = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1_000)}s`));
    }, timeoutMs);
    const handleChunk = (buf: Buffer, isErr: boolean): void => {
      const text = buf.toString("utf8");
      if (isErr) stderrTail = (stderrTail + text).slice(-2_000);
      onOutput(text);
    };
    child.stdout?.on("data", (buf: Buffer) => handleChunk(buf, false));
    child.stderr?.on("data", (buf: Buffer) => handleChunk(buf, true));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        const line = stderrTail
          .split(/\r?\n/u)
          .map((item) => item.trim())
          .filter(Boolean)
          .at(-1);
        reject(new Error(line || `${command} exited with code ${code ?? "unknown"}`));
      }
    });
  });
}

function parseInstallerScriptStage(action: "install" | "update", chunk: string): void {
  const lower = chunk.toLowerCase();
  if (
    /source_completion|launcher|skills|default-plugin|plugin-catalog|complete|installed/u.test(
      lower,
    )
  ) {
    setHermesInstallStage(action, "finalizing");
  }
}

export function createHermesInstallation(environment: NodeJS.ProcessEnv, command?: string) {
  let executable: string;
  return createInstallationManager({
    async check() {
      executable = resolveHermesExecutable({ environment, ...(command ? { command } : {}) });
      const run = (args: string[]) => runInstallationCommand(executable, args, environment);
      const versionOutput = await run(["--version"]);
      const version = versionOutput.match(/^Hermes Agent v?([\w.+?-]{1,96})(?:\s|$)/m)?.[1];
      if (!version) throw new Error("Hermes returned an unknown version response");
      const help = await run(["update", "--help"]);
      if (!help.includes("--plan") || !help.includes("--check"))
        return {
          currentVersion: version,
          latestVersion: "Unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "hermes-update-plan-unavailable",
          notice: {
            en: "This Hermes release does not expose a safe update plan. Use the original installer.",
            es: "Esta versión de Hermes no ofrece un plan de actualización seguro. Actualiza con el método de instalación original.",
            "zh-CN": "此 Hermes 版本不提供安全的更新计划，请使用原安装方式更新。",
          },
          message:
            "This Hermes release does not expose a safe update plan. Use the original installer.",
        };
      const plan = await run(["update", "--plan"]);
      const sha = plan.match(/Install:.* @ ([a-f0-9]{8,40})\)/i)?.[1];
      const currentVersion = `${version}${sha ? ` @ ${sha}` : ""}`;
      if (!/Install:\s*git\b/i.test(plan) || /NOT updatable in place/i.test(plan))
        return {
          currentVersion,
          latestVersion: "Unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "hermes-externally-managed",
          notice: {
            en: "This Hermes installation is managed externally. Update it through its desktop app, container, or original package manager.",
            es: "Esta instalación de Hermes se administra con una herramienta externa. Actualízala desde su app de escritorio, contenedor o gestor de paquetes original.",
            "zh-CN": "此 Hermes 安装由外部工具管理，请通过其桌面应用、容器或原包管理器更新。",
          },
          message:
            "This Hermes installation is managed externally. Update it through its desktop app, container, or original package manager.",
        };
      const output = await run(["update", "--check"]);
      const updateAvailable = /(?:selected release|update) available/i.test(output);
      if (!updateAvailable && !/up.to.date/i.test(output))
        throw new Error("Hermes update check returned an unknown response");
      const release = output.match(/Selected release available:\s*([\w.+-]+)/i)?.[1];
      const latestVersion = updateAvailable
        ? (release ?? "Tracking branch (new commits)")
        : currentVersion;
      // Do not compare source revisions as SemVer or restart a user's Gateway fleet.
      const root = versionOutput.match(/^Install directory:\s*(.+)$/m)?.[1]?.trim();
      const clean = root
        ? await runInstallationCommand(
            "git",
            ["-C", root, "status", "--porcelain"],
            environment,
          ).then(
            (output) => !output.trim(),
            () => false,
          )
        : false;
      const canUpdate =
        !!sha && clean && help.includes("--yes") && help.includes("--no-gateway-restart");
      return {
        currentVersion,
        latestVersion,
        updateAvailable,
        canUpdate,
        ...(updateAvailable && !release ? { latestVersionKind: "tracking-branch" as const } : {}),
        messageCode: canUpdate ? "hermes-update-channel" : "hermes-manual-update",
        notice: canUpdate
          ? {
              en: "Uses Hermes's configured update channel. Gateway restarts are deferred; existing processes keep their running code.",
              es: "Usa el canal de actualización configurado en Hermes y aplaza el reinicio de Gateway; el proceso existente sigue ejecutando el código anterior.",
              "zh-CN": "使用 Hermes 配置的更新渠道，暂不重启 Gateway；现有进程继续运行原有代码。",
            }
          : {
              en: "Use the native updater manually. Safe non-interactive updates require a clean source checkout, commit identity, and Gateway restart deferral.",
              es: "Usa el actualizador nativo manualmente. Una actualización no interactiva segura requiere que el directorio de código fuente no tenga cambios sin confirmar, que el commit actual sea identificable y que se permita aplazar el reinicio de Gateway.",
              "zh-CN":
                "请手动使用原生更新器。安全的非交互更新要求源码目录无未提交修改、可识别当前提交，并支持推迟 Gateway 重启。",
            },
        message: canUpdate
          ? "Uses Hermes's configured update channel. Gateway restarts are deferred; existing processes keep their running code."
          : "Use the native updater manually. Safe non-interactive updates require a clean source checkout, commit identity, and Gateway restart deferral.",
      };
    },
    async update() {
      setHermesInstallStage("update", "installing");
      try {
        await runInstallationCommand(
          executable,
          ["update", "--yes", "--no-gateway-restart"],
          environment,
          300_000,
        );
      } finally {
        activeInstallProgress = undefined;
      }
    },
  });
}

const HERMES_INSTALL_SH_URL = "https://hermes-agent.nousresearch.com/install.sh";
const HERMES_INSTALL_PS1_URL = "https://hermes-agent.nousresearch.com/install.ps1";
const HERMES_REPO_URL = "https://github.com/NousResearch/hermes-agent.git";

/**
 * Installs Hermes non-interactively using its official installer, skipping optional heavy
 * browser/computer-use packages and pre-cloning the latest release shallowly on POSIX to avoid
 * multi-hundred-MB full-history clone timeouts.
 */
export function createHermesInstaller(environment: NodeJS.ProcessEnv): () => Promise<void> {
  return async () => {
    if (!["darwin", "linux", "win32"].includes(process.platform)) {
      throw new Error("Unsupported installation platform");
    }
    const windows = process.platform === "win32";
    const env = { ...process.env, ...environment };

    activeInstallProgress = undefined;
    setHermesInstallStage("install", "checking");
    try {
      if (!windows) {
        const home = env.HOME || os.homedir();
        const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");
        const targetDir = path.join(hermesHome, "hermes-agent");
        const exists = await stat(targetDir).then(
          () => true,
          () => false,
        );
        const validCheckout =
          exists &&
          (await stat(path.join(targetDir, "pyproject.toml")).then(
            () => true,
            () => false,
          ));
        if (exists && !validCheckout) {
          await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (!validCheckout) {
          try {
            const tags = await runInstallationCommand(
              "git",
              ["ls-remote", "--tags", "--refs", "--sort=-v:refname", HERMES_REPO_URL, "v*"],
              env,
              30_000,
            );
            const latestTag = tags
              .split(/\r?\n/u)
              .map((line) =>
                line
                  .split("\t")[1]
                  ?.replace(/^refs\/tags\//u, "")
                  .trim(),
              )
              .find((tag) => Boolean(tag && /^v\d+\.\d+\.\d+$/u.test(tag)));
            if (latestTag) {
              setHermesInstallStage("install", "cloning");
              await runInstallationCommand(
                "git",
                [
                  "-c",
                  "http.postBuffer=524288000",
                  "clone",
                  "--depth",
                  "1",
                  "--branch",
                  latestTag,
                  HERMES_REPO_URL,
                  targetDir,
                ],
                env,
                420_000,
              );
            }
          } catch {
            // Fall back to install.sh's built-in clone if shallow pre-clone is unavailable.
            await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }

      setHermesInstallStage("install", "installing");
      const url = windows ? HERMES_INSTALL_PS1_URL : HERMES_INSTALL_SH_URL;
      const script = await fetchInstallationText(url);
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-hermes-installer-"));
      try {
        const file = path.join(directory, windows ? "install.ps1" : "install.sh");
        await writeFile(file, script, { mode: 0o600 });
        await runStreamingCommand(
          windows ? "powershell.exe" : "bash",
          windows
            ? [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                file,
                "-NonInteractive",
                "-NoGatewayService",
                "-SkipBrowser",
                "-SkipComputerUse",
              ]
            : [
                file,
                "--non-interactive",
                "--no-gateway-service",
                "--skip-browser",
                "--skip-computer-use",
              ],
          env,
          600_000,
          (chunk) => parseInstallerScriptStage("install", chunk),
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } finally {
      activeInstallProgress = undefined;
    }
  };
}
