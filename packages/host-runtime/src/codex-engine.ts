import { randomUUID } from "node:crypto";
import {
  createHarnessInstaller,
  fetchInstallationText,
  installationVersion,
  newerInstallationVersion,
  readInstallationCommandError,
  readInstallationDiagnosticError,
  resolveHarnessExecutable,
  sanitizeInstallationOutput,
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
  type HarnessInstallationErrorKind,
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

const DEFAULT_CODEX_MANUAL_UPDATE_COMMAND = `npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest`;

function classifyCodexMutationError(
  error: unknown,
  action: "install" | "update",
  fallbackCommand: string,
): {
  readonly errorReason?: HarnessInstallationErrorKind;
  readonly errorDetail?: string;
  readonly manualUpdateCommand: string;
  readonly logPayload: Record<string, unknown>;
} {
  const commandError = readInstallationCommandError(error);
  if (commandError) {
    const errorReason: HarnessInstallationErrorKind = commandError.timedOut
      ? "timeout"
      : commandError.spawnErrorCode === "ENOENT"
        ? "not_installed"
        : "command_failed";
    const parts: string[] = [];
    if (commandError.timedOut) {
      const duration =
        commandError.timeoutMs >= 60_000 && commandError.timeoutMs % 60_000 === 0
          ? `${String(commandError.timeoutMs / 60_000)}m`
          : `${String(Math.max(1, Math.round(commandError.timeoutMs / 1_000)))}s`;
      parts.push(
        `Timed out after ${duration}${commandError.signal ? ` (${commandError.signal})` : ""}`,
      );
    } else if (commandError.spawnErrorCode === "ENOENT") {
      parts.push("Executable not found (ENOENT)");
    } else if (commandError.exitCode !== null) {
      parts.push(`Exit code ${String(commandError.exitCode)}`);
    } else if (commandError.signal) {
      parts.push(`Terminated by ${commandError.signal}`);
    }
    const snippet = commandError.stderrSummary ?? commandError.stdoutSummary;
    if (snippet) parts.push(snippet);
    return {
      errorReason,
      ...(parts.length > 0 ? { errorDetail: parts.join(": ").slice(0, 1024) } : {}),
      manualUpdateCommand: commandError.commandText ?? fallbackCommand,
      logPayload: {
        action,
        reason: errorReason,
        durationMs: commandError.durationMs,
        exitCode: commandError.exitCode,
        signal: commandError.signal,
        command: commandError.commandText ?? fallbackCommand,
        ...(commandError.stderrLog ? { stderr: commandError.stderrLog } : {}),
      },
    };
  }
  const diagnosticError = readInstallationDiagnosticError(error);
  if (diagnosticError) {
    const errorDetail = diagnosticError.detail
      ? sanitizeInstallationOutput(diagnosticError.detail)
      : undefined;
    return {
      errorReason: diagnosticError.reason,
      ...(errorDetail ? { errorDetail } : {}),
      manualUpdateCommand: diagnosticError.manualUpdateCommand ?? fallbackCommand,
      logPayload: {
        action,
        reason: diagnosticError.reason,
        command: diagnosticError.manualUpdateCommand ?? fallbackCommand,
      },
    };
  }
  const sanitized = sanitizeInstallationOutput(
    error instanceof Error ? error.message : String(error ?? ""),
  );
  return {
    errorReason: "command_failed",
    manualUpdateCommand: fallbackCommand,
    logPayload: {
      action,
      reason: "command_failed",
      command: fallbackCommand,
      ...(sanitized ? { message: sanitized } : {}),
    },
  };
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
  readonly log?: (line: string) => void;
}

type CodexStartup = ReturnType<OfficialCodexRuntimeControl["currentStartup"]>;
type StatusInspection = { result: CodexStatusResult; discovery: OfficialCodexDiscovery };

export class CodexEngineController {
  readonly #options: CodexEngineControllerOptions;
  readonly #discover: typeof discoverOfficialCodexExecutable;
  readonly #inspectNpm: typeof inspectNpmCodexInstallation;
  readonly #fetchLatestVersion: () => Promise<string>;
  readonly #installNpmCodex: (environment: NodeJS.ProcessEnv) => Promise<void>;
  readonly #hasNpm: (environment: NodeJS.ProcessEnv) => boolean;

  #cachedStatus: (StatusInspection & { key: number | string; expiresAt: number }) | undefined;
  #cachedLatest: { version: string; expiresAt: number } | undefined;
  #inFlightStatus: { key: number | string; run: Promise<StatusInspection> } | undefined;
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
    this.#inFlightStatus = undefined;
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

  #currentStartup(): CodexStartup {
    if (this.#options.runtimeControl) {
      return this.#options.runtimeControl.currentStartup();
    }
    const stockCodexPath = this.#options.stockCodexPath?.() ?? "";
    return {
      revision: 0,
      stockCodexPath,
      fromDesktop: isCodexDesktopPath(stockCodexPath),
      environment: this.#options.environment(),
    };
  }

  #statusKey(startup: CodexStartup): number | string {
    return this.#options.runtimeControl ? startup.revision : startup.stockCodexPath;
  }

  async #inspectStatus(
    refresh: boolean,
    { forceRestartIdle = false, retry = true } = {},
  ): Promise<StatusInspection> {
    const { officialRuntimeScope: scope, runtimeControl } = this.#options;
    const startup = this.#currentStartup();
    const key = this.#statusKey(startup);
    if (!refresh && this.#cachedStatus?.key === key && this.#cachedStatus.expiresAt > Date.now()) {
      return {
        discovery: this.#cachedStatus.discovery,
        result: codexStatusResultSchema.parse({
          ...this.#cachedStatus.result,
          running: scope.owner.running,
          hasActiveWork: scope.owner.hasActiveWork,
        }),
      };
    }
    if (!refresh && this.#inFlightStatus?.key === key) return this.#inFlightStatus.run;

    const run = this.#discover(startup.stockCodexPath, startup.environment, {
      fromDesktop: startup.fromDesktop,
      verifyExplicitExecutable: true,
      inspectNpm: this.#inspectNpm,
    }).then(async (discovery): Promise<StatusInspection> => {
      let resultKey = key;
      let cacheable = true;
      const isCurrent = () =>
        this.#inFlightStatus?.run === run && resultKey === this.#statusKey(this.#currentStartup());
      const nextPath = discovery.executablePath ?? "";
      if (
        runtimeControl &&
        (nextPath !== startup.stockCodexPath ||
          (nextPath && (!startup.fromDesktop || forceRestartIdle))) &&
        this.#inFlightStatus?.run === run
      ) {
        const update = await runtimeControl.applyDiscoveredExecutable(nextPath, {
          expectedRevision: startup.revision,
          fromDesktop: discovery.source === "desktop",
          ...(forceRestartIdle && nextPath ? { forceRestartIdle: true } : {}),
        });
        // Only this probe's own commit can transfer its result to a new startup revision.
        if (update.applied) resultKey = update.revision;
        else cacheable = false;
      }

      // A reconnect, recovery or explicit refresh can supersede either asynchronous probe.
      // Reuse the newer result or retry once, without repeating an install's forced restart.
      if (retry && !isCurrent()) return this.#inspectStatus(false, { retry: false });
      const health = discovery.executablePath
        ? await this.#probeHealth()
        : {
            status:
              discovery.rejectedCandidate?.reason === "outdated" ? "outdated" : "notInstalled",
            errorMessage: null,
          };
      const result = codexStatusResultSchema.parse({
        ...health,
        source: discovery.source,
        installChannel: discovery.installChannel,
        executablePath: discovery.executablePath,
        version: discovery.version,
        minimumVersion: OFFICIAL_CODEX_MINIMUM_VERSION,
        rejectedCandidate: discovery.rejectedCandidate,
        running: scope.owner.running,
        hasActiveWork: scope.owner.hasActiveWork,
      });
      if (!isCurrent()) {
        if (retry) return this.#inspectStatus(false, { retry: false });
      } else if (cacheable) {
        this.#cachedStatus = {
          result,
          discovery,
          key: resultKey,
          expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
        };
      }
      return { result, discovery };
    });

    this.#inFlightStatus = { key, run };
    try {
      return await run;
    } finally {
      if (this.#inFlightStatus?.run === run) this.#inFlightStatus = undefined;
    }
  }

  async #probeHealth(): Promise<Pick<CodexStatusResult, "status" | "errorMessage">> {
    const scope = this.#options.officialRuntimeScope;
    try {
      if (!scope.owner.running && !scope.closed) await scope.start();
    } catch (error) {
      return {
        status: "error",
        errorMessage: sanitizeErrorMessage(error, "Could not start official Codex"),
      };
    }
    const failure = (error: unknown) => ({
      status: "error" as const,
      errorMessage: sanitizeErrorMessage(error, "Official Codex health check failed"),
    });
    if (!scope.owner.running) return failure("Official Codex is unavailable");
    try {
      const response = await scope.owner.controlRequest("account/read", { refreshToken: false });
      if (isRecord(response.error)) return failure(response.error.message);
      if (
        isRecord(response.result) &&
        response.result.requiresOpenaiAuth === true &&
        response.result.account === null
      ) {
        return { status: "authenticationRequired", errorMessage: null };
      }
    } catch (error) {
      // Standalone scopes without a management reader still report running readiness.
      if (!(error instanceof OfficialAdmissionError && scope.owner.running)) return failure(error);
    }
    return { status: "ready", errorMessage: null };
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
      errorReason?: HarnessInstallationErrorKind;
      errorDetail?: string;
      manualUpdateCommand?: string;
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
      ...(override?.errorReason ? { errorReason: override.errorReason } : {}),
      ...(override?.errorDetail ? { errorDetail: override.errorDetail.slice(0, 1024) } : {}),
      ...(override?.manualUpdateCommand
        ? { manualUpdateCommand: override.manualUpdateCommand.slice(0, 512) }
        : {}),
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
      const classified = classifyCodexMutationError(
        error,
        "install",
        DEFAULT_CODEX_MANUAL_UPDATE_COMMAND,
      );
      (this.#options.log ?? ((line) => process.stderr.write(`${line}\n`)))(
        `codexhost codex install failed: ${JSON.stringify(classified.logPayload)}`,
      );
      this.invalidate();
      const { result: afterErrorStatus, discovery: afterErrorDiscovery } =
        await this.#inspectStatus(true);
      return this.#buildInstallationState(afterErrorStatus, afterErrorDiscovery, latest, {
        reasonCode: "failed",
        message: sanitizeErrorMessage(
          error,
          "Could not install @openai/codex via npm. Check network access and npm permissions.",
        ),
        ...(classified.errorReason ? { errorReason: classified.errorReason } : {}),
        ...(classified.errorDetail ? { errorDetail: classified.errorDetail } : {}),
        manualUpdateCommand: classified.manualUpdateCommand,
      });
    }
    this.invalidate();
    const { result: afterStatus, discovery: afterDiscovery } = await this.#inspectStatus(true, {
      forceRestartIdle: true,
    });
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
        manualUpdateCommand:
          beforeStatus.installChannel === "homebrew"
            ? "brew upgrade --cask codex"
            : DEFAULT_CODEX_MANUAL_UPDATE_COMMAND,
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
      const classified = classifyCodexMutationError(
        error,
        "update",
        npmInfo.manualUpdateCommand ?? DEFAULT_CODEX_MANUAL_UPDATE_COMMAND,
      );
      (this.#options.log ?? ((line) => process.stderr.write(`${line}\n`)))(
        `codexhost codex update failed: ${JSON.stringify(classified.logPayload)}`,
      );
      this.invalidate();
      const { result: afterErrorStatus, discovery: afterErrorDiscovery } =
        await this.#inspectStatus(true);
      return this.#buildInstallationState(afterErrorStatus, afterErrorDiscovery, latest, {
        reasonCode: "failed",
        message: sanitizeErrorMessage(
          error,
          "Could not update @openai/codex via npm. Check network access and npm permissions.",
        ),
        ...(classified.errorReason ? { errorReason: classified.errorReason } : {}),
        ...(classified.errorDetail ? { errorDetail: classified.errorDetail } : {}),
        manualUpdateCommand: classified.manualUpdateCommand,
      });
    }

    this.invalidate();
    const { result: afterStatus, discovery: afterDiscovery } = await this.#inspectStatus(true, {
      forceRestartIdle: true,
    });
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

  start(
    params: unknown,
    controller: CodexEngineController,
    onSettled?: (action: "check" | "install" | "update") => void,
  ): CodexInstallationTask {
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
        onSettled?.(parsed.data.action);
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
