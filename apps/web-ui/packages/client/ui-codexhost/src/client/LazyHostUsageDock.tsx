/** Load the composer usage & quota dock only when usage or account credits are present. */
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { UseProjection } from "@deepseek-ai/dsh-api-session-controller/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { getLiveQuotaEntry, subscribeLiveQuota } from "./live-quota-store.ts";

const LoadedHostUsageDock = lazy(async () => ({
  default: (await import("./HostUsageDock.tsx")).HostUsageDock,
}));

export type LazyHostUsageDockProps = PropsLocale<"codexhostImport"> & {
  useProjection: UseProjection;
};

/**
 * Watch session usage/account projections eagerly and defer `HostUsageDock`
 * (popovers, formatting, styles) until the active session reports usage or quota data.
 */
export function LazyHostUsageDock(props: LazyHostUsageDockProps): ReactNode {
  const projection = props.useProjection("codexhostUsage");
  const harness = props.useProjection("harnessIdentity");
  const harnessId = harness?.id;
  const [hasOrbQuota, setHasOrbQuota] = useState(() => {
    if (!harnessId) return false;
    const existing = getLiveQuotaEntry(harnessId);
    return existing?.source === "orb" && existing.accountCredits !== undefined;
  });

  useEffect(() => {
    if (!harnessId) {
      setHasOrbQuota(false);
      return;
    }
    const existing = getLiveQuotaEntry(harnessId);
    setHasOrbQuota(existing?.source === "orb" && existing.accountCredits !== undefined);
    return subscribeLiveQuota((entry) => {
      if (
        entry.source === "orb" &&
        entry.harnessId === harnessId &&
        entry.accountCredits !== undefined
      ) {
        setHasOrbQuota(true);
      }
    });
  }, [harnessId]);

  const hasData =
    projection?.usage != null || projection?.accountCredits !== undefined || hasOrbQuota;
  if (!hasData) return null;

  return (
    <Suspense fallback={null}>
      <LoadedHostUsageDock {...props} />
    </Suspense>
  );
}
