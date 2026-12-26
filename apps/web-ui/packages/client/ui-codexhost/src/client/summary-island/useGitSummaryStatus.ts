/**
 * Shared React hook that subscribes to `GitWorkbenchStore` for one backing session
 * and triggers event-driven throttled status refreshes while the floating island is eligible.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { INITIAL_GIT_SESSION_STATE, type GitSessionState } from "../git/git-initial-state.ts";
import type { GitSummaryStoreLike } from "../git/git-store-loader.ts";

const noopUnsubscribe = (): void => {};

export function useGitSummaryStatus(options: {
  readonly gitStore?: GitSummaryStoreLike | undefined;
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

  const prevSessionRef = useRef<SessionId | undefined>(sessionId);
  const prevTokenRef = useRef<string | number | boolean | undefined>(refreshToken);
  useEffect(() => {
    const sameSession = prevSessionRef.current === sessionId;
    const prevToken = prevTokenRef.current;
    prevSessionRef.current = sessionId;
    prevTokenRef.current = refreshToken;
    if (!enabled || gitStore === undefined || sessionId === undefined) {
      return;
    }
    const controller = new AbortController();
    if (sameSession && prevToken === true && refreshToken === false) {
      void gitStore
        .refreshStatus(sessionId, { silent: true, refreshDiff: true, signal: controller.signal })
        .catch(() => undefined);
      return () => {
        controller.abort();
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        void gitStore
          .refreshStatusThrottled(sessionId, { signal: controller.signal })
          .catch(() => undefined);
      }, 180);
    };
    const frame =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(schedule) : null;
    if (frame === null) schedule();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, gitStore, sessionId, refreshToken]);

  useEffect(() => {
    if (!enabled || gitStore === undefined || sessionId === undefined) return;
    if (typeof document === "undefined" || typeof window === "undefined") return;
    let recoverController: AbortController | undefined;
    const onRecover = (): void => {
      if (document.visibilityState === "visible") {
        recoverController?.abort();
        recoverController = new AbortController();
        void gitStore
          .refreshStatusThrottled(sessionId, { signal: recoverController.signal })
          .catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", onRecover);
    window.addEventListener("focus", onRecover);
    return () => {
      document.removeEventListener("visibilitychange", onRecover);
      window.removeEventListener("focus", onRecover);
      recoverController?.abort();
    };
  }, [enabled, gitStore, sessionId]);

  return { state, changeCount };
}
