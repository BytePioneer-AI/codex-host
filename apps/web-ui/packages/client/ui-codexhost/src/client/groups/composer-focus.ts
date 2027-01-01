/** Focus preservation, sending-state input guards, and DOM helpers for GroupComposer textarea. */
import { useCallback, useEffect, useMemo, useRef, type MouseEvent, type RefObject } from "react";
import {
  foregroundModals,
  hasCoarsePrimaryPointer,
  isBehindModal,
  modalSelector,
  shouldAutoFocusTextInput,
  topModal,
} from "@deepseek-ai/dsh-client-ui-primitives";

export type GroupComposerSendFocusSource = "enter" | "button" | "programmatic";

export interface GroupComposerSendFocusGuard {
  /** Detach in-flight focus listeners without changing focus. */
  dispose(): void;
  /** Detach listeners and restore textarea focus when the send still owns focus safely. */
  finish(options: { readonly stillActiveRoom: boolean }): void;
}

export interface GroupComposerReplyFocusLike {
  readonly roomId: string;
  readonly seq: number;
}

export interface GroupComposerImeStateLike {
  isActiveComposition(): boolean;
}

export interface UseGroupComposerFocusOptions {
  readonly roomId: string;
  readonly text: string;
  readonly replyTarget: unknown;
  readonly hasExternalDraftStore: boolean;
  readonly replyFocusRequest: GroupComposerReplyFocusLike | null;
  readonly imeGuard: GroupComposerImeStateLike;
}

export interface GroupComposerFocusController {
  readonly composerBoxRef: RefObject<HTMLDivElement | null>;
  readonly sendBtnRef: RefObject<HTMLButtonElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly syncTextareaHeight: (
    el: HTMLTextAreaElement,
    currentText: string,
    allowShrink: boolean,
  ) => void;
  readonly flushPendingReplyFocus: () => void;
  readonly cancelPendingReplyFocus: () => void;
  readonly handleSendButtonMouseDown: (
    event: Pick<MouseEvent<HTMLButtonElement>, "button" | "preventDefault">,
    options: { readonly showStopAll: boolean; readonly disabled: boolean },
  ) => void;
  readonly captureSendGuard: (source: GroupComposerSendFocusSource) => GroupComposerSendFocusGuard;
  readonly activateSendGuard: (guard: GroupComposerSendFocusGuard) => void;
  readonly finishSendGuard: (guard: GroupComposerSendFocusGuard, stillActiveRoom: boolean) => void;
}

function isDomNode(value: EventTarget | null): value is Node {
  return typeof value === "object" && value !== null && "nodeType" in value;
}

function isOpenShadowRoot(node: Node): node is ShadowRoot {
  return typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot;
}

/** Return the deepest focused element, piercing open Shadow Roots (e.g. Codex Desktop surfaces). */
function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/** Return the true originating target across open Shadow DOM boundaries. */
function eventOriginTarget(event: Event): EventTarget | null {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  return path[0] ?? event.target;
}

/** Check whether an event originated inside `node`, piercing open Shadow DOM boundaries. */
function eventTargetsNode(event: Event, node: Node | null): boolean {
  if (node === null) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(node)) return true;
  const target = path[0] ?? event.target;
  return isDomNode(target) && node.contains(target);
}

/** Whether desktop-style automatic composer focus is allowed without raising a touch keyboard. */
export function allowsDesktopComposerAutoFocus(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (typeof navigator.userAgent !== "string" || navigator.userAgent.trim() === "") return false;
  return shouldAutoFocusTextInput() && !hasCoarsePrimaryPointer();
}

/**
 * Prevent a desktop primary-button mousedown on the Send button from pulling focus away from the
 * focused composer textarea. Skips when IME composition is active (so clicking Send blurs and
 * commits the composition cleanly before click) and on touch/coarse-pointer surfaces.
 */
export function shouldKeepComposerFocusOnSendMouseDown(options: {
  readonly button: number;
  readonly showStopAll: boolean;
  readonly disabled: boolean;
  readonly isComposing?: boolean;
  readonly textarea: HTMLTextAreaElement | null;
}): boolean {
  if (options.button !== 0 || options.showStopAll || options.disabled || options.isComposing) {
    return false;
  }
  if (!allowsDesktopComposerAutoFocus()) return false;
  const textarea = options.textarea;
  return textarea !== null && deepActiveElement(textarea.ownerDocument) === textarea;
}

/** Keys that must not submit, repeat-send, or delete mention tokens while a send is in flight. */
export function shouldBlockSendingKeyDown(event: {
  readonly key: string;
  readonly shiftKey: boolean;
}): boolean {
  return (
    (event.key === "Enter" && !event.shiftKey) ||
    event.key === "Backspace" ||
    event.key === "Delete"
  );
}

function isBlockedByForegroundModal(doc: Document, textarea: HTMLTextAreaElement): boolean {
  if (isBehindModal(textarea)) return true;
  const docModal = topModal(doc);
  if (docModal !== undefined && !docModal.contains(textarea)) return true;
  const rootNode = textarea.getRootNode();
  if (isOpenShadowRoot(rootNode)) {
    const shadowModal = foregroundModals(
      doc,
      rootNode.querySelectorAll<HTMLElement>(modalSelector),
    ).at(-1);
    if (shadowModal !== undefined && !shadowModal.contains(textarea)) return true;
  }
  return false;
}

/**
 * Track user focus movement during an in-flight group send and restore focus to the textarea
 * once the send settles, unless the user focused another control, dismissed focus outside the
 * composer, switched rooms, opened a modal, or is on a coarse-pointer / mobile device.
 */
export function createGroupComposerSendFocusGuard(options: {
  readonly source: GroupComposerSendFocusSource;
  readonly textarea: HTMLTextAreaElement | null;
  readonly composerBox: HTMLElement | null;
  readonly sendButton: HTMLButtonElement | null;
}): GroupComposerSendFocusGuard {
  const { source, textarea, composerBox, sendButton } = options;
  if (textarea === null) {
    return { dispose() {}, finish() {} };
  }

  const doc = textarea.ownerDocument;
  const rootNode = textarea.getRootNode();
  const shadowHost = isOpenShadowRoot(rootNode) ? rootNode.host : null;
  const isNeutralContainer = (el: EventTarget | null): boolean =>
    el === null ||
    el === doc.body ||
    el === doc.documentElement ||
    (shadowHost !== null && el === shadowHost);

  const initialActive = deepActiveElement(doc);
  const startedInTextarea = initialActive === textarea;
  const startedInComposer =
    initialActive !== null && (composerBox?.contains(initialActive) ?? false);
  const startedNeutral = isNeutralContainer(initialActive);

  const eligible =
    source === "button"
      ? allowsDesktopComposerAutoFocus() &&
        (startedInTextarea || startedInComposer || startedNeutral)
      : startedInTextarea;

  if (!eligible) {
    return { dispose() {}, finish() {} };
  }

  let disposed = false;
  let userMovedFocus = false;

  const onTextareaBlur = (event: FocusEvent): void => {
    if (event.relatedTarget !== sendButton) {
      userMovedFocus = true;
    }
  };

  const onDocFocusIn = (event: FocusEvent): void => {
    const target = eventOriginTarget(event);
    if (target !== textarea && target !== sendButton && !isNeutralContainer(target)) {
      userMovedFocus = true;
    }
  };

  const onDocPointerDown = (event: Event): void => {
    if (composerBox === null) return;
    const target = eventOriginTarget(event);
    if (!isDomNode(target)) return;
    if (!eventTargetsNode(event, composerBox)) {
      userMovedFocus = true;
    }
  };

  textarea.addEventListener("blur", onTextareaBlur);
  doc.addEventListener("focusin", onDocFocusIn, true);
  doc.addEventListener("pointerdown", onDocPointerDown, true);
  doc.addEventListener("mousedown", onDocPointerDown, true);

  const detach = (): void => {
    if (disposed) return;
    disposed = true;
    textarea.removeEventListener("blur", onTextareaBlur);
    doc.removeEventListener("focusin", onDocFocusIn, true);
    doc.removeEventListener("pointerdown", onDocPointerDown, true);
    doc.removeEventListener("mousedown", onDocPointerDown, true);
  };

  return {
    dispose: detach,
    finish({ stillActiveRoom }): void {
      const wasDisposed = disposed;
      detach();
      if (wasDisposed || !stillActiveRoom || userMovedFocus || !textarea.isConnected) return;
      if (isBlockedByForegroundModal(doc, textarea)) return;
      const currentActive = deepActiveElement(doc);
      if (currentActive === textarea) return;
      const focusStillOwnedOrDropped =
        isNeutralContainer(currentActive) || currentActive === sendButton;
      if (!focusStillOwnedOrDropped) return;
      if (!allowsDesktopComposerAutoFocus()) return;
      textarea.focus({ preventScroll: true });
    },
  };
}

/** Own GroupComposer textarea refs, height sizing, reply focus, and in-flight send focus guards. */
export function useGroupComposerFocus({
  roomId,
  text,
  replyTarget,
  hasExternalDraftStore,
  replyFocusRequest,
  imeGuard,
}: UseGroupComposerFocusOptions): GroupComposerFocusController {
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const sendBtnRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaHeightDirtyRef = useRef(false);
  const prevRoomIdRef = useRef(roomId);
  const lastHandledReplySeqRef = useRef(0);
  const pendingReplyFocusRef = useRef(false);
  const activeSendFocusRef = useRef<GroupComposerSendFocusGuard | null>(null);
  const imeGuardRef = useRef(imeGuard);
  imeGuardRef.current = imeGuard;
  const textRef = useRef(text);
  textRef.current = text;

  const disposeSendFocus = useCallback((): void => {
    activeSendFocusRef.current?.dispose();
    activeSendFocusRef.current = null;
  }, []);

  useEffect(() => disposeSendFocus, [disposeSendFocus]);

  const cancelPendingReplyFocus = useCallback((): void => {
    pendingReplyFocusRef.current = false;
  }, []);

  const scheduleReplyFocus = useCallback((): void => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el && !imeGuardRef.current.isActiveComposition()) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, []);

  const flushPendingReplyFocus = useCallback((): void => {
    if (!pendingReplyFocusRef.current) return;
    pendingReplyFocusRef.current = false;
    scheduleReplyFocus();
  }, [scheduleReplyFocus]);

  const syncTextareaHeight = useCallback(
    (el: HTMLTextAreaElement, currentText: string, allowShrink: boolean): void => {
      if (currentText === "" && !textareaHeightDirtyRef.current) return;
      if (currentText === "") {
        textareaHeightDirtyRef.current = false;
        el.style.height = "";
        return;
      }
      textareaHeightDirtyRef.current = true;
      if (allowShrink) {
        el.style.height = "auto";
        el.style.height = `${Math.min(168, Math.max(36, el.scrollHeight))}px`;
        return;
      }
      const nextHeight = Math.min(168, Math.max(36, el.scrollHeight));
      if (nextHeight > el.clientHeight) {
        el.style.height = `${nextHeight}px`;
      }
    },
    [],
  );

  // Reset per-room focus/height state BEFORE reply focus and auto-resize effects run so reusing
  // GroupComposer across rooms without a React key measures the new room's draft height cleanly.
  useEffect(() => {
    if (prevRoomIdRef.current === roomId) return;
    prevRoomIdRef.current = roomId;
    pendingReplyFocusRef.current = false;
    disposeSendFocus();
    textareaHeightDirtyRef.current = false;
    const el = textareaRef.current;
    if (el) {
      el.style.height = "";
      syncTextareaHeight(el, textRef.current, !imeGuardRef.current.isActiveComposition());
    }
  }, [roomId, disposeSendFocus, syncTextareaHeight]);

  // Auto-focus the composer and move the caret to the end on desktop mount or room switch,
  // while skipping touch/mobile surfaces (to avoid raising the on-screen keyboard) and open modals.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || el.disabled || el.readOnly) return;
    if (imeGuardRef.current.isActiveComposition()) return;
    if (!allowsDesktopComposerAutoFocus()) return;
    if (isBlockedByForegroundModal(el.ownerDocument, el)) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
    if (el.scrollHeight > el.clientHeight) {
      el.scrollTop = el.scrollHeight;
    }
  }, [roomId]);

  // Focus the composer when user clicks Reply without mutating the draft text.
  // Reply wake is controlled explicitly via the quote bar toggle instead of auto-inserting `@member`.
  useEffect(() => {
    if (replyTarget === null) {
      pendingReplyFocusRef.current = false;
      return;
    }
    if (hasExternalDraftStore) {
      if (
        replyFocusRequest === null ||
        replyFocusRequest.roomId !== roomId ||
        replyFocusRequest.seq === lastHandledReplySeqRef.current
      ) {
        return;
      }
      lastHandledReplySeqRef.current = replyFocusRequest.seq;
    }
    if (imeGuard.isActiveComposition()) {
      pendingReplyFocusRef.current = true;
      return;
    }
    pendingReplyFocusRef.current = false;
    scheduleReplyFocus();
  }, [replyTarget, hasExternalDraftStore, replyFocusRequest, roomId, imeGuard, scheduleReplyFocus]);

  // Auto-resize textarea height cleanly without forcing layout on an empty mount or collapsing
  // `height: auto` mid-composition.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    syncTextareaHeight(el, text, !imeGuard.isActiveComposition());
  }, [text, imeGuard, syncTextareaHeight]);

  const handleSendButtonMouseDown = useCallback(
    (
      event: Pick<MouseEvent<HTMLButtonElement>, "button" | "preventDefault">,
      state: { readonly showStopAll: boolean; readonly disabled: boolean },
    ): void => {
      if (
        shouldKeepComposerFocusOnSendMouseDown({
          button: event.button,
          showStopAll: state.showStopAll,
          disabled: state.disabled,
          isComposing: imeGuardRef.current.isActiveComposition(),
          textarea: textareaRef.current,
        })
      ) {
        event.preventDefault();
      }
    },
    [],
  );

  const captureSendGuard = useCallback(
    (source: GroupComposerSendFocusSource): GroupComposerSendFocusGuard =>
      createGroupComposerSendFocusGuard({
        source,
        textarea: textareaRef.current,
        composerBox: composerBoxRef.current,
        sendButton: sendBtnRef.current,
      }),
    [],
  );

  const activateSendGuard = useCallback((guard: GroupComposerSendFocusGuard): void => {
    activeSendFocusRef.current?.dispose();
    activeSendFocusRef.current = guard;
  }, []);

  const finishSendGuard = useCallback(
    (guard: GroupComposerSendFocusGuard, stillActiveRoom: boolean): void => {
      if (activeSendFocusRef.current === guard) activeSendFocusRef.current = null;
      guard.finish({ stillActiveRoom });
    },
    [],
  );

  return useMemo<GroupComposerFocusController>(
    () => ({
      composerBoxRef,
      sendBtnRef,
      textareaRef,
      syncTextareaHeight,
      flushPendingReplyFocus,
      cancelPendingReplyFocus,
      handleSendButtonMouseDown,
      captureSendGuard,
      activateSendGuard,
      finishSendGuard,
    }),
    [
      syncTextareaHeight,
      flushPendingReplyFocus,
      cancelPendingReplyFocus,
      handleSendButtonMouseDown,
      captureSendGuard,
      activateSendGuard,
      finishSendGuard,
    ],
  );
}
