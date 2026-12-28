/** Right-sidebar tab body and title chip strictly isolated per session via `tab.navigation?.params`. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { File02Icon } from "@hugeicons/core-free-icons";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import {
  parseArtifactSessionIdentity,
  resolveSidebarTabTarget,
  type ArtifactSidebarTabParams,
} from "../session-binding.ts";
import { useSessionArtifacts } from "../use-session-artifacts.ts";
import { ArtifactViewer } from "./ArtifactViewer.tsx";
import { SessionArtifactsPane } from "./SessionArtifactsPane.tsx";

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

type ArtifactTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  PropsLocale<"codexhostArtifacts">;

type ArtifactTabBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  InjectFace<ArtifactTabBodyInjected> &
  PropsLocale<"codexhostArtifacts">;

const EMPTY_SESSIONS_STATE: SessionListState = {
  ids: [],
  byId: {},
  phase: "ready",
  projectionsBySession: {},
};

const noopSubscribe = (): (() => void) => () => {};
const getEmptySessions = (): SessionListState => EMPTY_SESSIONS_STATE;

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

export function ArtifactTabBody({
  sessionId,
  useTabInfo,
  sessionsList,
  onOpenOriginSession,
  t,
}: ArtifactTabBodyProps): ReactNode {
  const { tab } = useTabInfo();
  const snap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  const sessionsState = useSyncExternalStore(
    sessionsList ? sessionsList.subscribe : noopSubscribe,
    sessionsList ? sessionsList.getSnapshot : getEmptySessions,
    sessionsList ? sessionsList.getSnapshot : getEmptySessions,
  );

  const params = tab.navigation?.params as ArtifactSidebarTabParams | undefined;
  const target = resolveSidebarTabTarget(params, snap.active, tab.navigation?.revision ?? 0);

  const sessionIdStr = String(sessionId);
  const sessionIdentity = parseArtifactSessionIdentity(sessionIdStr);
  const sessionSummary = sessionsState.byId[sessionId as SessionId];
  const projectPath = sessionSummary?.cwd?.trim() || undefined;

  const { items: sessionArtifacts } = useSessionArtifacts({
    scope: "session",
    sessionId: sessionIdStr,
    enabled: true,
  });

  const navigateTab = useCallback(
    (nextParams: ArtifactSidebarTabParams) => {
      tab.actions.openTab(ARTIFACTS_TAB_KIND, { replaceTab: true, params: nextParams });
    },
    [tab.actions],
  );

  if (target === null) {
    return (
      <SessionArtifactsPane
        sessionId={sessionIdStr}
        projectPath={projectPath}
        onSelectArtifact={(item) =>
          navigateTab({
            artifactId: item.id,
            ...(sessionIdentity.hostId !== undefined ? { hostId: sessionIdentity.hostId } : {}),
            mode: "read",
          })
        }
        onOpenLibrary={() => artifactsStore.openLibrary()}
        t={t}
      />
    );
  }

  return (
    <ArtifactViewer
      artifactId={target.artifactId}
      initialVersion={target.version}
      initialMode={target.mode}
      initialCompareFromVersion={target.compareFromVersion}
      anchor={target.anchor}
      requestSeq={target.requestSeq}
      hostId={target.hostId}
      surface="sidebar"
      currentSessionId={sessionIdStr}
      sessionsById={sessionsState.byId}
      onOpenOriginSession={onOpenOriginSession}
      switcherItems={sessionArtifacts}
      onSwitchArtifact={(nextId) =>
        navigateTab({
          artifactId: nextId,
          ...(target.hostId !== undefined
            ? { hostId: target.hostId }
            : sessionIdentity.hostId !== undefined
              ? { hostId: sessionIdentity.hostId }
              : {}),
          mode: "read",
        })
      }
      onBack={() => {
        navigateTab({});
        artifactsStore.clearActive(target.artifactId);
      }}
      onDeleted={(deletedId) => {
        navigateTab({});
        artifactsStore.clearActive(deletedId);
      }}
      t={t}
    />
  );
}
