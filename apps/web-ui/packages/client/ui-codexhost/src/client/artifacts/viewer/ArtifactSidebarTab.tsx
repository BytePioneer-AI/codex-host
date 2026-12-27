/** Right-sidebar tab body and title chip for the unified ArtifactViewer. */
import { useSyncExternalStore, type ReactNode } from "react";
import { File02Icon } from "@hugeicons/core-free-icons";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import { ArtifactViewer } from "./ArtifactViewer.tsx";
import css from "./ArtifactViewer.module.css";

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
    };
  }
}

type ArtifactTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  PropsLocale<"codexhostArtifacts">;

type ArtifactTabBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsLocale<"codexhostArtifacts">;

export function ArtifactTabTitle({ t }: ArtifactTabTitleProps): ReactNode {
  const snap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  const activeId = snap.active?.artifactId;
  const cachedTitle =
    activeId !== undefined
      ? artifactsStore.getCachedSummary(activeId, snap.active?.hostId)?.summary?.title
      : undefined;

  return (
    <>
      <UiIcon icon={File02Icon} size={14} />
      <span>{cachedTitle ?? t("tab.title")}</span>
    </>
  );
}

export function ArtifactTabBody({ useTabInfo, t }: ArtifactTabBodyProps): ReactNode {
  const { tab } = useTabInfo();
  const snap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  const params = tab.navigation?.params as
    | {
        readonly artifactId?: string | undefined;
        readonly version?: number | undefined;
        readonly anchor?: string | undefined;
        readonly hostId?: string | undefined;
        readonly mode?: ArtifactViewerMode | undefined;
        readonly compareFromVersion?: number | undefined;
      }
    | undefined;

  const targetId = snap.active?.artifactId ?? params?.artifactId;
  const version = snap.active?.version ?? params?.version;
  const anchor = snap.active?.anchor ?? params?.anchor;
  const hostId = snap.active?.hostId ?? params?.hostId;
  const mode = snap.active?.mode ?? params?.mode;
  const compareFromVersion = snap.active?.compareFromVersion ?? params?.compareFromVersion;
  const requestSeq = snap.active?.requestSeq ?? 0;

  if (targetId === undefined) {
    return (
      <div className={css.stateBox}>
        <p className={css.stateTitle}>{t("tab.empty")}</p>
        <p className={css.stateHint}>{t("tab.emptyHint")}</p>
        <Button variant="outline" size="sm" onClick={() => artifactsStore.openLibrary()}>
          {t("library.title")}
        </Button>
      </div>
    );
  }

  return (
    <ArtifactViewer
      artifactId={targetId}
      initialVersion={version}
      initialMode={mode}
      initialCompareFromVersion={compareFromVersion}
      anchor={anchor}
      requestSeq={requestSeq}
      hostId={hostId}
      surface="sidebar"
      onBack={() => artifactsStore.openLibrary(targetId)}
      onDeleted={(deletedId) => artifactsStore.clearActive(deletedId)}
      t={t}
    />
  );
}
