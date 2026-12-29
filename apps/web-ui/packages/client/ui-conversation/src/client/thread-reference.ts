import { encodeThreadLinkComponent } from "@codexhost/shared-contracts/constants";

/** Native Thread references shared by messages, sidebar drag, menu, and Composer. */
export const THREAD_REFERENCE_MIME = "application/x-codexhost-thread-reference";
export const THREAD_REFERENCE_SOURCE = "codexhost-thread";
const REMOTE_HOST_ID_PATTERN = /^remote-(?:peer:|ssh(?:-|:)|control:).+/u;

/**
 * Bare message links, excluding surrounding prose punctuation and embedded URL schemes.
 * The link itself is capture group 1; match 0 may include one leading boundary character
 * because Safari 15 does not support RegExp lookbehind assertions.
 */
export const THREAD_LINK_PATTERN =
  /(?:^|[^\w:/])((?:codex:\/\/threads\/|thread:\/\/)[^\s<>()\[\]`"'，。！？；：、（）【】「」『』《》“”‘’]*[^\s<>()\[\]`"'，。！？；：、（）【】「」『』《》“”‘’.,;:!])/gu;

export interface ThreadReference {
  threadId: string;
  hostId: string;
  title: string;
}

export interface ThreadLinkTargets {
  readonly sessionId: string;
  /**
   * Secondary Session identity when an explicit `?hostId=local` link appears inside a remote
   * session: the remote host's own links carry `?hostId=local`, while one-way unpaired links
   * from the viewing host also land verbatim with `?hostId=local`.
   */
  readonly fallbackSessionId?: string | undefined;
}

function encodeRemoteSessionId(hostId: string, threadId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  return (
    "web-remote:" +
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "")
  );
}

export function threadReferenceOf(session: {
  id: string;
  blank: boolean;
  title?: string | undefined;
  projectionValues?: { threadReference?: { hostId: string; threadId?: string } | null } | undefined;
}): ThreadReference | undefined {
  const reference = session.projectionValues?.threadReference;
  if (session.blank || !reference?.hostId) return;
  if (
    reference.hostId !== "local" &&
    (!REMOTE_HOST_ID_PATTERN.test(reference.hostId) || !reference.threadId)
  )
    return;
  return {
    threadId: reference.threadId ?? session.id,
    hostId: reference.hostId,
    title:
      session.title?.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim() || session.id.slice(0, 8),
  };
}

export function threadReferenceUri(reference: ThreadReference): string {
  return `thread://${encodeThreadLinkComponent(reference.threadId)}?hostId=${encodeThreadLinkComponent(reference.hostId)}`;
}

/**
 * Web Session identity for a native Thread link, optionally scoped to the viewing Session's host.
 * Explicit `thread://<id>?hostId=<hostId>` always honors its declared host; `codex://threads/<id>`
 * resolves on `defaultHostId`; bare `thread://<id>` resolves only when scoped to a valid remote host.
 */
export function resolveThreadLinkSessionId(
  href: string,
  defaultHostId = "local",
): string | undefined {
  if (href.trim() !== href) return;
  const hostScopedMatch = /^thread:\/\/([^/?#\s<>]+)\?hostId=([^&#\s]+)$/u.exec(href);
  const codexMatch =
    hostScopedMatch === null ? /^codex:\/\/threads\/([^/?#\s<>]+)$/u.exec(href) : null;
  const bareThreadMatch =
    hostScopedMatch === null && codexMatch === null
      ? /^thread:\/\/([^/?#\s<>]+)$/u.exec(href)
      : null;
  const match = hostScopedMatch ?? codexMatch ?? bareThreadMatch;
  if (match?.[1] === undefined) return;
  if (bareThreadMatch !== null && defaultHostId === "local") return;
  try {
    const id = decodeURIComponent(match[1]);
    const hostId =
      hostScopedMatch?.[2] !== undefined ? decodeURIComponent(hostScopedMatch[2]) : defaultHostId;
    if (!id || !hostId || /[\u0000-\u001f\u007f]/u.test(id + hostId)) return;
    if (hostId === "local") return id;
    if (!REMOTE_HOST_ID_PATTERN.test(hostId)) return;
    return encodeRemoteSessionId(hostId, id);
  } catch {
    return undefined;
  }
}

/**
 * Resolve a native Thread link into primary (and optional fallback) Web Session identities.
 * Inside a remote session, an explicit `thread://<id>?hostId=local` link is ambiguous between
 * a Thread local to that remote Peer (its own copy/mention or outbound-translated self-link)
 * and a local Thread sent verbatim before mutual pairing; prefer the remote Peer with a local
 * fallback so both work without corrupting one-way unpaired references.
 */
export function resolveThreadLinkTargets(
  href: string,
  defaultHostId = "local",
): ThreadLinkTargets | undefined {
  const direct = resolveThreadLinkSessionId(href, defaultHostId);
  if (direct === undefined) return undefined;
  const hostScopedMatch = /^thread:\/\/([^/?#\s<>]+)\?hostId=([^&#\s]+)$/u.exec(href);
  if (
    hostScopedMatch?.[2] !== undefined &&
    defaultHostId !== "local" &&
    REMOTE_HOST_ID_PATTERN.test(defaultHostId) &&
    !/[\u0000-\u001f\u007f]/u.test(defaultHostId)
  ) {
    try {
      if (decodeURIComponent(hostScopedMatch[2]) === "local") {
        return {
          sessionId: encodeRemoteSessionId(defaultHostId, direct),
          fallbackSessionId: direct,
        };
      }
    } catch {
      return undefined;
    }
  }
  return { sessionId: direct };
}

/**
 * Narrow an ambiguous remote/local target pair using already-loaded Session knowledge so
 * hover/middle-click URLs and immediate opens hit the known host without an extra lookup.
 */
export function orderThreadLinkTargets(
  targets: ThreadLinkTargets,
  isKnown: (sessionId: string) => boolean,
): ThreadLinkTargets {
  if (targets.fallbackSessionId === undefined) return targets;
  const primaryKnown = isKnown(targets.sessionId);
  const fallbackKnown = isKnown(targets.fallbackSessionId);
  if (primaryKnown && !fallbackKnown) return { sessionId: targets.sessionId };
  if (fallbackKnown && !primaryKnown) return { sessionId: targets.fallbackSessionId };
  return targets;
}

/** Web Session identity for an explicit native Thread link, never inferred from titles. */
export function localThreadId(href: string): string | undefined {
  return resolveThreadLinkSessionId(href, "local");
}

export function threadReferenceInsert(reference: ThreadReference) {
  const label = reference.title.replace(/[\\`*{}[\]()#+.!_<>|~-]/gu, (char) => `\\${char}`);
  const text = `[@${label}](${threadReferenceUri(reference)})`;
  return {
    source: THREAD_REFERENCE_SOURCE,
    ref: text,
    label: reference.title,
    appearance: "session" as const,
    clipboardText: text,
  };
}

export function parseThreadReferenceDrag(text: string): ThreadReference | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object") return;
    const { threadId, hostId, title } = value as Record<string, unknown>;
    if (
      typeof threadId !== "string" ||
      !threadId ||
      typeof hostId !== "string" ||
      !hostId ||
      (hostId !== "local" && !REMOTE_HOST_ID_PATTERN.test(hostId)) ||
      typeof title !== "string"
    )
      return;
    return threadReferenceOf({
      id: threadId,
      blank: false,
      title,
      projectionValues: { threadReference: { hostId, threadId } },
    });
  } catch {
    return;
  }
}

interface ActiveThreadReferenceDrag {
  readonly reference: ThreadReference;
  readonly sourceElement: Element;
  readonly document: Document;
  readonly dispose: () => void;
}

let activeThreadDrag: ActiveThreadReferenceDrag | null = null;

function isSameDocumentTarget(target: EventTarget | null, doc: Document): boolean {
  if (target === null) return false;
  if (target === doc || target === doc.defaultView) return true;
  if ("ownerDocument" in target) {
    return (target as Node).ownerDocument === doc;
  }
  return false;
}

function matchesDragDocument(
  event: DragEvent,
  doc: Document,
  fallbackDoc?: Document | null,
): boolean {
  if (event.target !== null) return isSameDocumentTarget(event.target, doc);
  if (event.currentTarget !== null) return isSameDocumentTarget(event.currentTarget, doc);
  return fallbackDoc === doc;
}

function activeThreadReferenceDrag(
  event: DragEvent,
  fallbackDoc?: Document | null,
): ThreadReference | undefined {
  const current = activeThreadDrag;
  if (current === null) return undefined;
  if (!current.sourceElement.isConnected) {
    clearThreadReferenceDrag();
    return undefined;
  }
  if (!matchesDragDocument(event, current.document, fallbackDoc)) return undefined;
  return current.reference;
}

function dataTransferThreadReference(transfer: DataTransfer | null): DataTransfer | null {
  return transfer !== null &&
    transfer.types.includes(THREAD_REFERENCE_MIME) &&
    !transfer.types.includes("Files")
    ? transfer
    : null;
}

/** Clear any active in-document thread drag and detach its document/window listeners. */
export function clearThreadReferenceDrag(): void {
  const current = activeThreadDrag;
  if (current === null) return;
  activeThreadDrag = null;
  current.dispose();
}

/**
 * Record an in-document sidebar thread drag so WebKit/WKWebView clipboard contamination
 * (stale `Files` types and dropped custom MIME data) cannot break split or reference drops.
 */
export function beginThreadReferenceDrag(reference: ThreadReference, sourceElement: Element): void {
  clearThreadReferenceDrag();
  const doc = sourceElement.ownerDocument;
  const view = doc.defaultView;
  const clear = () => {
    clearThreadReferenceDrag();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") clearThreadReferenceDrag();
  };
  doc.addEventListener("dragstart", clear, true);
  doc.addEventListener("drop", clear);
  if (view !== null) {
    view.addEventListener("dragend", clear, true);
    view.addEventListener("blur", clear);
    view.addEventListener("keydown", onKeyDown, true);
  } else {
    doc.addEventListener("dragend", clear, true);
    doc.addEventListener("keydown", onKeyDown, true);
  }
  activeThreadDrag = {
    reference,
    sourceElement,
    document: doc,
    dispose: () => {
      doc.removeEventListener("dragstart", clear, true);
      doc.removeEventListener("drop", clear);
      if (view !== null) {
        view.removeEventListener("dragend", clear, true);
        view.removeEventListener("blur", clear);
        view.removeEventListener("keydown", onKeyDown, true);
      } else {
        doc.removeEventListener("dragend", clear, true);
        doc.removeEventListener("keydown", onKeyDown, true);
      }
    },
  };
}

/** Whether a drag event represents an active in-document or DataTransfer thread drag. */
export function hasThreadReferenceDrag(event: DragEvent, fallbackDoc?: Document | null): boolean {
  return (
    activeThreadReferenceDrag(event, fallbackDoc) !== undefined ||
    dataTransferThreadReference(event.dataTransfer) !== null
  );
}

/** Read the dragged thread reference from the in-document channel or DataTransfer fallback. */
export function readThreadReferenceDrag(
  event: DragEvent,
  fallbackDoc?: Document | null,
): ThreadReference | undefined {
  const active = activeThreadReferenceDrag(event, fallbackDoc);
  if (active !== undefined) return active;
  const transfer = dataTransferThreadReference(event.dataTransfer);
  if (transfer === null) return undefined;
  const raw = transfer.getData(THREAD_REFERENCE_MIME);
  return raw ? parseThreadReferenceDrag(raw) : undefined;
}
