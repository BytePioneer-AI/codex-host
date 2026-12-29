import type { HarnessAdapter } from "@codexhost/harness-adapter";
import {
  readInstallationCommandError,
  readInstallationDiagnosticError,
  sanitizeInstallationOutput,
} from "@codexhost/harness-discovery";
import {
  harnessInstallationErrorDetailsSchema,
  harnessInstallationParamsSchema,
  harnessInstallationStateSchema,
  type HarnessInstallationErrorDetails,
  type HarnessInstallationErrorKind,
  type HarnessInstallationState,
} from "@codexhost/shared-contracts";

export class HarnessInstallationError extends Error {
  readonly details?: HarnessInstallationErrorDetails;

  constructor(
    readonly code: number,
    message: string,
    details?: HarnessInstallationErrorDetails,
  ) {
    super(message);
    this.name = "HarnessInstallationError";
    if (details) {
      const parsed = harnessInstallationErrorDetailsSchema.safeParse(details);
      if (
        parsed.success &&
        (parsed.data.reason !== undefined ||
          parsed.data.detail !== undefined ||
          parsed.data.manualUpdateCommand !== undefined)
      ) {
        this.details = parsed.data;
      }
    }
  }
}

export interface HandleHarnessInstallationOptions {
  /** Override diagnostic log sink (defaults to Host stderr, captured by runtime-log). */
  readonly log?: (line: string) => void;
}

function defaultLogLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs >= 60_000 && timeoutMs % 60_000 === 0) {
    return `${String(timeoutMs / 60_000)}m`;
  }
  return `${String(Math.max(1, Math.round(timeoutMs / 1_000)))}s`;
}

function classifyInstallationFailure(
  error: unknown,
  durationMs: number,
): {
  readonly details?: HarnessInstallationErrorDetails;
  readonly logPayload: Record<string, unknown>;
} {
  const commandError = readInstallationCommandError(error);
  if (commandError) {
    const reason: HarnessInstallationErrorKind = commandError.timedOut
      ? "timeout"
      : commandError.spawnErrorCode === "ENOENT"
        ? "not_installed"
        : "command_failed";
    const summaryParts: string[] = [];
    if (commandError.timedOut) {
      summaryParts.push(
        `Timed out after ${formatTimeoutDuration(commandError.timeoutMs)}${commandError.signal ? ` (${commandError.signal})` : ""}`,
      );
    } else if (commandError.spawnErrorCode === "ENOENT") {
      summaryParts.push("Executable not found (ENOENT)");
    } else if (commandError.exitCode !== null) {
      summaryParts.push(`Exit code ${String(commandError.exitCode)}`);
    } else if (commandError.signal) {
      summaryParts.push(`Terminated by ${commandError.signal}`);
    } else if (commandError.spawnErrorCode) {
      summaryParts.push(`Spawn error (${commandError.spawnErrorCode})`);
    }
    const outputSnippet = commandError.stderrSummary ?? commandError.stdoutSummary;
    if (outputSnippet) {
      summaryParts.push(outputSnippet);
    }
    const detail = summaryParts.join(": ").slice(0, 1024) || undefined;
    const details: HarnessInstallationErrorDetails = {
      reason,
      ...(detail ? { detail } : {}),
      ...(commandError.commandText
        ? { manualUpdateCommand: commandError.commandText.slice(0, 512) }
        : {}),
    };
    return {
      details,
      logPayload: {
        reason,
        durationMs: commandError.durationMs || durationMs,
        timedOut: commandError.timedOut,
        timeoutMs: commandError.timeoutMs,
        exitCode: commandError.exitCode,
        signal: commandError.signal,
        ...(commandError.spawnErrorCode ? { spawnErrorCode: commandError.spawnErrorCode } : {}),
        ...(commandError.commandText ? { command: commandError.commandText } : {}),
        ...(commandError.stderrLog ? { stderr: commandError.stderrLog } : {}),
      },
    };
  }

  const diagnosticError = readInstallationDiagnosticError(error);
  if (diagnosticError) {
    const detail = diagnosticError.detail
      ? sanitizeInstallationOutput(diagnosticError.detail)
      : undefined;
    const details: HarnessInstallationErrorDetails = {
      reason: diagnosticError.reason,
      ...(detail ? { detail } : {}),
      ...(diagnosticError.manualUpdateCommand
        ? { manualUpdateCommand: diagnosticError.manualUpdateCommand.slice(0, 512) }
        : {}),
    };
    return {
      details,
      logPayload: {
        reason: diagnosticError.reason,
        durationMs,
        ...(diagnosticError.manualUpdateCommand
          ? { command: diagnosticError.manualUpdateCommand }
          : {}),
        ...(detail ? { detail } : {}),
      },
    };
  }

  // Arbitrary plugin exceptions may carry native tokens or secrets; never echo their raw message to clients.
  const errorCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const isNotInstalled = errorCode === "ENOENT" || errorCode === "notInstalled";
  const sanitizedLogMessage = sanitizeInstallationOutput(
    error instanceof Error ? error.message : String(error ?? ""),
    { maxLines: 6, maxChars: 512 },
  );
  return {
    ...(isNotInstalled ? { details: { reason: "not_installed" as const } } : {}),
    logPayload: {
      reason: isNotInstalled ? "not_installed" : "unknown",
      durationMs,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(errorCode ? { errorCode } : {}),
      ...(sanitizedLogMessage ? { message: sanitizedLogMessage } : {}),
    },
  };
}

export const HARNESS_INSTALLATION_CHECK_TTL_MS = 5 * 60_000;
const MAX_CACHED_INSTALLATION_CHECKS = 64;

interface AdapterCheckCacheState {
  generation: number;
  inFlight?: {
    readonly globalGeneration: number;
    readonly generation: number;
    readonly promise: Promise<HarnessInstallationState>;
  };
}

interface CachedCheckEntry {
  readonly adapter: HarnessAdapter;
  readonly globalGeneration: number;
  readonly generation: number;
  readonly state: HarnessInstallationState;
  readonly expiresAt: number;
}

const installing = new WeakMap<HarnessAdapter, Promise<HarnessInstallationState>>();
const adapterCheckStates = new WeakMap<HarnessAdapter, AdapterCheckCacheState>();
const cachedChecksByHarnessId = new Map<string, CachedCheckEntry>();
let globalCacheGeneration = 0;

function stateForAdapter(adapter: HarnessAdapter): AdapterCheckCacheState {
  let state = adapterCheckStates.get(adapter);
  if (!state) {
    state = { generation: 0 };
    adapterCheckStates.set(adapter, state);
  }
  return state;
}

function readCachedCheck(
  harnessId: string,
  adapter: HarnessAdapter,
  now = Date.now(),
): HarnessInstallationState | undefined {
  const cached = cachedChecksByHarnessId.get(harnessId);
  if (!cached) return undefined;
  const adapterState = adapterCheckStates.get(adapter);
  if (
    cached.adapter !== adapter ||
    cached.globalGeneration !== globalCacheGeneration ||
    cached.generation !== (adapterState?.generation ?? 0) ||
    cached.expiresAt <= now
  ) {
    cachedChecksByHarnessId.delete(harnessId);
    return undefined;
  }
  cachedChecksByHarnessId.delete(harnessId);
  cachedChecksByHarnessId.set(harnessId, cached);
  return cached.state;
}

function writeCachedCheck(
  harnessId: string,
  adapter: HarnessAdapter,
  globalGeneration: number,
  generation: number,
  state: HarnessInstallationState,
  now = Date.now(),
): void {
  const currentGeneration = stateForAdapter(adapter).generation;
  if (globalGeneration !== globalCacheGeneration || generation !== currentGeneration) return;
  cachedChecksByHarnessId.delete(harnessId);
  cachedChecksByHarnessId.set(harnessId, {
    adapter,
    globalGeneration,
    generation,
    state,
    expiresAt: now + HARNESS_INSTALLATION_CHECK_TTL_MS,
  });
  while (cachedChecksByHarnessId.size > MAX_CACHED_INSTALLATION_CHECKS) {
    const oldest = cachedChecksByHarnessId.keys().next();
    if (oldest.done) break;
    cachedChecksByHarnessId.delete(oldest.value);
  }
}

/** Invalidate cached Harness installation check results (single plugin or all). */
export function invalidateHarnessInstallationCache(
  harnessId?: string,
  adapter?: HarnessAdapter,
): void {
  if (adapter) {
    const state = stateForAdapter(adapter);
    state.generation += 1;
    delete state.inFlight;
  }
  if (harnessId === undefined) {
    globalCacheGeneration += 1;
    cachedChecksByHarnessId.clear();
    return;
  }
  const existing = cachedChecksByHarnessId.get(harnessId);
  if (existing && !adapter) {
    const state = stateForAdapter(existing.adapter);
    state.generation += 1;
    delete state.inFlight;
  }
  cachedChecksByHarnessId.delete(harnessId);
}

/** Public plugin capability only. The Renderer cannot supply commands, URLs or paths. */
export async function handleHarnessInstallation(
  params: unknown,
  adapters: ReadonlyMap<string, HarnessAdapter>,
  options?: HandleHarnessInstallationOptions,
): Promise<HarnessInstallationState> {
  const parsed = harnessInstallationParamsSchema.safeParse(params);
  if (!parsed.success)
    throw new HarnessInstallationError(-32602, "Invalid Harness installation request");
  const { harnessId, action, confirmedVersion } = parsed.data;
  const adapter = adapters.get(harnessId);
  if (!adapter?.installation)
    throw new HarnessInstallationError(
      -32078,
      "Harness version management is unavailable on this Host",
    );
  const install = adapter.install?.bind(adapter);
  const installation = adapter.installation.bind(adapter);
  if (action === "install" && !install)
    throw new HarnessInstallationError(
      -32078,
      "Automatic installation is unavailable on this Host. Use the official installation guide.",
    );
  const startedAt = Date.now();
  const log = options?.log ?? defaultLogLine;
  try {
    const pending = installing.get(adapter);
    if (pending) return await pending;
    if (action === "check") {
      const cached = readCachedCheck(harnessId, adapter);
      if (cached) return cached;
      const checkState = stateForAdapter(adapter);
      if (
        checkState.inFlight?.globalGeneration === globalCacheGeneration &&
        checkState.inFlight.generation === checkState.generation
      ) {
        return await checkState.inFlight.promise;
      }
      const globalGeneration = globalCacheGeneration;
      const generation = checkState.generation;
      const checkPromise = (async () => {
        const raw = await (confirmedVersion === undefined
          ? installation("check")
          : installation("check", confirmedVersion));
        const validated = harnessInstallationStateSchema.parse(raw);
        if (adapters.get(harnessId) === adapter)
          writeCachedCheck(harnessId, adapter, globalGeneration, generation, validated);
        return validated;
      })();
      checkState.inFlight = { globalGeneration, generation, promise: checkPromise };
      try {
        return await checkPromise;
      } finally {
        if (checkState.inFlight?.promise === checkPromise) {
          delete checkState.inFlight;
        }
      }
    }
    invalidateHarnessInstallationCache(harnessId, adapter);
    if (action === "install") {
      const operation = (async () => {
        // Never overwrite an existing or merely unauthenticated installation.
        const inspection = await adapter.inspect({ refresh: true });
        if (inspection.status !== "notInstalled")
          throw new Error("Harness is already installed or its state is uncertain");
        if (!install || adapters.get(harnessId) !== adapter)
          throw new Error("Installation capability unavailable");
        await install();
        return harnessInstallationStateSchema.parse(await installation("check"));
      })();
      installing.set(adapter, operation);
      try {
        return await operation;
      } finally {
        installing.delete(adapter);
        invalidateHarnessInstallationCache(harnessId, adapter);
      }
    }
    try {
      return harnessInstallationStateSchema.parse(
        await (confirmedVersion === undefined
          ? installation(action)
          : installation(action, confirmedVersion)),
      );
    } finally {
      invalidateHarnessInstallationCache(harnessId, adapter);
    }
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const { details, logPayload } = classifyInstallationFailure(error, durationMs);
    if (action !== "check" || details?.reason !== undefined) {
      log(
        `codexhost harness installation ${action} failed: ${JSON.stringify({
          harnessId,
          action,
          ...logPayload,
        })}`,
      );
    }
    const baseMessage =
      action === "install"
        ? "Harness installation failed or its CLI version could not be confirmed. Check network access, prerequisites and installation permissions in the official guide, then diagnose the connection before retrying."
        : action === "update"
          ? details?.reason === "timeout"
            ? "An update command timed out. Check the native installation or update manually in your terminal."
            : details?.reason === "not_installed"
              ? "Harness CLI is not installed or could not be found."
              : details?.reason === "version_unconfirmed"
                ? "Harness update finished, but the new version could not be confirmed. Check the native installation or update manually."
                : "Harness update failed or its new version could not be confirmed. Check the native installation and check for updates again."
          : "Could not check Harness versions. Check the native installation and retry.";
    // Native output may include credentials or paths. Forward only explicitly sanitized details.
    throw new HarnessInstallationError(-32077, baseMessage, details);
  }
}
