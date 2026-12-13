// @vitest-environment jsdom
import {
  harnessIdSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type HarnessInspection,
  type HarnessPluginDescriptor,
  type ThreadHandoffMetadata,
  type ThreadHandoffChainResult,
  type ThreadHandoffReturnPreviewResult,
  type ThreadHandoffReturnResult,
  type ThreadHandoffResult,
  type ThreadInspection,
  type ThreadTreeSnapshot,
} from "@codexhost/shared-contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  HANDOFF_CONTROL_ATTRIBUTE,
  HANDOFF_DIVIDER_ATTRIBUTE,
  HANDOFF_POPOVER_ATTRIBUTE,
  installRendererHandoffControl,
} from "../src/renderer-handoff-control.js";
import { watchRendererHandoffReturn } from "../src/renderer-handoff-return.js";
import { formatRendererHandoffTurnsSummary } from "../src/renderer-harness-localization.js";
import {
  THREAD_HANDOFF_METHOD,
  createRendererModelClient,
  type RendererModelClient,
} from "../src/renderer-model-client.js";

const claudePlugin: HarnessPluginDescriptor = {
  id: harnessIdSchema.parse("claude-code"),
  name: "Claude Code",
  version: "1.0.0",
};

const antigravityPlugin: HarnessPluginDescriptor = {
  id: harnessIdSchema.parse("antigravity"),
  name: "Antigravity",
  version: "1.0.0",
};

const sampleHandoff: ThreadHandoffMetadata = {
  sourceThreadId: hostThreadIdSchema.parse("source-thread-1"),
  sourceHarnessId: harnessIdSchema.parse("codex"),
  sourceHarnessLabel: "Codex",
  sourceModel: "gpt-5.4",
  targetHarnessId: harnessIdSchema.parse("claude-code"),
  targetHarnessLabel: "Claude Code",
  targetModel: "claude-sonnet-4-6",
  totalTurns: 5,
  boundaryTurnNumber: 4,
  includedTurnNumbers: [2, 3, 4],
  omittedTurns: 2,
  preview: "User: Investigate crash\nAssistant: Narrowed down to auth middleware.",
  createdAtMs: 1_764_000_000_000,
};

function createConversationDom(
  threadId: string | null,
  options: { withTurns?: boolean; externalControls?: boolean } = {},
): {
  shell: HTMLDivElement;
  transcript: HTMLDivElement;
  composer: HTMLDivElement;
  portal: HTMLDivElement;
  setThreadId(next: string | null): void;
  addTurn(turnKey: string): HTMLDivElement;
} {
  const shell = document.createElement("div");
  shell.className = "conversation-shell";

  const transcript = document.createElement("div");
  transcript.className = "conversation-transcript";
  if (options.withTurns !== false) {
    const turn = document.createElement("div");
    turn.setAttribute("data-turn-key", "turn-1");
    turn.textContent = "First message";
    transcript.append(turn);
  }

  const composer = document.createElement("div");
  composer.setAttribute("data-codex-composer-root", "true");

  const portal = document.createElement("div");
  portal.setAttribute("data-above-composer-portal", "true");
  if (threadId !== null) {
    portal.setAttribute("data-above-composer-conversation-id", threadId);
  }
  composer.append(portal);

  const toolbar = document.createElement("div");
  toolbar.className = "composer-toolbar";
  if (options.externalControls) {
    const agentControl = document.createElement("div");
    agentControl.setAttribute("data-codexhost-agent-control", "composer-1");
    toolbar.append(agentControl);
  }
  const sendButton = document.createElement("button");
  sendButton.type = "submit";
  sendButton.setAttribute("aria-label", "Send");
  toolbar.append(sendButton);
  composer.append(toolbar);

  shell.append(transcript, composer);
  document.body.append(shell);

  return {
    shell,
    transcript,
    composer,
    portal,
    setThreadId(next) {
      if (next === null) portal.removeAttribute("data-above-composer-conversation-id");
      else portal.setAttribute("data-above-composer-conversation-id", next);
    },
    addTurn(turnKey) {
      const turn = document.createElement("div");
      turn.setAttribute("data-turn-key", turnKey);
      transcript.append(turn);
      return turn;
    },
  };
}

function createMockClient(overrides: Partial<RendererModelClient> = {}): RendererModelClient {
  const modelRef = harnessModelRefSchema.parse({ id: "claude-sonnet-4-6" });
  const highThinking = harnessThinkingOptionIdSchema.parse("high");
  const defaultHarnessInspection: HarnessInspection = {
    status: "ready",
    catalog: {
      models: [
        {
          ref: modelRef,
          label: "Claude Sonnet 4.6",
          supportedThinkingOptionIds: [highThinking],
        },
      ],
      defaultModel: modelRef,
      thinkingOptions: [{ id: highThinking, label: "High" }],
      defaultThinkingOptionId: highThinking,
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
    },
  };

  return {
    forkThread: vi.fn(),
    handoffThread: vi.fn(async (input): Promise<ThreadHandoffResult> => ({
      threadId: hostThreadIdSchema.parse("handed-off-thread"),
      handoff: {
        ...sampleHandoff,
        sourceThreadId: input.sourceThreadId,
        targetHarnessId: input.targetHarnessId,
        ...(input.targetModel ? { targetModel: input.targetModel } : {}),
      },
    })),
    inspectHarness: vi.fn(async () => defaultHarnessInspection),
    inspectThread: vi.fn(async (): Promise<ThreadInspection> => ({ owner: "codex", locked: true })),
    listHarnessPlugins: vi.fn(async () => ({ plugins: [claudePlugin, antigravityPlugin] })),
    inspectHarnessCommands: vi.fn(),
    inspectThreadCommands: vi.fn(),
    executeThreadCommand: vi.fn(),
    inspectThreadUsage: vi.fn(),
    listThreadOwnership: vi.fn(),
    selectThreadModel: vi.fn(),
    selectThreadThinking: vi.fn(),
    selectThreadPermissionMode: vi.fn(),
    checkUpdate: vi.fn(),
    startUpdate: vi.fn(),
    readUpdateStatus: vi.fn(),
    listCodexAccounts: vi.fn(),
    refreshCodexAccounts: vi.fn(),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

async function flushFrame(): Promise<void> {
  await flush();
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  await flush();
}

describe("RendererModelClient.handoffThread", () => {
  it("validates params and response against shared-contracts and invokes THREAD_HANDOFF_METHOD", async () => {
    const expectedResult: ThreadHandoffResult = {
      threadId: hostThreadIdSchema.parse("new-thread-9"),
      handoff: sampleHandoff,
    };
    const sendRequest = vi.fn().mockResolvedValueOnce(expectedResult);
    const client = createRendererModelClient([{ sendRequest }]);
    if (!client) throw new Error("Expected RendererModelClient");

    const params = {
      sourceThreadId: hostThreadIdSchema.parse("source-thread-1"),
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      targetModel: "claude-sonnet-4-6",
      targetThinkingOptionId: "high",
    };

    await expect(client.handoffThread(params)).resolves.toEqual(expectedResult);
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith(THREAD_HANDOFF_METHOD, params);

    await expect(
      client.handoffThread({
        sourceThreadId: "" as unknown as ReturnType<typeof hostThreadIdSchema.parse>,
        targetHarnessId: harnessIdSchema.parse("claude-code"),
      }),
    ).rejects.toThrow();
    expect(sendRequest).toHaveBeenCalledTimes(1);

    sendRequest.mockResolvedValueOnce({ threadId: "new-thread-9", handoff: { invalid: true } });
    await expect(client.handoffThread(params)).rejects.toThrow();
  });
});

describe("installRendererHandoffControl", () => {
  beforeAll(() => {
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      };
    }
  });
  afterEach(() => {
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });

  const original = hostThreadIdSchema.parse("original");
  const successor = hostThreadIdSchema.parse("successor");
  const metadata = {
    sourceThreadId: successor,
    sourceHarnessId: harnessIdSchema.parse("pi"),
    targetHarnessId: harnessIdSchema.parse("codex"),
    includedTurns: 1,
    omittedTurns: 0,
    preview: "Reviewed the draft",
    createdAtMs: 20,
  };
  const ordinaryPreview = {
    handoffReturn: metadata,
    canRebindGroupMembers: true,
    legCount: 1,
    lastTurnId: hostTurnIdSchema.parse("latest"),
    previewRevision: "a".repeat(64),
  };
  const chain: ThreadHandoffChainResult = {
    headThreadId: successor,
    threads: [{ threadId: original }, { threadId: successor }],
    links: [
      { kind: "handoff", sourceThreadId: original, targetThreadId: successor, createdAtMs: 10 },
    ],
  };
  function handbackView(overrides: Partial<RendererModelClient> = {}) {
    if (!HTMLDialogElement.prototype.showModal)
      HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
      };
    const { composer } = createConversationDom(original);
    let publish!: (tree: ThreadTreeSnapshot) => void;
    const client = createMockClient({
      readHandoffChain: async () => chain,
      previewHandoffReturn: async () => ordinaryPreview,
      returnHandoff: vi.fn().mockResolvedValue({ threadId: original, handoffReturn: metadata }),
      watchThreadTree(receive) {
        publish = receive;
        return () => {};
      },
      ...overrides,
    });
    const controller = watchRendererHandoffReturn({
      document,
      client,
      threadId: original,
      getLocale: () => "zh-CN",
      plugins: () => [],
      openThread: () => {},
    });
    controller.mount(composer);
    const snapshot: ThreadTreeSnapshot = { nodes: {}, parents: {}, truncated: false, revision: 1 };
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((el) => el.textContent === label)!;
    return { client, controller, publish, snapshot, button };
  }

  it("invalidates an open return confirmation when another Thread becomes head", async () => {
    let current = chain;
    const { client, controller, publish, snapshot, button } = handbackView({
      readHandoffChain: async () => current,
    });
    try {
      await flush();
      button("交回此对话").click();
      await flush();
      const stale = button("确认交回");
      const next = hostThreadIdSchema.parse("latest-owner");
      current = {
        ...chain,
        headThreadId: next,
        threads: [...chain.threads, { threadId: next }],
        links: [
          ...chain.links,
          { kind: "handoff", sourceThreadId: successor, targetThreadId: next, createdAtMs: 30 },
        ],
      };
      publish({
        ...snapshot,
        handoffs: { [next]: { sourceThreadId: successor, createdAtMs: 30 } },
      });
      await flush();
      stale.click();
      expect(client.returnHandoff).not.toHaveBeenCalled();
      expect(document.querySelector("dialog")).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it("keeps keyboard focus on the same handback action when a title refreshes", async () => {
    const { controller, publish, snapshot, button } = handbackView();
    try {
      await flush();
      button("交回此对话").focus();
      publish({
        ...snapshot,
        nodes: {
          [successor]: {
            title: "Updated title",
            harnessId: harnessIdSchema.parse("codex"),
            status: "idle",
            archived: false,
          },
        },
      });
      await flush();
      expect(document.activeElement).toBe(button("交回此对话"));
    } finally {
      controller.dispose();
    }
  });

  it("closes a cancelled modal so keyboard focus goes back to the handback action", async () => {
    const { controller, button } = handbackView();
    try {
      await flush();
      const opener = button("交回此对话");
      opener.focus();
      opener.click();
      await flush();
      const dialog = document.querySelector("dialog")!;
      // jsdom has no native dialog close/focus implementation.
      dialog.close = () => {
        dialog.open = false;
        opener.focus();
        dialog.dispatchEvent(new Event("close"));
      };
      button("取消").focus();
      button("取消").click();
      expect(document.activeElement).toBe(opener);
      expect(dialog.isConnected).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("reports a published handback after the head changes and resumes with the original request", async () => {
    const first = Promise.withResolvers<ThreadHandoffReturnResult>();
    let current = chain;
    const retry = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ threadId: original, handoffReturn: metadata, reboundWatches: [] });
    const { controller, publish, snapshot, button } = handbackView({
      readHandoffChain: async () => current,
      returnHandoff: retry,
      inspectThread: async () => ({ owner: "codex", locked: true, handoffReturn: metadata }),
    });
    try {
      await flush();
      button("交回此对话").click();
      await flush();
      button("确认交回").click();
      current = {
        ...chain,
        headThreadId: original,
        links: [
          ...chain.links,
          { kind: "return", sourceThreadId: successor, targetThreadId: original, createdAtMs: 20 },
        ],
      };
      publish({
        ...snapshot,
        handoffReturns: { [original]: { sourceThreadId: successor, createdAtMs: 20 } },
      });
      await flush();
      first.reject(
        Object.assign(new Error("Raw delivery failure"), {
          data: { code: "DELEGATION_FAILED", published: true, retryable: true },
        }),
      );
      await flush();
      expect(document.body.textContent).toContain("上下文已交回");
      expect(document.body.textContent).not.toContain("Raw delivery failure");
      button("继续收尾").click();
      await flush();
      expect(retry.mock.calls[1]).toEqual(retry.mock.calls[0]);
      expect(document.body.textContent).not.toContain("继续收尾");
    } finally {
      controller.dispose();
    }
  });

  it("keeps the committed watch result when the new head arrives before the handback response", async () => {
    const response = Promise.withResolvers<ThreadHandoffReturnResult>();
    let current = chain;
    const { controller, publish, snapshot, button } = handbackView({
      readHandoffChain: async () => current,
      returnHandoff: async () => response.promise,
      inspectThread: async () => ({ owner: "codex", locked: true, handoffReturn: metadata }),
    });
    try {
      await flush();
      button("交回此对话").click();
      await flush();
      button("确认交回").click();
      current = {
        ...chain,
        headThreadId: original,
        links: [
          ...chain.links,
          { kind: "return", sourceThreadId: successor, targetThreadId: original, createdAtMs: 20 },
        ],
      };
      publish({
        ...snapshot,
        handoffReturns: { [original]: { sourceThreadId: successor, createdAtMs: 20 } },
      });
      await flush();
      response.resolve({ threadId: original, handoffReturn: metadata, reboundWatches: [] });
      await flush();
      expect(
        document.querySelector('[data-codexhost-handback="panel"] [role=status]')?.textContent,
      ).toContain("已转移 0 项");
    } finally {
      controller.dispose();
    }
  });

  it("recovers a return receipt omitted by both the capped chain and truncated Thread tree", async () => {
    const threads = Array.from({ length: 32 }, (_, i) => ({
      threadId: i === 0 ? original : hostThreadIdSchema.parse(`member-${i}`),
    }));
    const { controller, publish, snapshot } = handbackView({
      readHandoffChain: async () => ({ headThreadId: original, threads, links: [] }),
      inspectThread: async () => ({ owner: "codex", locked: true, handoffReturn: metadata }),
    });
    try {
      publish({ ...snapshot, truncated: true });
      await flush();
      expect(document.querySelector("[data-codexhost-handoff-divider]")?.textContent).toContain(
        "上下文交回",
      );
    } finally {
      controller.dispose();
    }
  });

  it.each([true, false])(
    "submits the frozen seat choice (%s) and revision from the preview",
    async (choice) => {
      const { client, controller, button } = handbackView({
        previewHandoffReturn: async () => ({
          ...ordinaryPreview,
          canRebindGroupMembers: choice,
          pendingRebindWatches: false,
          pendingRebindGroupMembers: choice,
        }),
      });
      try {
        await flush();
        button("交回此对话").click();
        await flush();
        const seat = [...document.querySelectorAll("dialog label")].find((el) =>
          el.textContent?.includes("同步换回群聊成员座位"),
        )!;
        const checkbox = seat.querySelector("input")!;
        expect(seat.hidden).toBe(false);
        expect(checkbox.disabled).toBe(true);
        expect(checkbox.checked).toBe(choice);
        checkbox.click();
        button("确认交回").click();
        expect(client.returnHandoff).toHaveBeenCalledWith(
          expect.objectContaining({
            previewRevision: ordinaryPreview.previewRevision,
            rebindGroupMembers: choice,
          }),
        );
      } finally {
        controller.dispose();
      }
    },
  );

  it("restores the handback banner after a transient chain read with unchanged edges", async () => {
    vi.useFakeTimers();
    const threadId = hostThreadIdSchema.parse("original");
    const head = hostThreadIdSchema.parse("successor");
    const snapshot: ThreadTreeSnapshot = {
      revision: 1,
      parents: {},
      nodes: {},
      truncated: false,
    };
    let publish!: (tree: ThreadTreeSnapshot) => void;
    const client = createMockClient({
      readHandoffChain: vi
        .fn()
        .mockRejectedValueOnce(new Error("Host reconnecting"))
        .mockResolvedValue({
          headThreadId: head,
          threads: [{ threadId }, { threadId: head }],
          links: [],
        }),
      watchThreadTree(receive) {
        publish = receive;
        receive(snapshot);
        return () => {};
      },
    });
    const { composer } = createConversationDom(threadId);
    const handback = watchRendererHandoffReturn({
      document,
      client,
      threadId,
      getLocale: () => "en",
      plugins: () => [],
      openThread: () => {},
    });
    try {
      handback.mount(composer);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector(".codexhost-handback-banner")).toBeNull();
      publish({ ...snapshot, revision: 2 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(document.querySelector(".codexhost-handback-banner")?.textContent).toContain(
        "Return to this conversation",
      );
    } finally {
      handback.dispose();
      vi.useRealTimers();
    }
  });

  it("previews a plugin handoff, preserves watch choices on retry, and reports watch transfers", async () => {
    const origin = hostThreadIdSchema.parse("original");
    const next = hostThreadIdSchema.parse("continuation");
    const dom = createConversationDom(origin);
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
      };
    }
    const handoffReturn = {
      sourceThreadId: next,
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      includedTurns: 2,
      omittedTurns: 0,
      preview: "Reviewed two cases",
      createdAtMs: 4,
    };
    const preview: ThreadHandoffReturnPreviewResult = {
      handoffReturn,
      lastTurnId: hostTurnIdSchema.parse("latest"),
      legCount: 1,
      canRebindGroupMembers: true,
    };
    let returned = false;
    const client = createMockClient({
      readHandoffChain: async () => ({
        headThreadId: returned ? origin : next,
        threads: [{ threadId: origin }, { threadId: next }],
        links: [
          {
            kind: "handoff",
            sourceThreadId: origin,
            targetThreadId: next,
            provider: "example-plugin",
            createdAtMs: 1,
          },
          ...(returned
            ? [
                {
                  kind: "return" as const,
                  sourceThreadId: next,
                  targetThreadId: origin,
                  createdAtMs: 4,
                },
              ]
            : []),
        ],
      }),
      previewHandoffReturn: vi
        .fn(async () => preview)
        .mockResolvedValueOnce({ ...preview, pendingRebindWatches: false }),
      returnHandoff: vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error("Host diagnostic"), { data: { code: "THREAD_BUSY" } }),
        )
        .mockImplementationOnce(async () => {
          returned = true;
          return {
            threadId: origin,
            handoffReturn,
            reboundWatches: [],
            inFlightWatches: [
              {
                id: "started",
                provider: "thread-watch",
                kind: "watch",
                threadId: next,
                reason: "Send started",
              },
            ],
            watchRebindFailures: [{ id: "write-error", message: "Watch store unavailable" }],
          };
        }),
      inspectThread: vi.fn(async ({ threadId }): Promise<ThreadInspection> =>
        threadId === next
          ? { owner: "codex", locked: true, resolvedModelLabel: "fixture-model" }
          : { owner: "codex", locked: true, ...(returned ? { handoffReturn } : {}) },
      ),
      watchThreadTree: (receive) => {
        receive({
          revision: 1,
          parents: {},
          handoffs: { [next]: { sourceThreadId: origin, createdAtMs: 1 } },
          nodes: {
            [next]: {
              harnessId: harnessIdSchema.parse("codex"),
              title: "Continuation",
              status: "idle",
              archived: false,
            },
            [origin]: {
              harnessId: harnessIdSchema.parse("codex"),
              title: "Original",
              status: "idle",
              archived: false,
            },
          },
          truncated: false,
        });
        return () => {};
      },
    });
    const control = installRendererHandoffControl({
      getClient: () => client,
      getLocale: () => "zh-CN",
    });
    try {
      await flushFrame();
      const button = (text: string) =>
        [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
      expect(dom.shell.textContent).toContain(
        "这段工作已交接给「Continuation」（Codex · fixture-model）",
      );
      button("交回此对话").click();
      await flush();
      const watchOption = () =>
        [...document.querySelectorAll("dialog label")]
          .find((label) => label.textContent?.trim() === "同时把仍在运行的子任务通知转给此对话")
          ?.querySelector("input");
      expect(client.previewHandoffReturn).toHaveBeenLastCalledWith({
        sourceThreadId: next,
        targetThreadId: origin,
        rebindWatches: true,
      });
      expect(watchOption()?.disabled).toBe(true);
      expect(watchOption()?.checked).toBe(false);
      expect(document.querySelector<HTMLInputElement>("dialog input")?.disabled).toBe(true);
      button("取消").click();
      button("交回此对话").click();
      await flush();
      expect(watchOption()?.disabled).toBe(false);
      expect(watchOption()?.checked).toBe(true);
      expect(document.querySelector("dialog")?.textContent).toContain("1 棒");
      expect(document.querySelector("dialog pre")?.textContent).toBe(preview.handoffReturn.preview);
      document.querySelector<HTMLInputElement>("dialog input")!.click();
      watchOption()!.click();
      expect(button("确认交回").disabled).toBe(true);
      await flush();
      expect(client.previewHandoffReturn).toHaveBeenLastCalledWith({
        sourceThreadId: next,
        targetThreadId: origin,
      });
      button("确认交回").click();
      await flush();
      expect(document.querySelector("dialog [role=alert]")?.textContent).toContain("稍后重试");
      expect(dom.shell.textContent).toContain("这段工作已交接给");
      expect(client.returnHandoff).toHaveBeenLastCalledWith({
        sourceThreadId: next,
        targetThreadId: origin,
        lastTurnId: "latest",
        rebindGroupMembers: false,
      });
      watchOption()!.click();
      await flush();
      button("确认交回").click();
      await flushFrame();
      expect(client.returnHandoff).toHaveBeenLastCalledWith({
        sourceThreadId: next,
        targetThreadId: origin,
        lastTurnId: "latest",
        rebindGroupMembers: false,
        rebindWatches: true,
      });
      expect(document.querySelector("dialog")).toBeNull();
      expect(dom.shell.textContent).toContain("子任务通知已转移 0 项，投递中 1 项，失败 1 项。");
      const details = dom.shell.querySelector("details")!;
      const disclosure = details.querySelector("summary")!;
      expect(disclosure.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      disclosure.click();
      await vi.waitFor(() => expect(disclosure.getAttribute("aria-expanded")).toBe("true"));
      expect(details.open).toBe(true);
      disclosure.click();
      await vi.waitFor(() => expect(disclosure.getAttribute("aria-expanded")).toBe("false"));
      expect(details.open).toBe(false);
      expect(details.textContent).toContain("started");
      expect(details.textContent).toContain("通知已开始投递");
      expect(details.textContent).not.toContain("Send started");
      expect(details.textContent).toContain("write-error");
      expect(details.textContent).toContain("未能转移这项通知");
      expect(details.textContent).not.toContain("Watch store unavailable");
      expect(dom.shell.textContent).not.toContain("这段工作已交接给");
      expect(dom.shell.textContent).toContain("上下文交回");
      expect(dom.shell.querySelector("pre")?.textContent).toBe(preview.handoffReturn.preview);
      dom.setThreadId(next);
      control.refresh();
      await flushFrame();
      expect(dom.shell.textContent).toContain("已交回「Original」");
    } finally {
      control.dispose();
    }
  });

  it("renders top handoff divider, caches inspectThread per thread, expands preview, opens source thread, and unmounts on switch/dispose", async () => {
    const dom = createConversationDom("handed-off-1", { withTurns: true });
    const inspectThread = vi.fn(async ({ threadId }): Promise<ThreadInspection> =>
      threadId === "handed-off-1"
        ? {
            owner: "external",
            harnessId: "claude-code",
            transportModelId: "codexhost/claude-code-native",
            history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
            handoff: sampleHandoff,
            locked: true,
          }
        : { owner: "codex", locked: true },
    );
    const openThread = vi.fn(async () => undefined);
    const client = createMockClient({ inspectThread });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "local",
      getLocale: () => "zh-CN",
      openThread,
    });
    await flush();

    // Divider mounts right before the first turn in the transcript.
    const divider = dom.transcript.querySelector<HTMLElement>(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`);
    expect(divider).not.toBeNull();
    expect(divider?.nextElementSibling?.getAttribute("data-turn-key")).toBe("turn-1");
    expect(divider?.textContent).toContain("上下文交接");
    expect(divider?.textContent).toContain("Codex (gpt-5.4)");
    expect(divider?.textContent).toContain("Claude Code (claude-sonnet-4-6)");
    expect(inspectThread).toHaveBeenCalledTimes(1);

    // Repeated refreshes for the same thread reuse the cache without re-querying inspectThread.
    control.refresh();
    await flush();
    expect(inspectThread).toHaveBeenCalledTimes(1);

    // Detail panel starts collapsed, expands on click, shows turns summary + preview, and opens source thread.
    const toggle = divider?.querySelector<HTMLButtonElement>(
      "[data-codexhost-handoff-divider-toggle]",
    );
    const detail = divider?.querySelector<HTMLElement>("[data-codexhost-handoff-detail]");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(detail?.hidden).toBe(true);

    toggle?.click();
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(detail?.hidden).toBe(false);
    expect(detail?.textContent).toContain("已携带 3 / 5 轮上下文");
    expect(detail?.textContent).toContain("已省略 2 轮");
    expect(detail?.querySelector("pre")?.textContent).toBe(sampleHandoff.preview);

    const openSourceBtn = detail?.querySelector<HTMLButtonElement>(
      "[data-codexhost-handoff-open-source]",
    );
    openSourceBtn?.click();
    await flush();
    expect(openThread).toHaveBeenCalledExactlyOnceWith(sampleHandoff.sourceThreadId, {
      hostId: "local",
    });

    // Switching to another thread without handoff unmounts the divider cleanly.
    dom.setThreadId("plain-codex-thread");
    control.refresh();
    await flush();
    expect(document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`)).toBeNull();
    expect(inspectThread).toHaveBeenCalledTimes(2);

    // Switching back restores the divider from cache without another inspectThread call.
    dom.setThreadId("handed-off-1");
    control.refresh();
    await flush();
    expect(document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`)).not.toBeNull();
    expect(inspectThread).toHaveBeenCalledTimes(2);

    // Dispose cleans up both divider and trigger control.
    control.dispose();
    expect(document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`)).toBeNull();
    expect(document.querySelector(`[${HANDOFF_CONTROL_ATTRIBUTE}]`)).toBeNull();
  });

  it("mounts divider above composer on a newly handed-off thread with zero turns, then moves it above the first turn", async () => {
    const dom = createConversationDom("fresh-handoff-thread", { withTurns: false });
    const client = createMockClient({
      inspectThread: vi.fn(async (): Promise<ThreadInspection> => ({
        owner: "codex",
        locked: true,
        handoff: sampleHandoff,
      })),
    });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getLocale: () => "en",
    });
    await flush();

    const divider = document.querySelector<HTMLElement>(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`);
    expect(divider).not.toBeNull();
    expect(divider?.nextElementSibling).toBe(dom.composer);

    const firstTurn = dom.addTurn("turn-1");
    control.refresh();
    expect(divider?.nextElementSibling).toBe(firstTurn);

    control.dispose();
  });

  it("triggers handoff popover, loads Harness & Model options, calls handoffThread, and opens the new thread", async () => {
    const dom = createConversationDom("source-codex-thread", {
      withTurns: true,
      externalControls: true,
    });
    const openThread = vi.fn(async () => undefined);
    const handoffResult: ThreadHandoffResult = {
      threadId: hostThreadIdSchema.parse("derived-handoff-thread"),
      handoff: {
        ...sampleHandoff,
        sourceThreadId: hostThreadIdSchema.parse("source-codex-thread"),
        targetHarnessId: harnessIdSchema.parse("claude-code"),
        targetModel: "claude-sonnet-4-6",
      },
    };
    const handoffThread = vi.fn(async () => handoffResult);
    const client = createMockClient({ handoffThread });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "local",
      getLocale: () => "en",
      openThread,
    });
    await flush();

    const trigger = dom.composer.querySelector<HTMLButtonElement>(
      "[data-codexhost-handoff-trigger]",
    );
    expect(trigger).not.toBeNull();
    // Placed before existing owned controls in the Composer footer toolbar.
    expect(
      trigger?.parentElement?.nextElementSibling?.hasAttribute("data-codexhost-agent-control"),
    ).toBe(true);

    trigger?.click();
    await flush();

    const popover = document.querySelector<HTMLElement>(`[${HANDOFF_POPOVER_ATTRIBUTE}]`);
    expect(popover).not.toBeNull();

    const claudeOption = popover?.querySelector<HTMLButtonElement>(
      'button[data-harness-id="claude-code"]',
    );
    expect(claudeOption).not.toBeNull();
    claudeOption?.click();
    await flush();

    const modelSelect = popover?.querySelector<HTMLSelectElement>(
      "[data-codexhost-handoff-model-select]",
    );
    expect(modelSelect).not.toBeNull();
    if (modelSelect) {
      modelSelect.value = "claude-sonnet-4-6";
      modelSelect.dispatchEvent(new Event("change"));
    }

    const thinkingSelect = popover?.querySelector<HTMLSelectElement>(
      "[data-codexhost-handoff-thinking-select]",
    );
    expect(thinkingSelect).not.toBeNull();
    if (thinkingSelect) {
      thinkingSelect.value = "high";
      thinkingSelect.dispatchEvent(new Event("change"));
    }

    const confirmBtn = popover?.querySelector<HTMLButtonElement>(
      "[data-codexhost-handoff-confirm]",
    );
    confirmBtn?.click();
    await flush();

    expect(handoffThread).toHaveBeenCalledExactlyOnceWith({
      sourceThreadId: "source-codex-thread",
      targetHarnessId: "claude-code",
      targetModel: "claude-sonnet-4-6",
      targetThinkingOptionId: "high",
    });
    expect(openThread).toHaveBeenCalledExactlyOnceWith("derived-handoff-thread", {
      hostId: "local",
    });
    expect(document.querySelector(`[${HANDOFF_POPOVER_ATTRIBUTE}]`)).toBeNull();

    control.dispose();
  });

  it("displays an inline error alert inside the popover when handoffThread rejects", async () => {
    createConversationDom("source-err-thread", { withTurns: true });
    const openThread = vi.fn(async () => undefined);
    const reportError = vi.fn();
    const client = createMockClient({
      handoffThread: vi.fn(async () => {
        throw new Error("Target harness is offline");
      }),
    });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getLocale: () => "zh-CN",
      openThread,
      reportError,
    });
    await flush();

    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-trigger]")?.click();
    await flush();

    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-confirm]")?.click();
    await flush();

    const popover = document.querySelector<HTMLElement>(`[${HANDOFF_POPOVER_ATTRIBUTE}]`);
    expect(popover).not.toBeNull();
    const alert = popover?.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("上下文交接失败");
    expect(alert?.textContent).toContain("Target harness is offline");
    expect(openThread).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledOnce();

    control.dispose();
    expect(document.querySelector(`[${HANDOFF_POPOVER_ATTRIBUTE}]`)).toBeNull();
  });

  it("fails closed when an explicit hostId is missing from clientForHost instead of falling back to base", async () => {
    createConversationDom("remote-thread-1", { withTurns: true });
    const inspectThread = vi.fn(async (): Promise<ThreadInspection> => ({
      owner: "codex",
      locked: true,
    }));
    const handoffThread = vi.fn();
    const clientForHost = vi.fn(() => null);
    const client = createMockClient({
      inspectThread,
      handoffThread,
      clientForHost,
    });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "ssh-remote-offline",
      getLocale: () => "en",
    });
    await flush();

    // Must not fall back to base client for inspectThread when clientForHost returns null.
    expect(clientForHost).toHaveBeenCalledWith("ssh-remote-offline");
    expect(inspectThread).not.toHaveBeenCalled();

    // Opening the popover and confirming must also fail closed without invoking base.handoffThread.
    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-trigger]")?.click();
    await flush();
    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-confirm]")?.click();
    await flush();

    expect(handoffThread).not.toHaveBeenCalled();
    const alert = document.querySelector<HTMLElement>(
      `[${HANDOFF_POPOVER_ATTRIBUTE}] [role="alert"]`,
    );
    expect(alert).not.toBeNull();

    control.dispose();
  });

  it("keeps the popover open with an inline error when openThread fails and retries opening without duplicating handoff", async () => {
    createConversationDom("source-open-fail", { withTurns: true });
    let shouldFailOpen = true;
    const openThread = vi.fn(async () => {
      if (shouldFailOpen) throw new Error("Sidebar row not ready");
    });
    const handoffThread = vi.fn(async (): Promise<ThreadHandoffResult> => ({
      threadId: hostThreadIdSchema.parse("created-once-thread"),
      handoff: sampleHandoff,
    }));
    const client = createMockClient({ handoffThread });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getLocale: () => "en",
      openThread,
    });
    await flush();

    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-trigger]")?.click();
    await flush();
    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-confirm]")?.click();
    await flush();

    // Popover stays open with inline error so user can retry opening the already-created thread.
    const popover = document.querySelector<HTMLElement>(`[${HANDOFF_POPOVER_ATTRIBUTE}]`);
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('[role="alert"]')?.textContent).toContain(
      "Sidebar row not ready",
    );
    expect(handoffThread).toHaveBeenCalledTimes(1);
    expect(openThread).toHaveBeenCalledTimes(1);

    // Retrying confirm calls openThread again without creating a second handoff thread.
    shouldFailOpen = false;
    popover?.querySelector<HTMLButtonElement>("[data-codexhost-handoff-confirm]")?.click();
    await flush();

    expect(handoffThread).toHaveBeenCalledTimes(1);
    expect(openThread).toHaveBeenCalledTimes(2);
    expect(document.querySelector(`[${HANDOFF_POPOVER_ATTRIBUTE}]`)).toBeNull();

    control.dispose();
  });

  it("formats full, prefix-boundary, and omitted turn summaries accurately in zh-CN and en", () => {
    expect(
      formatRendererHandoffTurnsSummary("zh-CN", {
        includedCount: 5,
        totalTurns: 5,
        omittedTurns: 0,
        boundaryTurnNumber: 5,
      }),
    ).toBe("已携带全部 5 轮上下文");
    expect(
      formatRendererHandoffTurnsSummary("en", {
        includedCount: 5,
        totalTurns: 5,
        omittedTurns: 0,
        boundaryTurnNumber: 5,
      }),
    ).toBe("Carried all 5 turns");

    expect(
      formatRendererHandoffTurnsSummary("zh-CN", {
        includedCount: 3,
        totalTurns: 5,
        omittedTurns: 0,
        boundaryTurnNumber: 3,
      }),
    ).toBe("已携带前 3 / 5 轮上下文");
    expect(
      formatRendererHandoffTurnsSummary("en", {
        includedCount: 3,
        totalTurns: 5,
        omittedTurns: 0,
        boundaryTurnNumber: 3,
      }),
    ).toBe("Carried first 3 of 5 turns");

    expect(
      formatRendererHandoffTurnsSummary("zh-CN", {
        includedCount: 3,
        totalTurns: 5,
        omittedTurns: 2,
        boundaryTurnNumber: 4,
      }),
    ).toBe("已携带 3 / 5 轮上下文（已省略 2 轮，截至第 4 轮）");
    expect(
      formatRendererHandoffTurnsSummary("en", {
        includedCount: 3,
        totalTurns: 5,
        omittedTurns: 2,
        boundaryTurnNumber: 4,
      }),
    ).toBe("Carried 3 of 5 turns (2 omitted, up to turn 4)");
  });

  it.each([
    "draft",
    "orbit",
    "request",
    "running",
    "running-alongside-send",
    "disconnected",
    "unrouted-host",
    "unsupported",
  ])("rejects picker handoff for %s composers", (scenario) => {
    const dom = createConversationDom(scenario === "draft" ? null : "thread-picker");
    const client = createMockClient(
      scenario === "unrouted-host" ? { clientForHost: vi.fn(() => null) } : {},
    );
    if (scenario === "orbit")
      Object.defineProperty(dom.composer, "__reactFiber$test", {
        value: { memoizedProps: { isOrbit: true }, return: null },
      });
    if (scenario === "request") dom.portal.setAttribute("data-codex-composer-request", "true");
    if (scenario === "running") {
      const button = dom.composer.querySelector("button");
      if (!button) throw new Error("Expected composer button");
      button.type = "button";
      button.setAttribute("aria-label", "Stop");
    }
    if (scenario === "running-alongside-send") {
      const stopButton = document.createElement("button");
      stopButton.type = "button";
      stopButton.setAttribute("aria-label", "Stop generating");
      dom.composer.querySelector(".composer-toolbar")?.append(stopButton);
    }
    if (scenario === "disconnected") dom.shell.remove();
    const control = installRendererHandoffControl({
      getClient: () => (scenario === "unsupported" ? null : client),
      ...(scenario === "unrouted-host" ? { getHostId: () => null } : {}),
      mountTrigger: false,
    });
    try {
      const anchor = document.createElement("button");
      document.body.append(anchor);
      expect(control.canOpenForComposer(dom.composer)).toBe(false);
      expect(control.openForComposer(dom.composer, { anchor })).toBe(false);
      expect(document.querySelector(`[${HANDOFF_POPOVER_ATTRIBUTE}]`)).toBeNull();
    } finally {
      control.dispose();
    }
  });

  it("opens picker handoff with an idle composer showing voice chat instead of Send", async () => {
    const dom = createConversationDom("thread-picker-handoff", { externalControls: true });
    const voiceButton = dom.composer.querySelector("button");
    if (!voiceButton) throw new Error("Expected composer button");
    voiceButton.type = "button";
    voiceButton.setAttribute("aria-label", "开启语音聊天");
    const client = createMockClient({
      currentHostId: () => "remote-ssh-discovered:fixture",
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [claudePlugin, antigravityPlugin],
      })),
    });
    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "remote-ssh-discovered:fixture",
      getLocale: () => "zh-CN",
      mountTrigger: false,
    });
    try {
      expect(document.querySelector(`[${HANDOFF_CONTROL_ATTRIBUTE}]`)).toBeNull();
      const anchor = document.createElement("button");
      document.body.append(anchor);
      expect(control.canOpenForComposer(dom.composer)).toBe(true);
      const opened = control.openForComposer(dom.composer, {
        targetHarnessId: "antigravity",
        anchor,
      });
      expect(opened).toBe(true);
      await vi.waitFor(() => {
        const selected = document.querySelector(
          `[${HANDOFF_POPOVER_ATTRIBUTE}] [role="radio"][aria-checked="true"]`,
        );
        expect(selected?.getAttribute("data-harness-id")).toBe("antigravity");
      });
    } finally {
      control.dispose();
    }
  });

  it("ignores transcript streaming and sidebar mutations that do not add or remove a composer", async () => {
    const dom = createConversationDom("thread-stream-filter");
    dom.transcript.className = "thread-scroll-container";
    const sidebar = document.createElement("div");
    sidebar.setAttribute("data-app-action-sidebar-scroll", "");
    document.body.append(sidebar);

    const client = createMockClient();
    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "local",
      mountTrigger: false,
    });
    const computedSpy = vi.spyOn(window, "getComputedStyle");
    try {
      await flushFrame();
      computedSpy.mockClear();

      // Simulate streaming tokens inside transcript and scrolling rows inside sidebar.
      const chunk = document.createElement("span");
      chunk.textContent = "streaming delta";
      dom.transcript.append(chunk);
      const sidebarRow = document.createElement("div");
      sidebarRow.setAttribute("data-app-action-sidebar-thread-row", "");
      sidebar.append(sidebarRow);

      await flushFrame();
      expect(computedSpy).not.toHaveBeenCalled();
    } finally {
      computedSpy.mockRestore();
      control.dispose();
      sidebar.remove();
    }
  });

  it("relocates an empty-thread handoff divider when the first turn arrives in .thread-scroll-container and re-attaches after external removal", async () => {
    const dom = createConversationDom("handed-off-empty", { withTurns: false });
    dom.transcript.className = "thread-scroll-container";
    const client = createMockClient({
      inspectThread: vi.fn(async (): Promise<ThreadInspection> => ({
        owner: "external",
        harnessId: "claude-code",
        transportModelId: "codexhost/claude-code-native",
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
        handoff: sampleHandoff,
        locked: true,
      })),
    });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId: () => "local",
      mountTrigger: false,
    });
    const computedSpy = vi.spyOn(window, "getComputedStyle");
    try {
      await vi.waitFor(() => {
        const divider = document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`);
        expect(divider?.nextElementSibling).toBe(dom.composer);
      });

      // Appending the first turn inside .thread-scroll-container relocates the divider automatically.
      const firstTurn = dom.addTurn("turn-1");
      await vi.waitFor(() => {
        const divider = document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`);
        expect(divider?.nextElementSibling).toBe(firstTurn);
      });

      // Once placed before the first turn, ordinary streaming tokens inside .thread-scroll-container are ignored.
      await flushFrame();
      computedSpy.mockClear();
      const delta = document.createElement("span");
      delta.textContent = "stream token";
      firstTurn.append(delta);
      await flushFrame();
      expect(computedSpy).not.toHaveBeenCalled();

      // External removal of the divider by React/Desktop triggers automatic re-attachment.
      document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`)?.remove();
      await vi.waitFor(() => {
        const divider = document.querySelector(`[${HANDOFF_DIVIDER_ATTRIBUTE}]`);
        expect(divider?.isConnected).toBe(true);
        expect(divider?.nextElementSibling).toBe(firstTurn);
      });
    } finally {
      computedSpy.mockRestore();
      control.dispose();
    }
  });

  it("avoids getComputedStyle in canOpenForComposer when idle while preserving hidden/Stop/openForComposer semantics", () => {
    const draft = createConversationDom(null);
    const hiddenAttr = createConversationDom("thread-hidden-attr");
    hiddenAttr.shell.hidden = true;
    const inertAttr = createConversationDom("thread-inert-attr");
    inertAttr.shell.setAttribute("inert", "");
    const ariaHidden = createConversationDom("thread-aria-hidden");
    ariaHidden.shell.setAttribute("aria-hidden", "true");
    const cssHidden = createConversationDom("thread-css-hidden");
    cssHidden.composer.style.display = "none";
    const idle = createConversationDom("thread-idle");

    const getHostId = vi.fn(() => "local");
    const client = createMockClient();
    const control = installRendererHandoffControl({
      getClient: () => client,
      getHostId,
      mountTrigger: false,
    });
    const computedSpy = vi.spyOn(window, "getComputedStyle");
    try {
      computedSpy.mockClear();
      getHostId.mockClear();

      expect(control.canOpenForComposer(draft.composer)).toBe(false);
      expect(control.canOpenForComposer(hiddenAttr.composer)).toBe(false);
      expect(control.canOpenForComposer(inertAttr.composer)).toBe(false);
      expect(control.canOpenForComposer(ariaHidden.composer)).toBe(false);
      expect(control.canOpenForComposer(cssHidden.composer)).toBe(true);
      expect(control.canOpenForComposer(idle.composer)).toBe(true);
      expect(computedSpy).not.toHaveBeenCalled();

      // Explicit pre-resolved hostId skips redundant getHostId discovery.
      getHostId.mockClear();
      expect(control.canOpenForComposer(idle.composer, "local")).toBe(true);
      expect(getHostId).not.toHaveBeenCalled();

      // openForComposer still fails closed on a CSS-hidden composer.
      const anchor = document.createElement("button");
      document.body.append(anchor);
      expect(control.openForComposer(cssHidden.composer, { anchor })).toBe(false);
      expect(document.querySelector(`[${HANDOFF_POPOVER_ATTRIBUTE}]`)).toBeNull();

      // A hidden Stop button does not disable handoff; a visible Stop button does.
      const stopButton = document.createElement("button");
      stopButton.type = "button";
      stopButton.setAttribute("aria-label", "Stop generating");
      stopButton.style.display = "none";
      idle.composer.querySelector(".composer-toolbar")?.append(stopButton);
      expect(control.canOpenForComposer(idle.composer, "local")).toBe(true);

      stopButton.style.display = "";
      expect(control.canOpenForComposer(idle.composer, "local")).toBe(false);
    } finally {
      computedSpy.mockRestore();
      control.dispose();
    }
  });

  it("does not expose other models' thinking options when handoff target model omits supportedThinkingOptionIds", async () => {
    createConversationDom("source-no-thinking", { withTurns: true });
    const highThinking = harnessThinkingOptionIdSchema.parse("high");
    const fixedModel = harnessModelRefSchema.parse({ id: "orchestrator-neon" });
    const tunableModel = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const client = createMockClient({
      inspectHarness: vi.fn(async () => ({
        status: "ready" as const,
        catalog: {
          models: [
            { ref: fixedModel, label: "Orchestrator (Neon)" },
            {
              ref: tunableModel,
              label: "Gemini 3.1 Pro",
              supportedThinkingOptionIds: [highThinking],
            },
          ],
          defaultModel: fixedModel,
          thinkingOptions: [{ id: highThinking, label: "High" }],
          defaultThinkingOptionId: highThinking,
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      })),
    });

    const control = installRendererHandoffControl({
      getClient: () => client,
      getLocale: () => "en-US",
      openThread: vi.fn(async () => undefined),
    });
    await flush();

    document.querySelector<HTMLButtonElement>("[data-codexhost-handoff-trigger]")?.click();
    await flush();

    const popover = document.querySelector<HTMLElement>(`[${HANDOFF_POPOVER_ATTRIBUTE}]`);
    popover?.querySelector<HTMLButtonElement>('button[data-harness-id="claude-code"]')?.click();
    await flush();

    // Default model (orchestrator-neon) has no thinking options.
    expect(popover?.querySelector("[data-codexhost-handoff-thinking-select]")).toBeNull();

    // Switching to tunable model shows its thinking options; switching back hides them.
    const modelSelect = popover?.querySelector<HTMLSelectElement>(
      "[data-codexhost-handoff-model-select]",
    );
    expect(modelSelect).not.toBeNull();
    if (modelSelect) {
      modelSelect.value = "gemini-3.1-pro";
      modelSelect.dispatchEvent(new Event("change"));
      expect(popover?.querySelector("[data-codexhost-handoff-thinking-select]")).not.toBeNull();

      modelSelect.value = "orchestrator-neon";
      modelSelect.dispatchEvent(new Event("change"));
      expect(popover?.querySelector("[data-codexhost-handoff-thinking-select]")).toBeNull();
    }

    control.dispose();
  });
});
