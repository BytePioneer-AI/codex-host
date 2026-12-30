/**
 * Post-render conversation message observer (`api.conversation.observeMessages`) for Web extensions.
 *
 * Uses a single reference-counted `MutationObserver` per `Document` so unsubscribed hosts incur
 * zero DOM observation or React render overhead. Defaults to settled (non-streaming) messages,
 * mounts extension UI in isolated host-owned trays outside React-managed text nodes, and isolates
 * every callback and disposer per extension.
 */
import type {
  WebExtensionDispose,
  WebExtensionMessageKind,
  WebExtensionMessageMountOptions,
  WebExtensionMessageMountPosition,
  WebExtensionMessageObserver,
  WebExtensionMessageRole,
  WebExtensionMount,
  WebExtensionObserveMessagesOptions,
  WebExtensionObservedMessage,
} from "@codexhost/shared-contracts";
import css from "./conversation-messages.module.css";

const MESSAGE_SEAT_SELECTOR =
  '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="assistant-step"]';
const CONVERSATION_ROOT_SELECTOR = '[data-conversation-session], [data-cx-region="conversation"]';
const EXTENSION_SLOT_ATTR = "data-cx-web-ext-message-slot";
const EXTENSION_MOUNT_ATTR = "data-cx-web-ext-mount";
const EXTENSION_MESSAGE_MOUNT_ATTR = "data-cx-web-ext-message-mount";
const EXTENSION_ROLE_ATTR = "data-cx-web-ext-role";
const CHAT_NODE_SLOT_SELECTOR = '[data-slot="conversation.chat.node"]';

const OBSERVED_ATTRIBUTES = [
  "data-conversation-session",
  "data-chat-flow-kind",
  "data-chat-node-key",
  "data-chat-flow-key",
  "data-message-id",
  "data-chat-turn",
  "data-chat-group-part",
  "data-chat-empty",
  "hidden",
  "data-turn-process-hidden",
  "data-selection-answer",
  "data-selection-answer-streaming",
  "data-streaming",
  "data-user-bubble",
  "data-sent-message-editor",
];

interface DetectedMessageRecord {
  readonly seat: HTMLElement;
  readonly slotElement: HTMLElement | null;
  readonly element: HTMLElement;
  readonly primaryChild: Element | null;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly nodeKey: string;
  readonly turn: number | null;
  readonly role: WebExtensionMessageRole;
  readonly kind: WebExtensionMessageKind;
  readonly isStreaming: boolean;
}

interface DocumentConversationCoordinator {
  readonly retain: (listener: () => void) => () => void;
}

const documentCoordinators = new WeakMap<Document, DocumentConversationCoordinator>();
const syntheticSeatKeys = new WeakMap<HTMLElement, string>();
let nextSyntheticSeatId = 1;

function seatFallbackKey(seat: HTMLElement): string {
  const existing = syntheticSeatKeys.get(seat);
  if (existing !== undefined) return existing;
  const created = `seat-${nextSyntheticSeatId++}`;
  syntheticSeatKeys.set(seat, created);
  return created;
}

function nonEmptyString(value: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTurnNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isHtmlElementNode(node: Node | null | undefined): node is HTMLElement {
  return (
    node !== null &&
    node !== undefined &&
    node.nodeType === 1 &&
    "getAttribute" in node &&
    "append" in node
  );
}

function directSlotChild(seat: HTMLElement): HTMLElement | null {
  for (let child = seat.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.getAttribute("data-slot") === "conversation.chat.node" && isHtmlElementNode(child)) {
      return child;
    }
  }
  return null;
}

function firstNonExtHtmlElement(parent: HTMLElement | null): HTMLElement | null {
  if (parent === null) return null;
  for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (!child.hasAttribute(EXTENSION_SLOT_ATTR) && isHtmlElementNode(child)) {
      return child;
    }
  }
  return null;
}

function hasRenderableContent(element: HTMLElement): boolean {
  if (element.childElementCount > 0) return true;
  return (element.textContent?.trim().length ?? 0) > 0;
}

function nodeTouchesConversation(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  if (el.closest(`[${EXTENSION_SLOT_ATTR}]`) !== null) return false;
  if (
    el.matches(CONVERSATION_ROOT_SELECTOR) ||
    el.matches(MESSAGE_SEAT_SELECTOR) ||
    el.closest(CONVERSATION_ROOT_SELECTOR) !== null
  ) {
    return true;
  }
  return (
    el.querySelector(CONVERSATION_ROOT_SELECTOR) !== null ||
    el.querySelector(MESSAGE_SEAT_SELECTOR) !== null
  );
}

function shouldReconcileMutations(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    const target = record.target;
    if (target.nodeType === 1) {
      const targetEl = target as Element;
      if (targetEl.closest(`[${EXTENSION_SLOT_ATTR}]`) !== null) continue;
      if (
        record.type === "attributes" &&
        (record.attributeName === "data-conversation-session" ||
          targetEl.matches(CONVERSATION_ROOT_SELECTOR) ||
          targetEl.closest(CONVERSATION_ROOT_SELECTOR) !== null)
      ) {
        return true;
      }
      if (record.type === "childList") {
        if (targetEl.closest(CONVERSATION_ROOT_SELECTOR) !== null) return true;
        for (const added of record.addedNodes) {
          if (nodeTouchesConversation(added)) return true;
        }
        for (const removed of record.removedNodes) {
          if (nodeTouchesConversation(removed)) return true;
        }
      }
    }
  }
  return false;
}

function getDocumentCoordinator(doc: Document): DocumentConversationCoordinator {
  const existing = documentCoordinators.get(doc);
  if (existing !== undefined) return existing;

  const listeners = new Set<() => void>();
  let observer: MutationObserver | undefined;

  const notifyAll = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[web-native-extensions] conversation coordinator listener failed", error);
      }
    }
  };

  const documentHidden = (): boolean => doc.hidden || doc.visibilityState === "hidden";
  let scheduledFrame: number | undefined;
  let cancelScheduledNotify: (() => void) | undefined;
  const scheduleMicrotaskNotify = (): void => {
    let cancelled = false;
    cancelScheduledNotify = () => {
      cancelled = true;
    };
    queueMicrotask(() => {
      if (cancelled || observer === undefined) return;
      cancelScheduledNotify = undefined;
      notifyAll();
    });
  };
  const scheduleNotify = (): void => {
    if (cancelScheduledNotify !== undefined) return;
    if (!documentHidden() && typeof globalThis.requestAnimationFrame === "function") {
      const frame = globalThis.requestAnimationFrame(() => {
        if (scheduledFrame !== frame) return;
        scheduledFrame = undefined;
        cancelScheduledNotify = undefined;
        if (observer !== undefined) notifyAll();
      });
      scheduledFrame = frame;
      cancelScheduledNotify = () => {
        if (scheduledFrame === frame) scheduledFrame = undefined;
        globalThis.cancelAnimationFrame?.(frame);
      };
      return;
    }
    scheduleMicrotaskNotify();
  };
  const migrateScheduledNotify = (): void => {
    if (scheduledFrame === undefined || !documentHidden()) return;
    cancelScheduledNotify?.();
    cancelScheduledNotify = undefined;
    scheduleMicrotaskNotify();
  };

  const ensureObserving = (): void => {
    if (observer !== undefined || typeof MutationObserver !== "function") return;
    const root = doc.body ?? doc.documentElement;
    if (root === null) return;
    observer = new MutationObserver((records) => {
      if (!shouldReconcileMutations(records)) return;
      scheduleNotify();
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
    doc.addEventListener("visibilitychange", migrateScheduledNotify);
  };

  const stopObserving = (): void => {
    cancelScheduledNotify?.();
    cancelScheduledNotify = undefined;
    scheduledFrame = undefined;
    doc.removeEventListener("visibilitychange", migrateScheduledNotify);
    observer?.disconnect();
    observer = undefined;
  };

  const coordinator: DocumentConversationCoordinator = {
    retain(listener) {
      listeners.add(listener);
      ensureObserving();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopObserving();
          documentCoordinators.delete(doc);
        }
      };
    },
  };

  documentCoordinators.set(doc, coordinator);
  return coordinator;
}

function scanConversationMessages(
  doc: Document,
  readActiveSessionId: () => string | null,
): DetectedMessageRecord[] {
  const seats = doc.querySelectorAll<HTMLElement>(MESSAGE_SEAT_SELECTOR);
  const results: DetectedMessageRecord[] = [];
  let cachedFallbackSessionId: string | null | undefined;

  for (const seat of seats) {
    if (seat.closest(`[${EXTENSION_SLOT_ATTR}]`) !== null) continue;
    if (seat.closest(CONVERSATION_ROOT_SELECTOR) === null) continue;
    if (
      seat.hasAttribute("hidden") ||
      seat.hasAttribute("data-turn-process-hidden") ||
      seat.hasAttribute("data-chat-empty") ||
      seat.getAttribute("data-chat-group-part") === "reasoning" ||
      seat.closest("[data-step-process][hidden], [data-step-process-body][hidden]") !== null
    ) {
      continue;
    }

    const rawKind = seat.getAttribute("data-chat-flow-kind");
    if (rawKind !== "user" && rawKind !== "steering" && rawKind !== "assistant-step") continue;
    const kind: WebExtensionMessageKind = rawKind;
    const role: WebExtensionMessageRole = kind === "assistant-step" ? "assistant" : "user";

    if (role === "user" && seat.querySelector("[data-sent-message-editor]") !== null) {
      continue;
    }

    const slotElement = directSlotChild(seat);
    if (
      slotElement !== null &&
      slotElement.childElementCount === 0 &&
      (slotElement.textContent?.trim().length ?? 0) === 0
    ) {
      continue;
    }

    const element =
      role === "assistant"
        ? (seat.querySelector<HTMLElement>("[data-selection-answer]") ??
          firstNonExtHtmlElement(slotElement) ??
          firstNonExtHtmlElement(seat) ??
          seat)
        : (seat.querySelector<HTMLElement>("[data-user-bubble]") ??
          firstNonExtHtmlElement(slotElement) ??
          firstNonExtHtmlElement(seat) ??
          seat);

    if (!hasRenderableContent(element)) continue;

    const isStreaming =
      role === "assistant" &&
      (element.hasAttribute("data-selection-answer-streaming") ||
        element.querySelector("[data-streaming]") !== null ||
        seat.hasAttribute("data-selection-answer-streaming") ||
        seat.querySelector("[data-streaming]") !== null);

    const sessionAttr = nonEmptyString(
      seat
        .closest<HTMLElement>("[data-conversation-session]")
        ?.getAttribute("data-conversation-session") ?? null,
    );
    let sessionId = sessionAttr;
    if (sessionId === null) {
      if (cachedFallbackSessionId === undefined) {
        cachedFallbackSessionId = readActiveSessionId();
      }
      sessionId = cachedFallbackSessionId ?? "";
    }

    const messageId = nonEmptyString(seat.getAttribute("data-message-id"));
    const nodeKey =
      nonEmptyString(seat.getAttribute("data-chat-node-key")) ??
      nonEmptyString(seat.getAttribute("data-chat-flow-key")) ??
      messageId ??
      seatFallbackKey(seat);
    const turn = parseTurnNumber(seat.getAttribute("data-chat-turn"));
    const primaryChild = element === seat ? null : element.firstElementChild;

    results.push({
      seat,
      slotElement,
      element,
      primaryChild,
      sessionId,
      messageId,
      nodeKey,
      turn,
      role,
      kind,
      isStreaming,
    });
  }

  return results;
}

function ensureHostSlotTray(
  doc: Document,
  seat: HTMLElement,
  role: WebExtensionMessageRole,
  position: WebExtensionMessageMountPosition,
): HTMLElement {
  for (let child = seat.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.getAttribute(EXTENSION_SLOT_ATTR) === position && isHtmlElementNode(child)) {
      if (child.getAttribute(EXTENSION_ROLE_ATTR) !== role) {
        child.setAttribute(EXTENSION_ROLE_ATTR, role);
      }
      return child;
    }
  }
  const tray = doc.createElement("div");
  if (css.slot) tray.className = css.slot;
  tray.setAttribute(EXTENSION_SLOT_ATTR, position);
  tray.setAttribute(EXTENSION_ROLE_ATTR, role);
  if (position === "prepend") {
    const slotChild = seat.querySelector(`:scope > ${CHAT_NODE_SLOT_SELECTOR}`);
    if (slotChild !== null) {
      seat.insertBefore(tray, slotChild);
    } else {
      seat.prepend(tray);
    }
  } else {
    seat.append(tray);
  }
  return tray;
}

function removeHostTrayIfEmpty(tray: HTMLElement): void {
  if (tray.childElementCount === 0 && tray.isConnected) {
    tray.remove();
  }
}

interface ActiveMessageDelivery {
  readonly seat: HTMLElement;
  readonly element: HTMLElement;
  readonly primaryChild: Element | null;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly nodeKey: string;
  readonly turn: number | null;
  readonly kind: WebExtensionMessageKind;
  readonly isStreaming: boolean;
  readonly controller: AbortController;
  readonly mounts: Set<{ dispose: () => void }>;
  disposer: WebExtensionDispose | undefined;
  tornDown: boolean;
}

function sameMessageDelivery(current: ActiveMessageDelivery, next: DetectedMessageRecord): boolean {
  return (
    current.element === next.element &&
    current.primaryChild === next.primaryChild &&
    current.sessionId === next.sessionId &&
    current.messageId === next.messageId &&
    current.nodeKey === next.nodeKey &&
    current.turn === next.turn &&
    current.kind === next.kind &&
    current.isStreaming === next.isStreaming
  );
}

interface SubscriptionRecord {
  readonly dispose: () => void;
  readonly abort: () => void;
}

export interface ExtensionConversationMessageRegistryOptions {
  readonly document: Document;
  readonly extensionId: string;
  readonly extensionSignal: AbortSignal;
  readonly readActiveSessionId: () => string | null;
  readonly readSessionCwd: (sessionId: string) => string | null;
}

/**
 * Per-extension registry for `api.conversation.observeMessages` subscriptions.
 *
 * Manages per-message `AbortSignal`s, safe host-owned attachment trays, error isolation,
 * and shared document `MutationObserver` retention/release.
 */
export class ExtensionConversationMessageRegistry {
  private readonly doc: Document;
  private readonly extensionId: string;
  private readonly extensionSignal: AbortSignal;
  private readonly readActiveSessionId: () => string | null;
  private readonly readSessionCwd: (sessionId: string) => string | null;
  private readonly subscriptions = new Set<SubscriptionRecord>();

  constructor(options: ExtensionConversationMessageRegistryOptions) {
    this.doc = options.document;
    this.extensionId = options.extensionId;
    this.extensionSignal = options.extensionSignal;
    this.readActiveSessionId = options.readActiveSessionId;
    this.readSessionCwd = options.readSessionCwd;
  }

  observeMessages(
    callback: WebExtensionMessageObserver,
    options?: WebExtensionObserveMessagesOptions,
  ): () => void {
    this.extensionSignal.throwIfAborted();
    if (typeof callback !== "function") {
      throw new Error(
        `Web extension "${this.extensionId}" conversation.observeMessages requires a function`,
      );
    }
    const includeStreaming = options?.includeStreaming === true;
    const deliveries = new Map<HTMLElement, ActiveMessageDelivery>();
    let disposed = false;
    let releaseCoordinator: (() => void) | undefined;

    const runDisposerSafely = (disposer: WebExtensionDispose | undefined): void => {
      if (typeof disposer !== "function") return;
      try {
        void Promise.resolve(disposer()).catch((error: unknown) => {
          console.error(
            `[web-native-extensions] conversation.observeMessages cleanup failed (${this.extensionId})`,
            error,
          );
        });
      } catch (error) {
        console.error(
          `[web-native-extensions] conversation.observeMessages cleanup failed (${this.extensionId})`,
          error,
        );
      }
    };

    const cleanupDeliveryMounts = (delivery: ActiveMessageDelivery): void => {
      for (const mountHandle of [...delivery.mounts]) {
        try {
          mountHandle.dispose();
        } catch (error) {
          console.error(
            `[web-native-extensions] conversation.observeMessages mount dispose failed (${this.extensionId})`,
            error,
          );
        }
      }
      delivery.mounts.clear();
    };

    const teardownDelivery = (delivery: ActiveMessageDelivery): void => {
      if (delivery.tornDown) return;
      delivery.tornDown = true;
      if (!delivery.controller.signal.aborted) {
        delivery.controller.abort();
      }
      const currentDisposer = delivery.disposer;
      delivery.disposer = undefined;
      runDisposerSafely(currentDisposer);
      cleanupDeliveryMounts(delivery);
    };

    const deliverMessage = (record: DetectedMessageRecord): void => {
      if (disposed || this.extensionSignal.aborted) return;
      const controller = new AbortController();
      const delivery: ActiveMessageDelivery = {
        seat: record.seat,
        element: record.element,
        primaryChild: record.primaryChild,
        sessionId: record.sessionId,
        messageId: record.messageId,
        nodeKey: record.nodeKey,
        turn: record.turn,
        kind: record.kind,
        isStreaming: record.isStreaming,
        controller,
        mounts: new Set(),
        disposer: undefined,
        tornDown: false,
      };
      deliveries.set(record.seat, delivery);

      const mount = (mountOptions?: WebExtensionMessageMountOptions): WebExtensionMount => {
        if (
          disposed ||
          this.extensionSignal.aborted ||
          delivery.tornDown ||
          controller.signal.aborted
        ) {
          controller.signal.throwIfAborted();
          throw new Error(
            `Web extension "${this.extensionId}" message observation is no longer active`,
          );
        }
        const position: WebExtensionMessageMountPosition =
          mountOptions?.position === "prepend" ? "prepend" : "append";
        const tray = ensureHostSlotTray(this.doc, record.seat, record.role, position);
        const container = this.doc.createElement("div");
        if (css.mount) container.className = css.mount;
        container.setAttribute(EXTENSION_MOUNT_ATTR, this.extensionId);
        container.setAttribute(EXTENSION_MESSAGE_MOUNT_ATTR, this.extensionId);
        tray.append(container);

        let mountDisposed = false;
        const handle: WebExtensionMount = {
          container,
          dispose: () => {
            if (mountDisposed) return;
            mountDisposed = true;
            delivery.mounts.delete(handle);
            container.remove();
            removeHostTrayIfEmpty(tray);
          },
        };
        delivery.mounts.add(handle);
        return handle;
      };

      const cwd = record.sessionId !== "" ? this.readSessionCwd(record.sessionId) : null;
      const payload: WebExtensionObservedMessage = Object.freeze({
        sessionId: record.sessionId,
        messageId: record.messageId,
        nodeKey: record.nodeKey,
        turn: record.turn,
        role: record.role,
        kind: record.kind,
        isStreaming: record.isStreaming,
        cwd,
        element: record.element,
        signal: controller.signal,
        mount,
      });

      try {
        const result = callback(payload);
        if (
          result !== undefined &&
          result !== null &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          void Promise.resolve(result).then(
            (resolved) => {
              if (
                disposed ||
                this.extensionSignal.aborted ||
                delivery.tornDown ||
                controller.signal.aborted
              ) {
                runDisposerSafely(typeof resolved === "function" ? resolved : undefined);
                cleanupDeliveryMounts(delivery);
                return;
              }
              if (typeof resolved === "function") {
                delivery.disposer = resolved;
              }
            },
            (error: unknown) => {
              console.error(
                `[web-native-extensions] conversation.observeMessages listener failed (${this.extensionId})`,
                error,
              );
              teardownDelivery(delivery);
            },
          );
        } else if (typeof result === "function") {
          if (
            disposed ||
            this.extensionSignal.aborted ||
            delivery.tornDown ||
            controller.signal.aborted
          ) {
            runDisposerSafely(result);
            cleanupDeliveryMounts(delivery);
          } else {
            delivery.disposer = result;
          }
        }
      } catch (error) {
        console.error(
          `[web-native-extensions] conversation.observeMessages listener failed (${this.extensionId})`,
          error,
        );
        teardownDelivery(delivery);
      }
    };

    const sync = (): void => {
      if (disposed || this.extensionSignal.aborted) return;
      const detected = scanConversationMessages(this.doc, this.readActiveSessionId);
      const nextBySeat = new Map<HTMLElement, DetectedMessageRecord>();
      for (const record of detected) {
        if (!includeStreaming && record.isStreaming) continue;
        nextBySeat.set(record.seat, record);
      }

      for (const [seat, current] of [...deliveries.entries()]) {
        const next = nextBySeat.get(seat);
        if (next === undefined || !seat.isConnected) {
          deliveries.delete(seat);
          teardownDelivery(current);
          continue;
        }
        if (!sameMessageDelivery(current, next)) {
          deliveries.delete(seat);
          teardownDelivery(current);
        }
      }

      for (const record of nextBySeat.values()) {
        if (disposed || this.extensionSignal.aborted) break;
        if (deliveries.has(record.seat)) continue;
        deliverMessage(record);
      }
    };

    const coordinator = getDocumentCoordinator(this.doc);
    releaseCoordinator = coordinator.retain(sync);

    const subscription: SubscriptionRecord = {
      abort: () => {
        for (const delivery of deliveries.values()) {
          if (!delivery.controller.signal.aborted) {
            delivery.controller.abort();
          }
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.subscriptions.delete(subscription);
        releaseCoordinator?.();
        releaseCoordinator = undefined;
        for (const delivery of [...deliveries.values()]) {
          teardownDelivery(delivery);
        }
        deliveries.clear();
      },
    };

    this.subscriptions.add(subscription);
    sync();

    return () => {
      subscription.dispose();
    };
  }

  abortAll(): void {
    for (const subscription of [...this.subscriptions]) {
      subscription.abort();
    }
  }

  disposeAll(): void {
    for (const subscription of [...this.subscriptions]) {
      subscription.dispose();
    }
    this.subscriptions.clear();
  }
}
