/**
 * Shared React hook that subscribes to `GitWorkbenchStore` for one backing session
 * and triggers event-driven throttled status refreshes while the floating island is eligible.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { INITIAL_GIT_SESSION_STATE, type GitSessionState } from "../git/git-initial-state.ts";
import type { GitSummaryStoreLike } from "../git/git-store-loader.ts";

const noopUnsubscribe = (): void => {};

interface GitStatusLifecycle {
  readonly controller: AbortController;
  inFlight: boolean;
  cancelPending: (() => void) | undefined;
}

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

  const lifecycleRef = useRef<GitStatusLifecycle | undefined>(undefined);
  useEffect(() => {
    if (!enabled || gitStore === undefined || sessionId === undefined) {
      lifecycleRef.current = undefined;
      return;
    }
    const lifecycle: GitStatusLifecycle = {
      controller: new AbortController(),
      inFlight: false,
      cancelPending: undefined,
    };
    lifecycleRef.current = lifecycle;
    return () => {
      lifecycle.cancelPending?.();
      lifecycle.cancelPending = undefined;
      lifecycle.controller.abort();
      if (lifecycleRef.current === lifecycle) {
        lifecycleRef.current = undefined;
      }
    };
  }, [enabled, gitStore, sessionId]);

  const prevSessionRef = useRef<SessionId | undefined>(sessionId);
  const prevTokenRef = useRef<string | number | boolean | undefined>(refreshToken);
  useEffect(() => {
    const sameSession = prevSessionRef.current === sessionId;
    const prevToken = prevTokenRef.current;
    prevSessionRef.current = sessionId;
    prevTokenRef.current = refreshToken;
    const lifecycle = lifecycleRef.current;
    if (!enabled || gitStore === undefined || sessionId === undefined || lifecycle === undefined) {
      return;
    }
    const { controller } = lifecycle;
    if (sameSession && prevToken === true && refreshToken === false) {
      lifecycle.cancelPending?.();
      lifecycle.cancelPending = undefined;
      lifecycle.inFlight = true;
      void gitStore
        .refreshStatus(sessionId, { silent: true, refreshDiff: true, signal: controller.signal })
        .catch(() => undefined)
        .finally(() => {
          lifecycle.inFlight = false;
        });
      return;
    }
    // Keep any scheduled or in-flight read alive when only refreshToken updates.
    if (lifecycle.inFlight || lifecycle.cancelPending !== undefined) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | null = null;
    const cancelPending = (): void => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (lifecycle.cancelPending === cancelPending) {
        lifecycle.cancelPending = undefined;
      }
    };
    lifecycle.cancelPending = cancelPending;
    const schedule = (): void => {
      frame = null;
      timer = setTimeout(() => {
        timer = undefined;
        if (lifecycle.cancelPending === cancelPending) {
          lifecycle.cancelPending = undefined;
        }
        if (controller.signal.aborted || lifecycle.inFlight) return;
        lifecycle.inFlight = true;
        void gitStore
          .refreshStatusThrottled(sessionId, { signal: controller.signal })
          .catch(() => undefined)
          .finally(() => {
            lifecycle.inFlight = false;
          });
      }, 180);
    };
    frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(schedule) : null;
    if (frame === null) schedule();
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
