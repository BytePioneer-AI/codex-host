/** Unified full-bleed ArtifactViewer shell for document, diagram, and web artifacts. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AltArrowLeftIcon, UndoLeftIcon } from "@solar-icons/react/linear";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  formatArtifactAnnotationsBlock,
  type ArtifactAnnotationEnvelopeItem,
  type ArtifactCommentAnchor,
  type ArtifactCommentTargetScope,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Toast,
  Tooltip,
  UiIcon,
  type MermaidImage,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { extractMarkdownHeadings } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import { remoteSessionHostIdOf } from "../../groups/derive.ts";
import { canOpenArtifactLocally, syncArtifactWorkspace } from "../artifacts-api-extra.ts";
import {
  artifactsStore,
  resolveDefaultAskTarget,
  type ArtifactAskTarget,
  type ArtifactViewerMode,
} from "../artifacts-store.ts";
import {
  artifactCommentsStore,
  normalizeTargetScopeHostId,
  useArtifactComments,
} from "../annotations/artifact-comments-store.ts";
import { matchesSessionId, resolveOriginSession } from "../session-binding.ts";
import { useArtifactExport } from "../share/use-artifact-export.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactViewerBar, type ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
import { ArtifactViewerOverlays } from "./ArtifactViewerOverlays.tsx";
import { ArtifactViewerStage } from "./ArtifactViewerStage.tsx";
import { PendingDraftsBar } from "./PendingDraftsBar.tsx";
import { WorkspaceSyncBar } from "./WorkspaceSyncBar.tsx";
import { classifyDocumentEntry } from "./artifact-binary-reader.ts";
import { classifyDataEntry, isSpreadsheetFormat } from "./structured-data-parser.ts";
import { useArtifactViewerChrome } from "./use-artifact-viewer-chrome.ts";
import { shouldLoadTextContent, useArtifactViewer } from "./use-artifact-viewer.ts";
import barCss from "./ArtifactViewerBar.module.css";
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
  readonly disableWindowDrag?: boolean | undefined;
  readonly currentSessionId?: string | undefined;
  readonly sessionsById?: SessionListState["byId"] | undefined;
  readonly onOpenOriginSession?: ((sessionId: string) => void) | undefined;
  readonly switcherItems?: readonly ArtifactSummary[] | undefined;
  readonly onSwitchArtifact?: ((artifactId: string) => void) | undefined;
  readonly guardNavigationRef?: { current: ((action: () => void) => void) | null } | undefined;
  readonly leadingSlot?: ReactNode | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onDeleted?: ((artifactId: string) => void) | undefined;
  readonly t: ArtifactsTranslate;
}

export const AUTO_OPEN_COMMENTS_MIN_WIDTH = 820;

export function shouldAutoOpenCommentsOnDraft(params: {
  readonly commentsOpen: boolean;
  readonly layoutTier: ViewerLayoutTier;
  readonly containerWidth: number;
}): boolean {
  return (
    !params.commentsOpen &&
    params.layoutTier !== "narrow" &&
    params.containerWidth >= AUTO_OPEN_COMMENTS_MIN_WIDTH
  );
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
  disableWindowDrag = false,
  currentSessionId,
  sessionsById,
  onOpenOriginSession,
  switcherItems,
  onSwitchArtifact,
  guardNavigationRef,
  leadingSlot,
  onBack,
  onDeleted,
  t,
}: ArtifactViewerProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toastSeqRef = useRef(1);
  const lastToastRef = useRef<{
    readonly text: string;
    readonly tone?: "success";
    readonly at: number;
  } | null>(null);
  const sendingDraftsRef = useRef(false);
  const mountedRef = useRef(true);
  const [diagramImage, setDiagramImage] = useState<MermaidImage | null>(null);
  const [bindWorkspaceOpen, setBindWorkspaceOpen] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const [leaveAck, setLeaveAck] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [sendingDrafts, setSendingDrafts] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const notify = useCallback((text: string, tone?: "success") => {
    const now = Date.now();
    const prev = lastToastRef.current;
    if (prev !== null && prev.text === text && prev.tone === tone && now - prev.at < 250) {
      return;
    }
    lastToastRef.current = { text, ...(tone !== undefined ? { tone } : {}), at: now };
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
  }, [artifactId, hostId, requestSeq]);

  const entryMediaType = state.detail?.files.find(
    (f) => f.path === state.detail?.artifact.entryPath,
  )?.mediaType;
  const docFormat =
    state.detail?.artifact.kind === "document"
      ? classifyDocumentEntry(state.detail.artifact.entryPath, entryMediaType)
      : null;
  const isMarkdownDocument = docFormat === "markdown";

  const headings = useMemo(
    () => (isMarkdownDocument ? extractMarkdownHeadings(state.content) : []),
    [isMarkdownDocument, state.content],
  );

  const activeVersion = state.detail?.version.version ?? state.selectedVersion ?? 1;
  const headVersion = state.detail?.artifact.headVersion ?? activeVersion;
  const isHistorical = state.detail !== null && activeVersion < headVersion;
  const isDeleted =
    state.detail?.artifact.deletedAt !== null && state.detail?.artifact.deletedAt !== undefined;
  const isDirty = state.mode === "edit" && state.draft !== state.content;
  const canEdit = isMarkdownDocument && !isHistorical && !isDeleted;
  const canCompare = useMemo(() => {
    if (state.detail === null) return false;
    const { kind, entryPath } = state.detail.artifact;
    if (kind === "document") return isMarkdownDocument;
    if (kind === "diagram" || kind === "web" || kind === "image") return true;
    if (kind === "data") return !isSpreadsheetFormat(classifyDataEntry(entryPath, entryMediaType));
    return false;
  }, [entryMediaType, isMarkdownDocument, state.detail]);
  const hasProjectPath =
    typeof state.detail?.artifact.projectPath === "string" &&
    state.detail.artifact.projectPath.trim().length > 0;
  const isBindableKind = state.detail !== null;
  // A Thread can have a file workspace even while its assigned project is unavailable.
  // Let the host confirm it without exposing the worktree path in the public summary.
  const unboundScope =
    !isDeleted &&
    state.detail?.artifact.id === artifactId &&
    state.detail.artifact.originThreadId &&
    state.detail.artifact.projectPath === null &&
    state.detail.artifact.workspaceSyncPath === null
      ? `${hostId ?? ""}:${artifactId}`
      : null;
  const [bindableScope, setBindableScope] = useState<string | null>(null);
  useEffect(() => {
    if (!unboundScope) {
      setBindableScope(null);
      return;
    }
    // Retry an inconclusive probe on a fresh detail or reconnect, without polling.
    if (bindableScope === unboundScope) return;
    const controller = new AbortController();
    void syncArtifactWorkspace({ artifactId, action: "status", hostId }, controller.signal)
      .then((result) => {
        if (
          !controller.signal.aborted &&
          result.artifactId === artifactId &&
          result.state === "unbound" &&
          result.boundPath === null
        )
          setBindableScope(unboundScope);
      })
      .catch(() => {
        // Artifacts with no workspace have no binding action.
      });
    return () => controller.abort();
  }, [artifactId, hostId, unboundScope, bindableScope, state.detail, state.reconnectRevision]);

  const canBindWorkspace =
    hasProjectPath || (unboundScope !== null && bindableScope === unboundScope);
  const showWorkspaceSync = canBindWorkspace || state.detail?.artifact.workspaceSyncPath != null;
  const handleWorkspaceSync = useCallback(
    () => artifactsStore.notifyMutation(artifactId, hostId),
    [artifactId, hostId],
  );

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

  useEffect(() => {
    if (guardNavigationRef === undefined) return;
    guardNavigationRef.current = guardUnsaved;
    return () => {
      if (guardNavigationRef.current === guardUnsaved) {
        guardNavigationRef.current = null;
      }
    };
  }, [guardNavigationRef, guardUnsaved]);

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
          state.syncDraftBaseVersion(headVersion);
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
    entryPath: state.detail?.artifact.entryPath ?? "",
    mediaType: entryMediaType,
    content:
      state.detail !== null &&
      shouldLoadTextContent(state.detail.artifact.kind, state.detail.artifact.entryPath)
        ? state.content
        : null,
    diagramImage,
    hostId,
    onNotify: notify,
    labels: {
      copiedMarkdown: t("toast.copiedMarkdown"),
      exported: t("toast.exported"),
      exportFailed: t("toast.exportFailed"),
      openedLocal: t("toast.openedLocal"),
      revealedLocal: t("toast.revealedLocal"),
      openLocalFailed: t("toast.openLocalFailed"),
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
        if (
          shouldAutoOpenCommentsOnDraft({
            commentsOpen: chrome.commentsOpen,
            layoutTier: chrome.layoutTier,
            containerWidth: chrome.containerWidth,
          })
        ) {
          chrome.openComments();
        }
        notify(t("annotations.createdToast"), "success");
      } catch {
        notify(t("annotations.actionFailed"));
      }
    },
    [activeVersion, artifactId, chrome, hostId, notify, t],
  );

  const pendingDraftCount = useMemo(
    () => comments.filter((c) => c.status === "draft").length,
    [comments],
  );

  const resolveDefaultDraftTarget = useCallback((): ArtifactAskTarget => {
    const hasOriginThread = (state.detail?.artifact.originThreadId?.trim().length ?? 0) > 0;
    return resolveDefaultAskTarget({
      hasOriginThread,
      hasCurrentThread: artifactsStore.hasCurrentThread(),
      inLibrary: artifactsStore.isLibraryActive(),
    });
  }, [state.detail?.artifact.originThreadId]);

  const handleSendArtifactDrafts = useCallback(
    async (target: ArtifactAskTarget, extraPrompt = ""): Promise<boolean> => {
      if (sendingDraftsRef.current) return false;
      const prepared = artifactCommentsStore.prepareArtifactDraftSubmission(artifactId, hostId);
      if (prepared === null) return false;

      const trimmedExtra = extraPrompt.trim();
      const originThreadId = state.detail?.artifact.originThreadId?.trim() || null;
      const projectPath = state.detail?.artifact.projectPath?.trim() || null;
      const activeScope = artifactCommentsStore.getActiveScope();

      // Match the exact thread scope read by `registerComposerExternalDraftProvider` on submit
      // so the same `<artifact-annotations>` entries are never appended twice.
      let providerScope: ArtifactCommentTargetScope | null = null;
      if (target === "current") {
        if (activeScope?.scopeKind === "thread" && activeScope.threadId) {
          providerScope = {
            hostId: normalizeTargetScopeHostId(remoteSessionHostIdOf(activeScope.threadId)),
            scopeKind: "thread",
            threadId: activeScope.threadId,
          };
        }
      } else if (target === "origin" && originThreadId !== null) {
        providerScope = {
          hostId: normalizeTargetScopeHostId(remoteSessionHostIdOf(originThreadId)),
          scopeKind: "thread",
          threadId: originThreadId,
        };
      }

      const providerDraftIds = new Set(
        providerScope !== null
          ? artifactCommentsStore
              .getDraftsForScope(providerScope, { excludeReserved: true })
              .map((entry) => entry.comment.id)
          : [],
      );
      const uncoveredIds = prepared.commentIds.filter((id) => !providerDraftIds.has(id));

      let inlineBlockText = "";
      if (uncoveredIds.length === prepared.commentIds.length) {
        inlineBlockText = prepared.blockText;
      } else if (uncoveredIds.length > 0) {
        const uncoveredSet = new Set(uncoveredIds);
        const artifactTitle = state.detail?.artifact.title ?? artifactId;
        const latestComments = artifactCommentsStore.getArtifactComments(artifactId, hostId);
        const uncoveredComments = latestComments.filter(
          (comment) => comment.status === "draft" && uncoveredSet.has(comment.id),
        );
        if (uncoveredComments.length === uncoveredIds.length) {
          const envelopeItems: ArtifactAnnotationEnvelopeItem[] = uncoveredComments.map(
            (comment) => ({
              commentId: comment.id,
              artifactId: comment.artifactId,
              artifactTitle,
              version: comment.anchorVersion,
              anchor: comment.anchor,
              body: comment.body,
            }),
          );
          inlineBlockText = formatArtifactAnnotationsBlock(envelopeItems);
        } else {
          inlineBlockText = prepared.blockText;
        }
      }

      const prompt =
        inlineBlockText.length > 0
          ? trimmedExtra.length > 0
            ? `${trimmedExtra}\n\n${inlineBlockText}`
            : inlineBlockText
          : trimmedExtra.length > 0
            ? trimmedExtra
            : "请根据附带的产物批注修订该产物。";

      const restoreDraftCaches = () => {
        void artifactCommentsStore.loadArtifactComments(artifactId, hostId);
        if (providerScope !== null) {
          void artifactCommentsStore.loadScopeDrafts(providerScope);
        } else if (activeScope !== null) {
          void artifactCommentsStore.loadScopeDrafts(activeScope);
        }
      };

      sendingDraftsRef.current = true;
      setSendingDrafts(true);
      try {
        const outcome = await artifactsStore.dispatchAskAgent({
          target,
          prompt,
          originThreadId,
          projectPath,
        });

        if (outcome === "sent_current" || outcome === "sent_origin" || outcome === "started_new") {
          prepared.onSent();
          notify(
            t("annotations.sentDraftsToast", { count: prepared.commentIds.length }),
            "success",
          );
          return true;
        }

        if (outcome === "inserted_draft") {
          notify(t("viewer.askAgentSent"), "success");
          return false;
        }

        restoreDraftCaches();
        notify(t("annotations.actionFailed"));
        return false;
      } catch {
        restoreDraftCaches();
        notify(t("annotations.actionFailed"));
        return false;
      } finally {
        sendingDraftsRef.current = false;
        if (mountedRef.current) setSendingDrafts(false);
      }
    },
    [
      artifactId,
      hostId,
      notify,
      state.detail?.artifact.originThreadId,
      state.detail?.artifact.projectPath,
      state.detail?.artifact.title,
      t,
    ],
  );

  const handleCreateAndSendComment = useCallback(
    async (
      commentAnchor: ArtifactCommentAnchor,
      body: string,
      targetOverride?: ArtifactAskTarget,
    ) => {
      try {
        const created = await artifactCommentsStore.createDraft({
          artifactId,
          anchorVersion: activeVersion,
          anchor: commentAnchor,
          body,
          hostId,
        });
        chrome.setSelectedCommentId(created.id);
      } catch {
        notify(t("annotations.actionFailed"));
        return;
      }
      await handleSendArtifactDrafts(targetOverride ?? resolveDefaultDraftTarget());
    },
    [
      activeVersion,
      artifactId,
      chrome,
      handleSendArtifactDrafts,
      hostId,
      notify,
      resolveDefaultDraftTarget,
      t,
    ],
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

  const isDrawerDocked = chrome.containerWidth >= 720;
  const fallbackBackLabel =
    surface === "sheet"
      ? t("action.close")
      : surface === "sidebar"
        ? t("session.backToList")
        : t("library.backToGallery");
  const guardedBack = onBack !== undefined ? () => guardUnsaved(onBack) : undefined;
  const showFallbackBar =
    state.detail === null &&
    (guardedBack !== undefined || leadingSlot !== undefined || surface === "sheet");

  return (
    <div
      ref={rootRef}
      className={css.root}
      data-artifact-viewer={artifactId}
      data-artifact-layout={chrome.layoutTier}
      data-artifact-drawer-docked={isDrawerDocked ? "true" : "false"}
      tabIndex={-1}
    >
      {showFallbackBar && (
        <header
          className={clsx(
            barCss.bar,
            surface === "sidebar" && chrome.layoutTier !== "narrow" && barCss.barCompact,
            chrome.layoutTier === "narrow" && barCss.barNarrow,
            surface === "main" && barCss.barMain,
          )}
          data-artifact-viewer-fallback-bar=""
          data-window-drag={(surface === "main" && !disableWindowDrag) || undefined}
        >
          <div className={barCss.left}>
            {leadingSlot}
            {guardedBack !== undefined && surface !== "sheet" && (
              <Tooltip label={fallbackBackLabel} side="bottom">
                <Button
                  variant="ghost"
                  size="sm"
                  className={clsx(barCss.barButton, barCss.iconButton, css.fallbackBackBtn)}
                  aria-label={fallbackBackLabel}
                  data-artifact-fallback-close=""
                  icon={<UiIcon icon={AltArrowLeftIcon} size={15} />}
                  onClick={guardedBack}
                />
              </Tooltip>
            )}
            <span className={css.fallbackTitle}>{t("tab.title")}</span>
          </div>
          {guardedBack !== undefined && surface === "sheet" && (
            <div className={barCss.right}>
              <Button
                variant="ghost"
                size="sm"
                className={clsx(barCss.barButton, css.fallbackCloseBtn)}
                aria-label={fallbackBackLabel}
                data-artifact-fallback-close=""
                onClick={guardedBack}
              >
                {fallbackBackLabel}
              </Button>
            </div>
          )}
        </header>
      )}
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
          disableWindowDrag={disableWindowDrag}
          isDeleted={isDeleted}
          canEdit={canEdit}
          showEditTab={isMarkdownDocument}
          canCompare={canCompare}
          showOutlineToggle={
            (state.mode === "read" || state.mode === "compare") && headings.length >= 2
          }
          outlineOpen={chrome.outlineOpen}
          historyOpen={chrome.historyOpen}
          commentsOpen={chrome.commentsOpen}
          commentsCount={comments.filter((c) => c.status !== "resolved").length}
          shareOpen={chrome.shareOpen}
          exporting={exportApi.exporting}
          canOpenLocal={canOpenArtifactLocally(hostId)}
          showBindWorkspace={
            isBindableKind && canBindWorkspace && state.detail.artifact.workspaceSyncPath === null
          }
          leadingSlot={leadingSlot}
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
          onOpenLocal={() => void exportApi.openLocal()}
          onRevealLocal={() => void exportApi.revealLocal()}
          onExportDocx={() => void exportApi.exportDocx()}
          onExportPdf={() => void exportApi.exportPdf()}
          onExportMarkdown={() => void exportApi.exportMarkdown()}
          onCopyMarkdown={() => void exportApi.copyMarkdown()}
          onExportHtml={() => void exportApi.exportHtml()}
          onExportZip={() => void exportApi.exportZip()}
          onExportDiagramMmd={() => void exportApi.exportDiagramMmd()}
          onExportDiagramSvg={() => void exportApi.exportDiagramSvg()}
          onExportDiagramPng={() => void exportApi.exportDiagramPng()}
          onDownloadOriginal={() => void exportApi.downloadOriginal()}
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
              <Tooltip
                label={t("action.restoreAsNewTooltip", { version: activeVersion })}
                side="bottom"
              >
                <Button
                  variant="tinted"
                  size="sm"
                  disabled={state.restoringVersion !== null}
                  icon={<UiIcon icon={UndoLeftIcon} size={13} />}
                  onClick={() => void state.handleRestoreVersion(activeVersion)}
                >
                  {t("action.restoreAsNew")}
                </Button>
              </Tooltip>
            )}
          </div>
        </div>
      )}

      {state.detail !== null && isBindableKind && showWorkspaceSync && !isDeleted && (
        <WorkspaceSyncBar
          artifactId={artifactId}
          title={state.detail.artifact.title}
          kind={state.detail.artifact.kind}
          entryPath={state.detail.artifact.entryPath}
          headVersion={headVersion}
          workspaceSyncPath={state.detail.artifact.workspaceSyncPath}
          originThreadId={state.detail.artifact.originThreadId}
          projectPath={state.detail.artifact.projectPath}
          bindModalOpen={bindWorkspaceOpen}
          onBindModalOpenChange={setBindWorkspaceOpen}
          hasUnsavedChanges={isDirty}
          hostId={hostId}
          onSynced={handleWorkspaceSync}
          onNotify={notify}
          t={t}
        />
      )}

      {state.detail !== null && !isDeleted && pendingDraftCount > 0 && (
        <PendingDraftsBar
          pendingCount={pendingDraftCount}
          commentsOpen={chrome.commentsOpen}
          sending={sendingDrafts}
          onReview={chrome.openComments}
          onSend={() => void handleSendArtifactDrafts(resolveDefaultDraftTarget())}
          t={t}
        />
      )}

      <ArtifactViewerStage
        artifactId={artifactId}
        hostId={hostId}
        detail={state.detail}
        loading={state.loading}
        loadError={state.loadError}
        loadErrorDetail={state.loadErrorDetail}
        onBack={guardedBack}
        backLabel={fallbackBackLabel}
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
        onSaveRawContent={state.saveRawContent}
        onCancelEdit={() => handleModeChange("read")}
        onReloadLatest={() => void state.handleReloadLatest()}
        versions={state.versions}
        versionsLoading={state.versionsLoading}
        restoringVersion={state.restoringVersion}
        onSelectVersion={handleSelectVersion}
        onCompareVersion={handleCompareVersion}
        onRestoreVersion={(v) => void state.handleRestoreVersion(v)}
        comments={comments}
        commentsLoading={commentsLoading}
        selectedCommentId={chrome.selectedCommentId}
        originThreadId={state.detail?.artifact.originThreadId}
        projectPath={state.detail?.artifact.projectPath}
        pendingDraftCount={pendingDraftCount}
        sendingDrafts={sendingDrafts}
        onSendDrafts={handleSendArtifactDrafts}
        onSelectComment={chrome.openCommentInDrawer}
        onCreateComment={handleCreateComment}
        onCreateAndSendComment={handleCreateAndSendComment}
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
        originThreadId={state.detail?.artifact.originThreadId}
        projectPath={state.detail?.artifact.projectPath}
        sendingDrafts={sendingDrafts}
        onSendDrafts={handleSendArtifactDrafts}
        onSelectComment={chrome.openCommentInDrawer}
        onCloseComments={() => chrome.setCommentsOpen(false)}
        onCreateComment={handleCreateComment}
        onCreateAndSendComment={handleCreateAndSendComment}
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
