import {
  readRendererAppScope,
  type RendererAppScope,
} from "@codexhost/desktop-control/renderer-bindings";
import type { DesktopThreadUnreadSnapshot } from "@codexhost/shared-contracts";
import { loadCodexNativeServices } from "./codex-native-services.js";

interface NativeThreadReadState {
  read(): unknown;
  identityKey(): string;
  isReady(): boolean;
  subscribe(observer: { type: "snapshot"; listener(): void }): () => void;
}

type NativeSidebarUnread = (get: RendererAppScope["get"], sidebarKey: string) => boolean;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface NativeCatalogQuery {
  get(key: string): unknown;
  keys(): Iterable<unknown>;
  reference(key: string): unknown;
}

type NativeCatalogByKey = Map<unknown, unknown> | NativeCatalogQuery;

function isNativeCatalogByKey(value: unknown): value is NativeCatalogByKey {
  return (
    value instanceof Map ||
    (record(value) &&
      typeof value.get === "function" &&
      typeof value.keys === "function" &&
      typeof value.reference === "function")
  );
}

export function isNativeThreadReadState(value: unknown): value is NativeThreadReadState {
  return (
    record(value) &&
    Object.hasOwn(value, "identityKey") &&
    Object.hasOwn(value, "isReady") &&
    ["read", "identityKey", "isReady", "isUnread", "subscribe"].every(
      (key) => typeof value[key] === "function",
    )
  );
}

/** Desktop 26.1120's sidebar reader combines saved catalog markers with its live Thread
 * selector (including side conversations and internal-Agent exclusion). Export aliases and
 * bundle filenames change; only the reviewed reader contract is accepted.
 */
export function isNativeSidebarUnread(value: unknown): value is NativeSidebarUnread {
  if (typeof value !== "function" || value.length !== 2) return false;
  const source = Function.prototype.toString.call(value);
  return (
    /^function\b/u.test(source) &&
    source.includes(".byKey.get(") &&
    source.includes(".summary.conversationId") &&
    source.includes(".summary.hostId") &&
    source.includes(".summary.hasUnreadTurn") &&
    /\?\.[\w$]+\([^)]*\.summary.hostId\)\?\.has\([^)]*\.summary.conversationId\)/u.test(source) &&
    /\?\?\s*[\w$]+\.summary\.hasUnreadTurn\s*:\s*[\w$]+\([\w$]+,\s*[\w$]+\);?\s*\}$/u.test(source)
  );
}

/** No markers are written, and no state is sent to the shared Host. Each extension's native
 * scope watch owns its dependencies and stops with the extension's resource lifetime.
 */
export function createDesktopThreadUnreadWatcher(
  ownerWindow: Window,
  importModule?: (url: string) => Promise<Record<string, unknown>>,
  resolveSshConnection?: (hostId: string) => object | null,
) {
  function cachedService<T>(match: (value: unknown) => value is T) {
    let loading: Promise<T | null> | undefined;
    return () =>
      (loading ??= loadCodexNativeServices(ownerWindow, match, importModule).then(
        (service) => {
          if (!service) loading = undefined;
          return service;
        },
        () => {
          loading = undefined;
          return null;
        },
      ));
  }
  const loadState = cachedService(isNativeThreadReadState);
  const loadReader = cachedService(isNativeSidebarUnread);

  interface SshUnreadIdentity {
    account: string;
    connection: object | null;
    generation: number;
    catalog: WeakRef<NativeCatalogByKey> | undefined;
    catalogEntries: WeakMap<object, number>;
    buckets: WeakMap<object, number>;
  }
  // Track old data across replacement subscriptions without retaining Desktop's catalogs.
  const sshState = new Map<string, SshUnreadIdentity>();
  const rememberCatalog = (
    state: SshUnreadIdentity,
    hostId: string,
    catalog: NativeCatalogByKey,
  ) => {
    for (const key of catalog.keys()) {
      if (typeof key !== "string") continue;
      const reference = catalog instanceof Map ? catalog.get(key) : catalog.reference(key);
      if (!record(reference) || state.catalogEntries.has(reference)) continue;
      const owner = catalog instanceof Map ? reference.summary : reference;
      if (record(owner) && owner.hostId === hostId)
        state.catalogEntries.set(reference, state.generation);
    }
  };
  const connectionChecks = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const defaultConnection = {};
  const connectionFor = (hostId: string) =>
    resolveSshConnection ? resolveSshConnection(hostId) : defaultConnection;
  function getSshState(hostId: string, account: string, connection: object | null) {
    let state = sshState.get(hostId);
    if (!state) {
      state = {
        account,
        connection,
        generation: 0,
        catalogEntries: new WeakMap(),
        catalog: undefined,
        buckets: new WeakMap(),
      };
      sshState.set(hostId, state);
    } else if (state.account !== account || state.connection !== connection) {
      // Record entries added since this subscription last observed the catalog.
      const previousCatalog = state.catalog?.deref();
      if (previousCatalog) rememberCatalog(state, hostId, previousCatalog);
      state.account = account;
      state.connection = connection;
      state.generation++;
    }
    return state;
  }

  return (
    threadIds: readonly string[],
    receive: (snapshot: DesktopThreadUnreadSnapshot) => void,
    hostId = "local",
  ): (() => void) => {
    const ids = [...new Set(threadIds)];
    let disposed = false;
    let revision = 0;
    let stopScope = () => {};
    let stopState = () => {};
    let stopConnection = () => {};
    let previous: DesktopThreadUnreadSnapshot | undefined;
    const unknown = () => Object.fromEntries(ids.map((id) => [id, null]));
    const publish = (snapshot: DesktopThreadUnreadSnapshot) => {
      if (disposed || (previous && ids.every((id) => snapshot[id] === previous?.[id]))) return;
      previous = snapshot;
      receive(Object.freeze(snapshot));
    };

    publish(unknown());
    if (ids.length) {
      void Promise.all([loadState(), loadReader()]).then(([state, unread]) => {
        if (disposed || !state || !unread) return;
        let connection = hostId === "local" ? null : connectionFor(hostId);
        const refresh = () => {
          const current = ++revision;
          stopScope();
          stopScope = () => {};
          if (disposed) return;
          const identity = state.identityKey();
          const remote = hostId !== "local";
          connection = remote ? connectionFor(hostId) : null;
          const identityState = remote ? getSshState(hostId, identity, connection) : undefined;
          if (remote && !connection) return publish(unknown());
          const generation = identityState?.generation;
          const scope = readRendererAppScope(ownerWindow.document);
          if (!scope) return publish(unknown());
          try {
            const ready = () => {
              const saved = state.read();
              return state.isReady() && record(saved) && (remote || Array.isArray(saved.local));
            };
            if (!ready()) return publish(unknown());
            const closeScope = scope.watch(({ get }) => {
              if (disposed || current !== revision) return;
              try {
                if (
                  !ready() ||
                  identity !== state.identityKey() ||
                  (identityState &&
                    (identityState.generation !== generation ||
                      connectionFor(hostId) !== connection))
                )
                  return publish(unknown());
                const saved = state.read();
                const bucket =
                  record(saved) && Object.hasOwn(saved, hostId) ? saved[hostId] : undefined;
                const bucketEpoch = Array.isArray(bucket)
                  ? identityState?.buckets.get(bucket)
                  : undefined;
                const marked =
                  Array.isArray(bucket) &&
                  bucket.every((id) => typeof id === "string") &&
                  (bucketEpoch === undefined || bucketEpoch === generation)
                    ? new Set<string>(bucket)
                    : null;
                if (marked && identityState && bucketEpoch === undefined)
                  identityState.buckets.set(bucket as string[], identityState.generation);
                let others: Set<string> | undefined;
                const markedElsewhere = (id: string) => {
                  if (!others) {
                    others = new Set();
                    if (record(saved))
                      for (const [host, list] of Object.entries(saved))
                        if (host !== hostId && Array.isArray(list))
                          for (const item of list) if (typeof item === "string") others.add(item);
                  }
                  return others.has(id);
                };
                const snapshot = Object.fromEntries(
                  ids.map((id) => {
                    const key = `local:${id}`;
                    let catalogHost: unknown;
                    let catalogEntry: Record<string, unknown> | undefined;
                    let summaryUnread: unknown;
                    const value = unread((...args) => {
                      const dependency = get(...args);
                      const catalog = record(dependency) ? dependency.byKey : undefined;
                      if (isNativeCatalogByKey(catalog)) {
                        if (identityState && identityState.catalog?.deref() !== catalog) {
                          const previousCatalog = identityState.catalog?.deref();
                          if (previousCatalog)
                            rememberCatalog(identityState, hostId, previousCatalog);
                          rememberCatalog(identityState, hostId, catalog);
                          identityState.catalog = new WeakRef(catalog);
                        }
                        const entry: unknown = catalog.get(key);
                        if (
                          record(entry) &&
                          record(entry.summary) &&
                          entry.summary.conversationId === id
                        ) {
                          catalogHost = entry.summary.hostId;
                          summaryUnread = entry.summary.hasUnreadTurn;
                          if (catalog instanceof Map) {
                            catalogEntry = entry;
                          } else if (identityState && catalogHost === hostId) {
                            // get() wraps the summary anew; reference() identifies the catalog row.
                            const reference = catalog.reference(key);
                            if (
                              record(reference) &&
                              reference.hostId === hostId &&
                              reference.conversationId === id
                            )
                              catalogEntry = reference;
                          }
                        }
                      }
                      return dependency;
                    }, key);
                    // Without exact ownership the native live selector can read another Host.
                    if (identityState) {
                      if (!catalogEntry || catalogHost !== hostId) return [id, null];
                      const entryEpoch = identityState.catalogEntries.get(catalogEntry);
                      if (entryEpoch !== undefined && entryEpoch !== generation) return [id, null];
                      if (entryEpoch === undefined)
                        identityState.catalogEntries.set(catalogEntry, identityState.generation);
                      if (marked) return [id, marked.has(id)];
                      return [id, typeof summaryUnread === "boolean" ? summaryUnread : null];
                    }
                    if (catalogHost !== undefined && catalogHost !== hostId)
                      return [id, marked?.has(id) ?? null];
                    if (catalogHost === undefined && markedElsewhere(id))
                      return [id, marked?.has(id) && value === true ? true : null];
                    return [id, typeof value === "boolean" ? value : null];
                  }),
                );
                publish(snapshot);
              } catch {
                publish(unknown());
              }
            });
            if (disposed || current !== revision) closeScope();
            else stopScope = closeScope;
          } catch {
            publish(unknown());
          }
        };
        if (hostId !== "local" && resolveSshConnection) {
          const check = () => {
            if (!disposed && connectionFor(hostId) !== connection) refresh();
          };
          connectionChecks.add(check);
          timer ??= setInterval(() => {
            for (const checkConnection of [...connectionChecks]) checkConnection();
          }, 1000);
          stopConnection = () => {
            connectionChecks.delete(check);
            if (!connectionChecks.size) {
              clearInterval(timer);
              timer = undefined;
            }
          };
        }
        try {
          stopState = state.subscribe({ type: "snapshot", listener: refresh });
          refresh();
        } catch {
          stopScope();
          stopState();
          stopConnection();
          publish(unknown());
        }
      });
    }
    return () => {
      disposed = true;
      revision++;
      stopScope();
      stopState();
      stopConnection();
    };
  };
}
