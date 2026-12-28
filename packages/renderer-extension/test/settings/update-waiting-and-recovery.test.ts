// @vitest-environment jsdom
import type {
  UpdateCheckResult,
  UpdateRestartWhenIdleState,
  UpdateRunningTask,
  UpdateStatus,
  UpdateStatusResult,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  parseUpdateRecoverySnapshot,
  type UpdateRecoverySnapshot,
} from "../../src/renderer-update-client.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  createDefaultRendererSettingsPages,
  type RendererUpdateClient,
} from "../../src/settings/pages.js";
import { UPDATE_RECOVERY_POLL_INTERVAL_MS } from "../../src/settings/update-recovery-banner.js";
import { RENDERER_UPDATE_REQUEST_TIMEOUT_MS } from "../../src/settings/update-request.js";
import {
  UPDATE_WAITING_CHANGED_EVENT,
  UPDATE_WAITING_POLL_INTERVAL_MS,
  createUpdateWaitingPoll,
} from "../../src/settings/update-waiting-panel.js";

const messages = rendererSettingsMessages("zh-CN");
const cleanups: (() => void)[] = [];

function patchJsdomDialog(): void {
  if (typeof HTMLDialogElement === "undefined") return;
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}

const makeStatus = (phase: UpdateStatus["phase"]): UpdateStatus => ({
  version: "0.66.0",
  installation: "macos-dmg",
  phase,
  updatedAt: 1_700_000_000,
  error: null,
});

const runningTasks: UpdateRunningTask[] = [
  {
    threadId: "t-1",
    title: "修复侧栏渲染性能",
    harnessId: "codex",
    startedAtMs: Date.now() - 90_000,
    waitable: true,
    kind: "turn",
  },
  {
    threadId: "t-2",
    title: "补齐发布说明文案",
    harnessId: "antigravity",
    startedAtMs: Date.now() - 30_000,
    waitable: true,
    kind: "subagent",
    parentThreadId: "t-1",
  },
];

const baseCheck = (overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult => ({
  currentVersion: "0.65.1",
  installation: "macos-dmg",
  latestVersion: "0.66.0",
  updateAvailable: true,
  installationAvailable: true,
  stagedVersion: "0.66.0",
  backgroundPhase: "ready",
  releaseNotes: null,
  releaseNotesUrl: null,
  status: null,
  error: null,
  runningTaskCount: 2,
  runningTasks,
  restartWhenIdle: null,
  ...overrides,
});

async function mountUpdates(client: RendererUpdateClient) {
  const page = createDefaultRendererSettingsPages(messages, () => client).find(
    ({ id }) => id === "updates",
  );
  if (!page) throw new Error("Updates page missing");
  const content = document.createElement("main");
  document.body.append(content);
  const scope = new RendererSettingsPageScope();
  const cleanup = page.mount({
    content,
    signal: scope.signal,
    runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
  });
  const dispose = () => {
    scope.dispose();
    cleanup?.();
  };
  cleanups.push(dispose);
  await vi.advanceTimersByTimeAsync(0);
  const panel = content.querySelector<HTMLElement>(".settings-update-panel");
  if (!panel) throw new Error("Updates panel missing");
  return { content, panel, dispose };
}

beforeEach(() => {
  vi.useFakeTimers();
  patchJsdomDialog();
});

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Updates page safe restart waiting state & recovery banner", () => {
  it("opens confirmation dialog, enters waiting-for-idle state, polls every 3s, and supports cancel & restart-now", async () => {
    const waitingInitial: UpdateRestartWhenIdleState = {
      waitingCount: 2,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const waitingUpdated: UpdateRestartWhenIdleState = {
      waitingCount: 1,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };

    const waitingEvents: unknown[] = [];
    const onWaitingEvent = (event: Event) => {
      waitingEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener(UPDATE_WAITING_CHANGED_EVENT, onWaitingEvent);

    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => baseCheck()),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn<() => Promise<UpdateStatusResult>>().mockResolvedValue({
        status: null,
        runningTaskCount: 1,
        runningTasks: [runningTasks[0]!],
        restartWhenIdle: waitingUpdated,
      }),
      restartWhenIdle: vi.fn(async () => ({ restartWhenIdle: waitingInitial })),
      cancelRestartWhenIdle: vi.fn(async () => ({ cancelled: true, restartWhenIdle: null })),
    };

    const view = await mountUpdates(client);
    const triggerButton = view.panel.querySelector<HTMLButtonElement>("button");
    expect(triggerButton?.textContent).toContain("重启以更新");
    triggerButton!.click();
    await vi.advanceTimersByTimeAsync(0);

    const dialog = view.content.querySelector<HTMLDialogElement>(
      "dialog.settings-update-confirm-dialog",
    );
    expect(dialog).not.toBeNull();
    const waitBtn = dialog!.querySelector<HTMLButtonElement>('[data-confirm-action="when-idle"]');
    waitBtn!.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.restartWhenIdle).toHaveBeenCalledWith({ autoResume: true });
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    expect(view.panel.textContent).toContain("等待 2 个会话完成后自动重启");
    expect(waitingEvents.at(-1)).toMatchObject({
      restartWhenIdle: waitingInitial,
      version: "0.66.0",
    });

    // After 3s poll updates waiting count to 1.
    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(client.readUpdateStatus).toHaveBeenCalledTimes(1);
    expect(view.panel.textContent).toContain("等待 1 个会话完成后自动重启");

    // Clicking Cancel waiting calls cancelRestartWhenIdle and returns to ready state.
    const cancelBtn = view.panel.querySelector<HTMLButtonElement>('[data-waiting-action="cancel"]');
    cancelBtn!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.cancelRestartWhenIdle).toHaveBeenCalledOnce();
    expect(view.panel.dataset.updateState).toBe("ready");
    expect(waitingEvents.at(-1)).toMatchObject({ restartWhenIdle: null });

    window.removeEventListener(UPDATE_WAITING_CHANGED_EVENT, onWaitingEvent);
  });

  it("allows clicking Restart now while waiting and passes autoResume to startUpdate", async () => {
    const waitingState: UpdateRestartWhenIdleState = {
      waitingCount: 2,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => baseCheck({ restartWhenIdle: waitingState })),
      startUpdate: vi.fn(async () => ({ status: makeStatus("restarting") })),
      readUpdateStatus: vi.fn(async () => ({ status: makeStatus("restarting") })),
      restartWhenIdle: vi.fn(async () => ({ restartWhenIdle: waitingState })),
      cancelRestartWhenIdle: vi.fn(async () => ({ cancelled: true, restartWhenIdle: null })),
    };

    const view = await mountUpdates(client);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    const restartNowBtn = view.panel.querySelector<HTMLButtonElement>(
      '[data-waiting-action="restart-now"]',
    );
    restartNowBtn!.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.startUpdate).toHaveBeenCalledWith({ autoResume: true });
    expect(view.panel.dataset.updateState).toBe("restarting");
  });

  it("shows and dismisses the post-restart recovery banner and tolerates missing backend", async () => {
    const snapshot: UpdateRecoverySnapshot = {
      fromVersion: "0.65.1",
      toVersion: "0.66.0",
      createdAtMs: Date.now() - 10_000,
      autoResume: true,
      dismissed: false,
      threads: [
        {
          threadId: "thread-a",
          harnessId: "codex",
          title: "自动续跑验证会话",
          turnId: "turn-1",
          parentThreadId: null,
          wasWaitingForInteraction: false,
          status: "resuming",
        },
      ],
    };
    const dismissUpdateRecovery = vi.fn(async () => ({ dismissed: true }));
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () =>
        baseCheck({ updateAvailable: false, runningTaskCount: 0, runningTasks: [] }),
      ),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      readUpdateRecovery: vi.fn(async () => snapshot),
      dismissUpdateRecovery,
    };

    const view = await mountUpdates(client);
    const banner = view.content.querySelector<HTMLElement>(".settings-update-recovery");
    expect(banner?.hidden).toBe(false);
    expect(banner?.textContent).toContain("已更新至 v0.66.0，正在后台自动续跑 1 个会话");

    // Expand thread details.
    banner!.querySelector<HTMLButtonElement>(".settings-update-recovery__toggle")!.click();
    expect(banner!.textContent).toContain("自动续跑验证会话");
    expect(banner!.textContent).toContain("续跑中");

    // Dismiss banner.
    banner!.querySelector<HTMLButtonElement>(".settings-update-recovery__dismiss")!.click();
    expect(banner!.hidden).toBe(true);
    expect(dismissUpdateRecovery).toHaveBeenCalledOnce();
  });

  it("silently hides the recovery banner when readUpdateRecovery fails", async () => {
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () =>
        baseCheck({ updateAvailable: false, runningTaskCount: 0, runningTasks: [] }),
      ),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      readUpdateRecovery: vi.fn(async () => {
        throw new Error("Method not found");
      }),
    };

    const view = await mountUpdates(client);
    const banner = view.content.querySelector<HTMLElement>(".settings-update-recovery");
    expect(banner?.hidden).toBe(true);
  });

  it("unwraps { recovery } from backend recovery RPC responses", () => {
    const record: UpdateRecoverySnapshot = {
      fromVersion: "0.65.1",
      toVersion: "0.66.0",
      createdAtMs: 1_700_000_000,
      autoResume: true,
      dismissed: false,
      threads: [],
    };
    expect(parseUpdateRecoverySnapshot({ recovery: record })).toEqual(record);
    expect(parseUpdateRecoverySnapshot({ recovery: null })).toBeNull();
    expect(parseUpdateRecoverySnapshot(record)).toBeNull();
  });

  it("restores the recovery banner when dismissUpdateRecovery returns dismissed: false", async () => {
    const snapshot: UpdateRecoverySnapshot = {
      fromVersion: "0.65.1",
      toVersion: "0.66.0",
      createdAtMs: Date.now() - 10_000,
      autoResume: false,
      dismissed: false,
      threads: [
        {
          threadId: "thread-b",
          harnessId: "codex",
          title: "需手动继续",
          turnId: "turn-2",
          parentThreadId: null,
          wasWaitingForInteraction: true,
          status: "manual",
        },
      ],
    };
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () =>
        baseCheck({ updateAvailable: false, runningTaskCount: 0, runningTasks: [] }),
      ),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      readUpdateRecovery: vi.fn(async () => snapshot),
      dismissUpdateRecovery: vi.fn(async () => ({ dismissed: false })),
    };

    const view = await mountUpdates(client);
    const banner = view.content.querySelector<HTMLElement>(".settings-update-recovery")!;
    expect(banner.hidden).toBe(false);
    banner.querySelector<HTMLButtonElement>(".settings-update-recovery__dismiss")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(banner.hidden).toBe(false);
  });

  it("transitions to status polling when cancelRestartWhenIdle returns cancelled: false", async () => {
    const waitingState: UpdateRestartWhenIdleState = {
      waitingCount: 1,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => baseCheck({ restartWhenIdle: waitingState })),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: makeStatus("downloading") })),
      cancelRestartWhenIdle: vi.fn(async () => ({ cancelled: false, restartWhenIdle: null })),
    };

    const view = await mountUpdates(client);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    view.panel.querySelector<HTMLButtonElement>('[data-waiting-action="cancel"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.readUpdateStatus).toHaveBeenCalledTimes(1);
    expect(view.panel.dataset.updateState).toBe("downloading");
  });

  it("keeps waiting card, cancel button, and polling when cancelRestartWhenIdle fails", async () => {
    const waitingState: UpdateRestartWhenIdleState = {
      waitingCount: 2,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const readUpdateStatus = vi.fn(async () => ({
      status: null,
      runningTaskCount: 2,
      runningTasks,
      restartWhenIdle: waitingState,
    }));
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => baseCheck({ restartWhenIdle: waitingState })),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus,
      cancelRestartWhenIdle: vi.fn(async () => {
        throw new Error("network down");
      }),
    };

    const view = await mountUpdates(client);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    view.panel.querySelector<HTMLButtonElement>('[data-waiting-action="cancel"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    const cancelBtn = view.panel.querySelector<HTMLButtonElement>('[data-waiting-action="cancel"]');
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.disabled).toBe(false);
    expect(view.panel.querySelector(".settings-update-error")).not.toBeNull();

    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readUpdateStatus).toHaveBeenCalled();
  });

  it("reschedules the active waiting poll when a re-entrant start fires while a request is in flight", async () => {
    const scope = new RendererSettingsPageScope();
    const content = document.createElement("div");
    document.body.append(content);
    const delivered: UpdateStatusResult[] = [];
    const poll = createUpdateWaitingPoll(
      {
        content,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      { onStatusResult: (result) => delivered.push(result) },
    );

    const requestA = Promise.withResolvers<UpdateStatusResult>();
    const readA = vi.fn(() => requestA.promise);
    const readB = vi.fn(async (): Promise<UpdateStatusResult> => ({
      status: null,
      runningTaskCount: 1,
      restartWhenIdle: {
        waitingCount: 1,
        autoResume: true,
        requestedAt: "2026-12-28T09:00:00.000Z",
      },
    }));

    poll.start(readA);
    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readA).toHaveBeenCalledTimes(1);

    // Re-entrant start(B) while A is still in flight.
    poll.start(readB);
    // B's timer fires while A is still in flight.
    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readB).toHaveBeenCalledTimes(0);

    // A resolves late -> discarded, and B must be rescheduled.
    requestA.resolve({ status: null, runningTaskCount: 9 });
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readB).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.runningTaskCount).toBe(1);

    poll.dispose();
    scope.dispose();
  });

  it("reconciles host status and keeps waiting panel when restartWhenIdle times out after registering", async () => {
    const waitingState: UpdateRestartWhenIdleState = {
      waitingCount: 2,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const readUpdateStatus = vi.fn<() => Promise<UpdateStatusResult>>().mockResolvedValue({
      status: null,
      runningTaskCount: 2,
      runningTasks,
      restartWhenIdle: waitingState,
    });
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => baseCheck()),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus,
      restartWhenIdle: vi.fn(() => new Promise<never>(() => {})),
      cancelRestartWhenIdle: vi.fn(async () => ({ cancelled: true, restartWhenIdle: null })),
    };

    const view = await mountUpdates(client);
    view.panel.querySelector<HTMLButtonElement>("button")!.click();
    await vi.advanceTimersByTimeAsync(0);
    const dialog = view.content.querySelector<HTMLDialogElement>(
      "dialog.settings-update-confirm-dialog",
    )!;
    dialog.querySelector<HTMLButtonElement>('[data-confirm-action="when-idle"]')!.click();

    await vi.advanceTimersByTimeAsync(RENDERER_UPDATE_REQUEST_TIMEOUT_MS);
    expect(readUpdateStatus).toHaveBeenCalledTimes(1);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    expect(view.panel.querySelector('[data-waiting-action="cancel"]')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readUpdateStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps waiting panel without force-reloading when stale failed status coexists with restartWhenIdle", async () => {
    const waitingState: UpdateRestartWhenIdleState = {
      waitingCount: 2,
      autoResume: true,
      requestedAt: "2026-12-28T09:00:00.000Z",
    };
    const failedStatus = makeStatus("failed");
    const checkUpdate = vi.fn(async () =>
      baseCheck({ status: failedStatus, restartWhenIdle: waitingState }),
    );
    const readUpdateStatus = vi.fn<() => Promise<UpdateStatusResult>>().mockResolvedValue({
      status: failedStatus,
      runningTaskCount: 1,
      runningTasks: [runningTasks[0]!],
      restartWhenIdle: { ...waitingState, waitingCount: 1 },
    });
    const client: RendererUpdateClient = {
      checkUpdate,
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus,
      cancelRestartWhenIdle: vi.fn(async () => ({ cancelled: true, restartWhenIdle: null })),
    };

    const view = await mountUpdates(client);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    const initialChecks = checkUpdate.mock.calls.length;

    await vi.advanceTimersByTimeAsync(UPDATE_WAITING_POLL_INTERVAL_MS);
    expect(readUpdateStatus).toHaveBeenCalledTimes(1);
    expect(checkUpdate).toHaveBeenCalledTimes(initialChecks);
    expect(view.panel.dataset.updateState).toBe("waiting-for-idle");
    expect(view.panel.textContent).toContain("等待 1 个会话完成后自动重启");
  });

  it("polls recovery banner while tasks are pending/resuming and stops once converged or disposed", async () => {
    const resumingSnapshot: UpdateRecoverySnapshot = {
      fromVersion: "0.65.1",
      toVersion: "0.66.0",
      createdAtMs: Date.now() - 5_000,
      autoResume: true,
      dismissed: false,
      threads: [
        {
          threadId: "thread-c",
          harnessId: "codex",
          title: "收敛测试",
          turnId: "turn-3",
          parentThreadId: null,
          wasWaitingForInteraction: false,
          status: "resuming",
        },
      ],
    };
    const resumedSnapshot: UpdateRecoverySnapshot = {
      ...resumingSnapshot,
      threads: [{ ...resumingSnapshot.threads[0]!, status: "resumed" }],
    };
    const readUpdateRecovery = vi
      .fn<() => Promise<UpdateRecoverySnapshot | null>>()
      .mockResolvedValueOnce(resumingSnapshot)
      .mockResolvedValueOnce(resumedSnapshot);
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () =>
        baseCheck({ updateAvailable: false, runningTaskCount: 0, runningTasks: [] }),
      ),
      startUpdate: vi.fn(async () => ({ status: makeStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      readUpdateRecovery,
    };

    const view = await mountUpdates(client);
    const banner = view.content.querySelector<HTMLElement>(".settings-update-recovery")!;
    expect(banner.dataset.tone).toBe("resuming");
    expect(readUpdateRecovery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UPDATE_RECOVERY_POLL_INTERVAL_MS);
    expect(readUpdateRecovery).toHaveBeenCalledTimes(2);
    expect(banner.dataset.tone).toBe("resumed");

    await vi.advanceTimersByTimeAsync(UPDATE_RECOVERY_POLL_INTERVAL_MS * 2);
    expect(readUpdateRecovery).toHaveBeenCalledTimes(2);
  });
});
