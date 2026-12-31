// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HARNESS_AUTH_METHOD,
  HARNESS_AUTH_MUTATION_TIMEOUT_MS,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
} from "@codexhost/shared-contracts";

import accountsCss from "../src/settings/accounts.css?raw";

import { createRendererModelClient } from "../src/renderer-model-client.js";
import { createAccountsSettingsPage } from "../src/settings/accounts-page.js";
import {
  ACCOUNTS_SNAPSHOT_FRESH_MS,
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
  readAccountsPageSnapshot,
  writeAccountsPageSnapshot,
} from "../src/settings/accounts-cache.js";
import { createConnectionsSettingsPage } from "../src/settings/connections-page.js";
import { harnessAuthChinese, harnessAuthEnglish } from "../src/settings/harness-auth-messages.js";
import {
  mountHarnessAuthAccountsSection,
  mountHarnessAuthPanel,
  readHarnessAuthCachedStatus,
  writeHarnessAuthCachedStatus,
} from "../src/settings/harness-auth.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

function makeDoc(title: string): Document {
  return document.implementation.createHTMLDocument(title);
}

describe("Harness Auth client bridge and unified UI", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("bridges harnessAuth on RendererModelClient with schema validation and mutation timeout", async () => {
    const sendRequest = vi.fn(async (_method: string, params: unknown) => {
      const p = params as HarnessAuthParams;
      return {
        harnessId: p.harnessId,
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [],
      } satisfies HarnessAuthStatus;
    });

    const client = createRendererModelClient([{ sendRequest }]);
    expect(client?.harnessAuth).toBeTypeOf("function");

    await client!.harnessAuth!({ harnessId: "pi" as HarnessId, action: "status" });
    expect(sendRequest).toHaveBeenLastCalledWith(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "status",
    });

    await client!.harnessAuth!({
      harnessId: "pi" as HarnessId,
      action: "loginStart",
      methodId: "oauth",
      addAsNewSlot: true,
    });
    expect(sendRequest).toHaveBeenLastCalledWith(
      HARNESS_AUTH_METHOD,
      {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
        addAsNewSlot: true,
      },
      {
        priority: "interactive",
        timeoutMs: HARNESS_AUTH_MUTATION_TIMEOUT_MS,
      },
    );
  });

  it("renders device-code primitive with copy, verification link, cancel, and 1.5s loginStatus polling", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("device-code");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let pollCount = 0;
    const onAuthChanged = vi.fn();
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        return {
          harnessId: "claude-code" as HarnessId,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [{ id: "device", label: "Device sign-in", primitive: "device-code" }],
          activeLogin: {
            loginId: "dev-1",
            methodId: "device",
            primitive: "device-code",
            state: "waiting",
            verificationUri: "https://example.com/activate",
            userCode: "ABCD-1234",
          },
        };
      }
      if (params.action === "loginStatus") {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            harnessId: "claude-code" as HarnessId,
            mode: "single-slot",
            authenticated: true,
            activeAccountId: "acc-1",
            accounts: [
              {
                id: "acc-1",
                label: "Alice",
                email: "alice@example.com",
                authKind: "oauth",
                active: true,
              },
            ],
            methods: [{ id: "device", label: "Device sign-in", primitive: "device-code" }],
            activeLogin: {
              loginId: "dev-1",
              methodId: "device",
              primitive: "device-code",
              state: "succeeded",
            },
          };
        }
      }
      return {
        harnessId: "claude-code" as HarnessId,
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [{ id: "device", label: "Device sign-in", primitive: "device-code" }],
      };
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "claude-code" as HarnessId, onAuthChanged },
    );
    root.append(panel.element);

    await panel.refresh();
    const startBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="start-login"]',
    );
    expect(startBtn).toBeTruthy();
    startBtn!.click();
    await flushMicrotasks();

    expect(panel.element.querySelector('[data-harness-auth-code="ABCD-1234"]')?.textContent).toBe(
      "ABCD-1234",
    );
    expect(panel.element.querySelector('a[href="https://example.com/activate"]')).toBeTruthy();

    const copyBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="copy-code"]',
    );
    copyBtn!.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(panel.element.textContent).toContain("已复制");

    const copyLinkBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="copy-link"]',
    );
    expect(copyLinkBtn?.textContent).toContain("复制链接");
    expect(copyLinkBtn?.className).toContain("pointer-coarse:min-h-11");
    copyLinkBtn!.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenLastCalledWith("https://example.com/activate");
    expect(
      panel.element.querySelector('[data-harness-auth-action="copy-link"]')?.textContent,
    ).toContain("已复制");

    writeText.mockRejectedValueOnce(new Error("denied"));
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="copy-code"]')!
      .click();
    await flushMicrotasks();
    expect(
      panel.element.querySelector('[data-harness-auth-action="copy-code"]')?.textContent,
    ).toContain("复制失败");

    await vi.advanceTimersByTimeAsync(1_500);
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "claude-code",
      action: "loginStatus",
      loginId: "dev-1",
    });
    expect(onAuthChanged).toHaveBeenCalledTimes(1);
    expect(panel.element.textContent).toContain("已登录");
    controller.abort();
  });

  it("renders browser-oauth primitive with collapsible callback submission and cancel", async () => {
    const doc = makeDoc("browser-oauth");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const onAuthChanged = vi.fn();

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        return {
          harnessId: "pi" as HarnessId,
          mode: "coexistence",
          authenticated: false,
          accounts: [],
          methods: [{ id: "google", label: "Google OAuth", primitive: "browser-oauth" }],
          activeLogin: {
            loginId: "oauth-1",
            methodId: "google",
            primitive: "browser-oauth",
            state: "waiting",
            verificationUri: "https://accounts.example.com/authorize",
            canSubmitCallback: true,
          },
        };
      }
      if (params.action === "loginSubmit") {
        return {
          harnessId: "pi" as HarnessId,
          mode: "coexistence",
          authenticated: true,
          accounts: [
            {
              id: "g-1",
              label: "bob@example.com",
              email: "bob@example.com",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [{ id: "google", label: "Google OAuth", primitive: "browser-oauth" }],
        };
      }
      return {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [{ id: "google", label: "Google OAuth", primitive: "browser-oauth" }],
      };
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "pi" as HarnessId, onAuthChanged },
    );
    root.append(panel.element);
    await panel.refresh();

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();

    expect(
      panel.element.querySelector('a[href="https://accounts.example.com/authorize"]'),
    ).toBeTruthy();
    const toggle = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="toggle-callback"]',
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    toggle!.click();

    const input = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="callback-input"]',
    );
    expect(input).toBeTruthy();
    input!.value = "http://127.0.0.1:4321/callback?code=xyz";
    input!.dispatchEvent(new Event("input"));

    const form = input!.closest("form")!;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();

    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "pi",
      action: "loginSubmit",
      loginId: "oauth-1",
      input: "http://127.0.0.1:4321/callback?code=xyz",
    });
    expect(onAuthChanged).toHaveBeenCalledTimes(1);
    controller.abort();
  });

  it("copies inside the active dialog via execCommand fallback, reports failure, and retains focus", async () => {
    vi.useFakeTimers();
    const doc = document;
    const dialog = doc.createElement("dialog");
    dialog.open = true;
    const root = doc.createElement("div");
    dialog.append(root);
    doc.body.append(dialog);
    const controller = new AbortController();
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(doc, "execCommand");

    try {
      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      let copiedValue = "";
      let textareaParent: HTMLElement | null = null;
      const execCommand = vi.fn((command: string): boolean => {
        if (command !== "copy") return false;
        const textarea = dialog.querySelector<HTMLTextAreaElement>("textarea");
        textareaParent = textarea?.parentElement ?? null;
        copiedValue = textarea?.value ?? "";
        return true;
      });
      Object.defineProperty(doc, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const verificationUri = "https://auth.openai.com/oauth/authorize?state=copy-fallback";
      const status: HarnessAuthStatus = {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: true,
        activeAccountId: "slot-1",
        accounts: [
          {
            id: "slot-1",
            label: "alice@example.com",
            email: "alice@example.com",
            authKind: "oauth",
            active: true,
          },
        ],
        methods: [{ id: "google", label: "Google OAuth", primitive: "browser-oauth" }],
        activeLogin: {
          loginId: "pi-copy-1",
          methodId: "google",
          primitive: "browser-oauth",
          state: "waiting",
          verificationUri,
          canSubmitCallback: true,
        },
      };
      const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => status);
      const panel = mountHarnessAuthPanel(
        root,
        controller.signal,
        () => ({ harnessAuth }),
        harnessAuthChinese,
        { harnessId: "pi" as HarnessId },
      );
      root.append(panel.element);
      await panel.refresh();

      const copyLink = (): HTMLButtonElement =>
        panel.element.querySelector<HTMLButtonElement>('[data-harness-auth-action="copy-link"]')!;
      expect(copyLink().className).toContain("pointer-coarse:min-h-11");
      copyLink().focus();
      expect(doc.activeElement).toBe(copyLink());
      copyLink().click();
      await flushMicrotasks();

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(textareaParent).toBe(dialog);
      expect(copiedValue).toBe(verificationUri);
      expect(dialog.querySelector("textarea")).toBeNull();
      expect(copyLink().textContent).toContain("已复制");
      expect(doc.activeElement).toBe(copyLink());

      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: {
          writeText: vi.fn(async () => {
            throw new Error("denied");
          }),
        },
        configurable: true,
      });
      execCommand.mockReturnValue(false);
      copyLink().focus();
      copyLink().click();
      await flushMicrotasks();

      expect(execCommand).toHaveBeenCalledTimes(2);
      expect(copyLink().textContent).toContain("复制失败");
      expect(doc.activeElement).toBe(copyLink());
    } finally {
      controller.abort();
      dialog.remove();
      if (execCommandDescriptor) {
        Object.defineProperty(doc, "execCommand", execCommandDescriptor);
      } else {
        Reflect.deleteProperty(doc, "execCommand");
      }
      if (clipboardDescriptor) {
        Object.defineProperty(globalThis.navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.navigator, "clipboard");
      }
    }
  });

  it("keeps user focus when a copy finishes after the user moves away", async () => {
    vi.useFakeTimers();
    const doc = document;
    const dialog = doc.createElement("dialog");
    dialog.open = true;
    const root = doc.createElement("div");
    dialog.append(root);
    doc.body.append(dialog);
    const controller = new AbortController();
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    let resolveWrite!: () => void;

    try {
      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: {
          writeText: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                resolveWrite = resolve;
              }),
          ),
        },
        configurable: true,
      });
      const status: HarnessAuthStatus = {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [{ id: "google", label: "Google OAuth", primitive: "browser-oauth" }],
        activeLogin: {
          loginId: "pi-focus-1",
          methodId: "google",
          primitive: "browser-oauth",
          state: "waiting",
          verificationUri: "https://accounts.example.com/authorize?state=focus",
          canSubmitCallback: true,
        },
      };
      const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => status);
      const panel = mountHarnessAuthPanel(
        root,
        controller.signal,
        () => ({ harnessAuth }),
        harnessAuthChinese,
        { harnessId: "pi" as HarnessId },
      );
      root.append(panel.element);
      await panel.refresh();

      panel.element
        .querySelector<HTMLButtonElement>('[data-harness-auth-action="toggle-callback"]')!
        .click();
      const input = panel.element.querySelector<HTMLInputElement>(
        'input[data-harness-auth-field="callback-input"]',
      )!;
      const copyLink = panel.element.querySelector<HTMLButtonElement>(
        '[data-harness-auth-action="copy-link"]',
      )!;
      copyLink.focus();
      expect(doc.activeElement).toBe(copyLink);
      copyLink.click();
      input.focus();
      expect(doc.activeElement).toBe(input);

      resolveWrite();
      await flushMicrotasks();

      expect(doc.activeElement).toBe(input);
      expect(
        panel.element.querySelector('[data-harness-auth-action="copy-link"]')?.textContent,
      ).toContain("已复制");
    } finally {
      controller.abort();
      dialog.remove();
      if (clipboardDescriptor) {
        Object.defineProperty(globalThis.navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.navigator, "clipboard");
      }
    }
  });

  it("keeps unsent secret-form input when copy feedback settles after switching methods", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("copy-feedback-secret-form");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    let resolveWrite!: () => void;

    try {
      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: {
          writeText: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                resolveWrite = resolve;
              }),
          ),
        },
        configurable: true,
      });
      const methods: HarnessAuthStatus["methods"] = [
        { id: "google", label: "Google OAuth", primitive: "browser-oauth" },
        {
          id: "api-key",
          label: "API Key",
          primitive: "secret-form",
          fields: [{ id: "apiKey", label: "API Key", type: "secret" }],
        },
      ];
      const activeStatus: HarnessAuthStatus = {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods,
        activeLogin: {
          loginId: "pi-switch-1",
          methodId: "google",
          primitive: "browser-oauth",
          state: "waiting",
          verificationUri: "https://accounts.example.com/authorize?state=switch",
        },
      };
      const idleStatus: HarnessAuthStatus = {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods,
      };
      const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> =>
        params.action === "loginCancel" ? idleStatus : activeStatus,
      );
      const panel = mountHarnessAuthPanel(
        root,
        controller.signal,
        () => ({ harnessAuth }),
        harnessAuthChinese,
        { harnessId: "pi" as HarnessId },
      );
      root.append(panel.element);
      await panel.refresh();

      panel.element
        .querySelector<HTMLButtonElement>('[data-harness-auth-action="copy-link"]')!
        .click();
      panel.element
        .querySelector<HTMLButtonElement>('[data-harness-auth-action="cancel-login"]')!
        .click();
      await flushMicrotasks();
      panel.element
        .querySelector<HTMLButtonElement>('[data-harness-auth-method-tab="api-key"]')!
        .click();
      const input = panel.element.querySelector<HTMLInputElement>(
        'input[data-harness-auth-field="apiKey"]',
      )!;
      input.value = "sk-first";

      resolveWrite();
      await flushMicrotasks();
      expect(panel.element.contains(input)).toBe(true);
      expect(input.value).toBe("sk-first");

      input.value = "sk-second";
      await vi.advanceTimersByTimeAsync(1_800);
      expect(panel.element.contains(input)).toBe(true);
      expect(input.value).toBe("sk-second");
    } finally {
      controller.abort();
      if (clipboardDescriptor) {
        Object.defineProperty(globalThis.navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.navigator, "clipboard");
      }
    }
  });

  it("keeps browser-oauth submission feedback active while verifying, preserves draft on error, and completes on loginStatus poll", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("browser-oauth-submit-feedback");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const onAuthChanged = vi.fn();
    const onLoginSuccess = vi.fn();

    const pendingLogin: HarnessAuthStatus = {
      harnessId: "antigravity" as HarnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "slot-1",
      accounts: [
        {
          id: "slot-1",
          label: "alice@example.com",
          email: "alice@example.com",
          authKind: "oauth",
          active: true,
        },
      ],
      methods: [{ id: "agy-oauth", label: "Google OAuth", primitive: "browser-oauth" }],
      activeLogin: {
        loginId: "agy-login-1",
        methodId: "agy-oauth",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "https://accounts.google.com/o/oauth2/v2/auth",
        canSubmitCode: true,
        canSubmitCallback: true,
      },
    };

    let submitAttempt = 0;
    let resolveSecondSubmit!: (status: HarnessAuthStatus) => void;
    const harnessAuth = vi.fn((params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        return Promise.resolve(pendingLogin);
      }
      if (params.action === "loginSubmit") {
        submitAttempt += 1;
        if (submitAttempt === 1) {
          return Promise.reject(new Error("Temporary network error"));
        }
        return new Promise((resolve) => {
          resolveSecondSubmit = resolve;
        });
      }
      if (params.action === "loginStatus") {
        return Promise.resolve({
          ...pendingLogin,
          accounts: [
            ...pendingLogin.accounts,
            {
              id: "slot-2",
              label: "bob@example.com",
              email: "bob@example.com",
              authKind: "oauth",
              active: false,
            },
          ],
          activeLogin: {
            loginId: "agy-login-1",
            methodId: "agy-oauth",
            primitive: "browser-oauth",
            state: "succeeded",
          },
        });
      }
      return Promise.resolve({
        ...pendingLogin,
        activeLogin: undefined,
      });
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      {
        harnessId: "antigravity" as HarnessId,
        embedded: true,
        hideAccountsList: true,
        initialAddingAccount: true,
        initialAddAsNewSlot: true,
        onAuthChanged,
        onLoginSuccess,
      },
    );
    root.append(panel.element);
    await panel.refresh();

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="toggle-callback"]')!
      .click();

    const input1 = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="callback-input"]',
    )!;
    input1.value = "4/0A-bad-try";
    input1.dispatchEvent(new Event("input"));

    // First submit fails -> draft must be preserved and controls restored for retry.
    input1.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();

    const inputAfterError = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="callback-input"]',
    )!;
    const submitAfterError = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="submit-callback"]',
    )!;
    expect(inputAfterError.value).toBe("4/0A-bad-try");
    expect(inputAfterError.disabled).toBe(false);
    expect(submitAfterError.disabled).toBe(false);
    expect(submitAfterError.textContent).toBe("提交");
    expect(panel.element.textContent).toContain("Temporary network error");
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="waiting"]')?.textContent,
    ).toContain("等待在浏览器中完成授权…");

    // Second submit stays in-flight -> input & submit button disabled with submitting/verifying feedback.
    inputAfterError.value = "4/0A-good-code";
    inputAfterError.dispatchEvent(new Event("input"));
    inputAfterError.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    const inputInFlight = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="callback-input"]',
    )!;
    const submitInFlight = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="submit-callback"]',
    )!;
    expect(inputInFlight.disabled).toBe(true);
    expect(submitInFlight.disabled).toBe(true);
    expect(submitInFlight.textContent).toBe("提交中…");
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="verifying"]')?.textContent,
    ).toContain("正在验证登录，请稍候…");

    // Backend accepts submission and returns waiting -> draft cleared, controls stay disabled, cancel stays enabled.
    resolveSecondSubmit(pendingLogin);
    await flushMicrotasks();

    const inputVerifying = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="callback-input"]',
    )!;
    const submitVerifying = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="submit-callback"]',
    )!;
    const cancelBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="cancel-login"]',
    )!;
    expect(inputVerifying.value).toBe("");
    expect(inputVerifying.disabled).toBe(true);
    expect(submitVerifying.disabled).toBe(true);
    expect(submitVerifying.textContent).toBe("验证中…");
    expect(cancelBtn.disabled).toBe(false);
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="verifying"]')?.textContent,
    ).toContain("正在验证登录，请稍候…");
    expect(onLoginSuccess).not.toHaveBeenCalled();

    // Duplicate form submit while verifying must be ignored.
    inputVerifying.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(submitAttempt).toBe(2);

    // Subsequent loginStatus poll succeeds -> triggers onLoginSuccess and clears submitted state.
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();

    expect(onAuthChanged).toHaveBeenCalledTimes(1);
    expect(onLoginSuccess).toHaveBeenCalledTimes(1);
    expect(panel.element.querySelector('[data-harness-auth-waiting="verifying"]')).toBeNull();
    controller.abort();
  });

  it("tracks browser-oauth open-auth-page state across polls and resets on cancel", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("browser-oauth-opened-state");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let loginSeq = 0;
    const makePending = (loginId: string): HarnessAuthStatus => ({
      harnessId: "codex" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "chatgpt-browser",
          label: "ChatGPT (Browser OAuth)",
          primitive: "browser-oauth",
          remoteSupported: true,
        },
      ],
      activeLogin: {
        loginId,
        methodId: "chatgpt-browser",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "https://auth.openai.com/oauth/authorize?state=abc",
        canSubmitCallback: true,
      },
    });

    const idleStatus: HarnessAuthStatus = {
      harnessId: "codex" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "chatgpt-browser",
          label: "ChatGPT (Browser OAuth)",
          primitive: "browser-oauth",
          remoteSupported: true,
        },
      ],
    };

    let currentLoginId = "";
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        loginSeq += 1;
        currentLoginId = `codex-oauth-${loginSeq}`;
        return makePending(currentLoginId);
      }
      if (params.action === "loginStatus") {
        return makePending(params.loginId);
      }
      if (params.action === "loginCancel") {
        currentLoginId = "";
        return idleStatus;
      }
      return idleStatus;
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "codex" as HarnessId },
    );
    root.append(panel.element);
    await panel.refresh();

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();

    const copyLinkBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="copy-link"]',
    )!;
    copyLinkBtn.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith("https://auth.openai.com/oauth/authorize?state=abc");
    expect(
      panel.element.querySelector('[data-harness-auth-action="copy-link"]')?.textContent,
    ).toContain("已复制");
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="waiting"]')?.textContent,
    ).toContain("等待在浏览器中完成授权…");

    // Stage 1: default waiting banner before opening auth page.
    const authLink = panel.element.querySelector<HTMLAnchorElement>(
      'a[data-harness-auth-action="open-auth-page"]',
    )!;
    expect(authLink.textContent).toContain("打开授权页");
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="waiting"]')?.textContent,
    ).toContain("等待在浏览器中完成授权…");

    // Stage 2: clicking open-auth-page transitions immediately to opened banner + reopen label.
    authLink.addEventListener("click", (event) => event.preventDefault());
    authLink.click();
    expect(authLink.textContent).toContain("重新打开授权页");
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="opened"]')?.textContent,
    ).toContain("已打开授权页，请在浏览器完成登录后返回此页…");

    // Opened state persists across 1.5s loginStatus poll re-render.
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();
    expect(
      panel.element.querySelector('[data-harness-auth-waiting="opened"]')?.textContent,
    ).toContain("已打开授权页，请在浏览器完成登录后返回此页…");
    expect(
      panel.element.querySelector('a[data-harness-auth-action="open-auth-page"]')?.textContent,
    ).toContain("重新打开授权页");

    // Cancelling and starting a fresh login resets opened state back to waiting.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="cancel-login"]')!
      .click();
    await flushMicrotasks();
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();

    expect(
      panel.element.querySelector('[data-harness-auth-waiting="waiting"]')?.textContent,
    ).toContain("等待在浏览器中完成授权…");
    expect(
      panel.element.querySelector('a[data-harness-auth-action="open-auth-page"]')?.textContent,
    ).toContain("打开授权页");
    controller.abort();
  });

  it("renders qr-image primitive with white quiet zone, refresh, and cancel", async () => {
    const doc = makeDoc("qr-image");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const qrDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        return {
          harnessId: "deepseek-harness" as HarnessId,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [{ id: "qr", label: "QR Login", primitive: "qr-image" }],
          activeLogin: {
            loginId: "qr-1",
            methodId: "qr",
            primitive: "qr-image",
            state: "waiting",
            qrDataUrl,
          },
        };
      }
      if (params.action === "loginCancel") {
        return {
          harnessId: "deepseek-harness" as HarnessId,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [{ id: "qr", label: "QR Login", primitive: "qr-image" }],
        };
      }
      return {
        harnessId: "deepseek-harness" as HarnessId,
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [{ id: "qr", label: "QR Login", primitive: "qr-image" }],
      };
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "deepseek-harness" as HarnessId },
    );
    root.append(panel.element);
    await panel.refresh();

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();

    const img = panel.element.querySelector<HTMLImageElement>("img");
    expect(img?.src).toBe(qrDataUrl);
    expect(img?.parentElement?.className).toContain("bg-white");

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="refresh-qr"]')!
      .click();
    await flushMicrotasks();
    expect(harnessAuth.mock.calls.filter(([p]) => p.action === "loginStart").length).toBe(2);

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="cancel-login"]')!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "deepseek-harness",
      action: "loginCancel",
      loginId: "qr-1",
    });
    expect(panel.element.querySelector("img")).toBeNull();
    controller.abort();
  });

  it("renders secret-form with select/text/password fields and wipes secrets immediately on submit", async () => {
    const doc = makeDoc("secret-form");
    const root = doc.createElement("div");
    const controller = new AbortController();

    let resolveSubmit!: (status: HarnessAuthStatus) => void;
    const baseMethod = {
      id: "api-key",
      label: "API Key",
      primitive: "secret-form" as const,
      fields: [
        {
          id: "provider",
          label: "Provider",
          type: "select" as const,
          defaultValue: "openai",
          options: [
            { value: "openai", label: "OpenAI" },
            { value: "anthropic", label: "Anthropic" },
          ],
        },
        { id: "baseUrl", label: "Base URL", type: "text" as const, placeholder: "https://..." },
        { id: "apiKey", label: "API Key", type: "secret" as const, required: true },
      ],
    };

    const harnessAuth = vi.fn((params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        return new Promise((resolve) => {
          resolveSubmit = resolve;
        });
      }
      return Promise.resolve({
        harnessId: "opencode" as HarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [baseMethod],
      });
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthEnglish,
      { harnessId: "opencode" as HarnessId },
    );
    root.append(panel.element);
    await panel.refresh();

    const select = panel.element.querySelector<HTMLSelectElement>(
      'select[data-harness-auth-field="provider"]',
    );
    const textInput = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="baseUrl"]',
    );
    const secretInput = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="apiKey"]',
    );
    expect(select).toBeTruthy();
    expect(textInput?.type).toBe("text");
    expect(secretInput?.type).toBe("password");

    select!.value = "anthropic";
    select!.dispatchEvent(new Event("change"));
    textInput!.value = "https://api.anthropic.example";
    textInput!.dispatchEvent(new Event("input"));
    secretInput!.value = "sk-ant-top-secret-value";
    secretInput!.dispatchEvent(new Event("input"));

    const form = secretInput!.closest("form")!;
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    // Secret DOM value must be wiped synchronously on submit, even before the RPC resolves.
    expect(secretInput!.value).toBe("");
    const rerenderedSecret = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="apiKey"]',
    );
    expect(rerenderedSecret?.value ?? "").toBe("");
    expect(panel.element.innerHTML).not.toContain("sk-ant-top-secret-value");

    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "opencode",
      action: "loginStart",
      methodId: "api-key",
      options: { provider: "anthropic", baseUrl: "https://api.anthropic.example" },
      secrets: { apiKey: "sk-ant-top-secret-value" },
    });

    // Even if server returns an error and form stays visible, secret draft stays empty.
    resolveSubmit({
      harnessId: "opencode" as HarnessId,
      mode: "coexistence",
      authenticated: false,
      accounts: [],
      methods: [baseMethod],
      error: "Invalid key",
    });
    await flushMicrotasks();

    const afterErrorSecret = panel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="apiKey"]',
    );
    expect(afterErrorSecret?.value).toBe("");
    expect(panel.element.textContent).toContain("Invalid key");
    controller.abort();
  });

  it("renders external-app-handoff primitive with Open app and Check again actions", async () => {
    const doc = makeDoc("external-app");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const onAuthChanged = vi.fn();

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status" && params.refresh) {
        return {
          harnessId: "workbuddy" as HarnessId,
          mode: "external-app",
          authenticated: true,
          externalAppName: "WorkBuddy",
          accounts: [{ id: "wb-1", label: "carol@corp.com", authKind: "desktop", active: true }],
          methods: [{ id: "open", label: "Open WorkBuddy", primitive: "external-app-handoff" }],
        };
      }
      return {
        harnessId: "workbuddy" as HarnessId,
        mode: "external-app",
        authenticated: false,
        externalAppName: "WorkBuddy",
        accounts: [],
        methods: [{ id: "open", label: "Open WorkBuddy", primitive: "external-app-handoff" }],
      };
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "workbuddy" as HarnessId, onAuthChanged },
    );
    root.append(panel.element);
    await panel.refresh();

    const openBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="open-external-app"]',
    );
    expect(openBtn?.textContent).toContain("打开 WorkBuddy");
    openBtn!.click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "workbuddy",
      action: "loginStart",
      methodId: "open",
    });

    const recheckBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="recheck"]',
    );
    expect(recheckBtn?.textContent).toContain("重新检测");
    recheckBtn!.click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "workbuddy",
      action: "status",
      refresh: true,
    });
    expect(onAuthChanged).toHaveBeenCalledTimes(1);
    expect(panel.element.textContent).toContain("carol@corp.com");
    controller.abort();
  });

  it("supports single-slot account switching, adding a new slot with addAsNewSlot, removing slot, and sign out", async () => {
    const doc = makeDoc("single-slot");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const onAuthChanged = vi.fn();

    let activeId = "slot-1";
    let slots = [
      { id: "slot-1", label: "Work", email: "work@example.com", authKind: "oauth", active: true },
      {
        id: "slot-2",
        label: "Personal",
        email: "me@example.com",
        authKind: "oauth",
        active: false,
      },
    ];
    const buildStatus = (): HarnessAuthStatus => ({
      harnessId: "claude-code" as HarnessId,
      mode: "single-slot",
      authenticated: activeId !== "",
      ...(activeId ? { activeAccountId: activeId } : {}),
      accounts: slots.map((s) => ({ ...s, active: s.id === activeId })),
      methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
    });

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        activeId = params.accountId;
      } else if (params.action === "logout" && params.accountId) {
        slots = slots.filter((s) => s.id !== params.accountId);
      } else if (params.action === "logout") {
        activeId = "";
      }
      return buildStatus();
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "claude-code" as HarnessId, onAuthChanged },
    );
    root.append(panel.element);
    await panel.refresh();

    // Active slot shows Current badge; inactive slot shows Switch and Remove.
    const slot1Row = panel.element.querySelector('[data-harness-auth-account="slot-1"]')!;
    const slot2Row = panel.element.querySelector('[data-harness-auth-account="slot-2"]')!;
    expect(slot1Row.querySelector('[data-harness-auth-current="true"]')?.textContent).toContain(
      "当前",
    );
    expect(slot1Row.querySelector('[data-harness-auth-action="switch"]')).toBeNull();

    const switchBtn = slot2Row.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="switch"]',
    );
    expect(switchBtn?.textContent).toBe("切换");
    switchBtn!.click();
    await flushMicrotasks();

    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "claude-code",
      action: "switchAccount",
      accountId: "slot-2",
    });
    expect(
      panel.element.querySelector(
        '[data-harness-auth-account="slot-2"] [data-harness-auth-current="true"]',
      ),
    ).toBeTruthy();

    // Add account passes addAsNewSlot: true.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="add-account"]')!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "claude-code",
      action: "loginStart",
      methodId: "oauth",
      addAsNewSlot: true,
    });

    // Remove inactive slot requires inline confirm then calls logout with accountId.
    panel.element
      .querySelector<HTMLButtonElement>(
        '[data-harness-auth-account="slot-1"] [data-harness-auth-action="remove"]',
      )!
      .click();
    panel.element
      .querySelector<HTMLButtonElement>(
        '[data-harness-auth-account="slot-1"] [data-harness-auth-action="confirm-remove"]',
      )!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "claude-code",
      action: "logout",
      accountId: "slot-1",
    });
    expect(panel.element.querySelector('[data-harness-auth-account="slot-1"]')).toBeNull();

    // Sign out current account calls logout without accountId.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="sign-out"]')!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "claude-code",
      action: "logout",
    });
    controller.abort();
  });

  it("supports coexistence mode with add and remove but no switch, and respects hideEmails masking", async () => {
    const doc = makeDoc("coexistence");
    const root = doc.createElement("div");
    const controller = new AbortController();

    let accounts = [
      {
        id: "p-1",
        label: "alice@example.com",
        email: "alice@example.com",
        authKind: "oauth",
        active: true,
      },
      {
        id: "p-2",
        label: "bob@example.com",
        email: "bob@example.com",
        authKind: "api-key",
        active: true,
      },
    ];
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "logout" && params.accountId) {
        accounts = accounts.filter((a) => a.id !== params.accountId);
      }
      return {
        harnessId: "pi" as HarnessId,
        mode: "coexistence",
        authenticated: accounts.length > 0,
        accounts,
        methods: [{ id: "oauth", label: "Add OAuth", primitive: "browser-oauth" }],
      };
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "pi" as HarnessId },
    );
    root.append(panel.element);
    await panel.refresh();

    expect(panel.element.querySelector('[data-harness-auth-action="switch"]')).toBeNull();
    expect(panel.element.textContent).toContain("alice@example.com");

    // Mask emails when hideEmails is enabled.
    panel.setHideEmails(true);
    expect(panel.element.textContent).not.toContain("alice@example.com");
    expect(panel.element.textContent).toContain("@example.com");

    // Add account in coexistence mode does NOT send addAsNewSlot.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="add-account"]')!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "pi",
      action: "loginStart",
      methodId: "oauth",
    });

    // Remove account with 2-step confirm.
    panel.element
      .querySelector<HTMLButtonElement>(
        '[data-harness-auth-account="p-1"] [data-harness-auth-action="remove"]',
      )!
      .click();
    panel.element
      .querySelector<HTMLButtonElement>(
        '[data-harness-auth-account="p-1"] [data-harness-auth-action="confirm-remove"]',
      )!
      .click();
    await flushMicrotasks();
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "pi",
      action: "logout",
      accountId: "p-1",
    });
    expect(panel.element.querySelector('[data-harness-auth-account="p-1"]')).toBeNull();
    controller.abort();
  });

  it("preserves activeLogin across tab remounts on the same Document and resumes loginStatus polling", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("remount-active-login");
    const activeStatus: HarnessAuthStatus = {
      harnessId: "grok" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "dev", label: "Device Code", primitive: "device-code" }],
      activeLogin: {
        loginId: "persist-42",
        methodId: "dev",
        primitive: "device-code",
        state: "waiting",
        verificationUri: "https://example.com/verify",
        userCode: "WXYZ-9876",
      },
    };
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart" || params.action === "loginStatus") {
        return activeStatus;
      }
      return {
        harnessId: "grok" as HarnessId,
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [{ id: "dev", label: "Device Code", primitive: "device-code" }],
      };
    });

    const c1 = new AbortController();
    const r1 = doc.createElement("div");
    const panel1 = mountHarnessAuthPanel(
      r1,
      c1.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "grok" as HarnessId },
    );
    r1.append(panel1.element);
    await panel1.refresh();

    panel1.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();
    expect(panel1.element.querySelector('[data-harness-auth-code="WXYZ-9876"]')).toBeTruthy();

    // Unmount panel 1 (simulate switching to another settings page).
    c1.abort();

    // Remount panel 2 on the same document.
    const c2 = new AbortController();
    const r2 = doc.createElement("div");
    const panel2 = mountHarnessAuthPanel(
      r2,
      c2.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "grok" as HarnessId },
    );
    r2.append(panel2.element);

    // Immediately hydrated with activeLogin before any new RPC completes.
    expect(panel2.element.hidden).toBe(false);
    expect(panel2.element.querySelector('[data-harness-auth-code="WXYZ-9876"]')).toBeTruthy();
    expect(panel2.element.querySelector('[data-harness-auth-login-id="persist-42"]')).toBeTruthy();

    await vi.advanceTimersByTimeAsync(1_500);
    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "grok",
      action: "loginStatus",
      loginId: "persist-42",
    });
    c2.abort();
  });

  it("hides quietly without error when Host returns -32078 (auth unsupported)", async () => {
    const doc = makeDoc("unsupported-32078");
    const root = doc.createElement("div");
    const controller = new AbortController();
    const harnessAuth = vi.fn(async () => {
      throw Object.assign(new Error("Auth is not supported by this adapter"), { code: -32078 });
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthChinese,
      { harnessId: "omp" as HarnessId },
    );
    root.append(panel.element);

    await panel.refresh();
    expect(panel.element.hidden).toBe(true);
    expect(panel.element.querySelector('[role="alert"]')).toBeNull();
    controller.abort();
  });

  it("mounts unified auth panel in connections inspector under authenticationRequired and ready, and skips -32078 harnesses in accounts section", async () => {
    const doc = makeDoc("integration");
    const content = doc.createElement("div");
    const controller = new AbortController();

    const refreshDiagnostics = vi.fn(async () => undefined);
    const harnessAuth = vi.fn(
      async (_hostId: string, params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
        if (params.action === "loginStart") {
          return {
            harnessId: params.harnessId,
            mode: "single-slot",
            authenticated: true,
            activeAccountId: "a1",
            accounts: [{ id: "a1", label: "ok@example.com", authKind: "oauth", active: true }],
            methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
          };
        }
        return {
          harnessId: params.harnessId,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
        };
      },
    );

    const page = createConnectionsSettingsPage(rendererSettingsMessages("zh-CN"), () => ({
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "claude-code",
                availability: "error",
                error: {
                  code: "authenticationRequired",
                  message: "Please sign in",
                  retryable: false,
                },
              },
            ],
          },
        ],
      }),
      refresh: refreshDiagnostics,
      harnessAuth,
      subscribe: () => () => undefined,
    }));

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
    await flushMicrotasks();

    const authPanel = content.querySelector<HTMLElement>('[data-harness-auth-panel="claude-code"]');
    expect(authPanel).toBeTruthy();
    expect(authPanel?.hidden).toBe(false);

    // Accounts multi-harness section skips -32078 harnesses silently.
    const accountsRoot = doc.createElement("div");
    const accountsSection = mountHarnessAuthAccountsSection(
      accountsRoot,
      controller.signal,
      () => ({
        harnessAuth: async (params) => {
          if (params.harnessId === ("legacy" as HarnessId)) {
            throw Object.assign(new Error("Unsupported"), { code: -32078 });
          }
          return {
            harnessId: params.harnessId,
            mode: "coexistence",
            authenticated: true,
            accounts: [
              {
                id: "u1",
                label: "user@example.com",
                email: "user@example.com",
                authKind: "oauth",
                active: true,
              },
            ],
            methods: [{ id: "m1", label: "OAuth", primitive: "browser-oauth" }],
          };
        },
      }),
      harnessAuthChinese,
    );
    accountsRoot.append(accountsSection.section);
    accountsSection.setCandidates([
      { id: "legacy" as HarnessId, name: "Legacy" },
      { id: "pi" as HarnessId, name: "Pi" },
    ]);
    await accountsSection.refresh();
    await flushMicrotasks();

    expect(accountsSection.section.hidden).toBe(false);
    expect(accountsSection.supports("legacy")).toBe(false);
    expect(accountsSection.supports("pi")).toBe(true);
    expect(accountsSection.section.querySelector('[data-harness-auth-tab="legacy"]')).toBeNull();
    expect(accountsSection.section.querySelector('[data-harness-auth-tab="pi"]')).toBeTruthy();

    accountsSection.setHideEmails(true);
    expect(accountsSection.section.textContent).not.toContain("user@example.com");

    cleanup?.();
    controller.abort();
  });

  it.each(["progressive", "legacy"])(
    "keeps standby quota refresh scoped to its account (%s Host)",
    async (host) => {
      const doc = makeDoc("standby-quota-refresh");
      const content = doc.createElement("div");
      doc.body.append(content);
      const controller = new AbortController();
      const harnessId = "antigravity" as HarnessId;
      const otherId = "grok" as HarnessId;
      const initialStatus: HarnessAuthStatus = {
        harnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: "active",
        accounts: [
          { id: "active", label: "Active", authKind: "oauth", active: true },
          {
            id: "standby",
            label: "Standby",
            authKind: "oauth",
            active: false,
            cachedCredits: { usedPercent: 30, periodType: "five_hour" },
            cachedQuotaUpdatedAt: "2026-12-12T16:30:00.000Z",
          },
        ],
        methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
      };
      const updatedStatus: HarnessAuthStatus = {
        ...initialStatus,
        accounts: [
          initialStatus.accounts[0]!,
          {
            ...initialStatus.accounts[1]!,
            cachedCredits: { usedPercent: 19, periodType: "five_hour" },
            cachedQuotaUpdatedAt: "2026-12-12T16:40:00.000Z",
          },
        ],
      };
      const harnessAuth = vi.fn(async (params: HarnessAuthParams) => {
        if (params.harnessId === harnessId) return initialStatus;
        throw Object.assign(new Error("Unsupported"), { code: -32078 });
      });
      const listHarnessAccountSources = vi.fn(async () => ({
        sources: [
          { harnessId, harnessName: "Antigravity" },
          { harnessId: otherId, harnessName: "Grok" },
        ],
      }));
      const inspectHarnessAccount = vi.fn(
        async (input: { harnessId: HarnessId; refresh?: boolean }) => ({
          harnessId: input.harnessId,
          harnessName: input.harnessId === harnessId ? "Antigravity" : "Grok",
          account: null,
        }),
      );
      const listHarnessAccounts = vi.fn(async (_input?: { refresh?: boolean }) => ({
        accounts: [{ harnessId, harnessName: "Antigravity", label: "Active" }],
      }));
      const page = createAccountsSettingsPage(
        rendererSettingsMessages("en-US"),
        () => ({
          listCodexAccounts: async () => ({
            version: 2 as const,
            currentAccountId: null,
            phase: "ready" as const,
            revision: 1,
            instanceId: "host",
            accounts: [],
          }),
          ...(host === "progressive" ? { listHarnessAccountSources, inspectHarnessAccount } : {}),
          listHarnessAccounts,
          harnessAuth,
        }),
        () => ({
          snapshot: () => ({
            adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
            hosts: [
              {
                hostId: "local",
                active: true,
                agents: [
                  { agent: harnessId, availability: "ready", error: null },
                  { agent: otherId, availability: "ready", error: null },
                ],
              },
            ],
          }),
          refresh: async () => undefined,
          subscribe: () => () => undefined,
        }),
      );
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
      const row = () => content.querySelector<HTMLElement>('[data-account-slot-id="standby"]');
      const refreshButton = () =>
        content.querySelector<HTMLButtonElement>(
          '[data-accounts-refresh-harness="antigravity"][data-accounts-refresh-slot="standby"]',
        )!;
      // Wait until initial account requests and rendering have settled.
      await vi.waitFor(() => {
        expect(row()?.textContent).toContain("70%");
        expect(refreshButton()?.disabled).toBe(false);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const clearRequests = () => {
        harnessAuth.mockClear();
        listHarnessAccountSources.mockClear();
        inspectHarnessAccount.mockClear();
        listHarnessAccounts.mockClear();
      };
      const expectNoTelemetryRequests = () => {
        expect(listHarnessAccountSources).not.toHaveBeenCalled();
        expect(inspectHarnessAccount).not.toHaveBeenCalled();
        expect(listHarnessAccounts).not.toHaveBeenCalled();
      };

      clearRequests();
      harnessAuth.mockResolvedValueOnce(updatedStatus);
      refreshButton().click();
      await vi.waitFor(() => {
        expect(row()?.textContent).toContain("81%");
        expect(refreshButton()?.disabled).toBe(false);
      });
      expect(harnessAuth.mock.calls.map(([params]) => params)).toEqual([
        { harnessId, action: "status", refresh: true, accountId: "standby" },
      ]);
      expectNoTelemetryRequests();

      clearRequests();
      // A returned error keeps the existing quota snapshot instead of refreshing other accounts.
      harnessAuth.mockResolvedValueOnce({ ...updatedStatus, error: "Quota unavailable" });
      refreshButton().click();
      await vi.waitFor(() => {
        expect(row()?.textContent).toContain("Quota unavailable");
        expect(row()?.textContent).toContain("Previous result");
        expect(row()?.textContent).toContain("81%");
        expect(refreshButton()?.disabled).toBe(false);
      });
      expectNoTelemetryRequests();

      clearRequests();
      harnessAuth.mockRejectedValueOnce(new Error("Quota request failed"));
      refreshButton().click();
      await vi.waitFor(() => expect(content.textContent).toContain("Quota request failed"));
      expectNoTelemetryRequests();

      clearRequests();
      // The native account may change while the refresh is in flight. Preserve the live
      // telemetry refresh when that happens rather than leaving the old identity's data.
      harnessAuth.mockResolvedValueOnce({
        ...updatedStatus,
        activeAccountId: "standby",
        accounts: updatedStatus.accounts.map((account) => ({
          ...account,
          active: account.id === "standby",
        })),
      });
      refreshButton().click();
      await vi.waitFor(() => {
        if (host === "progressive") {
          expect(inspectHarnessAccount.mock.calls).toEqual([[{ harnessId, refresh: true }]]);
        } else {
          expect(listHarnessAccounts.mock.calls).toEqual([[{ refresh: true }]]);
        }
      });
      cleanup?.();
      controller.abort();
    },
  );

  it.each(["progressive", "legacy"])(
    "filters account rows and picker by capabilities and switches slots (%s Host)",
    async (host) => {
      const doc = makeDoc("unified-accounts");
      const content = doc.createElement("div");
      doc.body.append(content);
      const controller = new AbortController();

      const secret = { id: "key", label: "API Key", primitive: "secret-form" } as const;
      let antigravityActiveId = "ag-1";
      const antigravitySlots = [
        {
          id: "ag-1",
          label: "chongwen623003@gmail.com",
          email: "chongwen623003@gmail.com",
          provider: "google",
          authKind: "oauth",
          active: true,
        },
        {
          id: "ag-2",
          label: "work.alt@gmail.com",
          email: "work.alt@gmail.com",
          provider: "google",
          authKind: "oauth",
          active: false,
          cachedCredits: {
            usedPercent: 30,
            periodType: "five_hour" as const,
            label: "Gemini Models · 5-hour window",
          },
          cachedQuotaUpdatedAt: "2026-12-12T16:30:00.000Z",
        },
      ];

      const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
        if (params.harnessId === ("antigravity" as HarnessId)) {
          if (params.action === "switchAccount") {
            antigravityActiveId = params.accountId;
          }
          return {
            harnessId: "antigravity" as HarnessId,
            mode: "single-slot",
            authenticated: true,
            activeAccountId: antigravityActiveId,
            accounts: antigravitySlots.map((s) => ({ ...s, active: s.id === antigravityActiveId })),
            methods: [{ id: "oauth", label: "Google OAuth", primitive: "browser-oauth" }],
          };
        }
        if (params.harnessId === ("claude-code" as HarnessId)) {
          return {
            harnessId: "claude-code" as HarnessId,
            mode: "single-slot",
            authenticated: false,
            accounts: [],
            methods: [secret, { id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
          };
        }
        if (
          ["codebuddy", "deepseek-harness", "device-agent", "qr-agent"].includes(params.harnessId)
        ) {
          const id = params.harnessId;
          const primitive =
            id === "device-agent" ? "device-code" : id === "qr-agent" ? "qr-image" : null;
          return {
            harnessId: id,
            mode: "single-slot",
            authenticated: true,
            accounts: [
              { id, label: `${id} profile`, active: true, authKind: primitive ?? "api-key" },
            ],
            methods: primitive ? [{ id, label: id, primitive }] : [secret],
          };
        }
        if (params.harnessId === ("workbuddy" as HarnessId)) {
          return {
            harnessId: "workbuddy" as HarnessId,
            mode: "external-app",
            authenticated: true,
            externalAppName: "WorkBuddy",
            accounts: [{ id: "wb-1", label: "wb@corp.com", authKind: "desktop", active: true }],
            methods: [{ id: "open", label: "Open WorkBuddy", primitive: "external-app-handoff" }],
          };
        }
        throw Object.assign(new Error("Unsupported"), { code: -32078 });
      });

      const page = createAccountsSettingsPage(
        rendererSettingsMessages("zh-CN"),
        () => ({
          listCodexAccounts: async () => ({
            version: 2 as const,
            currentAccountId: "cx-1",
            phase: "ready" as const,
            revision: 1,
            instanceId: "host-1",
            accounts: [
              { accountId: "cx-1", label: "Main", email: "codex@example.com", planType: "team" },
            ],
          }),
          ...(host === "progressive"
            ? {
                listHarnessAccountSources: async () => ({
                  sources: [
                    { harnessId: "deepseek-harness" as HarnessId, harnessName: "DeepSeek Harness" },
                  ],
                }),
                inspectHarnessAccount: async ({ harnessId }: { harnessId: HarnessId }) => ({
                  harnessId,
                  harnessName: "DeepSeek Harness",
                  account: null,
                }),
              }
            : {}),
          listHarnessAccounts: async () => ({
            accounts: [
              {
                harnessId: "antigravity",
                harnessName: "Antigravity CLI",
                credits: { usedPercent: 10, periodType: "five_hour" },
              },
              {
                harnessId: "deepseek-harness",
                harnessName: "DeepSeek Harness",
                label: "deepseek-harness profile",
              },
              {
                harnessId: "workbuddy",
                harnessName: "WorkBuddy",
                email: "wb@corp.com",
              },
            ],
          }),
          harnessAuth,
          credentialImports: async () => ({
            sources: [],
            targets: [{ harnessId: "pi", providers: ["openai-codex"], imports: [], others: [] }],
          }),
        }),
        () => ({
          snapshot: () => ({
            adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
            hosts: [
              {
                hostId: "local",
                active: true,
                agents: [
                  { agent: "antigravity", availability: "ready", error: null },
                  {
                    agent: "claude-code",
                    availability: "error",
                    error: { code: "authenticationRequired", message: "Sign in", retryable: false },
                  },
                  { agent: "codebuddy", availability: "ready", error: null },
                  { agent: "deepseek-harness", availability: "ready", error: null },
                  { agent: "device-agent", availability: "ready", error: null },
                  { agent: "qr-agent", availability: "ready", error: null },
                  { agent: "workbuddy", availability: "ready", error: null },
                  { agent: "grok", availability: "notInstalled", error: null },
                ],
              },
            ],
          }),
          refresh: async () => undefined,
          subscribe: () => () => undefined,
        }),
      );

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

      await vi.waitFor(() => {
        expect(content.textContent).toContain("chongwen623003@gmail.com");
      });

      // No legacy 22-pill bottom section or Manage jump button.
      expect(content.querySelector('[data-harness-auth-accounts-section="true"]')).toBeNull();
      expect(content.querySelector("[data-harness-auth-manage]")).toBeNull();

      // Uninstalled (grok) and external-app (workbuddy) are filtered out.
      expect(harnessAuth).not.toHaveBeenCalledWith(expect.objectContaining({ harnessId: "grok" }));
      expect(content.textContent).not.toContain("wb@corp.com");
      expect(content.textContent).not.toContain("codebuddy profile");
      for (const id of ["deepseek-harness", "device-agent", "qr-agent"]) {
        expect(content.textContent).toContain(`${id} profile`);
      }

      // Pi secondary section starts collapsed.
      const piToggle = content.querySelector<HTMLButtonElement>(".settings-pi-accounts__fold");
      expect(piToggle?.getAttribute("aria-expanded")).toBe("false");

      // All Antigravity accounts render directly as grouped rows with cached quota bars, per-slot refresh, and one-click Switch.
      expect(content.textContent).toContain("work.alt@gmail.com");
      const siblingRow = content.querySelector<HTMLElement>(
        '[data-harness-id="antigravity"][data-account-slot-id="ag-2"]',
      );
      expect(siblingRow?.dataset.sibling).toBe("true");
      expect(siblingRow?.textContent).toContain("70%");
      expect(siblingRow?.textContent).toContain("快照 ·");

      const refreshSlotBtn = content.querySelector<HTMLButtonElement>(
        '[data-accounts-refresh-harness="antigravity"][data-accounts-refresh-slot="ag-2"]',
      );
      expect(refreshSlotBtn).toBeTruthy();
      refreshSlotBtn!.click();
      await flushMicrotasks();
      expect(harnessAuth).toHaveBeenCalledWith({
        harnessId: "antigravity",
        action: "status",
        refresh: true,
        accountId: "ag-2",
      });

      const switchBtn = content.querySelector<HTMLButtonElement>(
        '[data-accounts-switch-harness="antigravity"][data-accounts-switch-slot="ag-2"]',
      );
      expect(switchBtn?.textContent).toBe("切换");

      // External client conflict (-32089) renders Chinese confirmation banner and retries with force: true.
      harnessAuth.mockRejectedValueOnce(
        Object.assign(new Error("External Antigravity client active"), { code: -32089 }),
      );
      switchBtn!.click();
      await flushMicrotasks();
      expect(content.textContent).toContain(
        host === "legacy"
          ? "检测到外部 Antigravity CLI 客户端正在活动"
          : "检测到外部 antigravity 客户端正在活动",
      );
      const forceBtn = content.querySelector<HTMLButtonElement>(
        '[data-accounts-force-action="switchAccount"]',
      );
      expect(forceBtn?.textContent).toBe("仍要切换");
      harnessAuth.mockImplementationOnce(async (params) => {
        if (params.action === "switchAccount") antigravityActiveId = params.accountId;
        return {
          harnessId: "antigravity" as HarnessId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: antigravityActiveId,
          accounts: antigravitySlots.map((s) => ({ ...s, active: s.id === antigravityActiveId })),
          methods: [{ id: "oauth", label: "Google OAuth", primitive: "browser-oauth" }],
          interruptedTurnCount: 2,
        };
      });
      forceBtn!.click();
      await flushMicrotasks();

      expect(harnessAuth).toHaveBeenCalledWith({
        harnessId: "antigravity",
        action: "switchAccount",
        accountId: "ag-2",
        force: true,
      });
      expect(content.textContent).toContain("已中断 2 个运行中会话");

      // Add account button opens single-column picker with only installed non-external-app agents.
      const addBtn = content.querySelector<HTMLButtonElement>(
        '[data-accounts-action="add-account"]',
      );
      expect(addBtn?.hidden).toBe(false);
      addBtn!.click();

      const pickerItems = [
        ...content.querySelectorAll<HTMLElement>("[data-accounts-picker-harness]"),
      ];
      expect(pickerItems.map((el) => el.dataset.accountsPickerHarness)).toEqual([
        "claude-code",
        "antigravity",
        "deepseek-harness",
        "device-agent",
        "qr-agent",
      ]);
      expect(
        content.querySelector('[data-accounts-picker-harness="deepseek-harness"]')?.textContent,
      ).toContain("API Key");

      cleanup?.();
      controller.abort();
    },
  );

  it("shows cached accounts immediately on reopen/refresh and shows loading instead of empty on cold start", async () => {
    clearAccountsPageSnapshot(document);
    const makeDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    type CodexList = {
      version: 2;
      currentAccountId: string | null;
      phase: "ready";
      revision: number;
      instanceId: string;
      accounts: Array<{ accountId: string; label: string; email?: string; planType?: string }>;
    };
    type CodexUsage = {
      accountId: string;
      accountCredits: { usedPercent: number; periodType: "five_hour" };
      freshness: "live";
      observedAt: string | null;
    };
    type HarnessInspect = {
      harnessId: HarnessId;
      harnessName: string;
      account: { email: string; credits: { usedPercent: number; periodType: "five_hour" } };
    };

    // 1. Cold start with no cache: pending RPCs show loading hint, never "尚未识别到当前身份".
    const coldCodex = makeDeferred<CodexList>();
    const coldUsage = makeDeferred<CodexUsage>();
    const coldSources = makeDeferred<{
      sources: Array<{ harnessId: HarnessId; harnessName: string }>;
    }>();
    const coldInspect = makeDeferred<HarnessInspect>();

    const firstContent = document.createElement("div");
    const firstCtrl = new AbortController();
    const firstPage = createAccountsSettingsPage(rendererSettingsMessages("zh-CN"), () => ({
      listCodexAccounts: () => coldCodex.promise,
      inspectCodexAccountUsage: () => coldUsage.promise,
      listHarnessAccountSources: () => coldSources.promise,
      inspectHarnessAccount: () => coldInspect.promise,
    }));
    const firstCleanup = firstPage.mount({
      content: firstContent,
      signal: firstCtrl.signal,
      runLatest: async (task, handlers) => {
        try {
          handlers.success(await task());
        } catch (error) {
          handlers.failure(error);
        }
      },
    });

    expect(firstContent.textContent).toContain("正在加载账号信息…");
    expect(firstContent.textContent).not.toContain("尚未识别到当前身份");

    coldCodex.resolve({
      version: 2,
      currentAccountId: "cx-1",
      phase: "ready",
      revision: 1,
      instanceId: "host-1",
      accounts: [{ accountId: "cx-1", label: "Main", email: "cached-codex@example.com" }],
    });
    coldUsage.resolve({
      accountId: "cx-1",
      accountCredits: { usedPercent: 20, periodType: "five_hour" },
      freshness: "live",
      observedAt: null,
    });
    coldSources.resolve({
      sources: [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }],
    });
    coldInspect.resolve({
      harnessId: "antigravity" as HarnessId,
      harnessName: "Antigravity CLI",
      account: {
        email: "cached-agy@gmail.com",
        credits: { usedPercent: 30, periodType: "five_hour" },
      },
    });

    await vi.waitFor(() => {
      expect(firstContent.textContent).toContain("cached-codex@example.com");
      expect(firstContent.textContent).toContain("80%");
      expect(firstContent.textContent).toContain("cached-agy@gmail.com");
      expect(firstContent.textContent).toContain("70%");
    });
    firstCleanup?.();
    firstCtrl.abort();

    // Age the cached snapshot past the fresh-skip window so reopen exercises stale-while-revalidate.
    const saved = readAccountsPageSnapshot(document);
    expect(saved).not.toBeNull();
    writeAccountsPageSnapshot(document, saved!, Date.now() - ACCOUNTS_SNAPSHOT_FRESH_MS - 1_000);

    // 2. Reopen page while all live RPCs are still pending: cached accounts & quotas paint synchronously!
    const reopenCodex = makeDeferred<CodexList>();
    const reopenUsage = makeDeferred<CodexUsage>();
    const reopenSources = makeDeferred<{
      sources: Array<{ harnessId: HarnessId; harnessName: string }>;
    }>();
    const reopenInspect = makeDeferred<HarnessInspect>();
    const manualUsage = makeDeferred<CodexUsage>();
    const manualInspect = makeDeferred<HarnessInspect>();

    const secondContent = document.createElement("div");
    const secondCtrl = new AbortController();
    let usageCall = 0;
    let inspectCall = 0;
    const secondPage = createAccountsSettingsPage(rendererSettingsMessages("zh-CN"), () => ({
      listCodexAccounts: () => reopenCodex.promise,
      inspectCodexAccountUsage: () =>
        ++usageCall === 1 ? reopenUsage.promise : manualUsage.promise,
      listHarnessAccountSources: () => reopenSources.promise,
      inspectHarnessAccount: () =>
        ++inspectCall === 1 ? reopenInspect.promise : manualInspect.promise,
    }));
    const secondCleanup = secondPage.mount({
      content: secondContent,
      signal: secondCtrl.signal,
      runLatest: async (task, handlers) => {
        try {
          handlers.success(await task());
        } catch (error) {
          handlers.failure(error);
        }
      },
    });

    // Synchronously visible before any RPC settles.
    expect(secondContent.textContent).toContain("cached-codex@example.com");
    expect(secondContent.textContent).toContain("80%");
    expect(secondContent.textContent).toContain("cached-agy@gmail.com");
    expect(secondContent.textContent).toContain("70%");
    expect(secondContent.textContent).not.toContain("尚未识别到当前身份");

    // Live responses smoothly replace cached values.
    reopenCodex.resolve({
      version: 2,
      currentAccountId: "cx-1",
      phase: "ready",
      revision: 1,
      instanceId: "host-2",
      accounts: [{ accountId: "cx-1", label: "Main", email: "cached-codex@example.com" }],
    });
    reopenUsage.resolve({
      accountId: "cx-1",
      accountCredits: { usedPercent: 10, periodType: "five_hour" },
      freshness: "live",
      observedAt: null,
    });
    reopenSources.resolve({
      sources: [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }],
    });
    reopenInspect.resolve({
      harnessId: "antigravity" as HarnessId,
      harnessName: "Antigravity CLI",
      account: {
        email: "cached-agy@gmail.com",
        credits: { usedPercent: 15, periodType: "five_hour" },
      },
    });

    await vi.waitFor(() => {
      expect(secondContent.textContent).toContain("90%");
      expect(secondContent.textContent).toContain("85%");
    });

    // 3. Clicking manual refresh keeps existing accounts & quotas visible while refreshing, then updates in place.
    const refreshBtn = secondContent.querySelector<HTMLButtonElement>(
      'button[aria-label="刷新额度"]',
    );
    expect(refreshBtn).toBeTruthy();
    refreshBtn!.click();
    await flushMicrotasks();

    expect(secondContent.textContent).toContain("cached-codex@example.com");
    expect(secondContent.textContent).toContain("90%");
    expect(secondContent.textContent).toContain("cached-agy@gmail.com");
    expect(secondContent.textContent).toContain("85%");
    expect(secondContent.textContent).not.toContain("尚未识别到当前身份");

    manualUsage.resolve({
      accountId: "cx-1",
      accountCredits: { usedPercent: 5, periodType: "five_hour" },
      freshness: "live",
      observedAt: null,
    });
    manualInspect.resolve({
      harnessId: "antigravity" as HarnessId,
      harnessName: "Antigravity CLI",
      account: {
        email: "cached-agy@gmail.com",
        credits: { usedPercent: 40, periodType: "five_hour" },
      },
    });

    await vi.waitFor(() => {
      expect(secondContent.textContent).toContain("95%");
      expect(secondContent.textContent).toContain("60%");
    });

    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    secondCleanup?.();
    secondCtrl.abort();
  });

  it("pauses and resumes per-account quota probing across Codex, external active Harnesses, and standby slots, and hides disabled Agents", async () => {
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);

    const inspectCodexAccountUsage = vi.fn(async ({ accountId }: { accountId: string }) => ({
      accountId,
      accountCredits: { usedPercent: 25, periodType: "five_hour" as const },
      freshness: "live" as const,
      observedAt: null,
    }));
    const inspectHarnessAccount = vi.fn(async ({ harnessId }: { harnessId: HarnessId }) => ({
      harnessId,
      harnessName: harnessId === "antigravity" ? "Antigravity CLI" : "Grok",
      account: {
        email: harnessId === "antigravity" ? "active-agy@gmail.com" : "grok@example.com",
        credits: { usedPercent: 15, periodType: "five_hour" as const },
      },
    }));
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === "antigravity") {
        return {
          harnessId: "antigravity" as HarnessId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "ag-1",
          accounts: [
            {
              id: "ag-1",
              label: "active-agy@gmail.com",
              email: "active-agy@gmail.com",
              authKind: "oauth",
              active: true,
            },
            {
              id: "ag-2",
              label: "standby-agy@gmail.com",
              email: "standby-agy@gmail.com",
              authKind: "oauth",
              active: false,
              cachedCredits: { usedPercent: 40, periodType: "five_hour" },
              cachedQuotaUpdatedAt: "2026-12-13T10:00:00.000Z",
            },
          ],
          methods: [{ id: "oauth", label: "Google OAuth", primitive: "browser-oauth" }],
        };
      }
      if (params.harnessId === "grok") {
        return {
          harnessId: "grok" as HarnessId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "gk-1",
          accounts: [
            {
              id: "gk-1",
              label: "grok@example.com",
              email: "grok@example.com",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [{ id: "oauth", label: "Grok OAuth", primitive: "browser-oauth" }],
        };
      }
      throw Object.assign(new Error("Unsupported"), { code: -32078 });
    });

    const content = document.createElement("div");
    const controller = new AbortController();
    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          currentAccountId: "cx-1",
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
          accounts: [
            { accountId: "cx-1", label: "Main", email: "codex-a@example.com" },
            { accountId: "cx-2", label: "Alt", email: "codex-b@example.com" },
          ],
        }),
        inspectCodexAccountUsage,
        listHarnessAccountSources: async () => ({
          sources: [
            { harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" },
            { harnessId: "grok" as HarnessId, harnessName: "Grok" },
            { harnessId: "deepseek-harness" as HarnessId, harnessName: "DeepSeek Harness" },
          ],
        }),
        inspectHarnessAccount,
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [
                { agent: "antigravity", availability: "ready", error: null },
                { agent: "grok", availability: "ready", error: null },
                { agent: "deepseek-harness", availability: "disabled" as never, error: null },
              ],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    await vi.waitFor(() => {
      expect(content.textContent).toContain("codex-b@example.com");
      expect(content.textContent).toContain("standby-agy@gmail.com");
      expect(content.textContent).toContain("grok@example.com");
    });

    // Disabled agent (deepseek-harness) is never inspected or shown.
    expect(inspectHarnessAccount).not.toHaveBeenCalledWith(
      expect.objectContaining({ harnessId: "deepseek-harness" }),
    );
    expect(content.textContent).not.toContain("DeepSeek Harness");

    // Pause Codex Alt, Antigravity standby ag-2, and Grok (via overflow menu).
    const refreshRow = (id: string) =>
      content.querySelector<HTMLButtonElement>(`[data-accounts-refresh-slot="${id}"]`)!;
    const paused = (key: string) =>
      content.querySelector<HTMLElement>(`[data-accounts-probe-toggle="${key}"]`)!.dataset.paused;

    // Pausing while an explicit read is in flight must not discard that response.
    inspectCodexAccountUsage.mockClear();
    inspectCodexAccountUsage.mockResolvedValueOnce({
      accountId: "cx-2",
      accountCredits: { usedPercent: 9, periodType: "five_hour" },
      freshness: "live",
      observedAt: null,
    });
    refreshRow("cx-2").click();
    expect(refreshRow("cx-2").dataset.loading).toBe("true");
    content.querySelector<HTMLButtonElement>('[data-accounts-probe-toggle="codex:cx-2"]')!.click();
    await vi.waitFor(() => expect(refreshRow("cx-2").disabled).toBe(false));
    const refreshed = refreshRow("cx-2").closest(".settings-account-slot");
    expect(refreshed?.textContent).toContain("刷新成功");
    expect(refreshed?.textContent).toContain("91%");
    expect(paused("codex:cx-2")).toBe("true");
    expect(inspectCodexAccountUsage.mock.calls).toEqual([[{ accountId: "cx-2", refresh: true }]]);

    const pauseStandbyAgy = content.querySelector<HTMLButtonElement>(
      '[data-accounts-probe-toggle="harness:antigravity:slot:ag-2"]',
    );
    expect(pauseStandbyAgy).toBeTruthy();
    pauseStandbyAgy!.click();

    const grokOverflow = content.querySelector<HTMLButtonElement>(
      '[data-accounts-overflow-trigger="grok"]',
    );
    expect(grokOverflow).toBeTruthy();
    grokOverflow!.click();
    const grokPauseItem = content.querySelector<HTMLButtonElement>(
      '[data-accounts-overflow-action="toggle-quota-probe"]',
    );
    expect(grokPauseItem?.textContent).toContain("暂停额度探查");
    grokPauseItem!.click();

    expect(content.textContent).toContain("已暂停探查");
    // A one-shot check does not resume a paused slot or fan out to other accounts.
    inspectCodexAccountUsage.mockClear();
    inspectHarnessAccount.mockClear();
    harnessAuth.mockClear();
    refreshRow("ag-2").click();
    expect(refreshRow("ag-2").closest(".settings-account-slot")?.textContent).toContain("刷新中");
    await vi.waitFor(() => expect(refreshRow("ag-2").disabled).toBe(false));
    expect(harnessAuth.mock.calls.map(([params]) => params)).toEqual([
      { harnessId: "antigravity", action: "status", accountId: "ag-2", refresh: true },
    ]);
    expect(paused("harness:antigravity:slot:ag-2")).toBe("true");
    // This fixture returned the old snapshot with the same observation timestamp.
    expect(refreshRow("ag-2").closest(".settings-account-slot")?.textContent).toContain("上次结果");
    expect(inspectHarnessAccount).not.toHaveBeenCalled();
    expect(inspectCodexAccountUsage).not.toHaveBeenCalled();

    harnessAuth.mockClear();
    refreshRow("ag-1").click();
    await vi.waitFor(() => expect(refreshRow("ag-1").disabled).toBe(false));
    expect(inspectHarnessAccount.mock.calls).toEqual([
      [{ harnessId: "antigravity", refresh: true }],
    ]);
    expect(refreshRow("ag-1").closest(".settings-account-slot")?.textContent).toContain("刷新成功");
    expect(harnessAuth).not.toHaveBeenCalled();

    inspectHarnessAccount.mockClear();
    refreshRow("cx-2").click();
    await vi.waitFor(() => expect(refreshRow("cx-2").disabled).toBe(false));
    expect(inspectCodexAccountUsage.mock.calls).toEqual([[{ accountId: "cx-2", refresh: true }]]);
    expect(paused("codex:cx-2")).toBe("true");
    expect(inspectHarnessAccount).not.toHaveBeenCalled();
    expect(harnessAuth).not.toHaveBeenCalled();

    inspectCodexAccountUsage.mockClear();
    inspectHarnessAccount.mockClear();
    harnessAuth.mockClear();

    // Global toolbar refresh skips paused Codex account, paused Grok harness, and passes skipAccountIds for ag-2.
    const refreshBtn = content.querySelector<HTMLButtonElement>('button[aria-label="刷新额度"]');
    refreshBtn!.click();
    await vi.waitFor(() => {
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "cx-1", refresh: true });
      expect(inspectHarnessAccount).toHaveBeenCalledWith(
        expect.objectContaining({ harnessId: "antigravity", refresh: true }),
      );
      expect(harnessAuth).toHaveBeenCalledWith({
        harnessId: "antigravity",
        action: "status",
        refresh: true,
        skipAccountIds: ["ag-2"],
      });
    });
    expect(inspectCodexAccountUsage).not.toHaveBeenCalledWith({ accountId: "cx-2" });
    expect(inspectHarnessAccount).not.toHaveBeenCalledWith(
      expect.objectContaining({ harnessId: "grok" }),
    );

    // Resuming Codex Alt triggers a targeted usage refresh immediately.
    inspectCodexAccountUsage.mockClear();
    const resumeCodexAlt = content.querySelector<HTMLButtonElement>(
      '[data-accounts-probe-toggle="codex:cx-2"]',
    );
    expect(resumeCodexAlt?.dataset.paused).toBe("true");
    resumeCodexAlt!.click();
    await vi.waitFor(() => {
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "cx-2" });
    });

    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    cleanup?.();
    controller.abort();
  });

  it("updates an open Add Account picker as slower probes resolve and hides divergent group providers", async () => {
    const doc = makeDoc("accounts-picker-live-update");
    const content = doc.createElement("div");
    doc.body.append(content);
    const controller = new AbortController();

    let resolvePi!: (status: HarnessAuthStatus) => void;
    const piPending = new Promise<HarnessAuthStatus>((resolve) => {
      resolvePi = resolve;
    });

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === "pi") {
        return piPending;
      }
      return {
        harnessId: "antigravity" as HarnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: "ag-1",
        accounts: [
          {
            id: "ag-1",
            label: "a@example.com",
            email: "a@example.com",
            provider: "google",
            active: true,
          },
          {
            id: "ag-2",
            label: "b@example.com",
            email: "b@example.com",
            provider: "google",
            active: false,
          },
        ],
        methods: [{ id: "agy-oauth", label: "Google", primitive: "browser-oauth" }],
      };
    });

    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: vi.fn(async () => ({
          version: 2 as const,
          accounts: [],
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
        })),
        listHarnessAccountSources: vi.fn(async () => ({
          sources: [
            { harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" },
            { harnessId: "pi" as HarnessId, harnessName: "Pi" },
          ],
        })),
        inspectHarnessAccount: vi.fn(async () => ({ account: null })),
        listHarnessPlugins: vi.fn(async () => ({ plugins: [] })),
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              label: "Local",
              connected: true,
              state: "ready",
              agents: [
                { agent: "antigravity", availability: "available" as const, error: null },
                { agent: "pi", availability: "available" as const, error: null },
              ],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    // Wait for fast Antigravity probe so + 添加账号 becomes visible while Pi is still pending.
    let addBtn: HTMLButtonElement | null = null;
    await vi.waitFor(() => {
      addBtn =
        [...content.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
          btn.textContent?.includes("添加账号"),
        ) ?? null;
      expect(addBtn && !addBtn.hidden).toBe(true);
    });

    addBtn!.click();
    const dialog = content.querySelector<HTMLDialogElement>(
      'dialog[data-accounts-add-dialog="true"]',
    );
    expect(dialog).toBeTruthy();
    expect(dialog!.querySelector('[data-accounts-picker-harness="antigravity"]')).toBeTruthy();
    expect(dialog!.querySelector('[data-accounts-picker-harness="pi"]')).toBeNull();

    // Now resolve Pi while the picker dialog is still open with multiple distinct providers.
    resolvePi({
      harnessId: "pi" as HarnessId,
      mode: "coexistence",
      authenticated: true,
      accounts: [
        { id: "pi:anthropic", label: "Anthropic", provider: "anthropic", active: false },
        { id: "pi:deepseek", label: "DeepSeek", provider: "deepseek", active: false },
      ],
      methods: [{ id: "api-key", label: "API Key", primitive: "secret-form" }],
    });

    await vi.waitFor(() => {
      expect(dialog!.querySelector('[data-accounts-picker-harness="pi"]')).toBeTruthy();
    });

    dialog!.querySelector<HTMLButtonElement>(".accounts-cmd__close")!.click();

    await vi.waitFor(() => {
      const agyGroup = content.querySelector('[data-harness-group="antigravity"]');
      const piGroup = content.querySelector('[data-harness-group="pi"]');
      expect(agyGroup?.querySelector(".settings-account-group__provider")?.textContent).toBe(
        "google",
      );
      expect(piGroup).toBeTruthy();
      expect(piGroup?.querySelector(".settings-account-group__provider")).toBeNull();
    });

    clearAccountsPageSnapshot(doc);
    clearPausedAccountProbes(doc);
    cleanup?.();
    controller.abort();
  });

  it("ignores stale refresh and loginStatus poll replies after mutations and preserves active secret-form typing", async () => {
    vi.useFakeTimers();
    const doc = makeDoc("harness-auth-race-guards");
    const root = doc.createElement("div");
    doc.body.append(root);
    const controller = new AbortController();

    const signedOutDeviceStatus: HarnessAuthStatus = {
      harnessId: "claude-code" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "device", label: "Device sign-in", primitive: "device-code" }],
    };
    const waitingDeviceStatus: HarnessAuthStatus = {
      ...signedOutDeviceStatus,
      activeLogin: {
        loginId: "dev-race-1",
        methodId: "device",
        primitive: "device-code",
        state: "waiting",
        verificationUri: "https://example.com/activate",
        userCode: "NEW-1234",
      },
    };
    writeHarnessAuthCachedStatus(doc, "local", "claude-code" as HarnessId, signedOutDeviceStatus);

    let resolveStaleRefresh!: (status: HarnessAuthStatus) => void;
    let resolveStalePoll!: (status: HarnessAuthStatus) => void;
    let loginStatusCalls = 0;

    const harnessAuth = vi.fn((params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status") {
        return new Promise((resolve) => {
          resolveStaleRefresh = resolve;
        });
      }
      if (params.action === "loginStart") {
        return Promise.resolve(waitingDeviceStatus);
      }
      if (params.action === "loginStatus") {
        loginStatusCalls += 1;
        return new Promise((resolve) => {
          resolveStalePoll = resolve;
        });
      }
      if (params.action === "loginCancel") {
        return Promise.resolve(signedOutDeviceStatus);
      }
      return Promise.resolve(signedOutDeviceStatus);
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      harnessAuthEnglish,
      { harnessId: "claude-code" as HarnessId },
    );
    root.append(panel.element);

    // 1. Fire refresh(), then start login before refresh() returns.
    const refreshPromise = panel.refresh();
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
      .click();
    await flushMicrotasks();
    expect(panel.element.querySelector('[data-harness-auth-code="NEW-1234"]')).toBeTruthy();

    // Slower stale refresh resolves with old signed-out status -> must be ignored.
    resolveStaleRefresh(signedOutDeviceStatus);
    await refreshPromise;
    await flushMicrotasks();
    expect(panel.element.querySelector('[data-harness-auth-code="NEW-1234"]')).toBeTruthy();

    // 2. Advance 1.5s so loginStatus poll is in flight, then click Cancel before poll returns.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(loginStatusCalls).toBe(1);

    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="cancel-login"]')!
      .click();
    await flushMicrotasks();
    expect(panel.element.querySelector('[data-harness-auth-code="NEW-1234"]')).toBeNull();

    // Slower poll resolves with old waiting login -> must NOT resurrect activeLogin or restart polling.
    resolveStalePoll(waitingDeviceStatus);
    await flushMicrotasks();
    expect(panel.element.querySelector('[data-harness-auth-code="NEW-1234"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(loginStatusCalls).toBe(1);

    controller.abort();

    // 3. Unchanged refresh must not destructively replace secret-form DOM while user is typing.
    const secretController = new AbortController();
    const secretRoot = doc.createElement("div");
    doc.body.append(secretRoot);
    const secretStatus: HarnessAuthStatus = {
      harnessId: "opencode" as HarnessId,
      mode: "coexistence",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "api-key",
          label: "API Key",
          primitive: "secret-form",
          fields: [{ id: "apiKey", label: "API Key", type: "secret", required: true }],
        },
      ],
    };
    writeHarnessAuthCachedStatus(doc, "local", "opencode" as HarnessId, secretStatus);
    let resolveSecretRefresh!: (status: HarnessAuthStatus) => void;
    const secretHarnessAuth = vi.fn(
      () =>
        new Promise<HarnessAuthStatus>((resolve) => {
          resolveSecretRefresh = resolve;
        }),
    );

    const secretPanel = mountHarnessAuthPanel(
      secretRoot,
      secretController.signal,
      () => ({ harnessAuth: secretHarnessAuth }),
      harnessAuthEnglish,
      { harnessId: "opencode" as HarnessId },
    );
    secretRoot.append(secretPanel.element);

    const secretRefreshPromise = secretPanel.refresh();
    const passwordInput = secretPanel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="apiKey"]',
    )!;
    passwordInput.focus();
    passwordInput.value = "sk-in-progress-secret";

    resolveSecretRefresh({
      ...secretStatus,
      methods: secretStatus.methods.map((method) => ({ ...method })),
    });
    await secretRefreshPromise;

    const afterRefreshInput = secretPanel.element.querySelector<HTMLInputElement>(
      'input[data-harness-auth-field="apiKey"]',
    );
    expect(afterRefreshInput).toBe(passwordInput);
    expect(afterRefreshInput?.value).toBe("sk-in-progress-secret");
    secretController.abort();
  });

  it("notifies completion and preserves activeLogin.error when refresh(false) resumes an active login", async () => {
    const doc = makeDoc("resume-login-refresh-false");
    const root = doc.createElement("div");
    doc.body.append(root);

    const pendingStatus = (loginId: string): HarnessAuthStatus => ({
      harnessId: "grok" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
      activeLogin: {
        loginId,
        methodId: "oauth",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "https://example.com/auth",
      },
    });

    // Case 1: Resumed login succeeds with activeLogin.state === "succeeded".
    writeHarnessAuthCachedStatus(doc, "local", "grok" as HarnessId, pendingStatus("resume-ok-1"));
    const onAuthChanged1 = vi.fn();
    const onLoginSuccess1 = vi.fn();
    const c1 = new AbortController();
    const p1 = mountHarnessAuthPanel(
      root,
      c1.signal,
      () => ({
        harnessAuth: vi.fn(async () => ({
          harnessId: "grok" as HarnessId,
          mode: "single-slot" as const,
          authenticated: true,
          activeAccountId: "gk-1",
          accounts: [
            {
              id: "gk-1",
              label: "alice@example.com",
              email: "alice@example.com",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" as const }],
          activeLogin: {
            loginId: "resume-ok-1",
            methodId: "oauth",
            primitive: "browser-oauth" as const,
            state: "succeeded" as const,
          },
        })),
      }),
      harnessAuthEnglish,
      {
        harnessId: "grok" as HarnessId,
        onAuthChanged: onAuthChanged1,
        onLoginSuccess: onLoginSuccess1,
      },
    );
    root.append(p1.element);
    await p1.refresh(false);
    expect(onAuthChanged1).toHaveBeenCalledTimes(1);
    expect(onLoginSuccess1).toHaveBeenCalledTimes(1);
    c1.abort();

    // Case 2: Resumed login completes with cleared activeLogin and updated accounts.
    writeHarnessAuthCachedStatus(doc, "local", "grok" as HarnessId, pendingStatus("resume-ok-2"));
    const onAuthChanged2 = vi.fn();
    const onLoginSuccess2 = vi.fn();
    const c2 = new AbortController();
    const p2 = mountHarnessAuthPanel(
      root,
      c2.signal,
      () => ({
        harnessAuth: vi.fn(async () => ({
          harnessId: "grok" as HarnessId,
          mode: "single-slot" as const,
          authenticated: true,
          activeAccountId: "gk-2",
          accounts: [
            {
              id: "gk-2",
              label: "bob@example.com",
              email: "bob@example.com",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" as const }],
        })),
      }),
      harnessAuthEnglish,
      {
        harnessId: "grok" as HarnessId,
        onAuthChanged: onAuthChanged2,
        onLoginSuccess: onLoginSuccess2,
      },
    );
    root.append(p2.element);
    await p2.refresh(false);
    expect(onAuthChanged2).toHaveBeenCalledTimes(1);
    expect(onLoginSuccess2).toHaveBeenCalledTimes(1);
    c2.abort();

    // Case 3: Resumed login fails with activeLogin.error only (no top-level status.error).
    // Notifies onAuthChanged so parent state clears any pending-login banner, without calling onLoginSuccess.
    writeHarnessAuthCachedStatus(doc, "local", "grok" as HarnessId, pendingStatus("resume-fail"));
    const onAuthChanged3 = vi.fn();
    const onLoginSuccess3 = vi.fn();
    const c3 = new AbortController();
    const p3 = mountHarnessAuthPanel(
      root,
      c3.signal,
      () => ({
        harnessAuth: vi.fn(async () => ({
          harnessId: "grok" as HarnessId,
          mode: "single-slot" as const,
          authenticated: false,
          accounts: [],
          methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" as const }],
          activeLogin: {
            loginId: "resume-fail",
            methodId: "oauth",
            primitive: "browser-oauth" as const,
            state: "failed" as const,
            error: "Browser sign-in was denied",
          },
        })),
      }),
      harnessAuthEnglish,
      {
        harnessId: "grok" as HarnessId,
        onAuthChanged: onAuthChanged3,
        onLoginSuccess: onLoginSuccess3,
      },
    );
    root.append(p3.element);
    await p3.refresh(false);
    expect(onAuthChanged3).toHaveBeenCalledTimes(1);
    expect(onAuthChanged3).toHaveBeenCalledWith(
      expect.objectContaining({
        activeLogin: expect.objectContaining({ state: "failed" }),
      }),
    );
    expect(onLoginSuccess3).not.toHaveBeenCalled();
    expect(p3.element.querySelector('[role="alert"]')?.textContent).toBe(
      "Browser sign-in was denied",
    );
    c3.abort();
  });

  it("keeps multi-account slot quota probe controls accessible at <= 560px container widths", async () => {
    const narrowBlockMatch = accountsCss.match(
      /@container\s*\(max-width:\s*560px\)\s*\{([\s\S]*?)\n\}/u,
    );
    expect(narrowBlockMatch).toBeTruthy();
    const narrowBlock = narrowBlockMatch![1]!;
    // Grouped slots must keep the actions track for per-slot probe toggles and never hide non-empty actions.
    expect(narrowBlock).not.toMatch(
      /\.settings-account-slot\s+\.settings-account-row__actions\s*\{\s*display:\s*none/u,
    );
    expect(narrowBlock).toMatch(
      /\.settings-account-slot\s+\.settings-account-row__grid\s*\{[^}]*grid-template-areas:\s*"person actions"/u,
    );

    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    const content = document.createElement("div");
    const controller = new AbortController();
    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          accounts: [],
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
        }),
        listHarnessAccountSources: async () => ({
          sources: [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }],
        }),
        inspectHarnessAccount: async () => ({
          harnessId: "antigravity" as HarnessId,
          harnessName: "Antigravity CLI",
          account: {
            email: "active@gmail.com",
            credits: { usedPercent: 10, periodType: "five_hour" as const },
          },
        }),
        harnessAuth: async () => ({
          harnessId: "antigravity" as HarnessId,
          mode: "single-slot" as const,
          authenticated: true,
          activeAccountId: "ag-1",
          accounts: [
            {
              id: "ag-1",
              label: "active@gmail.com",
              email: "active@gmail.com",
              authKind: "oauth",
              active: true,
            },
            {
              id: "ag-2",
              label: "standby@gmail.com",
              email: "standby@gmail.com",
              authKind: "oauth",
              active: false,
              cachedCredits: { usedPercent: 45, periodType: "five_hour" as const },
            },
          ],
          methods: [{ id: "oauth", label: "Google", primitive: "browser-oauth" as const }],
        }),
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [{ agent: "antigravity", availability: "ready" as const, error: null }],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    await vi.waitFor(() => {
      expect(content.querySelectorAll(".settings-account-slot")).toHaveLength(2);
    });

    for (const slot of content.querySelectorAll<HTMLElement>(".settings-account-slot")) {
      const actions = slot.querySelector<HTMLElement>(".settings-account-row__actions");
      expect(actions).toBeTruthy();
      expect(actions?.getAttribute("aria-hidden")).toBeNull();
      const probeBtn = actions?.querySelector<HTMLButtonElement>("[data-accounts-probe-toggle]");
      expect(probeBtn).toBeTruthy();
      expect(probeBtn?.dataset.accountFocus).toBe(`probe:${probeBtn?.dataset.accountsProbeToggle}`);
    }

    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    cleanup?.();
    controller.abort();
  });

  it("prevents stale probeAuthCandidates replies from overwriting newer slot switches or Add Account completions", async () => {
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);

    const initialStatus: HarnessAuthStatus = {
      harnessId: "antigravity" as HarnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "ag-1",
      accounts: [
        {
          id: "ag-1",
          label: "first@gmail.com",
          email: "first@gmail.com",
          authKind: "oauth",
          active: true,
        },
        {
          id: "ag-2",
          label: "second@gmail.com",
          email: "second@gmail.com",
          authKind: "oauth",
          active: false,
        },
      ],
      methods: [{ id: "oauth", label: "Google", primitive: "browser-oauth" }],
    };
    const switchedStatus: HarnessAuthStatus = {
      ...initialStatus,
      activeAccountId: "ag-2",
      accounts: initialStatus.accounts.map((acc) => ({ ...acc, active: acc.id === "ag-2" })),
    };

    // Seed cached snapshot so rows are interactive immediately while initial probe is in flight.
    writeAccountsPageSnapshot(document, {
      codex: { accounts: [], currentAccountId: null, phase: "ready" },
      codexUsage: {},
      harnessAccounts: [],
      sourceHarnessIds: ["antigravity"],
      authByHarness: [initialStatus],
      plugins: [],
    });

    let resolveInitialProbe!: (status: HarnessAuthStatus) => void;
    let resolveResyncProbe!: (status: HarnessAuthStatus) => void;
    let statusCalls = 0;
    let harnessAccountsListener: (() => void) | null = null;

    const harnessAuth = vi.fn((params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId !== ("antigravity" as HarnessId)) {
        return Promise.reject(Object.assign(new Error("Auth unsupported"), { code: -32078 }));
      }
      if (params.action === "status") {
        statusCalls += 1;
        return new Promise((resolve) => {
          if (statusCalls === 1) resolveInitialProbe = resolve;
          else resolveResyncProbe = resolve;
        });
      }
      if (params.action === "switchAccount") {
        return Promise.resolve(switchedStatus);
      }
      if (params.action === "loginStart") {
        return Promise.resolve({
          ...switchedStatus,
          activeAccountId: "ag-3",
          accounts: [
            ...switchedStatus.accounts.map((acc) => ({ ...acc, active: false })),
            {
              id: "ag-3",
              label: "third@gmail.com",
              email: "third@gmail.com",
              authKind: "oauth",
              active: true,
            },
          ],
          activeLogin: {
            loginId: "login-3",
            methodId: "oauth",
            primitive: "browser-oauth",
            state: "succeeded",
          },
        });
      }
      return Promise.resolve(switchedStatus);
    });

    const content = document.createElement("div");
    const controller = new AbortController();
    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          accounts: [],
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
        }),
        listHarnessAccountSources: async () => ({
          sources: [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }],
        }),
        inspectHarnessAccount: async () => ({ account: null }),
        subscribeHarnessAccounts: (listener) => {
          harnessAccountsListener = () => listener({ harnessId: "antigravity" as HarnessId });
          return () => {
            harnessAccountsListener = null;
          };
        },
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [{ agent: "antigravity", availability: "ready" as const, error: null }],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    expect(statusCalls).toBe(1);

    // 1. User switches to ag-2 while initial probe is still pending.
    const switchBtn = content.querySelector<HTMLButtonElement>(
      '[data-accounts-switch-harness="antigravity"][data-accounts-switch-slot="ag-2"]',
    );
    expect(switchBtn).toBeTruthy();
    switchBtn!.click();

    await vi.waitFor(() => {
      const ag2Slot = content.querySelector<HTMLElement>('[data-account-slot-id="ag-2"]');
      expect(ag2Slot?.dataset.active).toBe("true");
    });

    // Late initial probe resolves with stale ag-1 active -> must be ignored.
    resolveInitialProbe(initialStatus);
    await flushMicrotasks();

    expect(
      content.querySelector<HTMLElement>('[data-account-slot-id="ag-2"]')?.dataset.active,
    ).toBe("true");
    expect(
      readHarnessAuthCachedStatus(document, "local", "antigravity" as HarnessId)?.activeAccountId,
    ).toBe("ag-2");
    expect(
      readAccountsPageSnapshot(document)?.authByHarness.find((s) => s.harnessId === "antigravity")
        ?.activeAccountId,
    ).toBe("ag-2");

    // 2. Trigger resync probe, then complete Add Account before resync resolves.
    harnessAccountsListener?.();
    await vi.waitFor(() => expect(statusCalls).toBe(2));

    const addBtn = content.querySelector<HTMLButtonElement>('[data-accounts-action="add-account"]');
    addBtn!.click();
    const pickerRow = content.querySelector<HTMLButtonElement>(
      '[data-accounts-picker-harness="antigravity"]',
    );
    pickerRow!.click();
    const startLoginBtn = content.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="start-login"]',
    );
    startLoginBtn!.click();

    await vi.waitFor(() => {
      expect(
        content.querySelector<HTMLElement>('[data-account-slot-id="ag-3"]')?.dataset.active,
      ).toBe("true");
    });

    // Late resync probe resolves with older ag-2 status -> must not overwrite ag-3.
    resolveResyncProbe(switchedStatus);
    await flushMicrotasks();

    expect(
      content.querySelector<HTMLElement>('[data-account-slot-id="ag-3"]')?.dataset.active,
    ).toBe("true");
    expect(
      readAccountsPageSnapshot(document)?.authByHarness.find((s) => s.harnessId === "antigravity")
        ?.activeAccountId,
    ).toBe("ag-3");

    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    cleanup?.();
    controller.abort();
  });

  it("stops Escape propagation in nested Add Account dialog so outer Web Settings modal stays open", async () => {
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);

    const doc = makeDoc("nested-dialog-escape");
    const content = doc.createElement("div");
    doc.body.append(content);
    const controller = new AbortController();

    const outerEscapeListener = vi.fn((event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
    });
    const outerHandledEscape = vi.fn();
    const onOuterDocKeyDown = (event: KeyboardEvent): void => {
      outerEscapeListener(event);
      if (event.key === "Escape" && !event.defaultPrevented) {
        outerHandledEscape();
      }
    };
    doc.addEventListener("keydown", onOuterDocKeyDown);

    const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => ({
      harnessId: "claude-code" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
    }));

    const page = createAccountsSettingsPage(
      rendererSettingsMessages("en"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          accounts: [],
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
        }),
        listHarnessAccounts: async () => ({ accounts: [] }),
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [{ agent: "claude-code", availability: "ready" as const, error: null }],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    await vi.waitFor(() => {
      const addBtn = content.querySelector<HTMLButtonElement>(
        '[data-accounts-action="add-account"]',
      );
      expect(addBtn && !addBtn.hidden).toBe(true);
    });

    // 1. Picker step: pressing Escape in search input closes only the inner dialog.
    const addBtn = content.querySelector<HTMLButtonElement>('[data-accounts-action="add-account"]');
    addBtn!.click();
    const pickerDialog = content.querySelector<HTMLDialogElement>(
      'dialog[data-accounts-add-dialog="true"]',
    );
    expect(pickerDialog).toBeTruthy();
    const searchInput = pickerDialog!.querySelector<HTMLInputElement>("input.accounts-cmd__input");
    expect(searchInput).toBeTruthy();

    const firstEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    searchInput!.dispatchEvent(firstEscape);
    expect(firstEscape.defaultPrevented).toBe(true);
    expect(content.querySelector('dialog[data-accounts-add-dialog="true"]')).toBeNull();
    expect(outerHandledEscape).not.toHaveBeenCalled();

    // 2. Pressing Escape again once the nested dialog is gone reaches the outer modal listener.
    const secondEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    doc.body.dispatchEvent(secondEscape);
    expect(outerHandledEscape).toHaveBeenCalledTimes(1);

    // 3. Auth step: pressing Escape even when focus falls to document.body closes only the inner dialog.
    addBtn!.click();
    const row = content.querySelector<HTMLButtonElement>(
      '[data-accounts-picker-harness="claude-code"]',
    );
    expect(row).toBeTruthy();
    row!.click();
    expect(
      content.querySelector(
        'dialog[data-accounts-add-dialog="true"][data-accounts-dialog-step="auth"]',
      ),
    ).toBeTruthy();

    const authEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    doc.body.dispatchEvent(authEscape);
    expect(authEscape.defaultPrevented).toBe(true);
    expect(content.querySelector('dialog[data-accounts-add-dialog="true"]')).toBeNull();
    expect(outerHandledEscape).toHaveBeenCalledTimes(1);

    doc.removeEventListener("keydown", onOuterDocKeyDown);
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    cleanup?.();
    controller.abort();
  });

  it("clears the active-login banner when a resumed pending login transitions to failed during polling", async () => {
    vi.useFakeTimers();
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);

    const content = document.createElement("div");
    document.body.append(content);
    const controller = new AbortController();

    const waitingStatus: HarnessAuthStatus = {
      harnessId: "claude-code" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
      activeLogin: {
        loginId: "pending-login-1",
        methodId: "oauth",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "https://example.com/oauth",
      },
    };
    const failedStatus: HarnessAuthStatus = {
      harnessId: "claude-code" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
      activeLogin: {
        loginId: "pending-login-1",
        methodId: "oauth",
        primitive: "browser-oauth",
        state: "failed",
        error: "OAuth session expired",
      },
    };

    let loginStatusCalls = 0;
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStatus") {
        loginStatusCalls += 1;
        return loginStatusCalls === 1 ? waitingStatus : failedStatus;
      }
      return waitingStatus;
    });

    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          accounts: [],
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
        }),
        listHarnessAccounts: async () => ({ accounts: [] }),
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [{ agent: "claude-code", availability: "ready" as const, error: null }],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    await flushMicrotasks();
    await flushMicrotasks();

    const banner = content.querySelector<HTMLElement>(".settings-account-login-banner");
    expect(banner?.hidden).toBe(false);

    // Click Continue to resume the pending login dialog.
    const continueBtn = banner!.querySelector<HTMLButtonElement>(
      ".settings-account-banner-btn--primary",
    );
    expect(continueBtn).toBeTruthy();
    continueBtn!.click();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(loginStatusCalls).toBe(1);
    const dialog = content.querySelector<HTMLDialogElement>(
      'dialog[data-accounts-add-dialog="true"]',
    );
    expect(dialog).toBeTruthy();

    // Advance timer so pollLoginStatus receives activeLogin.state === "failed".
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();

    expect(loginStatusCalls).toBe(2);
    // Dialog remains open displaying the failure alert (onLoginSuccess was not called).
    expect(content.querySelector('dialog[data-accounts-add-dialog="true"]')).toBe(dialog);
    expect(dialog!.querySelector('[role="alert"]')?.textContent).toBe("OAuth session expired");

    // Closing the dialog must NOT resurface the stale pending-login banner.
    const closeBtn = dialog!.querySelector<HTMLButtonElement>(".accounts-cmd__close");
    expect(closeBtn).toBeTruthy();
    closeBtn!.click();

    expect(content.querySelector('dialog[data-accounts-add-dialog="true"]')).toBeNull();
    expect(banner?.hidden).toBe(true);
    expect(
      readHarnessAuthCachedStatus(document, "local", "claude-code" as HarnessId)?.activeLogin
        ?.state,
    ).toBe("failed");

    content.remove();
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    cleanup?.();
    controller.abort();
  });

  it("mountHarnessAuthPanel renders localized -32089 external conflict confirmation and retries with force: true", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const controller = new AbortController();
    const initialStatus: HarnessAuthStatus = {
      harnessId: "antigravity" as HarnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "ag-1",
      accounts: [
        { id: "ag-1", label: "a@example.com", authKind: "oauth", active: true, switchable: true },
        { id: "ag-2", label: "b@example.com", authKind: "oauth", active: false, switchable: true },
      ],
      methods: [{ id: "agy-oauth", label: "Google OAuth", primitive: "browser-oauth" }],
    };
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status") return initialStatus;
      if (params.action === "switchAccount" && !params.force) {
        throw Object.assign(new Error("External IDE writer active"), { code: -32089 });
      }
      return {
        ...initialStatus,
        activeAccountId: "ag-2",
        accounts: initialStatus.accounts.map((a) => ({ ...a, active: a.id === "ag-2" })),
      };
    });

    writeHarnessAuthCachedStatus(document, "local", "antigravity" as HarnessId, null, false);
    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      rendererSettingsMessages("zh-CN").harnessAuth,
      {
        harnessId: "antigravity" as HarnessId,
        harnessName: "Antigravity CLI",
      },
    );
    root.append(panel.element);
    await panel.refresh(true);
    await flushMicrotasks();

    const switchBtn = panel.element.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="switch"]',
    );
    expect(switchBtn).toBeTruthy();
    switchBtn!.click();
    await flushMicrotasks();

    const conflictBox = panel.element.querySelector<HTMLElement>(
      '[data-harness-auth-conflict="switchAccount"]',
    );
    expect(conflictBox?.textContent).toContain("检测到外部 Antigravity CLI 客户端正在活动");
    const forceBtn = conflictBox?.querySelector<HTMLButtonElement>(
      '[data-harness-auth-action="force-confirm"]',
    );
    expect(forceBtn?.textContent).toBe("仍要切换");
    forceBtn!.click();
    await flushMicrotasks();

    expect(harnessAuth).toHaveBeenCalledWith({
      harnessId: "antigravity",
      action: "switchAccount",
      accountId: "ag-2",
      force: true,
    });
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    panel.dispose();
    controller.abort();
    root.remove();
  });

  it("mountHarnessAuthPanel clears pendingForceMutation on method tab switch, close add-account form, refresh, openAddAccountFlow, and dispose", async () => {
    const doc = makeDoc("conflict-clear-paths");
    const root = doc.createElement("div");
    doc.body.append(root);
    const controller = new AbortController();

    const baseStatus: HarnessAuthStatus = {
      harnessId: "kiro-cli" as HarnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "slot-1",
      accounts: [
        { id: "slot-1", label: "Kiro 1", authKind: "device-code", active: true, switchable: false },
        { id: "slot-2", label: "Kiro 2", authKind: "device-code", active: false, switchable: true },
      ],
      methods: [
        {
          id: "kiro-api-key",
          label: "API Key",
          primitive: "secret-form",
          supportsAddSlot: true,
          fields: [{ id: "apiKey", label: "API Key", type: "secret", required: true }],
        },
        {
          id: "kiro-device",
          label: "Device Login",
          primitive: "device-code",
          supportsAddSlot: true,
        },
      ],
    };

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status") return baseStatus;
      if (!params.force) {
        throw Object.assign(new Error("External Kiro WAL active"), { code: -32089 });
      }
      return baseStatus;
    });

    const panel = mountHarnessAuthPanel(
      root,
      controller.signal,
      () => ({ harnessAuth }),
      rendererSettingsMessages("zh-CN").harnessAuth,
      { harnessId: "kiro-cli" as HarnessId, harnessName: "Kiro CLI" },
    );
    root.append(panel.element);
    await panel.refresh(true);
    await flushMicrotasks();

    const triggerSecretFormConflict = async (): Promise<void> => {
      const apiKeyInput = panel.element.querySelector<HTMLInputElement>(
        'input[data-harness-auth-field="apiKey"]',
      );
      expect(apiKeyInput).toBeTruthy();
      apiKeyInput!.value = "ksk_super_secret_should_be_cleared";
      const form = panel.element.querySelector<HTMLFormElement>(
        'form[data-harness-auth-method="kiro-api-key"]',
      )!;
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      await flushMicrotasks();
      expect(panel.element.querySelector('[data-harness-auth-conflict="loginStart"]')).toBeTruthy();
    };

    // 1. Open add-account form -> trigger secret-form conflict -> switching method tab clears it.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="add-account"]')!
      .click();
    await triggerSecretFormConflict();
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-method-tab="kiro-device"]')!
      .click();
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    // 2. Switch back to secret-form -> trigger conflict -> closing add-account form clears it.
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-method-tab="kiro-api-key"]')!
      .click();
    await triggerSecretFormConflict();
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="close-add-account"]')!
      .click();
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    // 3. Trigger switch conflict -> opening add-account flow clears it.
    panel.element.querySelector<HTMLButtonElement>('[data-harness-auth-action="switch"]')!.click();
    await flushMicrotasks();
    expect(
      panel.element.querySelector('[data-harness-auth-conflict="switchAccount"]'),
    ).toBeTruthy();
    panel.element
      .querySelector<HTMLButtonElement>('[data-harness-auth-action="add-account"]')!
      .click();
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    // 4. Trigger conflict inside add-account form -> refresh() clears it even when status is unchanged.
    await triggerSecretFormConflict();
    await panel.refresh(true);
    await flushMicrotasks();
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    // 5. Trigger conflict -> dispose() clears pendingForceMutation cleanly.
    await triggerSecretFormConflict();
    panel.dispose();
    panel.render();
    expect(panel.element.querySelector("[data-harness-auth-conflict]")).toBeNull();

    controller.abort();
    root.remove();
  });

  it("keeps multi-scope columns aligned across grouped accounts and preserves snapshot labels during account switch until live telemetry resolves", async () => {
    const doc = makeDoc("switch-snapshot-order");
    const content = doc.createElement("div");
    doc.body.append(content);
    const controller = new AbortController();

    const geminiScope = {
      id: "Gemini Models",
      label: "Gemini Models",
      localizations: { "zh-CN": { label: "Gemini 模型" } },
    };
    const claudeScope = {
      id: "Claude and GPT models",
      label: "Claude and GPT models",
      localizations: { "zh-CN": { label: "Claude 与 GPT 模型" } },
    };

    const aliceCredits = {
      usedPercent: 100,
      periodType: "five_hour" as const,
      label: "Gemini Models · 5-hour window",
      scope: geminiScope,
      productUsage: [
        {
          product: "Gemini Models · Weekly window",
          periodType: "weekly" as const,
          scope: geminiScope,
          usagePercent: 83,
        },
        {
          product: "Claude and GPT models · 5-hour window",
          periodType: "five_hour" as const,
          scope: claudeScope,
          usagePercent: 20,
        },
        {
          product: "Claude and GPT models · Weekly window",
          periodType: "weekly" as const,
          scope: claudeScope,
          usagePercent: 100,
        },
      ],
    };
    // Standby slot's cached snapshot leads with Claude instead of Gemini.
    const bobCachedCredits = {
      usedPercent: 100,
      periodType: "five_hour" as const,
      label: "Claude and GPT models · 5-hour window",
      scope: claudeScope,
      productUsage: [
        {
          product: "Claude and GPT models · Weekly window",
          periodType: "weekly" as const,
          scope: claudeScope,
          usagePercent: 100,
        },
        {
          product: "Gemini Models · 5-hour window",
          periodType: "five_hour" as const,
          scope: geminiScope,
          usagePercent: 99,
        },
        {
          product: "Gemini Models · Weekly window",
          periodType: "weekly" as const,
          scope: geminiScope,
          usagePercent: 38,
        },
      ],
    };
    const bobLiveCredits = {
      usedPercent: 0,
      periodType: "five_hour" as const,
      label: "Gemini Models · 5-hour window",
      scope: geminiScope,
      productUsage: [
        {
          product: "Gemini Models · Weekly window",
          periodType: "weekly" as const,
          scope: geminiScope,
          usagePercent: 55,
        },
        {
          product: "Claude and GPT models · Weekly window",
          periodType: "weekly" as const,
          scope: claudeScope,
          usagePercent: 100,
        },
      ],
    };

    let activeId = "ag-alice";
    const slots = [
      {
        id: "ag-alice",
        label: "alice@example.com",
        email: "alice@example.com",
        plan: "AI Pro",
        provider: "google",
        authKind: "oauth",
        cachedCredits: aliceCredits,
        cachedQuotaUpdatedAt: "2026-12-26T11:45:00.000Z",
      },
      {
        id: "ag-bob",
        label: "bob@example.com",
        email: "bob@example.com",
        plan: "AI Pro",
        provider: "google",
        authKind: "oauth",
        cachedCredits: bobCachedCredits,
        cachedQuotaUpdatedAt: "2026-12-25T16:28:00.000Z",
      },
    ];

    let resolveBobLive: ((value: unknown) => void) | null = null;
    let inspectCalls = 0;
    const inspectHarnessAccount = vi.fn(async ({ harnessId }: { harnessId: HarnessId }) => {
      inspectCalls += 1;
      if (inspectCalls === 1) {
        return {
          harnessId,
          harnessName: "Antigravity CLI",
          account: {
            email: "alice@example.com",
            plan: "AI Pro",
            credits: aliceCredits,
          },
        };
      }
      return new Promise((resolve) => {
        resolveBobLive = resolve;
      });
    });

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        activeId = params.accountId;
      }
      return {
        harnessId: "antigravity" as HarnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeId,
        accounts: slots.map((slot) => ({ ...slot, active: slot.id === activeId })),
        methods: [{ id: "agy-oauth", label: "Google OAuth", primitive: "browser-oauth" }],
      };
    });

    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: async () => ({
          version: 2 as const,
          currentAccountId: null,
          phase: "ready" as const,
          revision: 1,
          instanceId: "host-1",
          accounts: [],
        }),
        listHarnessAccountSources: async () => ({
          sources: [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }],
        }),
        inspectHarnessAccount: inspectHarnessAccount as never,
        harnessAuth,
      }),
      () => ({
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [{ agent: "antigravity", availability: "ready", error: null }],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      }),
    );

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

    const rowFor = (slotId: string) =>
      content.querySelector<HTMLElement>(
        `[data-harness-id="antigravity"][data-account-slot-id="${slotId}"]`,
      );
    const windowTitles = (slotId: string) =>
      [...(rowFor(slotId)?.querySelectorAll(".settings-account-usage__title") ?? [])].map(
        (el) => el.textContent,
      );

    await vi.waitFor(() => {
      expect(rowFor("ag-alice")?.textContent).toContain("当前");
      expect(rowFor("ag-bob")?.textContent).toContain("快照 ·");
    });

    const expectedAlignedOrder = [
      "Claude 与 GPT 模型 · 5 小时",
      "Gemini 模型 · 5 小时",
      "Claude 与 GPT 模型 · 周额度",
      "Gemini 模型 · 周额度",
    ];

    // Before switch: Alice has live telemetry (no snapshot badge); both rows share the same
    // canonical column order even though Alice's snapshot leads with Gemini and Bob's leads with Claude.
    expect(rowFor("ag-alice")?.querySelector(".settings-account-snapshot")).toBeNull();
    expect(windowTitles("ag-alice")).toEqual(expectedAlignedOrder);
    expect(windowTitles("ag-bob")).toEqual(expectedAlignedOrder);

    // Switch to Bob while post-switch live inspection is still pending.
    rowFor("ag-bob")
      ?.querySelector<HTMLButtonElement>('[data-accounts-switch-slot="ag-bob"]')
      ?.click();

    await vi.waitFor(() => {
      expect(rowFor("ag-bob")?.dataset.active).toBe("true");
      expect(resolveBobLive).not.toBeNull();
    });

    // Immediately after switching (before live telemetry resolves):
    // - Group heading preserves the source name instead of reverting to raw harness ID.
    // - Column order remains unchanged across rows.
    // - Bob shows both Current and its cached snapshot timestamp.
    // - Alice (now standby) drops stale live telemetry and displays its own snapshot timestamp.
    expect(content.querySelector(".settings-account-group__name")?.textContent).toBe(
      "Antigravity CLI",
    );
    expect(windowTitles("ag-bob")).toEqual(expectedAlignedOrder);
    expect(windowTitles("ag-alice")).toEqual(expectedAlignedOrder);
    expect(rowFor("ag-bob")?.textContent).toContain("当前");
    expect(rowFor("ag-bob")?.querySelector(".settings-account-snapshot")?.textContent).toContain(
      "快照 ·",
    );
    expect(rowFor("ag-alice")?.querySelector(".settings-account-snapshot")?.textContent).toContain(
      "快照 ·",
    );

    // Once Bob's live inspection finishes, Bob updates to live credits and clears its snapshot label.
    resolveBobLive!({
      harnessId: "antigravity" as HarnessId,
      harnessName: "Antigravity CLI",
      account: {
        email: "bob@example.com",
        plan: "AI Pro",
        credits: bobLiveCredits,
      },
    });

    await vi.waitFor(() => {
      expect(rowFor("ag-bob")?.querySelector(".settings-account-snapshot")).toBeNull();
      expect(rowFor("ag-bob")?.textContent).toContain("45%");
    });

    cleanup();
    controller.abort();
    content.remove();
  });

  it("localizes auth method, field, option, and active login instructions across zh-CN and en with backward-compatible fallback", async () => {
    const localizedStatus: HarnessAuthStatus = {
      harnessId: "kimi-code" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "api-key",
          label: "API Key",
          description: "Authenticate with a token",
          primitive: "secret-form",
          localizations: {
            "zh-CN": { label: "API 密钥", description: "使用令牌完成认证" },
          },
          fields: [
            {
              id: "region",
              label: "Region",
              type: "select",
              defaultValue: "cn",
              localizations: { "zh-CN": { label: "服务区域" } },
              options: [
                {
                  value: "cn",
                  label: "China Mainland",
                  description: "Domestic endpoint",
                  localizations: {
                    "zh-CN": { label: "中国大陆", description: "国内接入点" },
                  },
                },
                {
                  value: "global",
                  label: "Global",
                },
              ],
            },
            {
              id: "token",
              label: "Access Token",
              type: "secret",
              placeholder: "Paste token",
              helpUrl: "https://example.com/keys",
              required: true,
              localizations: { "zh-CN": { label: "访问令牌" } },
              placeholderLocalizations: {
                en: "Paste token",
                "zh-CN": "请粘贴访问令牌",
              },
            },
          ],
        },
        {
          id: "device",
          label: "Device Login",
          description: "Sign in on another device",
          primitive: "device-code",
          localizations: {
            "zh-CN": { label: "设备码登录", description: "在另一台设备完成授权" },
          },
        },
      ],
    };

    const mountWithLocale = async (
      status: HarnessAuthStatus,
      messages: typeof harnessAuthChinese | typeof harnessAuthEnglish,
    ) => {
      const doc = makeDoc(`auth-i18n-${messages.locale}`);
      const root = doc.createElement("div");
      const controller = new AbortController();
      const panel = mountHarnessAuthPanel(
        root,
        controller.signal,
        () => ({ harnessAuth: async () => status }),
        messages,
        { harnessId: status.harnessId },
      );
      root.append(panel.element);
      await panel.refresh();
      return { panel, controller };
    };

    const zh = await mountWithLocale(localizedStatus, harnessAuthChinese);
    expect(
      zh.panel.element.querySelector('[data-harness-auth-method-tab="api-key"]')?.textContent,
    ).toBe("API 密钥");
    expect(
      zh.panel.element.querySelector('[data-harness-auth-method-tab="device"]')?.textContent,
    ).toBe("设备码登录");
    expect(zh.panel.element.textContent).toContain("使用令牌完成认证");
    expect(
      [...zh.panel.element.querySelectorAll("label")].map((label) => label.textContent),
    ).toEqual(["服务区域", "访问令牌"]);
    expect(
      zh.panel.element
        .querySelector('a[href="https://example.com/keys"]')
        ?.getAttribute("aria-label"),
    ).toBe("访问令牌");
    expect(
      zh.panel.element.querySelector<HTMLInputElement>('input[data-harness-auth-field="token"]')
        ?.placeholder,
    ).toBe("请粘贴访问令牌");
    const zhOptions = [
      ...zh.panel.element.querySelectorAll("select option"),
    ] as HTMLOptionElement[];
    expect(zhOptions.map((option) => option.textContent)).toEqual(["中国大陆", "Global"]);
    expect(zhOptions[0]?.title).toBe("国内接入点");

    // Required-field error uses localized field label.
    zh.panel.element
      .querySelector<HTMLFormElement>("form[data-harness-auth-method]")
      ?.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(zh.panel.element.querySelector('[role="alert"]')?.textContent).toContain("访问令牌");
    zh.controller.abort();

    const en = await mountWithLocale(localizedStatus, harnessAuthEnglish);
    expect(
      en.panel.element.querySelector('[data-harness-auth-method-tab="api-key"]')?.textContent,
    ).toBe("API Key");
    expect(en.panel.element.textContent).toContain("Authenticate with a token");
    expect(
      en.panel.element.querySelector<HTMLInputElement>('input[data-harness-auth-field="token"]')
        ?.placeholder,
    ).toBe("Paste token");
    const enOptions = [
      ...en.panel.element.querySelectorAll("select option"),
    ] as HTMLOptionElement[];
    expect(enOptions[0]?.textContent).toBe("China Mainland");
    expect(enOptions[0]?.title).toBe("Domestic endpoint");
    en.controller.abort();

    // Single-method button + activeLogin instructionsLocalizations switch cleanly across locales.
    const singleMethodStatus: HarnessAuthStatus = {
      harnessId: "grok" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "device",
          label: "Continue with Device Code",
          primitive: "device-code",
          localizations: { "zh-CN": { label: "使用设备码继续" } },
        },
      ],
    };
    const singleZh = await mountWithLocale(singleMethodStatus, harnessAuthChinese);
    expect(
      singleZh.panel.element.querySelector('[data-harness-auth-action="start-login"]')?.textContent,
    ).toBe("使用设备码继续");
    singleZh.controller.abort();

    const waitingStatus: HarnessAuthStatus = {
      ...singleMethodStatus,
      activeLogin: {
        loginId: "login-wait-1",
        methodId: "device",
        primitive: "device-code",
        state: "waiting",
        userCode: "CODE-1234",
        instructions: "Enter the code on the verification page.",
        instructionsLocalizations: {
          en: "Enter the code on the verification page.",
          "zh-CN": "请在验证页面输入下方验证码。",
        },
      },
    };
    const waitZh = await mountWithLocale(waitingStatus, harnessAuthChinese);
    expect(waitZh.panel.element.textContent).toContain("请在验证页面输入下方验证码。");
    waitZh.controller.abort();

    const waitEn = await mountWithLocale(waitingStatus, harnessAuthEnglish);
    expect(waitEn.panel.element.textContent).toContain("Enter the code on the verification page.");
    waitEn.controller.abort();

    // External-app handoff button falls back to localized method label when externalAppName is omitted.
    const handoffStatus: HarnessAuthStatus = {
      harnessId: "workbuddy" as HarnessId,
      mode: "external-app",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "handoff",
          label: "Open Official Client",
          primitive: "external-app-handoff",
          localizations: { "zh-CN": { label: "打开官方客户端" } },
        },
      ],
    };
    const handoffZh = await mountWithLocale(handoffStatus, harnessAuthChinese);
    expect(
      handoffZh.panel.element.querySelector('[data-harness-auth-action="open-external-app"]')
        ?.textContent,
    ).toContain("打开官方客户端");
    handoffZh.controller.abort();

    // Legacy plugins without localizations stay 100% backward compatible.
    const legacyStatus: HarnessAuthStatus = {
      harnessId: "pi" as HarnessId,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "legacy",
          label: "Legacy Token",
          description: "Legacy description",
          primitive: "secret-form",
          fields: [
            {
              id: "key",
              label: "Legacy Key",
              type: "secret",
              placeholder: "sk-legacy",
            },
          ],
        },
      ],
    };
    const legacyZh = await mountWithLocale(legacyStatus, harnessAuthChinese);
    expect(legacyZh.panel.element.textContent).toContain("Legacy description");
    expect(legacyZh.panel.element.querySelector("label")?.textContent).toBe("Legacy Key");
    expect(
      legacyZh.panel.element.querySelector<HTMLInputElement>('input[data-harness-auth-field="key"]')
        ?.placeholder,
    ).toBe("sk-legacy");
    legacyZh.controller.abort();
  });
});
