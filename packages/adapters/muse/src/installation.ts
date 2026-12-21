import {
  createInstallationManager,
  fetchInstallationText,
  runInstallationCommand,
} from "@codexhost/harness-discovery";
import { resolveMuseExecutable } from "./command.js";

const DEFAULT_MUSE_CHANNEL = "muse-stable";
const MUSE_CHANNEL_BASE_URL = "https://api.meta.ai/muse-code/channels";
const MUSE_VERSION_PATTERN = /\b(\d+\.\d+\.\d+-R\d+(?:\.\d+)?)\b/;

export function parseMuseVersion(output: string): string {
  const matched = MUSE_VERSION_PATTERN.exec(output);
  if (matched?.[1]) return matched[1];
  const fallback = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  if (fallback?.[1]) return fallback[1];
  throw new Error(`Could not determine Muse Code version from output: ${output.trim()}`);
}

export function compareMuseVersions(currentVersion: string, latestVersion: string): number {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-R(\d+)(?:\.(\d+))?)?$/.exec(value.trim());
    if (!match) return null;
    return [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4] ?? "0"),
      Number(match[5] ?? "0"),
    ];
  };
  const a = parse(currentVersion);
  const b = parse(latestVersion);
  if (!a || !b) return 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

export function createMuseInstallation(environment: NodeJS.ProcessEnv, command?: string) {
  const channel = environment.MUSE_CHANNEL?.trim() || DEFAULT_MUSE_CHANNEL;
  const run = (args: string[], timeout?: number) =>
    runInstallationCommand(
      resolveMuseExecutable({ environment, ...(command ? { command } : {}) }),
      args,
      environment,
      timeout,
    );
  return createInstallationManager({
    async check() {
      const currentVersion = parseMuseVersion(await run(["--version"]));
      const manifestUrl = `${MUSE_CHANNEL_BASE_URL}/${encodeURIComponent(channel)}`;
      const payload = JSON.parse(await fetchInstallationText(manifestUrl)) as {
        version?: unknown;
      };
      const latestVersion = typeof payload.version === "string" ? payload.version.trim() : "";
      if (!latestVersion) {
        return {
          currentVersion,
          latestVersion: "Unknown",
          latestVersionKind: "unknown" as const,
          updateAvailable: false,
          canUpdate: false,
          notice: {
            en: "Could not read the latest Muse Code channel version. Update using the official installer.",
            "zh-CN": "无法读取 Muse Code 最新版本信息，请使用官方安装脚本更新。",
          },
        };
      }
      const updateAvailable = compareMuseVersions(currentVersion, latestVersion) < 0;
      return {
        currentVersion,
        latestVersion,
        updateAvailable,
        canUpdate: false,
        notice: {
          en: "Update Muse Code by rerunning the official installer (curl -fsSL https://dev.meta.ai/install.sh | bash or irm https://dev.meta.ai/install.ps1 | iex).",
          "zh-CN":
            "请重新运行官方安装脚本更新 Muse Code（macOS/Linux: curl -fsSL https://dev.meta.ai/install.sh | bash；Windows: irm https://dev.meta.ai/install.ps1 | iex）。",
        },
      };
    },
    async update() {
      throw new Error(
        "Automatic in-place update is not supported for Muse Code; rerun the official installer.",
      );
    },
  });
}
