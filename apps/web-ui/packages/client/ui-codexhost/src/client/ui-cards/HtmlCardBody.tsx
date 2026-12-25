/**
 * Sandboxed HTML interactive card body (`kind: "html"`).
 * Handles fullscreen expansion (Modal on desktop, BottomSheet on <= 640px mobile),
 * live state preservation across fullscreen toggle, and Mandatory Review Fix #4
 * (`submittedState ?? value` + `readonly: true` restoration on review expand).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowExpand01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import type {
  UiCardHtmlPayload,
  UiCardHtmlSubmission,
  UiCardStatus,
} from "@codexhost/shared-contracts";
import {
  BottomSheet,
  Button,
  IconCloseOutlineRegular,
  Modal,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SandboxedHtmlFrame, type SandboxedHtmlSubmitPayload } from "./SandboxedHtmlFrame.tsx";
import css from "./HtmlCardBody.module.css";

const NARROW_BREAKPOINT_QUERY = "(max-width: 640px)";

export interface HtmlCardLabels {
  readonly reset: string;
  readonly fullscreen: string;
  readonly close: string;
}

export interface HtmlCardHeaderActionsProps {
  readonly canReset: boolean;
  readonly overflowing: boolean;
  readonly onReset: () => void;
  readonly onOpenFullscreen: () => void;
  readonly labels: HtmlCardLabels;
}

export function HtmlCardHeaderActions({
  canReset,
  overflowing,
  onReset,
  onOpenFullscreen,
  labels,
}: HtmlCardHeaderActionsProps): ReactNode {
  return (
    <div className={css.headerActionGroup}>
      {canReset && (
        <Button
          variant="ghost"
          size="sm"
          className={css.headerActionBtn}
          title={labels.reset}
          aria-label={labels.reset}
          onClick={onReset}
        >
          <UiIcon icon={RefreshIcon} size={14} />
        </Button>
      )}
      <Button
        variant={overflowing ? "tinted" : "ghost"}
        size="sm"
        className={css.headerActionBtn}
        data-emphasized={overflowing ? "true" : undefined}
        title={labels.fullscreen}
        aria-label={labels.fullscreen}
        onClick={onOpenFullscreen}
      >
        <UiIcon icon={ArrowExpand01Icon} size={14} />
        {overflowing && <span className={css.headerActionText}>{labels.fullscreen}</span>}
      </Button>
    </div>
  );
}

export interface HtmlCardBodyProps {
  readonly payload: UiCardHtmlPayload;
  readonly status: UiCardStatus;
  readonly submission?: UiCardHtmlSubmission | undefined;
  readonly resetKey: number;
  readonly fullscreenOpen: boolean;
  readonly onCloseFullscreen: () => void;
  readonly onOverflowChange: (overflowing: boolean) => void;
  readonly onSubmit: (submission: UiCardHtmlSubmission) => void;
  readonly onDismiss: (reason?: string) => void;
  readonly labels: HtmlCardLabels;
}

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_BREAKPOINT_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(NARROW_BREAKPOINT_QUERY);
    const onChange = (): void => setNarrow(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return narrow;
}

export function HtmlCardBody({
  payload,
  status,
  submission,
  resetKey,
  fullscreenOpen,
  onCloseFullscreen,
  onOverflowChange,
  onSubmit,
  onDismiss,
  labels,
}: HtmlCardBodyProps): ReactNode {
  const isNarrow = useIsNarrowViewport();
  const isReadonly = status !== "pending";

  // Preserve latest micro-app state across fullscreen toggles and include it in submission.
  const draftStateRef = useRef<unknown>(undefined);

  useEffect(() => {
    draftStateRef.current = undefined;
  }, [resetKey]);

  const resolvedInitialState = isReadonly
    ? (submission?.submittedState ?? submission?.value ?? draftStateRef.current)
    : draftStateRef.current;

  const handleStateChange = useCallback((nextState: unknown): void => {
    draftStateRef.current = nextState;
  }, []);

  const handleFrameSubmit = useCallback(
    (framePayload: SandboxedHtmlSubmitPayload): void => {
      if (isReadonly || payload.interactionMode !== "blocking") return;
      const submittedState =
        framePayload.state !== undefined ? framePayload.state : draftStateRef.current;
      onSubmit({
        kind: "html",
        value: framePayload.value,
        ...(framePayload.summary !== undefined ? { summary: framePayload.summary } : {}),
        ...(submittedState !== undefined ? { submittedState } : {}),
      });
      onCloseFullscreen();
    },
    [isReadonly, onCloseFullscreen, onSubmit, payload.interactionMode],
  );

  const handleFrameDismiss = useCallback(
    (reason?: string): void => {
      if (isReadonly || payload.interactionMode !== "blocking") return;
      onDismiss(reason);
      onCloseFullscreen();
    },
    [isReadonly, onCloseFullscreen, onDismiss, payload.interactionMode],
  );

  return (
    <div className={css.root}>
      {!fullscreenOpen && (
        <div className={css.frameShell}>
          <SandboxedHtmlFrame
            html={payload.html}
            title={payload.title}
            interactionMode={payload.interactionMode}
            initialHeight={payload.initialHeight}
            initialState={resolvedInitialState}
            readonly={isReadonly}
            resetKey={resetKey}
            onStateChange={handleStateChange}
            onOverflowChange={onOverflowChange}
            onSubmit={handleFrameSubmit}
            onDismiss={handleFrameDismiss}
          />
        </div>
      )}

      {fullscreenOpen &&
        (isNarrow ? (
          <BottomSheet
            open
            title={payload.title}
            onClose={onCloseFullscreen}
            className={css.sheet}
            bodyClassName={css.sheetBody}
            header={
              <div className={css.sheetHeader}>
                <span className={css.sheetTitle}>{payload.title}</span>
                <button
                  type="button"
                  className={css.sheetClose}
                  aria-label={labels.close}
                  onClick={onCloseFullscreen}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </div>
            }
          >
            <SandboxedHtmlFrame
              html={payload.html}
              title={payload.title}
              interactionMode={payload.interactionMode}
              initialState={resolvedInitialState}
              readonly={isReadonly}
              fillContainer
              resetKey={resetKey}
              onStateChange={handleStateChange}
              onSubmit={handleFrameSubmit}
              onDismiss={handleFrameDismiss}
            />
          </BottomSheet>
        ) : (
          <Modal
            open
            title={payload.title}
            closeLabel={labels.close}
            onClose={onCloseFullscreen}
            className={css.modal}
            contentClassName={css.modalContent}
          >
            <div className={css.modalStage}>
              <SandboxedHtmlFrame
                html={payload.html}
                title={payload.title}
                interactionMode={payload.interactionMode}
                initialState={resolvedInitialState}
                readonly={isReadonly}
                fillContainer
                resetKey={resetKey}
                onStateChange={handleStateChange}
                onSubmit={handleFrameSubmit}
                onDismiss={handleFrameDismiss}
              />
            </div>
          </Modal>
        ))}
    </div>
  );
}
