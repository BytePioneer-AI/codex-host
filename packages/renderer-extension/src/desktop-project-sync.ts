import {
  DESKTOP_PROJECT_SYNC_CHANGED_METHOD,
  DESKTOP_PROJECT_SYNC_METHOD,
  desktopProjectSyncParamsSchema,
  desktopProjectSyncSnapshotSchema,
  type DesktopProjectRemoveIntent,
  type DesktopProjectRenameIntent,
  type DesktopProjectSyncAck,
  type DesktopProjectSyncParams,
  type DesktopProjectSyncSnapshot,
} from "@codexhost/shared-contracts";
import { loadCodexNativeServices } from "./codex-native-services.js";
import { isUnsupportedMethod, type RendererRequestOptions } from "./renderer-request-sender.js";

export interface DesktopLocalProject {
  id: string;
  name: string;
  rootPaths: string[];
  chatGptBacking?: unknown;
  chatGptBackingCreation?: unknown;
  retiredChatGptBacking?: unknown;
}

export interface DesktopProjectServices {
  executionPaths: { readCodexHome(host: string): Promise<string> };
  applicationState: { read(key: string): Promise<{ value: unknown }> };
  projectCatalog: { readLocalProjects(): Promise<Record<string, DesktopLocalProject> | undefined> };
  projects: {
    upsertLocal(
      input: { projectId: string; name: string; sources: string[] },
      reason: "sync",
    ): Promise<boolean>;
    renameLocal(input: { projectId: string; name: string }): Promise<void>;
    removeLocal(id: string): Promise<unknown>;
  };
}

export interface RendererDesktopProjectSyncMethods {
  syncDesktopProjects(params?: DesktopProjectSyncParams): Promise<DesktopProjectSyncSnapshot>;
  subscribeDesktopProjectSyncChanged(listener: () => void): () => void;
}

interface NotificationTarget {
  addNotificationCallback?: (
    method: string | readonly string[],
    callback: (notification: unknown) => void,
  ) => () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function normalizePathKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^(?:[a-z]:[\\/]|\\\\)/iu.test(trimmed)) {
    return trimmed
      .replace(/^\\\\\?\\UNC\\/iu, "\\\\")
      .replace(/^\\\\\?\\(?=[a-z]:\\)/iu, "")
      .replace(/\//gu, "\\")
      .replace(/\\+$/u, "")
      .toLowerCase();
  }
  return trimmed.replace(/\/+$/u, "") || "/";
}

export function isDesktopProjectServices(value: unknown): value is DesktopProjectServices {
  if (!isRecord(value)) return false;
  const candidate = value as Partial<DesktopProjectServices>;
  return (
    typeof candidate.executionPaths?.readCodexHome === "function" &&
    typeof candidate.applicationState?.read === "function" &&
    typeof candidate.projectCatalog?.readLocalProjects === "function" &&
    typeof candidate.projects?.upsertLocal === "function" &&
    typeof candidate.projects?.renameLocal === "function" &&
    typeof candidate.projects?.removeLocal === "function"
  );
}

function isOrdinaryLocalProject(project: DesktopLocalProject): boolean {
  return (
    typeof project.id === "string" &&
    project.id.length > 0 &&
    !project.chatGptBacking &&
    !project.chatGptBackingCreation &&
    !project.retiredChatGptBacking &&
    Array.isArray(project.rootPaths) &&
    project.rootPaths.length === 1 &&
    typeof project.rootPaths[0] === "string" &&
    project.rootPaths[0].length > 0
  );
}

function readScopedMap(
  raw: unknown,
  desktopHome: string,
  hostHome: string,
): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const direct = field(raw, `local:${desktopHome}`);
  if (isRecord(direct)) return direct;
  const fallback = field(raw, `local:${hostHome}`);
  if (isRecord(fallback)) return fallback;
  const targetKey = normalizePathKey(desktopHome);
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("local:") && normalizePathKey(key.slice("local:".length)) === targetKey) {
      if (isRecord(value)) return value;
    }
  }
  return {};
}

function findLocalIdsForNative(
  local: Record<string, DesktopLocalProject>,
  aliases: Record<string, unknown>,
  nativeId: string,
): string[] {
  const matched: string[] = [];
  for (const id of Object.keys(local)) {
    const mapped = typeof aliases[id] === "string" ? aliases[id] : id;
    if (mapped === nativeId) matched.push(id);
  }
  return matched;
}

function isPendingDeletion(
  pendingDeletions: Record<string, unknown>,
  localId: string,
  nativeId: string,
): boolean {
  if (localId && Object.hasOwn(pendingDeletions, localId)) return true;
  return Object.values(pendingDeletions).some((value) => field(value, "projectId") === nativeId);
}

/**
 * Reconciles ordinary local projects against Codex Desktop's official project service.
 * Never touches sidebar ordering, pinning, custom sections, or non-ordinary projects.
 * Each item is isolated so one failure or permission refusal never blocks other projects.
 */
export async function applyDesktopProjectSync(
  api: DesktopProjectServices,
  snapshot: DesktopProjectSyncSnapshot,
  options?: { readonly isStale?: () => boolean },
): Promise<DesktopProjectSyncAck> {
  const isStale = options?.isStale ?? (() => false);
  const renames: DesktopProjectRenameIntent[] = [];
  const removals: DesktopProjectRemoveIntent[] = [];
  const declinedNativeIds: string[] = [];
  if (isStale()) return { renames, removals, declinedNativeIds };

  const desktopHome = await api.executionPaths.readCodexHome("local");
  if (
    isStale() ||
    typeof desktopHome !== "string" ||
    !desktopHome ||
    normalizePathKey(desktopHome) !== normalizePathKey(snapshot.codexHome)
  ) {
    return { renames, removals, declinedNativeIds };
  }

  const readStateValue = async (key: string) => (await api.applicationState.read(key)).value;
  const owner = await readStateValue("electron-renderer-content-owner");
  if (isStale() || typeof owner !== "string" || !owner) {
    return { renames, removals, declinedNativeIds };
  }
  const migration = readScopedMap(
    await readStateValue("app-server-projects-migration-by-host"),
    desktopHome,
    snapshot.codexHome,
  );
  if (isStale() || migration.projectsMigrated !== true) {
    return { renames, removals, declinedNativeIds };
  }

  const readDesktopCatalog = async () => {
    const [local, rawAliases, rawDeletions] = await Promise.all([
      api.projectCatalog.readLocalProjects(),
      readStateValue("app-server-project-id-by-legacy-project-id-by-host"),
      readStateValue("app-server-pending-project-deletions-by-host"),
    ]);
    if (!local) return null;
    return {
      local,
      aliases: readScopedMap(rawAliases, desktopHome, snapshot.codexHome),
      pendingDeletions: readScopedMap(rawDeletions, desktopHome, snapshot.codexHome),
    };
  };

  for (const intent of snapshot.removals) {
    if (isStale()) return { renames, removals, declinedNativeIds };
    try {
      const current = await readDesktopCatalog();
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (!current) break;
      const ids = findLocalIdsForNative(current.local, current.aliases, intent.nativeId);
      if (ids.length === 0) {
        if (!isPendingDeletion(current.pendingDeletions, "", intent.nativeId)) {
          removals.push(intent);
        }
        continue;
      }
      if (ids.length > 1) continue;
      const id = ids[0]!;
      const row = current.local[id];
      if (!row) {
        removals.push(intent);
        continue;
      }
      if (!isOrdinaryLocalProject(row)) {
        removals.push(intent);
        continue;
      }
      if (isPendingDeletion(current.pendingDeletions, id, intent.nativeId)) continue;
      await api.projects.removeLocal(id);
      if (isStale()) return { renames, removals, declinedNativeIds };
      const after = await api.projectCatalog.readLocalProjects();
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (after && !Object.hasOwn(after, id)) removals.push(intent);
    } catch {
      // Isolate individual removal failures so remaining projects still reconcile.
    }
  }

  for (const entry of snapshot.projects) {
    if (isStale()) return { renames, removals, declinedNativeIds };
    try {
      const current = await readDesktopCatalog();
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (!current) break;
      if (findLocalIdsForNative(current.local, current.aliases, entry.nativeId).length > 0) {
        continue;
      }
      if (Object.hasOwn(current.local, entry.localId)) continue;
      if (Object.hasOwn(current.aliases, entry.localId)) continue;
      if (isPendingDeletion(current.pendingDeletions, entry.localId, entry.nativeId)) continue;
      const targetRootKey = normalizePathKey(entry.rootPath);
      const hasDuplicateRoot = Object.values(current.local).some(
        (row) =>
          Array.isArray(row.rootPaths) &&
          row.rootPaths.some(
            (root) => typeof root === "string" && normalizePathKey(root) === targetRootKey,
          ),
      );
      if (hasDuplicateRoot) continue;
      const accepted = await api.projects.upsertLocal(
        { projectId: entry.localId, name: entry.name, sources: [entry.rootPath] },
        "sync",
      );
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (!accepted) declinedNativeIds.push(entry.nativeId);
    } catch {
      // Isolate individual registration failures so remaining projects still reconcile.
    }
  }

  for (const intent of snapshot.renames) {
    if (isStale()) return { renames, removals, declinedNativeIds };
    try {
      const current = await readDesktopCatalog();
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (!current) break;
      const ids = findLocalIdsForNative(current.local, current.aliases, intent.nativeId);
      if (ids.length !== 1) continue;
      const id = ids[0]!;
      const row = current.local[id];
      if (!row) continue;
      if (!isOrdinaryLocalProject(row)) {
        renames.push(intent);
        continue;
      }
      if (isPendingDeletion(current.pendingDeletions, id, intent.nativeId)) continue;
      if (row.name === intent.name) {
        renames.push(intent);
        continue;
      }
      await api.projects.renameLocal({ projectId: id, name: intent.name });
      if (isStale()) return { renames, removals, declinedNativeIds };
      const after = await api.projectCatalog.readLocalProjects();
      if (isStale()) return { renames, removals, declinedNativeIds };
      if (after?.[id]?.name === intent.name) renames.push(intent);
    } catch {
      // Isolate individual rename failures so remaining projects still reconcile.
    }
  }

  return { renames, removals, declinedNativeIds };
}

export function createRendererDesktopProjectSyncMethods(
  sendRequest: (
    method: string,
    params: unknown,
    options?: RendererRequestOptions,
  ) => Promise<unknown>,
  notifications: NotificationTarget | null,
): RendererDesktopProjectSyncMethods {
  return {
    async syncDesktopProjects(
      params: DesktopProjectSyncParams = {},
    ): Promise<DesktopProjectSyncSnapshot> {
      const validated = desktopProjectSyncParamsSchema.parse(params);
      const result = await sendRequest(DESKTOP_PROJECT_SYNC_METHOD, validated, {
        priority: "background",
      });
      return desktopProjectSyncSnapshotSchema.parse(result);
    },
    subscribeDesktopProjectSyncChanged(listener: () => void): () => void {
      if (!notifications?.addNotificationCallback) return () => {};
      return notifications.addNotificationCallback(
        DESKTOP_PROJECT_SYNC_CHANGED_METHOD,
        (notification) => {
          if (
            !isRecord(notification) ||
            notification.method !== DESKTOP_PROJECT_SYNC_CHANGED_METHOD
          ) {
            return;
          }
          listener();
        },
      );
    },
  };
}

const DEFAULT_INITIAL_DELAY_MS = 1000;
const DEFAULT_COALESCE_DELAY_MS = 50;
const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 15_000] as const;
const MAX_ACK_BATCH_SIZE = 512;

function splitDesktopProjectSyncAck(ack: DesktopProjectSyncAck): DesktopProjectSyncAck[] {
  const renames = ack.renames ?? [];
  const removals = ack.removals ?? [];
  const declinedNativeIds = ack.declinedNativeIds ?? [];
  const batchCount = Math.ceil(
    Math.max(renames.length, removals.length, declinedNativeIds.length) / MAX_ACK_BATCH_SIZE,
  );
  const batches: DesktopProjectSyncAck[] = [];
  for (let index = 0; index < batchCount; index += 1) {
    const start = index * MAX_ACK_BATCH_SIZE;
    const end = start + MAX_ACK_BATCH_SIZE;
    batches.push({
      renames: renames.slice(start, end),
      removals: removals.slice(start, end),
      declinedNativeIds: declinedNativeIds.slice(start, end),
    });
  }
  return batches;
}

export function installDesktopProjectSync(
  ownerWindow: Window,
  options?: {
    readonly initialDelayMs?: number;
    readonly coalesceDelayMs?: number;
    readonly retryDelaysMs?: readonly number[];
    readonly loadServices?: () => Promise<DesktopProjectServices | null>;
  },
): {
  connect(client: Partial<RendererDesktopProjectSyncMethods> | null): void;
  dispose(): void;
} {
  const initialDelayMs = options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const coalesceDelayMs = options?.coalesceDelayMs ?? DEFAULT_COALESCE_DELAY_MS;
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const loadServices =
    options?.loadServices ?? (() => loadCodexNativeServices(ownerWindow, isDesktopProjectServices));

  let disposed = false;
  let currentClient: Partial<RendererDesktopProjectSyncMethods> | null = null;
  let unsubscribeChanged: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let inFlight = false;
  let resyncRequested = false;
  let retryIndex = 0;
  let services: DesktopProjectServices | null = null;
  let pendingAckBatches: DesktopProjectSyncAck[] = [];

  const resetConnection = () => {
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
    unsubscribeChanged?.();
    unsubscribeChanged = null;
    currentClient = null;
    inFlight = false;
    resyncRequested = false;
    retryIndex = 0;
    services = null;
    pendingAckBatches = [];
  };

  const schedule = (delayMs: number) => {
    if (disposed || !currentClient?.syncDesktopProjects) return;
    clearTimeout(timer);
    const runGeneration = generation;
    timer = setTimeout(() => {
      timer = undefined;
      void run(runGeneration);
    }, delayMs);
  };

  const requestSync = () => {
    if (disposed || !currentClient?.syncDesktopProjects) return;
    retryIndex = 0;
    if (inFlight) {
      resyncRequested = true;
      return;
    }
    schedule(coalesceDelayMs);
  };

  const run = async (runGeneration: number): Promise<void> => {
    const isStale = () => disposed || runGeneration !== generation;
    if (isStale() || !currentClient?.syncDesktopProjects) return;
    const client = currentClient;
    inFlight = true;
    resyncRequested = false;
    try {
      let snapshot: DesktopProjectSyncSnapshot | undefined;
      while (pendingAckBatches.length > 0) {
        if (isStale()) return;
        snapshot = await client.syncDesktopProjects!({ ack: pendingAckBatches[0]! });
        if (isStale()) return;
        pendingAckBatches.shift();
      }
      snapshot ??= await client.syncDesktopProjects!({});
      if (isStale()) return;
      if (
        snapshot.projects.length === 0 &&
        snapshot.renames.length === 0 &&
        snapshot.removals.length === 0
      ) {
        retryIndex = 0;
        return;
      }
      services ??= await loadServices();
      if (isStale()) return;
      if (!services) {
        const retryDelay = retryDelaysMs[retryIndex];
        if (retryDelay !== undefined) {
          retryIndex += 1;
          schedule(retryDelay);
        }
        return;
      }
      const ack = await applyDesktopProjectSync(services, snapshot, { isStale });
      if (isStale()) return;
      const batches = splitDesktopProjectSyncAck(ack);
      if (batches.length > 0) {
        pendingAckBatches = batches;
        while (pendingAckBatches.length > 0) {
          if (isStale()) return;
          await client.syncDesktopProjects!({ ack: pendingAckBatches[0]! });
          if (isStale()) return;
          pendingAckBatches.shift();
        }
      }
      retryIndex = 0;
    } catch (error) {
      services = null;
      if (isStale() || isUnsupportedMethod(error, DESKTOP_PROJECT_SYNC_METHOD)) {
        return;
      }
      const retryDelay = retryDelaysMs[retryIndex];
      if (retryDelay !== undefined) {
        retryIndex += 1;
        schedule(retryDelay);
      }
    } finally {
      if (runGeneration === generation) {
        inFlight = false;
        if (!disposed && resyncRequested) {
          resyncRequested = false;
          schedule(coalesceDelayMs);
        }
      }
    }
  };

  return {
    connect(client) {
      if (disposed || client === currentClient) return;
      resetConnection();
      if (!client?.syncDesktopProjects) return;
      currentClient = client;
      unsubscribeChanged = client.subscribeDesktopProjectSyncChanged?.(requestSync) ?? null;
      schedule(initialDelayMs);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      resetConnection();
    },
  };
}
