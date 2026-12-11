import { committedReactAncestors } from "@codexhost/desktop-control/renderer-bindings";
import {
  hostThreadIdSchema,
  hostTurnIdSchema,
  type HostThreadId,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import type { RendererModelClient } from "./renderer-model-client.js";
import {
  SIDEBAR_THREAD_HOST_ID_ATTRIBUTE,
  SIDEBAR_THREAD_ROW_SELECTOR,
  threadIdFromSidebarRowElement,
} from "./renderer-sidebar-agent-icons.js";

const RESPONSE_CONVERSATION_ATTRIBUTE = "data-response-annotation-conversation";
const TURN_KEY_ATTRIBUTE = "data-content-search-turn-key";
const FORK_CONTROL_SELECTOR = 'button, [role="menuitem"]';
const OPEN_THREAD_TIMEOUT_MS = 5_000;
const FAST_FORK_OWNER_DEPTH = 64;

function abortError(): Error {
  return Object.assign(new Error("Thread opening was aborted"), { name: "AbortError" });
}

export function openRendererThread(
  threadId: HostThreadId,
  options: { hostId?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  const find = (): HTMLElement | null => {
    for (const row of document.querySelectorAll<HTMLElement>(SIDEBAR_THREAD_ROW_SELECTOR)) {
      if (
        (options.hostId === undefined ||
          row.getAttribute(SIDEBAR_THREAD_HOST_ID_ATTRIBUTE) === options.hostId) &&
        threadIdFromSidebarRowElement(row) === threadId
      ) {
        return row;
      }
    }
    return null;
  };
  if (options.signal?.aborted) return Promise.reject(abortError());
  const current = find();
  if (current) {
    current.click();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      window.clearTimeout(timeout);
      observer.disconnect();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (row: HTMLElement): void => {
      if (settled) return;
      settled = true;
      cleanup();
      row.click();
      resolve();
    };
    const observer = new MutationObserver(() => {
      const row = find();
      if (row) finish(row);
    });
    const timeout = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Thread did not appear in the sidebar"));
    }, options.timeoutMs ?? OPEN_THREAD_TIMEOUT_MS);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    const row = find();
    if (row) finish(row);
  });
}

export interface RendererForkTarget {
  control: object;
  isProjectlessConversation: boolean;
  threadId: HostThreadId;
  turnId: HostTurnId;
}

export interface RendererForkDom {
  listen(onFork: (target: RendererForkTarget) => boolean): () => void;
  openThread(threadId: HostThreadId): Promise<void>;
  replay(target: RendererForkTarget): void;
}

export interface RendererForkControl {
  dispose(): void;
}

export interface RendererForkContractInspection {
  annotatedResponseCount: number;
  candidateButtonCount: number;
  verifiedButtonCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstFiber(element: Element): Record<string, unknown> | null {
  const names = Object.getOwnPropertyNames(element).filter((name) =>
    name.startsWith("__reactFiber$"),
  );
  const name = names[0];
  if (names.length !== 1 || !name) return null;
  const value = Object.getOwnPropertyDescriptor(element, name)?.value;
  return isRecord(value) ? value : null;
}

function directForkAncestors(first: Record<string, unknown>): Record<string, unknown>[] {
  const ancestors: Record<string, unknown>[] = [];
  const seen = new Set<Record<string, unknown>>();
  let fiber: Record<string, unknown> | null = first;
  while (fiber && ancestors.length < FAST_FORK_OWNER_DEPTH) {
    if (seen.has(fiber)) return [];
    seen.add(fiber);
    ancestors.push(fiber);
    fiber = isRecord(fiber.return) ? fiber.return : null;
  }
  return ancestors;
}

/** A component (not a DOM element) that owns a callback other than a plain click or Fork. */
function ownsOtherCallback(
  fiber: Record<string, unknown>,
  props: Record<string, unknown>,
): boolean {
  if (typeof fiber.type === "string") return false;
  return Object.keys(props).some(
    (name) =>
      /^on[A-Z]/.test(name) &&
      name !== "onClick" &&
      name !== "onFork" &&
      typeof props[name] === "function",
  );
}

interface ForkOwnerEvidence {
  readonly onForkCallbacks: ReadonlySet<unknown>;
  readonly onSelectBeforeFork: ReadonlySet<unknown>;
  readonly conversationIds: ReadonlySet<string>;
  readonly turnIds: ReadonlySet<string>;
  readonly hostIds: ReadonlySet<string>;
  readonly projectlessStates: ReadonlySet<boolean>;
  readonly blockedByOtherCallbackBeforeFork: boolean;
}

function collectForkOwnerEvidence(
  ancestors: readonly Record<string, unknown>[],
): ForkOwnerEvidence {
  const onForkCallbacks = new Set<unknown>();
  const onSelectBeforeFork = new Set<unknown>();
  const conversationIds = new Set<string>();
  const turnIds = new Set<string>();
  const hostIds = new Set<string>();
  const projectlessStates = new Set<boolean>();
  let blockedByOtherCallbackBeforeFork = false;

  for (const fiber of ancestors) {
    const props = fiber.memoizedProps;
    if (!isRecord(props)) continue;
    const hasOwnFork = typeof props.onFork === "function";
    if (onForkCallbacks.size === 0) {
      if (typeof props.onSelect === "function") {
        onSelectBeforeFork.add(props.onSelect);
      }
      // Copy and Fork share the same action-bar owner and button primitive. The
      // Fork button reaches that owner directly; Copy passes through its own
      // callback owner (onCopy) first, so it must not be treated as Fork.
      if (!hasOwnFork && ownsOtherCallback(fiber, props)) {
        blockedByOtherCallbackBeforeFork = true;
      }
    }
    if (hasOwnFork) onForkCallbacks.add(props.onFork);
    if (typeof props.conversationId === "string") conversationIds.add(props.conversationId);
    if (typeof props.turnId === "string") turnIds.add(props.turnId);
    if (typeof props.hostId === "string") hostIds.add(props.hostId);
    if (typeof props.isProjectlessConversation === "boolean") {
      projectlessStates.add(props.isProjectlessConversation);
    }
  }

  return {
    onForkCallbacks,
    onSelectBeforeFork,
    conversationIds,
    turnIds,
    hostIds,
    projectlessStates,
    blockedByOtherCallbackBeforeFork,
  };
}

function onlyString(values: ReadonlySet<string>): string | null {
  if (values.size !== 1) return null;
  for (const value of values) return value;
  return null;
}

function resolveForkIdentity(
  evidence: ForkOwnerEvidence,
  expected?: { threadId?: HostThreadId; turnId?: HostTurnId },
): { threadId: HostThreadId; turnId: HostTurnId; isProjectlessConversation: boolean } | null {
  if (evidence.onForkCallbacks.size !== 1) return null;
  const rawThreadId = onlyString(evidence.conversationIds);
  const rawTurnId = onlyString(evidence.turnIds);
  if (
    rawThreadId === null ||
    rawTurnId === null ||
    evidence.hostIds.size !== 1 ||
    !evidence.hostIds.has("local") ||
    evidence.projectlessStates.size !== 1
  ) {
    return null;
  }
  const threadId = hostThreadIdSchema.safeParse(rawThreadId);
  const turnId = hostTurnIdSchema.safeParse(rawTurnId);
  if (!threadId.success || !turnId.success) return null;
  if (expected?.threadId !== undefined && threadId.data !== expected.threadId) return null;
  if (expected?.turnId !== undefined && turnId.data !== expected.turnId) return null;
  return {
    threadId: threadId.data,
    turnId: turnId.data,
    isProjectlessConversation: evidence.projectlessStates.has(true),
  };
}

function forkTargetFromButtonAncestors(
  button: HTMLButtonElement,
  threadId: HostThreadId,
  turnId: HostTurnId,
  ancestors: readonly Record<string, unknown>[],
): RendererForkTarget | null {
  const evidence = collectForkOwnerEvidence(ancestors);
  if (evidence.blockedByOtherCallbackBeforeFork) return null;
  const identity = resolveForkIdentity(evidence, { threadId, turnId });
  if (!identity) return null;
  return { control: button, ...identity };
}

function forkTargetFromMenuItemAncestors(
  item: HTMLElement,
  expected: { threadId?: HostThreadId; turnId?: HostTurnId },
  ancestors: readonly Record<string, unknown>[],
): RendererForkTarget | null {
  const evidence = collectForkOwnerEvidence(ancestors);
  const identity = resolveForkIdentity(evidence, expected);
  if (!identity) return null;
  const [onFork] = evidence.onForkCallbacks;
  // Require the menuitem's own onSelect handler to be the exact onFork callback
  // so sibling items in the same More actions menu are never mistaken for Fork.
  if (onFork === undefined || !evidence.onSelectBeforeFork.has(onFork)) return null;
  return { control: item, ...identity };
}

export function rendererForkTargetFromButton(button: HTMLButtonElement): RendererForkTarget | null {
  const annotation = button.closest<HTMLElement>(`[${RESPONSE_CONVERSATION_ATTRIBUTE}]`);
  const turnElement = button.closest<HTMLElement>(`[${TURN_KEY_ATTRIBUTE}]`);
  const threadId = hostThreadIdSchema.safeParse(
    annotation?.getAttribute(RESPONSE_CONVERSATION_ATTRIBUTE),
  );
  const turnId = hostTurnIdSchema.safeParse(turnElement?.getAttribute(TURN_KEY_ATTRIBUTE));
  if (!threadId.success || !turnId.success) return null;

  const fiber = firstFiber(button);
  const buttonProps = fiber?.memoizedProps;
  if (!fiber || !isRecord(buttonProps) || !Object.hasOwn(buttonProps, "aria-busy")) return null;
  return (
    forkTargetFromButtonAncestors(button, threadId.data, turnId.data, directForkAncestors(fiber)) ??
    forkTargetFromButtonAncestors(
      button,
      threadId.data,
      turnId.data,
      committedReactAncestors(fiber),
    )
  );
}

export function rendererForkTargetFromControl(control: HTMLElement): RendererForkTarget | null {
  if (control.getAttribute?.("role") !== "menuitem") {
    return rendererForkTargetFromButton(control as HTMLButtonElement);
  }
  const annotation = control.closest<HTMLElement>(`[${RESPONSE_CONVERSATION_ATTRIBUTE}]`);
  const turnElement = control.closest<HTMLElement>(`[${TURN_KEY_ATTRIBUTE}]`);
  const expected: { threadId?: HostThreadId; turnId?: HostTurnId } = {};
  if (annotation) {
    const parsed = hostThreadIdSchema.safeParse(
      annotation.getAttribute(RESPONSE_CONVERSATION_ATTRIBUTE),
    );
    if (!parsed.success) return null;
    expected.threadId = parsed.data;
  }
  if (turnElement) {
    const parsed = hostTurnIdSchema.safeParse(turnElement.getAttribute(TURN_KEY_ATTRIBUTE));
    if (!parsed.success) return null;
    expected.turnId = parsed.data;
  }
  const fiber = firstFiber(control);
  if (!fiber) return null;
  return (
    forkTargetFromMenuItemAncestors(control, expected, directForkAncestors(fiber)) ??
    forkTargetFromMenuItemAncestors(control, expected, committedReactAncestors(fiber))
  );
}

function hasDedicatedForkMenuOwner(ancestors: readonly Record<string, unknown>[]): boolean {
  for (const fiber of ancestors) {
    const props = fiber.memoizedProps;
    if (
      isRecord(props) &&
      typeof props.onFork === "function" &&
      "forkDisabled" in props &&
      "forkLabel" in props &&
      "isForking" in props &&
      !("copyText" in props) &&
      !("reportEntityType" in props)
    ) {
      return true;
    }
  }
  return false;
}

function isForkMenuTriggerButton(button: HTMLButtonElement): boolean {
  const annotation = button.closest<HTMLElement>(`[${RESPONSE_CONVERSATION_ATTRIBUTE}]`);
  const turnElement = button.closest<HTMLElement>(`[${TURN_KEY_ATTRIBUTE}]`);
  const threadId = hostThreadIdSchema.safeParse(
    annotation?.getAttribute(RESPONSE_CONVERSATION_ATTRIBUTE),
  );
  const turnId = hostTurnIdSchema.safeParse(turnElement?.getAttribute(TURN_KEY_ATTRIBUTE));
  if (!threadId.success || !turnId.success) return false;

  const fiber = firstFiber(button);
  if (!fiber) return false;
  const buttonProps = fiber.memoizedProps;
  const hasMenuPopup =
    button.getAttribute?.("aria-haspopup") === "menu" ||
    (isRecord(buttonProps) && buttonProps["aria-haspopup"] === "menu");
  if (!hasMenuPopup) return false;

  const expected = { threadId: threadId.data, turnId: turnId.data };
  const matches = (ancestors: readonly Record<string, unknown>[]): boolean =>
    hasDedicatedForkMenuOwner(ancestors) &&
    resolveForkIdentity(collectForkOwnerEvidence(ancestors), expected) !== null;
  return matches(directForkAncestors(fiber)) || matches(committedReactAncestors(fiber));
}

export function inspectRendererForkContract(
  root: ParentNode = document,
): RendererForkContractInspection {
  const annotatedResponses = [
    ...root.querySelectorAll<HTMLElement>(`[${RESPONSE_CONVERSATION_ATTRIBUTE}]`),
  ];
  const candidateButtons = annotatedResponses.flatMap((annotation) => [
    ...annotation.querySelectorAll<HTMLButtonElement>("button"),
  ]);
  return {
    annotatedResponseCount: annotatedResponses.length,
    candidateButtonCount: candidateButtons.length,
    verifiedButtonCount: candidateButtons.filter(
      (button) => rendererForkTargetFromButton(button) !== null || isForkMenuTriggerButton(button),
    ).length,
  };
}

class BrowserRendererForkDom implements RendererForkDom {
  readonly #replayed = new WeakSet<HTMLElement>();

  listen(onFork: (target: RendererForkTarget) => boolean): () => void {
    const listener = (event: MouseEvent): void => {
      const origin =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const control = origin?.closest<HTMLElement>(FORK_CONTROL_SELECTOR);
      if (!control) return;
      if (this.#replayed.delete(control)) return;
      const target = rendererForkTargetFromControl(control);
      if (!target || !onFork(target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener("click", listener, true);
    return () => document.removeEventListener("click", listener, true);
  }

  replay(target: RendererForkTarget): void {
    if (!(target.control instanceof HTMLElement) || !target.control.isConnected) return;
    this.#replayed.add(target.control);
    target.control.click();
  }

  openThread(threadId: HostThreadId): Promise<void> {
    return openRendererThread(threadId);
  }
}

export function installRendererForkControl(options: {
  getClient(): RendererModelClient | null;
  dom?: RendererForkDom;
  reportError?(error: unknown): void;
}): RendererForkControl {
  const dom = options.dom ?? new BrowserRendererForkDom();
  const pending = new Set<string>();
  let disposed = false;
  const stop = dom.listen((target) => {
    if (disposed) return false;
    const client = options.getClient();
    if (!client) return false;
    const key = `${target.threadId}\u0000${target.turnId}`;
    if (pending.has(key)) return true;
    pending.add(key);
    // The decision must not use the short cold-display budget.
    void client
      .inspectThread({ threadId: target.threadId, awaitHistoryCapabilities: true })
      .then(async (inspection) => {
        if (disposed) return;
        // Project Threads must retain Desktop's native destination/worktree flow.
        // forkAcrossCwd validates the chosen destination at Host; it must not bypass that UI.
        if (
          inspection.owner === "codex" ||
          !inspection.history.fork ||
          !target.isProjectlessConversation
        ) {
          dom.replay(target);
          return;
        }
        const result = await client.forkThread({
          threadId: target.threadId,
          lastTurnId: target.turnId,
        });
        if (!disposed) await dom.openThread(result.threadId);
      })
      .catch((error: unknown) => options.reportError?.(error))
      .finally(() => pending.delete(key));
    return true;
  });

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      pending.clear();
    },
  };
}
