/**
 * Browser runtime host for unified Host extensions with `web` or `widget` entries.
 *
 * Subscribes to `/api/ch/v1/events` (`extensions-changed`) for event-driven reconciliation,
 * syncs immediately on reconnect or when the page becomes visible, keeps a low-frequency 30s
 * fallback poll, reconciles both surfaces by `(id, activationId, digest)`, refreshes
 * same-generation settings changes without remounting UI, and isolates every failure.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import {
  buildThreadGroupsSnapshot,
  type HostExtensionRuntimeEntry,
  type HostExtensionsSnapshotResult,
  type ThreadGroupsSnapshot,
  type ThreadTreeSnapshot,
  type WebExtensionDispose,
  type WebExtensionModule,
} from "@codexhost/shared-contracts";
import { subscribeHostExtensionEvents } from "../host-extensions-events.ts";
import {
  createWebExtensionApi,
  resolveHostExtensionAssetUrl,
  type ManagedWebExtensionResources,
} from "./api.ts";
import { importHostExtensionModule, mountHostExtensionStyle } from "./nosw-loader.ts";
import { webNativeExtensionRpcClient, type WebNativeExtensionRpcClient } from "./rpc.ts";
import { createWebWidgetHost } from "./widgets.ts";

const FALLBACK_POLL_INTERVAL_MS = 30_000;
const THREAD_TREE_COALESCE_MS = 250;

export interface WebNativeExtensionHostHandle {
  /** Trigger an immediate snapshot fetch and reconciliation. */
  syncNow(): void;
  /** Stop event subscriptions/polling and reclaim every active extension instance. */
  dispose(): void;
}

export interface StartWebNativeExtensionHostOptions {
  /** Booted root Cordis context (provides `slots`, `locale`, `connection`, ...). */
  readonly ctx: ClientContext;
  /** Document that hosts `<link>` styles and `data-cx-region` anchors. */
  readonly document: Document;
  /** Optional RPC transport override (defaults to `POST api/ch/v1/rpc` -> `codexhost/extensions/*`). */
  readonly rpc?: WebNativeExtensionRpcClient;
  /** Optional dynamic ESM importer override for testing. */
  readonly importModule?: (url: string) => Promise<unknown>;
  /** Optional event subscription override for testing. */
  readonly subscribeEvents?: (onChanged: () => void) => () => void;
  /** Optional fallback poll interval override in milliseconds (defaults to 30000ms). */
  readonly pollIntervalMs?: number;
}

interface ActiveInstance {
  readonly id: string;
  readonly activationId: string;
  readonly digest: string;
  settingsRevision: number;
  disposed: boolean;
  removeStyle: (() => void) | undefined;
  resources: ManagedWebExtensionResources | undefined;
  activateDispose: WebExtensionDispose | undefined;
  settingsSyncToken: number;
}

function defaultImportModule(url: string): Promise<unknown> {
  return importHostExtensionModule(url);
}

function installStyle(doc: Document, id: string, styleUrl: string): () => void {
  return mountHostExtensionStyle({
    doc,
    target: doc.head ?? doc.documentElement,
    url: styleUrl,
    position: "append",
    attribute: { name: "data-cx-web-ext", value: id },
  }).remove;
}

function removeStyleLink(instance: ActiveInstance): void {
  if (instance.removeStyle === undefined) return;
  instance.removeStyle();
  instance.removeStyle = undefined;
}

/**
 * Start the Web native extension host after the built-in UI has mounted.
 * Safe to dispose at any point, including while initial fetches or async activations are in flight.
 */
export function startWebNativeExtensionHost(
  options: StartWebNativeExtensionHostOptions,
): WebNativeExtensionHostHandle {
  const {
    ctx,
    document: doc,
    rpc = webNativeExtensionRpcClient,
    importModule = defaultImportModule,
    pollIntervalMs = FALLBACK_POLL_INTERVAL_MS,
  } = options;

  const instances = new Map<string, ActiveInstance>();
  const widgets = createWebWidgetHost(ctx, doc, rpc, importModule);
  let stopped = false;
  let syncing = false;
  let pendingSync = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let snapshotAbort: AbortController | undefined;

  const createCoalescedSnapshotRelay = <T>(relayOptions: {
    readonly label: string;
    readonly isAvailable: () => boolean;
    readonly fetchSnapshot: (signal: AbortSignal) => Promise<T>;
    readonly fingerprint: (snapshot: T) => string;
  }) => {
    const listeners = new Set<(snapshot: T) => void>();
    let lastSnapshot: T | undefined;
    let lastFingerprint: string | undefined;
    let relaySyncing = false;
    let relayPending = false;
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
    let requestAbort: AbortController | undefined;

    const clearCoalesce = (): void => {
      if (coalesceTimer !== undefined) {
        clearTimeout(coalesceTimer);
        coalesceTimer = undefined;
      }
    };

    const runSyncLoop = async (): Promise<void> => {
      if (stopped || relaySyncing || listeners.size === 0 || !relayOptions.isAvailable()) return;
      relaySyncing = true;
      clearCoalesce();
      try {
        do {
          relayPending = false;
          const abort = new AbortController();
          requestAbort = abort;
          try {
            const snapshot = await relayOptions.fetchSnapshot(abort.signal);
            if (stopped || abort.signal.aborted || listeners.size === 0) break;
            const nextFingerprint = relayOptions.fingerprint(snapshot);
            if (nextFingerprint !== lastFingerprint) {
              lastFingerprint = nextFingerprint;
              lastSnapshot = snapshot;
              for (const listener of [...listeners]) {
                try {
                  listener(snapshot);
                } catch {
                  // Individual extension errors are isolated by createWebExtensionApi.
                }
              }
            }
          } catch (error) {
            if (!stopped && !abort.signal.aborted) {
              console.debug(`[web-native-extensions] ${relayOptions.label} sync skipped`, error);
            }
          } finally {
            if (requestAbort === abort) {
              requestAbort = undefined;
            }
          }
        } while (!stopped && relayPending && listeners.size > 0);
      } finally {
        relaySyncing = false;
      }
    };

    const trigger = (immediate = false): void => {
      if (stopped || listeners.size === 0 || !relayOptions.isAvailable()) return;
      if (relaySyncing) {
        relayPending = true;
        return;
      }
      if (immediate) {
        clearCoalesce();
        void runSyncLoop();
        return;
      }
      if (coalesceTimer !== undefined) return;
      coalesceTimer = setTimeout(() => {
        coalesceTimer = undefined;
        void runSyncLoop();
      }, THREAD_TREE_COALESCE_MS);
    };

    const subscribe = (listener: (snapshot: T) => void): (() => void) => {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (lastSnapshot !== undefined) {
        try {
          listener(lastSnapshot);
        } catch {
          // Individual extension errors are isolated by createWebExtensionApi.
        }
      }
      if (wasEmpty || (lastSnapshot === undefined && !relaySyncing)) {
        trigger(true);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearCoalesce();
          relayPending = false;
          requestAbort?.abort();
          requestAbort = undefined;
          lastSnapshot = undefined;
          lastFingerprint = undefined;
        }
      };
    };

    const dispose = (): void => {
      relayPending = false;
      clearCoalesce();
      requestAbort?.abort();
      requestAbort = undefined;
      listeners.clear();
      lastSnapshot = undefined;
      lastFingerprint = undefined;
    };

    return { subscribe, trigger, dispose };
  };

  const treeRelay = createCoalescedSnapshotRelay<ThreadTreeSnapshot>({
    label: "thread tree",
    isAvailable: () => rpc.threadTree !== undefined,
    fetchSnapshot: (signal) => rpc.threadTree!(signal),
    fingerprint: (snapshot) => JSON.stringify({ ...snapshot, revision: 0 }),
  });

  const groupsRelay = createCoalescedSnapshotRelay<ThreadGroupsSnapshot>({
    label: "thread groups",
    isAvailable: () => rpc.groupsList !== undefined,
    fetchSnapshot: async (signal) => {
      const { rooms, threads } = await rpc.groupsList!(signal);
      return buildThreadGroupsSnapshot(rooms, threads);
    },
    fingerprint: (snapshot) => JSON.stringify(snapshot),
  });

  const destroyInstance = (instance: ActiveInstance): void => {
    instance.disposed = true;
    instance.settingsSyncToken += 1;
    const activateDispose = instance.activateDispose;
    instance.activateDispose = undefined;
    if (instance.resources !== undefined) {
      instance.resources.reclaim(activateDispose);
    } else if (typeof activateDispose === "function") {
      try {
        void Promise.resolve(activateDispose()).catch((error: unknown) => {
          console.error(`[web-native-extensions] activate disposer failed (${instance.id})`, error);
        });
      } catch (error) {
        console.error(`[web-native-extensions] activate disposer failed (${instance.id})`, error);
      }
    }
    removeStyleLink(instance);
  };

  const refreshSameGenerationSettings = (instance: ActiveInstance, nextRevision: number): void => {
    instance.settingsRevision = nextRevision;
    const resources = instance.resources;
    resources?.updateSettingsRevision(nextRevision);
    if (instance.disposed || resources === undefined || !resources.hasStorageListeners()) {
      return;
    }
    const token = ++instance.settingsSyncToken;
    void rpc
      .settingsGet(instance.id, instance.activationId, resources.signal)
      .then((result) => {
        if (
          stopped ||
          instance.disposed ||
          instances.get(instance.id) !== instance ||
          instance.settingsSyncToken !== token
        ) {
          return;
        }
        instance.settingsRevision = result.settingsRevision;
        resources.updateSettingsRevision(result.settingsRevision);
        resources.notifyStorageChange(result.values);
      })
      .catch((error: unknown) => {
        if (stopped || instance.disposed || resources.signal.aborted) return;
        console.error(`[web-native-extensions] failed to reload settings (${instance.id})`, error);
      });
  };

  const activateEntry = (entry: HostExtensionRuntimeEntry): void => {
    const webSpec = entry.manifest.web;
    if (!webSpec) return;

    const instance: ActiveInstance = {
      id: entry.id,
      activationId: entry.activationId,
      digest: entry.digest,
      settingsRevision: entry.settingsRevision,
      disposed: false,
      removeStyle: undefined,
      resources: undefined,
      activateDispose: undefined,
      settingsSyncToken: 0,
    };
    instances.set(entry.id, instance);

    const styleUrl = webSpec.style
      ? resolveHostExtensionAssetUrl(
          {
            id: entry.id,
            activationId: entry.activationId,
            digest: entry.digest,
            path: webSpec.style,
          },
          doc,
        )
      : undefined;

    try {
      if (styleUrl !== undefined) {
        instance.removeStyle = installStyle(doc, entry.id, styleUrl);
      }
    } catch (error) {
      console.error(`[web-native-extensions] failed to mount style (${entry.id})`, error);
      destroyInstance(instance);
      return;
    }

    // Pure CSS extensions do not require a JS module.
    if (webSpec.entry === undefined) {
      return;
    }

    const entryUrl = resolveHostExtensionAssetUrl(
      {
        id: entry.id,
        activationId: entry.activationId,
        digest: entry.digest,
        path: webSpec.entry,
      },
      doc,
    );

    const resources = createWebExtensionApi({
      ctx,
      document: doc,
      entry,
      rpc,
      watchThreadTree: treeRelay.subscribe,
      watchThreadGroups: groupsRelay.subscribe,
      onSettingsRevisionObserved: (revision) => {
        if (!instance.disposed && instances.get(entry.id) === instance) {
          instance.settingsRevision = revision;
        }
      },
    });
    instance.resources = resources;

    void (async () => {
      try {
        const mod = (await importModule(entryUrl)) as
          Partial<WebExtensionModule> | null | undefined;
        if (stopped || instance.disposed || instances.get(entry.id) !== instance) {
          // Stale async import must never activate a retired generation.
          destroyInstance(instance);
          return;
        }
        if (mod === null || mod === undefined || typeof mod.activate !== "function") {
          throw new Error(`Web extension "${entry.id}" must export an activate(api) function`);
        }
        const maybeDispose = await mod.activate(resources.api);
        if (stopped || instance.disposed || instances.get(entry.id) !== instance) {
          // Prevent a stale async activate() from leaving mounts, markers, or disposers alive.
          if (typeof maybeDispose === "function") {
            instance.activateDispose = maybeDispose;
          }
          destroyInstance(instance);
          return;
        }
        if (typeof maybeDispose === "function") {
          instance.activateDispose = maybeDispose;
        } else if (maybeDispose !== undefined) {
          throw new Error(`Web extension "${entry.id}" activate() returned an invalid disposer`);
        }
      } catch (error) {
        console.error(`[web-native-extensions] activation failed (${entry.id})`, error);
        // Reclaim partial resources; keep the failed generation marker in `instances` so
        // identical `(id, activationId, digest)` snapshots do not spam retries.
        destroyInstance(instance);
      }
    })();
  };

  const reconcile = (snapshot: HostExtensionsSnapshotResult): void => {
    if (stopped) return;
    widgets.reconcile(snapshot.extensions);

    // Only activate enabled entries that declare a `web` browser injection entry.
    const webEntries = snapshot.extensions.filter((entry) => entry.manifest.web !== undefined);
    const desiredById = new Map(webEntries.map((entry) => [entry.id, entry]));

    // 1. Destroy removed or superseded generations first.
    for (const [id, current] of [...instances.entries()]) {
      const next = desiredById.get(id);
      if (
        next === undefined ||
        next.activationId !== current.activationId ||
        next.digest !== current.digest
      ) {
        instances.delete(id);
        destroyInstance(current);
      }
    }

    // 2. Reconcile same-generation settings updates and activate new generations.
    for (const entry of webEntries) {
      const current = instances.get(entry.id);
      if (current !== undefined) {
        if (current.settingsRevision !== entry.settingsRevision) {
          refreshSameGenerationSettings(current, entry.settingsRevision);
        }
        continue;
      }
      activateEntry(entry);
    }
  };

  const clearPollTimer = (): void => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const scheduleNextPoll = (): void => {
    clearPollTimer();
    if (stopped || doc.visibilityState === "hidden") return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      triggerSync();
    }, pollIntervalMs);
  };

  const runSyncLoop = async (): Promise<void> => {
    if (stopped || syncing) return;
    syncing = true;
    clearPollTimer();
    try {
      do {
        pendingSync = false;
        const requestAbort = new AbortController();
        snapshotAbort = requestAbort;
        try {
          const snapshot = await rpc.snapshot(requestAbort.signal);
          if (!stopped && !requestAbort.signal.aborted) {
            reconcile(snapshot);
          }
        } catch (error) {
          if (!stopped && !requestAbort.signal.aborted) {
            console.debug("[web-native-extensions] snapshot sync skipped", error);
          }
        } finally {
          if (snapshotAbort === requestAbort) {
            snapshotAbort = undefined;
          }
        }
      } while (!stopped && pendingSync);
    } finally {
      syncing = false;
      scheduleNextPoll();
    }
  };

  const triggerSync = (): void => {
    if (stopped) return;
    if (syncing) {
      pendingSync = true;
      return;
    }
    void runSyncLoop();
  };

  // Event-driven refresh via `/api/ch/v1/events` (`extensions-changed`, Thread tree, and Group updates).
  const unsubscribeEvents = options.subscribeEvents
    ? options.subscribeEvents(() => {
        triggerSync();
        treeRelay.trigger();
        groupsRelay.trigger();
      })
    : subscribeHostExtensionEvents({
        document: doc,
        onExtensionsChanged: () => {
          triggerSync();
        },
        onThreadTreeChanged: () => {
          treeRelay.trigger();
        },
        onGroupsChanged: () => {
          groupsRelay.trigger();
        },
        onReconnect: () => {
          triggerSync();
          treeRelay.trigger(true);
          groupsRelay.trigger(true);
        },
      });

  // Immediate sync when returning to the tab; pause fallback polling while hidden.
  const onVisibilityChange = (): void => {
    if (stopped) return;
    if (doc.visibilityState === "hidden") {
      clearPollTimer();
      return;
    }
    triggerSync();
    treeRelay.trigger(true);
    groupsRelay.trigger(true);
  };
  doc.addEventListener("visibilitychange", onVisibilityChange);

  // Immediate sync on transport reconnect or new connection generation.
  const connectionSubscriptions: Array<() => void> = [];
  const connection = ctx.get("connection") as ConnectionHandle | undefined;
  if (connection !== undefined) {
    let previousState = connection.state.getSnapshot();
    connectionSubscriptions.push(
      connection.state.subscribe(() => {
        const nextState = connection.state.getSnapshot();
        const reconnected = nextState === "connected" && previousState !== "connected";
        previousState = nextState;
        if (reconnected) {
          triggerSync();
          treeRelay.trigger(true);
          groupsRelay.trigger(true);
        }
      }),
    );
    let previousGeneration = connection.generation.getSnapshot()?.id;
    connectionSubscriptions.push(
      connection.generation.subscribe(() => {
        const nextGeneration = connection.generation.getSnapshot()?.id;
        if (nextGeneration !== undefined && nextGeneration !== previousGeneration) {
          previousGeneration = nextGeneration;
          triggerSync();
          treeRelay.trigger(true);
          groupsRelay.trigger(true);
        }
      }),
    );
  }

  // Kick off the initial snapshot fetch immediately after built-in UI mount.
  triggerSync();

  return {
    syncNow: triggerSync,
    dispose: () => {
      if (stopped) return;
      stopped = true;
      pendingSync = false;
      clearPollTimer();
      snapshotAbort?.abort();
      snapshotAbort = undefined;
      treeRelay.dispose();
      groupsRelay.dispose();
      unsubscribeEvents();
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      for (const unsubscribe of connectionSubscriptions.splice(0)) {
        unsubscribe();
      }
      for (const instance of [...instances.values()]) {
        destroyInstance(instance);
      }
      instances.clear();
      widgets.dispose();
    },
  };
}
