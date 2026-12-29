// @vitest-environment jsdom
import type { UpdateRunningTask } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  confirmUpdateWithRunningTasks,
  formatUpdateTaskElapsed,
  type UpdateConfirmTaskSnapshot,
} from "../../src/settings/update-confirmation.js";

const zhMessages = rendererSettingsMessages("zh-CN");
const enMessages = rendererSettingsMessages("en");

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

const sampleTasks = (nowMs: number): UpdateRunningTask[] => [
  {
    threadId: "thread-1",
    title: "重构更新重启安全弹窗",
    harnessId: "codex",
    startedAtMs: nowMs - 135_000, // 02:15
    waitable: true,
    kind: "turn",
  },
  {
    threadId: "thread-2",
    title: "排查 CI 端到端回归",
    harnessId: "antigravity",
    startedAtMs: nowMs - 45_000, // 00:45
    waitable: true,
    kind: "subagent",
    parentThreadId: "thread-1",
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  patchJsdomDialog();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("confirmUpdateWithRunningTasks", () => {
  it("formats elapsed durations as MM:SS and H:MM:SS", () => {
    expect(formatUpdateTaskElapsed(-500)).toBe("00:00");
    expect(formatUpdateTaskElapsed(135_000)).toBe("02:15");
    expect(formatUpdateTaskElapsed(3_862_000)).toBe("1:04:22");
  });

  it("renders running sessions, ticks elapsed timers, defaults to restart-when-idle with autoResume=true, and returns when-idle", async () => {
    let fakeNow = 1_700_000_200_000;
    const controller = new AbortController();
    const container = document.createElement("div");
    document.body.append(container);

    const promise = confirmUpdateWithRunningTasks(container, zhMessages, controller.signal, {
      runningTaskCount: 2,
      runningTasks: sampleTasks(fakeNow),
      targetVersion: "0.66.0",
      supportsRestartWhenIdle: true,
      now: () => fakeNow,
    });

    const dialog = container.querySelector<HTMLDialogElement>(
      "dialog.settings-update-confirm-dialog",
    );
    expect(dialog).not.toBeNull();
    const items = dialog!.querySelectorAll(".settings-update-confirm__item");
    expect(items).toHaveLength(2);
    expect(dialog!.textContent).toContain("重构更新重启安全弹窗");
    expect(dialog!.textContent).toContain("Codex");
    expect(dialog!.textContent).toContain("Antigravity");
    expect(dialog!.textContent).toContain("子会话");
    expect(dialog!.textContent).toContain("后台终端与常驻命令不会等待");

    const elapsedCells = dialog!.querySelectorAll(".settings-update-confirm__elapsed");
    expect(elapsedCells[0]?.textContent).toBe("02:15");
    expect(elapsedCells[1]?.textContent).toBe("00:45");

    // Elapsed timers update every second.
    fakeNow += 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(elapsedCells[0]?.textContent).toBe("02:17");
    expect(elapsedCells[1]?.textContent).toBe("00:47");

    // Default checkbox is checked and primary button is Restart when done.
    const checkbox = dialog!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.checked).toBe(true);
    const waitIdleBtn = dialog!.querySelector<HTMLButtonElement>(
      '[data-confirm-action="when-idle"]',
    );
    expect(waitIdleBtn?.className).toBe("settings-command-button");
    expect(waitIdleBtn?.hasAttribute("autofocus")).toBe(true);

    waitIdleBtn!.click();
    await expect(promise).resolves.toEqual({ action: "when-idle", autoResume: true });
    expect(container.querySelector("dialog")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polls tasks every 2s and switches to all-finished copy when running tasks complete", async () => {
    const fakeNow = 1_700_000_200_000;
    const pollTasks = vi
      .fn<() => Promise<UpdateConfirmTaskSnapshot | null>>()
      .mockResolvedValueOnce({
        runningTaskCount: 1,
        runningTasks: [sampleTasks(fakeNow)[0]!],
      })
      .mockResolvedValueOnce({
        runningTaskCount: 0,
        runningTasks: [],
      });

    const controller = new AbortController();
    const container = document.createElement("div");
    document.body.append(container);

    const promise = confirmUpdateWithRunningTasks(container, zhMessages, controller.signal, {
      runningTaskCount: 2,
      runningTasks: sampleTasks(fakeNow),
      supportsRestartWhenIdle: true,
      pollTasks,
      now: () => fakeNow,
    });

    const dialog = container.querySelector<HTMLDialogElement>("dialog")!;
    expect(dialog.querySelectorAll(".settings-update-confirm__item")).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(pollTasks).toHaveBeenCalledTimes(1);
    expect(dialog.querySelectorAll(".settings-update-confirm__item")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(pollTasks).toHaveBeenCalledTimes(2);
    expect(dialog.dataset.allFinished).toBe("true");
    expect(dialog.textContent).toContain("所有运行中会话已完成");
    const waitIdleBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-confirm-action="when-idle"]',
    );
    expect(waitIdleBtn?.hidden).toBe(true);

    const restartNowBtn = dialog.querySelector<HTMLButtonElement>('[data-confirm-action="now"]');
    restartNowBtn!.click();
    await expect(promise).resolves.toEqual({ action: "now", autoResume: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns autoResume: false when unchecked and closes cleanly on Escape", async () => {
    const controller = new AbortController();
    const container = document.createElement("div");
    document.body.append(container);

    const nowPromise = confirmUpdateWithRunningTasks(container, enMessages, controller.signal, {
      runningTaskCount: 1,
      runningTasks: [sampleTasks(1_700_000_200_000)[0]!],
      supportsRestartWhenIdle: false,
      now: () => 1_700_000_200_000,
    });
    const dialog1 = container.querySelector<HTMLDialogElement>("dialog")!;
    expect(
      dialog1.querySelector<HTMLButtonElement>('[data-confirm-action="when-idle"]')?.hidden,
    ).toBe(true);
    const checkbox = dialog1.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = false;
    dialog1.querySelector<HTMLButtonElement>('[data-confirm-action="now"]')!.click();
    await expect(nowPromise).resolves.toEqual({ action: "now", autoResume: false });

    const cancelPromise = confirmUpdateWithRunningTasks(
      container,
      enMessages,
      controller.signal,
      2,
    );
    const dialog2 = container.querySelector<HTMLDialogElement>("dialog")!;
    expect(dialog2.textContent).toContain("2 active session(s) running");
    dialog2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await expect(cancelPromise).resolves.toEqual({ action: "cancel", autoResume: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
