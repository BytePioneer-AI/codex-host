import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

let open = false;
const listeners = new Set<() => void>();

/** Shared reactive Settings-open state synced from SettingsLauncher for footer polling widgets. */
export const settingsOpenStore: HostObservable<boolean> = {
  getSnapshot: () => open,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function setSettingsOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}
