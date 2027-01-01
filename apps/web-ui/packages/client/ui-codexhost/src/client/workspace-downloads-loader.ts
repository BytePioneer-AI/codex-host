/**
 * Lazy handle for workspace downloads. Keep the manager and its progress tray
 * out of the initial client bundle until a document preview action mounts or a
 * download is initiated.
 */
import type { DownloadTray } from "./DownloadTray.tsx";
import type { WorkspaceDownloadManager, WorkspaceDownloadState } from "./workspace-downloads.ts";

const EMPTY_DOWNLOAD_STATE: WorkspaceDownloadState = Object.freeze({
  items: [],
  collapsed: false,
  isDesktopShell: false,
  mobileShellPlatform: null,
  isMobileClient: false,
  highlightedId: null,
  highlightSeq: 0,
});

interface DownloadFeature {
  readonly manager: WorkspaceDownloadManager;
  readonly Tray: typeof DownloadTray;
}

interface PendingDownloadSubscription {
  readonly listener: () => void;
  attach(manager: WorkspaceDownloadManager): void;
}

export class LazyWorkspaceDownloadManager {
  private feature: DownloadFeature | null = null;
  private loading: Promise<WorkspaceDownloadManager | null> | null = null;
  private disposed = false;
  private readonly pendingSubs = new Set<PendingDownloadSubscription>();

  peek(): WorkspaceDownloadManager | undefined {
    return this.feature?.manager;
  }

  // Unmount at the end of a batch so hover/focus can't pause the next batch.
  // Progress updates are handled by the tray's own subscription.
  readonly getTraySnapshot = (): DownloadFeature | null =>
    this.feature?.manager.getSnapshot().items.length ? this.feature : null;

  load(): Promise<WorkspaceDownloadManager | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.feature !== null) return Promise.resolve(this.feature.manager);
    if (this.loading === null) {
      this.loading = import("./workspace-download-feature.ts").then(
        ({ WorkspaceDownloadManager: ManagerCtor, DownloadTray }) => {
          if (this.disposed) {
            this.loading = null;
            return null;
          }
          const created = new ManagerCtor();
          this.feature = { manager: created, Tray: DownloadTray };
          this.loading = null;
          const queued = [...this.pendingSubs];
          this.pendingSubs.clear();
          for (const entry of queued) {
            entry.attach(created);
            entry.listener();
          }
          return created;
        },
        (error) => {
          this.loading = null;
          throw error;
        },
      );
    }
    return this.loading;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    if (this.feature !== null) {
      return this.feature.manager.subscribe(listener);
    }
    let unsubReal: (() => void) | null = null;
    const entry: PendingDownloadSubscription = {
      listener,
      attach: (manager) => {
        unsubReal = manager.subscribe(listener);
      },
    };
    this.pendingSubs.add(entry);
    return () => {
      this.pendingSubs.delete(entry);
      unsubReal?.();
      unsubReal = null;
    };
  };

  readonly getSnapshot = (): WorkspaceDownloadState =>
    this.feature?.manager.getSnapshot() ?? EMPTY_DOWNLOAD_STATE;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingSubs.clear();
    this.feature?.manager.dispose();
    this.feature = null;
  }
}

export type WorkspaceDownloadHandle = WorkspaceDownloadManager | LazyWorkspaceDownloadManager;

export function isLazyWorkspaceDownloadManager(
  handle: WorkspaceDownloadHandle,
): handle is LazyWorkspaceDownloadManager {
  return handle instanceof LazyWorkspaceDownloadManager;
}
