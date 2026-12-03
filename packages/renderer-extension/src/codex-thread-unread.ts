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
        if (disposed || !state || (!unread && hostId === "local")) return;
        let lastIdentity = state.identityKey();
        let entries = new Map<string, unknown>();
        let retiredEntries = new Map<string, unknown>();
        const refresh = () => {
          const current = ++revision;
          stopScope();
          stopScope = () => {};
          if (disposed) return;
          // Desktop persists unread UUIDs per execution Host. Its live sidebar selector,
          // in contrast, is keyed by "local:<uuid>" even for SSH rows.
          if (!unread) return publish(unknown());
          const scope = readRendererAppScope(ownerWindow.document);
          if (!scope) return publish(unknown());
          try {
            const ready = () => {
              const saved = state.read();
              return (
                state.isReady() &&
                record(saved) &&
                (hostId !== "local" || Array.isArray(saved.local))
              );
            };
            if (!ready()) return publish(unknown());
            const identity = state.identityKey();
            if (identity !== lastIdentity) {
              lastIdentity = identity;
              retiredEntries = entries;
              entries = new Map();
            }
            const closeScope = scope.watch(({ get }) => {
              if (disposed || current !== revision) return;
              try {
                if (!ready() || identity !== state.identityKey()) return publish(unknown());
                const saved = state.read();
                const bucket =
                  record(saved) && Object.hasOwn(saved, hostId) ? saved[hostId] : undefined;
                const marked =
                  Array.isArray(bucket) && bucket.every((id) => typeof id === "string")
                    ? new Set<string>(bucket)
                    : null;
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
                    let catalogEntry: unknown;
                    const value = unread((...args) => {
                      const dependency = get(...args);
                      if (record(dependency) && dependency.byKey instanceof Map) {
                        const entry: unknown = dependency.byKey.get(key);
                        if (
                          record(entry) &&
                          record(entry.summary) &&
                          entry.summary.conversationId === id
                        ) {
                          catalogHost = entry.summary.hostId;
                          catalogEntry = entry;
                        }
                      }
                      return dependency;
                    }, key);
                    if (catalogEntry) entries.set(id, catalogEntry);
                    else entries.delete(id);
                    // The native live selector has no host argument. Never borrow it
                    // for a remote row whose catalog entry is missing or owned elsewhere.
                    if (
                      hostId !== "local" &&
                      (catalogHost !== hostId ||
                        (!marked && retiredEntries.get(id) === catalogEntry))
                    )
                      return [id, null];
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
        try {
          stopState = state.subscribe({ type: "snapshot", listener: refresh });
          refresh();
        } catch {
          stopScope();
          stopState();
          publish(unknown());
        }
      });
    }
    return () => {
      disposed = true;
      revision++;
      stopScope();
      stopState();
    };
  };
}
