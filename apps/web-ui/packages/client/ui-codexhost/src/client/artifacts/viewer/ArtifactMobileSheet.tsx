/** Full-screen BottomSheet overlay hosting ArtifactViewer on narrow/mobile viewports (< 460px). */
import { useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { BottomSheet } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts-store.ts";
import { ArtifactViewer } from "./ArtifactViewer.tsx";
import css from "./ArtifactViewer.module.css";

type ArtifactMobileSheetProps = PropsLocale<"codexhostArtifacts">;

export function ArtifactMobileSheet({ t }: ArtifactMobileSheetProps): ReactNode {
  const snap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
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
          onBack={() => artifactsStore.closeMobileSheet()}
          onDeleted={(deletedId) => artifactsStore.clearActive(deletedId)}
          t={t}
        />
      )}
    </BottomSheet>
  );
}
