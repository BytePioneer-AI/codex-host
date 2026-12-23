/** Document drag-and-drop routing shared by all mounted attachment views. */
import type {
  ComposerAttachmentsProps,
  DroppedDirectories,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  ANNOTATED_IMAGE_INSERT_EVENT,
  topModal,
  type AnnotatedImageInsertDetail,
} from "@deepseek-ai/dsh-client-ui-primitives";

/** Directory entries must be read synchronously while the drop payload is available. */
function droppedDirectories(
  dataTransfer: DataTransfer,
  files: readonly File[],
): DroppedDirectories {
  const directories = new Map<File, FileSystemDirectoryEntry | undefined>();
  let fileIndex = 0;
  for (const item of dataTransfer.items) {
    if (item.kind !== "file") continue;
    const file = files[fileIndex++];
    if (typeof item.webkitGetAsEntry !== "function") continue;
    const entry = item.webkitGetAsEntry();
    if (entry?.isDirectory !== true) continue;
    if (file !== undefined) directories.set(file, entry as FileSystemDirectoryEntry);
  }
  return directories;
}

interface DropTarget {
  readonly root: HTMLElement;
  readonly canAcceptDrop: ComposerAttachmentsProps["canAcceptDrop"];
  readonly onAddFiles: ComposerAttachmentsProps["onAddFiles"];
  readonly dragDepth: { current: number };
  readonly setDragActive: (active: boolean) => void;
}

interface DropRegistry {
  readonly document: Document;
  readonly targets: Set<DropTarget>;
  elementDragSource: Element | null;
  active: DropTarget | undefined;
  uninstall?: () => void;
}

const registries = new WeakMap<Document, DropRegistry>();
const GROUP_CHAT_SURFACE = "[data-group-chat-page]";
const EMBEDDED_CONTENT = '[data-conversation-variant="embedded"]';
const SIDE_CHAT_SURFACE = "[data-side-chat-viewer], [data-side-chat-composer]";

function isElementHidden(element: Element): boolean {
  if (element.closest("[inert], [hidden]") !== null) return true;
  const view = element.ownerDocument.defaultView;
  if (view === null) return false;
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const style = view.getComputedStyle(current);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    )
      return true;
  }
  return false;
}

function eventElement(event: Event): Element | null {
  const first = event.composedPath()[0];
  if (first instanceof Element) return first;
  if (first instanceof Node) return first.parentElement;
  if (event.target instanceof Element) return event.target;
  return event.target instanceof Node ? event.target.parentElement : null;
}

function pointPane(document: Document, event: Event): Element | null {
  if (!("clientX" in event) || !("clientY" in event)) return null;
  const { clientX, clientY } = event as DragEvent;
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  for (const pane of document.querySelectorAll<HTMLElement>("[data-split-pane-id]")) {
    if (isElementHidden(pane)) continue;
    const rect = pane.getBoundingClientRect();
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    )
      return pane;
  }
  return null;
}

function foregroundModal(document: Document): Element | undefined {
  return topModal(document);
}

function isRoutableTarget(target: DropTarget, foreground: Element | undefined): boolean {
  return (
    target.root.isConnected &&
    !isElementHidden(target.root) &&
    target.root.closest("[data-content-phase='settling'], [data-phase='settling']") === null &&
    (foreground === undefined || foreground.contains(target.root))
  );
}

function targetAt(
  registry: DropRegistry,
  event: Event,
  origin: Element | null = eventElement(event),
): DropTarget | undefined {
  const foreground = foregroundModal(registry.document);
  if (origin?.closest(SIDE_CHAT_SURFACE) != null) return undefined;
  const group = origin?.closest(GROUP_CHAT_SURFACE) ?? null;
  const candidates = [...registry.targets].filter(
    (target) =>
      isRoutableTarget(target, foreground) && target.root.closest(GROUP_CHAT_SURFACE) === group,
  );
  if (candidates.length === 0) return undefined;
  if (origin !== null && isElementHidden(origin)) return undefined;
  if (foreground !== undefined && (origin === null || !foreground.contains(origin)))
    return undefined;

  const containing = candidates.filter((target) => origin !== null && target.root.contains(origin));
  if (containing.length > 0)
    return containing.find(
      (target) =>
        !containing.some((other) => other.root !== target.root && target.root.contains(other.root)),
    );

  const content = origin?.closest("[data-conversation-content]");
  if (content !== null && content !== undefined) {
    return candidates.find(
      (target) => target.root.closest("[data-conversation-content]") === content,
    );
  }
  const pane =
    origin?.closest("[data-split-pane-id]") ??
    (origin === null ||
    origin === registry.document.body ||
    origin === registry.document.documentElement
      ? pointPane(registry.document, event)
      : null);
  if (pane !== null && pane !== undefined) {
    return candidates.find(
      (target) =>
        target.root.closest("[data-split-pane-id]") === pane &&
        target.root.closest(EMBEDDED_CONTENT) === null &&
        target.root
          .closest("[data-conversation-content]")
          ?.parentElement?.closest("[data-conversation-content]") == null,
    );
  }

  // A single main pane keeps the full-window drop experience. Split views
  // and embedded conversations require an explicit landing surface.
  const main = candidates.filter((target) => {
    const content = target.root.closest("[data-conversation-content]");
    return (
      target.root.closest(EMBEDDED_CONTENT) === null &&
      content?.parentElement?.closest("[data-conversation-content]") == null
    );
  });
  if (group !== null || registry.document.activeElement?.closest(GROUP_CHAT_SURFACE) != null)
    return undefined;
  if (registry.document.querySelector('[data-split-pane="true"]') !== null) return undefined;
  const inWorkspace = main.filter((target) => target.root.closest("[data-split-pane-id]") !== null);
  return inWorkspace.length === 1 ? inWorkspace[0] : main.length === 1 ? main[0] : undefined;
}

function resetTarget(target: DropTarget): void {
  target.dragDepth.current = 0;
  target.setDragActive(false);
}

function resetAll(registry: DropRegistry): void {
  for (const target of registry.targets) resetTarget(target);
  registry.active = undefined;
}

function activate(registry: DropRegistry, target: DropTarget): void {
  if (registry.active !== target) {
    if (registry.active !== undefined) resetTarget(registry.active);
    registry.active = target;
  }
}

function installRegistry(registry: DropRegistry): void {
  const document = registry.document;
  const view = document.defaultView;
  const fileTransfer = (event: DragEvent): DataTransfer | null => {
    const dataTransfer = event.dataTransfer;
    if (dataTransfer === null || !dataTransfer.types.includes("Files")) return null;
    // WebKit replays an earlier image drag's Files on later draggable rows.
    // A detached source cannot receive dragend and must stop blocking intake.
    if (registry.elementDragSource?.isConnected) return null;
    return dataTransfer;
  };
  const onDragStart = (event: DragEvent): void => {
    if (registry.active !== undefined) resetAll(registry);
    const source = event.target;
    registry.elementDragSource =
      source instanceof Element && source.getAttribute("draggable") === "true" ? source : null;
  };
  const onDragEnd = (): void => {
    registry.elementDragSource = null;
    resetAll(registry);
  };
  const onDragEnterCapture = (event: DragEvent): void => {
    if (registry.active === undefined || fileTransfer(event) === null) return;
    if (targetAt(registry, event) === undefined) resetAll(registry);
  };
  const onDragOverCapture = (event: DragEvent): void => {
    if (registry.active === undefined || fileTransfer(event) === null) return;
    if (targetAt(registry, event) === undefined) resetAll(registry);
  };
  const onDropCapture = (): void => {
    if (registry.active !== undefined) resetAll(registry);
  };
  const onDragEnter = (event: DragEvent): void => {
    if (fileTransfer(event) === null) return;
    const target = targetAt(registry, event);
    if (target === undefined) {
      if (registry.active !== undefined) resetAll(registry);
      return;
    }
    event.preventDefault();
    activate(registry, target);
    target.dragDepth.current += 1;
    target.setDragActive(true);
  };
  const onDragOver = (event: DragEvent): void => {
    const dataTransfer = fileTransfer(event);
    if (dataTransfer === null) return;
    const target = targetAt(registry, event);
    if (target === undefined) {
      if (registry.active !== undefined) resetAll(registry);
      if (!event.defaultPrevented && eventElement(event)?.closest(SIDE_CHAT_SURFACE) != null) {
        event.preventDefault();
        dataTransfer.dropEffect = "none";
      }
      return;
    }
    event.preventDefault();
    if (registry.active !== target || target.dragDepth.current === 0) {
      activate(registry, target);
      target.dragDepth.current = 1;
      target.setDragActive(true);
    }
    dataTransfer.dropEffect = target.canAcceptDrop ? "copy" : "none";
  };
  const onDragLeave = (event: DragEvent): void => {
    if (fileTransfer(event) === null || registry.active === undefined) return;
    if (
      event.relatedTarget == null &&
      (event.clientX <= 0 ||
        event.clientY <= 0 ||
        event.clientX >= (view?.innerWidth ?? Infinity) ||
        event.clientY >= (view?.innerHeight ?? Infinity))
    ) {
      resetAll(registry);
      return;
    }
    if (!isRoutableTarget(registry.active, foregroundModal(registry.document))) {
      resetTarget(registry.active);
      registry.active = undefined;
      return;
    }
    const target = targetAt(registry, event);
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    // Entering the next pane can precede the previous pane's final leave.
    if (target !== registry.active) return;
    const relatedElement = related instanceof Element ? related : (related?.parentElement ?? null);
    if (related !== null && targetAt(registry, event, relatedElement) !== target) {
      resetAll(registry);
      return;
    }
    if (related !== null) {
      target.dragDepth.current = Math.max(1, target.dragDepth.current - 1);
      return;
    }
    registry.active.dragDepth.current = Math.max(0, registry.active.dragDepth.current - 1);
    if (registry.active.dragDepth.current === 0) {
      resetTarget(registry.active);
      registry.active = undefined;
    }
  };
  const onDrop = (event: DragEvent): void => {
    const dataTransfer = fileTransfer(event);
    if (dataTransfer === null) return;
    const target = targetAt(registry, event);
    if (registry.active !== undefined) resetAll(registry);
    if (target === undefined) {
      if (!event.defaultPrevented && eventElement(event)?.closest(SIDE_CHAT_SURFACE) != null) {
        event.preventDefault();
      }
      return;
    }
    event.preventDefault();
    if (target.canAcceptDrop) {
      const files = [...dataTransfer.files];
      target.onAddFiles(files, droppedDirectories(dataTransfer, files));
    }
  };
  const onInsertAnnotated = (event: Event): void => {
    if (event.defaultPrevented || !(event instanceof CustomEvent)) return;
    const detail = event.detail as AnnotatedImageInsertDetail | undefined;
    if (detail?.file === undefined) return;
    const target = targetAt(registry, event);
    if (target === undefined) {
      if (detail.scoped === true) {
        event.preventDefault();
        detail.accepted = false;
      }
      return;
    }
    event.preventDefault();
    if (!target.canAcceptDrop) {
      detail.accepted = false;
      return;
    }
    const result = target.onAddFiles([detail.file]);
    detail.accepted = result instanceof Promise ? result : result === true;
  };
  document.addEventListener("dragstart", onDragStart, true);
  document.addEventListener("dragenter", onDragEnterCapture, true);
  document.addEventListener("dragover", onDragOverCapture, true);
  document.addEventListener("drop", onDropCapture, true);
  document.addEventListener("dragenter", onDragEnter);
  document.addEventListener("dragover", onDragOver);
  document.addEventListener("dragleave", onDragLeave);
  document.addEventListener("drop", onDrop);
  document.addEventListener(ANNOTATED_IMAGE_INSERT_EVENT, onInsertAnnotated);
  view?.addEventListener("dragend", onDragEnd, true);
  view?.addEventListener("blur", onDragEnd);
  registry.uninstall = () => {
    document.removeEventListener("dragstart", onDragStart, true);
    document.removeEventListener("dragenter", onDragEnterCapture, true);
    document.removeEventListener("dragover", onDragOverCapture, true);
    document.removeEventListener("drop", onDropCapture, true);
    document.removeEventListener("dragenter", onDragEnter);
    document.removeEventListener("dragover", onDragOver);
    document.removeEventListener("dragleave", onDragLeave);
    document.removeEventListener("drop", onDrop);
    document.removeEventListener(ANNOTATED_IMAGE_INSERT_EVENT, onInsertAnnotated);
    view?.removeEventListener("dragend", onDragEnd, true);
    view?.removeEventListener("blur", onDragEnd);
  };
}

/** Install one attachment view's file-drop listener and register its DOM owner. */
export function installDocumentDropEvents(
  canAcceptDrop: ComposerAttachmentsProps["canAcceptDrop"],
  onAddFiles: ComposerAttachmentsProps["onAddFiles"],
  dragDepth: { current: number },
  setDragActive: (active: boolean) => void,
  root: HTMLElement = globalThis.document.body,
): () => void {
  const document = root.ownerDocument;
  let registry = registries.get(document);
  if (registry === undefined) {
    registry = { document, targets: new Set(), elementDragSource: null, active: undefined };
    registries.set(document, registry);
    installRegistry(registry);
  }
  const target: DropTarget = {
    root,
    canAcceptDrop,
    onAddFiles,
    dragDepth,
    setDragActive,
  };
  registry.targets.add(target);
  return () => {
    if (!registry.targets.delete(target)) return;
    resetTarget(target);
    if (registry.active === target) registry.active = undefined;
    if (registry.targets.size > 0) return;
    registry.uninstall?.();
    registries.delete(document);
  };
}
