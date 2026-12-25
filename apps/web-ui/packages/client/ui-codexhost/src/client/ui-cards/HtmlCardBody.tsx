/**
 * Sandboxed HTML interactive card body (`kind: "html"`).
 * Delegates wide-stage expansion to `UiCardView` (suspending the inline iframe
 * while wide stage is open to prevent state split) and preserves micro-app state
 * via shared draft callbacks + readonly restoration on review expand.
 */
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowExpand01Icon } from "@hugeicons/core-free-icons";
import type {
  UiCardHtmlPayload,
  UiCardHtmlSubmission,
  UiCardStatus,
} from "@codexhost/shared-contracts";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { SandboxedHtmlFrame, type SandboxedHtmlSubmitPayload } from "./SandboxedHtmlFrame.tsx";
import css from "./HtmlCardBody.module.css";

export interface HtmlCardLabels {
  readonly reset: string;
  readonly openInStageNotice: string;
}

export interface HtmlCardBodyProps {
  readonly payload: UiCardHtmlPayload;
  readonly status: UiCardStatus;
  readonly submission?: UiCardHtmlSubmission | undefined;
  readonly draftState?: unknown;
  readonly onDraftStateChange?: ((state: unknown) => void) | undefined;
  readonly resetKey: number;
  readonly suspendedInStage?: boolean | undefined;
  readonly fillContainer?: boolean | undefined;
  readonly onOverflowChange?: ((overflowing: boolean) => void) | undefined;
  readonly onSubmit: (submission: UiCardHtmlSubmission) => void;
  readonly onDismiss: (reason?: string) => void;
  readonly labels: HtmlCardLabels;
}

export function HtmlCardBody({
  payload,
  status,
  submission,
  draftState,
  onDraftStateChange,
  resetKey,
  suspendedInStage = false,
  fillContainer = false,
  onOverflowChange,
  onSubmit,
  onDismiss,
  labels,
}: HtmlCardBodyProps): ReactNode {
  const isReadonly = status !== "pending";

  const localDraftStateRef = useRef<unknown>(draftState);
  if (draftState !== undefined) {
    localDraftStateRef.current = draftState;
  }

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      localDraftStateRef.current = undefined;
    }
  }, [resetKey]);

  const activeDraftState = draftState !== undefined ? draftState : localDraftStateRef.current;
  const resolvedInitialState = isReadonly
    ? (submission?.submittedState ?? submission?.value ?? activeDraftState)
    : activeDraftState;

  const handleStateChange = useCallback(
    (nextState: unknown): void => {
      localDraftStateRef.current = nextState;
      onDraftStateChange?.(nextState);
    },
    [onDraftStateChange],
  );

  const handleFrameSubmit = useCallback(
    (framePayload: SandboxedHtmlSubmitPayload): void => {
      if (isReadonly || payload.interactionMode !== "blocking") return;
      const submittedState =
        framePayload.state !== undefined ? framePayload.state : localDraftStateRef.current;
      onSubmit({
        kind: "html",
        value: framePayload.value,
        ...(framePayload.summary !== undefined ? { summary: framePayload.summary } : {}),
        ...(submittedState !== undefined ? { submittedState } : {}),
      });
    },
    [isReadonly, onSubmit, payload.interactionMode],
  );

  const handleFrameDismiss = useCallback(
    (reason?: string): void => {
      if (isReadonly || payload.interactionMode !== "blocking") return;
      onDismiss(reason);
    },
    [isReadonly, onDismiss, payload.interactionMode],
  );

  if (suspendedInStage) {
    return (
      <div className={css.root}>
        <div className={css.suspendedNotice} role="status">
          <UiIcon icon={ArrowExpand01Icon} size={15} className={css.suspendedIcon} />
          <span>{labels.openInStageNotice}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={clsx(css.root, fillContainer && css.rootFill)}>
      <div className={clsx(css.frameShell, fillContainer && css.frameShellFill)}>
        <SandboxedHtmlFrame
          html={payload.html}
          title={payload.title}
          interactionMode={payload.interactionMode}
          initialHeight={payload.initialHeight}
          initialState={resolvedInitialState}
          readonly={isReadonly}
          fillContainer={fillContainer}
          resetKey={resetKey}
          onStateChange={handleStateChange}
          onOverflowChange={onOverflowChange}
          onSubmit={handleFrameSubmit}
          onDismiss={handleFrameDismiss}
        />
      </div>
    </div>
  );
}
