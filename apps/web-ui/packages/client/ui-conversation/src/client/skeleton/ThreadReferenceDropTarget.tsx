/** One transient, native drag target for the transcript or Composer reference insertion. */
import { useEffect, useRef, useState } from "react";
import type { LexicalEditor } from "lexical";
import { DRAGOVER_COMMAND, DROP_COMMAND } from "lexical";
import { ReferenceIconRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConversationContentProps } from "../contract/slots.ts";
import { findComposerZoneElement, isEventInComposerZone } from "../split/composer-zone.ts";
import {
  THREAD_REFERENCE_MIME,
  parseThreadReferenceDrag,
  threadReferenceOf,
  localThreadId,
  threadReferenceUri,
  type ThreadReference,
} from "../thread-reference.ts";
import css from "./ThreadReferenceDropTarget.module.css";

interface ComposerAnchorRect {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export function ThreadReferenceDropTarget({
  container,
  editor,
  useSessions,
  t,
  composerOnly = false,
}: {
  container: HTMLDivElement | null;
  editor: LexicalEditor | undefined;
  useSessions: ConversationContentProps["useSessions"];
  t: ConversationContentProps["t"];
  /**
   * When true (desktop main conversation where drag-to-split owns the transcript area),
   * only drops over the Composer zone insert a thread reference; drops outside pass through
   * untouched so split-pane drop zones handle them without conflict.
   */
  composerOnly?: boolean;
}) {
  const byId = useSessions((list) => list.byId);
  const catalog = useRef(byId);
  catalog.current = byId;
  const composerOnlyRef = useRef(composerOnly);
  composerOnlyRef.current = composerOnly;
  const [reference, setReference] = useState<ThreadReference | null>(null);
  const [composerRect, setComposerRect] = useState<ComposerAnchorRect | null>(null);

  useEffect(() => {
    if (container === null || editor === undefined) return;
    let dragged: ThreadReference | undefined;
    const reset = () => {
      dragged = undefined;
      setReference(null);
      setComposerRect(null);
    };
    const clearHover = () => {
      setReference(null);
      setComposerRect(null);
    };
    const editable = () => editor.isEditable() && editor.getRootElement() !== null;
    const transferOf = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      return transfer?.types.includes(THREAD_REFERENCE_MIME) && !transfer.types.includes("Files")
        ? transfer
        : null;
    };
    const supported = (candidate: ThreadReference | undefined) => {
      const id = candidate === undefined ? undefined : localThreadId(threadReferenceUri(candidate));
      const session = id === undefined ? undefined : catalog.current[id];
      return session !== undefined && threadReferenceOf(session) !== undefined;
    };
    const resolveCandidate = (transfer: DataTransfer): ThreadReference | undefined => {
      if (dragged !== undefined) return dragged;
      const raw = transfer.getData(THREAD_REFERENCE_MIME);
      if (!raw) return undefined;
      const parsed = parseThreadReferenceDrag(raw);
      return supported(parsed) ? parsed : undefined;
    };
    const insideContainer = (target: EventTarget | null) => {
      if (!(target instanceof Node) || !container.contains(target)) return false;
      const element = target instanceof Element ? target : target.parentElement;
      return element?.closest("[data-conversation-content]") === container;
    };
    const insideTarget = (event: DragEvent) => {
      if (!insideContainer(event.target)) return false;
      if (!composerOnlyRef.current) return true;
      return isEventInComposerZone(event, container);
    };
    const measureComposerRect = (): ComposerAnchorRect | null => {
      if (!composerOnlyRef.current) return null;
      const composerEl =
        container.querySelector<HTMLElement>("[data-composer-card]") ??
        findComposerZoneElement(container);
      if (composerEl === null) return null;
      const containerBounds = container.getBoundingClientRect();
      const bounds = composerEl.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return null;
      return {
        top: bounds.top - containerBounds.top,
        left: bounds.left - containerBounds.left,
        width: bounds.width,
        height: bounds.height,
      };
    };
    const start = (event: DragEvent) => {
      reset();
      const transfer = transferOf(event);
      const candidate =
        transfer === null
          ? undefined
          : parseThreadReferenceDrag(transfer.getData(THREAD_REFERENCE_MIME));
      if (supported(candidate)) dragged = candidate;
    };
    const over = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer === null || !insideTarget(event)) {
        clearHover();
        return;
      }
      const candidate = resolveCandidate(transfer);
      if (!editable() || !supported(candidate)) {
        event.preventDefault();
        event.stopPropagation();
        transfer.dropEffect = "none";
        clearHover();
        return;
      }
      if (editor.dispatchCommand(DRAGOVER_COMMAND, event)) {
        setReference(candidate ?? null);
        setComposerRect(measureComposerRect());
      }
    };
    const leave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) {
        if (composerOnlyRef.current) {
          const composerEl = findComposerZoneElement(container);
          if (composerEl === null || !composerEl.contains(event.relatedTarget)) {
            clearHover();
          }
        }
        return;
      }
      const bounds = container.getBoundingClientRect();
      if (
        event.relatedTarget !== null ||
        event.target === container ||
        event.clientX <= bounds.left ||
        event.clientX >= bounds.right ||
        event.clientY <= bounds.top ||
        event.clientY >= bounds.bottom
      )
        clearHover();
    };
    const drop = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer !== null && insideTarget(event)) {
        const candidate = parseThreadReferenceDrag(transfer.getData(THREAD_REFERENCE_MIME));
        const matchesDragged =
          dragged === undefined ||
          (candidate?.threadId === dragged.threadId && candidate?.hostId === dragged.hostId);
        if (editable() && supported(candidate) && matchesDragged) {
          editor.dispatchCommand(DROP_COMMAND, event);
        } else {
          event.preventDefault();
          event.stopPropagation();
          transfer.dropEffect = "none";
        }
      }
      reset();
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") reset();
    };
    const unregisterEditable = editor.registerEditableListener((value) => {
      if (!value) reset();
    });
    document.addEventListener("dragstart", start);
    document.addEventListener("dragenter", over, true);
    document.addEventListener("dragover", over, true);
    document.addEventListener("dragleave", leave, true);
    document.addEventListener("drop", drop, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", cancel, true);
    return () => {
      unregisterEditable();
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragenter", over, true);
      document.removeEventListener("dragover", over, true);
      document.removeEventListener("dragleave", leave, true);
      document.removeEventListener("drop", drop, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", cancel, true);
    };
  }, [container, editor]);

  if (reference === null) return null;

  if (composerOnly && composerRect !== null) {
    return (
      <div
        className={css.composerOverlay}
        style={{
          top: `${composerRect.top}px`,
          left: `${composerRect.left}px`,
          width: `${composerRect.width}px`,
          height: `${composerRect.height}px`,
        }}
        data-thread-reference-drop="composer"
        role="status"
        aria-live="polite"
      >
        <div className={css.composerInvitation}>
          <span className={css.composerHint}>{t("reference.dropTitle")}</span>
          <span className={css.composerPreview} data-thread-reference-preview>
            <ReferenceIconRegular kind="session" size={16} />
            <span className={css.title}>{reference.title}</span>
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={css.overlay} data-thread-reference-drop role="status" aria-live="polite">
      <div className={css.invitation}>
        <div className={css.hint}>{t("reference.dropTitle")}</div>
        <div className={css.preview} data-thread-reference-preview>
          <ReferenceIconRegular kind="session" size={20} />
          <span className={css.title}>{reference.title}</span>
        </div>
      </div>
    </div>
  );
}
