/** Unified full-bleed ArtifactViewer shell with frameless outline, slide-out history, and slim historical strip. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RotateLeft01Icon } from "@hugeicons/core-free-icons";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  BottomSheet,
  Button,
  RiskConfirmation,
  Skeleton,
  Toast,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { extractMarkdownHeadings } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import { useArtifactExport } from "../share/use-artifact-export.ts";
import { VersionHistoryDrawer } from "../history/VersionHistoryDrawer.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactDocumentView } from "./ArtifactDocumentView.tsx";
import { ArtifactViewerBar, type ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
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

function tierFromWidth(width: number, surface: ArtifactViewerProps["surface"]): ViewerLayoutTier {
  if (surface === "sheet" || width < 460) return "narrow";
  if (width >= 1040) return "wide";
  return "medium";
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
  switcherItems,
  onSwitchArtifact,
  onBack,
  onDeleted,
  t,
}: ArtifactViewerProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const autoOpenedTocRef = useRef(false);
  const toastSeqRef = useRef(1);
  const [containerWidth, setContainerWidth] = useState(
    surface === "sheet" ? 390 : surface === "main" ? 1120 : 600,
  );
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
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

  const layoutTier = tierFromWidth(containerWidth, surface);
  const canSplitEdit = containerWidth >= 900;

  useEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    autoOpenedTocRef.current = false;
  }, [artifactId, requestSeq]);

  const headings = useMemo(
    () =>
      state.detail?.artifact.kind === "document" ? extractMarkdownHeadings(state.content) : [],
    [state.content, state.detail?.artifact.kind],
  );

  useEffect(() => {
    if (
      !autoOpenedTocRef.current &&
      layoutTier === "wide" &&
      state.mode === "read" &&
      headings.length >= 2
    ) {
      autoOpenedTocRef.current = true;
      setOutlineOpen(true);
    }
  }, [headings.length, layoutTier, state.mode]);

  const activeVersion = state.detail?.version.version ?? state.selectedVersion ?? 1;
  const headVersion = state.detail?.artifact.headVersion ?? activeVersion;
  const isHistorical = state.detail !== null && activeVersion < headVersion;
  const isDeleted =
    state.detail?.artifact.deletedAt !== null && state.detail?.artifact.deletedAt !== undefined;
  const isDirty = state.mode === "edit" && state.draft !== state.content;
  const canEdit = state.detail?.artifact.kind === "document" && !isHistorical && !isDeleted;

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

  const handleModeChange = useCallback(
    (nextMode: ArtifactViewerMode) => {
      if (nextMode === state.mode) return;
      guardUnsaved(() => {
        if (nextMode === "edit") {
          state.setDraft(state.content);
          state.setConflict(null);
          setOutlineOpen(false);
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
        if (layoutTier !== "wide") setHistoryOpen(false);
      });
    },
    [guardUnsaved, layoutTier, state],
  );

  useEffect(() => {
    if (!canEdit || state.mode !== "read") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "e") return;
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (rootRef.current !== null && target !== null && !rootRef.current.contains(target)) return;
      event.preventDefault();
      handleModeChange("edit");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canEdit, handleModeChange, state.mode]);

  const { exporting, copyMarkdown, exportMarkdown, exportHtml } = useArtifactExport({
    artifactId,
    title: state.detail?.artifact.title ?? artifactId,
    version: activeVersion,
    content: state.detail?.artifact.kind === "document" ? state.content : null,
    hostId,
    onNotify: notify,
    labels: {
      copiedMarkdown: t("toast.copiedMarkdown"),
      exported: t("toast.exported"),
      exportFailed: t("toast.exportFailed"),
    },
  });

  const toggleOutline = useCallback(() => {
    setOutlineOpen((prev) => {
      const next = !prev;
      if (next && layoutTier !== "wide") setHistoryOpen(false);
      return next;
    });
  }, [layoutTier]);

  const toggleHistory = useCallback(() => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next && layoutTier !== "wide") setOutlineOpen(false);
      return next;
    });
  }, [layoutTier]);

  return (
    <div
      ref={rootRef}
      className={css.root}
      data-artifact-viewer={artifactId}
      data-artifact-layout={layoutTier}
      tabIndex={-1}
    >
      {state.detail !== null && (
        <ArtifactViewerBar
          artifactId={artifactId}
          title={state.detail.artifact.title}
          kind={state.detail.artifact.kind}
          activeVersion={activeVersion}
          headVersion={headVersion}
          versions={state.versions}
          switcherItems={switcherItems}
          mode={state.mode}
          layoutTier={layoutTier}
          surface={surface}
          isDeleted={isDeleted}
          canEdit={canEdit}
          showOutlineToggle={state.mode === "read" && headings.length >= 2}
          outlineOpen={outlineOpen}
          historyOpen={historyOpen}
          exporting={exporting}
          showBack={onBack !== undefined}
          onBack={onBack !== undefined ? () => guardUnsaved(onBack) : undefined}
          onSwitchArtifact={
            onSwitchArtifact !== undefined
              ? (nextId) => guardUnsaved(() => onSwitchArtifact(nextId))
              : undefined
          }
          onModeChange={handleModeChange}
          onSelectVersion={handleSelectVersion}
          onRename={state.handleRename}
          onToggleOutline={toggleOutline}
          onToggleHistory={toggleHistory}
          onExportMarkdown={() => void exportMarkdown()}
          onCopyMarkdown={() => void copyMarkdown()}
          onExportHtml={() => void exportHtml()}
          onDelete={() => void state.handleDelete()}
          t={t}
        />
      )}

      {isHistorical && (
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

      <div className={css.body}>
        {state.loading && state.detail === null ? (
          <div className={css.loadingWrap}>
            <Skeleton height={28} />
            <Skeleton height={16} />
            <Skeleton height={16} />
            <Skeleton height={140} />
          </div>
        ) : state.loadError !== null ? (
          <div className={css.stateBox}>
            <p className={css.stateTitle}>{state.loadError}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => artifactsStore.notifyMutation(artifactId, hostId)}
            >
              {t("action.refresh")}
            </Button>
          </div>
        ) : state.detail !== null && state.detail.artifact.kind === "document" ? (
          <ArtifactDocumentView
            mode={state.mode}
            layoutTier={layoutTier}
            containerWidth={containerWidth}
            canSplitEdit={canSplitEdit}
            content={state.content}
            entryPath={state.detail.artifact.entryPath}
            headings={headings}
            anchor={anchor}
            anchorSeq={requestSeq}
            outlineOpen={outlineOpen}
            onCloseOutline={() => setOutlineOpen(false)}
            diff={state.diff}
            diffLoading={state.diffLoading}
            compareFromVersion={state.compareFrom}
            compareToVersion={state.compareTo}
            draft={state.draft}
            isDirty={isDirty}
            saving={state.saving}
            conflict={state.conflict}
            onDraftChange={state.setDraft}
            onSave={(overrideVersion) => void state.handleSave(overrideVersion)}
            onCancelEdit={() => handleModeChange("read")}
            onNotify={notify}
            t={t}
          />
        ) : (
          <div className={css.stateBox}>
            <p className={css.stateHint}>{t("unsupported.kind")}</p>
          </div>
        )}

        {historyOpen && layoutTier !== "narrow" && state.detail !== null && (
          <VersionHistoryDrawer
            versions={state.versions}
            loading={state.versionsLoading}
            headVersion={headVersion}
            activeVersion={activeVersion}
            restoringVersion={state.restoringVersion}
            surface="rail"
            onSelectVersion={handleSelectVersion}
            onCompareVersion={handleCompareVersion}
            onRestoreVersion={(v) => void state.handleRestoreVersion(v)}
            onClose={() => setHistoryOpen(false)}
            t={t}
          />
        )}
      </div>

      {historyOpen && layoutTier === "narrow" && state.detail !== null && (
        <BottomSheet
          open
          title={t("history.title")}
          onClose={() => setHistoryOpen(false)}
          dataSheet="artifact-history"
        >
          <VersionHistoryDrawer
            versions={state.versions}
            loading={state.versionsLoading}
            headVersion={headVersion}
            activeVersion={activeVersion}
            restoringVersion={state.restoringVersion}
            surface="sheet"
            onSelectVersion={(v) => {
              handleSelectVersion(v);
              setHistoryOpen(false);
            }}
            onCompareVersion={handleCompareVersion}
            onRestoreVersion={(v) => {
              void state.handleRestoreVersion(v).then((ok) => {
                if (ok) setHistoryOpen(false);
              });
            }}
            onClose={() => setHistoryOpen(false)}
            t={t}
          />
        </BottomSheet>
      )}

      <RiskConfirmation
        open={pendingLeaveAction !== null}
        title={t("editor.unsavedTitle")}
        description={t("editor.unsavedDescription")}
        acknowledgeLabel={t("editor.unsavedAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("editor.unsavedConfirm")}
        acknowledged={leaveAck}
        onAcknowledgedChange={setLeaveAck}
        onCancel={() => {
          setPendingLeaveAction(null);
          setLeaveAck(false);
        }}
        onConfirm={() => {
          const action = pendingLeaveAction;
          setPendingLeaveAction(null);
          setLeaveAck(false);
          state.setConflict(null);
          state.setDraft(state.content);
          action?.();
        }}
      />

      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone={toast.tone} onDone={() => setToast(null)} />
      )}
    </div>
  );
}
