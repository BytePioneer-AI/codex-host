/** Lightweight bridge broadcasting host theme/accent changes to mounted sandboxed HTML frames. */

const themeListeners = new Set<() => void>();

export function subscribeUiCardThemeChange(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

export function notifyUiCardThemeChanged(): void {
  for (const listener of [...themeListeners]) {
    try {
      listener();
    } catch {
      // Ignore individual frame sync errors.
    }
  }
}
