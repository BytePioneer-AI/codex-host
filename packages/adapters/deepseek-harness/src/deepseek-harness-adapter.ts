import { DeepSeekBalanceCache, fetchDeepSeekBalances } from "./account-balance.js";
import { createDeepSeekAuth } from "./auth.js";
import { createDshUsageStatistics } from "./modern/usage-statistics.js";
import { deepSeekHarnessCommandCatalog } from "./harness-commands.js";

import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessError,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionImportCapability,
  HarnessSessionImportSource,
  HarnessWebUiAction,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  nativeSessionRefSchema,
  type DeepSeekModernSessionCandidate,
  type AccountBalanceSnapshot,
  type HarnessAccountSnapshot,
  type HarnessId,
} from "@codexhost/shared-contracts";

import { WINDOWS_ROOT_EXITED_PATTERN } from "./executable.js";
import {
  DeepSeekGenerationProbeError,
  hasDeepSeekModernAuthenticationFingerprint,
  parseDeepSeekEndpoint,
  probeDeepSeekExecutableGeneration,
  type DeepSeekExecutableGeneration,
  type ProbeDeepSeekGenerationOptions,
} from "./generation-selector.js";
import {
  ModernDeepSeekHarnessAdapter,
  type ModernDeepSeekHarnessAdapterOptions,
} from "./modern/deepseek-harness-adapter.js";
import { redactModernCredential } from "./modern/wire.js";

const DEEPSEEK_HARNESS_ID = harnessIdSchema.parse("deepseek-harness");
const EXTERNAL_MODERN_WEB_MESSAGE =
  "检测到配置的端点上已有 DeepSeek Harness Modern Web 实例，但当前 codexhost 实例没有其认证凭据。请关闭该 DSH Web 实例，然后重新运行连接诊断。\nA DeepSeek Harness Modern Web instance is listening at the configured endpoint, but this codexhost instance does not have its authentication credentials. Close that DSH Web instance, then run connection diagnostics again.";

const MAX_CLEANUP_DIAGNOSTIC_LENGTH = 400;
const REUSED_CLEANUP_FAILURE_NOTICE =
  "Reused previous unconfirmed process cleanup failure; restart the Host to probe again (沿用了上次未确认的进程清理失败，请重启 Host 后再重新探测).";
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const CLEANUP_REASON_MATCHERS: readonly (readonly [RegExp, string])[] = [
  [/did not close within cleanup bounds/u, "closeTimeout"],
  [/stage=queue/u, "taskkillQueueTimeout"],
  [/stage=taskkill/u, "taskkillTimeout"],
  [WINDOWS_ROOT_EXITED_PATTERN, "rootExited"],
  [/Windows SystemRoot is unavailable/u, "systemRootUnavailable"],
  [/exited with status (\d+)/u, "taskkillExit$1"],
  [
    /exited with status (?:128|255) \(reason=(rootNotFound|emptyOutput|unmatchedOutput)(?:[,)])/u,
    "$1",
  ],
  [/terminated with signal ([A-Za-z0-9]+)/u, "taskkillSignal$1"],
];

function probeFailureLabel(error: DeepSeekGenerationProbeError): string {
  if (error.message.includes("timed out")) return `${error.code}: timed out`;
  if (error.message.includes("bounded output limit")) return `${error.code}: output limit exceeded`;
  if (error.message.includes("piped output")) return `${error.code}: missing piped output`;
  return error.code === "cancelled" ? "cancelled" : error.code;
}

function probeCleanupReasonCodes(values: readonly unknown[]): string[] {
  const reasons = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (value instanceof AggregateError) {
      for (const item of value.errors) visit(item, depth + 1);
      return;
    }
    if (!(value instanceof Error)) return;
    const code = Reflect.get(value, "code");
    if (
      (typeof code === "string" || typeof code === "number") &&
      SAFE_ERROR_CODE_PATTERN.test(String(code))
    ) {
      reasons.add(String(code));
    }
    for (const [pattern, replacement] of CLEANUP_REASON_MATCHERS) {
      const match = pattern.exec(value.message);
      if (match) reasons.add(match[1] ? replacement.replace("$1", match[1]) : replacement);
    }
    if (value.cause !== undefined) visit(value.cause, depth + 1);
  };
  for (const value of values) visit(value, 0);
  return [...reasons];
}

function formatProbeCleanupFailure(error: DeepSeekGenerationProbeError): {
  diagnostic: string;
  message: string;
} {
  const aggregate = error.cause instanceof AggregateError ? error.cause.errors : [];
  const initial = aggregate[0];
  const probeCode = initial instanceof DeepSeekGenerationProbeError ? initial.code : undefined;
  const cleanupReasons = probeCleanupReasonCodes(aggregate.slice(1));
  const cleanupToken =
    cleanupReasons.length > 0 ? `cleanupFailed:${cleanupReasons.join(",")}` : "cleanupFailed";
  const rawDiagnostic = `${probeCode ? `probe=${probeCode}` : error.code};cleanup=${cleanupToken}`;
  const diagnostic =
    rawDiagnostic.length <= MAX_CLEANUP_DIAGNOSTIC_LENGTH
      ? rawDiagnostic
      : `${rawDiagnostic.slice(0, MAX_CLEANUP_DIAGNOSTIC_LENGTH - 3)}...`;
  const reasonSuffix = cleanupReasons.length > 0 ? ` (${cleanupReasons.join(", ")})` : "";
  const message =
    initial instanceof DeepSeekGenerationProbeError
      ? `DeepSeek Harness version probe failed (${probeFailureLabel(initial)}) and process cleanup did not complete${reasonSuffix}`
      : error.message;
  return { diagnostic, message };
}

function cleanupFailureDiagnostic(error: unknown): string {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (value instanceof AggregateError) {
      for (const item of value.errors) visit(item, depth + 1);
      return;
    }
    if (value instanceof Error) {
      parts.push(value.message);
      const diagnostic = Reflect.get(value, "diagnostic");
      if (typeof diagnostic === "string" && diagnostic) parts.push(diagnostic);
      if (value.cause !== undefined) visit(value.cause, depth + 1);
      return;
    }
    parts.push(String(value));
  };
  visit(error, 0);
  const sanitized = sanitizeDiagnosticTail(redactModernCredential(parts.join(" | ")))
    .replace(/\s+/gu, " ")
    .trim();
  return sanitized.length <= MAX_CLEANUP_DIAGNOSTIC_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_CLEANUP_DIAGNOSTIC_LENGTH - 3)}...`;
}

function isWindowsRootExitedError(error: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") return WINDOWS_ROOT_EXITED_PATTERN.test(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof AggregateError) {
      return value.errors.some((item) => visit(item, depth + 1));
    }
    if (value instanceof Error && WINDOWS_ROOT_EXITED_PATTERN.test(value.message)) return true;
    const diagnostic = Reflect.get(value, "diagnostic");
    if (typeof diagnostic === "string" && WINDOWS_ROOT_EXITED_PATTERN.test(diagnostic)) {
      return true;
    }
    const cause = Reflect.get(value, "cause");
    return cause !== undefined && visit(cause, depth + 1);
  };
  return visit(error, 0);
}
export interface DeepSeekHarnessAdapterOptions {
  readonly command?: string;
  readonly endpoint?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly authSlotsDir?: string;
  readonly startupTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly idleCloseMs?: number;
  readonly toolOutputLimit?: number;
  readonly openWebUi?: (url: URL) => Promise<void>;
}

export interface DeepSeekHarnessAdapterDependencies {
  readonly probeExecutable?: (
    options: ProbeDeepSeekGenerationOptions,
  ) => Promise<DeepSeekExecutableGeneration>;
  readonly createModernAdapter?: (
    options: ModernDeepSeekHarnessAdapterOptions,
  ) => ModernDelegateAdapter;
}

interface ModernDelegateAdapter extends HarnessAdapter {
  readonly sessionImport: HarnessSessionImportCapability;
  readonly processStopped?: boolean;
  retryClose?(): Promise<void>;
}

interface DelegateOwner {
  readonly adapter: ModernDelegateAdapter;
  readonly version: DeepSeekExecutableGeneration["version"];
  inspection: HarnessInspection;
  faultError?: HarnessError;
  closePromise?: Promise<void> | undefined;
  retire?: () => Promise<void>;
}

interface ActiveSelection {
  readonly abort: AbortController;
  readonly promise: Promise<DelegateOwner>;
}

class DelegateSelectionError extends Error {
  constructor(
    readonly harnessError: HarnessError,
    readonly source: "availability" | "startup" = "startup",
  ) {
    super(harnessError.message);
    this.name = "DelegateSelectionError";
  }
}

/** Public DeepSeek Adapter that gates the local CLI version and delegates to the managed Web. */
export class DeepSeekHarnessAdapter implements HarnessAdapter {
  readonly commandCatalog = deepSeekHarnessCommandCatalog();
  readonly normalizeStoredModelRef: NonNullable<HarnessAdapter["normalizeStoredModelRef"]> = (
    ref,
    catalog,
  ) => this.#delegate?.adapter.normalizeStoredModelRef?.(ref, catalog);
  readonly harnessId: HarnessId = DEEPSEEK_HARNESS_ID;
  readonly auth: HarnessAuthCapability;
  readonly usageStatistics: ReturnType<typeof createDshUsageStatistics>;
  readonly sessionImport = Object.freeze({
    listCandidates: () => this.#listSessionImportCandidates(),
    resolveCandidate: async (
      nativeSessionId: string,
    ): Promise<HarnessResult<HarnessSessionImportSource>> => {
      const listed = await this.#listSessionImportCandidates();
      if (!listed.ok) return listed;
      const candidate = listed.value.find((entry) => entry.nativeSessionId === nativeSessionId);
      if (!candidate)
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "DeepSeek Session is no longer available",
            retryable: false,
          },
        };
      return {
        ok: true,
        value: {
          candidate,
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: this.harnessId,
            nativeSessionId,
            formatVersion: 1,
            ...(this.#delegate ? { locator: { dshVersion: this.#delegate.version } } : {}),
          }),
        },
      };
    },
  } satisfies HarnessSessionImportCapability);
  readonly webUi: HarnessWebUiAction = Object.freeze({
    open: () => this.#openWebUi(),
  });
  readonly #options: DeepSeekHarnessAdapterOptions;
  readonly #balance: DeepSeekBalanceCache;
  readonly #probeExecutable: (
    options: ProbeDeepSeekGenerationOptions,
  ) => Promise<DeepSeekExecutableGeneration>;
  readonly #createModernAdapter: (
    options: ModernDeepSeekHarnessAdapterOptions,
  ) => ModernDelegateAdapter;
  /** Aborted by close() so a balance request in flight does not outlive the Adapter. */
  readonly #accountInspection = new AbortController();
  #availabilityInspection: HarnessInspection | undefined;
  #availabilityProbe:
    { readonly abort: AbortController; readonly promise: Promise<HarnessInspection> } | undefined;
  #candidate: DelegateOwner | undefined;
  #nonProcessCleanupFailed = false;
  #nonProcessCleanupDiagnostic = "";
  #lastCleanupDiagnostic = "";
  #lastCleanupError: unknown;
  #closePromise: Promise<void> | undefined;
  #closed = false;
  #delegate: DelegateOwner | undefined;
  /** Lightweight CLI/endpoint availability probe failure (cleared on availability refresh). */
  #availabilityFailure: HarnessError | undefined;
  /** Managed `dsh web` startup failure (never erased by lightweight availability refreshes). */
  #startupFailure: HarnessError | undefined;
  #retiring: Promise<void> | undefined;
  #selection: ActiveSelection | undefined;
  #terminalFailure: HarnessError | undefined;
  /** Owners whose process-tree cleanup has not yet been confirmed. */
  readonly #pendingCleanupOwners = new Set<DelegateOwner>();
  #cleanupRetry: Promise<HarnessError | undefined> | undefined;

  constructor(
    options: DeepSeekHarnessAdapterOptions = {},
    dependencies: DeepSeekHarnessAdapterDependencies = {},
  ) {
    this.#options = options;
    this.#balance = new DeepSeekBalanceCache(() =>
      fetchDeepSeekBalances({
        environment: options.environment ?? process.env,
        signal: this.#accountInspection.signal,
      }),
    );
    // Read-only over dsh's session files; no dsh process is started.
    this.usageStatistics = createDshUsageStatistics(options.environment ?? process.env);
    this.#probeExecutable =
      dependencies.probeExecutable ?? ((input) => probeDeepSeekExecutableGeneration(input));
    this.#createModernAdapter =
      dependencies.createModernAdapter ??
      ((modernOptions) => new ModernDeepSeekHarnessAdapter(modernOptions));
    this.auth = createDeepSeekAuth({
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      environment: options.environment ?? process.env,
      onAuthChanged: () => this.#invalidateAfterAuthChange(),
    });
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed) return { status: "unavailable", error: closedError() };
    if (input.purpose === "availability") {
      return this.#inspectAvailability(input.refresh === true);
    }
    if (this.#delegate && this.#pendingCleanupOwners.size === 0)
      return this.#delegate.adapter.inspect(input);
    try {
      return (await this.#select(input.refresh === true)).inspection;
    } catch (error) {
      const failure = this.#selectionError(error);
      return {
        status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: failure,
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    try {
      const selected = await this.#select(false);
      if (this.#closed) return { ok: false, error: closedError() };
      return selected.adapter.open(input);
    } catch (error) {
      return { ok: false, error: this.#selectionError(error) };
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#performClose();
    return this.#closePromise;
  }

  /** Report prepaid balance for the active official DeepSeek API key or DSH Platform account. */
  async inspectAccounts(): Promise<readonly HarnessAccountSnapshot[]> {
    if (this.#closed) return [];
    return this.#balance.inspect();
  }

  /** Cached balance for the Composer; refreshed by {@link refreshBalance}. */
  balance(): AccountBalanceSnapshot | null {
    return this.#balance.read();
  }

  refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    return this.#balance.refresh();
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    return (await this.inspectAccounts())[0] ?? null;
  }

  async #listSessionImportCandidates(): Promise<
    HarnessResult<readonly DeepSeekModernSessionCandidate[]>
  > {
    try {
      const selected = await this.#select(false);
      if (this.#closed) return { ok: false, error: closedError() };
      return selected.adapter.sessionImport.listCandidates();
    } catch (error) {
      return { ok: false, error: this.#selectionError(error) };
    }
  }

  async #invalidateAfterAuthChange(): Promise<void> {
    this.#balance.invalidate();
    this.#availabilityInspection = undefined;
    this.#availabilityFailure = undefined;
    this.#startupFailure = undefined;
    const delegate = this.#delegate;
    if (delegate) {
      this.#delegate = undefined;
      const previous = this.#retiring ?? Promise.resolve();
      const retiring = previous
        .then(() => this.#closeForReplacement(delegate).catch(() => undefined))
        .finally(() => {
          if (this.#retiring === retiring) this.#retiring = undefined;
        });
      this.#retiring = retiring;
      await retiring;
    }
  }

  async #openWebUi(): Promise<HarnessResult<void>> {
    if (this.#closed) return { ok: false, error: closedError() };
    if (this.#delegate) {
      const webUi = this.#delegate.adapter.webUi;
      return webUi
        ? webUi.open()
        : {
            ok: false,
            error: {
              code: "unsupported",
              message: "DeepSeek Harness Web is not managed by this codexhost instance",
              retryable: false,
            },
          };
    }
    if (!this.#options.openWebUi) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "DeepSeek Harness Web is not managed by this codexhost instance",
          retryable: false,
        },
      };
    }
    try {
      const selected = await this.#select(false);
      if (this.#closed) return { ok: false, error: closedError() };
      const webUi = selected.adapter.webUi;
      return webUi
        ? webUi.open()
        : {
            ok: false,
            error: {
              code: "unsupported",
              message: "DeepSeek Harness Web is not managed by this codexhost instance",
              retryable: false,
            },
          };
    } catch (error) {
      return { ok: false, error: this.#selectionError(error) };
    }
  }

  #inspectAvailability(refresh: boolean): Promise<HarnessInspection> {
    if (this.#closed) return Promise.resolve({ status: "unavailable", error: closedError() });
    if (this.#terminalFailure) {
      return Promise.resolve({
        status: this.#terminalFailure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: this.#reusedTerminalFailure(Date.now()),
      });
    }
    if (this.#pendingCleanupOwners.size > 0) {
      return this.#retryPendingCleanup().then((failure) => {
        if (this.#closed) {
          return { status: "unavailable", error: closedError() };
        }
        if (failure) {
          return {
            status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
            error: failure,
          };
        }
        return this.#inspectAvailability(refresh);
      });
    }
    if (!refresh) {
      if (this.#delegate) return Promise.resolve(this.#delegate.inspection);
      const cachedFailure = this.#availabilityFailure ?? this.#startupFailure;
      if (cachedFailure) {
        return Promise.resolve({
          status: cachedFailure.code === "notInstalled" ? "notInstalled" : "unavailable",
          error: cachedFailure,
        });
      }
      if (this.#availabilityInspection) return Promise.resolve(this.#availabilityInspection);
    }
    if (this.#availabilityProbe) return this.#availabilityProbe.promise;
    if (refresh) {
      this.#availabilityInspection = undefined;
      this.#availabilityFailure = undefined;
    }
    const abort = new AbortController();
    const probe = {} as {
      abort: AbortController;
      promise: Promise<HarnessInspection>;
    };
    const promise = this.#probeExecutableAndEndpoint(abort.signal)
      .then((): HarnessInspection => {
        if (this.#closed || abort.signal.aborted) {
          return { status: "unavailable", error: closedError() };
        }
        // Lightweight CLI availability refresh must not mask an unresolved managed Web startup failure.
        if (this.#startupFailure) {
          return {
            status: this.#startupFailure.code === "notInstalled" ? "notInstalled" : "unavailable",
            error: this.#startupFailure,
          };
        }
        const inspection: HarnessInspection = {
          status: "ready",
          catalog: { models: [], thinkingOptions: [] },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: true,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          },
          ...(this.#options.openWebUi ? { webUi: { open: true as const } } : {}),
        };
        this.#availabilityInspection = inspection;
        return inspection;
      })
      .catch((error: unknown): HarnessInspection => {
        const failure = this.#selectionError(error);
        if (!this.#closed) this.#availabilityFailure = failure;
        return {
          status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
          error: failure,
        };
      })
      .finally(() => {
        if (this.#availabilityProbe === probe) this.#availabilityProbe = undefined;
      });
    Object.assign(probe, { abort, promise });
    this.#availabilityProbe = probe;
    return promise;
  }

  async #probeExecutableAndEndpoint(signal: AbortSignal): Promise<DeepSeekExecutableGeneration> {
    const startedAt = Date.now();
    let endpoint: string;
    try {
      endpoint = parseDeepSeekEndpoint(this.#options.endpoint);
    } catch (error) {
      throw new DelegateSelectionError(
        this.#withSelectionDiagnostics(error, "wire-handshake", startedAt),
        "availability",
      );
    }
    let executable: DeepSeekExecutableGeneration | undefined;
    let executableFailure: HarnessError | undefined;
    try {
      executable = await this.#probeExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        ...(this.#options.environment ? { environment: this.#options.environment } : {}),
        signal,
      });
    } catch (error) {
      if (error instanceof DeepSeekGenerationProbeError && error.cleanupFailed) {
        const failure = {
          ...this.#selectionError(error),
          stage: "version",
          durationMs: Math.max(0, Date.now() - startedAt),
        } satisfies HarnessError;
        const alreadyTerminal = this.#terminalFailure !== undefined;
        if (this.#closed || signal.aborted) this.#rememberNonProcessCleanupFailure(error);
        else this.#terminalFailure ??= failure;
        throw new DelegateSelectionError(
          alreadyTerminal && !this.#closed ? this.#reusedTerminalFailure(startedAt) : failure,
          "availability",
        );
      }
      if (signal.aborted) throw new DelegateSelectionError(closedError(), "availability");
      const failure = this.#selectionError(error);
      executableFailure = {
        ...failure,
        stage:
          failure.stage ?? (failure.code === "notInstalled" ? "resolve-executable" : "version"),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
    if (await hasDeepSeekModernAuthenticationFingerprint(endpoint, signal)) {
      throw new DelegateSelectionError(
        {
          code: "authenticationRequired",
          message: EXTERNAL_MODERN_WEB_MESSAGE,
          retryable: false,
          diagnostic: "externalModernWeb",
          stage: "wire-handshake",
          durationMs: Math.max(0, Date.now() - startedAt),
        },
        "availability",
      );
    }
    if (signal.aborted) throw new DelegateSelectionError(closedError(), "availability");

    if (!executable) {
      throw new DelegateSelectionError(
        executableFailure
          ? { ...executableFailure, durationMs: Math.max(0, Date.now() - startedAt) }
          : {
              code: "notInstalled",
              message: "No local DeepSeek Harness executable was found",
              retryable: false,
              stage: "resolve-executable",
              durationMs: Math.max(0, Date.now() - startedAt),
            },
        "availability",
      );
    }
    return executable;
  }

  #select(refresh: boolean): Promise<DelegateOwner> {
    if (this.#closed) return Promise.reject(new DelegateSelectionError(closedError()));
    if (this.#terminalFailure) {
      return Promise.reject(new DelegateSelectionError(this.#reusedTerminalFailure(Date.now())));
    }
    if (this.#pendingCleanupOwners.size > 0) {
      return this.#retryPendingCleanup().then((failure) => {
        if (failure) return Promise.reject(new DelegateSelectionError(failure));
        return this.#selectAfterCleanup(refresh);
      });
    }
    return this.#selectAfterCleanup(refresh);
  }

  #selectAfterCleanup(refresh: boolean): Promise<DelegateOwner> {
    if (this.#closed) return Promise.reject(new DelegateSelectionError(closedError()));
    if (this.#terminalFailure) {
      return Promise.reject(new DelegateSelectionError(this.#reusedTerminalFailure(Date.now())));
    }
    if (this.#delegate) return Promise.resolve(this.#delegate);
    if (this.#selection) return this.#selection.promise;
    const cachedFailure = this.#availabilityFailure ?? this.#startupFailure;
    if (cachedFailure && !refresh) {
      return Promise.reject(new DelegateSelectionError(cachedFailure));
    }
    this.#availabilityFailure = undefined;
    this.#startupFailure = undefined;
    const abort = new AbortController();
    const selection = {} as ActiveSelection;
    const promise = this.#performSelection(abort.signal)
      .then(async (selected) => {
        if (this.#closed || abort.signal.aborted) {
          await this.#closeFailedCandidate(selected);
          throw new DelegateSelectionError(closedError());
        }
        this.#candidate = undefined;
        if (selected.faultError) {
          await this.#closeFailedCandidate(selected);
          throw new DelegateSelectionError(selected.faultError);
        }
        this.#delegate = selected;
        this.#availabilityFailure = undefined;
        this.#startupFailure = undefined;
        return selected;
      })
      .catch((error: unknown) => {
        const failure = this.#selectionError(error);
        const source =
          error instanceof DelegateSelectionError ? error.source : ("startup" as const);
        if (!this.#closed) {
          this.#availabilityInspection = undefined;
          if (source === "availability") {
            this.#availabilityFailure = failure;
          } else {
            this.#startupFailure = failure;
          }
        }
        throw new DelegateSelectionError(failure, source);
      })
      .finally(() => {
        if (this.#selection === selection) this.#selection = undefined;
      });
    Object.assign(selection, { abort, promise });
    this.#selection = selection;
    return promise;
  }

  async #performSelection(signal: AbortSignal): Promise<DelegateOwner> {
    const callStartedAt = Date.now();
    const hadRetiring = this.#retiring !== undefined;
    while (this.#retiring) {
      await this.#retiring;
    }
    if (this.#closed || signal.aborted) throw new DelegateSelectionError(closedError());
    if (this.#terminalFailure) {
      throw new DelegateSelectionError(this.#reusedTerminalFailure(callStartedAt));
    }
    if (hadRetiring && this.#pendingCleanupOwners.size > 0) {
      const failure = this.#cleanupFailureError(this.#lastCleanupError);
      throw new DelegateSelectionError({
        ...failure,
        durationMs: Math.max(0, Date.now() - callStartedAt),
      });
    }
    while (this.#pendingCleanupOwners.size > 0) {
      if (this.#closed || signal.aborted) throw new DelegateSelectionError(closedError());
      if (this.#terminalFailure) {
        throw new DelegateSelectionError(this.#reusedTerminalFailure(callStartedAt));
      }
      const failure = await this.#retryPendingCleanup();
      if (failure) {
        throw new DelegateSelectionError({
          ...failure,
          durationMs: failure.durationMs ?? Math.max(0, Date.now() - callStartedAt),
        });
      }
    }
    if (this.#closed || signal.aborted) throw new DelegateSelectionError(closedError());
    const startedAt = Date.now();
    const executable = await this.#probeExecutableAndEndpoint(signal);
    try {
      return await this.#modernCandidate(executable, signal);
    } catch (error) {
      throw new DelegateSelectionError(this.#withSelectionDiagnostics(error, "startup", startedAt));
    }
  }

  async #modernCandidate(
    executable: DeepSeekExecutableGeneration,
    signal: AbortSignal,
  ): Promise<DelegateOwner> {
    const adapter = this.#createModernAdapter({
      ...modernOptions(this.#options),
      version: executable.version,
      command: executable.command.command,
      commandArguments: executable.command.arguments,
      onFault: (error, retire) => this.#handleDelegateFault(owner, error, retire),
    });
    const owner: DelegateOwner = {
      adapter,
      version: executable.version,
      inspection: unavailableInspection("DeepSeek Harness Modern selection is incomplete"),
    };
    this.#candidate = owner;
    try {
      const inspectionPromise = adapter.inspect();
      const inspection = await raceWithAbort(inspectionPromise, signal, () =>
        this.#closeOwner(owner),
      );
      if (inspection.status !== "ready") {
        throw new DelegateSelectionError(normalizeInspectionError(inspection.error));
      }
      owner.inspection = inspection;
      return owner;
    } catch (error) {
      const firstFault = owner.faultError;
      const cleanupFailure = await this.#closeFailedCandidate(owner);
      if (firstFault) throw new DelegateSelectionError(firstFault);
      throw cleanupFailure ?? error;
    }
  }

  #handleDelegateFault(
    owner: DelegateOwner,
    error: HarnessError,
    retire?: () => Promise<void>,
  ): void {
    owner.faultError ??= error;
    if (retire) {
      owner.retire ??= retire;
    }
    if (this.#closed || this.#delegate !== owner) return;
    this.#delegate = undefined;
    this.#availabilityFailure = undefined;
    this.#startupFailure = undefined;
    const previous = this.#retiring ?? Promise.resolve();
    const retiring = previous
      .then(() =>
        this.#closeForReplacement(owner).catch((error: unknown) => {
          this.#recordCleanupFailure(error);
        }),
      )
      .finally(() => {
        if (this.#retiring === retiring) this.#retiring = undefined;
      });
    this.#retiring = retiring;
  }

  async #performClose(): Promise<void> {
    this.#closed = true;
    this.#accountInspection.abort(new Error("DeepSeek Harness account inspection closed"));
    this.#balance.close();
    const failedOwners = new Set<DelegateOwner>();
    const selection = this.#selection;
    selection?.abort.abort(new Error("DeepSeek Harness generation selection closed"));
    const availabilityProbe = this.#availabilityProbe;
    availabilityProbe?.abort.abort(new Error("DeepSeek Harness availability probe closed"));
    const waitBackground = async (): Promise<void> => {
      while (this.#retiring || this.#cleanupRetry) {
        const retiring = this.#retiring;
        if (retiring) await retiring;
        const cleanupRetry = this.#cleanupRetry;
        if (cleanupRetry) await cleanupRetry;
      }
    };
    await waitBackground();
    const recordFailure = (error: unknown, owner: DelegateOwner): void => {
      failedOwners.add(owner);
      if (owner.adapter.processStopped === true) {
        this.#rememberNonProcessCleanupFailure(error);
      } else {
        this.#lastCleanupDiagnostic = cleanupFailureDiagnostic(error);
        this.#lastCleanupError = error;
      }
    };
    const candidate = this.#candidate;
    if (candidate) {
      await this.#closeOwner(candidate).catch((error: unknown) => recordFailure(error, candidate));
    }
    await selection?.promise.catch(() => undefined);
    await availabilityProbe?.promise.catch(() => undefined);
    await waitBackground();
    const lateCandidate = this.#candidate;
    if (lateCandidate && lateCandidate !== candidate) {
      await this.#closeOwner(lateCandidate).catch((error: unknown) =>
        recordFailure(error, lateCandidate),
      );
    }
    const delegate = this.#delegate;
    if (delegate) {
      await this.#closeOwner(delegate).catch((error: unknown) => recordFailure(error, delegate));
    }
    for (const owner of [...this.#pendingCleanupOwners]) {
      await this.#closeForReplacement(owner, true).then(
        () => {
          failedOwners.delete(owner);
        },
        (error: unknown) => {
          recordFailure(error, owner);
        },
      );
    }
    if (failedOwners.size > 0 || this.#nonProcessCleanupFailed) {
      const details = [
        ...(failedOwners.size > 0 && this.#lastCleanupDiagnostic
          ? [this.#lastCleanupDiagnostic]
          : []),
        ...(this.#nonProcessCleanupFailed && this.#nonProcessCleanupDiagnostic
          ? [this.#nonProcessCleanupDiagnostic]
          : []),
      ].filter((value, index, all) => all.indexOf(value) === index);
      throw new Error(
        `DeepSeek Harness Adapter cleanup did not complete${details.length ? `: ${details.join(" | ")}` : ""}`,
      );
    }
  }

  #closeOwner(owner: DelegateOwner): Promise<void> {
    owner.closePromise ??= owner.adapter.close();
    return owner.closePromise;
  }

  #retryOwnerClose(owner: DelegateOwner): Promise<void> {
    owner.closePromise = undefined;
    const retryClose = owner.adapter.retryClose;
    owner.closePromise = retryClose ? retryClose.call(owner.adapter) : owner.adapter.close();
    return owner.closePromise;
  }

  #setTerminalCleanupFailure(error: unknown): HarnessError {
    if (this.#terminalFailure) return this.#terminalFailure;
    const diagnostic = cleanupFailureDiagnostic(error);
    this.#terminalFailure = {
      code: "internalError",
      message:
        "DeepSeek Harness process cleanup cannot be confirmed; restart the Host to probe again (无法确认进程树清理，请重启 Host 后再重新探测)." +
        (diagnostic ? ` ${diagnostic}` : ""),
      retryable: false,
      stage: "cleanup",
      ...(diagnostic ? { diagnostic } : {}),
    };
    return this.#terminalFailure;
  }

  #rememberCleanupFailure(error: unknown): void {
    this.#lastCleanupDiagnostic = cleanupFailureDiagnostic(error);
    this.#lastCleanupError = error;
  }

  #rememberNonProcessCleanupFailure(error: unknown): void {
    this.#nonProcessCleanupFailed = true;
    const diagnostic = cleanupFailureDiagnostic(error);
    if (!this.#nonProcessCleanupDiagnostic && diagnostic) {
      this.#nonProcessCleanupDiagnostic = diagnostic;
    }
  }

  async #closeForReplacement(owner: DelegateOwner, retry = false): Promise<void> {
    try {
      await (retry ? this.#retryOwnerClose(owner) : this.#closeOwner(owner));
      this.#pendingCleanupOwners.delete(owner);
    } catch (error) {
      const processStopped = (): boolean => owner.adapter.processStopped === true;
      if (isWindowsRootExitedError(error)) {
        this.#rememberCleanupFailure(error);
        this.#setTerminalCleanupFailure(error);
        this.#pendingCleanupOwners.add(owner);
        throw error;
      }
      if (processStopped()) {
        this.#rememberNonProcessCleanupFailure(error);
        this.#pendingCleanupOwners.delete(owner);
        return;
      }
      this.#rememberCleanupFailure(error);
      if (!owner.retire) {
        this.#pendingCleanupOwners.add(owner);
        throw error;
      }
      try {
        await owner.retire();
        if (processStopped()) this.#rememberNonProcessCleanupFailure(error);
        this.#pendingCleanupOwners.delete(owner);
      } catch (retireError) {
        if (isWindowsRootExitedError(retireError)) {
          this.#rememberCleanupFailure(retireError);
          this.#setTerminalCleanupFailure(retireError);
          this.#pendingCleanupOwners.add(owner);
          throw retireError;
        }
        if (processStopped()) {
          this.#rememberNonProcessCleanupFailure(retireError);
          this.#pendingCleanupOwners.delete(owner);
          return;
        }
        this.#rememberCleanupFailure(retireError);
        this.#pendingCleanupOwners.add(owner);
        throw retireError;
      }
    }
  }

  #retryPendingCleanup(): Promise<HarnessError | undefined> {
    if (this.#pendingCleanupOwners.size === 0) return Promise.resolve(undefined);
    if (this.#cleanupRetry) return this.#cleanupRetry;
    const startedAt = Date.now();
    const attempt = this.#performPendingCleanupRetry(startedAt).finally(() => {
      if (this.#cleanupRetry === attempt) this.#cleanupRetry = undefined;
    });
    this.#cleanupRetry = attempt;
    return attempt;
  }

  async #performPendingCleanupRetry(startedAt: number): Promise<HarnessError | undefined> {
    const durationMs = (): number => Math.max(0, Date.now() - startedAt);
    if (this.#terminalFailure) {
      return { ...this.#terminalFailure, durationMs: durationMs() };
    }
    let lastError: unknown;
    for (const owner of [...this.#pendingCleanupOwners]) {
      try {
        await this.#closeForReplacement(owner, true);
      } catch (error) {
        lastError = error;
        if (this.#terminalFailure) break;
      }
    }
    const terminalFailure = this.#terminalFailure as HarnessError | undefined;
    if (terminalFailure) {
      return { ...terminalFailure, durationMs: durationMs() };
    }
    if (this.#pendingCleanupOwners.size > 0) {
      const failure = this.#cleanupFailureError(lastError ?? this.#lastCleanupError);
      return { ...failure, durationMs: durationMs() };
    }
    this.#availabilityFailure = undefined;
    this.#startupFailure = undefined;
    this.#lastCleanupDiagnostic = "";
    this.#lastCleanupError = undefined;
    return undefined;
  }

  #cleanupFailureError(error?: unknown): HarnessError {
    const diagnostic = error === undefined ? "" : cleanupFailureDiagnostic(error);
    return {
      code: "internalError",
      message: diagnostic
        ? `DeepSeek Harness selection cleanup did not complete: ${diagnostic}`
        : "DeepSeek Harness selection cleanup did not complete",
      retryable: true,
      stage: "cleanup",
      ...(diagnostic ? { diagnostic } : {}),
    };
  }

  async #closeFailedCandidate(owner: DelegateOwner): Promise<DelegateSelectionError | undefined> {
    try {
      await this.#closeForReplacement(owner);
    } catch (error) {
      return this.#recordCleanupFailure(error);
    } finally {
      if (this.#candidate === owner) this.#candidate = undefined;
    }
  }

  #recordCleanupFailure(error?: unknown): DelegateSelectionError {
    return new DelegateSelectionError(this.#terminalFailure ?? this.#cleanupFailureError(error));
  }

  #reusedTerminalFailure(startedAt: number): HarnessError {
    const previous = this.#terminalFailure!;
    return {
      ...previous,
      message: `${previous.message.replace(/\.+$/u, "")}. ${REUSED_CLEANUP_FAILURE_NOTICE}`,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  #selectionError(error: unknown): HarnessError {
    if (this.#closed) return closedError();
    if (error instanceof DelegateSelectionError) return error.harnessError;
    if (error instanceof DeepSeekGenerationProbeError) {
      const formatted = error.cleanupFailed
        ? formatProbeCleanupFailure(error)
        : { diagnostic: error.code, message: error.message };
      return {
        code: error.code === "cancelled" ? "unavailable" : error.code,
        message: formatted.message,
        retryable: error.retryable,
        diagnostic: formatted.diagnostic,
        ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
      };
    }
    return {
      code: "internalError",
      message: "DeepSeek Harness generation selection failed",
      retryable: false,
    };
  }

  #withSelectionDiagnostics(error: unknown, stage: string, startedAt: number): HarnessError {
    const failure = this.#selectionError(error);
    const diagnosed = {
      ...failure,
      stage: failure.stage ?? stage,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    if (this.#terminalFailure === failure) this.#terminalFailure = diagnosed;
    return diagnosed;
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => Promise<void>,
): Promise<T> {
  if (signal.aborted) {
    await onAbort();
    throw new DelegateSelectionError(closedError());
  }
  let abortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abortListener = () => {
      void onAbort().then(() => reject(new DelegateSelectionError(closedError())), reject);
    };
    signal.addEventListener("abort", abortListener, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }
}

function modernOptions(
  options: DeepSeekHarnessAdapterOptions,
): Omit<ModernDeepSeekHarnessAdapterOptions, "command" | "commandArguments" | "version"> {
  return {
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.startupTimeoutMs === undefined
      ? {}
      : { startupTimeoutMs: options.startupTimeoutMs }),
    ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
    ...(options.idleCloseMs === undefined ? {} : { idleCloseMs: options.idleCloseMs }),
    ...(options.toolOutputLimit === undefined ? {} : { toolOutputLimit: options.toolOutputLimit }),
    ...(options.openWebUi ? { openWebUi: options.openWebUi } : {}),
  };
}

function unavailableInspection(message: string): HarnessInspection {
  return { status: "unavailable", error: { code: "unavailable", message, retryable: true } };
}

type FailedHarnessInspection = Extract<
  HarnessInspection,
  { status: "notInstalled" | "unavailable" | "error" }
>;

function normalizeInspectionError(error: FailedHarnessInspection["error"]): HarnessError {
  const supportedCodes = new Set<HarnessError["code"]>([
    "notInstalled",
    "unavailable",
    "authenticationRequired",
    "sessionNotFound",
    "sessionBusy",
    "checkpointNotFound",
    "unsupported",
    "invalidRequest",
    "invalidState",
    "protocolError",
    "processExited",
    "nativeFailure",
    "internalError",
  ]);
  const code = supportedCodes.has(error.code as HarnessError["code"])
    ? (error.code as HarnessError["code"])
    : "internalError";
  return {
    code,
    message: error.message,
    retryable: error.retryable,
    ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    ...(error.stage === undefined ? {} : { stage: error.stage }),
    ...(error.durationMs === undefined ? {} : { durationMs: error.durationMs }),
    ...(error.stderrTail === undefined ? {} : { stderrTail: error.stderrTail }),
  };
}

function closedError(): HarnessError {
  return {
    code: "invalidState",
    message: "DeepSeek Harness Adapter is closing",
    retryable: false,
  };
}
