import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type {
  RendererHostRoute,
  RendererHostRouting,
} from "@codexhost/desktop-control/renderer-bindings";
import {
  THREAD_QUESTIONS_PENDING_METHOD,
  THREAD_QUESTIONS_UPDATED_METHOD,
  type ThreadQuestionSummary,
} from "@codexhost/shared-contracts";
import {
  SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE,
  SIDEBAR_QUESTION_PENDING_ATTRIBUTE,
  SIDEBAR_QUESTION_RAIL_ATTRIBUTE,
  ensureSidebarQuestionStyles,
  installRendererQuestionAlerts,
  isNativeAppServicesWithNotifications,
  questionNotificationId,
  questionNotificationPath,
  type NativeDesktopNotificationPayload,
  type NativeDesktopNotificationService,
} from "../src/renderer-question-alerts.js";
import {
  BrowserSidebarAgentIconDom,
  SIDEBAR_THREAD_HOST_ID_ATTRIBUTE,
  SIDEBAR_THREAD_ID_ATTRIBUTE,
  SIDEBAR_THREAD_ROW_ATTRIBUTE,
} from "../src/renderer-sidebar-agent-icons.js";

function createSidebarRow(
  doc: Document,
  input: {
    hostId: string;
    threadId: string;
    title: string;
    unread?: boolean;
    working?: boolean;
    archiveConfirmInRail?: boolean;
    leafStatusSibling?: boolean;
  },
): HTMLElement {
  const row = doc.createElement("div");
  row.setAttribute(SIDEBAR_THREAD_ROW_ATTRIBUTE, "");
  row.setAttribute(SIDEBAR_THREAD_HOST_ID_ATTRIBUTE, input.hostId);
  row.setAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE, input.threadId);
  if (input.unread) {
    const sr = doc.createElement("span");
    sr.className = "sr-only";
    sr.textContent = "Unread";
    row.append(sr);
  }
  const content = doc.createElement("div");
  const titleCol = doc.createElement("div");
  const titleTrigger = doc.createElement("div");
  titleTrigger.setAttribute("data-thread-title-trigger", "");
  const title = doc.createElement("span");
  title.setAttribute("data-thread-title", "");
  title.textContent = input.title;
  titleTrigger.append(title);
  titleCol.append(titleTrigger);

  if (input.leafStatusSibling) {
    const leafStatus = doc.createElement("span");
    leafStatus.setAttribute("role", "status");
    leafStatus.setAttribute("aria-label", "Working");
    content.append(titleCol, leafStatus);
    row.append(content);
    return row;
  }

  const rail = doc.createElement("div");
  rail.className = "trailing-rail";
  if (input.archiveConfirmInRail) {
    const confirm = doc.createElement("button");
    confirm.type = "button";
    confirm.setAttribute("data-testid", "archive-confirm");
    confirm.textContent = "Confirm";
    rail.append(confirm);
  } else if (input.working) {
    const spinnerWrap = doc.createElement("div");
    spinnerWrap.setAttribute("data-testid", "native-spinner");
    spinnerWrap.innerHTML = `<span role="status" aria-label="Working"><div data-loading-indicator=""></div></span>`;
    rail.append(spinnerWrap);
  } else if (input.unread) {
    const unreadWrap = doc.createElement("div");
    unreadWrap.setAttribute("data-testid", "native-unread");
    unreadWrap.innerHTML = `<span class="block size-2 shrink-0 rounded-full bg-accent"></span>`;
    rail.append(unreadWrap);
  }

  content.append(titleCol, rail);
  const actions = doc.createElement("div");
  actions.className = "contents";
  actions.innerHTML = `<button type="button" aria-label="Archive">Archive</button>`;
  row.append(content, actions);
  return row;
}

function createMockRoute(
  hostId: string,
  sendRequest: ReturnType<typeof vi.fn> = vi.fn(async () => ({ threads: [] })),
) {
  const listeners = new Set<(notification: unknown) => void>();
  const route: RendererHostRoute = {
    hostId,
    manager: {
      sendRequest,
      addNotificationCallback(_methods, listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return {
    route,
    sendRequest,
    emit(notification: unknown) {
      for (const listener of listeners) listener(notification);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function createRouting(routes: Record<string, RendererHostRoute>): RendererHostRouting {
  return {
    forHost(hostId) {
      return routes[hostId] ?? null;
    },
    knownHostIds() {
      return Object.keys(routes);
    },
  };
}

function createSharedDesktopNotificationHub(options: { returnRejectedThenable?: boolean } = {}) {
  const deliveredIds = new Set<string>();
  const disposedTokens: string[] = [];
  const showCalls: Array<{
    payload: NativeDesktopNotificationPayload;
    onAction?: Parameters<NativeDesktopNotificationService["show"]>[1];
    shown: boolean;
  }> = [];
  const hideCalls: Array<{ notificationId?: string; conversationId?: string }> = [];

  const service: NativeDesktopNotificationService = {
    show(payload, onAction, onShown, onNotShown) {
      const duplicate = Boolean(payload.deduplicate && deliveredIds.has(payload.id));
      if (!duplicate) deliveredIds.add(payload.id);
      showCalls.push({ payload, onAction, shown: !duplicate });
      if (duplicate) onNotShown?.("duplicate");
      else onShown?.();
      if (options.returnRejectedThenable) {
        const rejected = Promise.reject(new Error("closed IPC"));
        return Object.assign(rejected, {
          [Symbol.dispose]() {
            disposedTokens.push(`show:${payload.id}`);
          },
        });
      }
      return {
        [Symbol.dispose]() {
          disposedTokens.push(`show:${payload.id}`);
        },
      };
    },
    hide(input) {
      hideCalls.push(input);
      if (options.returnRejectedThenable) {
        const rejected = Promise.reject(new Error("closed IPC"));
        return Object.assign(rejected, {
          [Symbol.dispose]() {
            disposedTokens.push(`hide:${input.notificationId ?? input.conversationId ?? ""}`);
          },
        });
      }
      return {
        [Symbol.dispose]() {
          disposedTokens.push(`hide:${input.notificationId ?? input.conversationId ?? ""}`);
        },
      };
    },
  };

  return { service, showCalls, hideCalls, disposedTokens };
}

function createTestEnv(lang = "en-US", hub = createSharedDesktopNotificationHub()) {
  const dom = new JSDOM(
    `<!doctype html><html lang="${lang}"><body><div id="sidebar"></div></body></html>`,
  );
  const win = dom.window as unknown as Window;
  const doc = dom.window.document;
  let focused = true;
  let visibilityState: DocumentVisibilityState = "visible";
  Object.defineProperty(doc, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  Object.defineProperty(doc, "hasFocus", {
    configurable: true,
    value: () => focused,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Element", dom.window.Element);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("MutationObserver", dom.window.MutationObserver);

  return {
    dom,
    win,
    doc,
    sidebar: doc.getElementById("sidebar")!,
    notifications: hub.service,
    showCalls: hub.showCalls,
    hideCalls: hub.hideCalls,
    disposedTokens: hub.disposedTokens,
    setFocused(next: boolean) {
      focused = next;
    },
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
    },
  };
}

function sampleSummary(overrides: Partial<ThreadQuestionSummary> = {}): ThreadQuestionSummary {
  return {
    interactionId: "q-1",
    turnId: "turn-1",
    title: "Select targets",
    questionCount: 2,
    ...overrides,
  };
}

describe("renderer-question-alerts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("matches Desktop appServices.notifications whether RPC stub is function or object", () => {
    const rpcStub = Object.assign(() => undefined, {
      show: vi.fn(),
      hide: vi.fn(),
    });
    expect(
      isNativeAppServicesWithNotifications({
        appServerLifecycle: {},
        threadReadState: {},
        notifications: rpcStub,
      }),
    ).toBe(true);
    expect(
      isNativeAppServicesWithNotifications({
        appServerLifecycle: {},
        threadReadState: {},
        notifications: { show: vi.fn(), hide: vi.fn() },
      }),
    ).toBe(true);
    expect(
      isNativeAppServicesWithNotifications({
        notifications: { show: vi.fn(), hide: vi.fn() },
      }),
    ).toBe(false);
    expect(
      isNativeAppServicesWithNotifications({
        appServerLifecycle: {},
        threadReadState: {},
        notifications: { show: vi.fn() },
      }),
    ).toBe(false);
  });

  it("formats local and remote thread navigation paths", () => {
    expect(questionNotificationPath("local", "thread-1")).toBe("/local/thread-1");
    expect(questionNotificationPath("ssh:prod", "thread/1")).toBe(
      "/local/thread%2F1?hostId=ssh%3Aprod",
    );
  });

  it.each([
    ["zh-CN", "zh-CN", "回答 2 个问题以继续。", "等待处理"],
    ["en-US", "es", "Responde estas 2 preguntas para continuar.", "Esperando tu respuesta"],
  ] as const)(
    "shows and clears native notifications and sidebar indicators with document %s and selected locale %s",
    async (lang, locale, body, waitingLabel) => {
      const env = createTestEnv(lang);
      const row = createSidebarRow(env.doc, {
        hostId: "local",
        threadId: "thread-1",
        title: "Build Plan",
        unread: true,
      });
      env.sidebar.append(row);

      const local = createMockRoute("local");
      const onUpdated = vi.fn();
      const control = installRendererQuestionAlerts({
        ownerWindow: env.win,
        readLocale: () => locale,
        readRouting: () => createRouting({ local: local.route }),
        readActiveThread: () => ({ hostId: "local", threadId: "other-thread" }),
        resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
        resolveNotifications: async () => env.notifications,
        onThreadQuestionsUpdated: onUpdated,
      });
      await Promise.resolve();

      const params = {
        threadId: "thread-1",
        threadTitle: "Deploy Check",
        questions: [sampleSummary()],
      };
      env.win.dispatchEvent(
        new env.dom.window.MessageEvent("message", {
          source: env.win,
          data: {
            type: "mcp-notification",
            hostId: "local",
            method: THREAD_QUESTIONS_UPDATED_METHOD,
            params,
          },
        }),
      );
      // Duplicate delivery via manager notification callback must not re-fire notification or callback.
      local.emit({ method: THREAD_QUESTIONS_UPDATED_METHOD, params });

      await vi.waitFor(() => expect(env.showCalls).toHaveLength(1));
      const shown = env.showCalls[0]!;
      expect(shown.payload).toEqual({
        id: questionNotificationId("local", "thread-1", "turn-1", "q-1"),
        deduplicate: true,
        kind: "question",
        title: "Deploy Check",
        body,
        hostId: "local",
        conversationId: "thread-1",
        navigationPath: "/local/thread-1",
      });
      expect(shown.onAction?.({ id: null, type: "open", reply: null })).toEqual({
        path: "/local/thread-1",
      });
      expect(shown.onAction?.({ id: null, type: "dismiss", reply: null })).toBeUndefined();
      expect(env.disposedTokens).toContain(`show:${shown.payload.id}`);
      expect(onUpdated).toHaveBeenCalledTimes(1);
      expect(onUpdated).toHaveBeenCalledWith("local", "thread-1");

      // Sidebar dot is mounted inside the trailing rail even when the row starts with <span class="sr-only">.
      expect(row.getAttribute(SIDEBAR_QUESTION_PENDING_ATTRIBUTE)).toBe("true");
      const rail = row.querySelector<HTMLElement>(".trailing-rail")!;
      expect(rail.getAttribute(SIDEBAR_QUESTION_RAIL_ATTRIBUTE)).toBe("true");
      const indicator = rail.querySelector<HTMLElement>(
        `[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`,
      );
      expect(indicator).not.toBeNull();
      expect(indicator?.getAttribute("aria-label")).toBe(waitingLabel);

      // Clearing the question synchronously hides the notification and removes all sidebar markers.
      local.emit({
        method: THREAD_QUESTIONS_UPDATED_METHOD,
        params: { threadId: "thread-1", questions: [] },
      });
      expect(env.hideCalls).toEqual([{ notificationId: shown.payload.id }]);
      expect(env.disposedTokens).toContain(`hide:${shown.payload.id}`);
      expect(row.hasAttribute(SIDEBAR_QUESTION_PENDING_ATTRIBUTE)).toBe(false);
      expect(rail.hasAttribute(SIDEBAR_QUESTION_RAIL_ATTRIBUTE)).toBe(false);
      expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();
      expect(onUpdated).toHaveBeenCalledTimes(2);

      control.dispose();
    },
  );

  it("keeps Desktop inline archive confirmation button visible inside trailing rail and scopes CSS to status indicators", () => {
    const env = createTestEnv("en-US");
    ensureSidebarQuestionStyles(env.doc);
    const style = env.doc.getElementById("codexhost-sidebar-question-styles");
    expect(style?.textContent).toBeTruthy();

    const confirmRow = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-confirm",
      title: "Archiving row",
      archiveConfirmInRail: true,
    });
    const workingRow = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-working",
      title: "Working row",
      working: true,
    });
    const unreadRow = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-unread",
      title: "Unread row",
      unread: true,
    });
    const leafRow = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-leaf",
      title: "Older leaf status row",
      leafStatusSibling: true,
    });
    env.sidebar.append(confirmRow, workingRow, unreadRow, leafRow);

    const local = createMockRoute("local");
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications: async () => null,
    });
    for (const threadId of ["thread-confirm", "thread-working", "thread-unread", "thread-leaf"]) {
      local.emit({
        method: THREAD_QUESTIONS_UPDATED_METHOD,
        params: { threadId, questions: [sampleSummary()] },
      });
    }

    // Inline Archive confirmation button stays inside the trailing rail and is NOT hidden by the CSS rules.
    const confirmBtn = confirmRow.querySelector<HTMLElement>('[data-testid="archive-confirm"]')!;
    const confirmIndicator = confirmRow.querySelector<HTMLElement>(
      `[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`,
    )!;
    const hideSiblingRule = `[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"] [${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"] > :not([${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]):not(button, a, [role="button"], :has(button, a, [role="button"])):is([role="status"], [data-loading-indicator], .rounded-full.bg-accent, :has([role="status"], [data-loading-indicator], .rounded-full.bg-accent))`;
    const yieldToButtonRule = `[${SIDEBAR_QUESTION_PENDING_ATTRIBUTE}="true"] [${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"]:has(button, [role="button"]) [${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`;
    expect(style!.textContent).toContain(hideSiblingRule);
    expect(style!.textContent).toContain(yieldToButtonRule);
    expect(confirmBtn.matches("button")).toBe(true);
    expect(confirmBtn.closest(`[${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}="true"]`)).not.toBeNull();
    expect(confirmIndicator.parentElement?.querySelector("button")).toBe(confirmBtn);

    // Spinner and unread wrappers match the targeted hiding selector.
    const spinnerWrap = workingRow.querySelector<HTMLElement>('[data-testid="native-spinner"]')!;
    const unreadWrap = unreadRow.querySelector<HTMLElement>('[data-testid="native-unread"]')!;
    expect(spinnerWrap.querySelector('[role="status"], [data-loading-indicator]')).not.toBeNull();
    expect(unreadWrap.querySelector(".rounded-full.bg-accent")).not.toBeNull();

    // Leaf <span role="status"> sibling is NOT adopted as a rail wrapper; indicator mounts in parent container.
    const leafNativeStatus = leafRow.querySelector<HTMLElement>(
      `[role="status"]:not([${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}])`,
    )!;
    const leafIndicator = leafRow.querySelector<HTMLElement>(
      `[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`,
    )!;
    expect(leafNativeStatus.contains(leafIndicator)).toBe(false);
    expect(leafRow.querySelector(`[${SIDEBAR_QUESTION_RAIL_ATTRIBUTE}]`)).toBeNull();
    expect(leafIndicator.parentElement).toBe(leafNativeStatus.parentElement);

    control.dispose();
  });

  it("suppresses OS notification for the active focused thread while still showing the sidebar dot, and notifies when a new Turn reuses an interactionId", async () => {
    const env = createTestEnv("en-US");
    const row = createSidebarRow(env.doc, {
      hostId: "ssh:remote",
      threadId: "thread-remote",
      title: "Remote Task",
      working: true,
    });
    env.sidebar.append(row);

    const remote = createMockRoute("ssh:remote");
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ "ssh:remote": remote.route }),
      readActiveThread: () => ({ hostId: "ssh:remote", threadId: "thread-remote" }),
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications: async () => env.notifications,
    });
    await Promise.resolve();

    remote.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: {
        threadId: "thread-remote",
        questions: [sampleSummary({ turnId: "turn-1", interactionId: "q-1", questionCount: 1 })],
      },
    });
    await Promise.resolve();
    expect(env.showCalls).toHaveLength(0);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).not.toBeNull();

    // When the window loses focus and Turn 2 reuses interactionId "q-1", a fresh notification fires.
    env.setFocused(false);
    remote.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: {
        threadId: "thread-remote",
        questions: [sampleSummary({ turnId: "turn-2", interactionId: "q-1", questionCount: 1 })],
      },
    });
    await vi.waitFor(() => expect(env.showCalls).toHaveLength(1));
    expect(env.showCalls[0]?.payload).toMatchObject({
      id: questionNotificationId("ssh:remote", "thread-remote", "turn-2", "q-1"),
      title: "Remote Task",
      body: "Answer 1 question to proceed.",
      hostId: "ssh:remote",
      conversationId: "thread-remote",
      navigationPath: "/local/thread-remote?hostId=ssh%3Aremote",
    });

    control.dispose();
  });

  it("handles same-route disconnect/reconnect and recovers from transient hydration failures", async () => {
    vi.useFakeTimers();
    const env = createTestEnv("en-US");
    const row = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-1",
      title: "Reconnect Thread",
    });
    env.sidebar.append(row);

    let mode: "fail" | "invalid" | "pending" | "empty" = "fail";
    const sendRequest = vi.fn(async () => {
      if (mode === "fail") throw new Error("App server starting");
      if (mode === "invalid") return { threads: null };
      if (mode === "pending") {
        return {
          threads: [
            {
              threadId: "thread-1",
              threadTitle: "Reconnect Thread",
              questions: [sampleSummary()],
            },
          ],
        };
      }
      return { threads: [] };
    });
    const local = createMockRoute("local", sendRequest);
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications: async () => env.notifications,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();

    // First bounded retry fires automatically after 1s; malformed snapshot also enters bounded retry.
    mode = "invalid";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendRequest).toHaveBeenCalledTimes(2);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();

    // Second bounded retry fires automatically after 3s once Host returns a valid snapshot.
    mode = "pending";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sendRequest).toHaveBeenCalledTimes(3);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).not.toBeNull();

    // A live question pops a confirmed OS notification on the same route.
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: {
        threadId: "thread-1",
        questions: [sampleSummary({ interactionId: "q-live" })],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(env.showCalls).toHaveLength(1);

    // Same route disconnects, then reconnects to an empty Host snapshot: stale dot & notification clear.
    mode = "empty";
    env.win.dispatchEvent(
      new env.dom.window.MessageEvent("message", {
        source: env.win,
        data: {
          type: "codex-app-server-connection-changed",
          hostId: "local",
          state: "disconnected",
        },
      }),
    );
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();
    expect(env.hideCalls).toEqual([
      { notificationId: questionNotificationId("local", "thread-1", "turn-1", "q-live") },
    ]);

    env.win.dispatchEvent(
      new env.dom.window.MessageEvent("message", {
        source: env.win,
        data: {
          type: "codex-app-server-connection-changed",
          hostId: "local",
          state: "connected",
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(4);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();

    // Reconnecting when a pending question exists re-hydrates the sidebar dot on the same route object.
    mode = "pending";
    env.win.dispatchEvent(
      new env.dom.window.MessageEvent("message", {
        source: env.win,
        data: {
          type: "codex-app-server-connection-changed",
          hostId: "local",
          state: "connected",
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).not.toBeNull();

    control.dispose();
  });

  it("does not let a deduplicated second window dismiss the owning window's popup on dispose", async () => {
    const hub = createSharedDesktopNotificationHub();
    const env1 = createTestEnv("en-US", hub);
    const dom2 = new JSDOM(`<!doctype html><html lang="en-US"><body></body></html>`);
    const win2 = dom2.window as unknown as Window;
    const local1 = createMockRoute("local");
    const local2 = createMockRoute("local");

    const control1 = installRendererQuestionAlerts({
      ownerWindow: env1.win,
      readRouting: () => createRouting({ local: local1.route }),
      resolveNotifications: async () => hub.service,
    });
    const control2 = installRendererQuestionAlerts({
      ownerWindow: win2,
      readRouting: () => createRouting({ local: local2.route }),
      resolveNotifications: async () => hub.service,
    });
    await Promise.resolve();

    const params = {
      threadId: "thread-1",
      threadTitle: "Shared Thread",
      questions: [sampleSummary()],
    };
    local1.emit({ method: THREAD_QUESTIONS_UPDATED_METHOD, params });
    await vi.waitFor(() => expect(hub.showCalls).toHaveLength(1));
    expect(hub.showCalls[0]?.shown).toBe(true);

    local2.emit({ method: THREAD_QUESTIONS_UPDATED_METHOD, params });
    await vi.waitFor(() => expect(hub.showCalls).toHaveLength(2));
    expect(hub.showCalls[1]?.shown).toBe(false);

    // Disposing the deduplicated second window must NOT dismiss the first window's live popup.
    control2.dispose();
    expect(hub.hideCalls).toHaveLength(0);

    // Host retirement dismisses the popup cleanly.
    local1.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [] },
    });
    expect(hub.hideCalls).toEqual([
      { notificationId: questionNotificationId("local", "thread-1", "turn-1", "q-1") },
    ]);

    control1.dispose();
  });

  it("catches and disposes rejected thenable RPC results without unhandled rejections", async () => {
    const hub = createSharedDesktopNotificationHub({ returnRejectedThenable: true });
    const env = createTestEnv("en-US", hub);
    const local = createMockRoute("local");
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveNotifications: async () => hub.service,
    });
    await Promise.resolve();

    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [sampleSummary()] },
    });
    await vi.waitFor(() => expect(hub.showCalls).toHaveLength(1));
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [] },
    });
    const expectedId = questionNotificationId("local", "thread-1", "turn-1", "q-1");
    await vi.waitFor(() => {
      expect(hub.disposedTokens).toContain(`show:${expectedId}`);
      expect(hub.disposedTokens).toContain(`hide:${expectedId}`);
    });
    control.dispose();
  });

  it("hydrates sidebar indicator on cold attach without firing popups and preserves fresher live updates", async () => {
    const env = createTestEnv("en-US");
    const rowA = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-a",
      title: "Thread A",
    });
    const rowB = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-b",
      title: "Thread B",
    });
    env.sidebar.append(rowA, rowB);

    const pendingGate = Promise.withResolvers<unknown>();
    const sendRequest = vi.fn(() => pendingGate.promise);
    const local = createMockRoute("local", sendRequest);
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications: async () => env.notifications,
    });
    await vi.waitFor(() =>
      expect(sendRequest).toHaveBeenCalledWith(
        THREAD_QUESTIONS_PENDING_METHOD,
        {},
        { priority: "background", timeoutMs: 5000 },
      ),
    );

    // Before hydration resolves, thread-b receives a live clear (e.g. answered right after pending read started).
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-b", questions: [] },
    });

    // Hydration resolves with both thread-a and stale thread-b.
    pendingGate.resolve({
      threads: [
        { threadId: "thread-a", threadTitle: "Thread A", questions: [sampleSummary()] },
        {
          threadId: "thread-b",
          threadTitle: "Thread B",
          questions: [sampleSummary({ interactionId: "q-stale" })],
        },
      ],
    });
    await vi.waitFor(() =>
      expect(rowA.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).not.toBeNull(),
    );
    expect(rowB.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();
    expect(env.showCalls).toHaveLength(0);

    control.dispose();
  });

  it("does not show stale notification when async service resolution finishes after clear", async () => {
    const env = createTestEnv("en-US");
    const serviceGate = Promise.withResolvers<NativeDesktopNotificationService | null>();
    const local = createMockRoute("local");
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveNotifications: () => serviceGate.promise,
    });
    await Promise.resolve();

    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [sampleSummary()] },
    });
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [] },
    });
    serviceGate.resolve(env.notifications);
    await Promise.resolve();
    await Promise.resolve();
    expect(env.showCalls).toHaveLength(0);

    control.dispose();
  });

  it("clears indicators and hides notifications on host disconnect and dispose, and keeps -32601 suppressed per connection", async () => {
    const env = createTestEnv("en-US");
    const row = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-1",
      title: "Thread 1",
    });
    env.sidebar.append(row);

    const unsupportedError = Object.assign(new Error("Method not found"), { code: -32601 });
    const sendRequest = vi.fn(async () => {
      throw unsupportedError;
    });
    const local = createMockRoute("local", sendRequest);
    let routing: RendererHostRouting | undefined = createRouting({ local: local.route });
    const resolveNotifications = vi.fn(async () => env.notifications);

    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => routing,
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications,
    });
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(1));

    // Re-refreshing with the same manager must not retry unsupported pending.
    control.refresh();
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Live push still works even when pending hydration is unsupported on an older Host.
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [sampleSummary()] },
    });
    await vi.waitFor(() => expect(env.showCalls).toHaveLength(1));
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).not.toBeNull();

    // Host disappears from routing: clears DOM indicator and hides confirmed active notification.
    routing = createRouting({});
    control.refresh();
    expect(env.hideCalls).toEqual([
      { notificationId: questionNotificationId("local", "thread-1", "turn-1", "q-1") },
    ]);
    expect(row.querySelector(`[${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`)).toBeNull();
    expect(local.listenerCount()).toBe(0);

    // Disposing does not trigger a new resolveNotifications call.
    const callsBeforeDispose = resolveNotifications.mock.calls.length;
    control.dispose();
    expect(resolveNotifications.mock.calls.length).toBe(callsBeforeDispose);
  });

  it("does not trigger BrowserSidebarAgentIconDom observer loops when toggling the question dot", async () => {
    const env = createTestEnv("en-US");
    const row = createSidebarRow(env.doc, {
      hostId: "local",
      threadId: "thread-1",
      title: "Thread 1",
    });
    env.sidebar.append(row);

    const sidebarDom = new BrowserSidebarAgentIconDom(env.doc);
    const onIconChange = vi.fn();
    const stopObserving = sidebarDom.observe(onIconChange);

    const local = createMockRoute("local");
    const control = installRendererQuestionAlerts({
      ownerWindow: env.win,
      readRouting: () => createRouting({ local: local.route }),
      resolveRowThreadId: (el) => el.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE),
      resolveNotifications: async () => null,
    });
    await Promise.resolve();

    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [sampleSummary()] },
    });
    local.emit({
      method: THREAD_QUESTIONS_UPDATED_METHOD,
      params: { threadId: "thread-1", questions: [] },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onIconChange).not.toHaveBeenCalled();

    stopObserving();
    control.dispose();
  });
});
