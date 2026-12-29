import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ExtensionBackendProcess } from "@codexhost/extension-backend";
import {
  fetchCachedCatalogIcon,
  fetchCachedCatalogScreenshot,
  fetchHostExtensionCatalog,
  hostExtensionDataDirectory,
  HostExtensionDiscoveryCache,
  HostExtensionInstallConflict,
  HostExtensionRevisionConflict,
  markDefaultHostExtensionSeeded,
  migrateLegacyDesktopExtensionsOnce,
  prepareHostExtension,
  readHostExtension,
  readHostExtensionAsset,
  readHostExtensionBackend,
  readHostExtensionConfiguration,
  readHostExtensionSettings,
  readHostExtensionUpdateStatuses,
  readSeededDefaultHostExtensions,
  reportHostExtensionInstall,
  resolveHostExtensionStatsUrl,
  rollbackHostExtension,
  saveHostExtensionUpdateStatuses,
  uninstallHostExtension,
  updateHostExtensionConfiguration,
  writeHostExtensionSettings,
  type HostExtensionDiskInstallation,
} from "@codexhost/harness-plugin-files";
import {
  HOST_EXTENSION_NOTIFICATION_PERMISSION,
  HOST_EXTENSION_OPERATION_ERROR_MAX_LENGTH,
  hostExtensionHasPermission,
  jsonObjectSchema,
  resolveDesktopExtensionSlots,
  tryCompareExtensionVersions,
  type ExtensionActivitySnapshot,
  type ExtensionHarnessPresentation,
  type ExtensionNotificationEvent,
  type ExtensionThreadUnreadSnapshot,
  type HostExtensionInstallSource,
  type HostExtensionListItem,
  type HostExtensionOperationStatus,
  type HostExtensionsCatalogResult,
  type HostExtensionsRpcParams,
  type HostExtensionsRpcResult,
  type ThreadTreeSnapshot,
  type HOST_EXTENSIONS_RPC as RPC,
} from "@codexhost/shared-contracts";
import { errorMessage } from "./desktop-rpc.js";
import { HostExtensionLikesStore } from "./host-extension-likes.js";
import { safeHostExtensionErrorMessage } from "./host-extension-requests.js";
import { writeExtensionsSummary } from "./host-extension-summary.js";

export interface DefaultDesktopCatalogExtension {
  readonly id: string;
  readonly version: string;
  readonly sha256: string;
  readonly downloadUrl: string;
}

/** Audited, pinned default Desktop extension seeds so unreviewed upstream releases are never auto-installed. */
export const DEFAULT_DESKTOP_CATALOG_EXTENSIONS: readonly DefaultDesktopCatalogExtension[] =
  Object.freeze([
    Object.freeze({
      id: "sidebar-thread-tree-lite",
      version: "0.1.3",
      sha256: "341fb5e16dde83e44a2b98857177a50db9b0baa16eac6d9145ce547b63c3a424",
      downloadUrl:
        "https://github.com/BytePioneer-AI/codexhost-ext-sidebar-thread-tree-lite/releases/download/v0.1.3/sidebar-thread-tree-lite.zip",
    }),
  ]);
const DISABLE_DEFAULT_EXTENSIONS_ENV = "CODEXHOST_DISABLE_DEFAULT_EXTENSIONS";

type Valid = Extract<HostExtensionListItem, { state: "valid" }>;
type Instance = {
  activationId: string;
  state: "starting" | "running" | "failed";
  process?: ExtensionBackendProcess;
  error?: string;
};
type OperationRecord =
  | {
      readonly state: "updating";
      readonly targetVersion?: string | undefined;
      readonly expectedDigest: string;
      readonly expectedActivationId?: string | undefined;
      readonly sourceKey: string;
      readonly startedAt: string;
      readonly promise: Promise<HostExtensionDiskInstallation & { replaced: boolean }>;
    }
  | {
      readonly state: "failed";
      readonly targetVersion?: string | undefined;
      readonly startedAt: string;
      readonly updatedAt: string;
      readonly error: string;
      readonly interruptedByShutdown?: boolean | undefined;
    };

function boundOperationError(message: string): string {
  const normalized = message.trim();
  if (!normalized) return "Extension update failed";
  if (normalized.length <= HOST_EXTENSION_OPERATION_ERROR_MAX_LENGTH) return normalized;
  let end = HOST_EXTENSION_OPERATION_ERROR_MAX_LENGTH - 1;
  const code = normalized.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${normalized.slice(0, end).trimEnd()}…`;
}

function updateSourceKey(source: HostExtensionInstallSource | undefined): string {
  if (!source) return "auto";
  switch (source.type) {
    case "catalog":
      return `catalog:${source.id}`;
    case "github":
      return `github:${source.repository}:${source.ref ?? ""}:${source.tag ?? ""}:${source.asset ?? ""}:${source.subpath ?? ""}`;
    case "zip":
      return "base64" in source
        ? `zip:sha256:${createHash("sha256").update(source.base64).digest("hex")}`
        : `zip:path:${source.localZipPath}`;
    case "localDir":
      return `localDir:${source.localDir}`;
  }
}

function toPublicOperationStatus(record: OperationRecord): HostExtensionOperationStatus {
  if (record.state === "updating") {
    return {
      state: "updating",
      ...(record.targetVersion ? { targetVersion: record.targetVersion } : {}),
      startedAt: record.startedAt,
    };
  }
  return {
    state: "failed",
    ...(record.targetVersion ? { targetVersion: record.targetVersion } : {}),
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    error: boundOperationError(record.error),
    ...(record.interruptedByShutdown ? { interruptedByShutdown: true } : {}),
  };
}

function formatDiagnosticError(error: unknown, depth = 0): string {
  const base = errorMessage(error)
    .replace(/[\r\n]+/gu, " ")
    .trim();
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? ` [${error.code}]`
      : "";
  if (!(error instanceof Error) || depth >= 2) return `${base}${code}`;
  const details: string[] = [];
  if (error instanceof AggregateError && error.errors.length > 0) {
    details.push(
      error.errors
        .slice(0, 4)
        .map((item) => formatDiagnosticError(item, depth + 1))
        .join("; "),
    );
  }
  if ("cause" in error && error.cause !== undefined) {
    details.push(`cause: ${formatDiagnosticError(error.cause, depth + 1)}`);
  }
  const full = details.length > 0 ? `${base}${code} (${details.join("; ")})` : `${base}${code}`;
  return full.length > 600 ? `${full.slice(0, 597)}...` : full;
}

/** One owner for every unified install, regardless of attached frontend sessions. */
export class HostExtensionManager {
  readonly #instances = new Map<string, Instance>();
  readonly #operations = new Map<string, OperationRecord>();
  readonly #activityConsumers = new Set<Instance>();
  readonly #closeController = new AbortController();
  readonly #inFlightOperations = new Set<Promise<unknown>>();
  readonly #userTouchedIds = new Set<string>();
  readonly #defaultSeedIds = new Set<string>(
    DEFAULT_DESKTOP_CATALOG_EXTENSIONS.map(({ id }) => id),
  );
  readonly #likes: HostExtensionLikesStore;
  readonly #discovery: HostExtensionDiscoveryCache;
  #userRecovered = false;
  #defaultSeedTask: Promise<void> | undefined;
  #queue = Promise.resolve();
  // Backend activation/disposal can wait for settings IPC. Do not make IPC wait
  // on the lifecycle queue (or hold the lifecycle queue while invoking handlers).
  #settingsQueue = Promise.resolve();
  #startup: Promise<void> | undefined;
  #startupDone = false;
  #activeLifecycleOps = 0;
  #closing: Promise<void> | undefined;
  #revision = 0;

  constructor(
    readonly dataDir: string,
    private readonly changed: (revision: number) => void,
    private readonly diagnose: (message: string) => void = () => undefined,
    private readonly services: {
      readActivity?(): Promise<ExtensionActivitySnapshot>;
      watchUnread?(
        threadIds: readonly string[],
        receive: (snapshot: ExtensionThreadUnreadSnapshot) => void,
      ): () => void;
      watchNotifications?(receive: (event: ExtensionNotificationEvent) => void): () => void;
      releaseActivity?(): void;
      describeHarness?(id: string): Promise<ExtensionHarnessPresentation | null>;
      readThreadTree?(): Promise<ThreadTreeSnapshot>;
      desktopShell?: string | undefined;
    } = {},
  ) {
    this.#likes = new HostExtensionLikesStore({
      dataDir,
      diagnose,
    });
    this.#discovery = new HostExtensionDiscoveryCache(dataDir);
  }

  diagnoseOperationError(method: string, error: unknown): void {
    this.diagnose(`Host extension ${method} failed: ${formatDiagnosticError(error)}`);
  }

  activeOperationCount(): number {
    let count = 0;
    for (const operation of this.#operations.values()) {
      if (operation.state === "updating") count += 1;
    }
    return count;
  }

  start(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (!this.#startup) {
      this.#startup = this.#serialize(async () => {
        await migrateLegacyDesktopExtensionsOnce(this.dataDir, this.diagnose).catch(
          (error: unknown) =>
            this.diagnose(`Legacy Desktop extension migration: ${errorMessage(error)}`),
        );
        const { installations, configuration } = await this.#discovery.discover();
        await this.#hydratePersistedOperations(installations);
        await Promise.all(
          installations
            .filter(({ id }) => configuration.enabled.includes(id))
            .map((entry) => this.#startBackend(entry)),
        );
        this.#scheduleSummaryRefresh();
      })
        .catch((error: unknown) => this.diagnose(`Host extensions: ${errorMessage(error)}`))
        .finally(() => {
          this.#startupDone = true;
        });
    }
    return this.#startup;
  }

  async #hydratePersistedOperations(
    installations: readonly HostExtensionDiskInstallation[],
  ): Promise<void> {
    const persisted = await readHostExtensionUpdateStatuses(this.dataDir).catch(() => ({}));
    if (Object.keys(persisted).length === 0) return;
    const byId = new Map(installations.map((entry) => [entry.id, entry]));
    const staleIds: string[] = [];
    for (const [id, status] of Object.entries(persisted)) {
      const installed = byId.get(id);
      const versionCmp =
        installed !== undefined && status.targetVersion !== undefined
          ? tryCompareExtensionVersions(installed.manifest.version, status.targetVersion)
          : null;
      const alreadyUpdated =
        installed !== undefined &&
        status.targetVersion !== undefined &&
        (installed.manifest.version.trim() === status.targetVersion.trim() ||
          (versionCmp !== null && versionCmp >= 0));
      if (!installed || alreadyUpdated) {
        staleIds.push(id);
        continue;
      }
      if (!this.#operations.has(id)) {
        this.#operations.set(id, status);
      }
    }
    if (staleIds.length > 0) {
      await saveHostExtensionUpdateStatuses(this.dataDir, (entries) => {
        let changed = false;
        for (const id of staleIds) {
          if (id in entries) {
            delete entries[id];
            changed = true;
          }
        }
        return changed;
      }).catch(() => undefined);
    }
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closeController.abort();
      this.#closing = this.#serialize(() => this.#stopAll()).finally(async () => {
        await Promise.allSettled([...this.#inFlightOperations]);
      });
    }
    return this.#closing;
  }

  seedDefaultDesktopExtensions(
    seeds: readonly DefaultDesktopCatalogExtension[] = DEFAULT_DESKTOP_CATALOG_EXTENSIONS,
    environment: NodeJS.ProcessEnv = process.env,
  ): Promise<void> {
    if (
      this.#closing ||
      seeds.length === 0 ||
      (environment[DISABLE_DEFAULT_EXTENSIONS_ENV] ??
        process.env[DISABLE_DEFAULT_EXTENSIONS_ENV]) === "1"
    ) {
      return Promise.resolve();
    }
    for (const { id } of seeds) this.#defaultSeedIds.add(id);
    return (this.#defaultSeedTask ??= this.#trackInFlight(async () => {
      try {
        await this.start();
        if (this.#closing) return;
        for (const seed of seeds) {
          if (this.#closing) return;
          await this.#seedDefaultDesktopExtension(seed, environment);
        }
      } catch (error) {
        if (!this.#closing && !this.#closeController.signal.aborted) {
          this.diagnose(
            `Default Desktop extension seeding failed: ${formatDiagnosticError(error)}`,
          );
        }
      }
    }));
  }

  list(
    options: { readonly includeOperations?: boolean | undefined } = {},
  ): Promise<HostExtensionsRpcResult<typeof RPC.list>> {
    const includeOperations = options.includeOperations ?? true;
    return this.#run(async () => {
      const { extensions, configuration, diagnostics } = await this.#discovery.discover({
        includeIcon: true,
      });
      return {
        revision: this.#revision,
        configuration,
        diagnostics,
        extensions: extensions.map((entry): HostExtensionListItem => {
          if (entry.state !== "valid") return entry;
          const instance = this.#instances.get(entry.id);
          const current = instance?.activationId === entry.activationId ? instance : undefined;
          const operation = includeOperations ? this.#operations.get(entry.id) : undefined;
          return {
            ...entry,
            backendState: !entry.manifest.backend ? "none" : (current?.state ?? "inactive"),
            ...(current?.error ? { backendError: current.error } : {}),
            ...(operation ? { operation: toPublicOperationStatus(operation) } : {}),
          };
        }),
      };
    });
  }

  snapshot(): Promise<HostExtensionsRpcResult<typeof RPC.snapshot>> {
    return this.#run(async () => {
      const { extensions } = await this.#discovery.discover();
      const active = extensions.filter(
        (entry): entry is Valid => entry.state === "valid" && entry.enabled,
      );
      return this.#withSettings(async () => {
        const entries = await Promise.all(
          active.map(
            async ({
              id,
              activationId,
              digest,
              manifest,
              installedAt,
              source,
              desktopConflictWith,
            }) => {
              const { settingsRevision } = await readHostExtensionSettings({
                dataDir: this.dataDir,
                id,
                activationId,
              }).catch((error: unknown) => {
                this.diagnose(`Host extension settings (${id}): ${errorMessage(error)}`);
                return { settingsRevision: 0 };
              });
              return {
                id,
                activationId,
                digest,
                manifest,
                installedAt,
                ...(source ? { source } : {}),
                ...(desktopConflictWith ? { desktopConflictWith } : {}),
                settingsRevision,
              };
            },
          ),
        );
        return { revision: this.#revision, extensions: entries };
      });
    });
  }

  async catalog(
    input: HostExtensionsRpcParams<typeof RPC.catalog>,
  ): Promise<HostExtensionsRpcResult<typeof RPC.catalog>> {
    const forceRefresh = input.forceRefresh ?? false;
    const result = await fetchHostExtensionCatalog({
      dataDir: this.dataDir,
      forceRefresh,
      staleWhileRevalidate: input.staleWhileRevalidate ?? !forceRefresh,
      fallbackToCache: true,
    });
    if (!result.cached || result.stale) this.#scheduleSummaryRefresh(result);
    return this.#likes.attachToCatalog(result);
  }

  like(
    input: HostExtensionsRpcParams<typeof RPC.like>,
  ): Promise<HostExtensionsRpcResult<typeof RPC.like>> {
    this.#assertOpen();
    return this.#likes.likeExtension(input.id);
  }

  async catalogIcon(
    input: HostExtensionsRpcParams<typeof RPC.catalogIcon>,
  ): Promise<HostExtensionsRpcResult<typeof RPC.catalogIcon>> {
    const catalog = await fetchHostExtensionCatalog({
      dataDir: this.dataDir,
      staleWhileRevalidate: true,
      fallbackToCache: true,
    });
    const entry = catalog.extensions.find((item) => item.id === input.id);
    if (!entry?.icon) {
      throw new Error("Extension icon is not available");
    }
    const { mimeType, bytes } = await fetchCachedCatalogIcon({
      dataDir: this.dataDir,
      iconUrl: entry.icon,
      id: entry.id,
      version: entry.version,
      signal: this.#closeController.signal,
    });
    return { mimeType, base64: bytes.toString("base64") };
  }

  async catalogScreenshot(
    input: HostExtensionsRpcParams<typeof RPC.catalogScreenshot>,
  ): Promise<HostExtensionsRpcResult<typeof RPC.catalogScreenshot>> {
    const catalog = await fetchHostExtensionCatalog({
      dataDir: this.dataDir,
      staleWhileRevalidate: true,
      fallbackToCache: true,
    });
    const entry = catalog.extensions.find((item) => item.id === input.id);
    const screenshotUrl = entry?.screenshots?.[input.index];
    if (!screenshotUrl) {
      throw new Error("Extension screenshot is not available");
    }
    const { mimeType, bytes } = await fetchCachedCatalogScreenshot({
      dataDir: this.dataDir,
      screenshotUrl,
      signal: this.#closeController.signal,
    });
    return { mimeType, base64: bytes.toString("base64") };
  }

  install({ source }: HostExtensionsRpcParams<typeof RPC.install>) {
    return this.#trackInFlight(async () => {
      await this.start();
      this.#assertOpen();
      const staged = await prepareHostExtension({
        dataDir: this.dataDir,
        source,
        signal: this.#closeController.signal,
      });
      try {
        const installed = await this.#runLifecycle(async () => {
          const committed = await staged.commit({ expectedDigest: null });
          this.#userTouchedIds.add(committed.id);
          if (this.#operations.get(committed.id)?.state === "failed") {
            this.#operations.delete(committed.id);
          }
          await this.#clearPersistedOperation(committed.id);
          try {
            const alreadyEnabled = (
              await readHostExtensionConfiguration(this.dataDir)
            ).enabled.includes(committed.id);
            if (committed.replaced) {
              // Overwrite reinstall preserves the user's enabled/disabled choice.
              await this.#stop(committed.id);
              if (alreadyEnabled) await this.#startBackend(committed);
            } else if (alreadyEnabled) {
              // An enabled ID can survive a damaged/missing install; honor the selection.
              await this.#stop(committed.id);
              await this.#startBackend(committed);
            } else {
              const conflictWith = await this.#findDesktopSlotConflict(committed);
              if (conflictWith !== undefined) {
                this.diagnose(
                  `Host extension ${committed.id} was installed without enabling due to Desktop slot conflict with ${conflictWith}`,
                );
              } else {
                await updateHostExtensionConfiguration(this.dataDir, {
                  action: "enable",
                  id: committed.id,
                });
                if (!(await this.#startBackend(committed))) {
                  this.diagnose(
                    `Host extension ${committed.id} backend failed to start after install; reverting to disabled`,
                  );
                  await this.#stop(committed.id);
                  await updateHostExtensionConfiguration(this.dataDir, {
                    action: "disable",
                    id: committed.id,
                  });
                }
              }
            }
          } finally {
            this.#publish();
          }
          return committed;
        });
        if (source.type === "catalog")
          void reportHostExtensionInstall(installed.id, resolveHostExtensionStatsUrl());
        return installed;
      } finally {
        await staged.dispose();
      }
    });
  }

  update(input: HostExtensionsRpcParams<typeof RPC.update>) {
    if (this.#closing) {
      return Promise.reject(new Error("Host extensions are closing"));
    }
    const sourceKey = updateSourceKey(input.source);
    const existingOp = this.#operations.get(input.id);
    if (existingOp?.state === "updating") {
      const isSameRequest =
        existingOp.expectedDigest === input.expectedDigest &&
        existingOp.expectedActivationId === input.expectedActivationId &&
        existingOp.targetVersion === input.expectedVersion &&
        existingOp.sourceKey === sourceKey;
      if (isSameRequest) {
        return existingOp.promise;
      }
      return Promise.reject(
        new HostExtensionInstallConflict(
          "Another update is already in progress for this extension",
        ),
      );
    }
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const { id, expectedDigest, expectedActivationId, expectedVersion } = input;
    const location = { dataDir: this.dataDir, id };
    let fromVersion: string | undefined;
    let resolvedSourceType: string | undefined = input.source?.type;
    let catalogUrl: string | undefined;
    let opRecord: Extract<OperationRecord, { state: "updating" }> | undefined;

    const promise = this.#trackInFlight(async () => {
      try {
        await this.start();
        this.#assertOpen();
        const { previous, source } = await this.#run(async () => {
          const current = await readHostExtension(location);
          if (
            current?.digest !== expectedDigest ||
            (expectedActivationId !== undefined && current.activationId !== expectedActivationId)
          )
            throw new HostExtensionInstallConflict("Extension activation changed");
          const provenance = current.source;
          const resolvedSource =
            input.source ??
            (provenance?.type === "catalog" || provenance?.type === "github"
              ? provenance
              : undefined);
          if (!resolvedSource)
            throw new Error("An update source is required for this installation");
          return { previous: current, source: resolvedSource };
        });
        fromVersion = previous.manifest.version;
        resolvedSourceType = source.type;
        const staged = await prepareHostExtension({
          ...location,
          source,
          expected: {
            id,
            ...(expectedVersion ? { minVersion: expectedVersion } : {}),
          },
          currentVersion: previous.manifest.version,
          forceRefreshCatalog: true,
          fallbackToCacheOnCatalogError: true,
          signal: this.#closeController.signal,
        });
        catalogUrl = staged.catalogUrl;
        try {
          const installed = await this.#runLifecycle(async () => {
            const latest = await readHostExtension(location);
            if (latest?.digest !== expectedDigest || latest.activationId !== previous.activationId)
              throw new HostExtensionInstallConflict("Extension activation changed");
            const enabled = (await readHostExtensionConfiguration(this.dataDir)).enabled.includes(
              id,
            );
            this.#assertOpen();
            await this.#stop(id);
            this.#assertOpen();
            let committed: Awaited<ReturnType<typeof staged.commit>> | undefined;
            try {
              committed = await staged.commit({
                expectedDigest,
                expectedActivationId: previous.activationId,
              });
              if (enabled && !(await this.#startBackend(committed)))
                throw new Error("Updated extension backend could not start");
              this.#assertOpen();
            } catch (error) {
              await this.#stop(id);
              let backendRestartFailed = false;
              try {
                const restored = committed
                  ? await rollbackHostExtension({
                      ...location,
                      previous: latest,
                      expectedActivationId: committed.activationId,
                    })
                  : await readHostExtension(location);
                if (!this.#closing && enabled && restored && !(await this.#startBackend(restored)))
                  backendRestartFailed = true;
              } finally {
                if (!this.#closing && (committed || backendRestartFailed)) this.#publish();
              }
              throw error;
            }
            if (opRecord && this.#operations.get(id) === opRecord) {
              this.#operations.delete(id);
            }
            await this.#clearPersistedOperation(id);
            this.#publish();
            return committed;
          });
          this.diagnose(
            `Host extension update succeeded (${id}): ${previous.manifest.version} -> ${installed.manifest.version} via ${catalogUrl ?? source.type} in ${Date.now() - startedMs}ms`,
          );
          if (source.type === "catalog")
            void reportHostExtensionInstall(installed.id, resolveHostExtensionStatsUrl());
          return installed;
        } finally {
          await staged.dispose();
        }
      } catch (error) {
        const interruptedByShutdown = Boolean(
          this.#closing || this.#closeController.signal.aborted,
        );
        if (error instanceof HostExtensionInstallConflict && !interruptedByShutdown) {
          if (opRecord && this.#operations.get(id) === opRecord) {
            this.#operations.delete(id);
          }
          this.diagnose(
            `Host extension update conflict (${id}, ${fromVersion ?? "unknown"} -> ${expectedVersion ?? "latest"} via ${catalogUrl ?? resolvedSourceType ?? "unknown"}, ${Date.now() - startedMs}ms): ${formatDiagnosticError(error)}`,
          );
          if (!this.#closing) this.#publish();
          throw error;
        }
        const updatedAt = new Date().toISOString();
        const userError = boundOperationError(
          interruptedByShutdown
            ? "Extension update was interrupted when CodexHost closed"
            : (safeHostExtensionErrorMessage(error) ?? "Extension update failed"),
        );
        const failedRecord: Extract<OperationRecord, { state: "failed" }> = {
          state: "failed",
          ...(expectedVersion ? { targetVersion: expectedVersion } : {}),
          startedAt,
          updatedAt,
          error: userError,
          ...(interruptedByShutdown ? { interruptedByShutdown: true } : {}),
        };
        if (opRecord && this.#operations.get(id) === opRecord) {
          this.#operations.set(id, failedRecord);
        }
        await this.#persistFailedOperation(id, failedRecord);
        this.diagnose(
          `Host extension update failed (${id}, ${fromVersion ?? "unknown"} -> ${expectedVersion ?? "latest"} via ${catalogUrl ?? resolvedSourceType ?? "unknown"}, ${Date.now() - startedMs}ms): ${formatDiagnosticError(error)}`,
        );
        if (!this.#closing) this.#publish();
        throw error;
      }
    });

    if (!this.#closing) {
      opRecord = {
        state: "updating",
        ...(expectedVersion ? { targetVersion: expectedVersion } : {}),
        expectedDigest,
        ...(expectedActivationId !== undefined ? { expectedActivationId } : {}),
        sourceKey,
        startedAt,
        promise,
      };
      this.#operations.set(id, opRecord);
      this.#publish();
    }
    return promise;
  }

  select(
    change:
      | { action: "enable" | "disable"; id: string; expectedRevision: number }
      | { action: "disableAll"; expectedRevision?: number | undefined },
  ): Promise<HostExtensionsRpcResult<typeof RPC.enable>> {
    return this.#runLifecycle(async () => {
      const enabledEntry =
        change.action === "enable"
          ? (await this.#discovery.discover()).installations.find(({ id }) => id === change.id)
          : undefined;
      try {
        if (change.action === "enable" && !enabledEntry)
          throw new Error("Extension is not installed or is invalid");
        const configuration = await updateHostExtensionConfiguration(this.dataDir, change);
        if (change.action === "disableAll") {
          this.#userRecovered = true;
          await this.#stopAll();
          for (const defaultId of this.#defaultSeedIds) {
            await markDefaultHostExtensionSeeded(this.dataDir, defaultId);
          }
        } else if (change.action === "disable") {
          this.#userTouchedIds.add(change.id);
          await this.#stop(change.id);
        } else if (enabledEntry) {
          this.#userTouchedIds.add(change.id);
          if (this.#instances.get(change.id)?.state === "failed") await this.#stop(change.id);
          await this.#startBackend(enabledEntry);
        }
        this.#publish();
        return { state: "saved", configuration };
      } catch (error) {
        if (error instanceof HostExtensionRevisionConflict)
          return { state: "revision-conflict", revision: error.revision };
        throw error;
      }
    });
  }

  uninstall(input: HostExtensionsRpcParams<typeof RPC.uninstall>) {
    return this.#runLifecycle(async () => {
      const { id, expectedDigest } = input;
      if (
        expectedDigest !== undefined &&
        (await readHostExtension({ dataDir: this.dataDir, id }))?.digest !== expectedDigest
      )
        throw new HostExtensionInstallConflict("Extension activation changed");
      await this.#stop(id);
      this.#userTouchedIds.add(id);
      try {
        const removed = await uninstallHostExtension({ dataDir: this.dataDir, ...input });
        if (removed) {
          this.#operations.delete(id);
          await this.#clearPersistedOperation(id);
        }
        if (removed && this.#defaultSeedIds.has(id)) {
          await markDefaultHostExtensionSeeded(this.dataDir, id);
        }
        return { id, removed };
      } catch (error) {
        const { installations, configuration } = await this.#discovery.discover();
        const installed = installations.find((entry) => entry.id === id);
        if (installed && configuration.enabled.includes(id)) await this.#startBackend(installed);
        throw error;
      } finally {
        this.#publish();
      }
    });
  }

  asset(input: HostExtensionsRpcParams<typeof RPC.asset>) {
    return this.#run(async () => {
      const { extensions } = await this.#discovery.discover();
      const entry = extensions.find(({ id }) => id === input.id);
      if (
        entry?.state !== "valid" ||
        (!entry.enabled &&
          input.path !== entry.manifest.icon &&
          !entry.manifest.screenshots?.includes(input.path))
      )
        throw new Error("Extension asset is not available");
      return readHostExtensionAsset({
        dataDir: this.dataDir,
        activationId: entry.activationId,
        digest: entry.digest,
        ...input,
      });
    });
  }

  settingsGet(input: HostExtensionsRpcParams<typeof RPC.settingsGet>) {
    return this.#run(async () => readHostExtensionSettings(await this.#location(input)));
  }

  settingsSet(input: HostExtensionsRpcParams<typeof RPC.settingsSet>) {
    return this.#run(() => this.#saveSettings({ dataDir: this.dataDir, ...input }));
  }

  async invoke(input: HostExtensionsRpcParams<typeof RPC.backendInvoke>) {
    if (!this.#closing && this.#startupDone && this.#activeLifecycleOps === 0) {
      const instance = this.#instances.get(input.id);
      if (
        instance &&
        instance.state === "running" &&
        instance.process &&
        (input.activationId === undefined || instance.activationId === input.activationId)
      ) {
        const enabled = await this.#discovery
          .isEnabledActivation(input.id, instance.activationId)
          .catch(() => false);
        if (
          enabled &&
          !this.#closing &&
          this.#activeLifecycleOps === 0 &&
          this.#instances.get(input.id) === instance &&
          instance.state === "running" &&
          instance.process
        ) {
          return instance.process.invoke(input.method, input.params);
        }
      }
    }

    const { pending } = await this.#run(async () => {
      const location = await this.#location(input);
      const instance = this.#instances.get(input.id);
      if (
        instance?.activationId !== location.activationId ||
        instance.state !== "running" ||
        !instance.process ||
        !(await readHostExtensionConfiguration(this.dataDir)).enabled.includes(input.id)
      )
        throw new Error("Extension backend is not active");
      return { pending: instance.process.invoke(input.method, input.params) };
    });
    return pending;
  }

  async threadTree(): Promise<ThreadTreeSnapshot> {
    this.#assertOpen();
    if (!this.services.readThreadTree) {
      return { revision: 0, parents: {}, handoffs: {}, nodes: {}, truncated: false };
    }
    return this.services.readThreadTree();
  }

  async #seedDefaultDesktopExtension(
    seed: DefaultDesktopCatalogExtension,
    environment: NodeJS.ProcessEnv,
  ): Promise<void> {
    const { id } = seed;
    try {
      const shouldPrepare = await this.#run(async () => {
        const seeded = await readSeededDefaultHostExtensions(this.dataDir);
        if (seeded.includes(id)) return false;
        if (this.#userRecovered || this.#userTouchedIds.has(id)) {
          await markDefaultHostExtensionSeeded(this.dataDir, id);
          return false;
        }
        const { extensions } = await this.#discovery.discover();
        if (extensions.some((entry) => entry.id === id)) {
          await markDefaultHostExtensionSeeded(this.dataDir, id);
          return false;
        }
        return true;
      });
      if (!shouldPrepare || this.#closing) return;

      const staged = await prepareHostExtension({
        dataDir: this.dataDir,
        source: {
          type: "pinnedUrl",
          url: seed.downloadUrl,
          provenance: { type: "catalog", id },
        },
        expected: { id, version: seed.version, sha256: seed.sha256 },
        signal: this.#closeController.signal,
      });
      let reportInstall = false;
      try {
        reportInstall = await this.#runLifecycle(async () => {
          const seeded = await readSeededDefaultHostExtensions(this.dataDir);
          if (seeded.includes(id)) return false;
          if (this.#userRecovered || this.#userTouchedIds.has(id)) {
            await markDefaultHostExtensionSeeded(this.dataDir, id);
            return false;
          }
          let committed: HostExtensionDiskInstallation & { replaced: boolean };
          try {
            committed = await staged.commit({ expectedDigest: null });
          } catch (error) {
            if (error instanceof HostExtensionInstallConflict) {
              await markDefaultHostExtensionSeeded(this.dataDir, id);
              return false;
            }
            throw error;
          }
          const conflictWith = await this.#findDesktopSlotConflict(committed);
          if (conflictWith !== undefined) {
            this.diagnose(
              `Default Desktop extension ${id} was installed without enabling due to slot conflict with ${conflictWith}`,
            );
            await markDefaultHostExtensionSeeded(this.dataDir, id);
            this.#publish();
            return true;
          }
          try {
            await updateHostExtensionConfiguration(this.dataDir, { action: "enable", id });
            await this.#startBackend(committed);
            await markDefaultHostExtensionSeeded(this.dataDir, id);
          } finally {
            this.#publish();
          }
          return true;
        });
      } finally {
        await staged.dispose();
      }
      if (reportInstall) {
        void reportHostExtensionInstall(id, resolveHostExtensionStatsUrl(environment));
      }
    } catch (error) {
      if (this.#closing || this.#closeController.signal.aborted) return;
      this.diagnose(
        `Default Desktop extension ${id} could not be installed: ${formatDiagnosticError(error)}`,
      );
    }
  }

  async #findDesktopSlotConflict(
    entry: HostExtensionDiskInstallation,
  ): Promise<string | undefined> {
    if (!entry.manifest.desktop || !entry.manifest.slots?.length) return undefined;
    const { configuration, installations } = await this.#discovery.discover();
    return resolveDesktopExtensionSlots(
      [...configuration.enabled.filter((id) => id !== entry.id), entry.id],
      installations
        .filter(({ manifest }) => manifest.desktop)
        .map(({ id, manifest }) => ({ id, slots: manifest.slots ?? [] })),
    ).conflicts.get(entry.id);
  }

  async #location({ id, activationId }: HostExtensionsRpcParams<typeof RPC.settingsGet>) {
    const location = { dataDir: this.dataDir, id };
    const entry = await readHostExtension(location);
    if (!entry) throw new Error("Extension is not installed");
    if (activationId !== undefined && activationId !== entry.activationId)
      throw new HostExtensionInstallConflict("Extension activation changed");
    return { ...location, activationId: entry.activationId };
  }

  async #startBackend({
    id,
    activationId,
    digest,
    manifest,
  }: HostExtensionDiskInstallation): Promise<boolean> {
    if (!manifest.backend || this.#closing) return true;
    const existing = this.#instances.get(id);
    if (existing) return existing.state === "running" && existing.activationId === activationId;
    const instance: Instance = { activationId, state: "starting" };
    this.#instances.set(id, instance);
    const location = { dataDir: this.dataDir, id, activationId };
    const assertCurrent = () => {
      if (this.#instances.get(id) !== instance || instance.state === "failed")
        throw new Error("Extension backend is not active");
    };
    const fail = (message: string) => {
      if (this.#instances.get(id) !== instance) return;
      const wasRunning = instance.state === "running";
      instance.state = "failed";
      instance.error = "Extension backend stopped or could not start";
      this.#releaseActivityConsumer(instance);
      this.diagnose(`Host extension backend (${id}): ${message}`);
      if (wasRunning) this.#publish();
    };
    try {
      const entry = await readHostExtensionBackend({ ...location, digest });
      if (!entry) throw new Error("Missing backend entry");
      const dataDir = await hostExtensionDataDirectory(location, true);
      const info = await stat(entry.directory, { bigint: true });
      if (this.#closing) return true;
      const readActivity = this.services.readActivity;
      const watchUnread = this.services.watchUnread;
      const watchNotifications = this.services.watchNotifications;
      // Only a manifest that grants the permission reaches the Host subscription at all.
      const notificationsAllowed = hostExtensionHasPermission(
        manifest,
        HOST_EXTENSION_NOTIFICATION_PERMISSION,
      );
      const process = new ExtensionBackendProcess({
        diagnose: fail,
        diagnoseRecoverable: (message) => this.diagnose(message),
        ...(readActivity
          ? {
              readActivity: async () => {
                assertCurrent();
                this.#activityConsumers.add(instance);
                return readActivity();
              },
            }
          : {}),
        ...(watchUnread
          ? {
              watchUnread: (threadIds, receive) => {
                assertCurrent();
                this.#activityConsumers.add(instance);
                return watchUnread(threadIds, receive);
              },
            }
          : {}),
        ...(watchNotifications && notificationsAllowed
          ? {
              watchNotifications: (receive) => {
                assertCurrent();
                this.#activityConsumers.add(instance);
                return watchNotifications(receive);
              },
            }
          : {}),
        ...(this.services.describeHarness
          ? { describeHarness: this.services.describeHarness }
          : {}),
        readSettings: async () => {
          assertCurrent();
          return (await readHostExtensionSettings(location)).values;
        },
        writeSettings: async (raw) => {
          const values = jsonObjectSchema.parse(raw);
          return (await this.#saveSettings({ ...location, values }, assertCurrent)).values;
        },
      });
      instance.process = process;
      await process.activate({
        extensionId: id,
        extensionDir: entry.directory,
        dataDir,
        url: pathToFileURL(entry.scriptPath).href,
        hash: entry.hash,
        installation: `${info.dev}:${info.ino}`,
        desktopShell: this.services.desktopShell,
        hostDataDir: this.dataDir,
        watchUnread: watchUnread !== undefined,
        ...(watchNotifications
          ? {
              notifications: notificationsAllowed ? ("allowed" as const) : ("denied" as const),
            }
          : {}),
      });
      assertCurrent();
      instance.state = "running";
      return true;
    } catch (error) {
      if (instance.state !== "failed") fail(errorMessage(error));
      await instance.process?.terminate();
      delete instance.process;
      return false;
    }
  }

  async #stop(id: string): Promise<void> {
    const instance = this.#instances.get(id);
    try {
      // Keep settings IPC authorized through dispose; the lifecycle queue prevents
      // new invocations and replacement of the activation until stop settles.
      await instance?.process?.stop();
    } catch (error) {
      this.diagnose(`Host extension backend (${id} dispose): ${errorMessage(error)}`);
    } finally {
      this.#instances.delete(id);
      if (instance) this.#releaseActivityConsumer(instance);
    }
  }

  #releaseActivityConsumer(instance: Instance): void {
    if (this.#activityConsumers.delete(instance) && this.#activityConsumers.size === 0) {
      this.services.releaseActivity?.();
    }
  }

  async #stopAll() {
    await Promise.all([...this.#instances.keys()].map((id) => this.#stop(id)));
  }

  #saveSettings(
    input: { dataDir: string } & Omit<
      HostExtensionsRpcParams<typeof RPC.settingsSet>,
      "expectedSettingsRevision"
    > & { expectedSettingsRevision?: number },
    authorize?: () => void,
  ) {
    return this.#withSettings(async () => {
      authorize?.();
      const expectedSettingsRevision =
        input.expectedSettingsRevision ?? (await readHostExtensionSettings(input)).settingsRevision;
      authorize?.();
      const result = await writeHostExtensionSettings({ ...input, expectedSettingsRevision });
      this.#publish();
      return result;
    });
  }

  #withSettings<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#settingsQueue.then(operation);
    this.#settingsQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #persistFailedOperation(
    id: string,
    record: Extract<OperationRecord, { state: "failed" }>,
  ): Promise<void> {
    await saveHostExtensionUpdateStatuses(this.dataDir, (entries) => {
      entries[id] = record;
      return true;
    }).catch(() => undefined);
  }

  async #clearPersistedOperation(id: string): Promise<void> {
    await saveHostExtensionUpdateStatuses(this.dataDir, (entries) => {
      if (!(id in entries)) return false;
      delete entries[id];
      return true;
    }).catch(() => undefined);
  }

  #publish() {
    this.changed(++this.#revision);
  }

  #trackInFlight<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closing) return Promise.reject(new Error("Host extensions are closing"));
    const task = operation();
    this.#inFlightOperations.add(task);
    const cleanup = () => {
      this.#inFlightOperations.delete(task);
    };
    task.then(cleanup, cleanup);
    return task;
  }

  #assertOpen() {
    if (this.#closing) throw new Error("Host extensions are closing");
  }

  #scheduleSummaryRefresh(catalog?: HostExtensionsCatalogResult): void {
    void (async () => {
      const result =
        catalog ??
        (await fetchHostExtensionCatalog({
          dataDir: this.dataDir,
          staleWhileRevalidate: true,
          fallbackToCache: true,
        }));
      await writeExtensionsSummary(this.dataDir, result.extensions, (error: unknown) =>
        this.diagnose(`Extensions summary: ${errorMessage(error)}`),
      );
    })().catch((error: unknown) => {
      this.diagnose(`Extensions summary: ${errorMessage(error)}`);
    });
  }

  async #runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    this.#activeLifecycleOps += 1;
    try {
      const result = await this.#run(operation);
      this.#scheduleSummaryRefresh();
      return result;
    } finally {
      this.#activeLifecycleOps -= 1;
    }
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    void this.start();
    return this.#serialize(() => {
      this.#assertOpen();
      return operation();
    });
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.#queue.then(operation);
    this.#queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}
