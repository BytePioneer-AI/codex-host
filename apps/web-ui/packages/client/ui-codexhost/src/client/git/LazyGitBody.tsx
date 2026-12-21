/** Load the Git workbench bundle and store only after a Git right-sidebar tab is mounted. */
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { GitWorkbenchInjected, GitWorkbenchProps } from "./GitWorkbench.tsx";
import type { GitWorkbenchStore } from "./git-store.ts";
import { isLazyGitWorkbenchStore, type GitStoreHandle } from "./git-store-loader.ts";

const loadGitWorkbench = () => import("./GitWorkbench.tsx");
const LoadedGitWorkbench = lazy(async () => ({
  default: (await loadGitWorkbench()).GitWorkbench,
}));

export type LazyGitBodyInjected = Omit<GitWorkbenchInjected, "store"> & {
  readonly store: GitStoreHandle;
};

export type LazyGitBodyProps = Omit<GitWorkbenchProps, "store"> & {
  readonly store: GitStoreHandle;
};

/**
 * Resolve both the lazy Git workbench chunk and the lazy `GitWorkbenchStore` in
 * parallel once a Git right-sidebar tab actually mounts.
 */
export function LazyGitBody({ store, ...rest }: LazyGitBodyProps): ReactNode {
  const [resolvedStore, setResolvedStore] = useState<GitWorkbenchStore | undefined>(() =>
    isLazyGitWorkbenchStore(store) ? store.peek() : store,
  );

  useEffect(() => {
    if (!isLazyGitWorkbenchStore(store)) {
      setResolvedStore(store);
      return;
    }
    const existing = store.peek();
    if (existing !== undefined) {
      setResolvedStore(existing);
      return;
    }
    let alive = true;
    void loadGitWorkbench();
    void store.load().then(
      (loaded) => {
        if (alive && loaded !== null) setResolvedStore(loaded);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [store]);

  if (resolvedStore === undefined) return null;

  return (
    <Suspense fallback={null}>
      <LoadedGitWorkbench {...rest} store={resolvedStore} />
    </Suspense>
  );
}
