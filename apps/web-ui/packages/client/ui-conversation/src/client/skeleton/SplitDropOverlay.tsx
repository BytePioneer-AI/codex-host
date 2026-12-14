/**
 * Translucent 3-zone drop overlay mounted on the main conversation workspace
 * when a sidebar session (`application/x-codexhost-session-id`) is dragged
 * over a split-capable (`splitMaxPanes >= 2`) viewport.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ConversationPanelProps } from "./ConversationPanel.tsx";
import {
  resolveSessionSplitDropZone,
  SESSION_DRAG_MIME,
  type SessionSplitDropZone,
} from "../split/drop-zones.ts";
import css from "./SplitDropOverlay.module.css";

function DropZoneIcon({ zone }: { readonly zone: SessionSplitDropZone }) {
  return (
    <svg
      className={css.glyph}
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
        strokeOpacity="0.52"
      />
      {zone === "split-left" && (
        <rect x="2.5" y="3" width="6" height="10" rx="1.25" fill="currentColor" />
      )}
      {zone === "center" && (
        <rect x="3" y="3" width="12" height="10" rx="1.25" fill="currentColor" fillOpacity="0.72" />
      )}
      {zone === "split-right" && (
        <rect x="9.5" y="3" width="6" height="10" rx="1.25" fill="currentColor" />
      )}
    </svg>
  );
}

export interface SplitDropOverlayProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly maxPanes: number;
  readonly onOpenInSplit: (sessionId: SessionId, side: "split-left" | "split-right") => void;
  readonly onOpenInCurrentPane: (sessionId: SessionId) => void;
  readonly onDismissPeek?: () => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly t: ConversationPanelProps["t"];
}

export function SplitDropOverlay({
  containerRef,
  maxPanes,
  onOpenInSplit,
  onOpenInCurrentPane,
  onDismissPeek,
  onActiveChange,
  t,
}: SplitDropOverlayProps) {
  const [activeZone, setActiveZone] = useState<SessionSplitDropZone | null>(null);
  const maxPanesRef = useRef(maxPanes);
  maxPanesRef.current = maxPanes;
  const callbacksRef = useRef({
    onOpenInSplit,
    onOpenInCurrentPane,
    onDismissPeek,
    onActiveChange,
  });
  callbacksRef.current = {
    onOpenInSplit,
    onOpenInCurrentPane,
    onDismissPeek,
    onActiveChange,
  };

  useEffect(() => {
    callbacksRef.current.onActiveChange?.(activeZone !== null);
  }, [activeZone]);

  useEffect(() => {
    if (maxPanes < 2) {
      setActiveZone(null);
    }
  }, [maxPanes]);

  useEffect(() => {
    let draggedSessionId: SessionId | undefined;

    const clearOverlay = (): void => {
      setActiveZone(null);
    };

    const reset = (): void => {
      draggedSessionId = undefined;
      clearOverlay();
    };

    const hasSessionTransfer = (event: DragEvent): DataTransfer | null => {
      const transfer = event.dataTransfer;
      if (transfer === null) return null;
      if (!transfer.types.includes(SESSION_DRAG_MIME) || transfer.types.includes("Files")) {
        return null;
      }
      return transfer;
    };

    const readDraggedId = (event: DragEvent, transfer: DataTransfer): SessionId | undefined => {
      const fromTransfer = transfer.getData(SESSION_DRAG_MIME).trim();
      if (fromTransfer !== "") return fromTransfer as SessionId;
      if (draggedSessionId !== undefined) return draggedSessionId;
      const targetEl =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const fromDataset = targetEl?.closest<HTMLElement>("[data-session-id]")?.dataset.sessionId;
      return fromDataset ? (fromDataset as SessionId) : undefined;
    };

    const onDragStart = (event: DragEvent): void => {
      reset();
      const transfer = hasSessionTransfer(event);
      if (transfer === null) return;
      draggedSessionId = readDraggedId(event, transfer);
    };

    const onDragOver = (event: DragEvent): void => {
      const transfer = hasSessionTransfer(event);
      const root = containerRef.current;
      if (transfer === null || root === null || maxPanesRef.current < 2) {
        clearOverlay();
        return;
      }
      const rect = root.getBoundingClientRect();
      const zone = resolveSessionSplitDropZone({
        clientX: event.clientX,
        clientY: event.clientY,
        containerRect: rect,
        maxPanes: maxPanesRef.current,
      });
      if (zone === null) {
        clearOverlay();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      transfer.dropEffect = "copy";
      setActiveZone((current) => (current === zone ? current : zone));
    };

    const onDragLeave = (event: DragEvent): void => {
      const root = containerRef.current;
      if (root === null) {
        clearOverlay();
        return;
      }
      if (event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) {
        return;
      }
      const rect = root.getBoundingClientRect();
      if (
        event.relatedTarget === null ||
        event.clientX <= rect.left ||
        event.clientX >= rect.right ||
        event.clientY <= rect.top ||
        event.clientY >= rect.bottom
      ) {
        clearOverlay();
      }
    };

    const onDrop = (event: DragEvent): void => {
      const transfer = hasSessionTransfer(event);
      const root = containerRef.current;
      if (transfer !== null && root !== null && maxPanesRef.current >= 2) {
        const rect = root.getBoundingClientRect();
        const zone = resolveSessionSplitDropZone({
          clientX: event.clientX,
          clientY: event.clientY,
          containerRect: rect,
          maxPanes: maxPanesRef.current,
        });
        const sessionId = readDraggedId(event, transfer);
        if (zone !== null && sessionId !== undefined) {
          event.preventDefault();
          event.stopPropagation();
          transfer.dropEffect = "copy";
          if (zone === "center") {
            callbacksRef.current.onOpenInCurrentPane(sessionId);
          } else {
            callbacksRef.current.onOpenInSplit(sessionId, zone);
          }
          callbacksRef.current.onDismissPeek?.();
        }
      }
      reset();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") reset();
    };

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
      callbacksRef.current.onActiveChange?.(false);
    };
  }, [containerRef]);

  if (activeZone === null || maxPanes < 2) return null;

  const zones: readonly { readonly id: SessionSplitDropZone; readonly label: string }[] = [
    { id: "split-left", label: t("split.dropLeft") },
    { id: "center", label: t("split.dropCenter") },
    { id: "split-right", label: t("split.dropRight") },
  ];

  return (
    <div
      className={css.overlay}
      data-session-split-drop-overlay="true"
      data-active-zone={activeZone}
      role="status"
      aria-live="polite"
    >
      {zones.map((zone) => {
        const active = activeZone === zone.id;
        return (
          <div
            key={zone.id}
            className={css.zone}
            data-drop-zone={zone.id}
            data-active={active ? "true" : undefined}
          >
            <div className={css.pill}>
              <DropZoneIcon zone={zone.id} />
              <span className={css.label}>{zone.label}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
