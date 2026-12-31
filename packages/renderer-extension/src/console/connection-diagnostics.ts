import {
  harnessIdSchema,
  type HarnessEnablementGetResult,
  type CodexhostError,
  type HarnessAuthParams,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";
import type { RendererAgentAvailability } from "../agent-selection-state.js";
import {
  checkingCodexSnapshot,
  codexSnapshotFromStatus,
  inspectCodexConnection,
} from "../codex-connection-status.js";
import type { RendererModelClient } from "../renderer-model-client.js";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { CliInstallationCache } from "../settings/cli-installation-cache.js";
import type {
  RendererConnectionCodexSnapshot,
  RendererConnectionDiagnostics,
  RendererConnectionSnapshot,
} from "../settings/pages.js";

const directoryRetryDelays = [500, 1000, 2000] as const;

/** The console consumes the local Host directory, never a compiled Harness list. */
export function createConsoleConnectionDiagnostics(
  client: RendererModelClient,
  subscribeInspectionChanged?: (
    listener: (harnessId?: string, directoryChanged?: boolean) => void,
  ) => () => void,
  getInstallationCache?: () => CliInstallationCache | undefined,
): RendererConnectionDiagnostics {
  let plugins: readonly HarnessPluginDescriptor[] = [];
  let enablement: HarnessEnablementGetResult | undefined;
  let directoryError: string | undefined;
  let codex: RendererConnectionCodexSnapshot | undefined = client.inspectCodexStatus
    ? checkingCodexSnapshot(null)
    : undefined;
  let codexPending: Promise<void> | null = null;
  const availability = new Map<string, RendererAgentAvailability>();
  const errors = new Map<string, CodexhostError | null>();
  const webUi = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  let directoryRetry: ReturnType<typeof setTimeout> | undefined;
  let directoryRetryAttempt = 0;
  let pending: { promise: Promise<void>; refresh: boolean; credentialAccess?: "retry" } | null =
    null;
  const publish = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const inspectCodex = (refresh: boolean): Promise<void> => {
    if (!client.inspectCodexStatus) return Promise.resolve();
    if (codexPending && !refresh) return codexPending;
    if (refresh || !codex) {
      codex = checkingCodexSnapshot(codex);
      publish();
    }
    const promise = inspectCodexConnection(client, refresh)
      .then((snapshot) => {
        if (snapshot && codexPending === promise) codex = snapshot;
      })
      .finally(() => {
        if (codexPending === promise) codexPending = null;
        publish();
      });
    codexPending = promise;
    return promise;
  };
  const inspectOne = async (
    id: HarnessPluginDescriptor["id"],
    refresh: boolean,
    credentialAccess?: "retry",
  ): Promise<void> => {
    try {
      const inspection = await client.inspectHarness({
        harnessId: id,
        refresh,
        purpose: "availability",
        ...(credentialAccess ? { credentialAccess } : {}),
      });
      availability.set(id, inspection.status);
      webUi.set(id, inspection.status === "ready" && inspection.webUi?.open === true);
      const error = inspection.status === "ready" ? null : inspection.error;
      errors.set(
        id,
        error
          ? {
              code: error.code,
              message: error.message,
              retryable: error.retryable,
              ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
              ...(error.stage ? { stage: error.stage } : {}),
              ...(error.durationMs !== undefined ? { durationMs: error.durationMs } : {}),
              ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
            }
          : null,
      );
    } catch (error) {
      availability.set(id, "error");
      webUi.set(id, false);
      errors.set(id, {
        code: "internalError",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
        stage: "request",
      });
    }
    publish();
  };
  const invalidated = new Set<HarnessPluginDescriptor["id"]>();
  const changedDirectoryIds = new Set<string>();
  let unsubscribeInspection: (() => void) | undefined;
  let needsResync = false;
  const drainInvalidations = (): void => {
    if (pending || queuedDirectory || invalidated.size === 0) return;
    const ids = [...invalidated];
    invalidated.clear();
    const promise = Promise.resolve()
      .then(async () => {
        await Promise.all(
          ids
            .filter((id) => plugins.some((plugin) => plugin.id === id))
            .map((id) => inspectOne(id, false)),
        );
      })
      .finally(() => {
        pending = null;
        drainInvalidations();
      });
    pending = { promise, refresh: false };
  };
  const inspectAll = (
    refresh: boolean,
    credentialAccess?: "retry",
    directoryOnly = false,
  ): Promise<void> => {
    if (pending) {
      if (!refresh || (pending.refresh && (!credentialAccess || pending.credentialAccess)))
        return pending.promise;
      return pending.promise.then(() => inspectAll(refresh, credentialAccess));
    }
    const promise = Promise.resolve()
      .then(async () => {
        const shouldInspectCodex =
          refresh || !directoryOnly || !codex || codex.availability === "checking";
        const codexTask = shouldInspectCodex ? inspectCodex(refresh) : Promise.resolve();
        try {
          if (!client.listHarnessPlugins)
            throw new Error("This Host does not support Harness plugin discovery");
          const previousEnablement = enablement;
          const [directory, inventory] = await Promise.all([
            client.listHarnessPlugins(),
            client.getHarnessEnablement?.().then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            ),
          ]);
          const nextPlugins = directory.plugins.filter(({ kind }) => kind !== "usage");
          if (
            inventory &&
            "error" in inventory &&
            !(inventory.error instanceof RendererMethodUnavailableError)
          ) {
            if (
              plugins.some(
                ({ id }) =>
                  !nextPlugins.some((plugin) => plugin.id === id) &&
                  !enablement?.harnesses.some(
                    ({ plugin, enabled }) => plugin.id === id && !enabled,
                  ),
              )
            ) {
              throw inventory.error;
            }
            scheduleDirectoryRetry();
          } else {
            resetDirectoryRetry();
            if (inventory && "value" in inventory && enablement === previousEnablement) {
              enablement = inventory.value;
            }
          }
          plugins = nextPlugins;
          directoryError = undefined;
        } catch (error) {
          directoryError = error instanceof Error ? error.message : String(error);
          if (error instanceof RendererMethodUnavailableError) resetDirectoryRetry();
          else scheduleDirectoryRetry();
          await codexTask;
          return;
        }
        const activeIds = new Set<string>(plugins.map(({ id }) => id));
        for (const id of [...availability.keys()]) {
          if (!activeIds.has(id)) {
            availability.delete(id);
            errors.delete(id);
            webUi.delete(id);
          }
        }
        const toInspect =
          refresh || !directoryOnly
            ? plugins
            : plugins.filter(
                ({ id }) =>
                  changedDirectoryIds.has(id) ||
                  !availability.has(id) ||
                  availability.get(id) === "checking",
              );
        changedDirectoryIds.clear();
        for (const { id } of toInspect) {
          if (refresh || !availability.has(id)) availability.set(id, "checking");
        }
        publish();
        await Promise.all([
          codexTask,
          ...toInspect.map(({ id }) => inspectOne(id, refresh, credentialAccess)),
        ]);
      })
      .finally(() => {
        pending = null;
        drainInvalidations();
        publish();
      });
    pending = { promise, refresh, ...(credentialAccess ? { credentialAccess } : {}) };
    return promise;
  };
  let queuedDirectory: Promise<void> | undefined;
  let queuedDirectoryOnly = true;
  const refreshDirectory = (directoryOnly: boolean, harnessId?: string): Promise<void> => {
    if (harnessId !== undefined) changedDirectoryIds.add(harnessId);
    if (queuedDirectory) {
      if (!directoryOnly) queuedDirectoryOnly = false;
      return queuedDirectory;
    }
    if (!pending) return inspectAll(false, undefined, directoryOnly);
    queuedDirectoryOnly = directoryOnly;
    queuedDirectory = pending.promise
      .catch(() => undefined)
      .then(() => {
        const nextDirectoryOnly = queuedDirectoryOnly;
        queuedDirectory = undefined;
        queuedDirectoryOnly = true;
        return refreshDirectory(nextDirectoryOnly);
      });
    return queuedDirectory;
  };
  function resetDirectoryRetry(): void {
    clearTimeout(directoryRetry);
    directoryRetry = undefined;
    directoryRetryAttempt = 0;
  }
  function scheduleDirectoryRetry(): void {
    const delay = directoryRetryDelays[directoryRetryAttempt];
    if (listeners.size === 0 || directoryRetry !== undefined || delay === undefined) return;
    directoryRetryAttempt += 1;
    directoryRetry = setTimeout(() => {
      directoryRetry = undefined;
      void refreshDirectory(true);
    }, delay);
  }

  let started = false;
  const installation = client.installation?.bind(client);
  const codexInstallation = client.codexInstallation?.bind(client);
  const harnessAuth = client.harnessAuth?.bind(client);
  return {
    get installationCache() {
      return getInstallationCache?.();
    },
    ...(harnessAuth
      ? {
          harnessAuth: async (hostId: string, params: HarnessAuthParams) => {
            if (hostId !== "local")
              throw new Error("Web console authentication only supports the local Host");
            return harnessAuth(params);
          },
        }
      : {}),
    ...(installation
      ? {
          installation: async (
            hostId: string,
            agent: string,
            action: "check" | "update" | "install",
            confirmedVersion?: string,
          ) => {
            if (hostId !== "local")
              throw new Error("Web console installation only supports the local Host");
            return installation({
              harnessId: harnessIdSchema.parse(agent),
              action,
              ...(confirmedVersion === undefined ? {} : { confirmedVersion }),
            });
          },
        }
      : {}),
    ...(codexInstallation
      ? {
          codexInstallation: async (
            hostId: string,
            action: "check" | "install" | "update",
            confirmedVersion?: string,
          ) => {
            if (hostId !== "local")
              throw new Error("Web console installation only supports the local Host");
            const state = await codexInstallation({
              action,
              ...(confirmedVersion === undefined ? {} : { confirmedVersion }),
            });
            codex = codexSnapshotFromStatus(state.status);
            publish();
            return state;
          },
        }
      : {}),
    ...(client.inspectCodexStatus
      ? {
          refreshCodex: async (hostId: string) => {
            if (hostId !== "local") return;
            await inspectCodex(true);
          },
        }
      : {}),
    snapshot(): RendererConnectionSnapshot {
      if (!started) {
        started = true;
        void inspectAll(false);
      }
      return {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            ...(enablement ? { enablement } : {}),
            ...(directoryError ? { directoryError } : {}),
            ...(codex ? { codex } : {}),
            agents: plugins.map((plugin) => ({
              agent: plugin.id,
              plugin,
              availability: availability.get(plugin.id) ?? "checking",
              error: errors.get(plugin.id) ?? null,
              ...(webUi.get(plugin.id) ? { webUiAvailable: true as const } : {}),
            })),
          },
        ],
      };
    },
    refresh: async (_hostId, credentialAccess, agentId) => {
      if (agentId === undefined) return inspectAll(true, credentialAccess);
      const id = harnessIdSchema.parse(agentId) as HarnessPluginDescriptor["id"];
      if (!plugins.some((plugin) => plugin.id === id)) return;
      availability.set(id, "checking");
      publish();
      await inspectOne(id, true, credentialAccess);
    },
    async refreshHarness(_hostId, agent, credentialAccess) {
      const id = harnessIdSchema.parse(agent) as HarnessPluginDescriptor["id"];
      if (!plugins.some((plugin) => plugin.id === id)) return;
      availability.set(id, "checking");
      publish();
      await inspectOne(id, true, credentialAccess);
    },
    async setHarnessEnabled(hostId, agent, enabled) {
      if (hostId !== "local" || !enablement?.writable) return undefined;
      const result = await client.setHarnessEnablement?.({ harnessId: agent, enabled });
      // Keep a disabled row visible until a directory read confirms that it can run.
      if (result?.enabled === false && enablement) {
        enablement = {
          ...enablement,
          harnesses: enablement.harnesses.map((entry) =>
            entry.plugin.id === agent ? { plugin: entry.plugin, enabled: result.enabled } : entry,
          ),
        };
      }
      await refreshDirectory(true, agent);
      return result;
    },
    async openWebUi(_hostId, agent) {
      if (!client.openHarnessWebUi) throw new Error("Harness Web UI is unavailable");
      await client.openHarnessWebUi({ harnessId: harnessIdSchema.parse(agent) });
    },
    async getLaunchSettings(_hostId, agent) {
      if (!client.getHarnessLaunchSettings) throw new Error("Launch settings are unavailable");
      return client.getHarnessLaunchSettings({ harnessId: harnessIdSchema.parse(agent) });
    },
    async setLaunchSettings(_hostId, agent, path) {
      if (!client.setHarnessLaunchSettings) throw new Error("Launch settings are unavailable");
      return client.setHarnessLaunchSettings({ harnessId: harnessIdSchema.parse(agent), path });
    },
    subscribe(listener) {
      listeners.add(listener);
      unsubscribeInspection ??= subscribeInspectionChanged?.((harnessId, directoryChanged) => {
        if (directoryChanged || harnessId === undefined) {
          void refreshDirectory(Boolean(directoryChanged), harnessId);
          return;
        }
        for (const { id } of plugins) {
          if (id === harnessId) invalidated.add(id);
        }
        drainInvalidations();
      });
      if (needsResync) {
        needsResync = false;
        void refreshDirectory(false);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        resetDirectoryRetry();
        unsubscribeInspection?.();
        unsubscribeInspection = undefined;
        invalidated.clear();
        needsResync = true;
      };
    },
  };
}
