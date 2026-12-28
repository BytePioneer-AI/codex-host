/**
 * Per-activation `WebExtensionApi` factory and owned resource tracker.
 *
 * Tracks every mount container, DOM marker attribute, storage subscriber, custom contribution,
 * and registered disposer so deactivation leaves no leaked host-managed DOM or listeners behind.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import {
  WEB_EXTENSION_REGIONS,
  buildThreadGroupsSnapshot,
  hostExtensionAssetUrl,
  type GitRemoteCapabilities,
  type HostExtensionRuntimeEntry,
  type JsonObject,
  type JsonValue,
  type ThreadGroupsSnapshot,
  type ThreadTreeSnapshot,
  type WebExtensionActiveSession,
  type WebExtensionApi,
  type WebExtensionDispose,
  type WebExtensionMount,
  type WebExtensionRegion,
} from "@codexhost/shared-contracts";
import { ExtensionContributionRegistry } from "./contributions.ts";
import { ExtensionConversationMessageRegistry } from "./conversation-messages.ts";
import { createWebExtensionGitApi } from "./git-readonly.ts";
import { ExtensionRightSidebarRegistry } from "./right-sidebar.tsx";
import type { WebNativeExtensionRpcClient } from "./rpc.ts";
import { createTabIconContribution } from "./tab-icon.ts";

interface ObservableStoreLike<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

interface SessionSummaryLike {
  readonly id: string;
  readonly displayTitle: string;
  readonly cwd?: string;
  readonly parentId?: string;
  readonly running: boolean;
  readonly blank: boolean;
  readonly retainedBy: Readonly<{ readonly mainView?: number }>;
  readonly projectionValues?: Readonly<{
    readonly remoteHost?: unknown;
    readonly harnessIdentity?: Readonly<{ readonly id: string; readonly name: string }> | null;
  }>;
}

interface SessionListStateLike {
  readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>>;
  readonly projectionsBySession?: Readonly<
    Record<
      string,
      | {
          readonly values?: Readonly<{
            readonly remoteHost?: unknown;
            readonly harnessIdentity?: Readonly<{
              readonly id: string;
              readonly name: string;
            }> | null;
          }>;
        }
      | undefined
    >
  >;
}

interface SessionsServiceLike {
  readonly list: ObservableStoreLike<SessionListStateLike>;
  subagentAddress?(id: string): { readonly parentSessionId?: string } | undefined;
  loadSummary?(id: string): Promise<unknown>;
}

interface UiWorkspaceServiceLike {
  openSession(sessionId: string): void;
}

interface ModelDirectoriesServiceLike {
  readonly harnessCatalog?: {
    getSnapshot(): {
      readonly value?: {
        readonly groups?: readonly { readonly id: string; readonly name: string }[];
      };
    };
  };
}

interface WorkspaceItemLike {
  readonly workspaceId: string;
  readonly path: string;
  readonly sessionIds: readonly string[];
  readonly remote?: unknown;
}

interface WorkspacesServiceLike {
  readonly list: ObservableStoreLike<{ readonly items: readonly WorkspaceItemLike[] }>;
}

interface LayoutServiceLike {
  readonly panelInfo: ObservableStoreLike<{ readonly activePanelId: string | null }>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function getSessionsService(ctx: ClientContext): SessionsServiceLike | undefined {
  const candidate = ctx.get("sessions" as never) as Partial<SessionsServiceLike> | undefined;
  return candidate?.list &&
    typeof candidate.list.getSnapshot === "function" &&
    typeof candidate.list.subscribe === "function"
    ? (candidate as SessionsServiceLike)
    : undefined;
}

function getWorkspacesService(ctx: ClientContext): WorkspacesServiceLike | undefined {
  const candidate = ctx.get("workspaces" as never) as Partial<WorkspacesServiceLike> | undefined;
  return candidate?.list &&
    typeof candidate.list.getSnapshot === "function" &&
    typeof candidate.list.subscribe === "function"
    ? (candidate as WorkspacesServiceLike)
    : undefined;
}

function getLayoutService(ctx: ClientContext): LayoutServiceLike | undefined {
  const candidate = ctx.get("layout" as never) as Partial<LayoutServiceLike> | undefined;
  return candidate?.panelInfo &&
    typeof candidate.panelInfo.getSnapshot === "function" &&
    typeof candidate.panelInfo.subscribe === "function"
    ? (candidate as LayoutServiceLike)
    : undefined;
}

function getUiWorkspaceService(ctx: ClientContext): UiWorkspaceServiceLike | undefined {
  const candidate = ctx.get("uiWorkspace" as never) as Partial<UiWorkspaceServiceLike> | undefined;
  return typeof candidate?.openSession === "function"
    ? (candidate as UiWorkspaceServiceLike)
    : undefined;
}

function getModelDirectoriesService(ctx: ClientContext): ModelDirectoriesServiceLike | undefined {
  const candidate = ctx.get("modelDirectories" as never) as
    Partial<ModelDirectoriesServiceLike> | undefined;
  return typeof candidate?.harnessCatalog?.getSnapshot === "function"
    ? (candidate as ModelDirectoriesServiceLike)
    : undefined;
}

function readSessionSnapshotById(
  ctx: ClientContext,
  sessionId: string,
): WebExtensionActiveSession | null {
  const sessions = getSessionsService(ctx);
  if (sessions === undefined) return null;
  const list = sessions.list.getSnapshot();
  const target = list.byId[sessionId];
  if (target === undefined) return null;

  const workspaceItems = getWorkspacesService(ctx)?.list.getSnapshot().items ?? [];
  let workspace: WorkspaceItemLike | undefined;
  let inheritedCwd: string | null = null;
  let isRemote = false;
  const seen = new Set<string>();
  let cursor: string | undefined = target.id;

  while (cursor !== undefined && !seen.has(cursor)) {
    const currentId = cursor;
    seen.add(currentId);
    if (inheritedCwd === null) {
      inheritedCwd = nonEmptyString(list.byId[currentId]?.cwd);
    }
    const matchingWorkspace = workspaceItems.find((item) => item.sessionIds.includes(currentId));
    if (workspace === undefined && matchingWorkspace !== undefined) {
      workspace = matchingWorkspace;
    }
    if (
      currentId.startsWith("web-remote:") ||
      currentId.startsWith("remote-control:") ||
      list.byId[currentId]?.projectionValues?.remoteHost != null ||
      list.projectionsBySession?.[currentId]?.values?.remoteHost != null ||
      matchingWorkspace?.remote !== undefined
    ) {
      isRemote = true;
    }
    cursor =
      sessions.subagentAddress?.(currentId)?.parentSessionId ?? list.byId[currentId]?.parentId;
  }

  return {
    id: target.id,
    title: target.displayTitle,
    cwd: inheritedCwd ?? nonEmptyString(workspace?.path),
    workspaceId: workspace?.workspaceId ?? null,
    isBlank: Boolean(target.blank),
    isRemote,
    running: Boolean(target.running),
  };
}

function readActiveSessionSnapshot(ctx: ClientContext): WebExtensionActiveSession | null {
  const layout = getLayoutService(ctx);
  if (layout !== undefined && layout.panelInfo.getSnapshot().activePanelId !== null) {
    return null;
  }
  const sessions = getSessionsService(ctx);
  if (sessions === undefined) return null;
  const list = sessions.list.getSnapshot();
  const active = Object.values(list.byId).find(
    (item): item is SessionSummaryLike => item !== undefined && (item.retainedBy.mainView ?? 0) > 0,
  );
  if (active === undefined) return null;
  return readSessionSnapshotById(ctx, active.id);
}

function cloneActiveSession(
  session: WebExtensionActiveSession | null,
): WebExtensionActiveSession | null {
  return session === null ? null : { ...session };
}

function activeSessionEquals(
  left: WebExtensionActiveSession | null,
  right: WebExtensionActiveSession | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.cwd === right.cwd &&
    left.workspaceId === right.workspaceId &&
    left.isBlank === right.isBlank &&
    left.isRemote === right.isRemote &&
    left.running === right.running
  );
}

// IDs and marker names both permit "-", so guard per-element attribute ownership across extensions.
const markerOwners = new WeakMap<Element, Map<string, string>>();
const VALID_REGIONS: ReadonlySet<string> = new Set(WEB_EXTENSION_REGIONS);
const VALID_MARKER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export function cloneJsonObject(values: JsonObject): JsonObject {
  try {
    return structuredClone(values);
  } catch {
    return JSON.parse(JSON.stringify(values)) as JsonObject;
  }
}

function cloneSnapshot<T>(snapshot: T): T {
  try {
    return structuredClone(snapshot);
  } catch {
    return JSON.parse(JSON.stringify(snapshot)) as T;
  }
}

function resolveDocumentRelativeUrl(
  rawPath: string,
  doc?: Pick<Document, "baseURI"> | null,
): string {
  const baseUri = doc?.baseURI;
  if (typeof baseUri === "string" && baseUri.length > 0) {
    try {
      return new URL(rawPath.replace(/^\/+/u, ""), baseUri).href;
    } catch {
      // Fall back to the root-relative path if baseURI is invalid or non-hierarchical.
    }
  }
  return rawPath;
}

/**
 * Resolve a Host extension asset URL relative to the document's `<base href="./">` so sub-path
 * deployments and Relay proxies keep their base prefix; falls back to the raw asset path.
 */
export function resolveHostExtensionAssetUrl(
  input: Parameters<typeof hostExtensionAssetUrl>[0],
  doc?: Pick<Document, "baseURI"> | null,
): string {
  return resolveDocumentRelativeUrl(hostExtensionAssetUrl(input), doc);
}

function isHtmlElement(value: unknown): value is HTMLElement {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    (value as Node).nodeType === 1 &&
    "append" in value &&
    "prepend" in value
  );
}

function isElement(value: unknown): value is Element {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    (value as Node).nodeType === 1 &&
    "setAttribute" in value &&
    "removeAttribute" in value
  );
}

function isRevisionConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /revision|conflict|stale/iu.test(message);
}

export interface ManagedWebExtensionResources {
  readonly api: WebExtensionApi;
  readonly signal: AbortSignal;
  readonly hasStorageListeners: () => boolean;
  updateSettingsRevision(revision: number): void;
  notifyStorageChange(values: JsonObject): void;
  reclaim(activateDispose?: WebExtensionDispose): void;
}

export interface CreateWebExtensionApiOptions {
  readonly ctx: ClientContext;
  readonly document: Document;
  readonly entry: HostExtensionRuntimeEntry;
  readonly rpc: WebNativeExtensionRpcClient;
  readonly watchThreadTree?:
    ((listener: (tree: ThreadTreeSnapshot) => void) => () => void) | undefined;
  readonly watchThreadGroups?:
    ((listener: (groups: ThreadGroupsSnapshot) => void) => () => void) | undefined;
  readonly gitCapabilities?: GitRemoteCapabilities | undefined;
  readonly onSettingsRevisionObserved: (revision: number) => void;
}

/** Build one isolated `WebExtensionApi` instance bound to a single `(id, activationId, digest)`. */
export function createWebExtensionApi(
  options: CreateWebExtensionApiOptions,
): ManagedWebExtensionResources {
  const {
    ctx,
    document: doc,
    entry,
    rpc,
    watchThreadTree,
    watchThreadGroups,
    gitCapabilities,
    onSettingsRevisionObserved,
  } = options;
  const { id, activationId, digest } = entry;
  const hasBackend = Boolean(entry.manifest.backend);
  const controller = new AbortController();
  const contributions = new ExtensionContributionRegistry(ctx, id, controller.signal);
  const conversationMessages = new ExtensionConversationMessageRegistry({
    document: doc,
    extensionId: id,
    extensionSignal: controller.signal,
    readActiveSessionId: () => readActiveSessionSnapshot(ctx)?.id ?? null,
    readSessionCwd: (sessionId) => readSessionSnapshotById(ctx, sessionId)?.cwd ?? null,
  });
  const rightSidebar = new ExtensionRightSidebarRegistry({
    ctx,
    document: doc,
    extensionId: id,
    activationId,
    digest,
    extensionSignal: controller.signal,
    readSessionById: (sessionId) => cloneActiveSession(readSessionSnapshotById(ctx, sessionId)),
    subscribeSessionById: (sessionId, listener) => {
      let lastSnapshot = readSessionSnapshotById(ctx, sessionId);
      let active = true;
      const sync = (): void => {
        if (!active || stopping || controller.signal.aborted) return;
        const next = readSessionSnapshotById(ctx, sessionId);
        if (activeSessionEquals(lastSnapshot, next)) return;
        lastSnapshot = next;
        try {
          void Promise.resolve(listener(cloneActiveSession(next))).catch((error: unknown) => {
            console.error(
              `[web-native-extensions] rightSidebar session.onChange failed (${id})`,
              error,
            );
          });
        } catch (error) {
          console.error(
            `[web-native-extensions] rightSidebar session.onChange failed (${id})`,
            error,
          );
        }
      };
      const unsubscribers: Array<() => void> = [];
      const sessions = getSessionsService(ctx);
      if (sessions !== undefined) unsubscribers.push(sessions.list.subscribe(sync));
      const workspaces = getWorkspacesService(ctx);
      if (workspaces !== undefined) unsubscribers.push(workspaces.list.subscribe(sync));
      return () => {
        active = false;
        for (const unsubscribe of unsubscribers.splice(0)) {
          try {
            unsubscribe();
          } catch (error) {
            console.error(
              `[web-native-extensions] rightSidebar session unsubscribe failed (${id})`,
              error,
            );
          }
        }
      };
    },
  });

  const mounts = new Set<HTMLElement>();
  const marked = new WeakMap<
    Element,
    { readonly attrs: Map<string, string | null>; readonly ref?: WeakRef<Element> }
  >();
  const markedRefs = new Set<WeakRef<Element>>();
  const fallbackMarked = new Set<Element>();
  const markedRegistry =
    typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry<WeakRef<Element>>((ref) => {
          markedRefs.delete(ref);
        })
      : undefined;
  let markInsertionsSinceSweep = 0;
  const storageListeners = new Set<(values: JsonObject) => void>();
  const sessionListeners = new Set<(session: WebExtensionActiveSession | null) => void>();
  const trackedDisposers = new Set<WebExtensionDispose>();
  const tabIcon = createTabIconContribution(doc);
  trackedDisposers.add(() => tabIcon.dispose());
  let currentSettingsRevision = entry.settingsRevision;
  let stopping = false;
  let lastSessionSnapshot: WebExtensionActiveSession | null = null;
  let detachSessionStores: (() => void) | undefined;

  const guard = (): void => {
    if (stopping) throw new Error(`Web extension "${id}" is unloading`);
    controller.signal.throwIfAborted();
  };

  const markerAttribute = (name: string): string => {
    if (typeof name !== "string" || !VALID_MARKER_NAME.test(name)) {
      throw new Error(
        `Web extension "${id}" marker name must use lowercase letters, digits, or hyphens`,
      );
    }
    return `data-cx-ext-${id}-${name}`;
  };

  const removeMark = (target: Element, attr: string): void => {
    const record = marked.get(target);
    if (!record?.attrs.has(attr)) return;
    const previous = record.attrs.get(attr) ?? null;
    if (previous === null) target.removeAttribute(attr);
    else target.setAttribute(attr, previous);
    record.attrs.delete(attr);
    if (record.attrs.size === 0) {
      marked.delete(target);
      if (record.ref !== undefined) {
        markedRefs.delete(record.ref);
        markedRegistry?.unregister(record.ref);
      } else {
        fallbackMarked.delete(target);
      }
    }
    const owners = markerOwners.get(target);
    if (owners?.get(attr) === id) {
      owners.delete(attr);
      if (owners.size === 0) markerOwners.delete(target);
    }
  };

  const sweepCollectedMarkedRefs = (): void => {
    for (const ref of markedRefs) {
      if (ref.deref() === undefined) {
        markedRefs.delete(ref);
      }
    }
  };

  const resolveMountParent = (
    target: HTMLElement | WebExtensionRegion,
  ): HTMLElement | undefined => {
    if (typeof target === "string") {
      if (!VALID_REGIONS.has(target)) return undefined;
      if (target === "composer-dock") {
        const conversation = doc.querySelector<HTMLElement>('[data-cx-region="conversation"]');
        if (conversation !== null) {
          return (
            conversation.querySelector<HTMLElement>('[data-cx-region="composer-dock"]') ?? undefined
          );
        }
        // When the full app shell is mounted without a main conversation (e.g. Plugins or other
        // global main panels), avoid mounting into an embedded sidebar composer dock.
        if (doc.querySelector('[data-cx-region="app"]') !== null) return undefined;
      }
      return doc.querySelector<HTMLElement>(`[data-cx-region="${target}"]`) ?? undefined;
    }
    return isHtmlElement(target) ? target : undefined;
  };

  const detachSessionWatchers = (): void => {
    const detach = detachSessionStores;
    detachSessionStores = undefined;
    detach?.();
  };

  const deliverSessionChange = (next: WebExtensionActiveSession | null): void => {
    if (stopping || controller.signal.aborted) return;
    for (const listener of [...sessionListeners]) {
      if (stopping || controller.signal.aborted) break;
      try {
        void Promise.resolve(listener(cloneActiveSession(next))).catch((error: unknown) => {
          console.error(`[web-native-extensions] session.onChange failed (${id})`, error);
        });
      } catch (error) {
        console.error(`[web-native-extensions] session.onChange failed (${id})`, error);
      }
    }
  };

  const syncActiveSession = (): void => {
    if (stopping || controller.signal.aborted || sessionListeners.size === 0) return;
    const next = readActiveSessionSnapshot(ctx);
    if (activeSessionEquals(lastSessionSnapshot, next)) return;
    lastSessionSnapshot = next;
    deliverSessionChange(next);
  };

  const ensureSessionWatchers = (): void => {
    if (detachSessionStores !== undefined) return;
    lastSessionSnapshot = readActiveSessionSnapshot(ctx);
    const unsubscribers: Array<() => void> = [];
    const sessions = getSessionsService(ctx);
    if (sessions !== undefined) {
      unsubscribers.push(sessions.list.subscribe(syncActiveSession));
    }
    const workspaces = getWorkspacesService(ctx);
    if (workspaces !== undefined) {
      unsubscribers.push(workspaces.list.subscribe(syncActiveSession));
    }
    const layout = getLayoutService(ctx);
    if (layout !== undefined) {
      unsubscribers.push(layout.panelInfo.subscribe(syncActiveSession));
    }
    detachSessionStores = () => {
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch (error) {
          console.error(`[web-native-extensions] session unsubscribe failed (${id})`, error);
        }
      }
    };
  };

  const deliverStorageChange = (values: JsonObject): void => {
    if (stopping || controller.signal.aborted) return;
    for (const listener of [...storageListeners]) {
      if (stopping || controller.signal.aborted) break;
      try {
        void Promise.resolve(listener(cloneJsonObject(values))).catch((error: unknown) => {
          console.error(`[web-native-extensions] storage.onChange failed (${id})`, error);
        });
      } catch (error) {
        console.error(`[web-native-extensions] storage.onChange failed (${id})`, error);
      }
    }
  };

  const runDisposer = (disposer: WebExtensionDispose, label: string): void => {
    try {
      void Promise.resolve(disposer()).catch((error: unknown) => {
        console.error(`[web-native-extensions] ${label} failed (${id})`, error);
      });
    } catch (error) {
      console.error(`[web-native-extensions] ${label} failed (${id})`, error);
    }
  };

  const api: WebExtensionApi = {
    id,
    apiVersion: 1,
    signal: controller.signal,
    tabIcon: {
      set: (value) => {
        guard();
        tabIcon.set(value);
      },
    },
    dom: {
      mount(
        target: HTMLElement | WebExtensionRegion,
        position: "append" | "prepend" = "append",
      ): WebExtensionMount | undefined {
        guard();
        const parent = resolveMountParent(target);
        if (parent === undefined) return undefined;
        const container = doc.createElement("div");
        container.setAttribute("data-cx-web-ext-mount", id);
        if (position === "prepend") parent.prepend(container);
        else parent.append(container);
        mounts.add(container);
        let disposed = false;
        return {
          container,
          dispose: () => {
            if (disposed) return;
            disposed = true;
            mounts.delete(container);
            container.remove();
          },
        };
      },
      mark(target: Element, name: string): void {
        guard();
        if (!isElement(target)) {
          throw new Error(`Web extension "${id}" dom.mark requires a DOM Element`);
        }
        const attr = markerAttribute(name);
        const owners = markerOwners.get(target) ?? new Map<string, string>();
        const owner = owners.get(attr);
        if (owner !== undefined && owner !== id) {
          throw new Error(`Web extension marker "${attr}" is already owned by "${owner}"`);
        }
        let record = marked.get(target);
        if (record === undefined) {
          const ref = typeof WeakRef === "function" ? new WeakRef(target) : undefined;
          record = {
            attrs: new Map<string, string | null>(),
            ...(ref === undefined ? {} : { ref }),
          };
          marked.set(target, record);
          if (ref !== undefined) {
            markedRefs.add(ref);
            markedRegistry?.register(target, ref, ref);
            markInsertionsSinceSweep += 1;
            if (markInsertionsSinceSweep >= 64) {
              markInsertionsSinceSweep = 0;
              sweepCollectedMarkedRefs();
            }
          } else {
            fallbackMarked.add(target);
          }
        }
        if (!record.attrs.has(attr)) {
          record.attrs.set(attr, target.getAttribute(attr));
        }
        target.setAttribute(attr, "");
        owners.set(attr, id);
        markerOwners.set(target, owners);
      },
      unmark(target: Element, name: string): void {
        controller.signal.throwIfAborted();
        if (!isElement(target)) return;
        removeMark(target, markerAttribute(name));
      },
    },
    track(dispose: WebExtensionDispose): void {
      guard();
      if (typeof dispose !== "function") {
        throw new Error(`Web extension "${id}" track() requires a function`);
      }
      trackedDisposers.add(dispose);
    },
    assets: {
      url(path: string): string {
        guard();
        return resolveHostExtensionAssetUrl({ id, activationId, digest, path }, doc);
      },
    },
    storage: {
      async get(): Promise<JsonObject> {
        guard();
        const result = await rpc.settingsGet(id, activationId, controller.signal);
        guard();
        currentSettingsRevision = result.settingsRevision;
        onSettingsRevisionObserved(result.settingsRevision);
        return cloneJsonObject(result.values);
      },
      async set(values: JsonObject): Promise<JsonObject> {
        guard();
        let result;
        try {
          result = await rpc.settingsSet(
            id,
            activationId,
            currentSettingsRevision,
            values,
            controller.signal,
          );
        } catch (error) {
          if (!isRevisionConflictError(error)) throw error;
          guard();
          const latest = await rpc.settingsGet(id, activationId, controller.signal);
          guard();
          currentSettingsRevision = latest.settingsRevision;
          result = await rpc.settingsSet(
            id,
            activationId,
            currentSettingsRevision,
            values,
            controller.signal,
          );
        }
        guard();
        currentSettingsRevision = result.settingsRevision;
        onSettingsRevisionObserved(result.settingsRevision);
        deliverStorageChange(result.values);
        return cloneJsonObject(result.values);
      },
      onChange(listener: (values: JsonObject) => void): () => void {
        guard();
        if (typeof listener !== "function") {
          throw new Error(`Web extension "${id}" storage.onChange requires a function`);
        }
        storageListeners.add(listener);
        return () => {
          storageListeners.delete(listener);
        };
      },
    },
    backend: {
      async invoke(method: string, params?: JsonValue): Promise<JsonValue> {
        guard();
        if (!hasBackend) {
          throw new Error(`Extension "${id}" does not declare a backend`);
        }
        const result = await rpc.backendInvoke(id, activationId, method, params, controller.signal);
        guard();
        return result;
      },
    },
    session: {
      getActive(): WebExtensionActiveSession | null {
        guard();
        return cloneActiveSession(readActiveSessionSnapshot(ctx));
      },
      onChange(listener: (session: WebExtensionActiveSession | null) => void): () => void {
        guard();
        if (typeof listener !== "function") {
          throw new Error(`Web extension "${id}" session.onChange requires a function`);
        }
        ensureSessionWatchers();
        sessionListeners.add(listener);
        return () => {
          sessionListeners.delete(listener);
          if (sessionListeners.size === 0) {
            detachSessionWatchers();
          }
        };
      },
    },
    threads: {
      watchTree(listener: (tree: ThreadTreeSnapshot) => void): () => void {
        guard();
        if (typeof listener !== "function") {
          throw new Error(`Web extension "${id}" threads.watchTree requires a function`);
        }
        let active = true;
        const deliver = (tree: ThreadTreeSnapshot): void => {
          if (!active || stopping || controller.signal.aborted) return;
          try {
            void Promise.resolve(listener(cloneSnapshot(tree))).catch((error: unknown) => {
              console.error(
                `[web-native-extensions] threads.watchTree listener failed (${id})`,
                error,
              );
            });
          } catch (error) {
            console.error(
              `[web-native-extensions] threads.watchTree listener failed (${id})`,
              error,
            );
          }
        };
        let unsubscribe: (() => void) | undefined;
        if (watchThreadTree !== undefined) {
          unsubscribe = watchThreadTree(deliver);
        } else if (rpc.threadTree !== undefined) {
          void rpc.threadTree(controller.signal).then(deliver, () => undefined);
        }
        const dispose = (): void => {
          if (!active) return;
          active = false;
          trackedDisposers.delete(dispose);
          unsubscribe?.();
          unsubscribe = undefined;
        };
        trackedDisposers.add(dispose);
        return dispose;
      },
      watchGroups(listener: (groups: ThreadGroupsSnapshot) => void): () => void {
        guard();
        if (typeof listener !== "function") {
          throw new Error(`Web extension "${id}" threads.watchGroups requires a function`);
        }
        let active = true;
        const deliver = (groups: ThreadGroupsSnapshot): void => {
          if (!active || stopping || controller.signal.aborted) return;
          try {
            void Promise.resolve(listener(cloneSnapshot(groups))).catch((error: unknown) => {
              console.error(
                `[web-native-extensions] threads.watchGroups listener failed (${id})`,
                error,
              );
            });
          } catch (error) {
            console.error(
              `[web-native-extensions] threads.watchGroups listener failed (${id})`,
              error,
            );
          }
        };
        let unsubscribe: (() => void) | undefined;
        if (watchThreadGroups !== undefined) {
          unsubscribe = watchThreadGroups(deliver);
        } else if (rpc.groupsList !== undefined) {
          void rpc.groupsList(controller.signal).then(
            (result) => deliver(buildThreadGroupsSnapshot(result.rooms, result.threads)),
            () => undefined,
          );
        }
        const dispose = (): void => {
          if (!active) return;
          active = false;
          trackedDisposers.delete(dispose);
          unsubscribe?.();
          unsubscribe = undefined;
        };
        trackedDisposers.add(dispose);
        return dispose;
      },
    },
    navigate: {
      async openThread(threadId: string): Promise<void> {
        guard();
        const target = typeof threadId === "string" ? threadId.trim() : "";
        if (!target || target.length > 256) {
          throw new Error(`Web extension "${id}" navigate.openThread requires a valid Thread ID`);
        }
        const uiWorkspace = getUiWorkspaceService(ctx);
        if (uiWorkspace === undefined) {
          throw new Error(`Web extension "${id}" navigation is unavailable`);
        }
        const sessions = getSessionsService(ctx);
        if (
          sessions !== undefined &&
          sessions.list.getSnapshot().byId[target] === undefined &&
          typeof sessions.loadSummary === "function"
        ) {
          await sessions.loadSummary(target).catch(() => undefined);
          guard();
        }
        if (
          typeof requestAnimationFrame === "function" &&
          (typeof document === "undefined" || document.visibilityState !== "hidden")
        ) {
          await new Promise<void>((resolveFrame) => {
            requestAnimationFrame(() => resolveFrame());
          });
          guard();
        }
        uiWorkspace.openSession(target);
      },
    },
    harnesses: {
      describe(harnessId: string): { name: string; icon?: string } | undefined {
        guard();
        const normalized = typeof harnessId === "string" ? harnessId.trim() : "";
        if (!normalized || normalized.length > 128) return undefined;
        const iconFor = (targetId: string): string =>
          resolveDocumentRelativeUrl(`/harness-icons/${encodeURIComponent(targetId)}`, doc);
        if (normalized === "codex") {
          return { name: "Codex", icon: iconFor("codex") };
        }
        const groups = getModelDirectoriesService(ctx)?.harnessCatalog?.getSnapshot().value?.groups;
        const matchedGroup = groups?.find((group) => group.id === normalized);
        if (matchedGroup !== undefined) {
          return { name: matchedGroup.name, icon: iconFor(matchedGroup.id) };
        }
        const list = getSessionsService(ctx)?.list.getSnapshot();
        if (list !== undefined) {
          for (const row of Object.values(list.byId)) {
            const identity = row?.projectionValues?.harnessIdentity;
            if (identity?.id === normalized) {
              return { name: identity.name, icon: iconFor(identity.id) };
            }
          }
          if (list.projectionsBySession !== undefined) {
            for (const entry of Object.values(list.projectionsBySession)) {
              const identity = entry?.values?.harnessIdentity;
              if (identity?.id === normalized) {
                return { name: identity.name, icon: iconFor(identity.id) };
              }
            }
          }
        }
        return undefined;
      },
    },
    settings: {
      registerPage(page) {
        guard();
        return contributions.registerSettingsPage(page);
      },
    },
    panels: {
      openMain(panelId) {
        return contributions.openMain(panelId);
      },
      register(panel) {
        guard();
        return contributions.registerPanel(panel);
      },
    },
    rightSidebar: {
      registerTab(tab) {
        guard();
        return rightSidebar.registerTab(tab);
      },
      openTab(tabId, options) {
        guard();
        return rightSidebar.openTab(tabId, options);
      },
      toggleTab(tabId, options) {
        guard();
        return rightSidebar.toggleTab(tabId, options);
      },
    },
    conversation: {
      observeMessages(callback, observeOptions) {
        guard();
        return conversationMessages.observeMessages(callback, observeOptions);
      },
    },
    git: createWebExtensionGitApi({
      extensionId: id,
      signal: controller.signal,
      guard,
      capabilities: gitCapabilities,
      transport:
        rpc.gitReadonly !== undefined
          ? (method, params, reqSignal) => {
              const fn = rpc.gitReadonly;
              if (fn === undefined) {
                return Promise.reject(new Error("Read-only Git API transport is unavailable."));
              }
              return fn(method, params, reqSignal);
            }
          : undefined,
    }),
  };

  const reclaim = (activateDispose?: WebExtensionDispose): void => {
    stopping = true;
    // Always abort first so listeners, async work, and contribution signals stop immediately.
    if (!controller.signal.aborted) controller.abort();
    contributions.abortAll();
    rightSidebar.abortAll();
    conversationMessages.abortAll();

    // Drop subscriptions before invoking user cleanup.
    storageListeners.clear();
    sessionListeners.clear();
    detachSessionWatchers();

    // Unregister custom settings pages, panels, and right-sidebar tabs.
    contributions.disposeAll();
    rightSidebar.disposeAll();
    conversationMessages.disposeAll();

    // Run activate() disposer and tracked disposers (LIFO) with full isolation.
    if (typeof activateDispose === "function") {
      runDisposer(activateDispose, "activate disposer");
    }
    const disposers = [...trackedDisposers].reverse();
    trackedDisposers.clear();
    for (const disposer of disposers) {
      runDisposer(disposer, "tracked disposer");
    }

    // Remove all host-owned mount containers.
    for (const container of mounts) {
      container.remove();
    }
    mounts.clear();

    // Restore all marked attributes on surviving elements without pinning detached DOM trees.
    for (const ref of [...markedRefs]) {
      markedRefs.delete(ref);
      markedRegistry?.unregister(ref);
      const target = ref.deref();
      if (target === undefined) continue;
      const record = marked.get(target);
      if (record === undefined) continue;
      for (const attr of [...record.attrs.keys()]) {
        removeMark(target, attr);
      }
    }
    for (const target of [...fallbackMarked]) {
      fallbackMarked.delete(target);
      const record = marked.get(target);
      if (record === undefined) continue;
      for (const attr of [...record.attrs.keys()]) {
        removeMark(target, attr);
      }
    }
    markedRefs.clear();
    fallbackMarked.clear();
  };

  return {
    api,
    signal: controller.signal,
    hasStorageListeners: () => storageListeners.size > 0,
    updateSettingsRevision(revision: number) {
      currentSettingsRevision = revision;
    },
    notifyStorageChange: deliverStorageChange,
    reclaim,
  };
}
