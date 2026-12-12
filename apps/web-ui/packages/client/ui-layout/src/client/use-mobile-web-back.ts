import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { subscribeBackLayerOpen } from "@deepseek-ai/dsh-client-ui-primitives";

const entryKey = "__codexhostMobileBack";
const EXIT_WINDOW_MS = 2000;

export function useMobileWebBack(
  enabled: boolean,
  dismissLayer: () => boolean,
  leftDrawerOpen: boolean,
  activeMainPanelId: string | null,
) {
  const [deadline, setDeadline] = useState<number | null>(null);
  const dismissLayerRef = useRef(dismissLayer);
  dismissLayerRef.current = dismissLayer;
  const onLayerOpenRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const history = window.history;
    if (history.state?.[entryKey] !== "sentinel") {
      history.replaceState({ ...history.state, [entryKey]: "base" }, "");
      history.pushState({ ...history.state, [entryKey]: "sentinel" }, "");
    }

    let atSentinel = true;
    let sentinelAvailable = true;
    let exitDeadline: number | null = null;
    let exitTimer: number | undefined;
    const clearConfirmation = (): void => {
      window.clearTimeout(exitTimer);
      exitTimer = undefined;
      exitDeadline = null;
      setDeadline(null);
    };
    const restoreSentinel = (): void => {
      if (history.state?.[entryKey] === "base") history.forward();
    };
    const restoreAfterConfirmation = (): void => {
      if (exitDeadline === null) return;
      clearConfirmation();
      restoreSentinel();
    };
    const onLayerOpen = (): void => {
      if (!atSentinel && !sentinelAvailable && history.state?.[entryKey] === "base") {
        history.pushState({ ...history.state, [entryKey]: "sentinel" }, "");
        atSentinel = true;
        sentinelAvailable = true;
        return;
      }
      restoreAfterConfirmation();
    };
    onLayerOpenRef.current = onLayerOpen;
    const unsubscribe = subscribeBackLayerOpen(document, onLayerOpen);

    const onPopState = (event: PopStateEvent): void => {
      const entry = event.state?.[entryKey];
      const reachedBase = atSentinel && entry === "base";
      atSentinel = entry === "sentinel";
      if (atSentinel) sentinelAvailable = true;
      // A traversal to the sentinel only rearms the guard, including our own forward().
      clearConfirmation();
      if (!reachedBase) return;

      if (dismissLayerRef.current()) {
        restoreSentinel();
        return;
      }
      // Stay at base so a second system back can leave the page directly.
      exitDeadline = Date.now() + EXIT_WINDOW_MS;
      setDeadline(exitDeadline);
      exitTimer = window.setTimeout(restoreAfterConfirmation, EXIT_WINDOW_MS);
    };
    const onVisibilityChange = (): void => {
      if (!document.hidden && exitDeadline !== null && Date.now() >= exitDeadline) {
        restoreAfterConfirmation();
      }
    };
    const onPageHide = (): void => {
      clearConfirmation();
      // A same-tab navigation from the base can replace the forward entry.
      sentinelAvailable = false;
    };
    const onPageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      atSentinel = history.state?.[entryKey] === "sentinel";
      sentinelAvailable = atSentinel;
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(exitTimer);
      onLayerOpenRef.current = null;
      unsubscribe();
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled]);

  useLayoutEffect(() => {
    if (leftDrawerOpen) onLayerOpenRef.current?.();
  }, [leftDrawerOpen]);

  useLayoutEffect(() => {
    if (activeMainPanelId !== null) onLayerOpenRef.current?.();
  }, [activeMainPanelId]);

  return { deadline: enabled ? deadline : null, dismiss: () => setDeadline(null) };
}
