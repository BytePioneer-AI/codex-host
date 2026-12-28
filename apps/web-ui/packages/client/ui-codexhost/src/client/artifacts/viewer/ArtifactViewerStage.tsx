/** Stage body and non-reflowing overlay right drawer (History / Annotations) with presence exit. */
import { useRef, type ReactNode } from "react";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
  ArtifactDetail,
  ArtifactDiffResult,
  ArtifactVersionSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Skeleton,
  usePresenceExit,
  type MermaidImage,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { MarkdownHeading } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import {
  artifactsStore,
  type ArtifactAskTarget,
  type ArtifactViewerMode,
} from "../artifacts-store.ts";
import { artifactCommentsStore } from "../annotations/artifact-comments-store.ts";
import { ArtifactCommentsDrawer } from "../annotations/ArtifactCommentsDrawer.tsx";
import { VersionHistoryDrawer } from "../history/VersionHistoryDrawer.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactDiagramView } from "./ArtifactDiagramView.tsx";
import type { ConflictState } from "./ArtifactDocumentEditor.tsx";
import { ArtifactDocumentView } from "./ArtifactDocumentView.tsx";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
import { ArtifactWebView } from "./ArtifactWebView.tsx";
import css from "./ArtifactViewer.module.css";

const DRAWER_EXIT_MS = 150;

export interface ArtifactViewerStageProps {
  readonly artifactId: string;
  readonly hostId?: string | undefined;
  readonly detail: ArtifactDetail | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly containerWidth: number;
  readonly canSplitEdit: boolean;
  readonly activeVersion: number;
  readonly headVersion: number;
  readonly isDeleted: boolean;
  readonly entryMediaType?: string | undefined;
  readonly content: string;
  readonly headings: readonly MarkdownHeading[];
  readonly anchor?: string | undefined;
  readonly requestSeq: number;
  readonly outlineOpen: boolean;
  readonly onCloseOutline: () => void;
  readonly diff: ArtifactDiffResult | null;
  readonly diffLoading: boolean;
  readonly compareFrom: number;
  readonly compareTo: number;
  readonly draft: string;
  readonly isDirty: boolean;
  readonly saving: boolean;
  readonly conflict: ConflictState | null;
  readonly onDraftChange: (next: string) => void;
  readonly onSave: (overrideVersion?: number) => void;
  readonly onCancelEdit: () => void;
  readonly versions: readonly ArtifactVersionSummary[];
  readonly versionsLoading: boolean;
  readonly restoringVersion: number | null;
  readonly onSelectVersion: (v: number) => void;
  readonly onCompareVersion: (from: number, to: number) => void;
  readonly onRestoreVersion: (v: number) => void;
  readonly comments: readonly ArtifactCommentRecord[];
  readonly commentsLoading: boolean;
  readonly selectedCommentId: string | null;
  readonly originThreadId?: string | null | undefined;
  readonly projectPath?: string | null | undefined;
  readonly pendingDraftCount: number;
  readonly sendingDrafts: boolean;
  readonly onSendDrafts: (target: ArtifactAskTarget, extraPrompt?: string) => Promise<boolean>;
  readonly onSelectComment: (id: string) => void;
  readonly onCreateComment: (anchor: ArtifactCommentAnchor, body: string) => Promise<void>;
  readonly activeRightRail: "history" | "comments" | null;
  readonly onCloseHistory: () => void;
  readonly onCloseComments: () => void;
  readonly onRenderedImageChange: (image: MermaidImage | null) => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactViewerStage({
  artifactId,
  hostId,
  detail,
  loading,
  loadError,
  mode,
  layoutTier,
  containerWidth,
  canSplitEdit,
  activeVersion,
  headVersion,
  isDeleted,
  entryMediaType,
  content,
  headings,
  anchor,
  requestSeq,
  outlineOpen,
  onCloseOutline,
  diff,
  diffLoading,
  compareFrom,
  compareTo,
  draft,
  isDirty,
  saving,
  conflict,
  onDraftChange,
  onSave,
  onCancelEdit,
  versions,
  versionsLoading,
  restoringVersion,
  onSelectVersion,
  onCompareVersion,
  onRestoreVersion,
  comments,
  commentsLoading,
  selectedCommentId,
  originThreadId,
  projectPath,
  pendingDraftCount,
  sendingDrafts,
  onSendDrafts,
  onSelectComment,
  onCreateComment,
  activeRightRail,
  onCloseHistory,
  onCloseComments,
  onRenderedImageChange,
  onNotify,
  t,
}: ArtifactViewerStageProps): ReactNode {
  const lastRailRef = useRef<"history" | "comments" | null>(activeRightRail);
  if (activeRightRail !== null) lastRailRef.current = activeRightRail;
  const railPresence = usePresenceExit(activeRightRail !== null, DRAWER_EXIT_MS);
  const renderedRail = activeRightRail ?? lastRailRef.current;

  const isStaleVersion = detail !== null && loading;
  const stageKey =
    detail !== null ? `${detail.artifact.id}:${detail.artifact.kind}:${mode}` : "empty";

  return (
    <div className={css.body} aria-busy={loading || undefined}>
      <div className={css.stageSlot}>
        {loading && detail === null ? (
          <div className={css.loadingWrap}>
            <Skeleton height={28} />
            <Skeleton height={16} />
            <Skeleton height={140} />
          </div>
        ) : loadError !== null ? (
          <div className={css.stateBox}>
            <p className={css.stateTitle}>{loadError}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => artifactsStore.notifyMutation(artifactId, hostId)}
            >
              {t("action.refresh")}
            </Button>
          </div>
        ) : (
          <div
            key={stageKey}
            className={css.stageContent}
            data-transitioning={isStaleVersion ? "true" : undefined}
          >
            {detail !== null && detail.artifact.kind === "document" ? (
              <ArtifactDocumentView
                artifactId={artifactId}
                mode={mode}
                layoutTier={layoutTier}
                containerWidth={containerWidth}
                canSplitEdit={canSplitEdit}
                title={detail.artifact.title}
                activeVersion={activeVersion}
                authorKind={detail.version.authorKind}
                projectPath={detail.artifact.projectPath}
                updatedAt={detail.version.createdAt || detail.artifact.updatedAt}
                content={content}
                entryPath={detail.artifact.entryPath}
                headings={headings}
                comments={comments}
                selectedCommentId={selectedCommentId}
                onSelectComment={onSelectComment}
                originThreadId={originThreadId ?? detail.artifact.originThreadId}
                pendingDraftCount={pendingDraftCount}
                onSendPendingDrafts={onSendDrafts}
                anchor={anchor}
                anchorSeq={requestSeq}
                outlineOpen={outlineOpen}
                onCloseOutline={onCloseOutline}
                diff={diff}
                diffLoading={diffLoading}
                compareFromVersion={compareFrom}
                compareToVersion={compareTo}
                draft={draft}
                isDirty={isDirty}
                saving={saving}
                conflict={conflict}
                onDraftChange={onDraftChange}
                onSave={onSave}
                onCancelEdit={onCancelEdit}
                onNotify={onNotify}
                isDeleted={isDeleted}
                onCreateTextComment={onCreateComment}
                t={t}
              />
            ) : detail !== null && detail.artifact.kind === "diagram" ? (
              <ArtifactDiagramView
                artifactId={artifactId}
                title={detail.artifact.title}
                version={activeVersion}
                entryPath={detail.artifact.entryPath}
                mediaType={entryMediaType}
                content={content}
                mode={mode}
                compareFromVersion={compareFrom}
                compareToVersion={compareTo}
                hostId={hostId}
                isDeleted={isDeleted}
                comments={comments}
                selectedCommentId={selectedCommentId}
                onSelectComment={onSelectComment}
                onCreateComment={onCreateComment}
                onRenderedImageChange={onRenderedImageChange}
                onNotify={onNotify}
                t={t}
              />
            ) : detail !== null && detail.artifact.kind === "web" ? (
              <ArtifactWebView
                artifactId={artifactId}
                title={detail.artifact.title}
                version={activeVersion}
                entryPath={detail.artifact.entryPath}
                mode={mode}
                compareFromVersion={compareFrom}
                compareToVersion={compareTo}
                hostId={hostId}
                isDeleted={isDeleted}
                comments={comments}
                selectedCommentId={selectedCommentId}
                onSelectComment={onSelectComment}
                onCreateComment={onCreateComment}
                onNotify={onNotify}
                t={t}
              />
            ) : (
              <div className={css.stateBox}>
                <p className={css.stateHint}>{t("unsupported.kind")}</p>
              </div>
            )}
          </div>
        )}
      </div>

      {railPresence.mounted && renderedRail !== null && (
        <div
          className={css.drawerSlot}
          data-leaving={railPresence.leaving ? "true" : undefined}
          inert={railPresence.leaving || undefined}
        >
          {renderedRail === "history" ? (
            <VersionHistoryDrawer
              versions={versions}
              loading={versionsLoading}
              headVersion={headVersion}
              activeVersion={activeVersion}
              restoringVersion={restoringVersion}
              surface="rail"
              onSelectVersion={onSelectVersion}
              onCompareVersion={onCompareVersion}
              onRestoreVersion={onRestoreVersion}
              onClose={onCloseHistory}
              t={t}
            />
          ) : (
            <ArtifactCommentsDrawer
              key={artifactId}
              comments={comments}
              loading={commentsLoading}
              isDeleted={isDeleted}
              selectedCommentId={selectedCommentId}
              surface="rail"
              originThreadId={originThreadId ?? detail?.artifact.originThreadId}
              projectPath={projectPath ?? detail?.artifact.projectPath}
              sendingDrafts={sendingDrafts}
              onSendDrafts={async (target) => {
                await onSendDrafts(target);
              }}
              onSelectComment={onSelectComment}
              onCreateGeneral={onCreateComment}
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
          )}
        </div>
      )}
    </div>
  );
}
