/**
 * Lazy handle for `GitWorkbenchStore`. Keeps `git-store.ts` and `git-api.ts`
 * out of the initial client bundle until either the Git right-sidebar tab opens
 * or a floating summary island requests a Git status refresh.
 */
import { INITIAL_GIT_SESSION_STATE, type GitSessionState } from "./git-initial-state.ts";
import type { GitWorkbenchStore } from "./git-store.ts";
import type { WebGitStatusResult } from "./git-workbench-types.ts";

/** Subset of `GitWorkbenchStore` consumed by summary hooks and tab titles. */
export interface GitSummaryStoreLike {
  subscribe(sessionId: string, listener: () => void): () => void;
  getSnapshot(sessionId: string): GitSessionState;
  getChangeCount(sessionId: string): number;
  refreshStatusThrottled(
    sessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WebGitStatusResult | undefined>;
  refreshStatus(
    sessionId: string,
    options?: {
      readonly silent?: boolean;
      readonly refreshDiff?: boolean;
      readonly repoRoot?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<WebGitStatusResult | undefined>;
}

interface PendingGitSubscription {
  readonly sessionId: string;
  readonly listener: () => void;
  attach(store: GitWorkbenchStore): void;
}

export class LazyGitWorkbenchStore implements GitSummaryStoreLike {
  private instance: GitWorkbenchStore | null = null;
  private loading: Promise<GitWorkbenchStore | null> | null = null;
  private disposed = false;
  private readonly pendingSubs = new Set<PendingGitSubscription>();

  peek(): GitWorkbenchStore | undefined {
    return this.instance ?? undefined;
  }

  load(): Promise<GitWorkbenchStore | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.instance !== null) return Promise.resolve(this.instance);
    if (this.loading === null) {
      this.loading = import("./git-store.ts").then(
        ({ GitWorkbenchStore: StoreCtor }) => {
          if (this.disposed) {
            this.loading = null;
            return null;
          }
          const created = new StoreCtor();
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

  readonly subscribe = (sessionId: string, listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    if (this.instance !== null) {
      return this.instance.subscribe(sessionId, listener);
    }
    let unsubReal: (() => void) | null = null;
    const entry: PendingGitSubscription = {
      sessionId,
      listener,
      attach: (store) => {
        unsubReal = store.subscribe(sessionId, listener);
      },
    };
    this.pendingSubs.add(entry);
    return () => {
      this.pendingSubs.delete(entry);
      unsubReal?.();
      unsubReal = null;
    };
  };

  readonly getSnapshot = (sessionId: string): GitSessionState =>
    this.instance !== null ? this.instance.getSnapshot(sessionId) : INITIAL_GIT_SESSION_STATE;

  getChangeCount(sessionId: string): number {
    return this.instance !== null ? this.instance.getChangeCount(sessionId) : 0;
  }

  async refreshStatusThrottled(
    sessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WebGitStatusResult | undefined> {
    if (options?.signal?.aborted) return undefined;
    const store = await this.load();
    if (store === null || options?.signal?.aborted) return undefined;
    return store.refreshStatusThrottled(sessionId, options);
  }

  async refreshStatus(
    sessionId: string,
    options?: {
      readonly silent?: boolean;
      readonly refreshDiff?: boolean;
      readonly repoRoot?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<WebGitStatusResult | undefined> {
    if (options?.signal?.aborted) return undefined;
    const store = await this.load();
    if (store === null || options?.signal?.aborted) return undefined;
    return store.refreshStatus(sessionId, options);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingSubs.clear();
    this.instance?.dispose();
    this.instance = null;
  }
}

export type GitStoreHandle = GitWorkbenchStore | LazyGitWorkbenchStore;

export function isLazyGitWorkbenchStore(store: GitStoreHandle): store is LazyGitWorkbenchStore {
  return store instanceof LazyGitWorkbenchStore;
}
