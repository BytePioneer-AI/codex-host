/** Load the Git workbench bundle only after a Git right-sidebar tab is mounted. */
import { lazy, Suspense, type ReactNode } from "react";
import type { GitWorkbenchProps } from "./GitWorkbench.tsx";

const LoadedGitWorkbench = lazy(async () => ({
  default: (await import("./GitWorkbench.tsx")).GitWorkbench,
}));

export type LazyGitBodyProps = GitWorkbenchProps;

/**
 * Suspend while the lazy Git workbench chunk arrives.
 * Keeps Git UI and Diff/Graph modules out of the initial client bundle path.
 */
export function LazyGitBody(props: LazyGitBodyProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedGitWorkbench {...props} />
    </Suspense>
  );
}
