import {
  readRendererAppScope,
  type RendererAppScope,
} from "@codexhost/desktop-control/renderer-bindings";
import type { DesktopThreadUnreadSnapshot } from "@codexhost/shared-contracts";
import { loadCodexNativeServices } from "./codex-native-services.js";

interface NativeThreadReadState {
  read(): unknown;
  identityKey(): string;
  isHostBacked?(): boolean;
  executionHostKey?(hostId: string): unknown;
  forHost?(hostId: string): { isReady(): boolean };
  isReady(): boolean;
  subscribe(observer: { type: "snapshot"; listener(): void }): () => void;
}

interface NativeAppServices {
  threadReadState: { getExecutionHostKeys(): Promise<unknown> };
}

function isNativeAppServices(value: unknown): value is NativeAppServices {
  // Desktop exposes RPC stubs that are callable for any property name. Match the
  // service registry's own bindings before asking it for execution host keys.
  return (
    record(value) &&
    Object.hasOwn(value, "executionHosts") &&
    Object.hasOwn(value, "remoteConnections") &&
    typeof Object.getOwnPropertyDescriptor(value, "threadReadState")?.value === "function"
  );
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
  readSshTreeNodes?: (
    hostId: string,
    connection: object,
  ) => Readonly<Record<string, unknown>> | undefined,
  subscribeSshTree?: (hostId: string, changed: () => void) => () => void,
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
  const loadAppServices = cachedService(isNativeAppServices);
  const connectionChecks = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;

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
    let stopTree = () => {};
    let previous: DesktopThreadUnreadSnapshot | undefined;
    const unknown = () => Object.fromEntries(ids.map((id) => [id, null]));
    const publish = (snapshot: DesktopThreadUnreadSnapshot) => {
      if (disposed || (previous && ids.every((id) => snapshot[id] === previous?.[id]))) return;
      previous = snapshot;
      receive(Object.freeze(snapshot));
    };

    publish(unknown());
    if (ids.length) {
      const remote = hostId !== "local";
      const services = [loadState(), loadReader(), remote ? loadAppServices() : null] as const;
      void Promise.all(services).then(([state, unread, app]) => {
        if (disposed || !state || !unread || (remote && !app)) return;
        let connection: object | null = null;
        let observedNodes: Readonly<Record<string, unknown>> | undefined;
        let lastNativeSnapshot: unknown;
        let validated:
          | {
              connection: object;
              account: string;
              key: string;
              confirmed: boolean;
            }
          | undefined;
        const connectionFor = () => (remote ? (resolveSshConnection?.(hostId) ?? null) : null);
        const currentNodes = () =>
          connection ? readSshTreeNodes?.(hostId, connection) : undefined;
        const executionHost = () =>
          typeof state.executionHostKey === "function" ? state.executionHostKey(hostId) : undefined;
        const refresh = (fromNative = false) => {
          const current = ++revision;
          stopScope();
          stopScope = () => {};
          if (disposed) return;
          try {
            const identity = state.identityKey();
            connection = connectionFor();
            observedNodes = currentNodes();
            const nativeSnapshot = state.read();
            // Desktop notifies on retirement before replacing the saved markers.
            // An unchanged snapshot can invalidate a key check, never authenticate one.
            const mayHaveRetired = fromNative && nativeSnapshot === lastNativeSnapshot;
            lastNativeSnapshot = nativeSnapshot;
            if (remote) {
              const key = executionHost();
              if (
                !app ||
                !connection ||
                typeof state.isHostBacked !== "function" ||
                state.isHostBacked() !== true ||
                typeof state.forHost !== "function" ||
                !state.isReady() ||
                typeof key !== "string" ||
                !key
              ) {
                validated = undefined;
                return publish(unknown());
              }
              if (
                mayHaveRetired ||
                validated?.connection !== connection ||
                validated.account !== identity ||
                validated.key !== key
              ) {
                const attempt = { connection, account: identity, key, confirmed: false };
                validated = attempt;
                publish(unknown());
                if (disposed) return;
                void Promise.resolve()
                  .then(() =>
                    !disposed && validated === attempt
                      ? app.threadReadState.getExecutionHostKeys()
                      : undefined,
                  )
                  .then((keys) => {
                    if (disposed || validated !== attempt) return;
                    attempt.confirmed =
                      record(keys) && Object.hasOwn(keys, hostId) && keys[hostId] === key;
                    refresh();
                  })
                  .catch(() => {
                    if (!disposed && validated === attempt) publish(unknown());
                  });
                return;
              }
              if (!validated.confirmed) return publish(unknown());
            } else if (
              !state.isReady() ||
              !record(nativeSnapshot) ||
              !Array.isArray(nativeSnapshot.local)
            ) {
              return publish(unknown());
            }
            const scope = readRendererAppScope(ownerWindow.document);
            if (!scope) return publish(unknown());
            const proof = remote ? validated : undefined;
            const hostRead = proof ? state.forHost?.(hostId) : undefined;
            const closeScope = scope.watch(({ get }) => {
              if (disposed || current !== revision) return;
              try {
                const saved = state.read();
                if (
                  !state.isReady() ||
                  !record(saved) ||
                  identity !== state.identityKey() ||
                  (proof
                    ? validated !== proof ||
                      executionHost() !== proof.key ||
                      connectionFor() !== proof.connection ||
                      !hostRead?.isReady()
                    : !Array.isArray(saved.local))
                )
                  return publish(unknown());
                observedNodes = currentNodes();
                // On the native host-backed path, the scoped handle's readiness covers this
                // bucket. Build a Set to avoid scanning the same list for every Thread.
                const bucket = Object.hasOwn(saved, hostId) ? saved[hostId] : undefined;
                const marked =
                  Array.isArray(bucket) && bucket.every((id) => typeof id === "string")
                    ? new Set<string>(bucket)
                    : null;
                let others: Set<string> | undefined;
                const markedElsewhere = (id: string) => {
                  if (!others) {
                    others = new Set();
                    for (const [host, list] of Object.entries(saved))
                      if (host !== "local" && Array.isArray(list))
                        for (const item of list) if (typeof item === "string") others.add(item);
                  }
                  return others.has(id);
                };
                const snapshot = Object.fromEntries(
                  ids.map((id) => {
                    const key = `local:${id}`;
                    let catalogHost: unknown;
                    const value = unread((...args) => {
                      const dependency = get(...args);
                      const catalog = record(dependency) ? dependency.byKey : undefined;
                      if (isNativeCatalogByKey(catalog)) {
                        const entry: unknown = catalog.get(key);
                        if (
                          record(entry) &&
                          record(entry.summary) &&
                          entry.summary.conversationId === id
                        )
                          catalogHost = entry.summary.hostId;
                      }
                      return dependency;
                    }, key);
                    if (proof) {
                      if (
                        catalogHost !== hostId ||
                        !observedNodes ||
                        !Object.hasOwn(observedNodes, id)
                      )
                        return [id, null];
                      return [id, marked?.has(id) ?? null];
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
        const check = () => {
          if (!disposed && (connectionFor() !== connection || currentNodes() !== observedNodes))
            refresh();
        };
        if (remote && resolveSshConnection) {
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
          if (remote && subscribeSshTree) stopTree = subscribeSshTree(hostId, check);
          if (disposed) return stopTree();
          stopState = state.subscribe({ type: "snapshot", listener: () => refresh(true) });
          if (disposed) stopState();
          else refresh();
        } catch {
          stopScope();
          stopState();
          stopConnection();
          stopTree();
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
      stopTree();
    };
  };
}
