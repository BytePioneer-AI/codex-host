/** Narrow BottomSheets, Share popover, and unsaved-edits confirmation overlays for ArtifactViewer. */
import type { ReactNode } from "react";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
  ArtifactDetail,
  ArtifactVersionSummary,
} from "@codexhost/shared-contracts/artifacts";
import { BottomSheet, RiskConfirmation } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactAskTarget } from "../artifacts-store.ts";
import { artifactCommentsStore } from "../annotations/artifact-comments-store.ts";
import { ArtifactCommentsDrawer } from "../annotations/ArtifactCommentsDrawer.tsx";
import { VersionHistoryDrawer } from "../history/VersionHistoryDrawer.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { ShareArtifactPopover } from "../share/ShareArtifactPopover.tsx";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";

export interface ArtifactViewerOverlaysProps {
  readonly artifactId: string;
  readonly detail: ArtifactDetail | null;
  readonly hostId?: string | undefined;
  readonly layoutTier: ViewerLayoutTier;
  readonly activeVersion: number;
  readonly headVersion: number;
  readonly isDeleted: boolean;
  readonly versions: readonly ArtifactVersionSummary[];
  readonly versionsLoading: boolean;
  readonly restoringVersion: number | null;
  readonly historyOpen: boolean;
  readonly onCloseHistory: () => void;
  readonly onSelectVersion: (version: number) => void;
  readonly onCompareVersion: (from: number, to: number) => void;
  readonly onRestoreVersion: (version: number) => Promise<boolean>;
  readonly comments: readonly ArtifactCommentRecord[];
  readonly commentsLoading: boolean;
  readonly commentsOpen: boolean;
  readonly selectedCommentId: string | null;
  readonly originThreadId?: string | null | undefined;
  readonly projectPath?: string | null | undefined;
  readonly sendingDrafts: boolean;
  readonly onSendDrafts: (target: ArtifactAskTarget, extraPrompt?: string) => Promise<boolean>;
  readonly onSelectComment: (commentId: string) => void;
  readonly onCloseComments: () => void;
  readonly onCreateComment: (anchor: ArtifactCommentAnchor, body: string) => Promise<void>;
  readonly onCreateAndSendComment: (
    anchor: ArtifactCommentAnchor,
    body: string,
    target?: ArtifactAskTarget,
  ) => Promise<void>;
  readonly shareOpen: boolean;
  readonly shareAnchorEl: HTMLElement | null;
  readonly onCloseShare: () => void;
  readonly leaveOpen: boolean;
  readonly leaveAck: boolean;
  readonly onLeaveAckChange: (ack: boolean) => void;
  readonly onCancelLeave: () => void;
  readonly onConfirmLeave: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactViewerOverlays({
  artifactId,
  detail,
  hostId,
  layoutTier,
  activeVersion,
  headVersion,
  isDeleted,
  versions,
  versionsLoading,
  restoringVersion,
  historyOpen,
  onCloseHistory,
  onSelectVersion,
  onCompareVersion,
  onRestoreVersion,
  comments,
  commentsLoading,
  commentsOpen,
  selectedCommentId,
  originThreadId,
  projectPath,
  sendingDrafts,
  onSendDrafts,
  onSelectComment,
  onCloseComments,
  onCreateComment,
  onCreateAndSendComment,
  shareOpen,
  shareAnchorEl,
  onCloseShare,
  leaveOpen,
  leaveAck,
  onLeaveAckChange,
  onCancelLeave,
  onConfirmLeave,
  onNotify,
  t,
}: ArtifactViewerOverlaysProps): ReactNode {
  return (
    <>
      {layoutTier === "narrow" && detail !== null && (
        <BottomSheet
          open={historyOpen}
          title={t("history.title")}
          onClose={onCloseHistory}
          dataSheet="artifact-history"
        >
          <VersionHistoryDrawer
            versions={versions}
            loading={versionsLoading}
            headVersion={headVersion}
            activeVersion={activeVersion}
            restoringVersion={restoringVersion}
            surface="sheet"
            onSelectVersion={(v) => {
              onSelectVersion(v);
              onCloseHistory();
            }}
            onCompareVersion={onCompareVersion}
            onRestoreVersion={(v) => {
              void onRestoreVersion(v).then((ok) => {
                if (ok) onCloseHistory();
              });
            }}
            onClose={onCloseHistory}
            t={t}
          />
        </BottomSheet>
      )}

      {layoutTier === "narrow" && detail !== null && (
        <BottomSheet
          open={commentsOpen}
          title={t("annotations.title")}
          onClose={onCloseComments}
          dataSheet="artifact-comments"
        >
          <ArtifactCommentsDrawer
            key={artifactId}
            comments={comments}
            loading={commentsLoading}
            isDeleted={isDeleted}
            selectedCommentId={selectedCommentId}
            surface="sheet"
            originThreadId={originThreadId ?? detail.artifact.originThreadId}
            projectPath={projectPath ?? detail.artifact.projectPath}
            sendingDrafts={sendingDrafts}
            onSendDrafts={async (target) => {
              await onSendDrafts(target);
            }}
            onSelectComment={onSelectComment}
            onCreateGeneral={onCreateComment}
            onCreateAndSendGeneral={onCreateAndSendComment}
            onUpdateDraft={(id, body) =>
              artifactCommentsStore.updateDraft(id, body, hostId).then(() => undefined)
            }
            onDeleteDraft={(id) => artifactCommentsStore.deleteDraft(id, artifactId, hostId)}
            onReply={(id, body) =>
              artifactCommentsStore.reply(id, body, hostId).then(() => undefined)
            }
            onToggleResolve={(id, resolved) =>
              artifactCommentsStore.resolve(id, resolved, hostId).then(() => undefined)
            }
            onClose={onCloseComments}
            t={t}
          />
        </BottomSheet>
      )}

      {detail !== null && (
        <ShareArtifactPopover
          open={shareOpen}
          anchorEl={shareAnchorEl}
          layoutTier={layoutTier}
          artifactId={artifactId}
          artifactTitle={detail.artifact.title}
          headVersion={headVersion}
          fileCount={detail.artifact.fileCount}
          totalBytes={detail.artifact.totalBytes}
          hostId={hostId}
          onClose={onCloseShare}
          onNotify={onNotify}
          t={t}
        />
      )}

      <RiskConfirmation
        open={leaveOpen}
        title={t("editor.unsavedTitle")}
        description={t("editor.unsavedDescription")}
        acknowledgeLabel={t("editor.unsavedAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("editor.unsavedConfirm")}
        acknowledged={leaveAck}
        onAcknowledgedChange={onLeaveAckChange}
        onCancel={onCancelLeave}
        onConfirm={onConfirmLeave}
      />
    </>
  );
}
