/** Root-scoped main occupant hosting single or Kettu-style side-by-side split conversations. */
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import {
  maxPanesForWidth,
  resolveSplitDropZone,
  selectVisiblePanes,
  type SplitDropIntent,
  type SplitPaneId,
} from "../split/state.ts";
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
}

/** Minimal geometric split indicator icon showing which region the drop targets. */
function SplitZoneGlyph({ intent }: { readonly intent: SplitDropIntent }) {
  return (
    <svg
      className={css.dropGlyph}
      width="18"
      height="16"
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
        strokeOpacity="0.45"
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
          fillOpacity="0.85"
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
  const byId = useSessions((list) => list.byId);
  const archivedSessionIds = useWorkspaces((list) => list.archivedSessionIds);
  const catalogRef = useRef(byId);
  catalogRef.current = byId;
  const archivedRef = useRef(archivedSessionIds);
  archivedRef.current = archivedSessionIds;

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  const [resizing, setResizing] = useState(false);
  const [dropOverlay, setDropOverlay] = useState<ActiveDropOverlay | null>(null);
  const suppressAutoFocusUntil = useRef(0);

  useLayoutEffect(() => {
    const el = workspaceRef.current;
    if (el === null) return;
    const measure = () => {
      const width = el.clientWidth;
      if (width > 0) {
        setContainerWidth(width);
        splitActions.setMaxPanes(maxPanesForWidth(width));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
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
  const visiblePanesRef = useRef(visiblePanes);
  visiblePanesRef.current = visiblePanes;
  const maxPanesRef = useRef(maxPanes);
  maxPanesRef.current = maxPanes;

  useEffect(() => {
    const root = workspaceRef.current;
    if (root === null) return;
    let dragged: ThreadReference | undefined;

    const reset = () => {
      dragged = undefined;
      setDropOverlay(null);
    };

    const transferOf = (event: DragEvent): DataTransfer | null => {
      const transfer = event.dataTransfer;
      return transfer?.types.includes(THREAD_REFERENCE_MIME) && !transfer.types.includes("Files")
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
        setDropOverlay(null);
        return;
      }
      const paneEl = paneElementAt(event);
      if (paneEl === null) {
        setDropOverlay(null);
        return;
      }
      // Composer exclusion zone: let InputBar's existing drag-to-reference run untouched!
      if (isEventInComposerZone(event, paneEl)) {
        setDropOverlay(null);
        return;
      }

      const candidate = extractDragged(transfer);
      const sessionId = resolveSessionId(candidate);
      if (candidate === undefined && dragged === undefined) {
        // In browsers where dragstart happened outside our listener (unlikely), still allow if MIME is present.
        // Without a validated session id, keep overlay hidden unless we know the session.
        return;
      }
      if (candidate !== undefined && sessionId === undefined) {
        setDropOverlay(null);
        return;
      }

      const targetPaneId = paneEl.dataset.splitPaneId;
      if (!targetPaneId) {
        setDropOverlay(null);
        return;
      }

      const resolution = resolveSplitDropZone({
        clientX: event.clientX,
        clientY: event.clientY,
        paneRect: paneEl.getBoundingClientRect(),
        composerRect: null,
        targetPaneId,
        paneCount: visiblePanesRef.current.length,
        maxPanes: maxPanesRef.current,
        insideComposerElement: false,
      });

      if (resolution === null) {
        setDropOverlay(null);
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      transfer.dropEffect = "copy";

      const title = candidate?.title ?? "";
      setDropOverlay((current) =>
        current !== null &&
        current.targetPaneId === resolution.targetPaneId &&
        current.intent === resolution.intent &&
        current.title === title
          ? current
          : {
              targetPaneId: resolution.targetPaneId,
              intent: resolution.intent,
              title,
            },
      );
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
        setDropOverlay(null);
      }
    };

    const onDrop = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer !== null && maxPanesRef.current >= 2) {
        const paneEl = paneElementAt(event);
        if (paneEl !== null && !isEventInComposerZone(event, paneEl)) {
          const candidate =
            parseThreadReferenceDrag(transfer.getData(THREAD_REFERENCE_MIME)) ?? dragged;
          const sessionId = resolveSessionId(candidate);
          const targetPaneId = paneEl.dataset.splitPaneId;
          if (sessionId !== undefined && targetPaneId) {
            const resolution = resolveSplitDropZone({
              clientX: event.clientX,
              clientY: event.clientY,
              paneRect: paneEl.getBoundingClientRect(),
              composerRect: null,
              targetPaneId,
              paneCount: visiblePanesRef.current.length,
              maxPanes: maxPanesRef.current,
              insideComposerElement: false,
            });
            if (resolution !== null) {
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
      reset();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") reset();
    };

    document.addEventListener("dragstart", onDragStart);
    document.addEventListener("dragenter", onDragOver, true);
    document.addEventListener("dragover", onDragOver, true);
    document.addEventListener("dragleave", onDragLeave, true);
    document.addEventListener("drop", onDrop, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart);
      document.removeEventListener("dragenter", onDragOver, true);
      document.removeEventListener("dragover", onDragOver, true);
      document.removeEventListener("dragleave", onDragLeave, true);
      document.removeEventListener("drop", onDrop, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [splitActions]);

  const renderDropOverlay = (paneId: SplitPaneId) => {
    if (dropOverlay === null || dropOverlay.targetPaneId !== paneId) return null;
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
        data-split-drop-preview={dropOverlay.intent}
        role="status"
        aria-live="polite"
      >
        <div className={css.dropCard}>
          <div className={css.dropHeader}>
            <SplitZoneGlyph intent={dropOverlay.intent} />
            <span>{t(labelKey)}</span>
          </div>
          {dropOverlay.title !== "" && (
            <div className={css.dropSessionChip}>{dropOverlay.title}</div>
          )}
          <div className={css.dropCaption}>{t("split.dropCaption")}</div>
        </div>
      </div>
    );
  };

  if (!isSplit) {
    const solePane = visiblePanes[0];
    const solePaneId = solePane?.id ?? "pane-1";
    const singleContext: SplitPaneContextValue = {
      isSplit: false,
      splitCapable,
      isFocused: true,
      isFirst: true,
      isLast: true,
      paneId: solePaneId,
      onClosePane: undefined,
    };
    return (
      <div
        ref={workspaceRef}
        className={css.workspace}
        data-split-workspace=""
        data-split-count="1"
      >
        <div className={css.singlePane} data-split-pane-id={solePaneId}>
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
              style={{ flex: `${pane.weight} 1 0%` }}
              data-split-pane="true"
              data-split-pane-id={pane.id}
              data-split-session={pane.sessionId}
              data-split-focused={pane.focused ? "true" : "false"}
              data-split-first={isFirst ? "true" : undefined}
              data-split-last={isLast ? "true" : undefined}
              onPointerDownCapture={() => {
                suppressAutoFocusUntil.current = 0;
                if (!pane.focused) splitActions.focusPane(pane.id);
              }}
              onFocusCapture={() => {
                if (performance.now() < suppressAutoFocusUntil.current) return;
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
    </div>
  );
}
