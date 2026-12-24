import type {
  RendererHostRoute,
  RendererHostRouting,
} from "@codexhost/desktop-control/renderer-bindings";
import {
  THREAD_QUESTIONS_PENDING_METHOD,
  THREAD_QUESTIONS_UPDATED_METHOD,
  threadQuestionsPendingResultSchema,
  threadQuestionsUpdatedParamsSchema,
  type ThreadQuestionSummary,
  type ThreadQuestionsUpdatedParams,
} from "@codexhost/shared-contracts";
import type { RendererSettingsLocale } from "./settings/localization.js";
import { loadCodexNativeServices } from "./codex-native-services.js";
import { desktopThreadRoutePath } from "./codex-schedule-navigation.js";
import { isUnsupportedMethod } from "./renderer-request-sender.js";
import {
  SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE,
  SIDEBAR_THREAD_HOST_ID_ATTRIBUTE,
  SIDEBAR_THREAD_ROW_SELECTOR,
  threadIdFromSidebarRowElement,
} from "./renderer-sidebar-agent-icons.js";

export { SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE };
export const SIDEBAR_QUESTION_PENDING_ATTRIBUTE = "data-codexhost-sidebar-question-pending";
export const SIDEBAR_QUESTION_RAIL_ATTRIBUTE = "data-codexhost-sidebar-question-rail";

const SIDEBAR_QUESTION_STYLE_ID = "codexhost-sidebar-question-styles";
const MAX_SEEN_INTERACTIONS = 500;
const HYDRATION_RETRY_DELAYS_MS = [1_000, 3_000, 8_000] as const;
const TRANSCRIPT_MUTATION_CONTAINERS =
  ".thread-scroll-container, [data-turn-key], [data-content-search-turn-key], [data-local-conversation-item-target-ids]";

export interface NativeDesktopNotificationPayload {
  readonly id: string;
  readonly deduplicate?: boolean;
  readonly kind: "question";
  readonly title: string;
  readonly body: string;
  readonly hostId: string;
  readonly conversationId: string;
  readonly navigationPath: string;
}

export interface NativeDesktopNotificationAction {
  readonly id: string | null;
  readonly type: string;
  readonly reply: string | null;
}

export interface NativeDesktopNotificationService {
  show(
    payload: NativeDesktopNotificationPayload,
    onAction?: (
      action: NativeDesktopNotificationAction,
    ) => { path: string; state?: unknown } | null | undefined,
    onShown?: () => void,
    onNotShown?: (reason?: string) => void,
  ): unknown;
  hide(input: { notificationId?: string; conversationId?: string }): unknown;
}

export interface NativeAppServicesWithNotifications {
  readonly notifications: NativeDesktopNotificationService;
  readonly appServerLifecycle: unknown;
  readonly threadReadState: unknown;
}

export interface RendererQuestionAlertsOptions {
  readonly ownerWindow: Window;
  readonly readRouting: () => RendererHostRouting | undefined;
  readonly readLocale?: () => RendererSettingsLocale;
  readonly readActiveThread?: () => { hostId: string; threadId: string } | null;
  readonly onThreadQuestionsUpdated?: (hostId: string, threadId: string) => void;
  readonly resolveRowThreadId?: (row: HTMLElement) => string | null;
  readonly resolveNotifications?: () => Promise<NativeDesktopNotificationService | null>;
}

export interface RendererQuestionAlertsControl {
  refresh(): void;
  dispose(): void;
}

interface ThreadQuestionAlertEntry {
  readonly hostId: string;
  readonly threadId: string;
  readonly threadTitle?: string;
  readonly questions: readonly ThreadQuestionSummary[];
}

interface ActiveNotificationEntry {
  readonly id: string;
  readonly hostId: string;
  readonly threadId: string;
  ownership: "pending" | "confirmed" | "rejected";
}

interface HostSubscriptionState {
  readonly route: RendererHostRoute;
  readonly unsubscribe?: () => void;
  hydrationGeneration: number;
  hydrated: boolean;
  hydrating: boolean;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  liveUpdatedThreads: Set<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

/**
 * Matches Desktop's compiled `appServices` namespace export. Its `notifications`
 * member is a capnweb RPC stub (`typeof === "function"`), while tests may pass a
 * plain object.
 */
export function isNativeAppServicesWithNotifications(
  value: unknown,
): value is NativeAppServicesWithNotifications {
  if (!isRecord(value)) return false;
  if (!("appServerLifecycle" in value) || !("threadReadState" in value)) return false;
  const notifications = value.notifications;
  if (!objectLike(notifications)) return false;
  return typeof notifications.show === "function" && typeof notifications.hide === "function";
}

function disposeRpcResultSync(result: unknown): void {
  if (!objectLike(result)) return;
  const dispose = Reflect.get(result, Symbol.dispose);
  if (typeof dispose !== "function") return;
  try {
    Reflect.apply(dispose, result, []);
  } catch {
    // Closed RPC channels may reject disposal during teardown.
  }
}

function disposeRpcResult(result: unknown): void {
  if (!objectLike(result)) return;
  if (typeof Reflect.get(result, "then") === "function") {
    void Promise.resolve(result)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        disposeRpcResultSync(result);
      });
    return;
  }
  disposeRpcResultSync(result);
}

export function questionNotificationPath(hostId: string, threadId: string): string {
  const base = desktopThreadRoutePath(threadId);
  return hostId === "local" ? base : `${base}?${new URLSearchParams({ hostId })}`;
}

export function questionNotificationId(
  hostId: string,
  threadId: string,
  turnId: string,
  interactionId: string,
): string {
  return `codexhost-question-${hostId}-${threadId}-${turnId}-${interactionId}`;
}

function questionAlertCopy(doc: Document, selected: RendererSettingsLocale | undefined) {
  const lang =
    selected ?? (doc.documentElement?.lang?.trim() || doc.defaultView?.navigator?.language || "");
  const locale = lang.split("-")[0]?.toLowerCase();
  const zh = locale === "zh";
  return {
    defaultTitle: zh
      ? "需要你的输入"
      : locale === "es"
        ? "Se necesita tu respuesta"
        : "Need your input",
    waitingLabel: zh
      ? "等待处理"
      : locale === "es"
        ? "Esperando tu respuesta"
        : "Waiting for your answer",
    body(questionCount: number): string {
      if (locale === "es")
        return questionCount > 1
          ? `Responde estas ${questionCount} preguntas para continuar.`
          : "Responde la pregunta para continuar.";
      if (zh) {
        if (questionCount > 1) return `回答 ${questionCount} 个问题以继续。`;
        if (questionCount === 1) return "回答 1 个问题以继续。";
        return "回答问题以继续。";
      }
      if (questionCount > 1) return `Answer ${questionCount} questions to proceed.`;
      if (questionCount === 1) return "Answer 1 question to proceed.";
      return "Answer a question to proceed.";
    },
  };
}

function threadKey(hostId: string, threadId: string): string {
  return JSON.stringify([hostId, threadId]);
}

function interactionKey(
  hostId: string,
  threadId: string,
  turnId: string,
  interactionId: string,
): string {
  return JSON.stringify([hostId, threadId, turnId, interactionId]);
}

export function ensureSidebarQuestionStyles(ownerDocument: Document): void {
  if (ownerDocument.getElementById(SIDEBAR_QUESTION_STYLE_ID)) return;
  const target = ownerDocument.head ?? ownerDocument.documentElement;
  if (!target) return;
  const style = ownerDocument.createElement("style");
  style.id = SIDEBAR_QUESTION_STYLE_ID;
  // Scope hiding strictly to recognized spinner/unread indicators and never hide
  // interactive rail controls such as Desktop's inline Archive confirmation button.
  const statusTarget =
    ':is([role="status"], [data-loading-indicator], .rounded-full.bg-accent, :has([role="status"], [data-loading-indicator], .rounded-full.bg-accent))';
  const nonInteractive = ':not(button, a, [role="button"], :has(button, a, [role="button"]))';
  style.textContent = `
[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"] [${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"] > :not([${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}])${nonInteractive}${statusTarget} {
  display: none !important;
}
[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"] [${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"] > div:has(button, a, [role="button"]) > :not([${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}])${nonInteractive}${statusTarget} {
  display: none !important;
}
[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"] [${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"]:has(button, [role="button"]) [${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}] {
  display: none !important;
}
[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"]:not(:has([${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"])) [role="status"]:not([${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]) {
  display: none !important;
}
[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}] {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  pointer-events: none;
}
[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]::before {
  content: "";
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  background: var(--app-color-accent-orange, var(--color-background-warning-solid, #e25507));
}
${SIDEBAR_THREAD_ROW_SELECTOR}:is(:hover, :focus-visible, :has(:focus-visible)) [${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}] {
  display: none;
}
`;
  target.append(style);
}

function findSidebarTrailingRail(row: HTMLElement): HTMLElement | null {
  const titleTrigger = row.querySelector<HTMLElement>("[data-thread-title-trigger]");
  const titleColumn = titleTrigger?.parentElement;
  const sibling = titleColumn?.nextElementSibling;
  if (
    sibling instanceof HTMLElement &&
    row.contains(sibling) &&
    !sibling.classList.contains("contents") &&
    !sibling.matches('[role="status"], button, a, svg')
  ) {
    return sibling;
  }
  return null;
}

function findSidebarFallbackContainer(row: HTMLElement): HTMLElement {
  const titleTrigger = row.querySelector<HTMLElement>("[data-thread-title-trigger]");
  const contentRow = titleTrigger?.parentElement?.parentElement;
  if (contentRow instanceof HTMLElement && row.contains(contentRow)) return contentRow;
  return row;
}

function clearRowQuestionIndicator(row: HTMLElement): void {
  row.removeAttribute(SIDEBAR_QUESTION_PENDING_ATTRIBUTE);
  for (const rail of row.querySelectorAll<HTMLElement>(`[${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}]`)) {
    rail.removeAttribute(SIDEBAR_QUESTION_RAIL_ATTRIBUTE);
  }
  for (const indicator of row.querySelectorAll(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)) {
    indicator.remove();
  }
}

function applyRowQuestionIndicator(row: HTMLElement, label: string): void {
  const ownerDocument = row.ownerDocument;
  ensureSidebarQuestionStyles(ownerDocument);
  row.setAttribute(SIDEBAR_QUESTION_PENDING_ATTRIBUTE, "true");

  const rail = findSidebarTrailingRail(row);
  const host = rail ?? findSidebarFallbackContainer(row);
  for (const marked of row.querySelectorAll<HTMLElement>(`[${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}]`)) {
    if (marked !== rail) marked.removeAttribute(SIDEBAR_QUESTION_RAIL_ATTRIBUTE);
  }
  if (rail) rail.setAttribute(SIDEBAR_QUESTION_RAIL_ATTRIBUTE, "true");

  const existing = [
    ...row.querySelectorAll<HTMLElement>(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`),
  ];
  let indicator = existing.find((node) => node.parentElement === host) ?? null;
  for (const extra of existing) {
    if (extra !== indicator) extra.remove();
  }
  if (!indicator) {
    indicator = ownerDocument.createElement("span");
    indicator.setAttribute(SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE, "true");
    indicator.setAttribute("role", "status");
    host.append(indicator);
  }
  if (indicator.getAttribute("aria-label") !== label) indicator.setAttribute("aria-label", label);
  if (indicator.title !== label) indicator.title = label;
}

/**
 * Surfaces Host-owned shared multi-select questions in Codex Desktop's native
 * desktop notification system and sidebar thread rows without publishing a
 * duplicate native `item/tool/requestUserInput` card.
 */
export function installRendererQuestionAlerts(
  options: RendererQuestionAlertsOptions,
): RendererQuestionAlertsControl {
  const { ownerWindow, readRouting, readActiveThread, onThreadQuestionsUpdated } = options;
  const resolveRowThreadId = options.resolveRowThreadId ?? threadIdFromSidebarRowElement;
  const doc = ownerWindow.document ?? globalThis.document;

  let disposed = false;
  let syncFrame: number | null = null;
  let observer: MutationObserver | null = null;
  let notificationsPromise: Promise<NativeDesktopNotificationService | null> | undefined;
  let resolvedNotifications: NativeDesktopNotificationService | null = null;

  const pendingByThreadKey = new Map<string, ThreadQuestionAlertEntry>();
  const activeNotifications = new Map<string, ActiveNotificationEntry>();
  const seenInteractions = new Set<string>();
  const hostStates = new Map<string, HostSubscriptionState>();
  const unsupportedPending = new WeakSet<object>();
  const decoratedRows = new Set<HTMLElement>();

  const loadNotifications = (): Promise<NativeDesktopNotificationService | null> => {
    if (resolvedNotifications) return Promise.resolve(resolvedNotifications);
    if (options.resolveNotifications) {
      return (notificationsPromise ??= options.resolveNotifications().then(
        (service) => {
          if (service) resolvedNotifications = service;
          else notificationsPromise = undefined;
          return service;
        },
        () => {
          notificationsPromise = undefined;
          return null;
        },
      ));
    }
    return (notificationsPromise ??= loadCodexNativeServices(
      ownerWindow,
      isNativeAppServicesWithNotifications,
    ).then(
      (services) => {
        const service = services?.notifications ?? null;
        if (service) resolvedNotifications = service;
        else notificationsPromise = undefined;
        return service;
      },
      () => {
        notificationsPromise = undefined;
        return null;
      },
    ));
  };

  const rememberSeen = (key: string): void => {
    seenInteractions.add(key);
    while (seenInteractions.size > MAX_SEEN_INTERACTIONS) {
      const oldest = seenInteractions.values().next().value;
      if (oldest === undefined) break;
      seenInteractions.delete(oldest);
    }
  };

  const isActiveFocusedThread = (hostId: string, threadId: string): boolean => {
    if (!doc) return false;
    if (doc.visibilityState === "hidden") return false;
    if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
    const active = readActiveThread?.();
    return active?.hostId === hostId && active?.threadId === threadId;
  };

  const readSidebarTitle = (hostId: string, threadId: string): string | undefined => {
    if (!doc) return undefined;
    for (const row of doc.querySelectorAll<HTMLElement>(SIDEBAR_THREAD_ROW_SELECTOR)) {
      if (row.getAttribute(SIDEBAR_THREAD_HOST_ID_ATTRIBUTE) !== hostId) continue;
      if (resolveRowThreadId(row) !== threadId) continue;
      const text = row.querySelector<HTMLElement>("[data-thread-title]")?.textContent?.trim();
      if (text) return text;
    }
    return undefined;
  };

  const hideNotificationIdWith = (
    service: NativeDesktopNotificationService | null,
    notificationId: string,
  ): void => {
    if (!service) return;
    try {
      const result = service.hide({ notificationId });
      disposeRpcResult(result);
    } catch {
      // Ignore closed IPC/RPC notification channels during teardown.
    }
  };

  const hideNotificationByKey = (
    iKey: string,
    mode: { localTeardown: boolean } = { localTeardown: false },
  ): void => {
    const active = activeNotifications.get(iKey);
    if (!active) return;
    activeNotifications.delete(iKey);
    // Renderer-local teardown (window dispose / route retire / disconnect) must only
    // dismiss notifications that Desktop confirmed were shown by this renderer, so a
    // deduplicated second window cannot hide the owning window's popup.
    if (mode.localTeardown && active.ownership !== "confirmed") return;
    if (resolvedNotifications) {
      hideNotificationIdWith(resolvedNotifications, active.id);
      return;
    }
    if (!notificationsPromise) return;
    void notificationsPromise
      .then((service) => hideNotificationIdWith(service, active.id))
      .catch(() => undefined);
  };

  const showQuestionNotification = (
    hostId: string,
    threadId: string,
    threadTitle: string | undefined,
    question: ThreadQuestionSummary,
  ): void => {
    const iKey = interactionKey(hostId, threadId, question.turnId, question.interactionId);
    const id = questionNotificationId(hostId, threadId, question.turnId, question.interactionId);
    const navigationPath = questionNotificationPath(hostId, threadId);
    void loadNotifications()
      .then((service) => {
        if (disposed || !service) return;
        const current = pendingByThreadKey.get(threadKey(hostId, threadId));
        if (
          !current?.questions.some(
            (entry) =>
              entry.turnId === question.turnId && entry.interactionId === question.interactionId,
          )
        ) {
          return;
        }
        if (isActiveFocusedThread(hostId, threadId)) return;
        const copy = questionAlertCopy(doc, options.readLocale?.());
        const title =
          threadTitle?.trim() ||
          readSidebarTitle(hostId, threadId) ||
          question.title?.trim() ||
          copy.defaultTitle;
        const entry: ActiveNotificationEntry = {
          id,
          hostId,
          threadId,
          ownership: "pending",
        };
        activeNotifications.set(iKey, entry);
        const result = service.show(
          {
            id,
            deduplicate: true,
            kind: "question",
            title,
            body: copy.body(question.questionCount),
            hostId,
            conversationId: threadId,
            navigationPath,
          },
          (action) => (action?.type === "open" ? { path: navigationPath } : undefined),
          () => {
            if (disposed || activeNotifications.get(iKey) !== entry) {
              hideNotificationIdWith(service, id);
              return;
            }
            entry.ownership = "confirmed";
          },
          () => {
            if (activeNotifications.get(iKey) === entry) {
              entry.ownership = "rejected";
            }
          },
        );
        disposeRpcResult(result);
      })
      .catch(() => undefined);
  };

  const isOwnIndicatorNode = (node: Node): boolean =>
    node instanceof Element && node.hasAttribute(SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE);

  const syncObserverState = (): void => {
    const needed = !disposed && (pendingByThreadKey.size > 0 || decoratedRows.size > 0);
    if (needed && !observer && doc?.documentElement && typeof MutationObserver === "function") {
      observer = new MutationObserver((mutations) => {
        if (disposed || (pendingByThreadKey.size === 0 && decoratedRows.size === 0)) return;
        for (const mutation of mutations) {
          if (
            mutation.type === "childList" &&
            (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) &&
            [...mutation.addedNodes, ...mutation.removedNodes].every(isOwnIndicatorNode)
          ) {
            continue;
          }
          const target =
            mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
          if (target?.closest(TRANSCRIPT_MUTATION_CONTAINERS)) continue;
          scheduleSidebarSync();
          return;
        }
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    } else if (!needed && observer) {
      observer.disconnect();
      observer = null;
    }
  };

  const syncSidebarIndicators = (): void => {
    if (disposed) return;
    for (const row of [...decoratedRows]) {
      if (!row.isConnected) decoratedRows.delete(row);
    }
    if (!doc || (pendingByThreadKey.size === 0 && decoratedRows.size === 0)) {
      syncObserverState();
      return;
    }

    const copy = questionAlertCopy(doc, options.readLocale?.());
    const matchedRows = new Set<HTMLElement>();
    if (pendingByThreadKey.size > 0) {
      for (const row of doc.querySelectorAll<HTMLElement>(SIDEBAR_THREAD_ROW_SELECTOR)) {
        const hostId = row.getAttribute(SIDEBAR_THREAD_HOST_ID_ATTRIBUTE);
        if (!hostId) continue;
        const threadId = resolveRowThreadId(row);
        if (!threadId) continue;
        const entry = pendingByThreadKey.get(threadKey(hostId, threadId));
        if (!entry || entry.questions.length === 0) continue;
        matchedRows.add(row);
        decoratedRows.add(row);
        applyRowQuestionIndicator(row, copy.waitingLabel);
      }
    }
    for (const row of [...decoratedRows]) {
      if (!matchedRows.has(row)) {
        clearRowQuestionIndicator(row);
        decoratedRows.delete(row);
      }
    }
    syncObserverState();
  };

  const scheduleSidebarSync = (): void => {
    if (disposed || syncFrame !== null) return;
    if (pendingByThreadKey.size === 0 && decoratedRows.size === 0) return;
    const raf = ownerWindow.requestAnimationFrame;
    if (typeof raf === "function") {
      syncFrame = raf.call(ownerWindow, () => {
        syncFrame = null;
        syncSidebarIndicators();
      });
    } else {
      syncSidebarIndicators();
    }
  };

  const sameQuestionSummaries = (
    left: readonly ThreadQuestionSummary[],
    right: readonly ThreadQuestionSummary[],
  ): boolean =>
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.interactionId === right[index]?.interactionId &&
        entry.turnId === right[index]?.turnId &&
        entry.questionCount === right[index]?.questionCount &&
        entry.title === right[index]?.title,
    );

  const applyThreadQuestions = (
    hostId: string,
    payload: ThreadQuestionsUpdatedParams,
    mode: { notify: boolean; live: boolean },
  ): void => {
    if (disposed) return;
    if (mode.live) {
      hostStates.get(hostId)?.liveUpdatedThreads.add(payload.threadId);
    }
    const key = threadKey(hostId, payload.threadId);
    const previousEntry = pendingByThreadKey.get(key);
    const previous = previousEntry?.questions ?? [];
    const nextTitle = payload.threadTitle || undefined;
    const changed =
      !sameQuestionSummaries(previous, payload.questions) ||
      (payload.questions.length > 0 && previousEntry?.threadTitle !== nextTitle);
    const nextKeys = new Set(
      payload.questions.map((question) =>
        interactionKey(hostId, payload.threadId, question.turnId, question.interactionId),
      ),
    );

    for (const prev of previous) {
      const prevKey = interactionKey(hostId, payload.threadId, prev.turnId, prev.interactionId);
      if (!nextKeys.has(prevKey)) {
        hideNotificationByKey(prevKey, { localTeardown: false });
      }
    }

    if (payload.questions.length === 0) {
      pendingByThreadKey.delete(key);
    } else {
      pendingByThreadKey.set(key, {
        hostId,
        threadId: payload.threadId,
        ...(nextTitle ? { threadTitle: nextTitle } : {}),
        questions: payload.questions,
      });
    }

    for (const question of payload.questions) {
      const iKey = interactionKey(
        hostId,
        payload.threadId,
        question.turnId,
        question.interactionId,
      );
      const isNew = !seenInteractions.has(iKey);
      if (isNew) {
        rememberSeen(iKey);
        if (mode.notify && !isActiveFocusedThread(hostId, payload.threadId)) {
          showQuestionNotification(hostId, payload.threadId, payload.threadTitle, question);
        }
      }
    }

    if (changed) {
      syncSidebarIndicators();
      if (mode.live) {
        onThreadQuestionsUpdated?.(hostId, payload.threadId);
      }
    }
  };

  const clearHostState = (hostId: string): void => {
    for (const [key, entry] of [...pendingByThreadKey.entries()]) {
      if (entry.hostId !== hostId) continue;
      for (const question of entry.questions) {
        hideNotificationByKey(
          interactionKey(hostId, entry.threadId, question.turnId, question.interactionId),
          { localTeardown: true },
        );
      }
      pendingByThreadKey.delete(key);
    }
    for (const [iKey, active] of [...activeNotifications.entries()]) {
      if (active.hostId === hostId) hideNotificationByKey(iKey, { localTeardown: true });
    }
    syncSidebarIndicators();
  };

  const clearRetryTimer = (state: HostSubscriptionState): void => {
    if (state.retryTimer !== null) {
      ownerWindow.clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
  };

  const invalidateHydration = (state: HostSubscriptionState): void => {
    state.hydrationGeneration += 1;
    state.hydrating = false;
    state.hydrated = false;
    clearRetryTimer(state);
  };

  const handleNotification = (hostId: string, params: unknown): void => {
    if (disposed) return;
    const parsed = threadQuestionsUpdatedParamsSchema.safeParse(params);
    if (!parsed.success) return;
    applyThreadQuestions(hostId, parsed.data, { notify: true, live: true });
  };

  const scheduleHydrationRetry = (hostId: string, state: HostSubscriptionState): void => {
    state.hydrated = false;
    const delayMs = HYDRATION_RETRY_DELAYS_MS[state.retryAttempt];
    if (delayMs !== undefined) {
      state.retryAttempt += 1;
      state.retryTimer = ownerWindow.setTimeout(() => {
        state.retryTimer = null;
        if (disposed || hostStates.get(hostId) !== state) return;
        hydrateHost(hostId, state);
      }, delayMs);
    }
  };

  const hydrateHost = (hostId: string, state: HostSubscriptionState): void => {
    if (disposed) return;
    const manager = state.route.manager;
    if (unsupportedPending.has(manager)) {
      state.hydrated = true;
      state.hydrating = false;
      clearRetryTimer(state);
      return;
    }
    clearRetryTimer(state);
    const generation = ++state.hydrationGeneration;
    state.hydrating = true;
    state.liveUpdatedThreads.clear();
    void Promise.resolve()
      .then(() =>
        manager.sendRequest(
          THREAD_QUESTIONS_PENDING_METHOD,
          {},
          { priority: "background", timeoutMs: 5000 },
        ),
      )
      .then(
        (raw) => {
          if (disposed) return;
          const current = hostStates.get(hostId);
          if (!current || current !== state || current.hydrationGeneration !== generation) return;
          current.hydrating = false;
          const parsed = threadQuestionsPendingResultSchema.safeParse(raw);
          if (!parsed.success) {
            scheduleHydrationRetry(hostId, current);
            return;
          }
          current.hydrated = true;
          current.retryAttempt = 0;
          const liveUpdated = current.liveUpdatedThreads;
          const incomingIds = new Set(parsed.data.threads.map((entry) => entry.threadId));
          for (const [key, existing] of [...pendingByThreadKey.entries()]) {
            if (
              existing.hostId === hostId &&
              !incomingIds.has(existing.threadId) &&
              !liveUpdated.has(existing.threadId)
            ) {
              for (const q of existing.questions) {
                hideNotificationByKey(
                  interactionKey(hostId, existing.threadId, q.turnId, q.interactionId),
                  { localTeardown: false },
                );
              }
              pendingByThreadKey.delete(key);
            }
          }
          for (const threadEntry of parsed.data.threads) {
            if (liveUpdated.has(threadEntry.threadId)) continue;
            applyThreadQuestions(hostId, threadEntry, { notify: false, live: false });
          }
          syncSidebarIndicators();
        },
        (error) => {
          if (disposed) return;
          const current = hostStates.get(hostId);
          if (!current || current !== state || current.hydrationGeneration !== generation) return;
          current.hydrating = false;
          if (isUnsupportedMethod(error, THREAD_QUESTIONS_PENDING_METHOD)) {
            unsupportedPending.add(manager);
            current.hydrated = true;
            return;
          }
          scheduleHydrationRetry(hostId, current);
        },
      );
  };

  const registerHostRoute = (hostId: string, route: RendererHostRoute): HostSubscriptionState => {
    const unsubscribe = route.manager.addNotificationCallback?.(
      THREAD_QUESTIONS_UPDATED_METHOD,
      (notification) => {
        if (!isRecord(notification) || notification.method !== THREAD_QUESTIONS_UPDATED_METHOD) {
          return;
        }
        if (readRouting()?.forHost(hostId) !== route) return;
        handleNotification(hostId, notification.params);
      },
    );
    const state: HostSubscriptionState = {
      route,
      ...(unsubscribe ? { unsubscribe } : {}),
      hydrationGeneration: 0,
      hydrated: false,
      hydrating: false,
      retryAttempt: 0,
      retryTimer: null,
      liveUpdatedThreads: new Set(),
    };
    hostStates.set(hostId, state);
    return state;
  };

  const syncHosts = (options: { retryUnhydrated?: boolean } = {}): void => {
    if (disposed) return;
    const routing = readRouting();
    const hostIds = new Set<string>(["local", ...(routing?.knownHostIds?.() ?? [])]);
    for (const [hostId, state] of [...hostStates.entries()]) {
      const route = routing?.forHost(hostId) ?? null;
      if (!route || route !== state.route) {
        invalidateHydration(state);
        try {
          state.unsubscribe?.();
        } catch {
          // Ignore callback teardown errors on retired managers.
        }
        hostStates.delete(hostId);
        clearHostState(hostId);
      }
    }
    for (const hostId of hostIds) {
      const existing = hostStates.get(hostId);
      if (existing) {
        if (
          options.retryUnhydrated &&
          !existing.hydrated &&
          !existing.hydrating &&
          !unsupportedPending.has(existing.route.manager)
        ) {
          existing.retryAttempt = 0;
          hydrateHost(hostId, existing);
        }
        continue;
      }
      const route = routing?.forHost(hostId) ?? null;
      if (!route) continue;
      const state = registerHostRoute(hostId, route);
      hydrateHost(hostId, state);
    }
    for (const entry of [...pendingByThreadKey.values()]) {
      if (!hostStates.has(entry.hostId)) clearHostState(entry.hostId);
    }
  };

  const ensureHostTracked = (hostId: string, route: RendererHostRoute): HostSubscriptionState => {
    const existing = hostStates.get(hostId);
    if (existing?.route === route) return existing;
    syncHosts();
    const synced = hostStates.get(hostId);
    if (synced?.route === route) return synced;
    return registerHostRoute(hostId, route);
  };

  const onWindowMessage = (event: MessageEvent): void => {
    if (disposed) return;
    if (event.source != null && event.source !== ownerWindow) return;
    const message: unknown = event.data;
    if (!isRecord(message) || typeof message.type !== "string") return;

    if (
      message.type === "codex-app-server-connection-changed" &&
      typeof message.hostId === "string" &&
      typeof message.state === "string"
    ) {
      const hostId = message.hostId;
      const state = hostStates.get(hostId);
      if (message.state === "connected") {
        const route = readRouting()?.forHost(hostId) ?? null;
        if (!route) return;
        const existed = hostStates.get(hostId)?.route === route;
        const tracked = ensureHostTracked(hostId, route);
        if (existed || !tracked.hydrating) {
          tracked.retryAttempt = 0;
          hydrateHost(hostId, tracked);
        }
      } else {
        if (state) invalidateHydration(state);
        clearHostState(hostId);
      }
      return;
    }

    if (message.type === "codex-app-server-initialized" && typeof message.hostId === "string") {
      const hostId = message.hostId;
      const route = readRouting()?.forHost(hostId) ?? null;
      if (!route) return;
      unsupportedPending.delete(route.manager);
      const existed = hostStates.get(hostId)?.route === route;
      const tracked = ensureHostTracked(hostId, route);
      if (existed || !tracked.hydrating) {
        tracked.retryAttempt = 0;
        hydrateHost(hostId, tracked);
      }
      return;
    }

    if (message.type === "codex-app-server-fatal-error" && typeof message.hostId === "string") {
      const hostId = message.hostId;
      const state = hostStates.get(hostId);
      if (state) invalidateHydration(state);
      clearHostState(hostId);
      return;
    }

    if (
      message.type !== "mcp-notification" ||
      message.method !== THREAD_QUESTIONS_UPDATED_METHOD ||
      typeof message.hostId !== "string"
    ) {
      return;
    }
    const hostId = message.hostId;
    const route = readRouting()?.forHost(hostId) ?? null;
    if (!route) return;
    ensureHostTracked(hostId, route);
    handleNotification(hostId, message.params);
  };

  const onRouteChanged = (): void => {
    syncHosts({ retryUnhydrated: true });
  };

  ownerWindow.addEventListener("message", onWindowMessage);
  ownerWindow.addEventListener("codexhost:draft-prewarm-policy-changed", onRouteChanged);
  syncHosts();

  return {
    refresh() {
      if (disposed) return;
      syncHosts({ retryUnhydrated: true });
      syncSidebarIndicators();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (syncFrame !== null && typeof ownerWindow.cancelAnimationFrame === "function") {
        ownerWindow.cancelAnimationFrame(syncFrame);
        syncFrame = null;
      }
      observer?.disconnect();
      observer = null;
      ownerWindow.removeEventListener("message", onWindowMessage);
      ownerWindow.removeEventListener("codexhost:draft-prewarm-policy-changed", onRouteChanged);
      for (const state of hostStates.values()) {
        invalidateHydration(state);
        try {
          state.unsubscribe?.();
        } catch {
          // Ignore teardown errors.
        }
      }
      hostStates.clear();
      for (const iKey of [...activeNotifications.keys()]) {
        hideNotificationByKey(iKey, { localTeardown: true });
      }
      pendingByThreadKey.clear();
      seenInteractions.clear();
      for (const row of [...decoratedRows]) {
        clearRowQuestionIndicator(row);
      }
      decoratedRows.clear();
    },
  };
}
