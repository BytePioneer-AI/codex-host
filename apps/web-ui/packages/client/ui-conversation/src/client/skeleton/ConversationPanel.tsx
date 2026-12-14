/** Root-scoped main occupant hosting single or Kettu-style side-by-side split conversations. */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {} from "../contract/slots.ts";
import {
  THREAD_REFERENCE_MIME,
  localThreadId,
  parseThreadReferenceDrag,
  threadReferenceOf,
  threadReferenceUri,
  type ThreadReference,
} from "../thread-reference.ts";
import { isEventInComposerZone } from "../split/composer-zone.ts";
import { SplitPaneContext, type SplitPaneContextValue } from "../split/context.ts";
import type { SplitPaneView, SplitPaneWorkspaceSnapshot } from "../split/controller.ts";
import { SESSION_DRAG_MIME } from "../split/drop-zones.ts";
import {
  canExecuteSplitDrop,
  isPointInsideRect,
  maxPanesForWidth,
  resolveSplitDropZone,
  selectVisiblePanes,
  type SplitDropIntent,
  type SplitPaneId,
} from "../split/state.ts";
import { SplitDropOverlay } from "./SplitDropOverlay.tsx";
import css from "./SplitConversationLayout.module.css";

/** Actions injected from the package-owned SplitPaneController into `ConversationPanel`. */
export interface SplitPanelActions {
  readonly focusPane: (paneId: SplitPaneId) => void;
  readonly openInSplit: (params: {
    readonly sessionId: SessionId;
    readonly targetPaneId: SplitPaneId;
    readonly intent: SplitDropIntent;
    readonly maxPanes: number;
  }) => void;
  readonly openSessionInSplit?: (sessionId: SessionId, side: "split-left" | "split-right") => void;
  readonly openMainSession?: (sessionId: SessionId) => void;
  readonly dismissSidebarPeek?: () => void;
  readonly closePane: (paneId: SplitPaneId) => void;
  readonly resizeAdjacent: (
    leftIndex: number,
    deltaPx: number,
    containerWidth: number,
    visiblePaneIds?: readonly SplitPaneId[],
  ) => void;
  readonly equalizeWeights: () => void;
  readonly setMaxPanes: (maxPanes: number) => void;
  readonly mountReference: (reference: SessionReference) => () => void;
  readonly isReferenceAlive: (reference: SessionReference) => boolean;
}

/** Injection contract for `ConversationPanel`. */
export interface ConversationPanelInjected {
  readonly hooks: {
    readonly splitWorkspace: ObservableSnapshot<SplitPaneWorkspaceSnapshot>;
  };
  readonly splitActions: SplitPanelActions;
}

export type ConversationPanelProps = PropsRuntime<"main"> &
  PropsRenderSlots<"main.conversation"> &
  InjectFace<ConversationPanelInjected> &
  PropsLocale<"conversation">;

interface ActiveDropOverlay {
  readonly targetPaneId: SplitPaneId;
  readonly intent: SplitDropIntent;
  readonly title: string;
  readonly topOffset: number;
  readonly bottomOffset: number;
}

interface ActiveEdgeHint {
  readonly targetPaneId: SplitPaneId;
  readonly topOffset: number;
  readonly bottomOffset: number;
}

/** Minimal geometric split indicator icon showing which region the drop targets. */
function SplitZoneGlyph({
  intent,
  className,
}: {
  readonly intent: SplitDropIntent;
  readonly className?: string;
}) {
  return (
    <svg
      className={clsx(css.dropGlyph, className)}
      width="16"
      height="14"
      viewBox="0 0 18 16"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1.5"
        width="16"
        height="13"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeOpacity="0.48"
      />
      {intent === "split-left" && (
        <rect x="2.5" y="3" width="6" height="10" rx="1.25" fill="currentColor" />
      )}
      {intent === "split-right" && (
        <rect x="9.5" y="3" width="6" height="10" rx="1.25" fill="currentColor" />
      )}
      {intent === "replace" && (
        <rect
          x="2.5"
          y="3"
          width="13"
          height="10"
          rx="1.25"
          fill="currentColor"
          fillOpacity="0.82"
        />
      )}
    </svg>
  );
}

/** Keeps a split pane's `SessionReference` alive while `<SessionProvider>` is mounted. */
function SplitSessionMount({
  reference,
  mountReference,
  isReferenceAlive,
  SessionProvider,
  renderSlot,
}: {
  readonly reference: SessionReference | undefined;
  readonly mountReference: (reference: SessionReference) => () => void;
  readonly isReferenceAlive: (reference: SessionReference) => boolean;
  readonly SessionProvider: ConversationPanelProps["SessionProvider"];
  readonly renderSlot: ConversationPanelProps["renderSlot"];
}) {
  useLayoutEffect(() => {
    if (reference === undefined) return;
    return mountReference(reference);
  }, [mountReference, reference]);

  if (reference === undefined) {
    return <>{renderSlot("main.conversation", {})}</>;
  }
  if (!isReferenceAlive(reference)) {
    return null;
  }
  return (
    <SessionProvider session={reference}>{renderSlot("main.conversation", {})}</SessionProvider>
  );
}

/** Interactive 1px vertical hairline divider with an 8px col-resize drag handle. */
function SplitDivider({
  leftIndex,
  valueNow,
  containerRef,
  onResize,
  onReset,
  onDraggingChange,
  ariaLabel,
}: {
  readonly leftIndex: number;
  readonly valueNow: number;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly onResize: (leftIndex: number, deltaPx: number, containerWidth: number) => void;
  readonly onReset: () => void;
  readonly onDraggingChange: (dragging: boolean) => void;
  readonly ariaLabel: string;
}) {
  const [dragging, setDragging] = useState(false);
  const lastX = useRef(0);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      lastX.current = event.clientX;
      setDragging(true);
      onDraggingChange(true);
    },
    [onDraggingChange],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const containerWidth = containerRef.current?.clientWidth ?? 0;
      const delta = event.clientX - lastX.current;
      if (delta === 0 || containerWidth <= 0) return;
      lastX.current = event.clientX;
      onResize(leftIndex, delta, containerWidth);
    },
    [containerRef, dragging, leftIndex, onResize],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setDragging(false);
      onDraggingChange(false);
    },
    [dragging, onDraggingChange],
  );

  return (
    <div className={css.divider} data-split-divider={leftIndex}>
      <div
        className={css.dividerHandle}
        role="separator"
        aria-orientation="vertical"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={valueNow}
        tabIndex={0}
        data-dragging={dragging ? "true" : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onDoubleClick={onReset}
        onKeyDown={(event) => {
          const width = containerRef.current?.clientWidth ?? 0;
          if (width <= 0) return;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            onResize(leftIndex, -32, width);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            onResize(leftIndex, 32, width);
          } else if (event.key === "Enter" || event.key === "0") {
            event.preventDefault();
            onReset();
          }
        }}
      />
    </div>
  );
}

let lastObservedWorkspaceWidth: number | null = null;

/**
 * Isolates high-frequency session/workspace catalog subscriptions used only by
 * split drag handlers so sidebar metadata ticks never re-render `ConversationPanel`.
 */
const SplitDragCatalogBridge = memo(function SplitDragCatalogBridge({
  useSessions,
  useWorkspaces,
  catalogRef,
  archivedRef,
}: {
  readonly useSessions: ConversationPanelProps["useSessions"];
  readonly useWorkspaces: ConversationPanelProps["useWorkspaces"];
  readonly catalogRef: MutableRefObject<ReturnType<ConversationPanelProps["useSessions"]>["byId"]>;
  readonly archivedRef: MutableRefObject<
    ReturnType<ConversationPanelProps["useWorkspaces"]>["archivedSessionIds"]
  >;
}) {
  catalogRef.current = useSessions((list) => list.byId);
  archivedRef.current = useWorkspaces((list) => list.archivedSessionIds);
  return null;
});

/**
 * Render the Conversation workspace: identical to single-pane mode by default,
 * expanding into Kettu-style side-by-side split panes when sessions are dragged in.
 */
export function ConversationPanel({
  SessionProvider,
  renderSlot,
  useSessions,
  useWorkspaces,
  useSplitWorkspace,
  splitActions,
  t,
}: ConversationPanelProps) {
  const workspace = useSplitWorkspace((snapshot) => snapshot);
  const catalogRef = useRef<ReturnType<ConversationPanelProps["useSessions"]>["byId"]>({});
  const archivedRef = useRef<
    ReturnType<ConversationPanelProps["useWorkspaces"]>["archivedSessionIds"]
  >([]);

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(
    () => lastObservedWorkspaceWidth ?? (typeof window === "undefined" ? 1280 : window.innerWidth),
  );
  const [resizing, setResizing] = useState(false);
  const [dropOverlay, setDropOverlay] = useState<ActiveDropOverlay | null>(null);
  const [edgeHint, setEdgeHint] = useState<ActiveEdgeHint | null>(null);
  const [sessionSplitOverlayActive, setSessionSplitOverlayActive] = useState(false);
  const suppressAutoFocusUntil = useRef(0);

  useLayoutEffect(() => {
    const el = workspaceRef.current;
    if (el === null) return;
    const applyWidth = (width: number) => {
      if (width <= 0) return;
      lastObservedWorkspaceWidth = width;
      setContainerWidth((prev) => (prev === width ? prev : width));
      splitActions.setMaxPanes(maxPanesForWidth(width));
    };
    applyWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      let width: number | undefined;
      for (const entry of entries) {
        const inlineSize = entry.contentBoxSize?.[0]?.inlineSize;
        if (inlineSize !== undefined && inlineSize > 0) {
          width = Math.round(inlineSize);
        }
      }
      applyWidth(width ?? el.clientWidth);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [splitActions]);

  const maxPanes = maxPanesForWidth(containerWidth);
  const splitCapable = maxPanes >= 2;

  useLayoutEffect(() => {
    splitActions.setMaxPanes(maxPanes);
  }, [maxPanes, splitActions]);

  // Cap visible panes to current viewport capacity while keeping the focused pane visible
  // and preserving full split state in the controller for when width expands again.
  const visiblePanes: readonly SplitPaneView[] = useMemo(
    () => selectVisiblePanes(workspace.panes, workspace.focusedPaneId, maxPanes),
    [maxPanes, workspace.focusedPaneId, workspace.panes],
  );

  const isSplit = visiblePanes.length > 1;
  const workspaceSnapshotRef = useRef(workspace);
  workspaceSnapshotRef.current = workspace;
  const visiblePanesRef = useRef(visiblePanes);
  visiblePanesRef.current = visiblePanes;
  const maxPanesRef = useRef(maxPanes);
  maxPanesRef.current = maxPanes;

  useEffect(() => {
    const root = workspaceRef.current;
    if (root === null) return;
    let dragged: ThreadReference | undefined;

    const clearOverlays = () => {
      setDropOverlay(null);
      setEdgeHint(null);
    };

    const reset = () => {
      dragged = undefined;
      clearOverlays();
    };

    const transferOf = (event: DragEvent): DataTransfer | null => {
      const transfer = event.dataTransfer;
      return transfer?.types.includes(THREAD_REFERENCE_MIME) &&
        !transfer.types.includes(SESSION_DRAG_MIME) &&
        !transfer.types.includes("Files")
        ? transfer
        : null;
    };

    const resolveSessionId = (candidate: ThreadReference | undefined): SessionId | undefined => {
      if (candidate === undefined) return undefined;
      const id = localThreadId(threadReferenceUri(candidate)) as SessionId | undefined;
      if (id === undefined) return undefined;
      if (archivedRef.current.includes(id)) return undefined;
      const summary = catalogRef.current[id];
      if (summary === undefined || threadReferenceOf(summary) === undefined) return undefined;
      return id;
    };

    const extractDragged = (transfer: DataTransfer): ThreadReference | undefined => {
      if (dragged !== undefined) return dragged;
      const raw = transfer.getData(THREAD_REFERENCE_MIME);
      if (!raw) return undefined;
      const parsed = parseThreadReferenceDrag(raw);
      return resolveSessionId(parsed) !== undefined ? parsed : undefined;
    };

    const paneElementAt = (event: DragEvent): HTMLElement | null => {
      if (event.target instanceof Node && root.contains(event.target)) {
        const el = event.target instanceof Element ? event.target : event.target.parentElement;
        const matched = el?.closest<HTMLElement>("[data-split-pane-id]");
        if (matched !== null && matched !== undefined && root.contains(matched)) return matched;
      }
      const candidates = root.querySelectorAll<HTMLElement>("[data-split-pane-id]");
      for (const candidate of candidates) {
        const rect = candidate.getBoundingClientRect();
        if (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        ) {
          return candidate;
        }
      }
      return null;
    };

    const inspectPaneDrop = (event: DragEvent, paneEl: HTMLElement, targetPaneId: SplitPaneId) => {
      const paneRect = paneEl.getBoundingClientRect();
      const headerEl = paneEl.querySelector<HTMLElement>("[data-conversation-header]");
      const headerRect = headerEl !== null ? headerEl.getBoundingClientRect() : null;
      const topOffset =
        headerRect !== null && headerRect.height > 0
          ? Math.max(0, Math.round(headerRect.bottom - paneRect.top))
          : 0;
      const targetEl =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const inHeaderElement = headerEl !== null && targetEl !== null && headerEl.contains(targetEl);
      const inHeaderPoint =
        headerRect !== null &&
        headerRect.width > 0 &&
        headerRect.height > 0 &&
        isPointInsideRect(event.clientX, event.clientY, headerRect);
      const insideHeaderButton =
        inHeaderElement &&
        targetEl.closest('button, a, input, [role="button"], [role="tab"]') !== null;
      const insideHeader = !insideHeaderButton && (inHeaderElement || inHeaderPoint);
      const inComposer = isEventInComposerZone(event, paneEl);

      const isHero =
        paneEl.querySelector('[data-phase="hero"], [data-content-phase="hero"]') !== null;
      const composerAnchorEl = isHero
        ? null
        : (paneEl.querySelector<HTMLElement>("[data-composer-card]") ??
          paneEl.querySelector<HTMLElement>("[data-composer-seat]"));
      const composerAnchorRect =
        composerAnchorEl !== null ? composerAnchorEl.getBoundingClientRect() : null;
      const bottomOffset =
        composerAnchorRect !== null &&
        composerAnchorRect.height > 0 &&
        composerAnchorRect.top > paneRect.top + topOffset + 120
          ? Math.max(0, Math.round(paneRect.bottom - composerAnchorRect.top))
          : 0;

      const panes = visiblePanesRef.current;
      const paneIndex = panes.findIndex((pane) => pane.id === targetPaneId);
      const targetPane = paneIndex >= 0 ? panes[paneIndex] : undefined;
      const targetSummary =
        targetPane?.sessionId === undefined ? undefined : catalogRef.current[targetPane.sessionId];
      const isTargetBlank =
        targetPane?.sessionId === undefined || targetSummary?.blank === true || isHero;

      return {
        paneRect,
        headerRect,
        topOffset,
        bottomOffset,
        insideHeader,
        insideHeaderButton,
        inComposer,
        isFirstPane: paneIndex <= 0,
        isTargetBlank,
      };
    };

    const onDragStart = (event: DragEvent) => {
      reset();
      const transfer = transferOf(event);
      if (transfer === null) return;
      const candidate = parseThreadReferenceDrag(transfer.getData(THREAD_REFERENCE_MIME));
      if (resolveSessionId(candidate) !== undefined) {
        dragged = candidate;
      }
    };

    const onDragOver = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer === null || maxPanesRef.current < 2) {
        clearOverlays();
        return;
      }
      const paneEl = paneElementAt(event);
      if (paneEl === null) {
        clearOverlays();
        return;
      }
      const targetPaneId = paneEl.dataset.splitPaneId;
      if (!targetPaneId) {
        clearOverlays();
        return;
      }

      const candidate = extractDragged(transfer);
      const sessionId = resolveSessionId(candidate);
      if (sessionId === undefined) {
        clearOverlays();
        return;
      }

      const info = inspectPaneDrop(event, paneEl, targetPaneId);
      const currentState = workspaceSnapshotRef.current;

      if (!info.insideHeaderButton && !info.inComposer) {
        const resolution = resolveSplitDropZone({
          clientX: event.clientX,
          clientY: event.clientY,
          paneRect: info.paneRect,
          composerRect: null,
          targetPaneId,
          paneCount: visiblePanesRef.current.length,
          maxPanes: maxPanesRef.current,
          isFirstPane: info.isFirstPane,
          insideComposerElement: false,
          insideHeader: info.insideHeader,
          headerRect: info.headerRect,
        });

        if (
          resolution !== null &&
          canExecuteSplitDrop(currentState, {
            sessionId,
            targetPaneId: resolution.targetPaneId,
            intent: resolution.intent,
            maxPanes: maxPanesRef.current,
            isTargetBlank: info.isTargetBlank,
          })
        ) {
          event.preventDefault();
          event.stopPropagation();
          transfer.dropEffect = "copy";

          const title = candidate?.title ?? "";
          setEdgeHint(null);
          setDropOverlay((current) =>
            current !== null &&
            current.targetPaneId === resolution.targetPaneId &&
            current.intent === resolution.intent &&
            current.title === title &&
            current.topOffset === info.topOffset &&
            current.bottomOffset === info.bottomOffset
              ? current
              : {
                  targetPaneId: resolution.targetPaneId,
                  intent: resolution.intent,
                  title,
                  topOffset: info.topOffset,
                  bottomOffset: info.bottomOffset,
                },
          );
          return;
        }
      }

      // Non-split zone: never intercept or override dropEffect so thread-reference drops
      // and sidebar reorder / custom-section drag-out pass through completely untouched.
      setDropOverlay(null);

      const canSplitMore =
        !info.insideHeader &&
        !info.insideHeaderButton &&
        visiblePanesRef.current.length < maxPanesRef.current &&
        canExecuteSplitDrop(currentState, {
          sessionId,
          targetPaneId,
          intent: "split-right",
          maxPanes: maxPanesRef.current,
          isTargetBlank: info.isTargetBlank,
        });

      if (canSplitMore) {
        setEdgeHint((current) =>
          current !== null &&
          current.targetPaneId === targetPaneId &&
          current.topOffset === info.topOffset &&
          current.bottomOffset === info.bottomOffset
            ? current
            : { targetPaneId, topOffset: info.topOffset, bottomOffset: info.bottomOffset },
        );
      } else {
        setEdgeHint(null);
      }
    };

    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) return;
      const bounds = root.getBoundingClientRect();
      if (
        event.relatedTarget !== null ||
        event.target === root ||
        event.clientX <= bounds.left ||
        event.clientX >= bounds.right ||
        event.clientY <= bounds.top ||
        event.clientY >= bounds.bottom
      ) {
        clearOverlays();
      }
    };

    const onDrop = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer !== null && maxPanesRef.current >= 2) {
        const paneEl = paneElementAt(event);
        const targetPaneId = paneEl?.dataset.splitPaneId;
        if (paneEl !== null && targetPaneId) {
          const candidate =
            parseThreadReferenceDrag(transfer.getData(THREAD_REFERENCE_MIME)) ?? dragged;
          const sessionId = resolveSessionId(candidate);
          if (sessionId !== undefined) {
            const info = inspectPaneDrop(event, paneEl, targetPaneId);
            if (!info.insideHeaderButton && !info.inComposer) {
              const resolution = resolveSplitDropZone({
                clientX: event.clientX,
                clientY: event.clientY,
                paneRect: info.paneRect,
                composerRect: null,
                targetPaneId,
                paneCount: visiblePanesRef.current.length,
                maxPanes: maxPanesRef.current,
                isFirstPane: info.isFirstPane,
                insideComposerElement: false,
                insideHeader: info.insideHeader,
                headerRect: info.headerRect,
              });
              if (
                resolution !== null &&
                canExecuteSplitDrop(workspaceSnapshotRef.current, {
                  sessionId,
                  targetPaneId: resolution.targetPaneId,
                  intent: resolution.intent,
                  maxPanes: maxPanesRef.current,
                  isTargetBlank: info.isTargetBlank,
                })
              ) {
                event.preventDefault();
                event.stopPropagation();
                transfer.dropEffect = "copy";
                suppressAutoFocusUntil.current = performance.now() + 250;
                splitActions.openInSplit({
                  sessionId,
                  targetPaneId: resolution.targetPaneId,
                  intent: resolution.intent,
                  maxPanes: maxPanesRef.current,
                });
              }
            }
          }
        }
      }
      reset();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") reset();
    };

    // Capture on `window` so split-zone adjudication always runs ahead of `document`
    // capture listeners (such as ThreadReferenceDropTarget), preventing any overlap.
    document.addEventListener("dragstart", onDragStart);
    window.addEventListener("dragenter", onDragOver, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("dragleave", onDragLeave, true);
    window.addEventListener("drop", onDrop, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart);
      window.removeEventListener("dragenter", onDragOver, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("dragleave", onDragLeave, true);
      window.removeEventListener("drop", onDrop, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [splitActions]);

  const renderDropOverlay = (paneId: SplitPaneId) => {
    if (dropOverlay !== null && dropOverlay.targetPaneId === paneId) {
      const labelKey =
        dropOverlay.intent === "split-left"
          ? "split.dropLeft"
          : dropOverlay.intent === "split-right"
            ? "split.dropRight"
            : "split.dropReplace";
      return (
        <div
          className={clsx(
            css.dropPreview,
            dropOverlay.intent === "split-left" && css.dropPreviewLeft,
            dropOverlay.intent === "split-right" && css.dropPreviewRight,
            dropOverlay.intent === "replace" && css.dropPreviewReplace,
          )}
          style={{
            top: `${dropOverlay.topOffset + 8}px`,
            bottom: `${dropOverlay.bottomOffset + 8}px`,
          }}
          data-split-drop-preview={dropOverlay.intent}
          role="status"
          aria-live="polite"
        >
          <div className={css.dropPill}>
            <SplitZoneGlyph intent={dropOverlay.intent} />
            <span className={css.dropLabel}>{t(labelKey)}</span>
            {dropOverlay.title !== "" && (
              <span className={css.dropTitle}>· {dropOverlay.title}</span>
            )}
          </div>
        </div>
      );
    }

    if (edgeHint !== null && edgeHint.targetPaneId === paneId) {
      return (
        <div
          className={clsx(css.edgeDockHint, isSplit && css.edgeDockHintCompact)}
          style={{
            top: `${edgeHint.topOffset + 8}px`,
            bottom: `${edgeHint.bottomOffset + 8}px`,
          }}
          data-split-edge-hint="right"
          aria-hidden="true"
        >
          <SplitZoneGlyph intent="split-right" className={css.edgeDockGlyph} />
          <span className={css.edgeDockLabel}>{t("split.dropRight")}</span>
        </div>
      );
    }

    return null;
  };

  const handleSessionSplitDrop = useCallback(
    (sessionId: SessionId, side: "split-left" | "split-right") => {
      suppressAutoFocusUntil.current = performance.now() + 250;
      if (splitActions.openSessionInSplit !== undefined) {
        splitActions.openSessionInSplit(sessionId, side);
        return;
      }
      splitActions.openInSplit({
        sessionId,
        targetPaneId: workspaceSnapshotRef.current.focusedPaneId,
        intent: side,
        maxPanes: maxPanesRef.current,
      });
    },
    [splitActions],
  );

  const handleSessionCenterDrop = useCallback(
    (sessionId: SessionId) => {
      suppressAutoFocusUntil.current = performance.now() + 250;
      if (splitActions.openMainSession !== undefined) {
        splitActions.openMainSession(sessionId);
        return;
      }
      splitActions.openInSplit({
        sessionId,
        targetPaneId: workspaceSnapshotRef.current.focusedPaneId,
        intent: "replace",
        maxPanes: maxPanesRef.current,
      });
    },
    [splitActions],
  );

  const sessionSplitDropOverlay = (
    <SplitDropOverlay
      containerRef={workspaceRef}
      maxPanes={maxPanes}
      onOpenInSplit={handleSessionSplitDrop}
      onOpenInCurrentPane={handleSessionCenterDrop}
      onDismissPeek={splitActions.dismissSidebarPeek}
      onActiveChange={setSessionSplitOverlayActive}
      t={t}
    />
  );

  const solePane = visiblePanes[0];
  const solePaneId = solePane?.id ?? "pane-1";
  const soleSplitDropActive =
    sessionSplitOverlayActive || (dropOverlay !== null && dropOverlay.targetPaneId === solePaneId);
  const soleEdgeHintActive = edgeHint !== null && edgeHint.targetPaneId === solePaneId;
  const singleContext = useMemo<SplitPaneContextValue>(
    () => ({
      isSplit: false,
      splitCapable,
      isFocused: true,
      isFirst: true,
      isLast: true,
      paneId: solePaneId,
      onClosePane: undefined,
      splitDropActive: soleSplitDropActive,
    }),
    [splitCapable, solePaneId, soleSplitDropActive],
  );
  const catalogBridge = (
    <SplitDragCatalogBridge
      useSessions={useSessions}
      useWorkspaces={useWorkspaces}
      catalogRef={catalogRef}
      archivedRef={archivedRef}
    />
  );

  if (!isSplit) {
    return (
      <div
        ref={workspaceRef}
        className={css.workspace}
        data-split-workspace=""
        data-split-count="1"
      >
        {catalogBridge}
        <div
          className={css.singlePane}
          style={
            soleEdgeHintActive
              ? ({
                  "--split-edge-hint-width": "116px",
                  "--split-overlay-bottom": `${edgeHint.bottomOffset}px`,
                } as CSSProperties)
              : undefined
          }
          data-split-pane-id={solePaneId}
          data-split-edge-hint-active={soleEdgeHintActive ? "true" : undefined}
        >
          <SplitPaneContext.Provider value={singleContext}>
            {solePane?.reference !== undefined ? (
              <SplitSessionMount
                reference={solePane.reference}
                mountReference={splitActions.mountReference}
                isReferenceAlive={splitActions.isReferenceAlive}
                SessionProvider={SessionProvider}
                renderSlot={renderSlot}
              />
            ) : (
              renderSlot("main.conversation", {})
            )}
          </SplitPaneContext.Provider>
          {renderDropOverlay(solePaneId)}
        </div>
        {sessionSplitDropOverlay}
      </div>
    );
  }

  return (
    <div
      ref={workspaceRef}
      className={css.workspace}
      data-split-workspace=""
      data-split-count={String(visiblePanes.length)}
      data-resizing={resizing ? "true" : undefined}
    >
      {catalogBridge}
      {visiblePanes.map((pane, index) => {
        const isFirst = index === 0;
        const isLast = index === visiblePanes.length - 1;
        const leftPane = index > 0 ? visiblePanes[index - 1] : undefined;
        const leftWorkspaceIndex =
          leftPane === undefined
            ? -1
            : workspace.panes.findIndex((entry) => entry.id === leftPane.id);
        const dividerValueNow =
          index > 0
            ? Math.round(
                visiblePanes.slice(0, index).reduce((sum, entry) => sum + entry.weight, 0) * 100,
              )
            : 0;
        const paneSplitDropActive =
          sessionSplitOverlayActive ||
          (dropOverlay !== null && dropOverlay.targetPaneId === pane.id);
        const paneEdgeHintActive = edgeHint !== null && edgeHint.targetPaneId === pane.id;
        const paneReplaceActive = paneSplitDropActive && dropOverlay.intent === "replace";
        const paneContext: SplitPaneContextValue = {
          isSplit: true,
          splitCapable,
          isFocused: pane.focused,
          isFirst,
          isLast,
          paneId: pane.id,
          onClosePane: () => {
            splitActions.closePane(pane.id);
          },
          splitDropActive: paneSplitDropActive,
        };
        return (
          <Fragment key={pane.id}>
            {index > 0 && leftWorkspaceIndex >= 0 && (
              <SplitDivider
                leftIndex={leftWorkspaceIndex}
                valueNow={dividerValueNow}
                containerRef={workspaceRef}
                onResize={(targetLeftIndex, deltaPx, width) => {
                  splitActions.resizeAdjacent(
                    targetLeftIndex,
                    deltaPx,
                    width,
                    visiblePanesRef.current.map((entry) => entry.id),
                  );
                }}
                onReset={splitActions.equalizeWeights}
                onDraggingChange={setResizing}
                ariaLabel={t("split.resizeDivider")}
              />
            )}
            <div
              className={css.pane}
              style={
                {
                  flex: `${pane.weight} 1 0%`,
                  ...(paneEdgeHintActive
                    ? {
                        "--split-edge-hint-width": "96px",
                        "--split-overlay-bottom": `${edgeHint.bottomOffset}px`,
                      }
                    : {}),
                } as CSSProperties
              }
              data-split-pane="true"
              data-split-pane-id={pane.id}
              data-split-session={pane.sessionId}
              data-split-focused={pane.focused ? "true" : "false"}
              data-split-first={isFirst ? "true" : undefined}
              data-split-last={isLast ? "true" : undefined}
              data-split-edge-hint-active={paneEdgeHintActive ? "true" : undefined}
              data-split-header-drop={paneReplaceActive ? "replace" : undefined}
              onPointerDownCapture={(event) => {
                suppressAutoFocusUntil.current = 0;
                const target =
                  event.target instanceof Element
                    ? event.target
                    : event.target instanceof Node
                      ? event.target.parentElement
                      : null;
                if (target?.closest("[data-sidebar-right-expand]") !== null) return;
                if (!pane.focused) splitActions.focusPane(pane.id);
              }}
              onFocusCapture={(event) => {
                if (performance.now() < suppressAutoFocusUntil.current) return;
                const target =
                  event.target instanceof Element
                    ? event.target
                    : event.target instanceof Node
                      ? event.target.parentElement
                      : null;
                if (target?.closest("[data-sidebar-right-expand]") !== null) return;
                if (!pane.focused) splitActions.focusPane(pane.id);
              }}
            >
              <div className={css.paneSlot}>
                <SplitPaneContext.Provider value={paneContext}>
                  <SplitSessionMount
                    reference={pane.reference}
                    mountReference={splitActions.mountReference}
                    isReferenceAlive={splitActions.isReferenceAlive}
                    SessionProvider={SessionProvider}
                    renderSlot={renderSlot}
                  />
                </SplitPaneContext.Provider>
              </div>
              {renderDropOverlay(pane.id)}
            </div>
          </Fragment>
        );
      })}
      {sessionSplitDropOverlay}
    </div>
  );
}
