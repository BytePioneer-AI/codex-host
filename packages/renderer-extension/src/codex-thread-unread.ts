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
    let previous: DesktopThreadUnreadSnapshot | undefined;
    const unknown = () => Object.fromEntries(ids.map((id) => [id, null]));
    const publish = (snapshot: DesktopThreadUnreadSnapshot) => {
      if (disposed || (previous && ids.every((id) => snapshot[id] === previous?.[id]))) return;
      previous = snapshot;
      receive(Object.freeze(snapshot));
    };

    publish(unknown());
    if (ids.length) {
      void load().then(([state, unread]) => {
        if (disposed || !state || !unread) return;
        const refresh = () => {
          const current = ++revision;
          stopScope();
          stopScope = () => {};
          if (disposed) return;
          const scope = readRendererAppScope(ownerWindow.document);
          if (!scope) return publish(unknown());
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
