/** Lightweight script loader and mount scheduler for `codexhost-settings.js`. */
import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";
import type { CliInstallationCache } from "./cli-installation-cache.ts";

export interface WebReleaseAnnouncementControl {
  setColorScheme(colorScheme: "light" | "dark"): void;
  dispose(): void;
}

export interface WebSettingsPages {
  mount(
    pageId: string,
    host: HTMLElement,
    options: {
      locale: string;
      colorScheme: "light" | "dark";
      subscribeInspectionChanged?: (
        listener: (harnessId?: string, directoryChanged?: boolean) => void,
      ) => () => void;
      installationCache?: CliInstallationCache;
      navigateToPage?: (pageId: string) => boolean;
    },
  ): () => void;
  focusConnectionsAgent?(agentKey: string): void;
  openReleaseAnnouncement?(
    announcement: ReleaseAnnouncement,
    options: {
      locale: string;
      colorScheme: "light" | "dark";
      onClose?: () => void;
    },
  ): WebReleaseAnnouncementControl | null;
  openAnnualReportPrompt?(options: {
    year: number;
    locale: string;
    colorScheme: "light" | "dark";
    revisitHint?: string;
    onOpen?: () => void;
    onDismiss?: () => void;
  }): WebReleaseAnnouncementControl | null;
  openAnnualReport?(options: {
    year?: number;
    locale: string;
    colorScheme: "light" | "dark";
    onClose?: () => void;
  }): WebReleaseAnnouncementControl | null;
}

export interface HostSettingsSource<T> {
  get(): T;
  subscribe(listener: () => void): () => void;
}

export interface HostSettingsSectionFace {
  pageId: string;
  locale: HostSettingsSource<string>;
  colorScheme: HostSettingsSource<"light" | "dark">;
  shadowCss?: string;
  navigateToPage?: (pageId: string) => boolean;
}

export const LOAD_PAGES_TIMEOUT_MS = 15_000;

let loading: Promise<WebSettingsPages> | undefined;

export function registeredHostSettingsPages(): WebSettingsPages | undefined {
  return (window as { __codexhostWebSettingsV1?: WebSettingsPages }).__codexhostWebSettingsV1;
}

export function loadHostSettings(): Promise<WebSettingsPages> {
  const existing = registeredHostSettingsPages();
  if (existing) return Promise.resolve(existing);
  loading ??= new Promise<WebSettingsPages>((resolve, reject) => {
    const script = document.createElement("script") as HTMLScriptElement & {
      fetchPriority?: "high" | "low" | "auto";
    };
    script.src = "codexhost-settings.js";
    // Dynamically inserted scripts default to Low priority and can be starved by background High-priority RPCs.
    script.fetchPriority = "high";
    script.setAttribute?.("fetchpriority", "high");
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      action();
    };
    const timer = setTimeout(() => {
      finish(() => {
        script.remove();
        reject(new Error("codexhost-settings.js timed out while loading"));
      });
    }, LOAD_PAGES_TIMEOUT_MS);
    script.onload = () => {
      finish(() => {
        const pages = registeredHostSettingsPages();
        if (pages) resolve(pages);
        else {
          script.remove();
          reject(new Error("codexhost-settings.js did not register its pages"));
        }
      });
    };
    script.onerror = () => {
      finish(() => {
        script.remove();
        reject(new Error("codexhost-settings.js could not be loaded"));
      });
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function preloadHostSettings(): void {
  void loadHostSettings().catch(() => undefined);
}

export function scheduleHostSettingsMount(options: {
  readonly load: () => Promise<WebSettingsPages>;
  readonly getHost: () => HTMLElement | null;
  readonly mount: (pages: WebSettingsPages, container: HTMLElement) => (() => void) | undefined;
  readonly onMounted: () => void;
  readonly onError: (message: string) => void;
  readonly scheduleFrame?: (callback: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
}): () => void {
  let disposed = false;
  let frame = 0;
  let unmount: (() => void) | undefined;
  const scheduleFrame = options.scheduleFrame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame = options.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  const reportError = (cause: unknown): void => {
    if (disposed) return;
    options.onError(cause instanceof Error ? cause.message : String(cause));
  };

  options
    .load()
    .then((pages) => {
      if (disposed || !options.getHost()) return;
      // Let the browser paint the active sidebar tab highlight before running synchronous page mount.
      frame = scheduleFrame(() => {
        frame = 0;
        const container = options.getHost();
        if (disposed || !container) return;
        try {
          unmount = options.mount(pages, container);
          options.onMounted();
        } catch (cause: unknown) {
          reportError(cause);
        }
      });
    })
    .catch(reportError);

  return () => {
    disposed = true;
    if (frame !== 0) cancelFrame(frame);
    try {
      unmount?.();
    } catch {
      // Cleanup failures must not block unmounting or tab switches.
    }
  };
}
