/** Full-screen BottomSheet overlay hosting ArtifactViewer on narrow/mobile viewports (< 460px). */
import { useSyncExternalStore, type ReactNode } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { BottomSheet } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts-store.ts";
import { ArtifactViewer } from "./ArtifactViewer.tsx";
import css from "./ArtifactViewer.module.css";

export interface ArtifactMobileSheetInjected {
  readonly sessionsList?: HostObservable<SessionListState> | undefined;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
}

type ArtifactMobileSheetProps = InjectFace<ArtifactMobileSheetInjected> &
  PropsLocale<"codexhostArtifacts">;

const EMPTY_SESSIONS_STATE: SessionListState = {
  ids: [],
  byId: {},
  phase: "ready",
  projectionsBySession: {},
};

const noopSubscribe = (): (() => void) => () => {};
const getEmptySessions = (): SessionListState => EMPTY_SESSIONS_STATE;

export function ArtifactMobileSheet({
  sessionsList,
  onOpenOriginSession,
  t,
}: ArtifactMobileSheetProps): ReactNode {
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
  const active = snap.active;
  const open = snap.mobileSheetOpen && active !== null;

  return (
    <BottomSheet
      open={open}
      title={t("tab.title")}
      onClose={() => artifactsStore.closeMobileSheet()}
      className={css.sheetRoot}
      bodyClassName={css.sheetBody}
      dataSheet="artifact-viewer"
    >
      {active !== null && (
        <ArtifactViewer
          artifactId={active.artifactId}
          initialVersion={active.version}
          initialMode={active.mode}
          initialCompareFromVersion={active.compareFromVersion}
          anchor={active.anchor}
          requestSeq={active.requestSeq}
          hostId={active.hostId}
          surface="sheet"
          sessionsById={sessionsState.byId}
          onOpenOriginSession={
            onOpenOriginSession !== undefined
              ? (sessionId) => {
                  artifactsStore.closeMobileSheet();
                  onOpenOriginSession(sessionId);
                }
              : undefined
          }
          onBack={() => artifactsStore.closeMobileSheet()}
          onDeleted={(deletedId) => artifactsStore.clearActive(deletedId)}
          t={t}
        />
      )}
    </BottomSheet>
  );
}
