/** Lightweight tab metadata, tab title chip, and React.lazy wrappers for heavy ArtifactViewer surfaces. */
import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { File02Icon } from "@hugeicons/core-free-icons";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactSidebarTabParams } from "../session-binding.ts";

export const ARTIFACTS_TAB_KIND = "codexhost-artifact";
export const ARTIFACTS_TAB_ID = "@codexhost/ui-sidebar-artifact";

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    /** Artifact opened in the right sidebar viewer tab. */
    "codexhost-artifact": {
      readonly artifactId?: string | undefined;
      readonly version?: number | undefined;
      readonly anchor?: string | undefined;
      readonly hostId?: string | undefined;
      readonly mode?: ArtifactViewerMode | undefined;
      readonly compareFromVersion?: number | undefined;
      readonly requestSeq?: number | undefined;
    };
  }
}

export interface ArtifactTabBodyInjected {
  readonly sessionsList?: HostObservable<SessionListState> | undefined;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
}

export type ArtifactTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  PropsLocale<"codexhostArtifacts">;

export type ArtifactTabBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  InjectFace<ArtifactTabBodyInjected> &
  PropsLocale<"codexhostArtifacts">;

export interface ArtifactMobileSheetInjected {
  readonly sessionsList?: HostObservable<SessionListState> | undefined;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
}

export type ArtifactMobileSheetProps = InjectFace<ArtifactMobileSheetInjected> &
  PropsLocale<"codexhostArtifacts">;

export function ArtifactTabTitle({ useTabInfo, t }: ArtifactTabTitleProps): ReactNode {
  const { tab } = useTabInfo();
  const params = tab.navigation?.params as ArtifactSidebarTabParams | undefined;
  const targetId = params?.artifactId;
  const targetHostId = params?.hostId;

  const cachedTitle = useSyncExternalStore(
    artifactsStore.subscribe,
    () =>
      targetId !== undefined
        ? artifactsStore.getCachedSummary(targetId, targetHostId)?.summary?.title
        : undefined,
    () =>
      targetId !== undefined
        ? artifactsStore.getCachedSummary(targetId, targetHostId)?.summary?.title
        : undefined,
  );

  return (
    <>
      <UiIcon icon={File02Icon} size={14} />
      <span>{cachedTitle ?? t("tab.title")}</span>
    </>
  );
}

const LoadedArtifactTabBody = lazy(async () => ({
  default: (await import("./ArtifactSidebarTab.tsx")).ArtifactTabBody,
}));

const LoadedArtifactMobileSheet = lazy(async () => ({
  default: (await import("./ArtifactMobileSheet.tsx")).ArtifactMobileSheet,
}));

export function LazyArtifactTabBody(props: ArtifactTabBodyProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedArtifactTabBody {...props} />
    </Suspense>
  );
}

export function LazyArtifactMobileSheet(props: ArtifactMobileSheetProps): ReactNode {
  const snap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  const shouldLoad = snap.mobileSheetOpen && snap.active !== null;
  const [hasOpened, setHasOpened] = useState(shouldLoad);

  useEffect(() => {
    if (shouldLoad && !hasOpened) {
      setHasOpened(true);
    }
  }, [hasOpened, shouldLoad]);

  if (!hasOpened && !shouldLoad) return null;

  return (
    <Suspense fallback={null}>
      <LoadedArtifactMobileSheet {...props} />
    </Suspense>
  );
}
