import { randomUUID } from "node:crypto";
import {
  createHarnessInstaller,
  fetchInstallationText,
  installationVersion,
  newerInstallationVersion,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
} from "@codexhost/harness-discovery";
import {
  OFFICIAL_CODEX_MINIMUM_VERSION,
  OFFICIAL_CODEX_NPM_PACKAGE,
  codexInstallationParamsSchema,
  codexInstallationStateSchema,
  codexInstallationTaskParamsSchema,
  codexStatusParamsSchema,
  codexStatusResultSchema,
  type CodexInstallationState,
  type CodexInstallationTask,
  type CodexStatusResult,
} from "@codexhost/shared-contracts";
import {
  discoverOfficialCodexExecutable,
  inspectNpmCodexInstallation,
  isCodexDesktopPath,
  type OfficialCodexDiscovery,
} from "./codex-runtime/command.js";
import type { OfficialRuntimeScope } from "./codex-runtime/official-runtime-scope.js";
import { OfficialAdmissionError } from "./codex-runtime/official-work-gate.js";
import type { OfficialCodexRuntimeControl } from "./native-account-host.js";

const STATUS_CACHE_TTL_MS = 15_000;
const LATEST_VERSION_CACHE_TTL_MS = 5 * 60_000;

export class CodexEngineError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "CodexEngineError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const trimmed = raw.trim();
  return (trimmed || fallback).slice(0, 2048);
}

function hasNpmExecutable(environment: NodeJS.ProcessEnv): boolean {
  const env = withNodeRuntimeOnPath(environment);
  return Boolean(
    resolveHarnessExecutable(
      {
        id: "npm",
        command: "npm",
        installRoots: {
          posix: [
            "~/.npm-global/bin",
            "~/.local/bin",
            VERSION_MANAGER_ROOTS,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
          ],
          windows: [
            "${APPDATA}/npm",
            VERSION_MANAGER_ROOTS,
            "${ProgramFiles}/nodejs",
            "${LOCALAPPDATA}/Programs/nodejs",
          ],
        },
      },
      { environment: env },
    ),
  );
}

async function defaultFetchLatestCodexVersion(): Promise<string> {
  const payload = JSON.parse(
    await fetchInstallationText(
      `https://registry.npmjs.org/${encodeURIComponent(OFFICIAL_CODEX_NPM_PACKAGE)}/latest`,
    ),
  ) as { version?: unknown };
  return installationVersion(payload.version);
}

async function defaultInstallNpmCodex(environment: NodeJS.ProcessEnv): Promise<void> {
  const installer = createHarnessInstaller(environment, {
    npm: `${OFFICIAL_CODEX_NPM_PACKAGE}@latest`,
  });
  await installer();
}

export interface CodexEngineControllerOptions {
  readonly officialRuntimeScope: OfficialRuntimeScope;
  readonly environment: () => NodeJS.ProcessEnv;
  readonly runtimeControl?: OfficialCodexRuntimeControl;
  readonly stockCodexPath?: () => string;
  readonly discover?: typeof discoverOfficialCodexExecutable;
  readonly inspectNpm?: typeof inspectNpmCodexInstallation;
  readonly fetchLatestVersion?: () => Promise<string>;
  readonly installNpmCodex?: (environment: NodeJS.ProcessEnv) => Promise<void>;
  readonly hasNpm?: (environment: NodeJS.ProcessEnv) => boolean;
}

export class CodexEngineController {
  readonly #options: CodexEngineControllerOptions;
  readonly #discover: typeof discoverOfficialCodexExecutable;
  readonly #inspectNpm: typeof inspectNpmCodexInstallation;
  readonly #fetchLatestVersion: () => Promise<string>;
  readonly #installNpmCodex: (environment: NodeJS.ProcessEnv) => Promise<void>;
  readonly #hasNpm: (environment: NodeJS.ProcessEnv) => boolean;

  #cachedStatus:
    | {
        result: CodexStatusResult;
        discovery: OfficialCodexDiscovery;
        startupStockCodexPath: string;
        expiresAt: number;
      }
    | undefined;
  #cachedLatest: { version: string; expiresAt: number } | undefined;
  #inFlightStatus:
    Promise<{ result: CodexStatusResult; discovery: OfficialCodexDiscovery }> | undefined;
  #inFlightMutation: Promise<CodexInstallationState> | undefined;

  constructor(options: CodexEngineControllerOptions) {
    this.#options = options;
    this.#discover = options.discover ?? discoverOfficialCodexExecutable;
    this.#inspectNpm = options.inspectNpm ?? inspectNpmCodexInstallation;
    this.#fetchLatestVersion = options.fetchLatestVersion ?? defaultFetchLatestCodexVersion;
    this.#installNpmCodex = options.installNpmCodex ?? defaultInstallNpmCodex;
    this.#hasNpm = options.hasNpm ?? hasNpmExecutable;
  }

  invalidate(): void {
    this.#cachedStatus = undefined;
    this.#cachedLatest = undefined;
  }

  async status(params: unknown = {}): Promise<CodexStatusResult> {
    const parsed = codexStatusParamsSchema.safeParse(params ?? {});
    if (!parsed.success) {
      throw new CodexEngineError(-32602, "Invalid Codex status request");
    }
    const refresh = parsed.data.refresh === true;
    if (refresh) {
      this.invalidate();
    }
    const { result } = await this.#inspectStatus(refresh);
    return result;
  }

  async installation(params: unknown): Promise<CodexInstallationState> {
    const parsed = codexInstallationParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new CodexEngineError(-32602, "Invalid Codex installation request");
    }
    const { action } = parsed.data;
    if (this.#inFlightMutation) return this.#inFlightMutation;
    if (action === "check") {
      return this.#checkInstallation(false);
    }
    const mutation = (action === "install" ? this.#install() : this.#update()).finally(() => {
      if (this.#inFlightMutation === mutation) this.#inFlightMutation = undefined;
    });
    this.#inFlightMutation = mutation;
    return mutation;
  }

  #currentStartup(): {
    stockCodexPath: string;
    fromDesktop: boolean;
    environment: NodeJS.ProcessEnv;
  } {
    if (this.#options.runtimeControl) {
      return this.#options.runtimeControl.currentStartup();
    }
    const stockCodexPath = this.#options.stockCodexPath?.() ?? "";
    return {
      stockCodexPath,
      fromDesktop: isCodexDesktopPath(stockCodexPath),
      environment: this.#options.environment(),
    };
  }

  async #inspectStatus(
    refresh: boolean,
  ): Promise<{ result: CodexStatusResult; discovery: OfficialCodexDiscovery }> {
    const scope = this.#options.officialRuntimeScope;
    const now = Date.now();
    const initialStartup = this.#currentStartup();
    if (
      !refresh &&
      this.#cachedStatus &&
      this.#cachedStatus.expiresAt > now &&
      this.#cachedStatus.startupStockCodexPath === initialStartup.stockCodexPath
    ) {
      return {
        discovery: this.#cachedStatus.discovery,
        result: codexStatusResultSchema.parse({
          ...this.#cachedStatus.result,
          running: scope.owner.running,
          hasActiveWork: scope.owner.hasActiveWork,
        }),
      };
    }
    if (!refresh && this.#inFlightStatus) return this.#inFlightStatus;

    const run = (async () => {
      const startup = this.#currentStartup();
      const discovery = await this.#discover(startup.stockCodexPath, startup.environment, {
        fromDesktop: startup.fromDesktop,
        verifyExplicitExecutable: true,
        inspectNpm: this.#inspectNpm,
      });

      if (
        discovery.executablePath &&
        (!startup.fromDesktop || discovery.executablePath !== startup.stockCodexPath) &&
        this.#options.runtimeControl
      ) {
        await this.#options.runtimeControl.applyDiscoveredExecutable(discovery.executablePath, {
          ...(discovery.source === "desktop" ? { fromDesktop: true } : {}),
          expectedPath: startup.stockCodexPath,
        });
      } else if (
        !discovery.executablePath &&
        startup.stockCodexPath &&
        this.#options.runtimeControl
      ) {
        await this.#options.runtimeControl.applyDiscoveredExecutable("", {
          expectedPath: startup.stockCodexPath,
        });
      }

      if (!discovery.executablePath) {
        const result = codexStatusResultSchema.parse({
          status: discovery.rejectedCandidate?.reason === "outdated" ? "outdated" : "notInstalled",
          source: discovery.source,
          installChannel: discovery.installChannel,
          executablePath: null,
          version: discovery.version,
          minimumVersion: OFFICIAL_CODEX_MINIMUM_VERSION,
          rejectedCandidate: discovery.rejectedCandidate,
          running: scope.owner.running,
          hasActiveWork: scope.owner.hasActiveWork,
          errorMessage: null,
        });
        this.#cachedStatus = {
          result,
          discovery,
          startupStockCodexPath: this.#currentStartup().stockCodexPath,
          expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
        };
        return { result, discovery };
      }

      // Lightweight binary discovery succeeded; probe live health/auth via official app-server.
      let statusKind: CodexStatusResult["status"] = "ready";
      let errorMessage: string | null = null;
      try {
        if (!scope.owner.running && !scope.closed) {
          await scope.start();
        }
        if (scope.owner.running) {
          try {
            const response = await scope.owner.controlRequest("account/read", {
              refreshToken: false,
            });
            if (isRecord(response.error)) {
              statusKind = "error";
              errorMessage = sanitizeErrorMessage(
                response.error.message,
                "Official Codex health check failed",
              );
            } else if (
              isRecord(response.result) &&
              response.result.requiresOpenaiAuth === true &&
              response.result.account === null
            ) {
              statusKind = "authenticationRequired";
            } else {
              statusKind = "ready";
            }
          } catch (error) {
            // Standalone scopes without a management reader still report running readiness.
            if (!(error instanceof OfficialAdmissionError && scope.owner.running)) {
              statusKind = "error";
              errorMessage = sanitizeErrorMessage(error, "Official Codex health check failed");
            }
          }
        }
      } catch (error) {
        statusKind = "error";
        errorMessage = sanitizeErrorMessage(error, "Could not start official Codex");
      }

      const result = codexStatusResultSchema.parse({
        status: statusKind,
        source: discovery.source,
        installChannel: discovery.installChannel,
        executablePath: discovery.executablePath,
        version: discovery.version,
        minimumVersion: OFFICIAL_CODEX_MINIMUM_VERSION,
        rejectedCandidate: discovery.rejectedCandidate,
        running: scope.owner.running,
        hasActiveWork: scope.owner.hasActiveWork,
        errorMessage,
      });
      this.#cachedStatus = {
        result,
        discovery,
        startupStockCodexPath: this.#currentStartup().stockCodexPath,
        expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
      };
      return { result, discovery };
    })();

    this.#inFlightStatus = run;
    try {
      return await run;
    } finally {
      if (this.#inFlightStatus === run) this.#inFlightStatus = undefined;
    }
  }

  async #resolveLatestVersion(force = false): Promise<{ version: string; unknown: boolean }> {
    const now = Date.now();
    if (!force && this.#cachedLatest && this.#cachedLatest.expiresAt > now) {
      return { version: this.#cachedLatest.version, unknown: false };
    }
    try {
      const version = installationVersion(await this.#fetchLatestVersion());
      this.#cachedLatest = { version, expiresAt: Date.now() + LATEST_VERSION_CACHE_TTL_MS };
      return { version, unknown: false };
    } catch {
      return { version: "Unknown", unknown: true };
    }
  }

  async #buildInstallationState(
    status: CodexStatusResult,
    discovery: OfficialCodexDiscovery,
    latest: { version: string; unknown: boolean },
    override?: {
      reasonCode?: CodexInstallationState["reasonCode"];
      message?: string;
    },
  ): Promise<CodexInstallationState> {
    const environment = this.#currentStartup().environment;
    const currentVersion = status.version ?? status.rejectedCandidate?.version ?? null;
    const updateAvailable =
      currentVersion !== null &&
      !latest.unknown &&
      newerInstallationVersion(currentVersion, latest.version);

    let canInstall = false;
    let canUpdate = false;
    let defaultReasonCode: CodexInstallationState["reasonCode"] | undefined;

    if (status.status === "notInstalled") {
      canInstall = this.#hasNpm(environment);
      if (!canInstall) defaultReasonCode = "npmUnavailable";
    } else if (status.source === "desktop") {
      defaultReasonCode = "desktopBundled";
    } else if (status.source === "cli") {
      canUpdate = status.installChannel === "npm" && discovery.canUpdateNpm;
      if (!canUpdate) defaultReasonCode = "manualChannel";
    }

    return codexInstallationStateSchema.parse({
      currentVersion,
      latestVersion: latest.version,
      ...(latest.unknown ? { latestVersionKind: "unknown" as const } : {}),
      updateAvailable,
      canInstall,
      canUpdate,
      source: status.source,
      installChannel: status.installChannel,
      status,
      ...((override?.reasonCode ?? defaultReasonCode)
        ? { reasonCode: override?.reasonCode ?? defaultReasonCode }
        : {}),
      ...(override?.message ? { message: override.message.slice(0, 2048) } : {}),
    });
  }

  async #checkInstallation(refresh: boolean): Promise<CodexInstallationState> {
    const [{ result: status, discovery }, latest] = await Promise.all([
      this.#inspectStatus(refresh),
      this.#resolveLatestVersion(refresh),
    ]);
    return this.#buildInstallationState(status, discovery, latest);
  }

  async #install(): Promise<CodexInstallationState> {
    this.invalidate();
    const { result: beforeStatus, discovery: beforeDiscovery } = await this.#inspectStatus(true);
    const latest = await this.#resolveLatestVersion(true);
    const scope = this.#options.officialRuntimeScope;
    if (scope.owner.running && scope.owner.hasActiveWork) {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "activeWork",
        message:
          "Official Codex has an active task running. Wait for it to finish before installing.",
      });
    }
    if (beforeStatus.status !== "notInstalled") {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "alreadyInstalled",
        message: "Codex is already installed on this Host.",
      });
    }
    const environment = this.#currentStartup().environment;
    if (!this.#hasNpm(environment)) {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "npmUnavailable",
        message: "Install Node.js and npm first, or install Codex CLI manually.",
      });
    }
    try {
      await this.#installNpmCodex(environment);
    } catch (error) {
      this.invalidate();
      const { result: afterErrorStatus, discovery: afterErrorDiscovery } =
        await this.#inspectStatus(true);
      return this.#buildInstallationState(afterErrorStatus, afterErrorDiscovery, latest, {
        reasonCode: "failed",
        message: sanitizeErrorMessage(
          error,
          "Could not install @openai/codex via npm. Check network access and npm permissions.",
        ),
      });
    }
    this.invalidate();
    const { result: afterStatus, discovery: afterDiscovery } = await this.#inspectStatus(true);
    if (afterStatus.executablePath && this.#options.runtimeControl) {
      await this.#options.runtimeControl.applyDiscoveredExecutable(afterStatus.executablePath, {
        forceRestartIdle: true,
      });
    }
    const afterLatest = await this.#resolveLatestVersion(false);
    return this.#buildInstallationState(afterStatus, afterDiscovery, afterLatest, {
      reasonCode: afterStatus.executablePath ? "ok" : "failed",
      ...(afterStatus.executablePath
        ? {}
        : {
            message:
              "Installed @openai/codex, but a compatible Codex CLI (>= 0.161.0) was not detected on PATH.",
          }),
    });
  }

  async #update(): Promise<CodexInstallationState> {
    this.invalidate();
    const { result: beforeStatus, discovery: beforeDiscovery } = await this.#inspectStatus(true);
    const latest = await this.#resolveLatestVersion(true);
    const scope = this.#options.officialRuntimeScope;

    if (scope.owner.running && scope.owner.hasActiveWork) {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "activeWork",
        message:
          "Official Codex has an active task running. Wait for it to finish before updating.",
      });
    }
    if (beforeStatus.source === "desktop") {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "desktopBundled",
        message: "Codex is bundled with Codex Desktop and updates with Codex Desktop.",
      });
    }
    if (beforeStatus.status === "notInstalled") {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "notInstalled",
        message: "Codex CLI is not installed yet.",
      });
    }

    const targetExecutable =
      beforeStatus.executablePath ?? beforeStatus.rejectedCandidate?.executablePath ?? null;
    const environment = this.#currentStartup().environment;
    const npmInfo = targetExecutable
      ? await this.#inspectNpm(targetExecutable, environment, beforeDiscovery.rawCandidatePath)
      : null;

    if (beforeStatus.installChannel !== "npm" || !npmInfo?.canUpdate) {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "manualChannel",
        message: "Use the original package manager to update this Codex CLI installation.",
      });
    }

    const targetVersion = latest.unknown
      ? installationVersion(await npmInfo.latest())
      : latest.version;
    const currentVersion = beforeStatus.version ?? beforeStatus.rejectedCandidate?.version ?? null;
    if (currentVersion && !newerInstallationVersion(currentVersion, targetVersion)) {
      return this.#buildInstallationState(
        beforeStatus,
        beforeDiscovery,
        {
          version: targetVersion,
          unknown: false,
        },
        { reasonCode: "ok" },
      );
    }

    // Re-check active work right before stopping the idle backend and overwriting files.
    if (scope.owner.running && scope.owner.hasActiveWork) {
      return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
        reasonCode: "activeWork",
        message:
          "Official Codex has an active task running. Wait for it to finish before updating.",
      });
    }
    if (this.#options.runtimeControl) {
      const stopped = await this.#options.runtimeControl.stopIfIdle();
      if (!stopped.stopped) {
        return this.#buildInstallationState(beforeStatus, beforeDiscovery, latest, {
          reasonCode: "activeWork",
          message:
            "Official Codex has an active task running. Wait for it to finish before updating.",
        });
      }
    } else if (scope.owner.running) {
      await scope.stop();
    }

    try {
      await npmInfo.update(targetVersion);
    } catch (error) {
      this.invalidate();
      const { result: afterErrorStatus, discovery: afterErrorDiscovery } =
        await this.#inspectStatus(true);
      return this.#buildInstallationState(afterErrorStatus, afterErrorDiscovery, latest, {
        reasonCode: "failed",
        message: sanitizeErrorMessage(
          error,
          "Could not update @openai/codex via npm. Check network access and npm permissions.",
        ),
      });
    }

    this.invalidate();
    const { result: afterStatus, discovery: afterDiscovery } = await this.#inspectStatus(true);
    if (afterStatus.executablePath && this.#options.runtimeControl) {
      await this.#options.runtimeControl.applyDiscoveredExecutable(afterStatus.executablePath, {
        forceRestartIdle: true,
      });
    }
    return this.#buildInstallationState(
      afterStatus,
      afterDiscovery,
      { version: targetVersion, unknown: false },
      { reasonCode: "ok" },
    );
  }
}

/** Host-owned background tasks for long-running Codex CLI npm install/update operations. */
export class CodexInstallationTasks {
  readonly #tasks = new Map<string, { state: CodexInstallationTask; finishedAt?: number }>();
  readonly #active = new Map<string, string>();

  #prune(): void {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [id, task] of this.#tasks) {
      if (task.finishedAt !== undefined && task.finishedAt < cutoff) this.#tasks.delete(id);
    }
  }

  start(params: unknown, controller: CodexEngineController): CodexInstallationTask {
    const parsed = codexInstallationParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new CodexEngineError(-32602, "Invalid Codex installation request");
    }
    this.#prune();
    const key = parsed.data.action;
    const activeId = this.#active.get(key);
    const active = activeId ? this.#tasks.get(activeId) : undefined;
    if (active) return active.state;
    const taskId = randomUUID();
    const task: { state: CodexInstallationTask; finishedAt?: number } = {
      state: { taskId, status: "running" },
    };
    this.#tasks.set(taskId, task);
    this.#active.set(key, taskId);
    void controller
      .installation(parsed.data)
      .then(
        (result) => {
          task.state = { taskId, status: "succeeded", result };
        },
        (error: unknown) => {
          task.state = {
            taskId,
            status: "failed",
            error:
              error instanceof CodexEngineError
                ? { code: error.code, message: error.message }
                : {
                    code: -32077,
                    message: sanitizeErrorMessage(error, "Codex installation management failed"),
                  },
          };
        },
      )
      .finally(() => {
        task.finishedAt = Date.now();
        this.#active.delete(key);
      });
    return task.state;
  }

  status(params: unknown): CodexInstallationTask {
    const parsed = codexInstallationTaskParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new CodexEngineError(-32602, "Invalid Codex installation task request");
    }
    this.#prune();
    const task = this.#tasks.get(parsed.data.taskId);
    if (!task) {
      throw new CodexEngineError(-32079, "Codex installation task is unavailable on this Host");
    }
    return task.state;
  }
}
