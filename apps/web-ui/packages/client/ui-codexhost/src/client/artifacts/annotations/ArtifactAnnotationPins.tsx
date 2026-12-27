/** Numbered 18px spatial annotation pins and floating draft composer for diagram & web stages. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { ArtifactCommentRecord } from "@codexhost/shared-contracts/artifacts";
import { Button, Tooltip, observeComposition } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactAnnotationPins.module.css";

export interface SpatialPinPoint {
  readonly x: number;
  readonly y: number;
}

export interface PendingPinComposer {
  readonly x: number;
  readonly y: number;
  readonly contextLabel: string;
}

export interface ArtifactAnnotationPinsProps {
  readonly comments: readonly ArtifactCommentRecord[];
  readonly selectedCommentId?: string | null | undefined;
  readonly pending?: PendingPinComposer | null | undefined;
  readonly submitting?: boolean | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  readonly onSubmitPending?: ((body: string) => Promise<void> | void) | undefined;
  readonly onCancelPending?: (() => void) | undefined;
  readonly t: ArtifactsTranslate;
}

export function extractCommentPinPoint(comment: ArtifactCommentRecord): SpatialPinPoint | null {
  const { anchor } = comment;
  if (anchor.kind === "diagram_region" && anchor.pointRatio !== undefined) {
    return {
      x: Math.max(0.02, Math.min(0.98, anchor.pointRatio.x)),
      y: Math.max(0.02, Math.min(0.98, anchor.pointRatio.y)),
    };
  }
  if (anchor.kind === "web_element" && anchor.rectRatio !== undefined) {
    const cx = anchor.rectRatio.x + anchor.rectRatio.w * 0.5;
    const cy = anchor.rectRatio.y + anchor.rectRatio.h * 0.5;
    return {
      x: Math.max(0.02, Math.min(0.98, cx)),
      y: Math.max(0.02, Math.min(0.98, cy)),
    };
  }
  return null;
}

export function ArtifactAnnotationPins({
  comments,
  selectedCommentId,
  pending,
  submitting = false,
  onSelectComment,
  onSubmitPending,
  onCancelPending,
  t,
}: ArtifactAnnotationPinsProps): ReactNode {
  const [body, setBody] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    setBody("");
  }, [pending?.x, pending?.y, pending?.contextLabel]);

  useEffect(() => {
    if (pending === null || pending === undefined) return;
    const el = textareaRef.current;
    if (el === null) return;
    el.focus();
    const guard = observeComposition(el.ownerDocument);
    compRef.current = guard;
    return () => {
      guard.dispose();
      if (compRef.current === guard) compRef.current = null;
    };
  }, [pending]);

  const pinnedComments = comments
    .map((comment) => ({ comment, point: extractCommentPinPoint(comment) }))
    .filter(
      (
        entry,
      ): entry is { readonly comment: ArtifactCommentRecord; readonly point: SpatialPinPoint } =>
        entry.point !== null,
    );

  if (pinnedComments.length === 0 && (pending === null || pending === undefined)) {
    return null;
  }

  const commit = (): void => {
    const trimmed = body.trim();
    if (trimmed.length === 0 || submitting) return;
    void onSubmitPending?.(trimmed);
  };

  return (
    <div className={css.layer} data-artifact-annotation-pins="">
      {pinnedComments.map(({ comment, point }, index) => (
        <Tooltip key={comment.id} label={comment.body} side="top">
          <button
            type="button"
            className={clsx(
              css.pin,
              comment.status === "sent" && css.pinSent,
              comment.status === "resolved" && css.pinResolved,
              selectedCommentId === comment.id && css.pinSelected,
            )}
            style={{
              left: `${(point.x * 100).toFixed(2)}%`,
              top: `${(point.y * 100).toFixed(2)}%`,
            }}
            aria-label={t("annotations.pinAria", { index: index + 1 })}
            data-artifact-pin={comment.id}
            onClick={(event) => {
              event.stopPropagation();
              onSelectComment?.(comment.id);
            }}
          >
            {index + 1}
          </button>
        </Tooltip>
      ))}

      {pending !== null && pending !== undefined && (
        <div
          className={css.composer}
          style={{
            left: `${(Math.min(0.66, Math.max(0.04, pending.x)) * 100).toFixed(1)}%`,
            top: `${(Math.min(0.68, Math.max(0.06, pending.y)) * 100).toFixed(1)}%`,
          }}
          data-artifact-pin-composer=""
          onClick={(event) => event.stopPropagation()}
        >
          <div className={css.composerContext} title={pending.contextLabel}>
            {pending.contextLabel}
          </div>
          <textarea
            ref={textareaRef}
            className={css.composerInput}
            value={body}
            placeholder={t("annotations.placeholder")}
            disabled={submitting}
            onChange={(event) => setBody(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (compRef.current?.guards(event.nativeEvent) || event.nativeEvent.isComposing) {
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onCancelPending?.();
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                commit();
              }
            }}
          />
          <div className={css.composerActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => onCancelPending?.()}
            >
              {t("action.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={submitting || body.trim().length === 0}
              onClick={commit}
            >
              {t("annotations.addDraft")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
