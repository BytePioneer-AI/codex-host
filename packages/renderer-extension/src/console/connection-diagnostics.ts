import {
  harnessIdSchema,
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
import type { CliInstallationCache } from "../settings/cli-installation-cache.js";
import type {
  RendererConnectionCodexSnapshot,
  RendererConnectionDiagnostics,
  RendererConnectionSnapshot,
} from "../settings/pages.js";

/** The console consumes the local Host directory, never a compiled Harness list. */
export function createConsoleConnectionDiagnostics(
  client: RendererModelClient,
  subscribeInspectionChanged?: (listener: (harnessId?: string) => void) => () => void,
  getInstallationCache?: () => CliInstallationCache | undefined,
): RendererConnectionDiagnostics {
  let plugins: readonly HarnessPluginDescriptor[] = [];
  let directoryError: string | undefined;
  let codex: RendererConnectionCodexSnapshot | undefined = client.inspectCodexStatus
    ? checkingCodexSnapshot(null)
    : undefined;
  let codexPending: Promise<void> | null = null;
  const availability = new Map<string, RendererAgentAvailability>();
  const errors = new Map<string, CodexhostError | null>();
  const webUi = new Map<string, boolean>();
  const listeners = new Set<() => void>();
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
        if (snapshot) codex = snapshot;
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
  let unsubscribeInspection: (() => void) | undefined;
  const drainInvalidations = (): void => {
    if (pending || invalidated.size === 0) return;
    const ids = [...invalidated];
    invalidated.clear();
    const promise = Promise.resolve()
      .then(async () => {
        await Promise.all(ids.map((id) => inspectOne(id, false)));
      })
      .finally(() => {
        pending = null;
        drainInvalidations();
      });
    pending = { promise, refresh: false };
  };
  const inspectAll = (refresh: boolean, credentialAccess?: "retry"): Promise<void> => {
    if (pending) {
      if (!refresh || (pending.refresh && (!credentialAccess || pending.credentialAccess)))
        return pending.promise;
      return pending.promise.then(() => inspectAll(refresh, credentialAccess));
    }
    const promise = Promise.resolve()
      .then(async () => {
        const codexTask = inspectCodex(refresh);
        try {
          if (!client.listHarnessPlugins)
            throw new Error("This Host does not support Harness plugin discovery");
          plugins = (await client.listHarnessPlugins()).plugins.filter(
            ({ kind }) => kind !== "usage",
          );
          directoryError = undefined;
        } catch (error) {
          directoryError = error instanceof Error ? error.message : String(error);
          await codexTask;
          return;
        }
        for (const { id } of plugins) availability.set(id, "checking");
        publish();
        await Promise.all([
          codexTask,
          ...plugins.map(({ id }) => inspectOne(id, refresh, credentialAccess)),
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
    refresh: (_hostId, credentialAccess) => inspectAll(true, credentialAccess),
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
      unsubscribeInspection ??= subscribeInspectionChanged?.((harnessId) => {
        for (const { id } of plugins) {
          if (harnessId === undefined || id === harnessId) invalidated.add(id);
        }
        drainInvalidations();
      });
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        unsubscribeInspection?.();
        unsubscribeInspection = undefined;
        invalidated.clear();
      };
    },
  };
}
