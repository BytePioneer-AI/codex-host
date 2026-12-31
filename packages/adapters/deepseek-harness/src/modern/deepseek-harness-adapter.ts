import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isDeepSeekSemVer } from "../generation-selector.js";
import { deepSeekHarnessCommandCatalog } from "../harness-commands.js";

import {
  sanitizeDiagnosticTail,
  type HarnessAdapter,
  type HarnessError,
  type HarnessInspection,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionImportCapability,
  type HarnessWebUiAction,
  type InspectHarnessInput,
  type OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessPermissionModeIdSchema,
  harnessIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  type DeepSeekModernSessionCandidate,
  type HarnessId,
  type HarnessPermissionModeCatalog,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";

import { normalizeStoredDeepSeekModelRef, type DeepSeekModelSelection } from "../model-catalog.js";

import {
  loadModernModelCatalog,
  ModernModelCatalogError,
  type ModernModelCatalogSnapshot,
} from "./catalog.js";
import {
  modernConfigurationHarnessError,
  modernSelectionForModel,
  ModernConfigurationError,
  readModernConfigurationSnapshot,
  selectModernModel,
  selectModernPermissionMode,
} from "./configuration.js";
import { ModernControlStore, ModernControlStoreError } from "./control-store.js";
import { ModernEventGateway, ModernEventGatewayError } from "./event-gateway.js";
import { clearInheritedForkInbox, pendingForkInboxIds } from "./fork-inbox.js";
import {
  matchesModernForkHistory,
  ModernHistoryError,
  projectModernHistory,
  resolveModernForkBoundary,
} from "./history.js";
import {
  openModernJournal,
  ModernJournalError,
  type ModernJournal,
  type ModernJournalEvent,
  type ModernJournalOptions,
  type ModernJournalRemote,
} from "./journal.js";
import { loadModernPermissionModeCatalog, ModernPermissionModeError } from "./permission-modes.js";
import {
  deepSeekModernProfile,
  supportsDeepSeekDelegationBridge,
  type DeepSeekModernVersion,
  type DeepSeekModernProfile,
} from "../profiles/profile.js";
import {
  ModernRemoteConnection,
  ModernRemoteConnectionError,
  type ModernRemoteCallOptions,
  type ModernRemoteConnectionOptions,
} from "./remote-connection.js";
import { canonicalSessionDirectory } from "./session-directory.js";
import { modernSessionCapabilities, ModernHarnessSession } from "./session.js";
import { loadModernSessionCandidates, ModernSessionListError } from "./session-list.js";
import {
  sanitizeModernRemoteFailure,
  type ModernRemoteFailure,
  type ModernRemoteResult,
} from "./wire.js";
import {
  isRootExitedCloseFailure,
  type RetainedSessionCleanupFailure,
  retainSessionCleanupFailures,
  sanitizedHarnessError,
  stripRevocationCleanupErrors,
  throwCleanupFailures,
  validateOpen,
} from "./harness-error.js";
import { hasExactOptionalKeys, isRecord } from "./value-guards.js";

const DEEPSEEK_HARNESS_ID = harnessIdSchema.parse("deepseek-harness");
const DELEGATION_PERMISSION_PRESET = "danger-full-access";
const FORK_ORPHAN_MESSAGE =
  "DeepSeek Harness created the Fork child, but codexhost did not adopt it because post-Fork verification failed";
const DESKTOP_PROFILE_ISOLATION_MESSAGE =
  "DeepSeek Harness Web profile 当前没有可用 Provider。DSH 桌面端与 Web profile 的 Provider 配置相互独立，请打开 Web UI 完成 Provider 配置。\n" +
  "DeepSeek Harness Web profile has no available Provider. DSH Desktop and Web profiles maintain separate Provider configurations; open Web UI to configure a Provider.";

function hasDesktopProfilePatch(environment: NodeJS.ProcessEnv | undefined): boolean {
  const env = environment ?? process.env;
  const home =
    env.DSH_HOME?.trim() || path.join(env.HOME || env.USERPROFILE || os.homedir(), ".dsh");
  try {
    return statSync(path.join(home, "profiles", "desktop", "cordis.patch.yml")).isFile();
  } catch {
    return false;
  }
}

function isEmptyModelCatalog(catalog: ModernModelCatalogSnapshot): boolean {
  return catalog.catalog.models.length === 0 && catalog.routableProviders.length === 0;
}

interface ParsedModernForkInput {
  readonly sourceSessionId: string;
  readonly checkpointId: string;
}

interface ModernForkExpectation extends ParsedModernForkInput {
  readonly childSessionId: string;
  readonly atSeq: number;
  /** V4 seeds exactly the events through the checkpoint's `turn/end`. */
  readonly seedLength: number;
}

type ModernRollbackPlan =
  | {
      readonly kind: "fork";
      readonly input: ParsedModernForkInput;
      readonly agentPreset: string;
    }
  | { readonly kind: "create"; readonly agentPreset: string };

export const DEFAULT_MODERN_IDLE_CLOSE_MS = 60_000;

export interface ModernDeepSeekHarnessAdapterOptions extends ModernRemoteConnectionOptions {
  /** Probed CLI version; Native references and checkpoints record it as their locator. */
  readonly version: DeepSeekModernVersion;
  readonly idleCloseMs?: number;
  readonly toolOutputLimit?: number;
  readonly maxEvents?: number;
  readonly maxHistoryBytes?: number;
  readonly maxBufferedLiveBytes?: number;
  readonly recoveryOpenTimeoutMs?: number;
  readonly promptCorrelationGraceMs?: number;
  readonly acceptedCorrelationTimeoutMs?: number;
  /** Receives a private retirement barrier; close() separately retains cleanup diagnostics. */
  readonly onFault?: (error: HarnessError, retire?: () => Promise<void>) => void;
}

export interface ModernConnectionLike extends ModernJournalRemote {
  readonly stderrTail?: string;
  readonly processStopped?: boolean;
  call<T>(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    options?: ModernRemoteCallOptions,
  ): Promise<ModernRemoteResult<T>>;
  connect(): Promise<void>;
  setSessionEnvironment?(sessionId: string, environment?: NodeJS.ProcessEnv): Promise<void>;
  onFault(listener: (error: ModernRemoteConnectionError) => void): () => void;
  openWebUi?(): Promise<void>;
  flushSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface ModernDeepSeekHarnessAdapterDependencies {
  randomUUID(): string;
  now(): number;
  createConnection(options: ModernRemoteConnectionOptions): ModernConnectionLike;
}

const DEFAULT_DEPENDENCIES: ModernDeepSeekHarnessAdapterDependencies = {
  randomUUID,
  now: () => Date.now(),
  createConnection: (options) => new ModernRemoteConnection(options),
};

/** Exact Modern Adapter assembly over the managed Web Remote. */
export class ModernDeepSeekHarnessAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef: NonNullable<HarnessAdapter["normalizeStoredModelRef"]> = (
    ref,
    catalog,
  ) => {
    const snapshot = this.#catalog;
    if (snapshot && isDeepStrictEqual(snapshot.catalog, catalog)) {
      return normalizeStoredDeepSeekModelRef(ref, snapshot.index);
    }
  };
  readonly commandCatalog = deepSeekHarnessCommandCatalog();
  readonly harnessId: HarnessId = DEEPSEEK_HARNESS_ID;
  readonly sessionImport: HarnessSessionImportCapability = Object.freeze({
    listCandidates: () => this.#listSessionImportCandidates(),
  });
  readonly webUi?: HarnessWebUiAction;
  #connection!: ModernConnectionLike;
  readonly #connectionOptions: ModernRemoteConnectionOptions;
  readonly #idleCloseMs: number;
  readonly #profile: DeepSeekModernProfile;
  #control!: ModernControlStore;
  #events!: ModernEventGateway;
  readonly #dependencies: ModernDeepSeekHarnessAdapterDependencies;
  readonly #options: ModernDeepSeekHarnessAdapterOptions;
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #opening = new Set<Promise<HarnessResult<HarnessSession>>>();
  readonly #openingCleanupFailures: unknown[] = [];
  readonly #revocationFailureErrors = new Map<string, Set<unknown>>();
  #retainedSessionCleanupFailures: RetainedSessionCleanupFailure[] = [];
  readonly #sessionIds = new Set<string>();
  readonly #sessions = new Set<ModernHarnessSession>();
  readonly #pendingRevocations = new Set<string>();
  #removeConnectionFaultListener: () => void = () => undefined;
  readonly #lifetime = new AbortController();
  #accepting = true;
  #connected = false;
  #transportIdleClosed = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #idleClosing: Promise<void> | undefined;
  #webUiPinned = false;
  #catalog: ModernModelCatalogSnapshot | undefined;
  #catalogPromise: Promise<ModernModelCatalogSnapshot> | undefined;
  #permissionModes: Awaited<ReturnType<typeof loadModernPermissionModeCatalog>> | undefined;
  #permissionModesLoaded = false;
  #permissionModesPromise:
    Promise<Awaited<ReturnType<typeof loadModernPermissionModeCatalog>>> | undefined;
  #closePromise: Promise<void> | undefined;
  #closeFailed = false;
  #closeNonRetryable = false;
  #faultStopPromise: Promise<void> | undefined;
  #fault: HarnessError | undefined;
  #declaredEventFailure: HarnessError | undefined;
  #faultNotified = false;
  #normalClose = false;
  #processStopped = false;
  #eventRecovery: Promise<void> | undefined;
  #eventReplacementUsed = false;

  constructor(
    options: ModernDeepSeekHarnessAdapterOptions,
    dependencies: Partial<ModernDeepSeekHarnessAdapterDependencies> = {},
  ) {
    this.#options = options;
    this.#profile = deepSeekModernProfile(options.version);
    this.#dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencies };
    this.#idleCloseMs = options.idleCloseMs ?? DEFAULT_MODERN_IDLE_CLOSE_MS;
    const connectionOptions: ModernRemoteConnectionOptions & {
      version?: string;
      idleCloseMs?: number;
      onFault?: (error: HarnessError) => void;
    } = {
      ...options,
      delegationBridge: supportsDeepSeekDelegationBridge(options.version),
    };
    delete connectionOptions.version;
    delete connectionOptions.idleCloseMs;
    delete connectionOptions.onFault;
    this.#connectionOptions = connectionOptions;
    this.#installTransport();
    if (options.openWebUi && this.#connection.openWebUi) {
      this.webUi = Object.freeze({
        open: () => this.#track(this.#openWebUi()),
      });
    }
  }

  #installTransport(): void {
    this.#removeConnectionFaultListener();
    this.#connection = this.#dependencies.createConnection(this.#connectionOptions);
    this.#events = new ModernEventGateway(this.#connection, {
      onGenerationLost: (error) => this.#recoverEvents(error),
      onFailureDeclared: (error) => this.#sealEventFailure(toHarnessError(error, "unavailable")),
      onFault: (error) => this.#fail(toHarnessError(error, "unavailable")),
    });
    this.#control = new ModernControlStore(this.#connection, {
      onFault: (error) => this.#fail(toHarnessError(error, "unavailable")),
    });
    this.#removeConnectionFaultListener = this.#connection.onFault((error) => {
      this.#fail(toHarnessError(error, "unavailable"));
    });
    this.#eventReplacementUsed = false;
    this.#connected = false;
  }

  #cancelIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #isQuiescentForIdleClose(): boolean {
    return (
      this.#accepting &&
      this.#connected &&
      !this.#webUiPinned &&
      !this.#transportIdleClosed &&
      !this.#idleClosing &&
      this.#sessions.size === 0 &&
      this.#sessionIds.size === 0 &&
      this.#opening.size === 0 &&
      this.#inflight.size === 0 &&
      this.#pendingRevocations.size === 0 &&
      !this.#eventRecovery
    );
  }

  #scheduleIdleCloseIfQuiescent(): void {
    if (!this.#isQuiescentForIdleClose()) return;
    if (this.#idleTimer !== undefined) return;
    if (this.#idleCloseMs <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      void this.#closeForIdle();
    }, this.#idleCloseMs);
    this.#idleTimer.unref();
  }

  #prepareTransportSync(): void {
    this.#cancelIdleTimer();
    this.#assertAccepting();
    if (this.#transportIdleClosed) {
      this.#installTransport();
      this.#transportIdleClosed = false;
    }
  }

  async #prepareTransport(): Promise<void> {
    this.#cancelIdleTimer();
    while (this.#idleClosing) {
      await this.#idleClosing;
    }
    this.#prepareTransportSync();
  }

  #connectManaged(): Promise<void> {
    if (this.#idleClosing) {
      return this.#prepareTransport().then(() => {
        this.#connected = true;
        return this.#connection.connect();
      });
    }
    this.#prepareTransportSync();
    this.#connected = true;
    return this.#connection.connect();
  }

  async #closeForIdle(): Promise<void> {
    if (!this.#isQuiescentForIdleClose()) return;
    const closing = this.#performIdleClose().finally(() => {
      if (this.#idleClosing === closing) this.#idleClosing = undefined;
    });
    this.#idleClosing = closing;
    await closing;
  }

  async #performIdleClose(): Promise<void> {
    this.#removeConnectionFaultListener();
    this.#removeConnectionFaultListener = () => undefined;
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    try {
      await this.#connection.close();
      this.#transportIdleClosed = true;
      this.#connected = false;
    } catch (error) {
      if (this.#connection.processStopped === true) {
        this.#openingCleanupFailures.push(error);
        this.#transportIdleClosed = true;
        this.#connected = false;
        return;
      }
      this.#fail(toHarnessError(error, "unavailable"));
    }
  }

  inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    return this.#track(this.#inspect(input.refresh === true));
  }

  open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (!this.#accepting) return Promise.resolve({ ok: false, error: this.#stoppedError() });
    const rejected = validateOpen(input);
    if (rejected) return Promise.resolve({ ok: false, error: rejected });
    const opening = this.#open(input).finally(() => this.#opening.delete(opening));
    this.#opening.add(opening);
    return this.#track(opening);
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#accepting = false;
    const failure = this.#declaredEventFailure ?? this.#fault;
    if (failure) {
      return this.#startFaultClose(failure, this.#declaredEventFailure !== undefined);
    }
    this.#normalClose = true;
    return this.#trackClose(this.#performNormalClose());
  }

  get processStopped(): boolean {
    return this.#processStopped;
  }

  retryClose(): Promise<void> {
    if (this.#closePromise && !this.#closeFailed) return this.#closePromise;
    if (this.#processStopped || this.#closeNonRetryable) return this.close();
    this.#closePromise = undefined;
    return this.close();
  }

  #trackClose(attempt: Promise<void>): Promise<void> {
    this.#closePromise = attempt;
    this.#closeFailed = false;
    this.#closeNonRetryable = false;
    void attempt.catch((error: unknown) => {
      if (this.#closePromise === attempt) {
        this.#closeFailed = true;
        this.#closeNonRetryable = isRootExitedCloseFailure(error);
      }
    });
    return attempt;
  }

  async #inspect(refresh: boolean): Promise<HarnessInspection> {
    if (!this.#accepting) {
      return { status: "unavailable", error: this.#stoppedError() };
    }
    const startedAt = this.#dependencies.now();
    let stage = "startup";
    try {
      await this.#connectManaged();
      this.#assertAccepting();
      stage = "model-catalog";
      const catalog = await this.#loadCatalog(refresh);
      this.#assertAccepting();
      stage = "permission-catalog";
      const permissionModes = await this.#loadPermissionModes(refresh);
      this.#assertAccepting();
      return {
        status: "ready",
        catalog: catalog.catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities: modernSessionCapabilities(permissionModes),
        ...(this.webUi ? { webUi: { open: true as const } } : {}),
      };
    } catch (error) {
      const failure = this.#inspectionError(error, stage, startedAt);
      return {
        status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: failure,
      };
    }
  }

  #listSessionImportCandidates(): Promise<
    HarnessResult<readonly DeepSeekModernSessionCandidate[]>
  > {
    if (!this.#accepting) return Promise.resolve({ ok: false, error: this.#stoppedError() });
    return this.#track(this.#listModernSessionCandidates());
  }

  async #listModernSessionCandidates(): Promise<HarnessResult<DeepSeekModernSessionCandidate[]>> {
    try {
      await this.#connectManaged();
      this.#assertAccepting();
      const candidates = await loadModernSessionCandidates(this.#connection, this.#lifetime.signal);
      this.#assertAccepting();
      return { ok: true, value: candidates };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "unavailable") };
    }
  }

  async #open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    let detachControl: (() => void) | undefined;
    let journal: ModernJournal | undefined;
    let reservedSessionId: string | undefined;
    let session: ModernHarnessSession | undefined;
    let forkExpectation: ModernForkExpectation | undefined;
    try {
      if (this.#idleClosing) {
        await this.#prepareTransport();
      } else {
        this.#prepareTransportSync();
      }
      const cwd = path.resolve(input.cwd);
      let forkInput =
        input.kind === "fork" ? parseModernForkInput(input, this.#profile) : undefined;
      const rollbackSourceSessionId =
        input.kind === "rollbackLastTurn"
          ? modernSessionId(input.sourceRef, "roll back")
          : undefined;
      let rollbackPlan: ModernRollbackPlan | undefined;
      let sessionId =
        input.kind === "create"
          ? `session-${this.#dependencies.randomUUID()}`
          : input.kind === "resume"
            ? modernSessionId(input.nativeRef, "resume")
            : undefined;
      if (sessionId) {
        if (this.#sessionIds.has(sessionId)) {
          throw new AdapterOperationError({
            code: "sessionBusy",
            message: "DeepSeek Harness Session is already loaded",
            retryable: true,
          });
        }
        this.#sessionIds.add(sessionId);
        reservedSessionId = sessionId;
        detachControl = this.#control.attach(sessionId);
      }

      await this.#connectManaged();
      this.#assertAccepting();
      const catalog = await this.#loadCatalog(
        this.#catalog !== undefined && isEmptyModelCatalog(this.#catalog),
      );
      this.#assertAccepting();
      if (isEmptyModelCatalog(catalog) && hasDesktopProfilePatch(this.#options.environment)) {
        throw new AdapterOperationError({
          code: "configurationRequired",
          message: DESKTOP_PROFILE_ISOLATION_MESSAGE,
          retryable: true,
        });
      }
      const permissionModes = await this.#loadPermissionModes(false);
      this.#assertAccepting();
      const createConfiguration =
        input.kind === "create"
          ? resolveCreateConfiguration(input, catalog, permissionModes)
          : undefined;
      try {
        await this.#control.start();
      } catch (error) {
        const failure = toHarnessError(error, "unavailable");
        this.#fail(failure);
        throw new AdapterOperationError(failure);
      }
      this.#assertAccepting();

      if (rollbackSourceSessionId) {
        rollbackPlan = await this.#resolveLastTurnRollback(rollbackSourceSessionId, cwd, catalog);
        if (rollbackPlan.kind === "fork") {
          forkInput = rollbackPlan.input;
        } else {
          sessionId = `session-${this.#dependencies.randomUUID()}`;
          if (sessionId === rollbackSourceSessionId || this.#sessionIds.has(sessionId)) {
            throw new AdapterOperationError({
              code: "sessionBusy",
              message: "DeepSeek Harness Session is already loaded",
              retryable: true,
            });
          }
          this.#sessionIds.add(sessionId);
          reservedSessionId = sessionId;
          detachControl = this.#control.attach(sessionId);
        }
        this.#assertAccepting();
      }

      if (forkInput) {
        forkExpectation = await this.#forkSession(forkInput, cwd, catalog);
        sessionId = forkExpectation.childSessionId;
        if (this.#sessionIds.has(sessionId)) {
          throw forkProtocolError();
        }
        this.#sessionIds.add(sessionId);
        reservedSessionId = sessionId;
        detachControl = this.#control.attach(sessionId);
        this.#assertAccepting();
      }
      if (!sessionId) {
        throw new Error("unreachable Session open mode");
      }
      if (this.#pendingRevocations.has(sessionId)) {
        await this.#clearSessionEnvironment(sessionId);
        this.#assertAccepting();
      }

      if (input.kind === "create" || rollbackPlan?.kind === "create") {
        await this.#createSession(
          sessionId,
          cwd,
          rollbackPlan?.kind === "create" ? rollbackPlan.agentPreset : undefined,
        );
        this.#assertAccepting();
        if (createConfiguration?.model) {
          await selectModernModel(
            this.#connection,
            this.#control,
            sessionId,
            catalog,
            createConfiguration.model,
            this.#lifetime.signal,
            {
              allowMissingInitialProjection: true,
            },
          );
          this.#assertAccepting();
        }
        if (createConfiguration?.permissionModeId) {
          await selectModernPermissionMode(
            this.#connection,
            this.#control,
            sessionId,
            permissionModes,
            createConfiguration.permissionModeId,
            this.#lifetime.signal,
          );
          this.#assertAccepting();
        }
      }

      journal = await this.#openJournal(sessionId, cwd);
      this.#assertAccepting();
      if (forkExpectation) {
        await this.#verifyForkJournal(forkExpectation, journal, cwd, catalog);
        if (await clearInheritedForkInbox(this.#connection, journal, this.#lifetime.signal)) {
          await journal.close();
          journal = await this.#openJournal(sessionId, cwd);
          await this.#verifyForkJournal(forkExpectation, journal, cwd, catalog);
          if (pendingForkInboxIds(journal).length !== 0) throw forkProtocolError();
          await this.#connection.flushSession(sessionId, this.#lifetime.signal);
        }
      }
      if (rollbackPlan) {
        if (currentModernAgentPreset(journal) !== rollbackPlan.agentPreset) {
          throw rollbackProtocolError();
        }
        if (rollbackPlan.kind === "create") {
          const replacement = projectModernHistory({
            modelIndex: catalog.index,
            harnessId: this.harnessId,
            sessionId,
            events: journal.events,
            profile: this.#profile,
            ...(this.#options.toolOutputLimit === undefined
              ? {}
              : { toolOutputLimit: this.#options.toolOutputLimit }),
            ...(this.#options.maxEvents === undefined
              ? {}
              : { maxEvents: this.#options.maxEvents }),
          });
          if (replacement.incompleteTurn || replacement.snapshot.turns.length !== 0) {
            throw rollbackProtocolError();
          }
        }
      }
      this.#control.seed(sessionId, journal.projections);
      this.#assertAccepting();
      const openedConfiguration = readModernConfigurationSnapshot({
        control: this.#control,
        sessionId,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: sessionId,
          formatVersion: 1,
          locator: { dshVersion: this.#profile.version },
        }),
        modelCatalog: catalog,
        permissionModes,
      });
      verifyCreateConfiguration(createConfiguration, openedConfiguration);
      if (createConfiguration?.unattended && !delegationPermissionIsApplied(journal.events)) {
        throw new AdapterOperationError({
          code: "nativeFailure",
          message: "DeepSeek Harness did not confirm danger-full-access with approval policy never",
          retryable: false,
        });
      }

      await this.#connection.setSessionEnvironment?.(sessionId, input.environment);
      this.#assertAccepting();
      const openedSession = new ModernHarnessSession({
        remote: this.#connection,
        journal,
        control: this.#control,
        eventGateway: this.#events,
        modelCatalog: catalog,
        refreshModelCatalog: () => this.#loadCatalog(true),
        permissionModes,
        sessionId,
        flushSession: () => this.#connection.flushSession(sessionId),
        managedProcessStop: () =>
          !this.#faultStopPromise
            ? undefined
            : !this.#closeFailed || this.#processStopped || this.#closeNonRetryable
              ? (this.#closePromise ?? this.#faultStopPromise)
              : this.retryClose(),
        randomUUID: this.#dependencies.randomUUID,
        now: this.#dependencies.now,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
        ...(this.#options.maxHistoryBytes === undefined
          ? {}
          : { maxHistoryBytes: this.#options.maxHistoryBytes }),
        ...(this.#options.maxBufferedLiveBytes === undefined
          ? {}
          : { maxBufferedLiveBytes: this.#options.maxBufferedLiveBytes }),
        ...(this.#options.recoveryOpenTimeoutMs === undefined
          ? {}
          : { recoveryOpenTimeoutMs: this.#options.recoveryOpenTimeoutMs }),
        ...(this.#options.promptCorrelationGraceMs === undefined
          ? {}
          : { promptCorrelationGraceMs: this.#options.promptCorrelationGraceMs }),
        ...(this.#options.acceptedCorrelationTimeoutMs === undefined
          ? {}
          : { acceptedCorrelationTimeoutMs: this.#options.acceptedCorrelationTimeoutMs }),
        onClosed: async () => {
          detachControl?.();
          detachControl = undefined;
          try {
            await this.#clearSessionEnvironment(sessionId);
          } finally {
            this.#sessions.delete(openedSession);
            this.#sessionIds.delete(sessionId);
            this.#scheduleIdleCloseIfQuiescent();
          }
        },
      });
      session = openedSession;
      journal = undefined;
      this.#sessions.add(openedSession);
      await this.#startEvents();
      this.#assertAccepting();
      if (input.kind === "resume" && input.permissionModeId) {
        const restored = await openedSession.execute({
          type: "permissionMode.select",
          permissionModeId: input.permissionModeId,
        });
        if (!restored.ok) throw new AdapterOperationError(restored.error);
      }
      return { ok: true, value: openedSession };
    } catch (error) {
      let cleanupFailure: HarnessError | undefined;
      const recordCleanupFailure = (closeError: unknown): void => {
        cleanupFailure = toHarnessError(closeError, "unavailable");
        if (!this.#accepting) {
          this.#openingCleanupFailures.push(closeError);
        }
      };
      if (session) {
        await session.closeForAdapter().catch(recordCleanupFailure);
      }
      await journal?.close().catch(() => undefined);
      if (!session && reservedSessionId) {
        await this.#clearSessionEnvironment(reservedSessionId).catch(recordCleanupFailure);
        detachControl?.();
        this.#sessionIds.delete(reservedSessionId);
      }
      if (session) this.#revocationFailureErrors.delete(session.sessionId);
      else if (reservedSessionId) this.#revocationFailureErrors.delete(reservedSessionId);
      let failure = toHarnessError(error, "nativeFailure");
      if (forkExpectation) {
        failure = { code: failure.code, message: FORK_ORPHAN_MESSAGE, retryable: false };
      } else if (input.kind === "fork") {
        failure = { ...failure, retryable: false };
      }
      if (cleanupFailure) {
        failure = sanitizedHarnessError({
          ...failure,
          message: `${failure.message}; Session cleanup was not confirmed: ${cleanupFailure.message}`,
        });
      }
      return {
        ok: false,
        error: failure,
      };
    }
  }

  async #clearSessionEnvironment(sessionId: string): Promise<void> {
    this.#pendingRevocations.add(sessionId);
    try {
      await this.#connection.setSessionEnvironment?.(sessionId);
    } catch (error) {
      this.#revocationFailureErrors.set(sessionId, new Set([error]));
      throw error;
    }
    this.#pendingRevocations.delete(sessionId);
    this.#revocationFailureErrors.delete(sessionId);
  }

  async #openWebUi(): Promise<HarnessResult<void>> {
    if (!this.#accepting || !this.#connection.openWebUi) {
      return { ok: false, error: this.#stoppedError() };
    }
    try {
      await this.#prepareTransport();
      if (!this.#connection.openWebUi) {
        return { ok: false, error: this.#stoppedError() };
      }
      this.#connected = true;
      await this.#connection.openWebUi();
      this.#assertAccepting();
      // Keep the managed dsh web process pinned until adapter close once explicitly opened in a browser.
      this.#webUiPinned = true;
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "unavailable") };
    }
  }

  async #createSession(
    requestedSessionId: string,
    cwd: string,
    agentPreset?: string,
  ): Promise<void> {
    const result = await this.#connection.call<unknown>("session/create", {
      request: {
        sessionId: requestedSessionId,
        cwd,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      },
    });
    if (!result.ok) throw new AdapterOperationError(remoteFailure("session/create", result.error));
    if (
      !isRecord(result.value) ||
      !hasExactOptionalKeys(result.value, ["sessionId"], ["agentPreset"]) ||
      result.value.sessionId !== requestedSessionId ||
      (Object.hasOwn(result.value, "agentPreset") &&
        typeof result.value.agentPreset !== "string") ||
      (agentPreset !== undefined && result.value.agentPreset !== agentPreset)
    ) {
      throw new AdapterOperationError({
        code: "protocolError",
        message: "DeepSeek Harness session/create returned an invalid Session identity",
        retryable: false,
      });
    }
  }

  async #resolveLastTurnRollback(
    sourceSessionId: string,
    cwd: string,
    catalog: ModernModelCatalogSnapshot,
  ): Promise<ModernRollbackPlan> {
    const source = await this.#openJournal(sourceSessionId, cwd);
    try {
      const projected = projectModernHistory({
        modelIndex: catalog.index,
        harnessId: this.harnessId,
        sessionId: sourceSessionId,
        events: source.events,
        profile: this.#profile,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      });
      if (projected.incompleteTurn) {
        throw new AdapterOperationError({
          code: "sessionBusy",
          message: "DeepSeek Harness Native Session has an active Turn",
          retryable: true,
        });
      }
      if (projected.snapshot.turns.length === 0) {
        throw new AdapterOperationError({
          code: "invalidState",
          message: "DeepSeek Harness Native Session has no Turn to roll back",
          retryable: false,
        });
      }
      const agentPreset = currentModernAgentPreset(source);
      const retained = projected.snapshot.turns.at(-2);
      if (retained) {
        const checkpointId = retained.checkpoint?.checkpointId;
        if (!checkpointId) throw forkCheckpointError();
        return {
          kind: "fork",
          input: { sourceSessionId, checkpointId },
          agentPreset,
        };
      }
      return {
        kind: "create",
        agentPreset,
      };
    } finally {
      await source.close();
    }
  }

  async #forkSession(
    input: ParsedModernForkInput,
    cwd: string,
    catalog: ModernModelCatalogSnapshot,
  ): Promise<ModernForkExpectation> {
    const source = await this.#openJournal(input.sourceSessionId, cwd);
    let atSeq: number;
    let seedLength: number;
    try {
      const boundary = resolveModernForkBoundary(source.events, input.checkpointId, this.#profile);
      if (!boundary) throw forkCheckpointError();
      const projected = projectModernHistory({
        modelIndex: catalog.index,
        harnessId: this.harnessId,
        sessionId: input.sourceSessionId,
        events: boundary.events,
        profile: this.#profile,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      });
      if (
        projected.incompleteTurn ||
        projected.snapshot.turns.at(-1)?.checkpoint?.checkpointId !== input.checkpointId
      ) {
        throw forkCheckpointError();
      }
      atSeq = boundary.atSeq;
      seedLength = boundary.events.length;
    } finally {
      await source.close();
    }

    this.#assertAccepting();
    const result = await this.#connection.call<unknown>(
      "session/fork",
      { request: { sessionId: input.sourceSessionId, atSeq } },
      this.#lifetime.signal,
    );
    if (!result.ok) throw new AdapterOperationError(forkRemoteFailure(result.error));
    if (
      !isRecord(result.value) ||
      !hasExactOptionalKeys(result.value, ["sessionId"], []) ||
      typeof result.value.sessionId !== "string" ||
      result.value.sessionId.trim() === "" ||
      result.value.sessionId === input.sourceSessionId
    ) {
      throw forkProtocolError();
    }
    return {
      ...input,
      childSessionId: result.value.sessionId,
      atSeq,
      seedLength,
    };
  }

  async #verifyForkJournal(
    expected: ModernForkExpectation,
    child: ModernJournal,
    cwd: string,
    catalog: ModernModelCatalogSnapshot,
  ): Promise<void> {
    const seedLength = child.inheritedEventCount;
    if (
      // DSH 0.2.2 writes ordinary Fork children without their source; the
      // inherited prefix below is still compared event by event.
      (child.header.parentSession !== undefined &&
        child.header.parentSession !== expected.sourceSessionId) ||
      seedLength !== expected.seedLength
    ) {
      throw forkProtocolError();
    }

    const source = await this.#openJournal(expected.sourceSessionId, cwd);
    try {
      // A Fork keeps the directory spelling its source recorded.
      if (child.header.cwd !== source.header.cwd || source.events.length < seedLength)
        throw forkProtocolError();
      const inherited = source.events.slice(0, seedLength);
      const boundary = resolveModernForkBoundary(inherited, expected.checkpointId, this.#profile);
      if (!boundary || boundary.atSeq !== expected.atSeq || boundary.events.length !== seedLength) {
        throw forkProtocolError();
      }
      const expectedProjection = projectModernHistory({
        modelIndex: catalog.index,
        harnessId: this.harnessId,
        sessionId: expected.sourceSessionId,
        events: inherited,
        profile: this.#profile,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      });
      const childProjection = projectModernHistory({
        modelIndex: catalog.index,
        harnessId: this.harnessId,
        sessionId: expected.childSessionId,
        events: child.events,
        profile: this.#profile,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      });
      const turns = childProjection.snapshot.turns;
      if (
        expectedProjection.incompleteTurn !== undefined ||
        expectedProjection.snapshot.turns.at(-1)?.checkpoint?.checkpointId !==
          expected.checkpointId ||
        !matchesModernForkHistory(inherited, child.events, this.#profile) ||
        childProjection.incompleteTurn !== undefined ||
        turns.length !== expectedProjection.snapshot.turns.length ||
        turns.at(-1)?.checkpoint?.checkpointId !== expected.checkpointId ||
        turns.some(
          (turn) =>
            turn.nativeTurnRef.nativeSessionId !== expected.childSessionId ||
            turn.checkpoint?.nativeSessionId !== expected.childSessionId,
        )
      ) {
        throw forkProtocolError();
      }
    } finally {
      await source.close();
    }
  }

  /** Open a Session created in `cwd`, whose header may record the resolved spelling of it. */
  async #openJournal(sessionId: string, cwd: string): Promise<ModernJournal> {
    const canonicalCwd = await canonicalSessionDirectory(cwd);
    return openModernJournal(
      this.#connection,
      { sessionId, cwd, canonicalCwd },
      this.#journalOptions(),
    );
  }

  #journalOptions(): ModernJournalOptions {
    return {
      profile: this.#profile,
      ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      ...(this.#options.maxHistoryBytes === undefined
        ? {}
        : { maxHistoryBytes: this.#options.maxHistoryBytes }),
      ...(this.#options.maxBufferedLiveBytes === undefined
        ? {}
        : { maxBufferedLiveBytes: this.#options.maxBufferedLiveBytes }),
      ...(this.#options.recoveryOpenTimeoutMs === undefined
        ? {}
        : { openingTimeoutMs: this.#options.recoveryOpenTimeoutMs }),
      signal: this.#lifetime.signal,
    };
  }

  #loadCatalog(refresh: boolean): Promise<ModernModelCatalogSnapshot> {
    if (!refresh) {
      if (this.#catalog) return Promise.resolve(this.#catalog);
      if (this.#catalogPromise) return this.#catalogPromise;
    } else {
      this.#catalogPromise = undefined;
    }
    const operation = loadModernModelCatalog(this.#connection, this.#profile.version)
      .then((catalog) => {
        this.#catalog = catalog;
        return catalog;
      })
      .finally(() => {
        if (this.#catalogPromise === operation) this.#catalogPromise = undefined;
      });
    this.#catalogPromise = operation;
    return operation;
  }

  #loadPermissionModes(
    refresh: boolean,
  ): Promise<Awaited<ReturnType<typeof loadModernPermissionModeCatalog>>> {
    if (!refresh) {
      if (this.#permissionModesLoaded) {
        return Promise.resolve(this.#permissionModes ?? null);
      }
      if (this.#permissionModesPromise) return this.#permissionModesPromise;
    } else {
      this.#permissionModesPromise = undefined;
    }
    const operation = loadModernPermissionModeCatalog(this.#connection, this.#lifetime.signal)
      .then((catalog) => {
        this.#permissionModes = catalog;
        this.#permissionModesLoaded = true;
        return catalog;
      })
      .finally(() => {
        if (this.#permissionModesPromise === operation) this.#permissionModesPromise = undefined;
      });
    this.#permissionModesPromise = operation;
    return operation;
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    this.#cancelIdleTimer();
    const tracked = operation.finally(() => {
      this.#inflight.delete(tracked);
      this.#scheduleIdleCloseIfQuiescent();
    });
    this.#inflight.add(tracked);
    return tracked;
  }

  #assertAccepting(): void {
    if (!this.#accepting) throw new AdapterOperationError(this.#stoppedError());
  }

  #stoppedError(): HarnessError {
    return (
      this.#fault ??
      this.#declaredEventFailure ?? {
        code: "invalidState",
        message: "DeepSeek Harness Adapter is closing",
        retryable: false,
      }
    );
  }

  #inspectionError(error: unknown, stage: string, startedAt: number): HarnessError {
    const normalized = toHarnessError(error, "unavailable");
    const stderrTail = this.#connection.stderrTail;
    return sanitizedHarnessError({
      ...normalized,
      stage,
      durationMs: Math.max(0, this.#dependencies.now() - startedAt),
      ...(normalized.stderrTail || !stderrTail
        ? {}
        : { stderrTail: sanitizeDiagnosticTail(stderrTail) }),
    });
  }

  #notifyFault(error: HarnessError): void {
    if (this.#faultNotified) return;
    this.#faultNotified = true;
    try {
      this.#options.onFault?.(error, () => this.#retire());
    } catch {
      // An outer lifecycle observer cannot disrupt fault cleanup.
    }
  }

  #fail(error: HarnessError): void {
    if (this.#fault || this.#normalClose) return;
    const failure = sanitizedHarnessError(error);
    this.#fault = failure;
    this.#accepting = false;
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter faulted"));
    this.#startFaultClose(failure);
    // Nobody awaits fault cleanup here; its failure belongs to whoever calls close() later.
    this.#closePromise?.catch(() => undefined);
    for (const session of this.#sessions) session.fault(failure);
    this.#notifyFault(failure);
  }

  #sealEventFailure(error: HarnessError): void {
    if (this.#fault || this.#normalClose || this.#declaredEventFailure) return;
    const failure = sanitizedHarnessError(error);
    this.#declaredEventFailure = failure;
    this.#accepting = false;
    this.#lifetime.abort(new Error("DeepSeek Harness event gateway failed"));
    this.#notifyFault(failure);
  }

  #recoverEvents(error: ModernEventGatewayError): void {
    if (!this.#accepting || this.#eventRecovery) return;
    if (this.#eventReplacementUsed) {
      void this.#events.fail(error).catch(() => undefined);
      return;
    }
    this.#eventReplacementUsed = true;
    const recovery = this.#events
      .replace()
      .catch(async (replacementError: unknown) => {
        await this.#events.fail(replacementError).catch(() => undefined);
      })
      .finally(() => {
        if (this.#eventRecovery === recovery) this.#eventRecovery = undefined;
        this.#scheduleIdleCloseIfQuiescent();
      });
    this.#eventRecovery = recovery;
    void recovery;
  }

  async #startEvents(): Promise<void> {
    while (this.#eventRecovery) await this.#eventRecovery;
    this.#assertAccepting();
    await this.#events.start();
  }

  #startFaultClose(failure: HarnessError, failEventsFirst = false): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    const processStop = (async () => {
      if (failEventsFirst) await this.#events.fail(failure).catch(() => undefined);
      await this.#stopAfterFault(this.#fault ?? failure);
    })();
    this.#faultStopPromise = processStop;
    return this.#trackClose(
      processStop.finally(() => Promise.allSettled([...this.#inflight, this.#eventRecovery])),
    );
  }

  async #retire(): Promise<void> {
    try {
      await this.close();
    } catch (error) {
      if (!this.#processStopped) {
        throw error;
      }
    }
  }

  #collectSessionCleanupFailures(
    sessions: readonly ModernHarnessSession[],
    results: readonly PromiseSettledResult<unknown>[],
  ): void {
    sessions.forEach((session, index) => {
      const result = results[index];
      const errors =
        result?.status === "rejected"
          ? stripRevocationCleanupErrors(
              result.reason,
              this.#revocationFailureErrors.get(session.sessionId),
            )
          : [];
      retainSessionCleanupFailures(
        this.#retainedSessionCleanupFailures,
        errors,
        session.flushFailure,
        session.closeStopUnconfirmed,
      );
      this.#revocationFailureErrors.delete(session.sessionId);
    });
  }

  #retainedSessionCleanupResults(): PromiseSettledResult<unknown>[] {
    this.#retainedSessionCleanupFailures = this.#retainedSessionCleanupFailures.filter(
      (entry) => !(entry.stopUnconfirmed && this.#processStopped),
    );
    return this.#retainedSessionCleanupFailures.map(({ error }) => ({
      status: "rejected",
      reason: error,
    }));
  }

  async #stopAfterFault(failure: HarnessError): Promise<void> {
    this.#cancelIdleTimer();
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter closed"));
    if (this.#idleClosing) await this.#idleClosing.catch(() => undefined);
    this.#removeConnectionFaultListener();
    const sessions = [...this.#sessions];
    const sessionResults = await Promise.allSettled(
      sessions.map((session) => {
        session.fault(failure);
        return session.waitForFaultCleanup();
      }),
    );
    this.#collectSessionCleanupFailures(sessions, sessionResults);
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    await Promise.allSettled([...this.#opening]);
    const revocationResults = await Promise.allSettled(
      [...this.#pendingRevocations].map((sessionId) => this.#clearSessionEnvironment(sessionId)),
    );
    this.#revocationFailureErrors.clear();
    const [connectionResult] = this.#transportIdleClosed
      ? [{ status: "fulfilled" as const, value: undefined }]
      : await Promise.allSettled([this.#connection.close()]);
    this.#processStopped =
      this.#transportIdleClosed ||
      connectionResult.status === "fulfilled" ||
      this.#connection.processStopped === true;
    throwCleanupFailures(
      [...this.#retainedSessionCleanupResults(), ...revocationResults, connectionResult],
      this.#openingCleanupFailures,
    );
  }

  async #performNormalClose(): Promise<void> {
    this.#cancelIdleTimer();
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter closed"));
    if (this.#idleClosing) await this.#idleClosing.catch(() => undefined);
    this.#removeConnectionFaultListener();
    const sessions = [...this.#sessions];
    const sessionResults = await Promise.allSettled(sessions.map((session) => session.close()));
    this.#collectSessionCleanupFailures(sessions, sessionResults);
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    await Promise.allSettled([...this.#opening]);
    const revocationResults = await Promise.allSettled(
      [...this.#pendingRevocations].map((sessionId) => this.#clearSessionEnvironment(sessionId)),
    );
    this.#revocationFailureErrors.clear();
    const [connectionResult] = this.#transportIdleClosed
      ? [{ status: "fulfilled" as const, value: undefined }]
      : await Promise.allSettled([this.#connection.close()]);
    this.#processStopped =
      this.#transportIdleClosed ||
      connectionResult.status === "fulfilled" ||
      this.#connection.processStopped === true;
    await Promise.allSettled([...this.#inflight, this.#eventRecovery]);
    throwCleanupFailures(
      [...this.#retainedSessionCleanupResults(), ...revocationResults, connectionResult],
      this.#openingCleanupFailures,
    );
  }
}

class AdapterOperationError extends Error {
  constructor(readonly harnessError: HarnessError) {
    super(harnessError.message);
    this.name = "AdapterOperationError";
  }
}

interface ResolvedCreateConfiguration {
  readonly model?: DeepSeekModelSelection;
  readonly permissionModeId?: HarnessPermissionModeId;
  readonly unattended: boolean;
}

function verifyCreateConfiguration(
  requested: ResolvedCreateConfiguration | undefined,
  observed: ReturnType<typeof readModernConfigurationSnapshot>,
): void {
  if (!requested) return;
  if (
    requested.model &&
    (observed.model.selection.provider !== requested.model.provider ||
      observed.model.selection.model !== requested.model.model ||
      (requested.model.reasoningEffort !== undefined &&
        observed.model.selection.reasoningEffort !== requested.model.reasoningEffort))
  ) {
    throw new AdapterOperationError({
      code: "nativeFailure",
      message: "DeepSeek Harness did not preserve the requested Model configuration",
      retryable: false,
    });
  }
  if (
    requested.permissionModeId &&
    observed.state.effectivePermissionModeId !== requested.permissionModeId
  ) {
    throw new AdapterOperationError({
      code: "nativeFailure",
      message: "DeepSeek Harness did not preserve the requested Permission Mode",
      retryable: false,
    });
  }
}

function resolveCreateConfiguration(
  input: Extract<OpenSessionInput, { kind: "create" }>,
  modelCatalog: ModernModelCatalogSnapshot,
  permissionModes: HarnessPermissionModeCatalog | null,
): ResolvedCreateConfiguration {
  let model: DeepSeekModelSelection | undefined;
  if (input.model || input.thinkingOptionId) {
    const requestedModel = input.model ?? modelCatalog.catalog.defaultModel;
    if (!requestedModel) {
      throw new AdapterOperationError({
        code: "invalidRequest",
        message: "DeepSeek Harness has no default Model for the requested Thinking option",
        retryable: false,
      });
    }
    model = modernSelectionForModel(modelCatalog, requestedModel, input.thinkingOptionId);
  }

  const unattended = input.executionPolicy === "unattended-full-access";
  const permissionModeId =
    input.permissionModeId ??
    (unattended ? harnessPermissionModeIdSchema.parse(DELEGATION_PERMISSION_PRESET) : undefined);
  if (permissionModeId && !permissionModes?.modes.some(({ id }) => id === permissionModeId)) {
    throw new AdapterOperationError({
      code: permissionModes ? "invalidRequest" : "unsupported",
      message: unattended
        ? "DeepSeek Harness does not expose the required danger-full-access Permission Mode"
        : "DeepSeek Harness Permission Mode is unavailable",
      retryable: false,
    });
  }
  return {
    ...(model ? { model } : {}),
    ...(permissionModeId ? { permissionModeId } : {}),
    unattended,
  };
}

function delegationPermissionIsApplied(events: readonly ModernJournalEvent[]): boolean {
  let preset: string | undefined;
  let sandboxMode: string | undefined;
  let approvalPolicy: string | undefined;
  for (const event of events) {
    if (!isRecord(event.data)) continue;
    if (event.type === "permission/preset" && typeof event.data.preset === "string") {
      preset = event.data.preset;
    } else if (event.type === "sandbox/mode" && typeof event.data.mode === "string") {
      sandboxMode = event.data.mode;
    } else if (event.type === "approval/policy" && typeof event.data.policy === "string") {
      approvalPolicy = event.data.policy;
    }
  }
  return (
    preset === DELEGATION_PERMISSION_PRESET &&
    sandboxMode === DELEGATION_PERMISSION_PRESET &&
    approvalPolicy === "never"
  );
}

function modernSessionId(ref: unknown, operation: "resume" | "roll back"): string {
  const parsed = nativeSessionRefSchema.safeParse(ref);
  if (
    !parsed.success ||
    parsed.data.harnessId !== DEEPSEEK_HARNESS_ID ||
    !sessionLocatorMatches(parsed.data.locator)
  ) {
    throw new AdapterOperationError({
      code: "invalidRequest",
      message: `DeepSeek Harness cannot ${operation} this Native Session Ref`,
      retryable: false,
    });
  }
  return parsed.data.nativeSessionId;
}

function parseModernForkInput(
  input: Extract<OpenSessionInput, { kind: "fork" }>,
  profile: DeepSeekModernProfile,
): ParsedModernForkInput {
  const source = nativeSessionRefSchema.safeParse(input.sourceRef);
  const checkpoint = nativeCheckpointRefSchema.safeParse(input.checkpoint);
  if (
    !source.success ||
    !checkpoint.success ||
    source.data.harnessId !== DEEPSEEK_HARNESS_ID ||
    checkpoint.data.harnessId !== DEEPSEEK_HARNESS_ID ||
    !sessionLocatorMatches(source.data.locator) ||
    !checkpointLocatorMatches(checkpoint.data.locator, profile) ||
    checkpoint.data.nativeSessionId !== source.data.nativeSessionId
  ) {
    throw new AdapterOperationError({
      code: "invalidRequest",
      message: "DeepSeek Harness Fork references do not identify one Modern Native Session",
      retryable: false,
    });
  }
  return {
    sourceSessionId: source.data.nativeSessionId,
    checkpointId: checkpoint.data.checkpointId,
  };
}

/**
 * A Native Session may be reopened after the CLI changed: codexhost only ever wrote no locator
 * (V0 era) or the probed `dshVersion` (V3/V4 eras). DSH migrates the Session to V4 itself and its
 * history must still pass V4 validation; checkpoints stay bound to the exact version.
 */
function sessionLocatorMatches(locator: unknown): boolean {
  return (
    locator === undefined ||
    (isRecord(locator) &&
      Reflect.ownKeys(locator).length === 1 &&
      typeof locator.dshVersion === "string" &&
      isDeepSeekSemVer(locator.dshVersion))
  );
}

function checkpointLocatorMatches(locator: unknown, profile: DeepSeekModernProfile): boolean {
  return (
    isRecord(locator) &&
    Reflect.ownKeys(locator).length === 1 &&
    locator.dshVersion === profile.version
  );
}

function forkCheckpointError(): AdapterOperationError {
  return new AdapterOperationError({
    code: "checkpointNotFound",
    message: "DeepSeek Harness Fork Checkpoint is unavailable",
    retryable: false,
  });
}

function forkProtocolError(): AdapterOperationError {
  return new AdapterOperationError({
    code: "protocolError",
    message: "DeepSeek Harness Fork did not reproduce the requested Native history prefix",
    retryable: false,
  });
}

function rollbackProtocolError(): AdapterOperationError {
  return new AdapterOperationError({
    code: "protocolError",
    message: "DeepSeek Harness last-Turn rollback did not create the expected replacement Session",
    retryable: false,
  });
}

function currentModernAgentPreset(journal: ModernJournal): string {
  const agentPreset = journal.projections.values.agentPreset;
  if (typeof agentPreset !== "string" || agentPreset.trim() === "") {
    throw rollbackProtocolError();
  }
  return agentPreset;
}

function forkRemoteFailure(failure: ModernRemoteFailure): HarnessError {
  if (failure.code === "session/fork-unavailable") {
    return {
      code: "checkpointNotFound",
      message: "DeepSeek Harness Fork Checkpoint is unavailable",
      retryable: false,
      diagnostic: "session/fork-unavailable",
    };
  }
  if (failure.code === "session/workspace-attach-failed") {
    return {
      code: "nativeFailure",
      message:
        "DeepSeek Harness created the Fork child, but codexhost did not adopt it after workspace attachment failed",
      retryable: false,
      diagnostic: "session/workspace-attach-failed",
    };
  }
  const knownCode = [
    "session/not-found",
    "session/agent-busy",
    "gateway/bad-request",
    "gateway/internal",
    "session/conflict",
    "agent-preset/conflict",
    "authenticationRequired",
    "notInstalled",
    "processExited",
  ].includes(failure.code)
    ? failure.code
    : "session/fork-error";
  return {
    ...nativeFailure(knownCode, "DeepSeek Harness Fork failed"),
    retryable: false,
  };
}

function remoteFailure(endpoint: string, failure: ModernRemoteFailure): HarnessError {
  const safe = sanitizeModernRemoteFailure(failure);
  return nativeFailure(safe.code, `DeepSeek Harness ${endpoint} failed: ${safe.message}`);
}

function nativeFailure(nativeCode: string, message: string): HarnessError {
  const code =
    nativeCode === "session/not-found"
      ? "sessionNotFound"
      : nativeCode === "session/agent-busy"
        ? "sessionBusy"
        : nativeCode === "gateway/bad-request" ||
            nativeCode === "session/conflict" ||
            nativeCode === "agent-preset/conflict"
          ? "invalidRequest"
          : nativeCode === "authenticationRequired" || nativeCode.includes("auth")
            ? "authenticationRequired"
            : nativeCode === "notInstalled"
              ? "notInstalled"
              : nativeCode === "processExited"
                ? "processExited"
                : "nativeFailure";
  return sanitizedHarnessError({
    code,
    message,
    retryable: code === "sessionBusy" || code === "processExited",
    diagnostic: nativeCode,
  });
}

function toHarnessError(error: unknown, fallback: HarnessError["code"]): HarnessError {
  if (error instanceof AdapterOperationError) return sanitizedHarnessError(error.harnessError);
  if (error instanceof ModernEventGatewayError) {
    const code =
      error.code === "closed"
        ? "invalidState"
        : error.code === "protocolError" || error.code === "resourceLimit"
          ? "protocolError"
          : error.code === "remoteError"
            ? "nativeFailure"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernRemoteConnectionError) {
    if (error.code === "cancelled") {
      return sanitizedHarnessError({
        code: "unavailable",
        message: error.message,
        retryable: true,
        diagnostic: error.nativeCode ?? error.code,
      });
    }
    return sanitizedHarnessError({
      code: error.code,
      message: error.message,
      retryable: error.code === "unavailable" || error.code === "processExited",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernControlStoreError) {
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited" ||
      error.code === "protocolError" ||
      error.code === "unavailable"
        ? error.code
        : error.code === "closed" || error.code === "detached"
          ? "invalidState"
          : error.code === "resourceLimit"
            ? "protocolError"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  if (
    error instanceof ModernJournalError ||
    error instanceof ModernModelCatalogError ||
    error instanceof ModernPermissionModeError
  ) {
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited"
        ? error.code
        : error.code === "protocolError" || error.code === "limitExceeded"
          ? "protocolError"
          : "unavailable";
    if (error.code === "remoteError" && error.nativeCode) {
      return nativeFailure(error.nativeCode, error.message);
    }
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  if (error instanceof ModernSessionListError) {
    if (error.code === "remoteError") {
      return nativeFailure(
        error.nativeCode ?? "session/list-error",
        "DeepSeek Harness Session list failed",
      );
    }
    const code =
      error.code === "cancelled"
        ? "unavailable"
        : error.code === "limitExceeded"
          ? "protocolError"
          : error.code;
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernHistoryError) {
    return sanitizedHarnessError({
      code: "protocolError",
      message: error.message,
      retryable: false,
      diagnostic: error.code,
    });
  }
  if (error instanceof ModernConfigurationError) {
    return sanitizedHarnessError(modernConfigurationHarnessError(error));
  }
  return sanitizedHarnessError({
    code: fallback,
    message: error instanceof AggregateError ? error.message : "DeepSeek Harness operation failed",
    retryable: fallback === "unavailable" || fallback === "nativeFailure",
  });
}
