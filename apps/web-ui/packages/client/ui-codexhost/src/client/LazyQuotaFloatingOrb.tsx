/** Load the floating quota orb only after connecting and when the user has not hidden it. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { QuotaFloatingOrbFace } from "./QuotaFloatingOrb.tsx";
import { opsPreferencesStore } from "./ops-preferences-store.ts";
import { createRightSidebarMirror, type RightSidebarMirror } from "./quota-orb-visibility.ts";

export { createRightSidebarMirror };

export function createQuotaOrbFace(
  connection: QuotaFloatingOrbFace["connection"],
  openSection: QuotaFloatingOrbFace["openSection"],
  subscribeHarnessAccountsChanged: QuotaFloatingOrbFace["subscribeHarnessAccountsChanged"],
  rightSidebar: RightSidebarMirror,
  panelInfo?: QuotaFloatingOrbFace["panelInfo"],
): QuotaFloatingOrbFace {
  return {
    connection,
    openSection,
    subscribeHarnessAccountsChanged,
    rightSidebarExpanded: rightSidebar.expanded,
    ...(panelInfo ? { panelInfo } : {}),
  };
}

const LoadedQuotaFloatingOrb = lazy(async () => ({
  default: (await import("./QuotaFloatingOrb.tsx")).QuotaFloatingOrb,
}));

export type LazyQuotaFloatingOrbProps = PropsLocale<"codexhostImport"> & QuotaFloatingOrbFace;

/**
 * Subscribe to connection state and orb visibility eagerly; defer the floating orb,
 * popover UI, styles, and quota aggregation logic until connected and enabled.
 */
export function LazyQuotaFloatingOrb(props: LazyQuotaFloatingOrbProps): ReactNode {
  const connected =
    useSyncExternalStore(
      props.connection.state.subscribe,
      props.connection.state.getSnapshot,
      props.connection.state.getSnapshot,
    ) === "connected";
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
    opsPreferencesStore.getSnapshot,
  );
  if (!connected || prefs.quotaOrbHidden) return null;
  return (
    <Suspense fallback={null}>
      <LoadedQuotaFloatingOrb {...props} />
    </Suspense>
  );
}
