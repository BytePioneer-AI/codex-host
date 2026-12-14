// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodexAccountListResult,
  HarnessAccountInspectResult,
} from "@codexhost/shared-contracts";

import {
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
} from "../../src/settings/accounts-cache.js";
import { createAccountsSettingsPage } from "../../src/settings/accounts-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

function installDialogPolyfill(doc: Document): void {
  const proto = doc.defaultView?.HTMLDialogElement?.prototype as
    (HTMLDialogElement & { __codexhostPatched?: boolean }) | undefined;
  if (!proto || proto.__codexhostPatched) return;
  proto.__codexhostPatched = true;
  if (typeof proto.showModal !== "function") {
    proto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
  }
  if (typeof proto.close !== "function") {
    proto.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}

describe("Accounts reset-credit dialog pointer interaction", () => {
  afterEach(() => {
    document.body.replaceChildren();
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    vi.restoreAllMocks();
  });

  it("keeps the Use Reset Card button connected when an async render lands mid-click and opens the confirmation dialog", async () => {
    installDialogPolyfill(document);
    const pendingHarnessInspect = deferred<HarnessAccountInspectResult>();
    const consumeCodexResetCredit = vi.fn(async () => ({
      outcome: "reset" as const,
      accountId: "acc-team-1",
      usage: null,
    }));
    const client = {
      listCodexAccounts: vi.fn(async (): Promise<CodexAccountListResult> => ({
        version: 2,
        accounts: [
          {
            accountId: "acc-team-1",
            label: "Team User",
            email: "user@example.com",
            planType: "team",
          },
        ],
        currentAccountId: "acc-team-1",
        phase: "ready",
        revision: 1,
        instanceId: "host-1",
      })),
      inspectCodexAccountUsage: vi.fn(async () => ({
        accountId: "acc-team-1",
        usage: null,
        accountCredits: {
          usedPercent: 100,
          periodType: "five_hour" as const,
          resetsAt: "2026-12-14T15:00:00.000Z",
          resetCredits: {
            availableCount: 1,
            nextExpiresAt: "2026-12-20T00:00:00.000Z",
            expiresAt: ["2026-12-20T00:00:00.000Z"],
          },
        },
        freshness: "live" as const,
        observedAt: "2026-12-14T10:00:00.000Z",
      })),
      consumeCodexResetCredit,
      listHarnessAccountSources: vi.fn(async () => ({
        sources: [{ harnessId: "claude-code" as const, harnessName: "Claude Code" }],
      })),
      inspectHarnessAccount: vi.fn(() => pendingHarnessInspect.promise),
    };

    const content = document.createElement("div");
    document.body.append(content);
    const controller = new AbortController();
    const page = createAccountsSettingsPage(rendererSettingsMessages("zh-CN"), () => client);
    const cleanup = page.mount({
      content,
      signal: controller.signal,
      runLatest: async (task, handlers) => {
        try {
          handlers.success(await task());
        } catch (error) {
          handlers.failure(error);
        }
      },
    });

    try {
      await vi.waitFor(() => {
        expect(content.querySelector(".settings-account-reset-summary")).not.toBeNull();
      });

      const summary = content.querySelector<HTMLButtonElement>(".settings-account-reset-summary")!;
      summary.click();

      const useButton = content.querySelector<HTMLButtonElement>(".settings-account-reset-use")!;
      expect(useButton).not.toBeNull();

      // Simulate user pressing down on "使用重置卡" while a background harness probe settles.
      useButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      pendingHarnessInspect.resolve({
        harnessId: "claude-code",
        harnessName: "Claude Code",
        accounts: [{ email: "claude@example.com", plan: "Max" }],
      });
      await flushMicrotasks();
      await flushMicrotasks();

      // The pressed button must remain connected until click completes, otherwise browsers drop click.
      expect(useButton.isConnected).toBe(true);

      useButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
      useButton.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));

      const dialog = content.querySelector<HTMLDialogElement>("dialog.settings-account-dialog");
      expect(dialog).not.toBeNull();
      expect(dialog?.hasAttribute("open")).toBe(true);
      expect(dialog?.textContent).toContain("使用重置卡");
      expect(dialog?.textContent).toContain("不可撤销");

      // Deferred background render still flushes right after the click without closing the dialog.
      await vi.waitFor(() => {
        expect(content.textContent).toContain("claude@example.com");
      });
      expect(content.querySelector("dialog.settings-account-dialog")).toBe(dialog);
      expect(dialog?.hasAttribute("open")).toBe(true);
    } finally {
      controller.abort();
      cleanup?.();
    }
  });

  it("flushes a deferred render when a pointer press cancels without firing click", async () => {
    installDialogPolyfill(document);
    const pendingHarnessInspect = deferred<HarnessAccountInspectResult>();
    const client = {
      listCodexAccounts: vi.fn(async (): Promise<CodexAccountListResult> => ({
        version: 2,
        accounts: [
          {
            accountId: "acc-team-1",
            label: "Team User",
            email: "user@example.com",
            planType: "team",
          },
        ],
        currentAccountId: "acc-team-1",
        phase: "ready",
        revision: 1,
        instanceId: "host-1",
      })),
      inspectCodexAccountUsage: vi.fn(async () => ({
        accountId: "acc-team-1",
        usage: null,
        accountCredits: {
          usedPercent: 100,
          periodType: "five_hour" as const,
          resetsAt: "2026-12-14T15:00:00.000Z",
          resetCredits: { availableCount: 1 },
        },
        freshness: "live" as const,
        observedAt: "2026-12-14T10:00:00.000Z",
      })),
      consumeCodexResetCredit: vi.fn(async () => ({ outcome: "reset" as const })),
      listHarnessAccountSources: vi.fn(async () => ({
        sources: [{ harnessId: "claude-code" as const, harnessName: "Claude Code" }],
      })),
      inspectHarnessAccount: vi.fn(() => pendingHarnessInspect.promise),
    };

    const content = document.createElement("div");
    document.body.append(content);
    const controller = new AbortController();
    const page = createAccountsSettingsPage(rendererSettingsMessages("zh-CN"), () => client);
    const cleanup = page.mount({
      content,
      signal: controller.signal,
      runLatest: async (task, handlers) => {
        try {
          handlers.success(await task());
        } catch (error) {
          handlers.failure(error);
        }
      },
    });

    try {
      await vi.waitFor(() => {
        expect(content.querySelector(".settings-account-reset-summary")).not.toBeNull();
      });
      content.querySelector<HTMLButtonElement>(".settings-account-reset-summary")!.click();
      const useButton = content.querySelector<HTMLButtonElement>(".settings-account-reset-use")!;

      useButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      pendingHarnessInspect.resolve({
        harnessId: "claude-code",
        harnessName: "Claude Code",
        accounts: [{ email: "claude@example.com", plan: "Max" }],
      });
      await flushMicrotasks();
      await flushMicrotasks();
      expect(useButton.isConnected).toBe(true);

      // User drags off the button and releases on document without triggering click.
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
      await vi.waitFor(() => {
        expect(content.textContent).toContain("claude@example.com");
      });
    } finally {
      controller.abort();
      cleanup?.();
    }
  });
});
