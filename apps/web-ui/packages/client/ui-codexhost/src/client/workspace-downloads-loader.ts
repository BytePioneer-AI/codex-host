/**
 * Lazy handle for `WorkspaceDownloadManager`. Keeps `workspace-downloads.ts`
 * out of the initial client bundle until a document preview action mounts or a
 * download is initiated.
 */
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

interface PendingDownloadSubscription {
  readonly listener: () => void;
  attach(manager: WorkspaceDownloadManager): void;
}

export class LazyWorkspaceDownloadManager {
  private instance: WorkspaceDownloadManager | null = null;
  private loading: Promise<WorkspaceDownloadManager | null> | null = null;
  private disposed = false;
  private readonly pendingSubs = new Set<PendingDownloadSubscription>();

  peek(): WorkspaceDownloadManager | undefined {
    return this.instance ?? undefined;
  }

  load(): Promise<WorkspaceDownloadManager | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.instance !== null) return Promise.resolve(this.instance);
    if (this.loading === null) {
      this.loading = import("./workspace-downloads.ts").then(
        ({ WorkspaceDownloadManager: ManagerCtor }) => {
          if (this.disposed) {
            this.loading = null;
            return null;
          }
          const created = new ManagerCtor();
          this.instance = created;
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
    if (this.instance !== null) {
      return this.instance.subscribe(listener);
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
    this.instance !== null ? this.instance.getSnapshot() : EMPTY_DOWNLOAD_STATE;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingSubs.clear();
    this.instance?.dispose();
    this.instance = null;
  }
}

export type WorkspaceDownloadHandle = WorkspaceDownloadManager | LazyWorkspaceDownloadManager;

export function isLazyWorkspaceDownloadManager(
  handle: WorkspaceDownloadHandle,
): handle is LazyWorkspaceDownloadManager {
  return handle instanceof LazyWorkspaceDownloadManager;
}
