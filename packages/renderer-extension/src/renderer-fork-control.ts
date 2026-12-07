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

function forkTargetFromAncestors(
  button: HTMLButtonElement,
  threadId: HostThreadId,
  turnId: HostTurnId,
  ancestors: readonly Record<string, unknown>[],
): RendererForkTarget | null {
  const conversationIds = new Set<string>();
  const turnIds = new Set<string>();
  const hostIds = new Set<string>();
  const projectlessStates = new Set<boolean>();
  let hasForkCallback = false;
  for (const fiber of ancestors) {
    const props = fiber.memoizedProps;
    if (!isRecord(props)) continue;
    // Copy and Fork share the same action-bar owner and button primitive. The
    // Fork button reaches that owner directly; Copy passes through its own
    // callback owner (onCopy) first, so it must not be treated as Fork.
    if (!hasForkCallback && typeof props.onFork !== "function" && ownsOtherCallback(fiber, props)) {
      return null;
    }
    if (typeof props.conversationId === "string") conversationIds.add(props.conversationId);
    if (typeof props.turnId === "string") turnIds.add(props.turnId);
    if (typeof props.hostId === "string") hostIds.add(props.hostId);
    if (typeof props.isProjectlessConversation === "boolean") {
      projectlessStates.add(props.isProjectlessConversation);
    }
    if (typeof props.onFork === "function") hasForkCallback = true;
  }
  if (
    !hasForkCallback ||
    conversationIds.size !== 1 ||
    !conversationIds.has(threadId) ||
    turnIds.size !== 1 ||
    !turnIds.has(turnId) ||
    hostIds.size !== 1 ||
    !hostIds.has("local") ||
    projectlessStates.size !== 1
  ) {
    return null;
  }
  return {
    control: button,
    isProjectlessConversation: projectlessStates.has(true),
    threadId,
    turnId,
  };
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
    forkTargetFromAncestors(button, threadId.data, turnId.data, directForkAncestors(fiber)) ??
    forkTargetFromAncestors(button, threadId.data, turnId.data, committedReactAncestors(fiber))
  );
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
      (button) => rendererForkTargetFromButton(button) !== null,
    ).length,
  };
}

class BrowserRendererForkDom implements RendererForkDom {
  readonly #replayed = new WeakSet<HTMLButtonElement>();

  listen(onFork: (target: RendererForkTarget) => boolean): () => void {
    const listener = (event: MouseEvent): void => {
      const origin =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const button = origin?.closest<HTMLButtonElement>("button");
      if (!button) return;
      if (this.#replayed.delete(button)) return;
      const target = rendererForkTargetFromButton(button);
      if (!target || !onFork(target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener("click", listener, true);
    return () => document.removeEventListener("click", listener, true);
  }

  replay(target: RendererForkTarget): void {
    if (!(target.control instanceof HTMLButtonElement) || !target.control.isConnected) return;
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
    // The decision must not use the short cold-display budget. A Host that predates the
    // parameter rejects it and always answers with authoritative capabilities.
    void client
      .inspectThread({ threadId: target.threadId, awaitHistoryCapabilities: true })
      .catch(() => client.inspectThread({ threadId: target.threadId }))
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
