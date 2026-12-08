/**
 * Shared React hook that subscribes to `GitWorkbenchStore` for one backing session
 * and triggers event-driven throttled status refreshes while the floating island is eligible.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  INITIAL_GIT_SESSION_STATE,
  type GitSessionState,
  type GitWorkbenchStore,
} from "../git/git-store.ts";

const noopUnsubscribe = (): void => {};

export function useGitSummaryStatus(options: {
  readonly gitStore?: GitWorkbenchStore | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly enabled: boolean;
  readonly refreshToken?: string | number | boolean | undefined;
}): {
  readonly state: GitSessionState;
  readonly changeCount: number;
} {
  const { gitStore, sessionId, enabled, refreshToken } = options;

  const subscribe = useCallback(
    (listener: () => void) =>
      gitStore !== undefined && sessionId !== undefined
        ? gitStore.subscribe(sessionId, listener)
        : noopUnsubscribe,
    [gitStore, sessionId],
  );
  const getState = useCallback(
    () =>
      gitStore !== undefined && sessionId !== undefined
        ? gitStore.getSnapshot(sessionId)
        : INITIAL_GIT_SESSION_STATE,
    [gitStore, sessionId],
  );
  const state = useSyncExternalStore(subscribe, getState, getState);
  const changeCount =
    gitStore !== undefined && sessionId !== undefined ? gitStore.getChangeCount(sessionId) : 0;

  const lastTokenRef = useRef<string | number | boolean | undefined>(refreshToken);
  useEffect(() => {
    if (!enabled || gitStore === undefined || sessionId === undefined) {
      lastTokenRef.current = refreshToken;
      return;
    }
    const tokenChanged = lastTokenRef.current !== refreshToken;
    lastTokenRef.current = refreshToken;
    if (tokenChanged || !state.reposLoaded) {
      void gitStore.refreshStatusThrottled(sessionId).catch(() => undefined);
    }
  }, [enabled, gitStore, sessionId, refreshToken, state.reposLoaded]);

  return { state, changeCount };
}
