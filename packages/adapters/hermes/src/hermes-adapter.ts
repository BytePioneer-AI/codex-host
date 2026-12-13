import { HERMES_COMMAND_CATALOG } from "./hermes-commands.js";
import { createHash } from "node:crypto";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessError,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionImportCandidate,
  HarnessSessionImportSource,
  HarnessSolsticeCapability,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  type HarnessId,
  type HarnessThinkingOption,
} from "@codexhost/shared-contracts";
import { HermesTransportError } from "./hermes-transport.js";
import type { HermesSessionListOptions } from "./gateway-session-list.js";
import {
  catalogModelsFromInventory,
  HermesInventoryError,
  HermesInventoryTimeoutError,
  HermesConfigurationRequiredError,
  readHermesModelInventory,
  type HermesGatewayModelSelection,
  type HermesInventory,
} from "./hermes-inventory.js";
import { listHermesSessionCandidates, resolveHermesSessionCandidate } from "./hermes-import.js";
import type { HermesSession } from "./hermes-session.js";
import { HermesExecutableError, resolveHermesExecutable } from "./command.js";
import { HermesGatewayTransport } from "./gateway-transport.js";
import { GatewayTransportPool, startGatewayTransport } from "./gateway-transport-pool.js";
import type { HermesPythonRuntime } from "./hermes-runtime.js";
import { HermesGatewayHistoryError } from "./gateway-history.js";
import { normalizeStoredHermesModelRef } from "./hermes-models.js";
import {
  hermesGatewayThinkingOptions,
  hermesThinkingOptionsForEfforts,
} from "./gateway-session-transport.js";
import type { HarnessUsageStatisticsCapability } from "@codexhost/harness-adapter";
import { createHermesUsageStatistics } from "./usage-statistics.js";
import { createHermesAuthCapability } from "./auth.js";
import { createHermesSolsticeCapability } from "./solstice.js";
import {
  gatewayCapabilities,
  gatewayPermissionModes,
  isGatewayRef,
  openGatewaySession,
} from "./gateway-open.js";

const hermesHarnessId: HarnessId = harnessIdSchema.parse("hermes");
export interface HermesAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
}
const IMPORT_TIMEOUT_MS = 20_000;
const HERMES_GOOGLE_PROVIDER_ID = "google-ai-ultra";

export class HermesAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredHermesModelRef;
  readonly commandCatalog = HERMES_COMMAND_CATALOG;
  readonly liveCommandCatalog = true;
  readonly harnessId: HarnessId = hermesHarnessId;
  readonly sessionImport = {
    listCandidates: (): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> =>
      this.#listImportCandidates(),
    resolveCandidate: (
      nativeSessionId: string,
    ): Promise<HarnessResult<HarnessSessionImportSource>> =>
      this.#resolveImportCandidate(nativeSessionId),
  };
  #options: HermesAdapterOptions;
  #inspectionCache: HarnessInspection | null = null;
  #lastInventory: HermesInventory | null = null;
  #inventoryRead: Promise<HermesInventory> | null = null;
  #inspectionCacheScope: string | null = null;
  #sessions = new Set<HermesSession>();
  #importReads = new Map<AbortController, Promise<void> | null>();
  #closed = false;
  #gatewayTransports = new Set<HermesGatewayTransport>();
  #gatewayPool = new GatewayTransportPool(2);
  #gatewayProbes = new Map<string, Promise<HermesPythonRuntime | null>>();
  #openingNativeIds = new Set<string>();
  readonly usageStatistics: HarnessUsageStatisticsCapability;
  readonly auth: HarnessAuthCapability;
  readonly solstice: HarnessSolsticeCapability;
  readonly #disposeSolstice: () => void;
  constructor(options: HermesAdapterOptions = {}) {
    this.#options = options;
    // Read-only over Hermes' own state database for global usage statistics; no CLI is started.
    this.usageStatistics = createHermesUsageStatistics(options.environment ?? process.env);
    const onAuthMutated = () => {
      this.#invalidateRuntimeCaches();
    };
    const solsticeCapability = createHermesSolsticeCapability({
      ...(options.command ? { command: options.command } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      onMutated: onAuthMutated,
    });
    this.solstice = solsticeCapability;
    this.#disposeSolstice = solsticeCapability.dispose;
    this.auth = createHermesAuthCapability({
      ...(options.command ? { command: options.command } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      onMutated: onAuthMutated,
    });
  }

  #invalidateRuntimeCaches(): void {
    this.#inspectionCache = null;
    this.#inspectionCacheScope = null;
    this.#lastInventory = null;
    this.#inventoryRead = null;
    this.#gatewayProbes.clear();
    void this.#gatewayPool.drain();
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    const cwd = input.cwd ?? process.cwd();
    if (!input.refresh && this.#inspectionCache && this.#inspectionCacheScope === cwd)
      return this.#inspectionCache;
    if (input.refresh) this.#gatewayProbes.clear();
    try {
      if (!(await this.#gatewayRuntime(cwd, this.#effectiveEnvironment())))
        throw new HermesTransportError(
          "unavailable",
          "Hermes requires a Gateway with exclusive turn support; ACP chat fallback is not supported",
        );
      const catalog = catalogModelsFromInventory(await this.#readInventory());
      const inspection: HarnessInspection = {
        status: "ready",
        catalog: {
          models: catalog.models.map(({ ref, label, reasoningEfforts }) => ({
            ref,
            label,
            ...(Array.isArray(reasoningEfforts)
              ? {
                  supportedThinkingOptionIds: hermesThinkingOptionsForEfforts(reasoningEfforts).map(
                    ({ id }) => id,
                  ),
                }
              : {}),
          })),
          thinkingOptions: hermesGatewayThinkingOptions,
          ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
        },
        permissionModes: gatewayPermissionModes(),
        capabilities: gatewayCapabilities,
      };
      if (!this.#closed) {
        this.#inspectionCache = inspection;
        this.#inspectionCacheScope = cwd;
      }
      return inspection;
    } catch (error) {
      return inspectionFromTransportError(error);
    }
  }

  async #readInventory(): Promise<HermesInventory> {
    if (this.#inventoryRead) return this.#inventoryRead;
    const executable = resolveHermesExecutable({
      ...(this.#options.command ? { command: this.#options.command } : {}),
      ...(this.#options.environment ? { environment: this.#options.environment } : {}),
    });
    const read = readHermesModelInventory(executable, 20_000, {
      ...(this.#options.environment ? { environment: this.#options.environment } : {}),
    })
      .then((inventory) => {
        if (this.#inventoryRead !== read) return inventory;
        if (inventory.configured === false) {
          this.#lastInventory = null;
          this.#inspectionCache = null;
          this.#inspectionCacheScope = null;
          throw new HermesConfigurationRequiredError();
        }
        if (!this.#closed) this.#lastInventory = inventory;
        return inventory;
      })
      .catch((error: unknown) => {
        // A slow catalog refresh does not invalidate a previously read native catalog.
        if (error instanceof HermesInventoryTimeoutError && this.#lastInventory)
          return this.#lastInventory;
        throw error;
      })
      .finally(() => {
        if (this.#inventoryRead === read) {
          this.#inventoryRead = null;
        }
      });
    this.#inventoryRead = read;
    return read;
  }

  async #gatewayModelSelection(
    modelId: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<HermesGatewayModelSelection | undefined> {
    if (!modelId.includes(":")) return undefined;
    // Hermes rewrites a qualified Google pick to google-ai-ultra/<model>.
    // Its explicit provider route preserves the literal Gemini model name.
    const googlePrefix = `${HERMES_GOOGLE_PROVIDER_ID}:`;
    if (modelId.startsWith(googlePrefix) && modelId.length > googlePrefix.length)
      return { provider: HERMES_GOOGLE_PROVIDER_ID, model: modelId.slice(googlePrefix.length) };
    const base = this.#effectiveEnvironment();
    const sameProfile = [
      "HOME",
      "USERPROFILE",
      "HERMES_HOME",
      "HERMES_DATA_DIR_SUFFIX",
      "PATH",
    ].every((key) => base[key] === environment[key]);
    const inventory = sameProfile
      ? (this.#lastInventory ?? (await this.#readInventory()))
      : await readHermesModelInventory(
          resolveHermesExecutable({ ...this.#options, environment }),
          20_000,
          { environment },
        );
    const matches = inventory.models.filter((row) => row.modelId === modelId);
    const selection = matches[0]?.gatewaySelection;
    if (
      matches.some(
        (row) =>
          row.gatewaySelection?.model !== selection?.model ||
          row.gatewaySelection?.provider !== selection?.provider,
      )
    )
      throw new HermesInventoryError("Hermes Model matches multiple Provider routes");
    return selection;
  }

  #thinkingOptionsForModel(modelId: string): HarnessThinkingOption[] | undefined {
    const models = this.#lastInventory?.models;
    if (!models) return undefined;
    const matches = models.filter(
      (row) =>
        row.available !== false &&
        (row.modelId === modelId || row.modelIdAliases?.includes(modelId)),
    );
    const first = matches[0];
    if (!first || !Array.isArray(first.reasoningEfforts)) return undefined;
    const resolved = hermesThinkingOptionsForEfforts(first.reasoningEfforts);
    const key = resolved.map(({ id }) => id).join(",");
    if (
      matches.some(
        (row) =>
          !Array.isArray(row.reasoningEfforts) ||
          hermesThinkingOptionsForEfforts(row.reasoningEfforts)
            .map(({ id }) => id)
            .join(",") !== key,
      )
    ) {
      return undefined;
    }
    return resolved;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
    if (typeof input.cwd !== "string" || input.cwd.trim().length === 0)
      return failure("invalidRequest", "open requires a cwd");
    const nativeRef =
      input.kind === "create" ? null : input.kind === "resume" ? input.nativeRef : input.sourceRef;
    if (nativeRef && nativeRef.harnessId !== this.harnessId)
      return failure("invalidRequest", "Native Ref does not belong to Hermes");
    // Import discovery still returns an unmarked native SessionDB identity.
    // Resume it through the real Gateway; never invent a Gateway locator before confirmation.
    if (nativeRef && !isGatewayRef(nativeRef) && !(input.kind === "resume" && !nativeRef.locator))
      return failure(
        "unsupported",
        "Hermes chat Sessions require a supported Gateway native reference",
      );
    const environment = this.#effectiveEnvironment(input.environment);
    try {
      const runtime = await this.#gatewayRuntime(input.cwd, environment);
      if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
      if (!runtime)
        return failure(
          "unavailable",
          "Hermes requires a Gateway with exclusive turn support; ACP chat fallback is not supported",
        );
      return this.#openGateway(input, runtime, environment);
    } catch (error) {
      if (error instanceof HermesExecutableError) return failure("notInstalled", error.message);
      return failure(
        "unavailable",
        `Hermes gateway runtime failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
  }

  async #gatewayRuntime(
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<HermesPythonRuntime | null> {
    const serialized = JSON.stringify(
      Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
    );
    const key = `${cwd}:${createHash("sha256").update(serialized).digest("hex")}`;
    let pending = this.#gatewayProbes.get(key);
    if (!pending) {
      pending = HermesGatewayTransport.probe(
        resolveHermesExecutable({
          ...(this.#options.command ? { command: this.#options.command } : {}),
          environment,
        }),
        cwd,
        environment,
      );
      this.#gatewayProbes.set(key, pending);
    }
    return pending;
  }
  async #openGateway(
    input: OpenSessionInput,
    runtime: HermesPythonRuntime,
    environment: NodeJS.ProcessEnv,
  ): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
    const ref = input.kind === "resume" ? input.nativeRef : null;
    if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
      const source = [...this.#sessions].find(
        (s) => s.initialState.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
      );
      if (source?.busy)
        return failure(
          "sessionBusy",
          "Cannot derive a Hermes Session while its source Turn is active",
          true,
        );
    }
    const owned = (id: string) =>
      this.#openingNativeIds.has(id) ||
      [...this.#sessions].some((session) => session.initialState.nativeRef?.nativeSessionId === id);
    if (ref && owned(ref.nativeSessionId))
      return failure("sessionBusy", "This Hermes Session already has an owner", true);
    if (ref) this.#openingNativeIds.add(ref.nativeSessionId);
    // Warm pool first: a settled session's bridge is a stateless pipe to the
    // resident gateway and serves the next open without a fresh spawn. The
    // acquire/start happens INSIDE the guarded region: a failed start must
    // still release the resume ownership marker above, or every later resume
    // of this Session reports sessionBusy forever.
    let transport!: HermesGatewayTransport;
    try {
      transport =
        this.#gatewayPool.acquire(runtime, input.cwd, environment) ??
        (await startGatewayTransport(
          runtime,
          input.cwd,
          environment,
          this.#options.commandTimeoutMs,
        ));
      this.#gatewayTransports.add(transport);
      let inheritedMode: string | undefined;
      if (input.kind === "fork") {
        const source = [...this.#sessions].find(
          (s) => s.initialState.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
        );
        const snapshot = await source?.readSnapshot();
        if (snapshot?.ok) inheritedMode = snapshot.value.state?.effectivePermissionModeId;
      }
      const session = await openGatewaySession(
        input,
        transport,
        (settled) => {
          this.#sessions.delete(settled);
          this.#gatewayTransports.delete(transport);
          // The bridge outlives the session: hand it back for the next open
          // (release discards it when it faulted meanwhile).
          this.#gatewayPool.release(transport);
        },
        inheritedMode,
        (modelId) => this.#gatewayModelSelection(modelId, environment),
        (modelId) => this.#thinkingOptionsForModel(modelId),
      );
      if (this.#closed) {
        await session.close();
        return failure("invalidState", "Hermes Adapter is closed");
      }
      this.#sessions.add(session);
      return { ok: true, value: session };
    } catch (error) {
      if (transport) {
        await transport.close().catch(() => undefined);
        this.#gatewayTransports.delete(transport);
      }
      return failure(
        error instanceof HermesGatewayHistoryError ? error.code : "nativeFailure",
        error instanceof Error ? error.message : "Hermes gateway open failed",
      );
    } finally {
      if (ref) this.#openingNativeIds.delete(ref.nativeSessionId);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#disposeSolstice();
    this.#inspectionCache = null;
    this.#inspectionCacheScope = null;
    this.#lastInventory = null;
    this.#inventoryRead = null;
    this.#gatewayProbes.clear();
    const readers = [...this.#importReads];
    for (const [controller] of readers) controller.abort();
    await this.auth.dispose?.();
    await Promise.all(readers.map(([, settled]) => settled));
    this.#importReads.clear();
    const sessions = [...this.#sessions];
    this.#sessions.clear();
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));

    await Promise.all([...this.#gatewayTransports].map((transport) => transport.close()));
    this.#gatewayTransports.clear();
    await this.#gatewayPool.close();
  }
  #effectiveEnvironment(environment?: Record<string, string | undefined>): NodeJS.ProcessEnv {
    return { ...(this.#options.environment ?? process.env), ...(environment ?? {}) };
  }

  async #withImportReader<T>(
    action: (options: HermesSessionListOptions) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    this.#importReads.set(controller, null);
    let settle: (() => void) | undefined;
    try {
      const cwd = process.cwd();
      const environment = Object.fromEntries(
        Object.entries(this.#effectiveEnvironment()).filter(
          ([key]) => key !== "CODEXHOST_THREAD_ID",
        ),
      );
      const runtime = await this.#gatewayRuntime(cwd, environment);
      controller.signal.throwIfAborted();
      if (!runtime)
        throw new HermesTransportError(
          "unavailable",
          "Hermes requires an available Gateway runtime",
        );
      this.#importReads.set(
        controller,
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
      );
      const value = await action({
        runtime,
        cwd,
        environment,
        signal: controller.signal,
        timeoutMs: this.#options.commandTimeoutMs ?? IMPORT_TIMEOUT_MS,
      });
      controller.signal.throwIfAborted();
      return value;
    } finally {
      this.#importReads.delete(controller);
      settle?.();
    }
  }
  async #listImportCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> {
    if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
    try {
      return {
        ok: true,
        value: await this.#withImportReader((options) => listHermesSessionCandidates(options)),
      };
    } catch (error) {
      if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
      return importFailure(error);
    }
  }
  async #resolveImportCandidate(
    nativeSessionId: string,
  ): Promise<HarnessResult<HarnessSessionImportSource>> {
    if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
    try {
      const source = await this.#withImportReader((options) =>
        resolveHermesSessionCandidate({ ...options, nativeSessionId }),
      );
      if (!source)
        return failure("sessionNotFound", `Hermes Session ${nativeSessionId} no longer exists`);
      return { ok: true, value: source };
    } catch (error) {
      if (this.#closed) return failure("invalidState", "Hermes Adapter is closed");
      return importFailure(error);
    }
  }
}
function inspectionFromTransportError(error: unknown): HarnessInspection {
  if (error instanceof HermesExecutableError)
    return {
      status: "notInstalled",
      error: { code: "HERMES_NOT_FOUND", message: error.message, retryable: false },
    };
  if (error instanceof HermesConfigurationRequiredError)
    return {
      status: "unavailable",
      error: { code: "configurationRequired", message: error.message, retryable: false },
    };
  if (error instanceof HermesTransportError) {
    if (error.kind === "notInstalled")
      return {
        status: "notInstalled",
        error: { code: "HERMES_NOT_FOUND", message: error.message, retryable: false },
      };
    if (error.kind === "authenticationRequired")
      return {
        status: "unavailable",
        error: { code: "HERMES_AUTH_REQUIRED", message: error.message, retryable: true },
      };
  }
  return {
    status: "error",
    error: {
      code: "HERMES_UNAVAILABLE",
      message: error instanceof Error ? error.message : "Hermes inspection failed",
      retryable: true,
    },
  };
}
function importFailure(error: unknown): HarnessResult<never> {
  if (error instanceof HermesExecutableError) return failure("notInstalled", error.message);
  if (error instanceof HermesTransportError)
    return failure(
      error.kind === "notInstalled" ? "notInstalled" : "unavailable",
      error.message,
      error.kind !== "notInstalled",
    );
  return failure(
    "nativeFailure",
    error instanceof Error ? error.message : "Hermes import discovery failed",
  );
}
function failure(
  code: HarnessError["code"],
  message: string,
  retryable = false,
): HarnessResult<never> {
  return { ok: false, error: { code, message, retryable } };
}
