/** Floating / dock-inline "Ask agent" pill with upward target-aware direct-send popover. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Plane3Icon, SparklesIcon } from "@solar-icons/react/linear";
import {
  Button,
  UiIcon,
  observeComposition,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactCommentsStore } from "../annotations/artifact-comments-store.ts";
import {
  artifactsStore,
  resolveAvailableAskTargets,
  resolveDefaultAskTarget,
  type ArtifactAskTarget,
} from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { buildAskAgentPrompt } from "./viewer-reading-helpers.ts";
import css from "./ArtifactAskAgentPill.module.css";

export { resolveAvailableAskTargets, resolveDefaultAskTarget };

export interface ArtifactAskAgentPillProps {
  readonly artifactId: string;
  readonly hostId?: string | undefined;
  readonly title: string;
  readonly version: number;
  readonly variant: "floating" | "dock";
  readonly pendingDraftCount?: number | undefined;
  readonly onSendPendingDrafts?:
    ((target: ArtifactAskTarget, extraPrompt: string) => Promise<boolean>) | undefined;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function canSubmitAskAgentPill(params: {
  readonly draft: string;
  readonly submitting: boolean;
  readonly pendingDraftCount?: number | undefined;
  readonly hasSendPendingDraftsHandler: boolean;
}): boolean {
  if (params.submitting) return false;
  if (params.draft.trim().length > 0) return true;
  const count = Math.max(0, Math.floor(params.pendingDraftCount ?? 0));
  return count > 0 && params.hasSendPendingDraftsHandler;
}

const POPOVER_GAP = 8;
const VIEWPORT_MARGIN = 12;
const POPOVER_MAX_WIDTH = 384;

function targetLabelKey(
  target: ArtifactAskTarget,
): "viewer.askAgentTargetOrigin" | "viewer.askAgentTargetCurrent" | "viewer.askAgentTargetNew" {
  switch (target) {
    case "origin":
      return "viewer.askAgentTargetOrigin";
    case "current":
      return "viewer.askAgentTargetCurrent";
    case "new":
      return "viewer.askAgentTargetNew";
  }
}

export function ArtifactAskAgentPill({
  artifactId,
  hostId,
  title,
  version,
  variant,
  pendingDraftCount,
  onSendPendingDrafts,
  onNotify,
  t,
}: ArtifactAskAgentPillProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const manualTargetRef = useRef(false);

  useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  useSyncExternalStore(
    artifactCommentsStore.subscribe,
    artifactCommentsStore.getVersion,
    artifactCommentsStore.getVersion,
  );

  const cachedEntry =
    hostId !== undefined
      ? (artifactsStore.getCachedSummary(artifactId, hostId) ??
        artifactsStore.findCachedSummary(artifactId))
      : artifactsStore.findCachedSummary(artifactId);
  const summary = cachedEntry?.summary;
  const resolvedHostId = hostId ?? cachedEntry?.hostId;
  const originThreadId = summary?.originThreadId?.trim() || null;
  const projectPath = summary?.projectPath?.trim() || null;
  const hasOriginThread = originThreadId !== null;
  const hasCurrentThread = artifactsStore.hasCurrentThread();
  const inLibrary = artifactsStore.isLibraryActive();

  const availableTargets = useMemo(
    () => resolveAvailableAskTargets({ hasOriginThread, hasCurrentThread }),
    [hasOriginThread, hasCurrentThread],
  );
  const defaultTarget = resolveDefaultAskTarget({
    hasOriginThread,
    hasCurrentThread,
    inLibrary,
  });

  const [selectedTarget, setSelectedTarget] = useState<ArtifactAskTarget>(defaultTarget);
  const effectiveTarget = availableTargets.includes(selectedTarget)
    ? selectedTarget
    : defaultTarget;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setOpen(false);
    setDraft("");
    manualTargetRef.current = false;
    setSelectedTarget(defaultTarget);
  }, [artifactId]);

  useEffect(() => {
    if (!open) {
      manualTargetRef.current = false;
      return;
    }
    if (!manualTargetRef.current) {
      setSelectedTarget(defaultTarget);
    }
  }, [open, defaultTarget]);

  const handleDismiss = useCallback((nextOpen: boolean) => {
    if (!nextOpen && !submittingRef.current) setOpen(false);
  }, []);

  useDismissOnOutsidePointer(triggerRef, open, handleDismiss, popoverRef);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(POPOVER_MAX_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
    const idealLeft = rect.left + rect.width / 2 - width / 2;
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(window.innerWidth - VIEWPORT_MARGIN - width, idealLeft),
    );
    const bottom = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + POPOVER_GAP);
    setPopoverStyle({
      left: `${Math.round(left)}px`,
      bottom: `${Math.round(bottom)}px`,
      width: `${Math.round(width)}px`,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(null);
      return;
    }
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    const guard = observeComposition(input.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [open]);

  const handleSelectTarget = useCallback((target: ArtifactAskTarget) => {
    manualTargetRef.current = true;
    setSelectedTarget(target);
    inputRef.current?.focus();
  }, []);

  const safePendingDraftCount = Math.max(0, Math.floor(pendingDraftCount ?? 0));
  const hasPendingDrafts = safePendingDraftCount > 0;
  const canSendPendingDrafts = hasPendingDrafts && onSendPendingDrafts !== undefined;
  const canSubmit = canSubmitAskAgentPill({
    draft,
    submitting,
    pendingDraftCount: safePendingDraftCount,
    hasSendPendingDraftsHandler: onSendPendingDrafts !== undefined,
  });

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current) return;

    if (canSendPendingDrafts) {
      submittingRef.current = true;
      setSubmitting(true);
      try {
        const sent = await onSendPendingDrafts(effectiveTarget, draft.trim());
        if (sent) {
          if (mountedRef.current) {
            setDraft("");
            setOpen(false);
          }
          onNotify(t("annotations.sentDraftsToast", { count: safePendingDraftCount }), "success");
        }
      } catch {
        // Preserve draft in the popover so the user can retry.
      } finally {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
      return;
    }

    const prompt = buildAskAgentPrompt({
      artifactId,
      title,
      version,
      instruction: draft,
    });
    if (prompt.length === 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const outcome = await artifactsStore.dispatchAskAgent({
        target: effectiveTarget,
        prompt,
        originThreadId,
        hostId: resolvedHostId,
        projectPath,
      });

      if (outcome === "sent_current") {
        if (mountedRef.current) {
          setDraft("");
          setOpen(false);
        }
        onNotify(t("viewer.askAgentDirectSent"), "success");
        return;
      }

      if (outcome === "sent_origin") {
        if (mountedRef.current) {
          setDraft("");
          setOpen(false);
        }
        onNotify(t("viewer.askAgentOpeningOrigin"), "success");
        return;
      }

      if (outcome === "started_new") {
        if (mountedRef.current) {
          setDraft("");
          setOpen(false);
        }
        onNotify(t("viewer.askAgentOpenedNew"), "success");
        return;
      }

      if (outcome === "inserted_draft") {
        if (mountedRef.current) {
          setDraft("");
          setOpen(false);
        }
        onNotify(t("viewer.askAgentSent"), "success");
        return;
      }

      // Smooth fallback when direct dispatch is unavailable: preserve user draft if all fallbacks fail.
      const inserted = artifactsStore.insertTextIntoActiveComposer(prompt);
      if (inserted) {
        if (mountedRef.current) {
          setDraft("");
          setOpen(false);
        }
        onNotify(t("viewer.askAgentSent"), "success");
        return;
      }

      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(prompt);
          if (mountedRef.current) {
            setDraft("");
            setOpen(false);
          }
          onNotify(t("toast.copiedDraft"), "success");
        } catch {
          // Preserve draft in the bubble so the user can copy it manually.
        }
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    artifactId,
    canSendPendingDrafts,
    draft,
    effectiveTarget,
    onNotify,
    onSendPendingDrafts,
    originThreadId,
    projectPath,
    safePendingDraftCount,
    t,
    title,
    version,
  ]);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className={clsx(css.trigger, variant === "floating" ? css.triggerFloating : css.triggerDock)}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-artifact-ask-agent-trigger=""
      onClick={() => setOpen((prev) => !prev)}
    >
      <span className={css.triggerIcon} aria-hidden="true">
        <UiIcon icon={SparklesIcon} size={13} />
      </span>
      <span className={css.triggerLabel}>{t("viewer.askAgent")}</span>
      {hasPendingDrafts && (
        <span
          className={css.pendingBadge}
          data-artifact-ask-pending-count={safePendingDraftCount}
          aria-label={t("annotations.attachedDraftsHint", { count: safePendingDraftCount })}
        >
          {safePendingDraftCount}
        </span>
      )}
    </button>
  );

  const popover =
    open && popoverStyle !== null && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            className={css.popover}
            style={popoverStyle}
            role="dialog"
            aria-label={t("viewer.askAgent")}
            data-artifact-ask-agent-popover=""
          >
            {hasPendingDrafts && (
              <div className={css.attachedHint} data-artifact-ask-attached-hint="">
                <span className={css.attachedDot} aria-hidden="true" />
                <span className={css.attachedText}>
                  {t("annotations.attachedDraftsHint", { count: safePendingDraftCount })}
                </span>
              </div>
            )}
            <div
              className={css.targetRow}
              role="radiogroup"
              aria-label={t("viewer.askAgentTargetAria")}
              data-artifact-ask-agent-targets=""
            >
              {availableTargets.map((target, index) => {
                const selected = effectiveTarget === target;
                return (
                  <button
                    key={target}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={submitting}
                    className={clsx(css.targetPill, selected && css.targetPillActive)}
                    data-artifact-ask-target={target}
                    onClick={() => handleSelectTarget(target)}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                        event.preventDefault();
                        const next = availableTargets[(index + 1) % availableTargets.length];
                        if (next !== undefined) handleSelectTarget(next);
                      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                        event.preventDefault();
                        const prev =
                          availableTargets[
                            (index - 1 + availableTargets.length) % availableTargets.length
                          ];
                        if (prev !== undefined) handleSelectTarget(prev);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        if (!submittingRef.current) {
                          setOpen(false);
                          triggerRef.current?.focus();
                        }
                      }
                    }}
                  >
                    {t(targetLabelKey(target))}
                  </button>
                );
              })}
            </div>
            <div className={css.inputRow}>
              <input
                ref={inputRef}
                type="text"
                className={css.input}
                value={draft}
                disabled={submitting}
                placeholder={t("viewer.askAgentPlaceholder")}
                aria-label={t("viewer.askAgentPlaceholder")}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (
                    compositionRef.current?.guards(event.nativeEvent) ||
                    event.nativeEvent.isComposing
                  ) {
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void handleSubmit();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!submittingRef.current) {
                      setOpen(false);
                      triggerRef.current?.focus();
                    }
                  }
                }}
              />
              <Button
                variant="primary"
                size="sm"
                className={css.sendBtn}
                disabled={!canSubmit}
                aria-busy={submitting || undefined}
                aria-label={t("viewer.askAgentDirectSend")}
                title={t("viewer.askAgentDirectSend")}
                icon={<UiIcon icon={Plane3Icon} size={13} />}
                onClick={() => void handleSubmit()}
              />
            </div>
          </div>,
          document.body,
        )
      : null;

  if (variant === "floating") {
    return (
      <>
        <div className={css.floatingWrap} data-artifact-ask-agent-floating="">
          {trigger}
        </div>
        {popover}
      </>
    );
  }

  return (
    <>
      {trigger}
      {popover}
    </>
  );
}
