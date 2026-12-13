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
