/** Unified full-bleed ArtifactViewer shell for document, diagram, and web artifacts. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RotateLeft01Icon } from "@hugeicons/core-free-icons";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ArtifactCommentAnchor, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { Button, Toast, UiIcon, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import { extractMarkdownHeadings } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import {
  artifactCommentsStore,
  useArtifactComments,
} from "../annotations/artifact-comments-store.ts";
import { matchesSessionId, resolveOriginSession } from "../session-binding.ts";
import { useArtifactExport } from "../share/use-artifact-export.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactViewerBar } from "./ArtifactViewerBar.tsx";
import { ArtifactViewerOverlays } from "./ArtifactViewerOverlays.tsx";
import { ArtifactViewerStage } from "./ArtifactViewerStage.tsx";
import { WorkspaceSyncBar } from "./WorkspaceSyncBar.tsx";
import { useArtifactViewerChrome } from "./use-artifact-viewer-chrome.ts";
import { useArtifactViewer } from "./use-artifact-viewer.ts";
import css from "./ArtifactViewer.module.css";

export interface ArtifactViewerProps {
  readonly artifactId: string;
  readonly initialVersion?: number | undefined;
  readonly initialMode?: ArtifactViewerMode | undefined;
  readonly initialCompareFromVersion?: number | undefined;
  readonly anchor?: string | undefined;
  readonly requestSeq?: number | undefined;
  readonly hostId?: string | undefined;
  readonly surface: "sidebar" | "main" | "sheet";
  readonly currentSessionId?: string | undefined;
  readonly sessionsById?: SessionListState["byId"] | undefined;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
  readonly switcherItems?: readonly ArtifactSummary[] | undefined;
  readonly onSwitchArtifact?: ((artifactId: string) => void) | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onDeleted?: ((artifactId: string) => void) | undefined;
  readonly t: ArtifactsTranslate;
}

interface ToastState {
  readonly id: number;
  readonly text: string;
  readonly tone?: "success" | undefined;
}

export function ArtifactViewer({
  artifactId,
  initialVersion,
  initialMode,
  initialCompareFromVersion,
  anchor,
  requestSeq = 0,
  hostId,
  surface,
  currentSessionId,
  sessionsById,
  onOpenOriginSession,
  switcherItems,
  onSwitchArtifact,
  onBack,
  onDeleted,
  t,
}: ArtifactViewerProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const [diagramImage, setDiagramImage] = useState<MermaidImage | null>(null);
  const [bindWorkspaceOpen, setBindWorkspaceOpen] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const [leaveAck, setLeaveAck] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const notify = useCallback((text: string, tone?: "success") => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, text, ...(tone !== undefined ? { tone } : {}) });
  }, []);

  const state = useArtifactViewer({
    artifactId,
    initialVersion,
    initialMode,
    initialCompareFromVersion,
    requestSeq,
    hostId,
    onDeleted,
    onNotify: notify,
    t,
  });

  const { comments, loading: commentsLoading } = useArtifactComments(artifactId, hostId);

  useEffect(() => {
    setDiagramImage(null);
    setBindWorkspaceOpen(false);
  }, [artifactId, requestSeq]);

  const headings = useMemo(
    () =>
      state.detail?.artifact.kind === "document" ? extractMarkdownHeadings(state.content) : [],
    [state.content, state.detail?.artifact.kind],
  );

  const activeVersion = state.detail?.version.version ?? state.selectedVersion ?? 1;
  const headVersion = state.detail?.artifact.headVersion ?? activeVersion;
  const isHistorical = state.detail !== null && activeVersion < headVersion;
  const isDeleted =
    state.detail?.artifact.deletedAt !== null && state.detail?.artifact.deletedAt !== undefined;
  const isDirty = state.mode === "edit" && state.draft !== state.content;
  const canEdit = state.detail?.artifact.kind === "document" && !isHistorical && !isDeleted;
  const entryMediaType = state.detail?.files.find(
    (f) => f.path === state.detail?.artifact.entryPath,
  )?.mediaType;

  const guardUnsaved = useCallback(
    (action: () => void) => {
      if (!isDirty) {
        action();
        return;
      }
      setLeaveAck(false);
      setPendingLeaveAction(() => action);
    },
    [isDirty],
  );

  const chromeRef = useRef<{
    setOutlineOpen: (v: boolean) => void;
    setHistoryOpen: (v: boolean) => void;
    layoutTier: string;
  }>({
    setOutlineOpen: () => {},
    setHistoryOpen: () => {},
    layoutTier: "medium",
  });

  const handleModeChange = useCallback(
    (nextMode: ArtifactViewerMode) => {
      if (nextMode === state.mode) return;
      guardUnsaved(() => {
        if (nextMode === "edit") {
          state.setDraft(state.content);
          state.setConflict(null);
          chromeRef.current.setOutlineOpen(false);
        } else if (nextMode === "compare") {
          const targetTo = activeVersion > 1 ? activeVersion : headVersion;
          state.setCompareTo(targetTo);
          state.setCompareFrom(Math.max(1, targetTo - 1));
        }
        state.setMode(nextMode);
      });
    },
    [activeVersion, guardUnsaved, headVersion, state],
  );

  const chrome = useArtifactViewerChrome({
    rootRef,
    surface,
    artifactId,
    requestSeq,
    mode: state.mode,
    canEdit,
    onEnterEdit: () => handleModeChange("edit"),
  });
  chromeRef.current = chrome;

  const handleSelectVersion = useCallback(
    (version: number) => {
      guardUnsaved(() => {
        state.setSelectedVersion(version === headVersion ? undefined : version);
        state.setConflict(null);
        if (state.mode === "edit") state.setMode("read");
      });
    },
    [guardUnsaved, headVersion, state],
  );

  const handleCompareVersion = useCallback(
    (from: number, to: number) => {
      guardUnsaved(() => {
        state.setCompareFrom(from);
        state.setCompareTo(to);
        state.setMode("compare");
        if (chrome.layoutTier !== "wide") chrome.setHistoryOpen(false);
      });
    },
    [chrome, guardUnsaved, state],
  );

  const exportApi = useArtifactExport({
    artifactId,
    title: state.detail?.artifact.title ?? artifactId,
    version: activeVersion,
    content:
      state.detail?.artifact.kind === "document" || state.detail?.artifact.kind === "diagram"
        ? state.content
        : null,
    diagramImage,
    hostId,
    onNotify: notify,
    labels: {
      copiedMarkdown: t("toast.copiedMarkdown"),
      exported: t("toast.exported"),
      exportFailed: t("toast.exportFailed"),
    },
  });

  const handleCreateComment = useCallback(
    async (commentAnchor: ArtifactCommentAnchor, body: string) => {
      try {
        const created = await artifactCommentsStore.createDraft({
          artifactId,
          anchorVersion: activeVersion,
          anchor: commentAnchor,
          body,
          hostId,
        });
        chrome.setSelectedCommentId(created.id);
        notify(t("annotations.createdToast"), "success");
      } catch {
        notify(t("annotations.actionFailed"));
      }
    },
    [activeVersion, artifactId, chrome, hostId, notify, t],
  );

  const activeRightRail =
    chrome.layoutTier !== "narrow" && state.detail !== null
      ? chrome.historyOpen
        ? "history"
        : chrome.commentsOpen
          ? "comments"
          : null
      : null;

  const originSession = useMemo(() => {
    const originThreadId = state.detail?.artifact.originThreadId;
    if (!originThreadId || sessionsById === undefined || onOpenOriginSession === undefined) {
      return null;
    }
    const resolved = resolveOriginSession(originThreadId, sessionsById, hostId);
    if (resolved.status !== "alive") return null;
    if (
      surface === "sidebar" &&
      currentSessionId !== undefined &&
      matchesSessionId(currentSessionId, originThreadId, hostId)
    ) {
      return null;
    }
    return resolved;
  }, [
    currentSessionId,
    hostId,
    onOpenOriginSession,
    sessionsById,
    state.detail?.artifact.originThreadId,
    surface,
  ]);

  return (
    <div
      ref={rootRef}
      className={css.root}
      data-artifact-viewer={artifactId}
      data-artifact-layout={chrome.layoutTier}
      tabIndex={-1}
    >
      {state.detail !== null && (
        <ArtifactViewerBar
          artifactId={artifactId}
          title={state.detail.artifact.title}
          kind={state.detail.artifact.kind}
          entryPath={state.detail.artifact.entryPath}
          projectPath={state.detail.artifact.projectPath}
          activeVersion={activeVersion}
          headVersion={headVersion}
          compareFromVersion={state.compareFrom}
          compareToVersion={state.compareTo}
          versions={state.versions}
          switcherItems={switcherItems}
          mode={state.mode}
          layoutTier={chrome.layoutTier}
          surface={surface}
          isDeleted={isDeleted}
          canEdit={canEdit}
          showOutlineToggle={state.mode === "read" && headings.length >= 2}
          outlineOpen={chrome.outlineOpen}
          historyOpen={chrome.historyOpen}
          commentsOpen={chrome.commentsOpen}
          commentsCount={comments.filter((c) => c.status !== "resolved").length}
          shareOpen={chrome.shareOpen}
          exporting={exportApi.exporting}
          showBindWorkspace={
            state.detail.artifact.kind === "document" &&
            state.detail.artifact.workspaceSyncPath === null
          }
          showBack={onBack !== undefined}
          onBack={onBack !== undefined ? () => guardUnsaved(onBack) : undefined}
          originSessionTitle={
            originSession !== null ? originSession.title || t("library.untitledSession") : undefined
          }
          onOpenOriginSession={
            originSession !== null && onOpenOriginSession !== undefined
              ? () => guardUnsaved(() => onOpenOriginSession(originSession.sessionId))
              : undefined
          }
          onSwitchArtifact={
            onSwitchArtifact !== undefined
              ? (nextId) => guardUnsaved(() => onSwitchArtifact(nextId))
              : undefined
          }
          onModeChange={handleModeChange}
          onSelectVersion={handleSelectVersion}
          onChangeCompareVersions={(from, to) => {
            state.setCompareFrom(from);
            state.setCompareTo(to);
          }}
          onRename={state.handleRename}
          onToggleOutline={() => chrome.toggleDrawer("outline")}
          onToggleHistory={() => chrome.toggleDrawer("history")}
          onToggleComments={() => chrome.toggleDrawer("comments")}
          onToggleShare={(el) => {
            chrome.setShareAnchorEl(el);
            chrome.setShareOpen((prev) => !prev);
          }}
          onBindWorkspace={() => setBindWorkspaceOpen(true)}
          onExportDocx={() => void exportApi.exportDocx()}
          onExportPdf={() => void exportApi.exportPdf()}
          onExportMarkdown={() => void exportApi.exportMarkdown()}
          onCopyMarkdown={() => void exportApi.copyMarkdown()}
          onExportHtml={() => void exportApi.exportHtml()}
          onExportZip={() => void exportApi.exportZip()}
          onExportDiagramMmd={() => void exportApi.exportDiagramMmd()}
          onExportDiagramSvg={() => void exportApi.exportDiagramSvg()}
          onExportDiagramPng={() => void exportApi.exportDiagramPng()}
          onDelete={() => void state.handleDelete()}
          t={t}
        />
      )}

      {isHistorical && state.mode !== "compare" && (
        <div className={css.historicalStrip} role="status" data-artifact-historical-banner="">
          <div className={css.historicalLead}>
            <span className={css.historicalDot} aria-hidden="true" />
            <span className={css.historicalText}>
              {t("historical.banner", { version: activeVersion })}
            </span>
          </div>
          <div className={css.historicalActions}>
            <Button variant="ghost" size="sm" onClick={() => handleSelectVersion(headVersion)}>
              {t("action.returnLatest")}
            </Button>
            {!isDeleted && (
              <Button
                variant="tinted"
                size="sm"
                disabled={state.restoringVersion !== null}
                icon={<UiIcon icon={RotateLeft01Icon} size={13} />}
                onClick={() => void state.handleRestoreVersion(activeVersion)}
              >
                {t("action.restoreAsNew")}
              </Button>
            )}
          </div>
        </div>
      )}

      {state.detail !== null && state.detail.artifact.kind === "document" && !isDeleted && (
        <WorkspaceSyncBar
          artifactId={artifactId}
          title={state.detail.artifact.title}
          headVersion={headVersion}
          workspaceSyncPath={state.detail.artifact.workspaceSyncPath}
          bindModalOpen={bindWorkspaceOpen}
          onBindModalOpenChange={setBindWorkspaceOpen}
          hostId={hostId}
          onSynced={() => artifactsStore.notifyMutation(artifactId, hostId)}
          onNotify={notify}
          t={t}
        />
      )}

      <ArtifactViewerStage
        artifactId={artifactId}
        hostId={hostId}
        detail={state.detail}
        loading={state.loading}
        loadError={state.loadError}
        mode={state.mode}
        layoutTier={chrome.layoutTier}
        containerWidth={chrome.containerWidth}
        canSplitEdit={chrome.canSplitEdit}
        activeVersion={activeVersion}
        headVersion={headVersion}
        isDeleted={isDeleted}
        entryMediaType={entryMediaType}
        content={state.content}
        headings={headings}
        anchor={anchor}
        requestSeq={requestSeq}
        outlineOpen={chrome.outlineOpen}
        onCloseOutline={() => chrome.setOutlineOpen(false)}
        diff={state.diff}
        diffLoading={state.diffLoading}
        compareFrom={state.compareFrom}
        compareTo={state.compareTo}
        draft={state.draft}
        isDirty={isDirty}
        saving={state.saving}
        conflict={state.conflict}
        onDraftChange={state.setDraft}
        onSave={(overrideVersion) => void state.handleSave(overrideVersion)}
        onCancelEdit={() => handleModeChange("read")}
        versions={state.versions}
        versionsLoading={state.versionsLoading}
        restoringVersion={state.restoringVersion}
        onSelectVersion={handleSelectVersion}
        onCompareVersion={handleCompareVersion}
        onRestoreVersion={(v) => void state.handleRestoreVersion(v)}
        comments={comments}
        commentsLoading={commentsLoading}
        selectedCommentId={chrome.selectedCommentId}
        onSelectComment={chrome.openCommentInDrawer}
        onCreateComment={handleCreateComment}
        activeRightRail={activeRightRail}
        onCloseHistory={() => chrome.setHistoryOpen(false)}
        onCloseComments={() => chrome.setCommentsOpen(false)}
        onRenderedImageChange={setDiagramImage}
        onNotify={notify}
        t={t}
      />

      <ArtifactViewerOverlays
        artifactId={artifactId}
        detail={state.detail}
        hostId={hostId}
        layoutTier={chrome.layoutTier}
        activeVersion={activeVersion}
        headVersion={headVersion}
        isDeleted={isDeleted}
        versions={state.versions}
        versionsLoading={state.versionsLoading}
        restoringVersion={state.restoringVersion}
        historyOpen={chrome.historyOpen}
        onCloseHistory={() => chrome.setHistoryOpen(false)}
        onSelectVersion={handleSelectVersion}
        onCompareVersion={handleCompareVersion}
        onRestoreVersion={state.handleRestoreVersion}
        comments={comments}
        commentsLoading={commentsLoading}
        commentsOpen={chrome.commentsOpen}
        selectedCommentId={chrome.selectedCommentId}
        onCloseComments={() => chrome.setCommentsOpen(false)}
        onCreateComment={handleCreateComment}
        shareOpen={chrome.shareOpen}
        shareAnchorEl={chrome.shareAnchorEl}
        onCloseShare={() => chrome.setShareOpen(false)}
        leaveOpen={pendingLeaveAction !== null}
        leaveAck={leaveAck}
        onLeaveAckChange={setLeaveAck}
        onCancelLeave={() => {
          setPendingLeaveAction(null);
          setLeaveAck(false);
        }}
        onConfirmLeave={() => {
          const action = pendingLeaveAction;
          setPendingLeaveAction(null);
          setLeaveAck(false);
          state.setConflict(null);
          state.setDraft(state.content);
          action?.();
        }}
        onNotify={notify}
        t={t}
      />

      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone={toast.tone} onDone={() => setToast(null)} />
      )}
    </div>
  );
}
