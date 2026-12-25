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

/**
 * Bounded backoff delays for transient cold-startup races while Desktop's loaded-module catalog
 * is still changing or `<main>` has not mounted its app scope yet.
 */
const STARTUP_RETRY_DELAYS_MS = [150, 300, 600, 1200, 2400, 4800] as const;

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

const SIDEBAR_UNREAD_SET_READER =
  /^function(?:\s+[\w$]+)?\(\s*([\w$]+)\s*,\s*([\w$]+)\s*\)\s*\{\s*return\s+\1\(([\w$]+(?:\.[\w$]+)?)\)\.byKey\.has\(\2\)\s*\?\s*\1\(([\w$]+(?:\.[\w$]+)?)\)\.has\(\2\)\s*:\s*\1\(([\w$]+(?:\.[\w$]+)?),\s*\2\);?\s*\}$/u;

/** Desktop 26.1120's sidebar reader combines saved catalog markers with its live Thread
 * selector (including side conversations and internal-Agent exclusion); Desktop 26.1212
 * precomputes the catalog unread set in a derived atom and dispatches through `.byKey.has`.
 * Export aliases and bundle filenames change; only the reviewed reader contracts are accepted.
 */
export function isNativeSidebarUnread(value: unknown): value is NativeSidebarUnread {
  try {
    if (typeof value !== "function" || value.length !== 2) return false;
    const source = Function.prototype.toString.call(value);
    const derivedSetMatch = SIDEBAR_UNREAD_SET_READER.exec(source);
    if (derivedSetMatch) {
      const [, , , catalogAtom, unreadSetAtom, liveAtom] = derivedSetMatch;
      return (
        catalogAtom !== unreadSetAtom && catalogAtom !== liveAtom && unreadSetAtom !== liveAtom
      );
    }
    return (
      /^function\b/u.test(source) &&
      source.includes(".byKey.get(") &&
      source.includes(".summary.conversationId") &&
      source.includes(".summary.hostId") &&
      source.includes(".summary.hasUnreadTurn") &&
      /\?\.[\w$]+\([^)]*\.summary.hostId\)\?\.has\([^)]*\.summary.conversationId\)/u.test(source) &&
      /\?\?\s*[\w$]+\.summary\.hasUnreadTurn\s*:\s*[\w$]+\([\w$]+,\s*[\w$]+\);?\s*\}$/u.test(source)
    );
  } catch {
    // Native toString polyfills and callable RPC proxies can reject inspection.
    return false;
  }
}

/** No markers are written, and no state is sent to the shared Host. Each extension's native
 * scope watch owns its dependencies and stops with the extension's resource lifetime.
 */
export function createDesktopThreadUnreadWatcher(
  ownerWindow: Window,
  importModule?: (url: string) => Promise<Record<string, unknown>>,
) {
  let loading:
    Promise<readonly [NativeThreadReadState | null, NativeSidebarUnread | null]> | undefined;
  const load = () =>
    (loading ??= Promise.all([
      loadCodexNativeServices(ownerWindow, isNativeThreadReadState, importModule),
      loadCodexNativeServices(ownerWindow, isNativeSidebarUnread, importModule),
    ]).then(
      (services) => {
        if (services.some((service) => !service)) loading = undefined;
        return services;
      },
      () => {
        loading = undefined;
        return [null, null] as const;
      },
    ));

  return (
    threadIds: readonly string[],
    receive: (snapshot: DesktopThreadUnreadSnapshot) => void,
  ): (() => void) => {
    const ids = [...new Set(threadIds)];
    let disposed = false;
    let revision = 0;
    let stopScope = () => {};
    let stopState = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let previous: DesktopThreadUnreadSnapshot | undefined;
    const clearRetry = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const unknown = () => Object.fromEntries(ids.map((id) => [id, null]));
    const publish = (snapshot: DesktopThreadUnreadSnapshot) => {
      if (disposed || (previous && ids.every((id) => snapshot[id] === previous?.[id]))) return;
      previous = snapshot;
      receive(Object.freeze(snapshot));
    };

    const attach = (state: NativeThreadReadState, unread: NativeSidebarUnread) => {
      const refresh = (scopeAttempt = 0) => {
        clearRetry();
        const current = ++revision;
        stopScope();
        stopScope = () => {};
        if (disposed) return;
        const scope = readRendererAppScope(ownerWindow.document);
        if (!scope) {
          publish(unknown());
          const delay = STARTUP_RETRY_DELAYS_MS[scopeAttempt];
          if (!disposed && delay !== undefined) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (!disposed && current === revision) refresh(scopeAttempt + 1);
            }, delay);
          }
          return;
        }
        try {
          const ready = () => {
            const saved = state.read();
            return state.isReady() && record(saved) && Array.isArray(saved.local);
          };
          if (!ready()) return publish(unknown());
          const identity = state.identityKey();
          const closeScope = scope.watch(({ get }) => {
            if (disposed || current !== revision) return;
            try {
              if (!ready() || identity !== state.identityKey()) return publish(unknown());
              const snapshot = Object.fromEntries(
                ids.map((id) => {
                  const value = unread(get, `local:${id}`);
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
        stopState = state.subscribe({ type: "snapshot", listener: () => refresh(0) });
        refresh(0);
      } catch {
        clearRetry();
        stopScope();
        stopState();
        publish(unknown());
      }
    };

    const discover = (attempt: number) => {
      if (disposed) return;
      void load().then(([state, unread]) => {
        if (disposed) return;
        if (!state || !unread) {
          const delay = STARTUP_RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              discover(attempt + 1);
            }, delay);
          }
          return;
        }
        attach(state, unread);
      });
    };

    publish(unknown());
    if (ids.length) discover(0);
    return () => {
      disposed = true;
      revision++;
      clearRetry();
      stopScope();
      stopState();
    };
  };
}
