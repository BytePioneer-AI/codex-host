/** Right-sidebar tab chip title for Git: branch glyph, localized label, and change badge. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { GitBranchIcon } from "./GitIcon.tsx";
import type { GitStoreHandle } from "./git-store-loader.ts";
import css from "./GitTitle.module.css";

export interface GitTitleInjected {
  readonly store: GitStoreHandle;
}

export type GitTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> & GitTitleInjected;

export function GitTitle({ sessionId, useTabInfo, store }: GitTitleProps): ReactNode {
  const { tab } = useTabInfo();
  const count = useSyncExternalStore(
    useCallback((listener) => store.subscribe(sessionId, listener), [store, sessionId]),
    useCallback(() => store.getChangeCount(sessionId), [store, sessionId]),
    useCallback(() => store.getChangeCount(sessionId), [store, sessionId]),
  );

  return (
    <>
      <GitBranchIcon size={14} className={css.titleIcon} />
      <span>{tab.title}</span>
      {count > 0 && <span className={css.badge}>{count > 99 ? "99+" : count}</span>}
    </>
  );
}
