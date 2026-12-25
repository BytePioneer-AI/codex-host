import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

let available = false;
const listeners = new Set<() => void>();

/** Shared reactive update badge state synced from SettingsLauncher to the Updates nav row. */
export const hostUpdateBadge: HostObservable<boolean> = {
  getSnapshot: () => available,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function setHostUpdateAvailable(next: boolean): void {
  if (available === next) return;
  available = next;
  for (const listener of listeners) listener();
}

let selfHostedRelayUpdateAvailable = false;
const selfHostedRelayListeners = new Set<() => void>();

/** Shared reactive badge state for an available self-hosted Relay v2 update on the Remote Access nav row. */
export const selfHostedRelayUpdateBadge: HostObservable<boolean> = {
  getSnapshot: () => selfHostedRelayUpdateAvailable,
  subscribe: (listener) => {
    selfHostedRelayListeners.add(listener);
    return () => {
      selfHostedRelayListeners.delete(listener);
    };
  },
};

export function setSelfHostedRelayUpdateAvailable(next: boolean): void {
  if (selfHostedRelayUpdateAvailable === next) return;
  selfHostedRelayUpdateAvailable = next;
  for (const listener of selfHostedRelayListeners) listener();
}
