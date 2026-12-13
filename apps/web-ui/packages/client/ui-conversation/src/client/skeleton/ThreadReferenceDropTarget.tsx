/** One transient, native drag target for Conversation thread-reference insertion. */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { LexicalEditor } from "lexical";
import { DRAGOVER_COMMAND, DROP_COMMAND } from "lexical";
import { ReferenceIconRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConversationContentProps } from "../contract/slots.ts";
import {
  THREAD_REFERENCE_MIME,
  parseThreadReferenceDrag,
  threadReferenceOf,
  localThreadId,
  threadReferenceUri,
  type ThreadReference,
} from "../thread-reference.ts";
import css from "./ThreadReferenceDropTarget.module.css";

export function ThreadReferenceDropTarget({
  container,
  containerRef,
  editor,
  useSessions,
  t,
  suppressed = false,
}: {
  container: HTMLDivElement | null;
  containerRef?: RefObject<HTMLDivElement | null> | undefined;
  editor: LexicalEditor | undefined;
  useSessions: ConversationContentProps["useSessions"];
  t: ConversationContentProps["t"];
  /** True while the parent split pane owns an active split drop preview. */
  suppressed?: boolean;
}) {
  const byId = useSessions((list) => list.byId);
  const catalog = useRef(byId);
  catalog.current = byId;
  const [reference, setReference] = useState<ThreadReference | null>(null);

  useEffect(() => {
    if (suppressed) setReference(null);
  }, [suppressed]);

  useEffect(() => {
    const resolvedContainer = container ?? containerRef?.current ?? null;
    if (resolvedContainer === null || editor === undefined) return;
    let dragged: ThreadReference | undefined;
    const reset = () => {
      dragged = undefined;
      setReference(null);
    };
    const clearHover = () => {
      setReference(null);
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
      if (!(target instanceof Node) || !resolvedContainer.contains(target)) return false;
      const element = target instanceof Element ? target : target.parentElement;
      return element?.closest("[data-conversation-content]") === resolvedContainer;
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
      if (transfer === null || !insideContainer(event.target)) {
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
      }
    };
    const leave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && resolvedContainer.contains(event.relatedTarget)) {
        return;
      }
      const bounds = resolvedContainer.getBoundingClientRect();
      if (
        event.relatedTarget !== null ||
        event.target === resolvedContainer ||
        event.clientX <= bounds.left ||
        event.clientX >= bounds.right ||
        event.clientY <= bounds.top ||
        event.clientY >= bounds.bottom
      )
        clearHover();
    };
    const drop = (event: DragEvent) => {
      const transfer = transferOf(event);
      if (transfer !== null && insideContainer(event.target)) {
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
  }, [container, containerRef, editor]);

  if (suppressed || reference === null) return null;

  return (
    <div className={css.overlay} data-thread-reference-drop role="status" aria-live="polite">
      <div className={css.invitation}>
        <span className={css.hint}>{t("reference.dropTitle")}</span>
        <span className={css.preview} data-thread-reference-preview>
          <ReferenceIconRegular kind="session" size={15} />
          <span className={css.title}>{reference.title}</span>
        </span>
      </div>
    </div>
  );
}
