import { useEffect, useState } from "react";
import type { WebAccessRouteKind } from "@codexhost/shared-contracts";
import type { ConnectDevicesAccessTokenApi } from "./connect-devices-host-adapter.ts";

const EMPTY: WebAccessRouteKind[] = [];

function unsupportedRouteQuery(error: unknown): boolean {
  // Older Web servers have no handler. Older Desktop Hosts reject the method in their allowlist.
  if (typeof error !== "object" || error === null) return false;
  const code =
    "code" in error ? error.code : "jsonRpcCode" in error ? error.jsonRpcCode : undefined;
  return code === "gateway/not-found" || code === -32601 || code === -32602;
}

/** Desktop forwards requests but does not receive the Web event stream. */
export function useActiveAccessRoutes(
  api: ConnectDevicesAccessTokenApi,
): readonly WebAccessRouteKind[] {
  const [routes, setRoutes] = useState(EMPTY);
  useEffect(() => {
    setRoutes(EMPTY);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let supported = true;
    const refresh = async (): Promise<void> => {
      clearTimeout(timer);
      if (document.hidden || reading || !supported) return;
      reading = true;
      let next = EMPTY;
      try {
        next = await api.activeRoutes(
          AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
        );
      } catch (error) {
        // Drop stale badges on failure and retry only if the method may be available.
        if (unsupportedRouteQuery(error)) supported = false;
      } finally {
        reading = false;
      }
      if (controller.signal.aborted) return;
      setRoutes((previous) =>
        previous.length === next.length && previous.every((kind, i) => kind === next[i])
          ? previous
          : next,
      );
      if (supported && !document.hidden) timer = setTimeout(refresh, 2_000);
    };
    const onVisibilityChange = () => void refresh();
    document.addEventListener("visibilitychange", onVisibilityChange);
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api]);
  return routes;
}
