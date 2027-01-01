import { isDeepStrictEqual } from "node:util";
import {
  harnessAuthStatusSchema,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessModelRef,
} from "@codexhost/shared-contracts";
import { createOpenCodeUsageStatistics } from "./usage-statistics.js";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionImportCapability,
  HarnessUsageStatisticsCapability,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  OpenCodeAdapter as V1Adapter,
  openCodeCommandCatalog,
  type OpenCodeAdapterOptions,
  type OpenCodeAdapterDependencies,
} from "./opencode-adapter.js";
import { OpenCodeExecutableError } from "./command.js";
import { detectOpenCode } from "./version.js";
import { V2Adapter } from "./v2/adapter.js";
import { createOpenCodeV2Auth, type V2AuthConnection } from "./v2/auth.js";
import {
  normalizeStoredOpenCodeModelRef,
  normalizeStoredOpenCodeThinkingOptionId,
  type OpenCodeModelCatalogSnapshot,
} from "./model-catalog.js";
import { harnessId, failure } from "./v2/state.js";

/** Version routing belongs to the plugin. Native session data never crosses protocols. */
export class OpenCodeAdapter implements HarnessAdapter {
  readonly harnessId = harnessId;
  readonly liveCommandCatalog = true;
  readonly commandCatalog = openCodeCommandCatalog;
  readonly #inspectedModels = new Map<string, OpenCodeModelCatalogSnapshot>();
  readonly #inspectionCache = new Map<string, HarnessInspection>();
  readonly #inspectionInFlight = new Map<string, Promise<HarnessInspection>>();
  readonly normalizeStoredModelRef: NonNullable<HarnessAdapter["normalizeStoredModelRef"]> = (
    ref,
    catalog,
  ) => {
    let match: HarnessModelRef | undefined;
    for (const models of this.#inspectedModels.values()) {
      if (!isDeepStrictEqual(models.catalog, catalog)) continue;
      const candidate = normalizeStoredOpenCodeModelRef(ref, models.index);
      if (!candidate || (match && match.id !== candidate.id)) return undefined;
      match = candidate;
    }
    return match;
  };
  readonly normalizeStoredThinkingOptionId: NonNullable<
    HarnessAdapter["normalizeStoredThinkingOptionId"]
  > = (id, catalog, model) => normalizeStoredOpenCodeThinkingOptionId(id, catalog, model);
  readonly #adapters = new Set<HarnessAdapter>();
  #v2Auth: HarnessAuthCapability | undefined;
  #v2AuthExecutable: string | undefined;
  #closed = false;
  readonly usageStatistics: HarnessUsageStatisticsCapability;
  readonly auth: HarnessAuthCapability;
  constructor(
    readonly options: OpenCodeAdapterOptions = {},
    readonly dependencies?: OpenCodeAdapterDependencies & {
      createV2AuthConnection?: (options: OpenCodeAdapterOptions, cwd: string) => V2AuthConnection;
    },
  ) {
    // Read-only over OpenCode's database for both protocol versions; no CLI is started.
    this.usageStatistics = createOpenCodeUsageStatistics(options.environment ?? process.env);
    this.auth = {
      handle: (params) => this.#handleAuth(params),
      dispose: () => this.#disposeAuth(),
    };
  }

  async #handleAuth(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#closed) {
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [],
        error: "OpenCode Adapter is closed",
      });
    }
    if (
      this.#v2Auth &&
      (params.action === "loginStatus" ||
        params.action === "loginSubmit" ||
        params.action === "loginCancel")
    ) {
      return this.#v2Auth.handle(params);
    }
    const baseOptions: OpenCodeAdapterOptions = {
      ...this.options,
      environment: { ...(this.options.environment ?? process.env) },
    };
    let detected: { executable: string | undefined; major: 1 | 2 };
    try {
      detected =
        this.dependencies && !this.dependencies.createV2AuthConnection
          ? { executable: baseOptions.command, major: 1 as const }
          : await detectOpenCode(baseOptions);
    } catch (error) {
      const message =
        error instanceof OpenCodeExecutableError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [],
        error: message.slice(0, 1024),
      });
    }
    if (this.#closed) {
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [],
        error: "OpenCode Adapter is closed",
      });
    }
    if (detected.major !== 2) {
      await this.#disposeAuth();
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [],
        error:
          "In-app OpenCode authentication requires OpenCode v2. Upgrade OpenCode CLI to v2 to manage providers and accounts here.",
      });
    }
    if (!this.#v2Auth || this.#v2AuthExecutable !== detected.executable) {
      await this.#disposeAuth();
      const pinned: OpenCodeAdapterOptions = {
        ...baseOptions,
        ...(detected.executable ? { command: detected.executable } : {}),
      };
      this.#v2AuthExecutable = detected.executable;
      this.#v2Auth = createOpenCodeV2Auth({
        serverOptions: pinned,
        onMutated: () => {
          this.#inspectedModels.clear();
          this.#inspectionCache.clear();
          this.#inspectionInFlight.clear();
        },
        ...(this.dependencies?.createV2AuthConnection
          ? { createConnection: this.dependencies.createV2AuthConnection }
          : {}),
      });
    }
    return this.#v2Auth.handle(params);
  }

  async #disposeAuth(): Promise<void> {
    const auth = this.#v2Auth;
    this.#v2Auth = undefined;
    this.#v2AuthExecutable = undefined;
    await auth?.dispose?.();
  }

  async #select(environment?: NodeJS.ProcessEnv, input?: OpenSessionInput) {
    if (this.#closed) throw new Error("OpenCode Adapter is closed");
    const options = {
      ...this.options,
      environment: { ...(this.options.environment ?? process.env), ...environment },
    };
    const detected = this.dependencies
      ? { executable: options.command, major: 1 as const }
      : await detectOpenCode(options);
    if (this.#closed) throw new Error("OpenCode Adapter closed during version detection");
    if (input && input.kind !== "create") {
      const ref = input.kind === "resume" ? input.nativeRef : input.sourceRef;
      const locator = ref.locator;
      const nativeMajor =
        locator && typeof locator === "object" && !Array.isArray(locator) && locator.protocol === 2
          ? 2
          : 1;
      if (nativeMajor !== detected.major)
        throw new Error(
          `This OpenCode Session requires v${nativeMajor}; selected CLI is v${detected.major}. Select the matching installation with CODEXHOST_OPENCODE_COMMAND. codexhost does not migrate histories.`,
        );
    }
    const pinned = { ...options, ...(detected.executable ? { command: detected.executable } : {}) };
    const adapter =
      detected.major === 2 ? new V2Adapter(pinned) : new V1Adapter(pinned, this.dependencies);
    this.#adapters.add(adapter);
    return adapter;
  }

  readonly sessionImport: HarnessSessionImportCapability = {
    listCandidates: () => this.#discover((imports) => imports.listCandidates()),
    resolveCandidate: (nativeSessionId) =>
      this.#discover((imports) => imports.resolveCandidate(nativeSessionId)),
  };

  /** Session import follows the selected CLI's protocol, like every other operation. */
  async #discover<T>(
    read: (imports: V2Adapter["sessionImport"]) => Promise<HarnessResult<T>>,
  ): Promise<HarnessResult<T>> {
    if (this.#closed)
      return { ok: false, error: failure("OpenCode Adapter is closed", "invalidState") };
    let adapter: HarnessAdapter | undefined;
    try {
      adapter = await this.#select();
      if (!(adapter instanceof V2Adapter))
        return {
          ok: false,
          // v1 answers per project only; there is no native listing across projects to import from.
          error: failure("OpenCode Session import requires OpenCode v2", "unsupported"),
        };
      return await read(adapter.sessionImport);
    } catch (error) {
      return {
        ok: false,
        error: this.#closed
          ? failure("OpenCode Adapter is closed", "invalidState")
          : normalize(error),
      };
    } finally {
      if (adapter) {
        await adapter.close();
        this.#adapters.delete(adapter);
      }
    }
  }

  async inspect(input: { cwd?: string; refresh?: boolean } = {}): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "error",
        error: failure("OpenCode Adapter is closed", "unavailable"),
      };
    }
    const cwd = input.cwd ?? process.cwd();
    if (input.refresh) {
      this.#inspectionCache.clear();
      this.#inspectionInFlight.clear();
    } else {
      const inFlight = this.#inspectionInFlight.get(cwd);
      if (inFlight) return inFlight;
      const cached = this.#inspectionCache.get(cwd);
      if (cached) return cached;
    }
    const inspection = this.#inspectCwd(input, cwd).then((result) => {
      if (
        !this.#closed &&
        result.status === "ready" &&
        this.#inspectionInFlight.get(cwd) === inspection
      ) {
        this.#inspectionCache.set(cwd, result);
      }
      return result;
    });
    this.#inspectionInFlight.set(cwd, inspection);
    return inspection.finally(() => {
      if (this.#inspectionInFlight.get(cwd) === inspection) {
        this.#inspectionInFlight.delete(cwd);
      }
    });
  }

  async #inspectCwd(
    input: { cwd?: string; refresh?: boolean },
    cwd: string,
  ): Promise<HarnessInspection> {
    let adapter: V1Adapter | V2Adapter | undefined;
    try {
      adapter = await this.#select();
      return await adapter.inspect({ ...input, cwd }, (models) => {
        this.#inspectedModels.set(cwd, models);
      });
    } catch (error) {
      return {
        status: error instanceof OpenCodeExecutableError ? "notInstalled" : "error",
        error: normalize(error),
      };
    } finally {
      if (adapter) {
        await adapter.close();
        this.#adapters.delete(adapter);
      }
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    let adapter: HarnessAdapter | undefined;
    try {
      adapter = await this.#select(input.environment, input);
      const result = await adapter.open(input);
      if (!result.ok) {
        await adapter.close();
        this.#adapters.delete(adapter);
      }
      if (result.ok) {
        const owner = adapter;
        const close = result.value.close.bind(result.value);
        result.value.close = async () => {
          await close();
          this.#adapters.delete(owner);
        };
      }
      return result;
    } catch (error) {
      if (adapter) {
        await adapter.close();
        this.#adapters.delete(adapter);
      }
      return { ok: false, error: normalize(error) };
    }
  }

  async close() {
    this.#closed = true;
    this.#inspectedModels.clear();
    this.#inspectionCache.clear();
    this.#inspectionInFlight.clear();
    await this.#disposeAuth();
    await Promise.all([...this.#adapters].map((adapter) => adapter.close()));
    this.#adapters.clear();
  }
}

function normalize(error: unknown) {
  return failure(
    error instanceof Error ? error.message : String(error),
    error instanceof OpenCodeExecutableError ? "notInstalled" : "unavailable",
  );
}
