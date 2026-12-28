/**
 * Document-level paste routing across every mounted composer.
 *
 * A file paste outside an editable control addresses at most one composer:
 * the one that most recently held focus while it can accept files, otherwise
 * the main Conversation's composer while it can. A composer inside a hidden or
 * inert subtree, behind the foreground modal dialog or menu, or outside an
 * active Group Chat surface is never addressed.
 */
import {
  ANNOTATED_IMAGE_INSERT_EVENT,
  topModal,
  type AnnotatedImageInsertDetail,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ComposerFileIntake, ComposerFileIntakeTarget } from "../contract/slots.ts";

/** Controls that own their own paste; the document-level route never takes it from them. */
const EDITABLE =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm';

/** Surface selector for Group Chat, which manages its own composer and attachments. */
const GROUP_CHAT_SURFACE = "[data-group-chat-page]";

/** Split-pane focus markers published by ConversationPanel. */
const SPLIT_PANE_FOCUSED = '[data-split-pane="true"][data-split-focused="true"]';
const SPLIT_PANE_UNFOCUSED = '[data-split-pane="true"][data-split-focused="false"]';

/** Settling conversation surfaces keep composer seats mounted but hidden until layout resolves. */
const SETTLING_SURFACE = '[data-content-phase="settling"], [data-phase="settling"]';

/** Whether an element or one of its ancestors is inert, hidden, or not visibly rendered. */
function isElementHidden(element: Element): boolean {
  if (element.closest("[inert], [hidden]") !== null) return true;
  const view = element.ownerDocument.defaultView;
  if (view === null) return false;
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const style = view.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") return true;
  }
  return false;
}

/**
 * Clipboard files in clipboard order, with members the entry API reports as directories.
 * @param transfer - clipboard payload of one paste event.
 * @returns the pasted files and their directory members with entries; empty when the payload has no file item.
 */
export function clipboardFiles(transfer: DataTransfer): {
  files: File[];
  directories: Map<File, FileSystemDirectoryEntry | undefined>;
} {
  const files: File[] = [];
  const directories = new Map<File, FileSystemDirectoryEntry | undefined>();
  for (const item of transfer.items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file === null) continue;
    files.push(file);
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry?.isDirectory === true) directories.set(file, entry as FileSystemDirectoryEntry);
  }
  return { files, directories };
}

/** Whether a paste event or current focus belongs to a Group Chat surface outside this target. */
function blockedByGroupChat(
  document: Document,
  origin: Element | null,
  card: HTMLElement,
): boolean {
  if (card.closest(GROUP_CHAT_SURFACE) !== null) return false;
  if (origin?.closest(GROUP_CHAT_SURFACE) != null) return true;
  const active = document.activeElement;
  return active instanceof Element && active.closest(GROUP_CHAT_SURFACE) !== null;
}

/**
 * Create the paste router shared by the composers of one plugin instance.
 * Its document listeners exist only while at least one composer is registered.
 * @returns the registration callback injected into each composer.
 */
export function createComposerFileIntake(): ComposerFileIntake {
  const targets = new Set<ComposerFileIntakeTarget>();
  let focused: ComposerFileIntakeTarget | undefined;
  let uninstall: (() => void) | undefined;

  const addressable = (document: Document, origin: Element | null): ComposerFileIntakeTarget[] => {
    const foreground = topModal(document);
    return [...targets].filter(
      (target) =>
        target.card.isConnected &&
        target.card.closest(SETTLING_SURFACE) === null &&
        !isElementHidden(target.card) &&
        (foreground === undefined || foreground.contains(target.card)) &&
        !blockedByGroupChat(document, origin, target.card),
    );
  };
  const pasteTarget = (
    document: Document,
    origin: Element | null,
  ): ComposerFileIntakeTarget | undefined => {
    const candidates = addressable(document, origin).filter((target) => target.accepts());
    if (
      focused !== undefined &&
      candidates.includes(focused) &&
      focused.card.closest(SPLIT_PANE_UNFOCUSED) === null
    )
      return focused;
    const focusedSplitPane = candidates.find(
      (target) => target.occurrence === "main" && target.card.closest(SPLIT_PANE_FOCUSED) !== null,
    );
    if (focusedSplitPane !== undefined) return focusedSplitPane;
    return candidates.find((target) => target.occurrence === "main");
  };

  const install = (document: Document): (() => void) => {
    const focusin = (event: FocusEvent): void => {
      // Document focusin events always target a node of this document.
      const node = event.target as Node;
      const target = [...targets].find((candidate) => candidate.card.contains(node));
      if (target !== undefined) focused = target;
    };
    const paste = (event: ClipboardEvent): void => {
      // A focused composer editor consumes its own paste before bubbling here.
      if (event.defaultPrevented || event.clipboardData === null) return;
      // The first path entry sees through shadow roots, which retarget event.target to their host.
      const firstTarget = event.composedPath()[0];
      const origin =
        firstTarget instanceof Element
          ? firstTarget
          : firstTarget instanceof Node
            ? firstTarget.parentElement
            : null;
      if (origin?.closest(EDITABLE) != null) return;
      const { files, directories } = clipboardFiles(event.clipboardData);
      if (files.length === 0) return;
      const target = pasteTarget(document, origin);
      if (target === undefined) return;
      event.preventDefault();
      target.add(files, directories.size === 0 ? undefined : directories);
    };
    const insertAnnotated = (event: Event): void => {
      if (event.defaultPrevented || !(event instanceof CustomEvent)) return;
      const detail = event.detail as AnnotatedImageInsertDetail | undefined;
      if (detail?.file === undefined) return;
      const firstTarget = event.composedPath()[0];
      const origin =
        firstTarget instanceof Element
          ? firstTarget
          : firstTarget instanceof Node
            ? firstTarget.parentElement
            : null;
      const originContent = origin?.closest("[data-conversation-content]") ?? null;
      const originPane = origin?.closest("[data-split-pane-id]") ?? null;
      if (detail.scoped === true || originContent !== null || originPane !== null) {
        const candidates = addressable(document, origin);
        const scopedTarget =
          originContent !== null
            ? candidates.find(
                (candidate) =>
                  candidate.card.closest("[data-conversation-content]") === originContent,
              )
            : originPane !== null
              ? candidates.find(
                  (candidate) =>
                    candidate.card.closest("[data-split-pane-id]") === originPane &&
                    candidate.occurrence === "main",
                )
              : undefined;
        event.preventDefault();
        if (scopedTarget === undefined || !scopedTarget.accepts()) {
          detail.accepted = false;
          return;
        }
        const result = scopedTarget.add([detail.file]);
        detail.accepted = result instanceof Promise ? result : result === true;
        return;
      }
      const target = pasteTarget(document, origin);
      if (target === undefined) return;
      event.preventDefault();
      const result = target.add([detail.file]);
      detail.accepted = result instanceof Promise ? result : result === true;
    };
    document.addEventListener("focusin", focusin, true);
    document.addEventListener("paste", paste);
    document.addEventListener(ANNOTATED_IMAGE_INSERT_EVENT, insertAnnotated);
    return () => {
      document.removeEventListener("focusin", focusin, true);
      document.removeEventListener("paste", paste);
      document.removeEventListener(ANNOTATED_IMAGE_INSERT_EVENT, insertAnnotated);
    };
  };

  return (target) => {
    targets.add(target);
    const document = target.card.ownerDocument;
    if (target.card.contains(document.activeElement)) focused = target;
    uninstall ??= install(document);
    return () => {
      targets.delete(target);
      if (focused === target) focused = undefined;
      if (targets.size > 0) return;
      uninstall?.();
      uninstall = undefined;
    };
  };
}
