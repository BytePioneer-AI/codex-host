import { randomUUID } from "node:crypto";

import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import {
  AcpRegistryCatalogStore,
  AcpRegistryConfirmationMismatchError,
  AcpRegistryInstallError,
  AcpRegistryInstaller,
  CustomAcpAgentsStore,
  HarnessEnablementStore,
  discoverHarnessPlugins,
  resolvePlatformTarget,
  type AcpRegistryCacheRecord,
  type AcpRegistryLibc,
  type AcpRegistryTargetResolution,
} from "@codexhost/harness-plugin-files";
import { HarnessEnablement } from "./harness-enablement.js";
import {
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  GENERIC_ACP_FACTORY_ID,
  acpRegistryInstallStartParamsSchema,
  acpRegistryInstallStatusParamsSchema,
  acpRegistryInstallTaskSchema,
  acpRegistryListParamsSchema,
  acpRegistryListResultSchema,
  acpRegistryUninstallParamsSchema,
  acpRegistryUninstallResultSchema,
  compareExtensionVersions,
  customAcpAgentsListParamsSchema,
  customAcpAgentsListResultSchema,
  customAcpAgentsRemoveParamsSchema,
  customAcpAgentsRemoveResultSchema,
  customAcpAgentsUpsertParamsSchema,
  customAcpAgentsUpsertResultSchema,
  jsonValueSchema,
  registryHarnessIdFor,
  type AcpRegistryAgentResolution,
  type AcpRegistryAgentSummary,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryInstallTask,
  type AcpRegistryListResult,
  type AcpRegistryRpcMethod,
  type AcpRegistryUninstallResult,
  type CustomAcpAgentsListResult,
  type CustomAcpAgentsRemoveResult,
  type CustomAcpAgentsUpsertResult,
  type HarnessId,
  type JsonValue,
} from "@codexhost/shared-contracts";

const INSTALL_TASK_RETENTION_MS = 15 * 60_000;

export class AcpRegistryHostError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface AcpRegistryHostInjection {
  readonly catalogStore?: AcpRegistryCatalogStore | undefined;
  readonly installer?: AcpRegistryInstaller | undefined;
  readonly agentsStore?: CustomAcpAgentsStore | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly libc?: AcpRegistryLibc | undefined;
  readonly writable?: boolean | undefined;
}

export interface AcpRegistryHostCallbacks {
  waitForPlugins(): Promise<void>;
  isLoaded(id: HarnessId): boolean;
  apply(id: HarnessId, enabled: boolean): Promise<void>;
}

export interface AcpRegistryHostServiceOptions extends AcpRegistryHostInjection {
  readonly writable: boolean;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly roots: readonly string[];
  readonly sharedChunkRoots?: readonly string[] | undefined;
  readonly reservedIds: ReadonlySet<string>;
  readonly enablementStore?: HarnessEnablementStore | undefined;
  readonly callbacks: AcpRegistryHostCallbacks;
}

interface InstallTaskRecord {
  state: AcpRegistryInstallTask;
  finishedAt?: number;
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStringRecord(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  const leftEntries = Object.entries(a ?? {});
  const rightEntries = Object.entries(b ?? {});
  if (leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(([key, value]) => Object.hasOwn(b ?? {}, key) && b?.[key] === value);
}

function confirmationsMatch(
  expected: AcpRegistryInstallConfirmation,
  provided: AcpRegistryInstallConfirmation,
): boolean {
  return (
    expected.sourceUrl === provided.sourceUrl &&
    expected.agentId === provided.agentId &&
    expected.version === provided.version &&
    expected.distributionKind === provided.distributionKind &&
    expected.platform === provided.platform &&
    expected.targetSpec === provided.targetSpec &&
    expected.command === provided.command &&
    sameStringArray(expected.args, provided.args) &&
    sameStringRecord(expected.env, provided.env) &&
    expected.sha256?.toLowerCase() === provided.sha256?.toLowerCase()
  );
}

function mapResolution(resolution: AcpRegistryTargetResolution): AcpRegistryAgentResolution {
  if (!resolution.supported) {
    return {
      supported: false,
      canAutoInstall: false,
      blockedReason: resolution.blockedReason,
    };
  }
  return {
    supported: true,
    kind: resolution.kind,
    ...(resolution.platform !== undefined ? { platform: resolution.platform } : {}),
    targetSpec: resolution.targetSpec,
    command: resolution.command,
    canAutoInstall: resolution.canAutoInstall,
    ...(resolution.blockedReason !== undefined ? { blockedReason: resolution.blockedReason } : {}),
    confirmation: resolution.confirmation,
  };
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const MAX_OPERATION_ERROR_LENGTH = 2048;

function sanitizeOperationErrorMessage(error: unknown, fallback: string): string {
  const raw =
    error instanceof AcpRegistryHostError ||
    error instanceof AcpRegistryConfirmationMismatchError ||
    error instanceof AcpRegistryInstallError ||
    error instanceof Error
      ? error.message
      : "";
  const cleaned = raw
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim();
  const safeFallback = fallback.trim() || "ACP Registry operation failed";
  const text = cleaned.length > 0 ? cleaned : safeFallback;
  if (text.length <= MAX_OPERATION_ERROR_LENGTH) return text;
  return `${text.slice(0, MAX_OPERATION_ERROR_LENGTH - 3).trimEnd()}...`;
}

/**
 * Host-owned coordinator for official ACP Registry browsing/installation and
 * declarative `acp-agents.json` CRUD. Enforces write boundaries, confirmation
 * snapshot verification, entity-plugin conflict checks, and serialized mutations.
 */
export class AcpRegistryHostService {
  readonly writable: boolean;
  readonly #catalogStore: AcpRegistryCatalogStore;
  readonly #installer: AcpRegistryInstaller;
  readonly #agentsStore: CustomAcpAgentsStore;
  readonly #platform: NodeJS.Platform;
  readonly #arch: string;
  readonly #libc: AcpRegistryLibc | undefined;
  readonly #roots: readonly string[];
  readonly #sharedChunkRoots: readonly string[] | undefined;
  readonly #reservedIds: ReadonlySet<string>;
  readonly #enablementStore: HarnessEnablementStore;
  readonly #callbacks: AcpRegistryHostCallbacks;
  readonly #tasks = new Map<string, InstallTaskRecord>();
  readonly #activeInstalls = new Map<string, string>();
  readonly #pendingRestartIds = new Set<HarnessId>();
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: AcpRegistryHostServiceOptions) {
    const environment = options.environment ?? process.env;
    this.writable = options.writable;
    this.#platform = options.platform ?? process.platform;
    this.#arch = options.arch ?? process.arch;
    this.#libc = options.libc;
    this.#agentsStore =
      options.agentsStore ??
      options.installer?.agentsStore ??
      new CustomAcpAgentsStore(environment);
    this.#catalogStore = options.catalogStore ?? new AcpRegistryCatalogStore({ environment });
    this.#installer =
      options.installer ??
      new AcpRegistryInstaller({
        environment,
        agentsStore: this.#agentsStore,
        platform: this.#platform,
        arch: this.#arch,
        ...(this.#libc !== undefined ? { libc: this.#libc } : {}),
      });
    this.#roots = options.roots;
    this.#sharedChunkRoots = options.sharedChunkRoots;
    this.#reservedIds = options.reservedIds;
    this.#enablementStore = options.enablementStore ?? new HarnessEnablementStore(environment);
    this.#callbacks = options.callbacks;
  }

  isPendingRestart(id: HarnessId): boolean {
    return this.#pendingRestartIds.has(id);
  }

  #assertWritable(): void {
    if (!this.writable) {
      throw new AcpRegistryHostError(
        -32601,
        "ACP Registry and custom ACP management is read-only on this Host",
      );
    }
  }

  #pruneTasks(): void {
    const cutoff = Date.now() - INSTALL_TASK_RETENTION_MS;
    for (const [id, task] of this.#tasks) {
      if (task.finishedAt !== undefined && task.finishedAt < cutoff) {
        this.#tasks.delete(id);
      }
    }
  }

  #enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(operation, operation);
    this.#writeQueue = next.catch(() => undefined);
    return next;
  }

  async #assertNoHarnessConflict(harnessId: HarnessId): Promise<void> {
    if (
      harnessId === "codex" ||
      harnessId === GENERIC_ACP_FACTORY_ID ||
      this.#reservedIds.has(harnessId)
    ) {
      throw new AcpRegistryHostError(
        -32602,
        `Harness ID "${harnessId}" is reserved and cannot be managed as a custom ACP agent`,
      );
    }
    const discovered = await discoverHarnessPlugins(
      this.#roots,
      () => undefined,
      new Set<string>(),
      this.#sharedChunkRoots !== undefined
        ? { sharedChunkRoots: this.#sharedChunkRoots }
        : undefined,
    );
    if (discovered.plugins.some((plugin) => plugin.manifest.id === harnessId)) {
      throw new AcpRegistryHostError(
        -32602,
        `Harness ID "${harnessId}" conflicts with an installed entity Harness plugin`,
      );
    }
  }

  async #applyDirectoryChange(
    harnessId: HarnessId,
    action: "upsert" | "remove",
    enabled: boolean,
    notifyWhenUnloaded: boolean,
  ): Promise<{ restartRequired: boolean }> {
    const wasLoaded = this.#callbacks.isLoaded(harnessId);
    if (action === "upsert") {
      if (wasLoaded || this.#pendingRestartIds.has(harnessId)) {
        // Never hot-swap an already loaded adapter instance; detach and pin it pending restart
        // so stale credentials or commands cannot be re-enabled before the Host restarts.
        this.#pendingRestartIds.add(harnessId);
        await this.#callbacks.apply(harnessId, false);
        return { restartRequired: true };
      }
      await this.#callbacks.apply(harnessId, enabled);
      return { restartRequired: false };
    }
    if (wasLoaded || this.#pendingRestartIds.has(harnessId)) {
      this.#pendingRestartIds.add(harnessId);
      await this.#callbacks.apply(harnessId, false);
      return { restartRequired: true };
    }
    if (notifyWhenUnloaded) {
      await this.#callbacks.apply(harnessId, false);
    }
    return { restartRequired: false };
  }

  async #clearPersistedDisablement(harnessId: HarnessId): Promise<void> {
    await this.#enablementStore.set(harnessId, true).catch(() => undefined);
  }

  async listRegistry(params: unknown): Promise<AcpRegistryListResult> {
    const parsed = acpRegistryListParamsSchema.safeParse(params === undefined ? {} : params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid ACP Registry list request");
    }

    let record: AcpRegistryCacheRecord | undefined;
    if (!this.writable) {
      record = await this.#catalogStore.readCache().catch(() => undefined);
    } else if (parsed.data.refresh === true) {
      record = await this.#catalogStore.refresh();
    } else {
      record = await this.#catalogStore.getCatalog();
    }

    if (!record) {
      return acpRegistryListResultSchema.parse({
        writable: this.writable,
        sourceUrl: this.#catalogStore.sourceUrl,
        agents: [],
      });
    }

    const agents: AcpRegistryAgentSummary[] = await Promise.all(
      record.document.agents.map(async (agent) => {
        const harnessId = registryHarnessIdFor(agent.id);
        const installed = await this.#installer.readInstalled(agent.id).catch(() => undefined);
        const resolution = resolvePlatformTarget(agent, {
          platform: this.#platform,
          arch: this.#arch,
          ...(this.#libc !== undefined ? { libc: this.#libc } : {}),
          sourceUrl: record.sourceUrl,
        });
        const installedVersion = installed?.version;
        return {
          id: agent.id,
          harnessId,
          name: agent.name,
          version: agent.version,
          ...(agent.description !== undefined ? { description: agent.description } : {}),
          ...(agent.website !== undefined ? { website: agent.website } : {}),
          ...(agent.repository !== undefined ? { repository: agent.repository } : {}),
          ...(agent.icon !== undefined ? { icon: agent.icon } : {}),
          ...(installedVersion !== undefined ? { installedVersion } : {}),
          updateAvailable:
            installedVersion !== undefined &&
            compareExtensionVersions(agent.version, installedVersion) > 0,
          resolution: mapResolution(resolution),
        };
      }),
    );

    return acpRegistryListResultSchema.parse({
      writable: this.writable,
      sourceUrl: record.sourceUrl,
      fetchedAt: record.fetchedAt,
      agents,
    });
  }

  async startInstall(params: unknown): Promise<AcpRegistryInstallTask> {
    this.#assertWritable();
    const parsed = acpRegistryInstallStartParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid ACP Registry install request");
    }
    const { agentId, confirmation } = parsed.data;
    if (confirmation.agentId !== agentId) {
      throw new AcpRegistryHostError(
        -32602,
        `Install confirmation agentId "${confirmation.agentId}" does not match "${agentId}"`,
      );
    }

    let cached: AcpRegistryCacheRecord | undefined;
    try {
      cached = await this.#catalogStore.readCache();
    } catch {
      cached = undefined;
    }
    if (!cached) {
      throw new AcpRegistryHostError(
        -32602,
        "ACP Registry cache is unavailable; refresh the Registry catalog before installing",
      );
    }
    if (confirmation.sourceUrl !== cached.sourceUrl) {
      throw new AcpRegistryHostError(
        -32602,
        "Install confirmation sourceUrl does not match the cached Registry source",
      );
    }

    const agent = cached.document.agents.find((entry) => entry.id === agentId);
    if (!agent) {
      throw new AcpRegistryHostError(
        -32602,
        `ACP Registry agent "${agentId}" was not found in the cached catalog`,
      );
    }

    const resolution = resolvePlatformTarget(agent, {
      platform: this.#platform,
      arch: this.#arch,
      ...(this.#libc !== undefined ? { libc: this.#libc } : {}),
      sourceUrl: cached.sourceUrl,
    });
    if (!resolution.supported) {
      throw new AcpRegistryHostError(
        -32602,
        `ACP Registry agent "${agentId}" has no supported distribution for ${this.#platform}/${this.#arch}`,
      );
    }
    if (!resolution.canAutoInstall) {
      const detail =
        resolution.blockedReason === "unsupportedArchive"
          ? `Refusing to install binary agent "${agentId}" with an unsupported archive format`
          : resolution.blockedReason === "missingSha256"
            ? `Refusing to install binary agent "${agentId}" without a SHA-256 digest`
            : `Refusing to install agent "${agentId}" due to forbidden environment variables`;
      throw new AcpRegistryHostError(-32602, detail);
    }
    if (!confirmationsMatch(resolution.confirmation, confirmation)) {
      throw new AcpRegistryHostError(
        -32602,
        `Install confirmation snapshot is stale or mismatched for "${agentId}"@${agent.version}`,
      );
    }

    const harnessId = registryHarnessIdFor(agent.id);
    await this.#assertNoHarnessConflict(harnessId);

    this.#pruneTasks();
    const activeId = this.#activeInstalls.get(agentId);
    const active = activeId ? this.#tasks.get(activeId) : undefined;
    if (active && active.state.status === "running") {
      return active.state;
    }

    const taskId = randomUUID();
    const task: InstallTaskRecord = {
      state: acpRegistryInstallTaskSchema.parse({ taskId, status: "running" }),
    };
    this.#tasks.set(taskId, task);
    this.#activeInstalls.set(agentId, taskId);

    const setFailedState = (error: unknown): void => {
      const code =
        error instanceof AcpRegistryHostError
          ? error.code
          : error instanceof AcpRegistryConfirmationMismatchError
            ? -32602
            : -32077;
      const message = sanitizeOperationErrorMessage(error, "ACP Registry installation failed");
      const parsedFailure = acpRegistryInstallTaskSchema.safeParse({
        taskId,
        status: "failed",
        error: { code, message },
      });
      task.state = parsedFailure.success
        ? parsedFailure.data
        : {
            taskId,
            status: "failed",
            error: { code: -32077, message: "ACP Registry installation failed" },
          };
    };

    void this.#enqueueWrite(async () => {
      await this.#callbacks.waitForPlugins();
      await this.#assertNoHarnessConflict(harnessId);
      const installed = await this.#installer.install(agent, confirmation, {
        sourceUrl: cached.sourceUrl,
      });
      const { restartRequired } = await this.#applyDirectoryChange(
        installed.record.harnessId,
        "upsert",
        installed.agentConfig.enabled,
        true,
      );
      return { installed, restartRequired };
    })
      .then(
        ({ installed, restartRequired }) => {
          task.state = acpRegistryInstallTaskSchema.parse({
            taskId,
            status: "succeeded",
            result: {
              harnessId: installed.record.harnessId,
              record: installed.record,
              agent: installed.agentConfig,
              restartRequired,
            },
          });
        },
        (error: unknown) => {
          setFailedState(error);
        },
      )
      .catch((error: unknown) => {
        setFailedState(error);
      })
      .finally(() => {
        task.finishedAt = Date.now();
        if (this.#activeInstalls.get(agentId) === taskId) {
          this.#activeInstalls.delete(agentId);
        }
      });

    return task.state;
  }

  installStatus(params: unknown): AcpRegistryInstallTask {
    const parsed = acpRegistryInstallStatusParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid ACP Registry install status request");
    }
    this.#pruneTasks();
    const task = this.#tasks.get(parsed.data.taskId);
    if (!task) {
      throw new AcpRegistryHostError(
        -32079,
        "ACP Registry installation task is unavailable on this Host",
      );
    }
    return task.state;
  }

  async uninstall(params: unknown): Promise<AcpRegistryUninstallResult> {
    this.#assertWritable();
    const parsed = acpRegistryUninstallParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid ACP Registry uninstall request");
    }
    const { agentId } = parsed.data;
    const harnessId = registryHarnessIdFor(agentId);

    return this.#enqueueWrite(async () => {
      await this.#callbacks.waitForPlugins();
      await this.#assertNoHarnessConflict(harnessId);
      const result = await this.#installer.uninstall(agentId);
      if (result.removedConfig) {
        await this.#clearPersistedDisablement(result.harnessId);
      }
      const { restartRequired } = await this.#applyDirectoryChange(
        result.harnessId,
        "remove",
        false,
        result.removedConfig || result.removedFiles,
      );
      return acpRegistryUninstallResultSchema.parse({
        harnessId: result.harnessId,
        removedConfig: result.removedConfig,
        removedFiles: result.removedFiles,
        restartRequired,
      });
    });
  }

  async listCustomAgents(params: unknown): Promise<CustomAcpAgentsListResult> {
    const parsed = customAcpAgentsListParamsSchema.safeParse(params === undefined ? {} : params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid custom ACP agents list request");
    }
    const file = await this.#agentsStore.read();
    return customAcpAgentsListResultSchema.parse({
      writable: this.writable,
      agents: file.agents,
    });
  }

  async upsertCustomAgent(params: unknown): Promise<CustomAcpAgentsUpsertResult> {
    this.#assertWritable();
    const parsed = customAcpAgentsUpsertParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid custom ACP agent configuration");
    }
    const { agent, mode } = parsed.data;

    return this.#enqueueWrite(async () => {
      await this.#callbacks.waitForPlugins();
      await this.#assertNoHarnessConflict(agent.id);
      const current = await this.#agentsStore.read();
      const index = current.agents.findIndex((entry) => entry.id === agent.id);
      if (mode === "create" && index >= 0) {
        throw new AcpRegistryHostError(
          -32602,
          `Custom ACP agent ID "${agent.id}" already exists; choose a different ID or edit the existing agent`,
        );
      }
      if (mode === "update" && index < 0) {
        throw new AcpRegistryHostError(-32602, `Custom ACP agent "${agent.id}" was not found`);
      }
      const nextAgents =
        index >= 0
          ? current.agents.map((entry, idx) => (idx === index ? agent : entry))
          : [...current.agents, agent];
      try {
        await this.#agentsStore.write({ version: 1, agents: nextAgents });
      } catch (error) {
        if (error instanceof Error && error.name === "ZodError") {
          throw new AcpRegistryHostError(-32602, "Custom ACP agents limit or schema exceeded");
        }
        throw error;
      }
      const { restartRequired } = await this.#applyDirectoryChange(
        agent.id,
        "upsert",
        agent.enabled,
        true,
      );
      return customAcpAgentsUpsertResultSchema.parse({
        agent,
        restartRequired,
      });
    });
  }

  async removeCustomAgent(params: unknown): Promise<CustomAcpAgentsRemoveResult> {
    this.#assertWritable();
    const parsed = customAcpAgentsRemoveParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new AcpRegistryHostError(-32602, "Invalid custom ACP agent remove request");
    }
    const { id } = parsed.data;

    return this.#enqueueWrite(async () => {
      await this.#callbacks.waitForPlugins();
      await this.#assertNoHarnessConflict(id);
      const current = await this.#agentsStore.read();
      const remaining = current.agents.filter((entry) => entry.id !== id);
      const removed = remaining.length !== current.agents.length;
      if (removed) {
        await this.#agentsStore.write({ version: 1, agents: remaining });
        await this.#clearPersistedDisablement(id);
      }
      const { restartRequired } = await this.#applyDirectoryChange(id, "remove", false, removed);
      return customAcpAgentsRemoveResultSchema.parse({
        removed,
        restartRequired,
      });
    });
  }
}

export function createHarnessManagementServices(
  hostOptions: {
    readonly harnessEnablementWritable?: boolean | undefined;
    readonly sharedThreads?: unknown;
    readonly externalOnly?: boolean | undefined;
    readonly closeMappingStoreOnExit?: boolean | undefined;
    readonly acpRegistry?: AcpRegistryHostInjection | undefined;
    readonly pluginRoots?: readonly string[] | undefined;
    readonly sharedPluginRoots?: readonly string[] | undefined;
    readonly externalAdapters?: ReadonlyMap<string, unknown> | undefined;
  },
  pluginContext: Pick<HarnessPluginContext, "environment" | "managedRemoteHost" | "platform">,
  callbacks: AcpRegistryHostCallbacks & { isPluginLoaded(id: HarnessId): boolean },
): { enablement: HarnessEnablement; acpRegistry: AcpRegistryHostService } {
  const writable =
    hostOptions.harnessEnablementWritable ??
    (hostOptions.pluginRoots !== undefined &&
      !hostOptions.sharedThreads &&
      (hostOptions.externalOnly === true || hostOptions.closeMappingStoreOnExit !== false));
  const roots = hostOptions.pluginRoots ?? [];
  const reservedIds = new Set(hostOptions.externalAdapters?.keys());
  const enablementStore = new HarnessEnablementStore(pluginContext.environment);
  const acpRegistry = createAcpRegistryHostService(
    hostOptions,
    pluginContext,
    writable,
    callbacks,
    enablementStore,
  );
  const enablement = new HarnessEnablement(enablementStore, {
    writable,
    roots,
    ...(hostOptions.sharedPluginRoots !== undefined
      ? { sharedChunkRoots: hostOptions.sharedPluginRoots }
      : {}),
    reservedIds,
    loaded: (id) => callbacks.isPluginLoaded(id),
    pendingRestart: (id) => acpRegistry.isPendingRestart(id),
    apply: (id, enabled) => callbacks.apply(id, enabled),
  });
  return { enablement, acpRegistry };
}

export function createAcpRegistryHostService(
  hostOptions: {
    readonly acpRegistry?: AcpRegistryHostInjection | undefined;
    readonly pluginRoots?: readonly string[] | undefined;
    readonly sharedPluginRoots?: readonly string[] | undefined;
    readonly externalAdapters?: ReadonlyMap<string, unknown> | undefined;
  },
  pluginContext: Pick<HarnessPluginContext, "environment" | "managedRemoteHost" | "platform">,
  enablementWritable: boolean,
  callbacks: AcpRegistryHostCallbacks,
  enablementStore?: HarnessEnablementStore,
): AcpRegistryHostService {
  const injection = hostOptions.acpRegistry;
  return new AcpRegistryHostService({
    ...injection,
    writable: injection?.writable ?? (enablementWritable && !pluginContext.managedRemoteHost),
    environment: pluginContext.environment as NodeJS.ProcessEnv,
    roots: hostOptions.pluginRoots ?? [],
    ...(hostOptions.sharedPluginRoots !== undefined
      ? { sharedChunkRoots: hostOptions.sharedPluginRoots }
      : {}),
    reservedIds: new Set(hostOptions.externalAdapters?.keys()),
    ...(enablementStore !== undefined ? { enablementStore } : {}),
    callbacks,
  });
}

export async function handleAcpRegistryRequest(
  service: AcpRegistryHostService,
  method: AcpRegistryRpcMethod,
  params: unknown,
): Promise<{ result: JsonValue } | { error: { code: number; message: string } }> {
  try {
    let result: unknown;
    switch (method) {
      case ACP_REGISTRY_LIST_METHOD:
        result = await service.listRegistry(params);
        break;
      case ACP_REGISTRY_INSTALL_START_METHOD:
        result = await service.startInstall(params);
        break;
      case ACP_REGISTRY_INSTALL_STATUS_METHOD:
        result = service.installStatus(params);
        break;
      case ACP_REGISTRY_UNINSTALL_METHOD:
        result = await service.uninstall(params);
        break;
      case CUSTOM_ACP_AGENTS_LIST_METHOD:
        result = await service.listCustomAgents(params);
        break;
      case CUSTOM_ACP_AGENTS_UPSERT_METHOD:
        result = await service.upsertCustomAgent(params);
        break;
      case CUSTOM_ACP_AGENTS_REMOVE_METHOD:
        result = await service.removeCustomAgent(params);
        break;
    }
    return { result: jsonValueSchema.parse(result) };
  } catch (error) {
    if (error instanceof AcpRegistryHostError) {
      return { error: { code: error.code, message: error.message } };
    }
    return {
      error: {
        code: -32077,
        message: sanitizeOperationErrorMessage(error, "ACP Registry request failed"),
      },
    };
  }
}
